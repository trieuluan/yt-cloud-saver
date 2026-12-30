//! Telegram trial: chunked reads, RAM cache, flood gate and the single stream token.
//!
//! Every decision (retry, flood, login token, paging, logout) lives here and
//! runs against fakes. `telegram_live.rs` only turns them into Telegram calls.

use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use tokio::sync::Mutex;
use tokio::time::{Duration, Instant};

/// Telegram's maximum per-request chunk: 4 KB aligned, never crosses a 1 MB boundary.
pub const CHUNK_SIZE: u64 = 512 * 1024;
/// RAM cache ceiling: 64 chunks = 32 MiB. Nothing is written to disk.
pub const MAX_CACHED_CHUNKS: usize = 64;

/// Errors that reach the UI as fixed codes — never the library's own message,
/// which can contain the phone number or the app key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TgError {
    /// Telegram asked us to wait this many seconds.
    Flood(u64),
    Network,
    /// Video deleted, or we lost access to the group.
    FileGone,
    /// Session revoked or expired.
    Session,
    /// Wrong or expired confirmation code.
    BadCode,
    /// Wrong two-step password.
    BadPassword,
    /// The login cannot continue from this step; ask for a new code.
    RestartLogin,
    /// No connection has been opened yet.
    NotConnected,
    /// A zero-byte document.
    Empty,
    /// This stream was replaced, or the feature was switched off.
    Closed,
    Internal,
}

impl TgError {
    pub fn code(&self) -> &'static str {
        match self {
            TgError::Flood(_) => "telegram_flood",
            TgError::Network => "telegram_network",
            TgError::FileGone => "telegram_file_gone",
            TgError::Session => "telegram_session",
            TgError::BadCode => "telegram_bad_code",
            TgError::BadPassword => "telegram_bad_password",
            TgError::RestartLogin => "telegram_restart_login",
            TgError::NotConnected => "telegram_not_connected",
            TgError::Empty => "telegram_empty_file",
            TgError::Closed => "telegram_closed",
            TgError::Internal => "telegram_internal",
        }
    }
}

type ChunkFuture<'a> = Pin<Box<dyn Future<Output = Result<Vec<u8>, TgError>> + Send + 'a>>;

/// One Telegram document, read 512 KiB at a time.
pub trait ChunkSource: Send + Sync {
    fn total_len(&self) -> u64;
    /// Bytes `[index * CHUNK_SIZE, ..)`, at most `CHUNK_SIZE` of them.
    fn fetch_chunk(&self, index: u64) -> ChunkFuture<'_>;
    /// Re-fetch the message so its file reference is valid again.
    fn refresh(&self) -> ChunkFuture<'_> {
        Box::pin(async { Ok(Vec::new()) })
    }
}

/// Longest any one Telegram call may stay silent.
pub const NETWORK_TIMEOUT: Duration = Duration::from_secs(20);

/// A dead connection never answers: give up with `Network`.
pub async fn within<T>(f: impl Future<Output = T>) -> Result<T, TgError> {
    tokio::time::timeout(NETWORK_TIMEOUT, f).await.map_err(|_| TgError::Network)
}

// --- files on another datacenter ------------------------------------------------
//
// `invoke_in_dc` does not carry the login over. grammers only does that inside
// its own downloader, which loops forever when the datacenter keeps refusing,
// so the copy and its limits are done here.

/// Why one `upload.getFile` returned no bytes.
pub enum FileCallError {
    /// `AUTH_KEY_UNREGISTERED`
    AuthMissing,
    /// `FILE_MIGRATE_X`
    Migrate(i32),
    Other(TgError),
}

/// Login copies made so far, per datacenter. One lock, so overlapping reads copy once.
pub type AuthCopies = Mutex<HashMap<i32, u32>>;

/// Reads from `dc`, following at most two migrations and copying the login at
/// most once per datacenter. Also returns the datacenter that answered.
pub async fn get_from_dc<T, G, C>(
    copies: &AuthCopies,
    home: i32,
    mut dc: i32,
    get: impl Fn(i32) -> G,
    copy_auth: impl Fn(i32) -> C,
) -> Result<(T, i32), TgError>
where
    G: Future<Output = Result<T, FileCallError>>,
    C: Future<Output = Result<(), TgError>>,
{
    let (mut copied, mut migrations) = (false, 0);
    loop {
        let seen = copies.lock().await.get(&dc).copied();
        match get(dc).await {
            Ok(v) => return Ok((v, dc)),
            Err(FileCallError::Migrate(to)) if migrations < 2 => (dc, copied, migrations) = (to, false, migrations + 1),
            // Only the home datacenter can say the session is gone.
            Err(FileCallError::AuthMissing) if dc == home => return Err(TgError::Session),
            Err(FileCallError::AuthMissing) if !copied => {
                let mut copies = copies.lock().await;
                // Someone else may have copied while this request was in flight.
                if copies.get(&dc).copied() == seen {
                    copy_auth(dc).await?;
                    *copies.entry(dc).or_default() += 1;
                }
                copied = true;
            }
            Err(FileCallError::Other(TgError::Session)) if dc != home => return Err(TgError::Internal),
            Err(FileCallError::Other(e)) => return Err(e),
            Err(_) => return Err(TgError::Internal),
        }
    }
}

/// Waits up to this long are sat out inside the stream; longer ones fail it.
pub const MAX_HELD_FLOOD_SECS: u64 = 60;

/// A shared deadline: once Telegram sends FLOOD_WAIT every request holds off
/// until it passes, instead of each caller retrying on its own.
#[derive(Default)]
pub struct FloodGate {
    until: Mutex<Option<Instant>>,
}

impl FloodGate {
    /// Seconds left to wait, 0 when clear. For the countdown in the UI.
    pub async fn remaining_secs(&self) -> u64 {
        match *self.until.lock().await {
            Some(t) => t.saturating_duration_since(Instant::now()).as_secs_f64().ceil() as u64,
            None => 0,
        }
    }

    pub async fn record(&self, secs: u64) {
        let deadline = Instant::now() + Duration::from_secs(secs);
        let mut guard = self.until.lock().await;
        if guard.is_none_or(|cur| deadline > cur) {
            *guard = Some(deadline);
        }
    }

    /// For commands: never sit and wait, tell the UI so it can count down.
    pub async fn check(&self) -> Result<(), TgError> {
        match self.remaining_secs().await {
            0 => Ok(()),
            secs => Err(TgError::Flood(secs)),
        }
    }

    /// Record a flood deadline before the error travels on.
    pub async fn note(&self, e: TgError) -> TgError {
        if let TgError::Flood(secs) = e {
            self.record(secs).await;
        }
        e
    }

    /// Sleep until the deadline passes. Lock is released before sleeping.
    pub async fn wait(&self) {
        loop {
            let Some(deadline) = *self.until.lock().await else { return };
            let now = Instant::now();
            if deadline <= now {
                *self.until.lock().await = None;
                return;
            }
            tokio::time::sleep_until(deadline).await;
        }
    }
}

/// Byte range served by one chunked file, with an LRU chunk cache.
pub struct ChunkedFile {
    src: Arc<dyn ChunkSource>,
    flood: Arc<FloodGate>,
    /// Read once: a refresh must never change (or blank) the size mid-stream.
    len: u64,
    closed: AtomicBool,
    last_error: std::sync::Mutex<Option<TgError>>,
    /// Oldest first. Guarded by the same lock that serialises fetches, so only
    /// one chunk is in flight and two readers of one chunk share the result.
    cache: Mutex<VecDeque<(u64, Arc<Vec<u8>>)>>,
}

impl ChunkedFile {
    pub fn new(src: Arc<dyn ChunkSource>, flood: Arc<FloodGate>) -> Self {
        let len = src.total_len();
        Self {
            src,
            flood,
            len,
            closed: AtomicBool::new(false),
            last_error: Default::default(),
            cache: Mutex::new(VecDeque::new()),
        }
    }

    pub fn total_len(&self) -> u64 {
        self.len
    }

    /// Why the last read failed, for the player's error screen.
    pub fn last_error(&self) -> Option<TgError> {
        self.last_error.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
    }

    #[cfg(test)]
    pub async fn cached_chunks(&self) -> usize {
        self.cache.lock().await.len()
    }

    /// One download with the plan's recovery rules: a stale file reference is
    /// refreshed once, a network error retried once after 1 s, and a short
    /// flood wait is sat out before asking for the same chunk again.
    async fn download(&self, index: u64) -> Result<Vec<u8>, TgError> {
        let (mut refreshed, mut need_refresh, mut retried, mut floods) = (false, false, false, 0);
        loop {
            let wait = self.flood.remaining_secs().await;
            if wait > MAX_HELD_FLOOD_SECS {
                return Err(TgError::Flood(wait));
            }
            self.flood.wait().await;
            // The cache lock is held here: a silent call would also freeze seeking.
            let res = within(async {
                if need_refresh {
                    self.src.refresh().await?;
                    need_refresh = false;
                }
                self.src.fetch_chunk(index).await
            })
            .await
            .and_then(|r| r);
            match res {
                Ok(bytes) => return Ok(bytes),
                Err(TgError::FileGone) if !refreshed => (refreshed, need_refresh) = (true, true),
                Err(TgError::Network) if !retried => {
                    retried = true;
                    tokio::time::sleep(Duration::from_secs(1)).await;
                }
                Err(TgError::Flood(secs)) => {
                    self.flood.record(secs).await;
                    floods += 1;
                    if secs > MAX_HELD_FLOOD_SECS || floods > 3 {
                        return Err(TgError::Flood(secs));
                    }
                }
                Err(e) => return Err(e),
            }
        }
    }

    async fn chunk(&self, index: u64) -> Result<Arc<Vec<u8>>, TgError> {
        let mut cache = self.cache.lock().await;
        if self.closed.load(Ordering::SeqCst) {
            return Err(TgError::Closed);
        }
        if let Some(pos) = cache.iter().position(|(i, _)| *i == index) {
            let hit = cache.remove(pos).expect("position came from this deque");
            cache.push_back(hit.clone());
            return Ok(hit.1);
        }
        let res = self.download(index).await;
        *self.last_error.lock().unwrap_or_else(|e| e.into_inner()) = res.as_ref().err().cloned();
        let bytes = Arc::new(res?);
        cache.push_back((index, bytes.clone()));
        while cache.len() > MAX_CACHED_CHUNKS {
            cache.pop_front();
        }
        Ok(bytes)
    }

    /// Inclusive byte range. Only the chunks it touches are fetched, so seeking
    /// to the middle of a film never reads what came before it.
    pub async fn read_range(&self, start: u64, end: u64) -> Result<Vec<u8>, TgError> {
        if end < start || start >= self.total_len() {
            return Err(TgError::Internal);
        }
        let end = end.min(self.total_len() - 1);
        let mut out = Vec::with_capacity((end - start + 1) as usize);
        for index in (start / CHUNK_SIZE)..=(end / CHUNK_SIZE) {
            let chunk = self.chunk(index).await?;
            let base = index * CHUNK_SIZE;
            let from = start.saturating_sub(base) as usize;
            let to = ((end - base + 1) as usize).min(chunk.len());
            if from >= to {
                break;
            }
            out.extend_from_slice(&chunk[from..to]);
        }
        Ok(out)
    }
}

/// The one playable video. Opening another, logging out or switching the
/// feature off replaces it, which makes every older token a 404.
#[derive(Default)]
pub struct StreamRegistry {
    current: Mutex<Option<(String, Arc<ChunkedFile>, &'static str)>>,
}

impl StreamRegistry {
    /// Returns the token for the new stream; the previous one stops working.
    pub async fn publish(&self, file: Arc<ChunkedFile>, mime: &'static str) -> String {
        let token = uuid::Uuid::new_v4().to_string();
        let mut current = self.current.lock().await;
        if let Some((_, old, _)) = current.take() {
            old.close();
        }
        *current = Some((token.clone(), file, mime));
        token
    }

    pub async fn take_if(&self, token: &str) -> Option<(Arc<ChunkedFile>, &'static str)> {
        let guard = self.current.lock().await;
        match &*guard {
            Some((t, f, m)) if t == token => Some((f.clone(), *m)),
            _ => None,
        }
    }

    pub async fn clear(&self) {
        if let Some((_, old, _)) = self.current.lock().await.take() {
            old.close();
        }
    }

    /// The video being played, if any.
    pub async fn current(&self) -> Option<Arc<ChunkedFile>> {
        self.current.lock().await.as_ref().map(|c| c.1.clone())
    }
}

/// Telegram tells us the file name, not the codec. Only the container is known.
pub fn mime_for_name(name: &str) -> &'static str {
    match name.rsplit_once('.').map(|(_, ext)| ext.to_ascii_lowercase()).as_deref() {
        Some("mkv") => "video/x-matroska",
        Some("webm") => "video/webm",
        Some("mov") => "video/quicktime",
        Some("avi") => "video/x-msvideo",
        _ => "video/mp4",
    }
}

// --- login tokens -----------------------------------------------------------

enum Pending<C, P> {
    Code(C),
    Password(P),
}

pub enum CodeReply<P> {
    Done,
    Password(P),
    Failed(TgError),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LoginStep {
    NeedPassword,
    Done,
}

/// Holds the half-finished login. The token is taken out while Telegram is
/// asked and put back on every outcome that allows another try. The lock is
/// never held across a call, and `clear` wins over a call still in flight.
pub struct LoginFlow<C, P> {
    pending: Mutex<Option<Pending<C, P>>>,
    epoch: AtomicU64,
}

impl<C, P> Default for LoginFlow<C, P> {
    fn default() -> Self {
        Self { pending: Mutex::new(None), epoch: AtomicU64::new(0) }
    }
}

impl<C, P> LoginFlow<C, P> {
    pub fn epoch(&self) -> u64 {
        self.epoch.load(Ordering::SeqCst)
    }

    pub async fn clear(&self) {
        self.epoch.fetch_add(1, Ordering::SeqCst);
        *self.pending.lock().await = None;
    }

    async fn put(&self, epoch: u64, value: Pending<C, P>) {
        let mut pending = self.pending.lock().await;
        if self.epoch() == epoch {
            *pending = Some(value);
        }
    }

    /// `epoch` is read before the code was requested.
    pub async fn code_sent(&self, epoch: u64, token: C) {
        self.put(epoch, Pending::Code(token)).await;
    }

    pub async fn submit_code<F>(&self, sign_in: impl FnOnce(C) -> F) -> Result<LoginStep, TgError>
    where
        F: Future<Output = (C, CodeReply<P>)>,
    {
        let epoch = self.epoch();
        // Own statement: a `match` on the guard would keep it locked in the arms.
        let taken = self.pending.lock().await.take();
        let token = match taken {
            Some(Pending::Code(t)) => t,
            Some(other) => {
                self.put(epoch, other).await;
                return Err(TgError::RestartLogin);
            }
            None => return Err(TgError::RestartLogin),
        };
        match sign_in(token).await {
            (_, CodeReply::Done) => Ok(LoginStep::Done),
            (_, CodeReply::Password(pw)) => {
                self.put(epoch, Pending::Password(pw)).await;
                Ok(LoginStep::NeedPassword)
            }
            (token, CodeReply::Failed(e)) => {
                self.put(epoch, Pending::Code(token)).await;
                Err(e)
            }
        }
    }

    /// `check` hands the token back only when the password was wrong. After any
    /// other failure it is gone, and the Owner has to start from a new code.
    pub async fn submit_password<F>(&self, check: impl FnOnce(P) -> F) -> Result<LoginStep, TgError>
    where
        F: Future<Output = Result<(), (Option<P>, TgError)>>,
    {
        let epoch = self.epoch();
        let taken = self.pending.lock().await.take();
        let token = match taken {
            Some(Pending::Password(t)) => t,
            Some(other) => {
                self.put(epoch, other).await;
                return Err(TgError::RestartLogin);
            }
            None => return Err(TgError::RestartLogin),
        };
        match check(token).await {
            Ok(()) => Ok(LoginStep::Done),
            Err((Some(again), e)) => {
                self.put(epoch, Pending::Password(again)).await;
                Err(e)
            }
            Err((None, _)) => Err(TgError::RestartLogin),
        }
    }
}

// --- one message ------------------------------------------------------------

/// Message ids are only unique inside a channel, or inside the account's own
/// box for everything else. So the call is chosen by peer kind, and the answer
/// is accepted only if it is that message in that chat.
pub async fn fetch_one<M, F>(
    is_channel: bool,
    chat: i64,
    message_id: i32,
    get: impl FnOnce(bool) -> F,
    identify: impl Fn(&M) -> Option<(i32, i64)>,
) -> Result<M, TgError>
where
    F: Future<Output = Result<Vec<M>, TgError>>,
{
    get(is_channel)
        .await?
        .into_iter()
        .find(|m| identify(m) == Some((message_id, chat)))
        .ok_or(TgError::FileGone)
}

// --- paging -----------------------------------------------------------------

/// Videos per batch the UI asks for, and the search page size.
pub const VIDEO_PAGE: usize = 30;
pub const SEARCH_LIMIT: usize = 100;
const MAX_ROUNDS: usize = 6;

/// One raw page of one search filter, newest first.
pub struct SearchPage<V> {
    /// Every message id in the page, videos or not.
    pub ids: Vec<i32>,
    pub videos: Vec<(i32, V)>,
    pub total: usize,
}

pub struct VideoBatch<V> {
    pub videos: Vec<V>,
    /// Pass back as `offset_id`; `None` when there is nothing older.
    pub next: Option<i32>,
    /// Telegram's count over both filters. It includes non-video files, so it
    /// is an upper bound until `next` is `None`.
    pub total: usize,
}

/// Merge two independently paged searches behind one cursor. Each round keeps
/// only ids at or above the higher of the two page bottoms: everything above it
/// has been seen by both filters, so nothing is lost or repeated.
pub async fn merge_videos<V, F>(
    offset_id: i32,
    mut search: impl FnMut(usize, i32) -> F,
) -> Result<VideoBatch<V>, TgError>
where
    F: Future<Output = Result<SearchPage<V>, TgError>>,
{
    let mut offset = offset_id;
    let mut videos = Vec::new();
    let mut total = 0;
    for _ in 0..MAX_ROUNDS {
        let pages = [search(0, offset).await?, search(1, offset).await?];
        total = pages.iter().map(|p| p.total).sum();
        let Some(mark) = pages.iter().filter_map(|p| p.ids.iter().copied().min()).max() else {
            return Ok(VideoBatch { videos, next: None, total });
        };
        let mut round: Vec<(i32, V)> =
            pages.into_iter().flat_map(|p| p.videos).filter(|(id, _)| *id >= mark).collect();
        round.sort_by_key(|(id, _)| std::cmp::Reverse(*id));
        round.dedup_by_key(|(id, _)| *id);
        videos.extend(round.into_iter().map(|(_, v)| v));
        offset = mark;
        if videos.len() >= VIDEO_PAGE {
            break;
        }
    }
    Ok(VideoBatch { videos, next: Some(offset), total })
}

/// Where the next page of topics starts: (date, message id, topic id).
pub type TopicOffset = (i32, i32, i32);

/// Follow forum-topic pages to the end. ponytail: stops at 2000 topics.
pub async fn all_pages<T, F>(mut page: impl FnMut(TopicOffset) -> F) -> Result<Vec<T>, TgError>
where
    F: Future<Output = Result<(Vec<T>, Option<TopicOffset>), TgError>>,
{
    let mut out = Vec::new();
    let mut offset = (0, 0, 0);
    loop {
        let (items, next) = page(offset).await?;
        out.extend(items);
        match next {
            Some(n) if n != offset && out.len() < 2000 => offset = n,
            _ => return Ok(out),
        }
    }
}

/// Only these mean "this chat has no topics". Anything else is a real failure.
pub fn means_no_forum(rpc_name: &str) -> bool {
    rpc_name == "CHANNEL_FORUM_MISSING"
}

/// (date to show, offset date for the next page). A topic's own date is when it
/// was created, so it is never shown as activity; it only keeps paging going.
pub fn topic_activity(dates: &HashMap<i32, i32>, top_message: i32, created: i32) -> (Option<i64>, i32) {
    let last = dates.get(&top_message).copied();
    (last.map(i64::from), last.unwrap_or(created))
}

/// Which forum topic a message sits in, from its reply header
/// `(forum_topic, reply_to_top_id, reply_to_msg_id)`. Outside a forum thread
/// (no header, or a plain reply) it is General, id 1. `None`: cannot tell.
pub fn topic_of(header: Option<(bool, Option<i32>, Option<i32>)>) -> Option<i32> {
    match header {
        Some((true, top, msg)) => top.or(msg),
        _ => Some(1),
    }
}

pub async fn part_topic<F: Future<Output = Result<bool, TgError>>>(
    header: Option<(bool, Option<i32>, Option<i32>)>,
    probe: impl FnOnce() -> F,
) -> Result<Option<i32>, TgError> {
    if probe().await? {
        Ok(Some(topic_of(header).ok_or(TgError::Internal)?))
    } else {
        Ok(None)
    }
}

// --- what counts as a video ---------------------------------------------------

/// The container label, or `None` when this is not a video. Telegram does not
/// say the codec, so only the container is ever claimed.
pub fn video_kind(file_name: Option<&str>, mime: &str) -> Option<&'static str> {
    let ext = file_name.and_then(|n| n.rsplit_once('.')).map(|(_, e)| e.to_ascii_lowercase());
    match ext.as_deref() {
        Some("mp4") | Some("m4v") => return Some("MP4"),
        Some("mkv") => return Some("MKV"),
        Some("webm") => return Some("WEBM"),
        Some("mov") => return Some("MOV"),
        Some("avi") => return Some("AVI"),
        _ => {}
    }
    Some(match mime.strip_prefix("video/")? {
        "mp4" => "MP4",
        "x-matroska" => "MKV",
        "webm" => "WEBM",
        "quicktime" => "MOV",
        "x-msvideo" => "AVI",
        "mp2t" => "TS",
        _ => "VIDEO",
    })
}

// --- session lifecycle ------------------------------------------------------

/// True only when nothing is left signed in on Telegram's side. Any doubt is
/// `false`, which makes the UI ask the Owner to check Telegram > Devices.
pub async fn revoke_session(
    connected: bool,
    stored_session: Result<bool, ()>,
    connect: impl Future<Output = Result<bool, TgError>>,
    revoke: impl Future<Output = Result<(), TgError>>,
) -> bool {
    if !connected {
        match stored_session {
            Ok(false) => return true,
            Err(()) => return false,
            Ok(true) => {}
        }
        match connect.await {
            Ok(true) => {}
            // The server already refuses this session.
            Ok(false) => return true,
            Err(_) => return false,
        }
    }
    revoke.await.is_ok()
}

/// A call said the session is dead. Ask the home datacenter before deleting
/// anything: only a clear "not authorized" removes it. Returns the code for the UI.
pub fn confirm_revoked(answer: Result<bool, TgError>, delete_session: impl FnOnce()) -> TgError {
    match answer {
        Ok(false) => {
            delete_session();
            TgError::Session
        }
        Ok(true) => TgError::Internal,
        Err(_) => TgError::Network,
    }
}

/// A login whose session cannot be stored is revoked rather than left open.
pub async fn persist_or_revoke(
    saved: Result<(), String>,
    revoke: impl Future<Output = Result<(), TgError>>,
) -> Result<(), String> {
    if let Err(code) = saved {
        let _ = revoke.await;
        return Err(code);
    }
    Ok(())
}

// --- t.me link parsing (v3) -------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TmeTarget {
    Channel { channel_id: i64, topic_id: Option<i32>, msg_id: i32 },
    Username { username: String, msg_id: i32 },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedTmeLink {
    pub url: String,
    pub target: TmeTarget,
}

fn is_valid_username(s: &str) -> bool {
    let len = s.len();
    (5..=32).contains(&len)
        && !s.eq_ignore_ascii_case("joinchat")
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

/// Parses `t.me/c/<id>/[<topic>/]<msg>` or `t.me/<username>/<msg>`.
/// Ignores invite links (`+...`, `joinchat/...`) and non-message links.
pub fn parse_tme_url(raw: &str) -> Option<ParsedTmeLink> {
    let trimmed = raw.trim().trim_end_matches(|c: char| matches!(c, ')' | ']' | '>' | ',' | '.' | ';' | '"' | '\''));
    let rest = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .unwrap_or(trimmed);
    let path = rest
        .strip_prefix("t.me/")
        .or_else(|| rest.strip_prefix("telegram.me/"))
        .or_else(|| rest.strip_prefix("T.ME/"))?;
    let path = path.split(['?', '#']).next().unwrap_or(path).trim_matches('/');
    let segs: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    if segs.first().is_some_and(|s| s.eq_ignore_ascii_case("c")) {
        let cid: i64 = segs.get(1)?.parse().ok().filter(|&v| v > 0)?;
        return match segs.len() {
            3 => {
                let msg_id: i32 = segs[2].parse().ok().filter(|&v| v > 0)?;
                Some(ParsedTmeLink {
                    url: format!("t.me/c/{cid}/{msg_id}"),
                    target: TmeTarget::Channel { channel_id: cid, topic_id: None, msg_id },
                })
            }
            4 => {
                let topic_id: i32 = segs[2].parse().ok().filter(|&v| v > 0)?;
                let msg_id: i32 = segs[3].parse().ok().filter(|&v| v > 0)?;
                Some(ParsedTmeLink {
                    url: format!("t.me/c/{cid}/{topic_id}/{msg_id}"),
                    target: TmeTarget::Channel { channel_id: cid, topic_id: Some(topic_id), msg_id },
                })
            }
            _ => None,
        };
    }
    if segs.len() == 2 && is_valid_username(segs[0]) {
        let msg_id: i32 = segs[1].parse().ok().filter(|&v| v > 0)?;
        let username = segs[0].to_string();
        return Some(ParsedTmeLink {
            url: format!("t.me/{username}/{msg_id}"),
            target: TmeTarget::Username { username, msg_id },
        });
    }
    None
}

/// Extracts unique `t.me` message links from plain text and hidden `TextUrl` entities.
pub fn extract_tme_links(text: &str, entity_urls: &[&str]) -> Vec<ParsedTmeLink> {
    let mut out = Vec::new();
    let mut push = |parsed: ParsedTmeLink| {
        if !out.iter().any(|x: &ParsedTmeLink| x.url == parsed.url) {
            out.push(parsed);
        }
    };
    for token in text.split_whitespace() {
        if let Some((_, p)) = token_link(token) {
            push(p);
        }
    }
    for url in entity_urls {
        if let Some(p) = parse_tme_url(url) {
            push(p);
        }
    }
    out
}

/// The `t.me` message link inside one word, with the byte where it starts.
fn token_link(token: &str) -> Option<(usize, ParsedTmeLink)> {
    let low = token.to_ascii_lowercase();
    let pos = low.find("t.me/").or_else(|| low.find("telegram.me/"))?;
    let start = if low[..pos].ends_with("https://") {
        pos - 8
    } else if low[..pos].ends_with("http://") {
        pos - 7
    } else {
        pos
    };
    Some((start, parse_tme_url(&token[start..])?))
}

/// Where one link sits in a message, and the words that name it. `start` and
/// `end` count UTF-16 units of the trimmed text, as Telegram and JS both do.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinkSpot {
    pub url: String,
    pub start: usize,
    pub end: usize,
    /// Empty when the line has no words for it.
    pub label: String,
}

/// `hidden` is `(url, offset, length)` of each TextUrl entity, offsets into `raw`.
pub fn link_spots(raw: &str, hidden: &[(&str, i32, i32)]) -> Vec<LinkSpot> {
    let units = |s: &str| s.encode_utf16().count();
    let clean = |s: &str| {
        s.trim_matches(|c: char| c.is_whitespace() || ":-–—|=•·,;<>→▶►👉🔗⏩➡\u{fe0f}".contains(c)).to_string()
    };
    let text = raw.trim();
    let lead = units(&raw[..raw.len() - raw.trim_start().len()]);
    let wide: Vec<u16> = text.encode_utf16().collect();
    let mut out: Vec<LinkSpot> = hidden
        .iter()
        .filter_map(|(url, offset, length)| {
            let url = parse_tme_url(url)?.url;
            let start = usize::try_from(*offset).ok()?.saturating_sub(lead).min(wide.len());
            let end = (start + usize::try_from(*length).ok()?).min(wide.len());
            let shown = String::from_utf16_lossy(&wide[start..end]);
            // Visible text that is itself the address names nothing.
            let label = if token_link(shown.trim()).is_some() { String::new() } else { clean(&shown) };
            Some(LinkSpot { url, start, end, label })
        })
        .collect();
    let mut line_start = 0;
    for line in text.split('\n') {
        let line_end = line_start + units(line);
        let shared = out.iter().any(|s| s.start < line_end && s.end > line_start);
        let found: Vec<(usize, usize, String)> = line
            .split_whitespace()
            .filter_map(|token| {
                let at = token.as_ptr() as usize - line.as_ptr() as usize;
                let (inner, link) = token_link(token)?;
                Some((at + inner, at + token.len(), link.url))
            })
            .collect();
        let mut from = 0;
        for (i, (url_start, url_end, url)) in found.iter().enumerate() {
            // Words before the link name it; the last link also takes what follows.
            let (a, b) = if shared {
                (*url_start, *url_end)
            } else {
                (from, if i + 1 == found.len() { line.len() } else { *url_end })
            };
            let label = if shared { String::new() } else {
                clean(&format!("{} {}", clean(&line[a..*url_start]), clean(&line[*url_end..b])))
            };
            let (start, end) = (line_start + units(&line[..a]), line_start + units(&line[..b]));
            from = b;
            if !out.iter().any(|s| s.url == *url || (s.start < end && s.end > start)) {
                out.push(LinkSpot { url: url.clone(), start, end, label });
            }
        }
        line_start = line_end + 1;
    }
    out.sort_by_key(|s| s.start);
    out
}

// --- the videos under a text message (a "part") -----------------------------

/// Most messages read by one tap.
pub const PART_LIMIT: usize = 100;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PartKind {
    Video,
    /// Words only: no file, photo or sticker.
    Text,
    Other,
}

#[derive(Debug, Clone, Copy)]
pub struct PartItem {
    pub id: i32,
    pub kind: PartKind,
    pub album: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PartStop {
    /// The next heading, at this message.
    Text(i32),
    /// Another link of the list points at this message.
    Link(i32),
    End,
    Limit,
}

#[derive(Debug, PartialEq, Eq)]
pub struct PartCut {
    pub videos: Vec<i32>,
    pub stop: PartStop,
    /// Where "read on" starts, after this id.
    pub after: i32,
    pub had_video: bool,
}

/// `items` oldest first, all newer than `after`, at most one read of
/// `PART_LIMIT`; `full` says that read came back full. `skip` is the stop the
/// reader chose to go past.
pub fn cut_part(items: &[PartItem], stops: &[i32], after: i32, had_video: bool, skip: Option<i32>, full: bool) -> PartCut {
    let mut videos = Vec::new();
    let previously_had_video = had_video;
    let mut had_video = had_video;
    for (i, item) in items.iter().enumerate() {
        // An album is judged once, at its first message, so it is never split.
        let inside = item.album.is_some() && i > 0 && items[i - 1].album == item.album;
        if !inside {
            let mut group = items[i..].iter().enumerate().take_while(|(n, o)| *n == 0 || (item.album.is_some() && o.album == item.album)).map(|(_, o)| o.id);
            let linked = group.clone().any(|id| stops.contains(&id)) && !group.any(|id| Some(id) == skip);
            let stop = if linked {
                Some(PartStop::Link(item.id))
            } else {
                (item.kind == PartKind::Text && had_video).then_some(PartStop::Text(item.id))
            };
            if let Some(stop) = stop {
                return PartCut { videos, stop, after: item.id - 1, had_video: false };
            }
        }
        if item.kind == PartKind::Video {
            videos.push(item.id);
            had_video = true;
        }
    }
    let mut after = items.last().map_or(after, |i| i.id);
    if !full {
        return PartCut { videos, stop: PartStop::End, after, had_video };
    }
    // The read may end inside an album: leave it whole for the next one.
    if let Some(album) = items.last().and_then(|i| i.album) {
        let first = items.iter().rposition(|i| i.album != Some(album)).map_or(0, |i| i + 1);
        if first > 0 {
            after = items[first].id - 1;
            videos.retain(|id| *id <= after);
            had_video = previously_had_video || !videos.is_empty();
        }
    }
    PartCut { videos, stop: PartStop::Limit, after, had_video }
}

/// One read of what follows `from`, oldest first, only the anchor's topic
/// (`None`: the chat has no topics). `head` is `(id, topic)`; `read` asks for at
/// most `PART_LIMIT` messages. The flag says the read came back full.
pub async fn read_after<M, F>(
    from: i32,
    topic: Option<i32>,
    head: impl Fn(&M) -> Option<(i32, Option<i32>)>,
    read: impl FnOnce(i32) -> F,
) -> Result<(Vec<M>, bool, i32), TgError>
where
    F: Future<Output = Result<Vec<M>, TgError>>,
{
    let mut messages = read(from).await?;
    let full = messages.len() >= PART_LIMIT;
    let raw_after = messages.iter().filter_map(|m| head(m).map(|(id, _)| id)).max().unwrap_or(from).max(from);
    messages.retain(|m| head(m).is_some_and(|(id, t)| id > from && (topic.is_none() || t == topic)));
    messages.sort_by_key(|m| head(m).map(|(id, _)| id));
    Ok((messages, full, raw_after))
}

#[cfg(test)]
mod part_tests {
    use super::*;
    use PartKind::{Other, Text, Video};

    fn item(id: i32, kind: PartKind) -> PartItem {
        PartItem { id, kind, album: None }
    }
    fn cut(items: &[PartItem], stops: &[i32]) -> PartCut {
        cut_part(items, stops, 955, false, None, false)
    }

    #[test]
    fn owners_case_four_videos_then_the_next_heading() {
        let items: Vec<PartItem> = [(956, Video), (957, Video), (958, Video), (959, Video), (960, Text), (961, Video)]
            .map(|(id, k)| item(id, k)).to_vec();
        let c = cut(&items, &[]);
        assert_eq!((c.videos, c.stop, c.after), (vec![956, 957, 958, 959], PartStop::Text(960), 959));
        // Reading on goes past that heading.
        let c = cut_part(&items[4..], &[], 959, false, Some(960), false);
        assert_eq!((c.videos, c.stop), (vec![961], PartStop::End));
    }

    #[test]
    fn stop_rules() {
        let items = [item(1, Text), item(2, Other), item(3, Video), item(4, Other), item(5, Video)];
        assert_eq!(cut(&items, &[]).videos, vec![3, 5], "leading text, photos and service messages do not stop");
        let c = cut(&items, &[2]);
        assert_eq!((c.videos, c.stop), (vec![], PartStop::Link(2)), "another link's target, even before any video");
        let c = cut_part(&items[1..], &[2], 1, false, Some(2), false);
        assert_eq!((c.videos, c.stop), (vec![3, 5], PartStop::End), "read on past it");
        assert_eq!(cut(&[], &[]).stop, PartStop::End);
    }

    #[test]
    fn a_direct_link_target_ends_the_part_before_it() {
        // S1 is text at 951; S2 links straight to the video at 954.
        let items = [item(952, Video), item(953, Video), item(954, Video), item(955, Video)];
        let c = cut_part(&items, &[954], 951, false, None, false);
        assert_eq!((c.videos, c.stop), (vec![952, 953], PartStop::Link(954)));
    }

    #[test]
    fn limit_and_albums() {
        let album = |id| PartItem { id, kind: Video, album: Some(7) };
        let items = [item(1, Video), album(2), album(3)];
        let c = cut_part(&items, &[], 0, false, None, true);
        assert_eq!((c.videos, c.stop, c.after, c.had_video), (vec![1], PartStop::Limit, 1, true));
        let c = cut_part(&items, &[3], 0, false, None, false);
        assert_eq!((c.videos, c.stop), (vec![1], PartStop::Link(2)), "a link into an album stops before all of it");
        // After the limit, a heading still stops the same part.
        assert_eq!(cut_part(&[item(9, Text)], &[], 8, true, None, false).stop, PartStop::Text(9));
        let c = cut_part(&[item(8, Other), album(9)], &[], 7, true, None, true);
        assert_eq!((c.after, c.had_video), (8, true));
        let c = cut_part(&[album(9), album(10), item(11, Text)], &[], c.after, c.had_video, None, false);
        assert_eq!((c.videos, c.stop), (vec![9, 10], PartStop::Text(11)));
    }

    #[tokio::test]
    async fn fake_pages_preserve_album_across_limit_and_linked_video_on_continue() {
        let mut all: Vec<PartItem> = (1..100).map(|id| item(id, Other)).collect();
        all.extend((100..=102).map(|id| PartItem { id, kind: Video, album: Some(42) }));
        all.push(item(103, Video));
        let head = |entry: &PartItem| Some((entry.id, Some(1)));
        let read = |from| {
            let page = all.iter().filter(|entry| entry.id > from).take(PART_LIMIT).cloned().collect::<Vec<_>>();
            async move { Ok(page) }
        };
        let (page, full, _) = read_after(0, Some(1), head, read).await.unwrap();
        let first = cut_part(&page, &[103], 0, false, None, full);
        assert_eq!((first.after, &first.videos), (99, &Vec::new()));
        let (page, full, _) = read_after(first.after, Some(1), head, read).await.unwrap();
        let second = cut_part(&page, &[103], first.after, first.had_video, None, full);
        assert_eq!((second.videos, second.stop, second.after), (vec![100, 101, 102], PartStop::Link(103), 102));
        let (page, full, _) = read_after(second.after, Some(1), head, read).await.unwrap();
        let third = cut_part(&page, &[103], second.after, false, Some(103), full);
        assert_eq!((third.videos, third.stop), (vec![103], PartStop::End));
    }

    #[tokio::test]
    async fn general_keeps_out_other_topics() {
        type Header = Option<(bool, Option<i32>, Option<i32>)>;
        // General: no header, or a plain reply. 961 sits in topic 7, 962 cannot be told.
        let fake: Vec<(i32, Header)> = vec![
            (962, Some((true, None, None))),
            (961, Some((true, None, Some(7)))),
            (960, Some((false, None, Some(956)))),
            (956, None),
            (955, None),
        ];
        let head = |m: &(i32, Header)| Some((m.0, topic_of(m.1)));
        let (got, full, _) = read_after(955, Some(1), head, |from| {
            assert_eq!(from, 955);
            let fake = fake.clone();
            async move { Ok(fake) }
        })
        .await
        .unwrap();
        assert_eq!((got.iter().map(|m| m.0).collect::<Vec<_>>(), full), (vec![956, 960], false));
    }

    #[tokio::test]
    async fn uncached_forum_is_probed_for_general_and_errors_are_not_ignored() {
        assert_eq!(part_topic(None, || async { Ok(true) }).await.unwrap(), Some(1));
        assert_eq!(part_topic(None, || async { Ok(false) }).await.unwrap(), None);
        assert_eq!(part_topic(None, || async { Err(TgError::Flood(5)) }).await, Err(TgError::Flood(5)));
    }

    #[tokio::test]
    async fn full_page_from_other_topics_advances_cursor() {
        let (got, full, raw_after) = read_after(955, Some(1), |m: &(i32, i32)| Some((m.0, Some(m.1))), |_| async {
            Ok((956..1056).map(|id| (id, 7)).collect::<Vec<_>>())
        }).await.unwrap();
        assert!(got.is_empty() && full);
        assert_eq!(raw_after, 1055);
    }

    #[test]
    fn labels_from_lines_hidden_links_and_utf16() {
        let text = "  Danh sách:\n🔥 S1 https://t.me/c/1/10\nS8~11 https://t.me/c/4307086989/1/955\n👉 Xem 三体 😀 phần cuối";
        let at = |needle: &str| text[..text.find(needle).unwrap()].encode_utf16().count() as i32;
        let hidden = [("https://t.me/c/1/12", at("phần cuối"), 9)];
        let spots = link_spots(text, &hidden);
        let shown: Vec<u16> = text.trim().encode_utf16().collect();
        let got: Vec<(&str, &str, String)> = spots.iter()
            .map(|s| (s.url.as_str(), s.label.as_str(), String::from_utf16(&shown[s.start..s.end]).unwrap()))
            .collect();
        assert_eq!(got, vec![
            ("t.me/c/1/10", "🔥 S1", "🔥 S1 https://t.me/c/1/10".to_string()),
            ("t.me/c/4307086989/1/955", "S8~11", "S8~11 https://t.me/c/4307086989/1/955".to_string()),
            ("t.me/c/1/12", "phần cuối", "phần cuối".to_string()),
        ]);
        let two = link_spots("A t.me/c/1/2 B: https://t.me/c/1/3 hết", &[]);
        assert_eq!(two.iter().map(|s| s.label.as_str()).collect::<Vec<_>>(), ["A", "B hết"]);
        assert_eq!(link_spots("https://t.me/c/1/2", &[])[0].label, "");
    }
}

// --- Thumbnails (RAM-only bounded cache & stripped JPEG) --------------------

pub fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push(if chunk.len() > 1 { TABLE[((n >> 6) & 0x3f) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[(n & 0x3f) as usize] as char } else { '=' });
    }
    out
}

/// Standard Telegram stripped-photo JPEG header (SOI..SOS) with height at [164]
/// and width at [166].
const STRIPPED_JPEG_HEADER: [u8; 623] = [
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
    0x00, 0x01, 0x00, 0x00, 0xff, 0xdb, 0x00, 0x43, 0x00, 0x28, 0x1c, 0x1e, 0x23, 0x1e, 0x19, 0x28,
    0x23, 0x21, 0x23, 0x2d, 0x2b, 0x28, 0x30, 0x3c, 0x64, 0x41, 0x3c, 0x37, 0x37, 0x3c, 0x7b, 0x58,
    0x5d, 0x49, 0x64, 0x91, 0x80, 0x99, 0x96, 0x8f, 0x80, 0x8c, 0x8a, 0xa0, 0xb4, 0xe6, 0xc3, 0xa0,
    0xaa, 0xda, 0xad, 0x8a, 0x8c, 0xc8, 0xff, 0xcb, 0xda, 0xee, 0xf5, 0xff, 0xff, 0xff, 0x9b, 0xc1,
    0xff, 0xff, 0xff, 0xfa, 0xff, 0xe6, 0xfd, 0xff, 0xf8, 0xff, 0xdb, 0x00, 0x43, 0x01, 0x2b, 0x2d,
    0x2d, 0x3c, 0x35, 0x3c, 0x76, 0x41, 0x41, 0x76, 0xf8, 0xa5, 0x8c, 0xa5, 0xf8, 0xf8, 0xf8, 0xf8,
    0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8,
    0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8,
    0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xff, 0xc0,
    0x00, 0x11, 0x08, 0x00, 0x00, 0x00, 0x00, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11,
    0x01, 0xff, 0xc4, 0x00, 0x1f, 0x00, 0x00, 0x01, 0x05, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09,
    0x0a, 0x0b, 0xff, 0xc4, 0x00, 0xb5, 0x10, 0x00, 0x02, 0x01, 0x03, 0x03, 0x02, 0x04, 0x03, 0x05,
    0x05, 0x04, 0x04, 0x00, 0x00, 0x01, 0x7d, 0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21,
    0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07, 0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08, 0x23,
    0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0, 0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16, 0x17,
    0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a,
    0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a,
    0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a,
    0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99,
    0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7,
    0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5,
    0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf1,
    0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa, 0xff, 0xc4, 0x00, 0x1f, 0x01, 0x00, 0x03,
    0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01,
    0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0xff, 0xc4, 0x00, 0xb5, 0x11, 0x00,
    0x02, 0x01, 0x02, 0x04, 0x04, 0x03, 0x04, 0x07, 0x05, 0x04, 0x04, 0x00, 0x01, 0x02, 0x77, 0x00,
    0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21, 0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71, 0x13,
    0x22, 0x32, 0x81, 0x08, 0x14, 0x42, 0x91, 0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0, 0x15,
    0x62, 0x72, 0xd1, 0x0a, 0x16, 0x24, 0x34, 0xe1, 0x25, 0xf1, 0x17, 0x18, 0x19, 0x1a, 0x26, 0x27,
    0x28, 0x29, 0x2a, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49,
    0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69,
    0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88,
    0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6,
    0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4,
    0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe2,
    0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9,
    0xfa, 0xff, 0xda, 0x00, 0x0c, 0x03, 0x01, 0x00, 0x02, 0x11, 0x03, 0x11, 0x00, 0x3f, 0x00,
];

/// Reconstructs a full JPEG from Telegram's `PhotoStrippedSize` payload.
pub fn decode_stripped_photo(bytes: &[u8]) -> Option<Vec<u8>> {
    if bytes.len() < 4 || bytes[0] != 0x01 || bytes[1] == 0 || bytes[2] == 0 {
        return None;
    }
    let mut out = Vec::with_capacity(STRIPPED_JPEG_HEADER.len() + bytes.len() - 3 + 2);
    out.extend_from_slice(&STRIPPED_JPEG_HEADER);
    out[164] = bytes[1];
    out[166] = bytes[2];
    out.extend_from_slice(&bytes[3..]);
    out.extend_from_slice(&[0xff, 0xd9]);
    Some(out)
}

/// Maps a Telegram error during link resolution to `(status, detail)` without
/// turning transient network or flood-wait errors into "deleted" or "not_joined".
pub fn classify_link_error(err: &TgError) -> (&'static str, &'static str) {
    match err {
        TgError::FileGone => ("deleted", "Tin đã bị xóa hoặc không còn xem được"),
        TgError::Flood(_) => ("unchecked", "Đang tạm dừng do giới hạn tốc độ Telegram"),
        TgError::Network | TgError::Internal | TgError::NotConnected => {
            ("unchecked", "Lỗi kết nối tạm thời, chưa kiểm tra được link")
        }
        TgError::Session => ("unchecked", "Phiên đăng nhập hết hạn, chưa kiểm tra được link"),
        TgError::Empty => ("text_only", "Tin đích không chứa video hợp lệ"),
        TgError::BadCode | TgError::BadPassword | TgError::RestartLogin | TgError::Closed => {
            ("unchecked", "Không thể kiểm tra link ở trạng thái hiện tại")
        }
    }
}

/// Cursor for independent, resumable pagination over `InputMessagesFilterUrl`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UrlCursor {
    pub offset_id: i32,
    pub link_index: usize,
}

#[derive(Debug, Clone)]
pub struct UrlPageItem<L> {
    pub message_id: i32,
    pub links: Vec<L>,
}

#[derive(Debug, Clone)]
pub struct UrlSearchResult<L> {
    pub items: Vec<UrlPageItem<L>>,
    /// True ONLY when Telegram returned `Messages::Messages` or `items.is_empty()`.
    /// A short page (`items.len() < limit`) is NOT complete if Telegram still has older results.
    pub complete: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UrlPageOutput<V> {
    pub resolved: Vec<V>,
    pub next_cursor: Option<UrlCursor>,
    pub has_unresolved: bool,
}

/// Paginates URL messages with a per-call link-resolution budget (`budget >= 1`).
/// If the budget runs out mid-page or mid-message, `next_cursor` points directly
/// to the first UNPROCESSED `(message_id + 1, link_index)` so no link is ever skipped.
pub async fn paginate_url_links<L, V, FSearch, FutSearch, FRes, FutRes>(
    start: UrlCursor,
    budget: usize,
    mut search: FSearch,
    mut resolve: FRes,
) -> Result<UrlPageOutput<V>, TgError>
where
    L: Clone,
    FSearch: FnMut(i32) -> FutSearch,
    FutSearch: Future<Output = Result<UrlSearchResult<L>, TgError>>,
    FRes: FnMut(i32, L) -> FutRes,
    FutRes: Future<Output = (bool, Vec<V>)>,
{
    let budget = budget.max(1);
    let page = search(start.offset_id).await?;
    let mut resolves_left = budget;
    let mut resolved = Vec::new();
    let mut has_unresolved = false;
    let mut min_id: Option<i32> = None;

    for (msg_idx, item) in page.items.iter().enumerate() {
        min_id = Some(min_id.map_or(item.message_id, |c| c.min(item.message_id)));
        let start_link = if msg_idx == 0 { start.link_index } else { 0 };
        for (l_idx, link) in item.links.iter().enumerate().skip(start_link) {
            if resolves_left == 0 {
                return Ok(UrlPageOutput {
                    resolved,
                    next_cursor: Some(UrlCursor {
                        offset_id: item.message_id.saturating_add(1),
                        link_index: l_idx,
                    }),
                    has_unresolved: true,
                });
            }
            resolves_left -= 1;
            let (unchecked, mut vids) = resolve(item.message_id, link.clone()).await;
            if unchecked {
                has_unresolved = true;
            }
            resolved.append(&mut vids);
        }
    }

    let next_cursor = if page.complete || page.items.is_empty() {
        None
    } else {
        min_id.map(|id| UrlCursor { offset_id: id, link_index: 0 })
    };
    Ok(UrlPageOutput { resolved, next_cursor, has_unresolved })
}

/// Safe ±9 message id window around an album anchor without `i32` overflow.
pub fn album_window_ids(msg_id: i32) -> std::ops::RangeInclusive<i32> {
    msg_id.saturating_sub(9).max(1)..=msg_id.saturating_add(9)
}

/// Bounded in-memory LRU cache for video thumbnails (never written to disk).
pub struct ThumbCache {
    max_bytes: usize,
    max_entries: usize,
    used_bytes: usize,
    order: VecDeque<(i64, i32)>,
    items: HashMap<(i64, i32), Vec<u8>>,
}

impl Default for ThumbCache {
    fn default() -> Self {
        Self::new(32 * 1024 * 1024, 256)
    }
}

impl ThumbCache {
    pub fn new(max_bytes: usize, max_entries: usize) -> Self {
        Self {
            max_bytes,
            max_entries,
            used_bytes: 0,
            order: VecDeque::new(),
            items: HashMap::new(),
        }
    }

    pub fn total_bytes(&self) -> usize {
        self.used_bytes
    }

    pub fn len(&self) -> usize {
        self.items.len()
    }

    pub fn get(&mut self, key: &(i64, i32)) -> Option<Vec<u8>> {
        let data = self.items.get(key)?.clone();
        self.order.retain(|k| k != key);
        self.order.push_back(*key);
        Some(data)
    }

    pub fn put(&mut self, key: (i64, i32), data: Vec<u8>) {
        if data.len() > self.max_bytes || self.max_entries == 0 {
            return;
        }
        if let Some(old) = self.items.remove(&key) {
            self.used_bytes = self.used_bytes.saturating_sub(old.len());
            self.order.retain(|k| k != &key);
        }
        while self.used_bytes + data.len() > self.max_bytes || self.items.len() >= self.max_entries {
            let Some(victim) = self.order.pop_front() else { break };
            if let Some(removed) = self.items.remove(&victim) {
                self.used_bytes = self.used_bytes.saturating_sub(removed.len());
            }
        }
        self.used_bytes += data.len();
        self.order.push_back(key);
        self.items.insert(key, data);
    }

    pub fn clear(&mut self) {
        self.order.clear();
        self.items.clear();
        self.used_bytes = 0;
    }
}

#[cfg(test)]
mod decision_tests {
    use super::*;
    use std::sync::Mutex as StdMutex;

    type Flow = LoginFlow<String, String>;

    async fn soon<T>(f: impl Future<Output = T>) -> T {
        tokio::time::timeout(Duration::from_secs(2), f).await.expect("login step hung")
    }

    async fn wrong_code(t: String) -> (String, CodeReply<String>) {
        (t, CodeReply::Failed(TgError::BadCode))
    }

    // Item 1: submitting at the wrong step must answer, not deadlock.
    #[tokio::test]
    async fn submit_at_the_wrong_step_returns_instead_of_hanging() {
        let flow = Flow::default();
        assert_eq!(soon(flow.submit_code(wrong_code)).await, Err(TgError::RestartLogin));
        assert_eq!(soon(flow.submit_password(|_| async { Ok(()) })).await, Err(TgError::RestartLogin));
        flow.code_sent(flow.epoch(), "tok".into()).await;
        assert_eq!(soon(flow.submit_password(|_| async { Ok(()) })).await, Err(TgError::RestartLogin));
        // And a code sent while the password is what is expected.
        let _ = soon(flow.submit_code(|t| async move { (t, CodeReply::Password("pw".to_string())) })).await;
        assert_eq!(soon(flow.submit_code(wrong_code)).await, Err(TgError::RestartLogin));
        assert_eq!(soon(flow.submit_password(|_| async { Ok(()) })).await, Ok(LoginStep::Done));
    }

    // Item 2: a wrong code (or password) leaves the login usable.
    #[tokio::test]
    async fn wrong_code_then_right_code_then_wrong_password_then_right() {
        let flow = Flow::default();
        flow.code_sent(flow.epoch(), "tok".into()).await;
        assert_eq!(soon(flow.submit_code(wrong_code)).await, Err(TgError::BadCode));
        let step = soon(flow.submit_code(|t| async move {
            assert_eq!(t, "tok");
            (t, CodeReply::Password("pw-token".to_string()))
        }))
        .await;
        assert_eq!(step, Ok(LoginStep::NeedPassword));
        let bad = soon(flow.submit_password(|t| async move { Err((Some(t), TgError::BadPassword)) })).await;
        assert_eq!(bad, Err(TgError::BadPassword));
        assert_eq!(soon(flow.submit_password(|_| async { Ok(()) })).await, Ok(LoginStep::Done));
    }

    #[tokio::test]
    async fn a_lost_password_token_says_start_over() {
        let flow = Flow::default();
        flow.code_sent(flow.epoch(), "tok".into()).await;
        let _ = flow.submit_code(|t| async move { (t, CodeReply::Password("pw".to_string())) }).await;
        let got = soon(flow.submit_password(|_| async { Err((None, TgError::Network)) })).await;
        assert_eq!(got, Err(TgError::RestartLogin));
    }

    #[tokio::test]
    async fn clearing_wins_over_a_call_in_flight() {
        let flow = Flow::default();
        flow.code_sent(flow.epoch(), "tok".into()).await;
        let _ = flow
            .submit_code(|t| async {
                flow.clear().await;
                (t, CodeReply::Failed(TgError::BadCode))
            })
            .await;
        assert_eq!(soon(flow.submit_code(wrong_code)).await, Err(TgError::RestartLogin));
    }

    // Item 3
    #[tokio::test]
    async fn channel_messages_use_the_channel_call_and_are_verified() {
        // (message id, chat) pairs as a server would answer them.
        let used = StdMutex::new(Vec::new());
        let ask = |is_channel: bool, answer: Vec<(i32, i64)>| {
            let used = &used;
            async move {
                fetch_one(is_channel, -100, 7, |ch| {
                    used.lock().unwrap().push(ch);
                    async move { Ok(answer) }
                }, |m| Some(*m))
                .await
            }
        };
        assert_eq!(ask(true, vec![(7, -100)]).await, Ok((7, -100)));
        assert_eq!(ask(false, vec![(7, -100)]).await, Ok((7, -100)));
        assert_eq!(*used.lock().unwrap(), vec![true, false]);
        // Same id from another chat, another id, or nothing: never played.
        for wrong in [vec![(7, 555)], vec![(8, -100)], vec![]] {
            assert_eq!(ask(true, wrong).await, Err(TgError::FileGone));
        }
    }

    // Item 5: two filters with unequal density lose and repeat nothing.
    #[tokio::test]
    async fn merged_paging_returns_every_video_once_in_order() {
        let videos: Vec<i32> = (1..=250).filter(|i| i % 3 == 0).rev().collect();
        let docs: Vec<i32> = (1..=900).filter(|i| i % 3 == 1).rev().collect();
        let lists = [videos, docs];
        let page = |which: usize, offset: i32| {
            let ids: Vec<i32> = lists[which]
                .iter()
                .copied()
                .filter(|id| offset == 0 || *id < offset)
                .take(SEARCH_LIMIT)
                .collect();
            // Every other document is a subtitle file, not a video.
            let found = ids.iter().copied().filter(|id| which == 0 || id % 2 == 0).map(|id| (id, id)).collect();
            let total = lists[which].len();
            async move { Ok(SearchPage { ids, videos: found, total }) }
        };
        let mut got = Vec::new();
        let mut offset = 0;
        let mut batches = 0;
        loop {
            let batch = merge_videos(offset, page).await.unwrap();
            got.extend(batch.videos);
            batches += 1;
            match batch.next {
                Some(n) => offset = n,
                None => break,
            }
            assert!(batches < 50, "paging must terminate");
        }
        let mut want: Vec<i32> = lists[0].iter().chain(lists[1].iter().filter(|i| *i % 2 == 0)).copied().collect();
        want.sort_by_key(|i| std::cmp::Reverse(*i));
        assert!(batches > 1);
        assert_eq!(got, want);
    }

    #[tokio::test]
    async fn topic_pages_are_followed_past_one_hundred() {
        let all = all_pages(|(_, _, after)| async move {
            let items: Vec<i32> = (after + 1..=230).take(100).collect();
            let next = items.last().filter(|l| **l < 230).map(|l| (0, 0, *l));
            Ok((items, next))
        })
        .await
        .unwrap();
        assert_eq!(all, (1..=230).collect::<Vec<i32>>());
    }

    // Item 7 (and 16)
    #[test]
    fn only_a_missing_forum_means_no_topics_and_only_videos_are_videos() {
        assert!(means_no_forum("CHANNEL_FORUM_MISSING"));
        for other in ["CHANNEL_PRIVATE", "PEER_ID_INVALID", "INTERNAL"] {
            assert!(!means_no_forum(other));
        }
        assert_eq!(video_kind(Some("a.MKV"), "application/octet-stream"), Some("MKV"));
        assert_eq!(video_kind(Some("Tập 1. Abc"), "video/mp4"), Some("MP4"));
        assert_eq!(video_kind(None, "video/x-matroska"), Some("MKV"));
        assert_eq!(video_kind(Some("sub.srt"), ""), None);
        assert_eq!(video_kind(None, ""), None);
        assert_eq!(video_kind(Some("a.zip"), "application/zip"), None);
    }

    // Item 8
    #[tokio::test]
    async fn logout_only_claims_revoked_when_telegram_said_so() {
        let ok = || async { Ok::<(), TgError>(()) };
        let up = |a: bool| async move { Ok::<bool, TgError>(a) };
        let down = || async { Err::<bool, TgError>(TgError::Network) };
        // Not connected, session stored, network down: the old code said true.
        assert!(!revoke_session(false, Ok(true), down(), ok()).await);
        assert!(!revoke_session(false, Err(()), up(true), ok()).await);
        assert!(!revoke_session(true, Ok(true), up(true), async { Err(TgError::Network) }).await);
        let connected_then_revoked = StdMutex::new(false);
        assert!(revoke_session(false, Ok(true), up(true), async {
            *connected_then_revoked.lock().unwrap() = true;
            Ok(())
        })
        .await);
        assert!(*connected_then_revoked.lock().unwrap(), "must connect and really revoke");
        assert!(revoke_session(false, Ok(false), down(), ok()).await, "nothing was signed in");
    }

    // Item 12
    #[test]
    fn only_a_confirmed_revocation_deletes_the_session() {
        for (answer, code, deletes) in [
            (Ok(false), TgError::Session, true),
            (Ok(true), TgError::Internal, false),
            (Err(TgError::Network), TgError::Network, false),
        ] {
            let mut deleted = false;
            assert_eq!(confirm_revoked(answer, || deleted = true), code);
            assert_eq!(deleted, deletes);
        }
    }

    // Item 14
    #[tokio::test]
    async fn a_session_that_cannot_be_stored_is_revoked() {
        let mut revoked = false;
        let got = persist_or_revoke(Err("keychain_write_failed".into()), async {
            revoked = true;
            Ok(())
        })
        .await;
        assert_eq!(got, Err("keychain_write_failed".to_string()));
        assert!(revoked);
    }

    struct Script {
        len: StdMutex<u64>,
        replies: StdMutex<VecDeque<TgError>>,
        calls: StdMutex<Vec<(u64, u64)>>,
        started: Instant,
    }

    impl Script {
        fn new(replies: Vec<TgError>) -> Arc<Self> {
            Arc::new(Self {
                len: StdMutex::new(10),
                replies: StdMutex::new(replies.into()),
                calls: Default::default(),
                started: Instant::now(),
            })
        }
        fn calls(&self) -> Vec<(u64, u64)> {
            self.calls.lock().unwrap().clone()
        }
    }

    impl ChunkSource for Script {
        fn total_len(&self) -> u64 {
            *self.len.lock().unwrap()
        }
        fn fetch_chunk(&self, index: u64) -> ChunkFuture<'_> {
            Box::pin(async move {
                self.calls.lock().unwrap().push((index, self.started.elapsed().as_secs()));
                match self.replies.lock().unwrap().pop_front() {
                    Some(e) => Err(e),
                    None => Ok(vec![7; 10]),
                }
            })
        }
    }

    fn file(src: &Arc<Script>) -> (ChunkedFile, Arc<FloodGate>) {
        let gate = Arc::new(FloodGate::default());
        (ChunkedFile::new(src.clone(), gate.clone()), gate)
    }

    // Item 10
    #[tokio::test(start_paused = true)]
    async fn short_flood_is_held_and_the_same_chunk_read_again() {
        let src = Script::new(vec![TgError::Flood(60)]);
        let (f, _) = file(&src);
        assert_eq!(f.read_range(0, 9).await, Ok(vec![7; 10]));
        assert_eq!(src.calls(), vec![(0, 0), (0, 60)]);
    }

    #[tokio::test(start_paused = true)]
    async fn long_flood_fails_at_once_without_waiting() {
        let src = Script::new(vec![TgError::Flood(61)]);
        let (f, gate) = file(&src);
        let start = Instant::now();
        assert_eq!(f.read_range(0, 9).await, Err(TgError::Flood(61)));
        assert_eq!(f.read_range(0, 9).await, Err(TgError::Flood(61)));
        assert_eq!(start.elapsed().as_secs(), 0);
        assert_eq!(src.calls().len(), 1, "nothing is sent while the deadline runs");
        assert_eq!(gate.check().await, Err(TgError::Flood(61)));
        assert_eq!(f.last_error(), Some(TgError::Flood(61)));
    }

    // Item 11
    #[tokio::test(start_paused = true)]
    async fn network_error_is_retried_exactly_once_after_a_second() {
        let src = Script::new(vec![TgError::Network]);
        assert_eq!(file(&src).0.read_range(0, 9).await, Ok(vec![7; 10]));
        assert_eq!(src.calls(), vec![(0, 0), (0, 1)]);
        let src = Script::new(vec![TgError::Network, TgError::Network]);
        assert_eq!(file(&src).0.read_range(0, 9).await, Err(TgError::Network));
        assert_eq!(src.calls().len(), 2);
    }

    // Item 13
    #[tokio::test]
    async fn size_is_fixed_at_open() {
        let src = Script::new(vec![]);
        let (f, _) = file(&src);
        *src.len.lock().unwrap() = 0;
        assert_eq!(f.total_len(), 10);
    }

    // Item 9
    #[tokio::test]
    async fn clearing_the_registry_stops_a_stream_already_running() {
        let src = Script::new(vec![]);
        let f = Arc::new(file(&src).0);
        let reg = StreamRegistry::default();
        reg.publish(f.clone(), "video/mp4").await;
        f.read_range(0, 9).await.unwrap();
        reg.clear().await;
        assert_eq!(f.read_range(0, 9).await, Err(TgError::Closed), "not even from cache");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex as StdMutex;

    /// Deterministic bytes so a range can be checked without storing the file.
    fn byte_at(pos: u64) -> u8 {
        (pos % 251) as u8
    }

    struct FakeSource {
        len: u64,
        /// Every chunk index asked for, in order.
        asked: StdMutex<Vec<u64>>,
        fail_with: StdMutex<Option<TgError>>,
        refreshes: AtomicU64,
    }

    impl FakeSource {
        fn new(len: u64) -> Arc<Self> {
            Arc::new(Self {
                len,
                asked: StdMutex::new(Vec::new()),
                fail_with: StdMutex::new(None),
                refreshes: AtomicU64::new(0),
            })
        }
        fn asked(&self) -> Vec<u64> {
            self.asked.lock().unwrap().clone()
        }
    }

    impl ChunkSource for FakeSource {
        fn total_len(&self) -> u64 {
            self.len
        }
        fn fetch_chunk(&self, index: u64) -> ChunkFuture<'_> {
            Box::pin(async move {
                self.asked.lock().unwrap().push(index);
                if let Some(e) = self.fail_with.lock().unwrap().take() {
                    return Err(e);
                }
                let base = index * CHUNK_SIZE;
                let n = CHUNK_SIZE.min(self.len.saturating_sub(base));
                Ok((0..n).map(|i| byte_at(base + i)).collect())
            })
        }
        fn refresh(&self) -> ChunkFuture<'_> {
            Box::pin(async move {
                self.refreshes.fetch_add(1, Ordering::SeqCst);
                Ok(Vec::new())
            })
        }
    }

    fn file_of(len: u64) -> (Arc<FakeSource>, ChunkedFile) {
        let src = FakeSource::new(len);
        let f = ChunkedFile::new(src.clone(), Arc::new(FloodGate::default()));
        (src, f)
    }

    fn expected(start: u64, end: u64) -> Vec<u8> {
        (start..=end).map(byte_at).collect()
    }

    #[tokio::test]
    async fn reads_start_middle_end_and_single_byte() {
        let len = CHUNK_SIZE * 3 + 777;
        for (start, end) in [(0, 10), (CHUNK_SIZE + 5, CHUNK_SIZE + 9), (len - 5, len - 1), (42, 42)] {
            let (_, f) = file_of(len);
            assert_eq!(f.read_range(start, end).await.unwrap(), expected(start, end), "range {start}-{end}");
        }
    }

    #[tokio::test]
    async fn range_across_two_chunks_is_stitched() {
        let len = CHUNK_SIZE * 2;
        let (src, f) = file_of(len);
        let (start, end) = (CHUNK_SIZE - 3, CHUNK_SIZE + 2);
        assert_eq!(f.read_range(start, end).await.unwrap(), expected(start, end));
        assert_eq!(src.asked(), vec![0, 1]);
    }

    #[tokio::test]
    async fn seek_to_middle_skips_every_earlier_chunk() {
        let len = CHUNK_SIZE * 40;
        let (src, f) = file_of(len);
        let start = CHUNK_SIZE * 20;
        f.read_range(start, start + 100).await.unwrap();
        assert_eq!(src.asked(), vec![20], "no chunk before the seek point may be read");
    }

    #[tokio::test]
    async fn repeated_reads_hit_the_cache() {
        let (src, f) = file_of(CHUNK_SIZE * 2);
        f.read_range(0, 10).await.unwrap();
        f.read_range(20, 30).await.unwrap();
        assert_eq!(src.asked(), vec![0], "second read of chunk 0 must not refetch");
    }

    #[tokio::test]
    async fn cache_never_exceeds_the_ceiling() {
        let len = CHUNK_SIZE * (MAX_CACHED_CHUNKS as u64 + 20);
        let (_, f) = file_of(len);
        for i in 0..(MAX_CACHED_CHUNKS as u64 + 20) {
            f.read_range(i * CHUNK_SIZE, i * CHUNK_SIZE + 1).await.unwrap();
        }
        assert_eq!(f.cached_chunks().await, MAX_CACHED_CHUNKS);
    }

    #[tokio::test]
    async fn stale_file_reference_is_refreshed_once() {
        let (src, f) = file_of(CHUNK_SIZE);
        *src.fail_with.lock().unwrap() = Some(TgError::FileGone);
        assert_eq!(f.read_range(0, 10).await.unwrap(), expected(0, 10));
        assert_eq!(src.refreshes.load(Ordering::SeqCst), 1);
        assert_eq!(src.asked(), vec![0, 0], "exactly one retry");
    }

    #[tokio::test]
    async fn refresh_failure_is_not_retried_again() {
        struct AlwaysGone;
        impl ChunkSource for AlwaysGone {
            fn total_len(&self) -> u64 {
                CHUNK_SIZE
            }
            fn fetch_chunk(&self, _: u64) -> ChunkFuture<'_> {
                Box::pin(async { Err(TgError::FileGone) })
            }
            fn refresh(&self) -> ChunkFuture<'_> {
                Box::pin(async { Err(TgError::FileGone) })
            }
        }
        let f = ChunkedFile::new(Arc::new(AlwaysGone), Arc::new(FloodGate::default()));
        assert_eq!(f.read_range(0, 10).await, Err(TgError::FileGone));
    }

    #[tokio::test(start_paused = true)]
    async fn flood_gate_holds_every_request_until_the_deadline() {
        let gate = Arc::new(FloodGate::default());
        let src = FakeSource::new(CHUNK_SIZE * 4);
        let f = ChunkedFile::new(src.clone(), gate.clone());
        gate.record(30).await;
        assert_eq!(gate.remaining_secs().await, 30);

        let read = tokio::spawn({
            let f = Arc::new(f);
            async move { f.read_range(0, 10).await }
        });
        tokio::time::sleep(Duration::from_secs(29)).await;
        assert!(src.asked().is_empty(), "no request may go out before the deadline");
        tokio::time::sleep(Duration::from_secs(2)).await;
        assert!(read.await.unwrap().is_ok());
        assert_eq!(src.asked(), vec![0]);
    }

    #[tokio::test]
    async fn out_of_range_is_rejected() {
        let (_, f) = file_of(100);
        assert!(f.read_range(100, 200).await.is_err());
        assert!(f.read_range(10, 5).await.is_err());
    }

    #[tokio::test]
    async fn only_the_newest_token_resolves() {
        let reg = StreamRegistry::default();
        let (_, f1) = file_of(CHUNK_SIZE);
        let (_, f2) = file_of(CHUNK_SIZE);
        let old = reg.publish(Arc::new(f1), "video/mp4").await;
        let new = reg.publish(Arc::new(f2), "video/x-matroska").await;
        assert!(reg.take_if(&old).await.is_none(), "opening another video must void the old token");
        assert_eq!(reg.take_if(&new).await.unwrap().1, "video/x-matroska");
        assert!(reg.take_if("not-a-token").await.is_none());
        reg.clear().await;
        assert!(reg.take_if(&new).await.is_none(), "logout must void the token");
    }

    #[test]
    fn mime_follows_the_container_only() {
        assert_eq!(mime_for_name("Tam.The.E01.1080p.mp4"), "video/mp4");
        assert_eq!(mime_for_name("Tam.The.E04.2160p.MKV"), "video/x-matroska");
        assert_eq!(mime_for_name("no-extension"), "video/mp4");
    }

    #[test]
    fn error_codes_carry_no_detail() {
        for e in [TgError::Flood(99), TgError::Network, TgError::FileGone, TgError::Session, TgError::Internal] {
            assert!(e.code().starts_with("telegram_"));
            assert!(!e.code().contains("99"));
        }
    }
}

#[path = "telegram_live.rs"]
pub mod live;

/// The trial only reads. This scans both source files for calls that would
/// write to Telegram, so a later edit cannot quietly add one.
#[cfg(test)]
mod topic_date_tests {
    #[test]
    fn topic_activity_is_the_newest_message_not_the_creation_date() {
        let dates = [(7, 2_000)].into();
        assert_eq!(super::topic_activity(&dates, 7, 100), (Some(2_000), 2_000));
        assert_eq!(super::topic_activity(&dates, 8, 100), (None, 100));
    }
}

#[cfg(test)]
mod dc_tests {
    use super::*;
    use std::sync::Mutex as StdMutex;

    const HOME: i32 = 2;

    /// Datacenter 4 refuses until the login is copied (or forever).
    #[derive(Default)]
    struct Dc {
        copies: AuthCopies,
        made: StdMutex<u32>,
        asked: StdMutex<Vec<i32>>,
        stubborn: bool,
        copy_error: Option<TgError>,
        migrate_from_1: bool,
    }

    impl Dc {
        async fn read(&self, dc: i32) -> Result<(u8, i32), TgError> {
            get_from_dc(
                &self.copies,
                HOME,
                dc,
                |dc| async move {
                    self.asked.lock().unwrap().push(dc);
                    let refused = self.stubborn || *self.made.lock().unwrap() == 0;
                    tokio::task::yield_now().await;
                    match dc {
                        1 if self.migrate_from_1 => Err(FileCallError::Migrate(4)),
                        _ if refused => Err(FileCallError::AuthMissing),
                        _ => Ok(7),
                    }
                },
                |_| async move {
                    tokio::task::yield_now().await;
                    if let Some(e) = &self.copy_error {
                        return Err(e.clone());
                    }
                    *self.made.lock().unwrap() += 1;
                    Ok(())
                },
            )
            .await
        }
    }

    #[tokio::test]
    async fn another_datacenter_gets_the_login_copied_then_reads() {
        let dc = Dc::default();
        assert_eq!(dc.read(4).await, Ok((7, 4)));
        assert_eq!((*dc.made.lock().unwrap(), dc.asked.lock().unwrap().clone()), (1, vec![4, 4]));
    }

    #[tokio::test]
    async fn two_reads_at_once_copy_the_login_once() {
        let dc = Dc::default();
        assert_eq!(tokio::join!(dc.read(4), dc.read(4)), (Ok((7, 4)), Ok((7, 4))));
        assert_eq!(*dc.made.lock().unwrap(), 1);
    }

    #[tokio::test]
    async fn a_datacenter_that_still_refuses_is_asked_once_more_and_no_more() {
        let dc = Dc { stubborn: true, ..Default::default() };
        assert_eq!(dc.read(4).await, Err(TgError::Internal));
        assert_eq!((*dc.made.lock().unwrap(), dc.asked.lock().unwrap().len()), (1, 2));
    }

    #[tokio::test]
    async fn file_migrate_moves_to_the_named_datacenter() {
        let dc = Dc { migrate_from_1: true, ..Default::default() };
        assert_eq!(dc.read(1).await, Ok((7, 4)));
        assert_eq!(dc.asked.lock().unwrap().clone(), vec![1, 4, 4]);
    }

    #[tokio::test]
    async fn endless_migration_stops() {
        let copies = AuthCopies::default();
        let asked = StdMutex::new(0);
        let res = get_from_dc(
            &copies,
            HOME,
            1,
            |dc| {
                *asked.lock().unwrap() += 1;
                async move { Err::<(), _>(FileCallError::Migrate(dc + 1)) }
            },
            |_| async { Ok(()) },
        )
        .await;
        assert_eq!((res, *asked.lock().unwrap()), (Err(TgError::Internal), 3));
    }

    #[tokio::test]
    async fn the_home_datacenter_refusing_is_a_dead_session() {
        let dc = Dc::default();
        assert_eq!(dc.read(HOME).await, Err(TgError::Session));
        assert_eq!(*dc.made.lock().unwrap(), 0);
    }

    struct Remote(Dc);
    impl ChunkSource for Remote {
        fn total_len(&self) -> u64 {
            1
        }
        fn fetch_chunk(&self, _: u64) -> ChunkFuture<'_> {
            Box::pin(async move { self.0.read(4).await.map(|_| vec![0]) })
        }
    }

    #[tokio::test]
    async fn a_flood_while_copying_the_login_reaches_the_shared_deadline() {
        let flood = Arc::new(FloodGate::default());
        let src = Remote(Dc { copy_error: Some(TgError::Flood(300)), ..Default::default() });
        let file = ChunkedFile::new(Arc::new(src), flood.clone());
        assert_eq!(file.read_range(0, 0).await, Err(TgError::Flood(300)));
        assert!(flood.remaining_secs().await > 290);
    }

    struct Silent;
    impl ChunkSource for Silent {
        fn total_len(&self) -> u64 {
            1
        }
        fn fetch_chunk(&self, _: u64) -> ChunkFuture<'_> {
            Box::pin(std::future::pending())
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_silent_chunk_read_times_out_and_frees_the_cache() {
        let file = ChunkedFile::new(Arc::new(Silent), Default::default());
        for _ in 0..2 {
            let res = tokio::time::timeout(Duration::from_secs(60), file.read_range(0, 0)).await;
            assert_eq!(res.expect("the read hung"), Err(TgError::Network));
        }
    }
}

#[cfg(test)]
mod topic_of_tests {
    use super::topic_of;

    #[test]
    fn a_message_maps_to_its_topic_or_to_nothing_certain() {
        assert_eq!(topic_of(None), Some(1), "General has no reply header");
        assert_eq!(topic_of(Some((false, None, Some(40)))), Some(1), "a reply inside General");
        assert_eq!(topic_of(Some((true, None, Some(7)))), Some(7));
        assert_eq!(topic_of(Some((true, Some(7), Some(90)))), Some(7), "a reply inside topic 7");
        assert_eq!(topic_of(Some((true, None, None))), None);
    }
}

#[cfg(test)]
mod v3_tests {
    use super::{base64_encode, decode_stripped_photo, extract_tme_links, parse_tme_url, ThumbCache, TmeTarget};

    #[test]
    fn parses_valid_tme_links_and_hidden_entities() {
        assert_eq!(
            parse_tme_url("https://t.me/c/4307086989/1/791").unwrap().target,
            TmeTarget::Channel { channel_id: 4307086989, topic_id: Some(1), msg_id: 791 }
        );
        assert_eq!(
            parse_tme_url("t.me/c/4307086989/791").unwrap().target,
            TmeTarget::Channel { channel_id: 4307086989, topic_id: None, msg_id: 791 }
        );
        assert_eq!(
            parse_tme_url("https://t.me/melacsub/4120").unwrap().target,
            TmeTarget::Username { username: "melacsub".into(), msg_id: 4120 }
        );
        assert!(parse_tme_url("https://t.me/+AbCdEfGh").is_none());
        assert!(parse_tme_url("https://t.me/joinchat/AbCdEf").is_none());

        let links = extract_tme_links(
            "S1 https://t.me/c/4307086989/1/791 xem ngay",
            &["https://t.me/c/4307086989/1/791", "https://t.me/melacsub/4120"],
        );
        assert_eq!(links.len(), 2);
        assert_eq!(links[0].url, "t.me/c/4307086989/1/791");
        assert_eq!(links[1].url, "t.me/melacsub/4120");
    }

    #[test]
    fn thumb_cache_evicts_oldest_and_clears() {
        let mut cache = ThumbCache::new(10, 4);
        cache.put((1, 1), vec![1; 4]);
        cache.put((1, 2), vec![2; 4]);
        // Touch (1, 1) so (1, 2) becomes oldest.
        assert_eq!(cache.get(&(1, 1)).unwrap().len(), 4);
        cache.put((1, 3), vec![3; 4]);
        assert!(cache.get(&(1, 2)).is_none());
        assert!(cache.get(&(1, 1)).is_some());
        assert_eq!(cache.total_bytes(), 8);
        cache.clear();
        assert_eq!(cache.total_bytes(), 0);
        assert_eq!(cache.len(), 0);
    }

    #[test]
    fn stripped_photo_and_base64_encode_produce_valid_jpeg_bounds() {
        let jpeg = decode_stripped_photo(&[0x01, 22, 40, 0xaa, 0xbb]).unwrap();
        assert_eq!(&jpeg[0..2], &[0xff, 0xd8]);
        assert_eq!(&jpeg[jpeg.len() - 2..], &[0xff, 0xd9]);
        assert_eq!(jpeg[164], 22);
        assert_eq!(jpeg[166], 40);
        assert_eq!(base64_encode(b"hi"), "aGk=");
    }

    #[test]
    fn transient_errors_stay_unchecked_and_album_window_never_overflows() {
        use super::{album_window_ids, classify_link_error, TgError};
        assert_eq!(classify_link_error(&TgError::Network).0, "unchecked");
        assert_eq!(classify_link_error(&TgError::Flood(30)).0, "unchecked");
        assert_eq!(classify_link_error(&TgError::FileGone).0, "deleted");
        let w = album_window_ids(i32::MAX);
        assert_eq!(*w.start(), i32::MAX - 9);
        assert_eq!(*w.end(), i32::MAX);
        let low = album_window_ids(2);
        assert_eq!(*low.start(), 1);
        assert_eq!(*low.end(), 11);
    }

    #[tokio::test]
    async fn url_pagination_finds_16th_and_41st_links_16_in_one_msg_and_short_pages() {
        use super::{paginate_url_links, UrlCursor, UrlPageItem, UrlSearchResult};

        // Case 1: 16 URL messages (1 link each) with budget=15 -> 16th link found on page 2.
        let items16: Vec<_> = (1..=16)
            .rev()
            .map(|id| UrlPageItem { message_id: id, links: vec![format!("L{id}")] })
            .collect();
        let mut cursor = Some(UrlCursor { offset_id: 0, link_index: 0 });
        let mut got16 = Vec::new();
        while let Some(c) = cursor {
            let out = paginate_url_links(
                c,
                15,
                |off| {
                    let slice: Vec<_> = items16
                        .iter()
                        .filter(|i| off == 0 || i.message_id < off)
                        .cloned()
                        .collect();
                    async move { Ok(UrlSearchResult { items: slice, complete: true }) }
                },
                |_mid, l| async move { (false, vec![l]) },
            )
            .await
            .unwrap();
            got16.extend(out.resolved);
            cursor = out.next_cursor;
        }
        assert_eq!(got16.len(), 16);
        assert_eq!(got16.last().unwrap(), "L1");

        // Case 2: 41 URL messages across 2 search pages (40 + 1) + short page with complete=false.
        let items41: Vec<_> = (1..=41)
            .rev()
            .map(|id| UrlPageItem { message_id: id, links: vec![format!("U{id}")] })
            .collect();
        let mut cursor = Some(UrlCursor { offset_id: 0, link_index: 0 });
        let mut got41 = Vec::new();
        while let Some(c) = cursor {
            let out = paginate_url_links(
                c,
                15,
                |off| {
                    // Simulate short page of 10 items even though more exist (`complete: false`).
                    let slice: Vec<_> = items41
                        .iter()
                        .filter(|i| off == 0 || i.message_id < off)
                        .take(10)
                        .cloned()
                        .collect();
                    let complete = slice.is_empty();
                    async move { Ok(UrlSearchResult { items: slice, complete }) }
                },
                |_mid, l| async move { (false, vec![l]) },
            )
            .await
            .unwrap();
            got41.extend(out.resolved);
            cursor = out.next_cursor;
        }
        assert_eq!(got41.len(), 41);
        assert_eq!(got41.last().unwrap(), "U1");

        // Case 3: 16 links inside ONE message -> resumes at link_index=15 without skipping.
        let one_msg = UrlPageItem {
            message_id: 500,
            links: (0..16).map(|i| format!("M{i}")).collect(),
        };
        let out1 = paginate_url_links(
            UrlCursor { offset_id: 0, link_index: 0 },
            15,
            |_| {
                let it = one_msg.clone();
                async move { Ok(UrlSearchResult { items: vec![it], complete: true }) }
            },
            |_mid, l| async move { (false, vec![l]) },
        )
        .await
        .unwrap();
        assert_eq!(out1.resolved.len(), 15);
        assert_eq!(out1.next_cursor, Some(UrlCursor { offset_id: 501, link_index: 15 }));
        let out2 = paginate_url_links(
            out1.next_cursor.unwrap(),
            15,
            |off| {
                assert_eq!(off, 501);
                let it = one_msg.clone();
                async move { Ok(UrlSearchResult { items: vec![it], complete: true }) }
            },
            |_mid, l| async move { (false, vec![l]) },
        )
        .await
        .unwrap();
        assert_eq!(out2.resolved, vec!["M15".to_string()]);
        assert_eq!(out2.next_cursor, None);
    }
}

#[cfg(test)]
mod read_only_tests {
    const FORBIDDEN: &[&str] = &[
        "SendMessage", "SendMedia", "EditMessage", "DeleteMessages", "DeleteHistory", "ForwardMessages",
        "JoinChannel", "LeaveChannel", "ImportChatInvite", "ReadHistory", "mark_as_read", "send_message",
        "send_file", "delete_dialog", "clear_mentions",
    ];

    #[test]
    fn nothing_here_writes_to_telegram() {
        let own = include_str!("telegram.rs");
        // Skip this test's own list of names.
        let own = own.split("mod read_only_tests").next().expect("module marker present");
        for body in [own, include_str!("telegram_live.rs")] {
            for name in FORBIDDEN {
                assert!(!body.contains(name), "the trial must stay read-only, found `{name}`");
            }
        }
    }
}
