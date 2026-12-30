//! The live connection to Telegram. Everything that talks to the network, and
//! the only place the app keys and session are held. Decisions live in the
//! parent module, where they are tested.

use super::{
    album_window_ids, all_pages, base64_encode, classify_link_error, decode_stripped_photo,
    cut_part, extract_tme_links, fetch_one, link_spots, LinkSpot, PartItem, PartKind, PartStop, PART_LIMIT, read_after, get_from_dc, means_no_forum, merge_videos, paginate_url_links,
    part_topic, topic_activity, topic_of, video_kind, within, AuthCopies, ChunkFuture, ChunkSource,
    ChunkedFile, CodeReply, FileCallError, FloodGate, LoginFlow, LoginStep, ParsedTmeLink,
    SearchPage, TgError, ThumbCache, TmeTarget, UrlCursor, UrlPageItem, UrlSearchResult,
    VideoBatch, CHUNK_SIZE, SEARCH_LIMIT,
};
use grammers_client::client::{DialogIter, LoginToken, PasswordToken};
use grammers_client::peer::Peer;
use grammers_client::session::storages::MemorySession;
use grammers_client::session::types::{PeerId, PeerKind, PeerRef};
use grammers_client::session::{Session, SessionData};
use grammers_client::{tl, Client, InvocationError, SenderPool, SignInError};
use std::collections::HashMap;
use std::future::Future;
use std::sync::Arc;
use tokio::sync::Mutex;

pub const APP_KEYS_ID: &str = "telegram/app";
pub const SESSION_ID: &str = "telegram/session";

fn map_err(err: &InvocationError) -> TgError {
    match err {
        InvocationError::Rpc(rpc) if rpc.is("FLOOD_WAIT") || rpc.is("FLOOD_PREMIUM_WAIT") => {
            TgError::Flood(u64::from(rpc.value.unwrap_or(60)))
        }
        InvocationError::Rpc(rpc) if rpc.code == 401 && !rpc.is("SESSION_PASSWORD_NEEDED") => TgError::Session,
        InvocationError::Rpc(rpc)
            if rpc.is("FILE_REFERENCE_*") || rpc.is("MSG_ID_INVALID") || rpc.is("CHANNEL_PRIVATE") =>
        {
            TgError::FileGone
        }
        InvocationError::Io(_) | InvocationError::Transport(_) => TgError::Network,
        _ => TgError::Internal,
    }
}

async fn timed<T>(f: impl Future<Output = Result<T, InvocationError>>) -> Result<T, TgError> {
    within(f).await?.map_err(|e| map_err(&e))
}

// --- session in the keychain --------------------------------------------
//
// Only the home datacenter's authorization key is stored: 256 bytes as 512
// hex characters. Windows caps a keychain item at 2560 bytes, and keys for
// other datacenters are regenerated on demand anyway.

pub fn session_to_string(home_dc: i32, auth_key: &[u8; 256]) -> String {
    let mut out = format!("v1:{home_dc}:");
    for b in auth_key {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

pub fn session_from_string(raw: &str) -> Option<(i32, [u8; 256])> {
    let rest = raw.strip_prefix("v1:")?;
    let (dc, hex) = rest.split_once(':')?;
    let dc: i32 = dc.parse().ok()?;
    if hex.len() != 512 {
        return None;
    }
    let mut key = [0u8; 256];
    for (i, slot) in key.iter_mut().enumerate() {
        *slot = u8::from_str_radix(hex.get(i * 2..i * 2 + 2)?, 16).ok()?;
    }
    Some((dc, key))
}

fn session_with(stored: Option<(i32, [u8; 256])>) -> MemorySession {
    let mut data = SessionData::default();
    if let Some((dc, key)) = stored {
        data.home_dc = dc;
        if let Some(opt) = data.dc_options.get_mut(&dc) {
            opt.auth_key = Some(key);
        }
    }
    MemorySession::from(data)
}

/// Current session as a keychain string, or `None` before the key exists.
fn export(session: &MemorySession) -> Option<String> {
    let dc = session.home_dc_id().ok()?;
    let key = session.dc_option(dc).ok()??.auth_key?;
    Some(session_to_string(dc, &key))
}

struct Conn {
    client: Client,
    session: Arc<MemorySession>,
    api_id: i32,
    api_hash: String,
}

#[derive(Default)]
pub struct Live {
    pub flood: Arc<FloodGate>,
    conn: Mutex<Option<Conn>>,
    /// Serialises `connect`, so two calls never open two pools.
    connecting: Mutex<()>,
    login: LoginFlow<LoginToken, Box<PasswordToken>>,
    /// Chats from the last `list_chats`, so opening a topic or a video does
    /// not scan the dialog list again. Keyed by the id the UI holds.
    peers: Mutex<HashMap<i64, PeerRef>>,
    /// Where the dialog list stopped, so "older" goes on from there.
    older: Mutex<Option<DialogIter>>,
    auth_copies: Arc<AuthCopies>,
    /// Bounded RAM-only thumbnail cache, cleared on disconnect/logout.
    thumbs: Mutex<ThumbCache>,
    /// Session-only username -> bot_api_dialog_id (Some if joined, None if not).
    usernames: Mutex<HashMap<String, Option<i64>>>,
}

impl Live {
    /// Opens the connection, or reuses the one for the same app keys. Never
    /// called while the feature is off.
    pub async fn connect(&self, api_id: i32, api_hash: &str, stored_session: Option<&str>) -> Result<bool, TgError> {
        let _one = self.connecting.lock().await;
        let existing = {
            let guard = self.conn.lock().await;
            guard.as_ref().map(|c| (c.client.clone(), c.api_id == api_id && c.api_hash == api_hash))
        };
        match existing {
            Some((client, true)) => return timed(client.is_authorized()).await,
            Some(_) => self.disconnect().await,
            None => {}
        }
        let session = Arc::new(session_with(stored_session.and_then(session_from_string)));
        let pool = SenderPool::with_configuration(
            Arc::clone(&session),
            api_id,
            grammers_client::sender::ConnectionParams {
                // grammers must not retry on its own: one shared deadline
                // drives every wait, so the countdown in the UI is honest.
                retry_policy: Box::new(grammers_client::sender::NoRetries),
                ..Default::default()
            },
        );
        let SenderPool { runner, handle, .. } = pool;
        tokio::spawn(runner.run());
        let client = Client::new(handle);
        match timed(client.is_authorized()).await {
            Ok(authorized) => {
                *self.conn.lock().await = Some(Conn { client, session, api_id, api_hash: api_hash.to_string() });
                Ok(authorized)
            }
            Err(e) => {
                client.disconnect();
                Err(self.flood.note(e).await)
            }
        }
    }

    pub async fn is_connected(&self) -> bool {
        self.conn.lock().await.is_some()
    }

    /// Asks the home datacenter whether this session still works.
    pub async fn is_authorized(&self) -> Result<bool, TgError> {
        let client = self.client().await?;
        timed(client.is_authorized()).await
    }

    /// Session string to put in the keychain, once there is one.
    pub async fn session_string(&self) -> Option<String> {
        export(&self.conn.lock().await.as_ref()?.session)
    }

    /// Clone the handle and drop the lock, so a slow Telegram call never
    /// blocks another command.
    async fn client(&self) -> Result<Client, TgError> {
        let guard = self.conn.lock().await;
        Ok(guard.as_ref().ok_or(TgError::NotConnected)?.client.clone())
    }

    pub async fn request_code(&self, phone: &str) -> Result<(), TgError> {
        let (client, api_hash) = {
            let guard = self.conn.lock().await;
            let conn = guard.as_ref().ok_or(TgError::NotConnected)?;
            (conn.client.clone(), conn.api_hash.clone())
        };
        self.flood.check().await?;
        let epoch = self.login.epoch();
        match timed(client.request_login_code(phone, &api_hash)).await {
            Ok(token) => {
                self.login.code_sent(epoch, token).await;
                Ok(())
            }
            Err(e) => Err(self.flood.note(e).await),
        }
    }

    pub async fn submit_code(&self, code: &str) -> Result<LoginStep, TgError> {
        let client = self.client().await?;
        self.flood.check().await?;
        let code = code.to_string();
        let flood = Arc::clone(&self.flood);
        self.login
            .submit_code(|token| async move {
                let reply = match within(client.sign_in(&token, &code)).await {
                    Err(e) => CodeReply::Failed(e),
                    Ok(res) => match res {
                        Ok(_) => CodeReply::Done,
                        Err(SignInError::PasswordRequired(pw)) => CodeReply::Password(Box::new(pw)),
                        Err(SignInError::InvalidCode) => CodeReply::Failed(TgError::BadCode),
                        Err(SignInError::Other(e)) => CodeReply::Failed(flood.note(map_err(&e)).await),
                        Err(_) => CodeReply::Failed(TgError::Internal),
                    },
                };
                (token, reply)
            })
            .await
    }

    pub async fn submit_password(&self, password: &str) -> Result<LoginStep, TgError> {
        let client = self.client().await?;
        // Checked before the token is taken: a running wait must not cost it.
        self.flood.check().await?;
        let password = password.to_string();
        let flood = Arc::clone(&self.flood);
        self.login
            .submit_password(|token| async move {
                let res = within(client.check_password(*token, password)).await.map_err(|e| (None, e))?;
                match res {
                    Ok(_) => Ok(()),
                    Err(SignInError::InvalidPassword(again)) => Err((Some(Box::new(again)), TgError::BadPassword)),
                    Err(SignInError::Other(e)) => Err((None, flood.note(map_err(&e)).await)),
                    Err(_) => Err((None, TgError::Internal)),
                }
            })
            .await
    }

    /// Revokes the session on Telegram. `Err` when nothing could be revoked.
    pub async fn sign_out(&self) -> Result<(), TgError> {
        let client = self.client().await?;
        timed(client.sign_out()).await.map(|_| ())
    }

    pub async fn disconnect(&self) {
        if let Some(conn) = self.conn.lock().await.take() {
            conn.client.disconnect();
        }
        self.login.clear().await;
        self.peers.lock().await.clear();
        self.thumbs.lock().await.clear();
        self.usernames.lock().await.clear();
        *self.older.lock().await = None;
    }

    pub async fn clear_thumbs(&self) {
        self.thumbs.lock().await.clear();
    }

    // --- listing --------------------------------------------------------

    /// The next 200 conversations, groups and channels only. `older` goes on
    /// from the last call; otherwise the list starts again from the newest.
    pub async fn list_chats(&self, older: bool) -> Result<ChatPage, TgError> {
        let client = self.client().await?;
        self.flood.check().await?;
        let held = if older { self.older.lock().await.take() } else { None };
        // "Older" with nothing held (after a reconnect) starts from the top;
        // the UI merges by id, so nothing doubles.
        let fresh = held.is_none();
        let mut iter = held.unwrap_or_else(|| client.iter_dialogs());
        let mut chats = Vec::new();
        let mut peers = HashMap::new();
        let mut seen = 0;
        let mut more = true;
        let mut failed = None;
        while seen < 200 {
            match within(iter.next()).await {
                Ok(Ok(Some(dialog))) => {
                    seen += 1;
                    let kind = match dialog.peer() {
                        Peer::Channel(_) => "channel",
                        Peer::Group(g) if matches!(&g.raw, tl::enums::Chat::Channel(c) if c.forum) => "forum",
                        Peer::Group(_) => "group",
                        _ => continue,
                    };
                    let peer = dialog.peer_ref();
                    // The signed form keeps group 5 and channel 5 apart.
                    let Some(id) = peer.id.bot_api_dialog_id() else { continue };
                    peers.insert(id, peer);
                    chats.push(ChatInfo { id, name: dialog.peer().name().unwrap_or("").to_string(), kind });
                }
                Ok(Ok(None)) => {
                    more = false;
                    break;
                }
                Ok(Err(e)) => {
                    failed = Some(self.flood.note(map_err(&e)).await);
                    break;
                }
                Err(e) => {
                    failed = Some(e);
                    break;
                }
            }
        }
        {
            let mut known = self.peers.lock().await;
            if fresh {
                *known = peers;
            } else {
                known.extend(peers);
            }
        }
        // A failed "older" call keeps its place; what it did read is returned.
        if let Some(e) = failed {
            if !older {
                return Err(e);
            }
            *self.older.lock().await = Some(iter);
            return if chats.is_empty() { Err(e) } else { Ok(ChatPage { chats, more: true }) };
        }
        *self.older.lock().await = more.then_some(iter);
        Ok(ChatPage { chats, more })
    }

    async fn peer_of(&self, chat_id: i64) -> Result<PeerRef, TgError> {
        self.peers.lock().await.get(&chat_id).cloned().ok_or(TgError::FileGone)
    }

    /// Forum topics, newest activity first. An empty list means the chat has
    /// no topics, and the caller shows a single "all messages" entry.
    pub async fn list_topics(&self, chat_id: i64) -> Result<Vec<TopicInfo>, TgError> {
        let client = self.client().await?;
        let peer = self.peer_of(chat_id).await?;
        // A basic group cannot have topics; no need to ask.
        if peer.id.kind() != PeerKind::Channel {
            return Ok(Vec::new());
        }
        all_pages(|(offset_date, offset_id, offset_topic)| {
            let (client, peer, flood) = (client.clone(), peer.clone(), Arc::clone(&self.flood));
            async move {
                flood.check().await?;
                let req = tl::functions::messages::GetForumTopics {
                    peer: tl::enums::InputPeer::from(&peer),
                    q: None,
                    offset_date,
                    offset_id,
                    offset_topic,
                    limit: 100,
                };
                let res = match within(client.invoke(&req)).await? {
                    Ok(r) => r,
                    Err(InvocationError::Rpc(rpc)) if means_no_forum(&rpc.name) => return Ok((Vec::new(), None)),
                    Err(e) => return Err(flood.note(map_err(&e)).await),
                };
                let tl::enums::messages::ForumTopics::Topics(res) = res;
                // Activity is the date of each topic's newest message;
                // `ForumTopic.date` is when the topic was created.
                let dates: HashMap<i32, i32> = res.messages.iter().filter_map(id_and_date).collect();
                let names = sender_names(&res.users);
                let last: HashMap<i32, Preview> =
                    res.messages.iter().filter_map(|m| Some((id_and_date(m)?.0, preview_of(m, &names)))).collect();
                let raw = res.topics.len();
                let mut next = None;
                let mut items = Vec::new();
                for topic in res.topics {
                    let tl::enums::ForumTopic::Topic(t) = topic else { continue };
                    let (date, offset_date) = topic_activity(&dates, t.top_message, t.date);
                    next = Some((offset_date, t.top_message, t.id));
                    let preview = last.get(&t.top_message).cloned().unwrap_or_default();
                    items.push(TopicInfo { id: t.id, title: t.title, date, preview });
                }
                Ok((items, next.filter(|_| raw >= 100)))
            }
        })
        .await
    }

    /// One batch of videos, older than `offset_id` (0 for the newest), plus
    /// independent, resumable pagination over `InputMessagesFilterUrl` (`url_cursor`).
    pub async fn list_videos(
        &self,
        chat_id: i64,
        top_msg_id: Option<i32>,
        offset_id: i32,
        url_cursor: Option<UrlCursor>,
        skip_videos: bool,
        skip_urls: bool,
    ) -> Result<VideoListPage, TgError> {
        let client = self.client().await?;
        let peer = self.peer_of(chat_id).await?;
        let batch = if skip_videos {
            VideoBatch { videos: Vec::new(), next: None, total: 0 }
        } else {
            merge_videos(offset_id, |which, offset_id| {
                let (client, peer, flood) = (client.clone(), peer.clone(), Arc::clone(&self.flood));
                async move {
                    let (messages, count, _) = search(&client, &peer, &flood, top_msg_id, which, offset_id).await?;
                    Ok(SearchPage {
                        ids: messages.iter().filter_map(id_and_date).map(|(id, _)| id).collect(),
                        videos: messages.iter().filter_map(|m| video_of(m, chat_id)).map(|v| (v.message_id, v)).collect(),
                        total: count,
                    })
                }
            })
            .await?
        };

        let mut videos = batch.videos;
        let mut seen_msgs: std::collections::HashSet<(i64, i32)> =
            videos.iter().map(|v| (v.source_chat_id, v.message_id)).collect();
        let mut seen_docs: std::collections::HashSet<String> =
            videos.iter().filter(|v| !v.document_id.is_empty()).map(|v| v.document_id.clone()).collect();
        let mut url_next_offset = None;
        let mut has_unresolved_links = false;
        let mut link_error = None;
        let parts = Arc::new(Mutex::new(Vec::<PartLink>::new()));
        // Where every listed link points, noted before videos are deduplicated.
        let marks = Arc::new(Mutex::new(Vec::<LinkMark>::new()));

        if !skip_urls {
            let start = url_cursor.unwrap_or(UrlCursor { offset_id: 0, link_index: 0 });
            let seen_urls = Arc::new(Mutex::new(std::collections::HashSet::<String>::new()));
            let res = paginate_url_links(
                start,
                15,
                |off| {
                    let (client, peer, flood) = (client.clone(), peer.clone(), Arc::clone(&self.flood));
                    let marks = Arc::clone(&marks);
                    async move {
                        let (url_msgs, _, complete) =
                            search_with_limit(&client, &peer, &flood, top_msg_id, 2, off, 40).await?;
                        // `c/` links need no lookup, so those past the resolve budget count too.
                        let mut seen_marks = Vec::new();
                        let items = url_msgs
                            .iter()
                            .filter_map(|m| {
                                let (id, _) = id_and_date(m)?;
                                let cap = message_text(m);
                                let spots = message_spots(m);
                                let links = message_tme_links(m)
                                    .into_iter()
                                    .inspect(|l| seen_marks.extend(channel_mark(l)))
                                    .map(|l| {
                                        let spot = spots.iter().find(|s| s.url == l.url).cloned();
                                        (l, cap.clone(), spot)
                                    })
                                    .collect();
                                Some(UrlPageItem { message_id: id, links })
                            })
                            .collect();
                        marks.lock().await.extend(seen_marks);
                        Ok(UrlSearchResult { items, complete })
                    }
                },
                |mid, (link, origin_caption, spot)| {
                    let client = client.clone();
                    let parts = Arc::clone(&parts);
                    let marks = Arc::clone(&marks);
                    let seen_urls = Arc::clone(&seen_urls);
                    async move {
                        if !seen_urls.lock().await.insert(link.url.clone()) {
                            return (false, Vec::new());
                        }
                        let resolved = self.resolve_tme_link(&client, &link, Some(origin_caption)).await;
                        marks.lock().await.extend(resolved.target);
                        if let Some(part) = resolved.part {
                            let (label, start) = spot.map_or_else(Default::default, |s| (s.label, s.start));
                            let PartRef { chat_id, message_id, title } = part;
                            parts.lock().await.push(PartLink { url: link.url, label, chat_id, message_id, title, origin_id: mid, start });
                        }
                        (resolved.status == "unchecked", resolved.videos)
                    }
                },
            )
            .await;

            match res {
                Ok(out) => {
                    let mut linked = Vec::new();
                    for v in out.resolved {
                        let fresh_msg = seen_msgs.insert((v.source_chat_id, v.message_id));
                        let fresh_doc = v.document_id.is_empty() || seen_docs.insert(v.document_id.clone());
                        if fresh_msg && fresh_doc {
                            linked.push(v);
                        }
                    }
                    if !linked.is_empty() {
                        linked.extend(videos);
                        videos = linked;
                    }
                    url_next_offset = out.next_cursor;
                    has_unresolved_links = out.has_unresolved;
                }
                Err(TgError::Session) => return Err(TgError::Session),
                Err(e) => {
                    link_error = Some(e.code().to_string());
                    has_unresolved_links = true;
                    url_next_offset = Some(start);
                }
            }
        }

        let parts = std::mem::take(&mut *parts.lock().await);
        let marks = std::mem::take(&mut *marks.lock().await);
        Ok(VideoListPage {
            videos,
            parts,
            marks,
            next_offset: batch.next,
            url_next_offset,
            total: batch.total,
            has_unresolved_links,
            link_error,
        })
    }

    /// One page of chat messages (40 newest or older than `offset_id`), read-only.
    pub async fn list_messages(
        &self,
        chat_id: i64,
        top_msg_id: Option<i32>,
        offset_id: i32,
    ) -> Result<MessageBatch, TgError> {
        let client = self.client().await?;
        let peer = self.peer_of(chat_id).await?;
        self.flood.check().await?;
        let req = tl::functions::messages::Search {
            peer: tl::enums::InputPeer::from(&peer),
            q: String::new(),
            from_id: None,
            saved_peer_id: None,
            saved_reaction: None,
            top_msg_id,
            filter: tl::enums::MessagesFilter::InputMessagesFilterEmpty,
            min_date: 0,
            max_date: 0,
            offset_id,
            add_offset: 0,
            limit: 40,
            max_id: 0,
            min_id: 0,
            hash: 0,
        };
        let res = match within(client.invoke(&req)).await? {
            Ok(r) => r,
            Err(e) => return Err(self.flood.note(map_err(&e)).await),
        };
        let complete = matches!(res, tl::enums::messages::Messages::Messages(_));
        let (messages, users, _chats, count) = messages_full(res);
        let names = sender_names(&users);
        let mut out = Vec::with_capacity(messages.len());
        let mut min_id: Option<i32> = None;
        for m in &messages {
            if let Some((id, _)) = id_and_date(m) {
                min_id = Some(min_id.map_or(id, |cur| cur.min(id)));
            }
            let parsed = message_tme_links(m);
            let spots = message_spots(m);
            let origin_caption = message_text(m);
            let mut links = Vec::with_capacity(parsed.len());
            for link in parsed {
                let mut res_link = self.resolve_tme_link(&client, &link, Some(origin_caption.clone())).await;
                if let Some(spot) = spots.iter().find(|s| s.url == link.url) {
                    (res_link.label, res_link.start, res_link.end) = (spot.label.clone(), spot.start, spot.end);
                }
                links.push(res_link);
            }
            out.push(message_to_info(m, chat_id, &names, links));
        }
        let next_offset = if complete || messages.len() < 40 { None } else { min_id };
        Ok(MessageBatch { messages: out, next_offset, total: count })
    }

    /// The message `anchor_id` and one read of what was posted after it in the
    /// same topic, oldest first, cut by `cut_part`. Read-only, on tap only.
    pub async fn read_part(
        &self,
        chat_id: i64,
        anchor_id: i32,
        after: Option<i32>,
        had_video: bool,
        skip: Option<i32>,
        stops: &[i32],
    ) -> Result<PartPage, TgError> {
        let client = self.client().await?;
        let peer = self.peer_of(chat_id).await?;
        self.flood.check().await?;
        let chat = peer.id.bot_api_dialog_id().ok_or(TgError::FileGone)?;
        let found = fetch_one(
            peer.id.kind() == PeerKind::Channel,
            chat,
            anchor_id,
            |is_channel| {
                let (client, peer) = (&client, &peer);
                async move {
                    let id = vec![tl::enums::InputMessage::Id(tl::types::InputMessageId { id: anchor_id })];
                    let res = if is_channel {
                        let channel = tl::enums::InputChannel::from(peer);
                        timed(client.invoke(&tl::functions::channels::GetMessages { channel, id })).await?
                    } else {
                        timed(client.invoke(&tl::functions::messages::GetMessages { id })).await?
                    };
                    let (messages, users, _, _) = messages_full(res);
                    let names = sender_names(&users);
                    Ok(messages.into_iter().map(|m| (part_message(&m, &names), m)).collect::<Vec<_>>())
                }
            },
            |(_, m)| match m {
                tl::enums::Message::Message(m) => {
                    Some((m.id, PeerId::from(m.peer_id.clone()).bot_api_dialog_id()?))
                }
                _ => None,
            },
        )
        .await;
        let (anchor, anchor_raw) = match found {
            Ok(found) => found,
            Err(e) => return Err(self.flood.note(e).await),
        };
        let topic = part_topic(reply_header(&anchor_raw), || async {
          if peer.id.kind() == PeerKind::Channel {
            self.flood.check().await?;
            let req = tl::functions::messages::GetForumTopics {
                peer: tl::enums::InputPeer::from(&peer), q: None,
                offset_date: 0, offset_id: 0, offset_topic: 0, limit: 1,
            };
            match within(client.invoke(&req)).await? {
                Ok(_) => Ok(true),
                Err(InvocationError::Rpc(rpc)) if means_no_forum(&rpc.name) => Ok(false),
                Err(e) => Err(self.flood.note(map_err(&e)).await),
            }
          } else { Ok(false) }
        }).await?;
        let from = after.unwrap_or(anchor_id).max(anchor_id);
        self.flood.check().await?;
        // A negative `add_offset` turns the page around: the messages just after `from`.
        let req = tl::functions::messages::Search {
            peer: tl::enums::InputPeer::from(&peer),
            q: String::new(),
            from_id: None,
            saved_peer_id: None,
            saved_reaction: None,
            top_msg_id: topic,
            filter: tl::enums::MessagesFilter::InputMessagesFilterEmpty,
            min_date: 0,
            max_date: 0,
            offset_id: from.saturating_add(1),
            add_offset: -(PART_LIMIT as i32),
            limit: PART_LIMIT as i32,
            max_id: 0,
            min_id: from,
            hash: 0,
        };
        let mut names = HashMap::new();
        let head = |m: &tl::enums::Message| Some((id_and_date(m)?.0, topic_of(reply_header(m))));
        let (messages, full, raw_after) = read_after(from, topic, head, |_| async {
            let res = match within(client.invoke(&req)).await? {
                Ok(r) => r,
                Err(e) => return Err(self.flood.note(map_err(&e)).await),
            };
            let (messages, users, _, _) = messages_full(res);
            names = sender_names(&users);
            Ok(messages)
        })
        .await?;
        let items: Vec<PartItem> = messages.iter().filter_map(|m| part_item(m, chat_id)).collect();
        let mut cut = cut_part(&items, stops, from, had_video, skip, full);
        if full && items.is_empty() {
            cut.after = raw_after;
        }
        let by_id = |id: i32| messages.iter().find(|m| id_and_date(m).is_some_and(|(i, _)| i == id));
        let videos = cut
            .videos
            .iter()
            .filter_map(|id| {
                let mut v = video_of(by_id(*id)?, chat_id)?;
                v.source_type = "linked";
                Some(v)
            })
            .collect();
        let (reason, stop_id, skip) = match cut.stop {
            PartStop::Text(id) => ("text", Some(id), Some(id)),
            PartStop::Link(id) => ("link", Some(id), Some(id)),
            PartStop::End => ("end", None, None),
            PartStop::Limit => ("limit", None, None),
        };
        Ok(PartPage {
            anchor,
            videos,
            reason,
            stop: stop_id.and_then(by_id).map(|m| part_message(m, &names)),
            next: (cut.stop != PartStop::End).then_some(PartNext { after: cut.after, had_video: cut.had_video, skip }),
        })
    }

    /// Resolves a single `t.me` link strictly via joined peers (never joins or opens URLs).
    async fn resolve_tme_link(
        &self,
        client: &Client,
        link: &ParsedTmeLink,
        origin_caption: Option<String>,
    ) -> LinkInfo {
        let target_chat_id = match &link.target {
            TmeTarget::Channel { channel_id, .. } => {
                PeerId::channel(*channel_id).and_then(|p| p.bot_api_dialog_id())
            }
            TmeTarget::Username { username, .. } => match self.resolve_joined_username(client, username).await {
                Ok(id) => id,
                Err(e) => {
                    let (status, detail) = classify_link_error(&e);
                    return LinkInfo { url: link.url.clone(), status, detail: Some(detail.into()), videos: Vec::new(), ..Default::default() };
                }
            },
        };
        let msg_id = match &link.target {
            TmeTarget::Channel { msg_id, .. } | TmeTarget::Username { msg_id, .. } => *msg_id,
        };
        let Some(target_chat) = target_chat_id else {
            let is_user = matches!(link.target, TmeTarget::Username { .. });
            return LinkInfo {
                url: link.url.clone(),
                status: if is_user { "channel_not_followed" } else { "not_joined" },
                detail: Some(if is_user {
                    "Kênh công khai bạn chưa theo dõi — app không tự theo dõi".into()
                } else {
                    "Nhóm bạn chưa tham gia — app không tự vào nhóm".into()
                }),
                videos: Vec::new(),
                ..Default::default()
            };
        };
        let target = Some(LinkMark { chat_id: target_chat, message_id: msg_id });
        let Ok(peer) = self.peer_of(target_chat).await else {
            return LinkInfo {
                url: link.url.clone(),
                status: "not_joined",
                detail: Some("Nhóm bạn chưa tham gia — app không tự vào nhóm".into()),
                videos: Vec::new(),
                target,
                ..Default::default()
            };
        };
        if let Err(e) = self.flood.check().await {
            let (status, detail) = classify_link_error(&e);
            return LinkInfo { url: link.url.clone(), status, detail: Some(detail.into()), videos: Vec::new(), target, ..Default::default() };
        }
        let ids = vec![tl::enums::InputMessage::Id(tl::types::InputMessageId { id: msg_id })];
        let is_channel = peer.id.kind() == PeerKind::Channel;
        let raw_res = if is_channel {
            let channel = tl::enums::InputChannel::from(&peer);
            within(client.invoke(&tl::functions::channels::GetMessages { channel, id: ids })).await
        } else {
            within(client.invoke(&tl::functions::messages::GetMessages { id: ids })).await
        };
        let res = match raw_res {
            Ok(Ok(r)) => r,
            Ok(Err(e)) => {
                let err = self.flood.note(map_err(&e)).await;
                let (status, detail) = classify_link_error(&err);
                return LinkInfo { url: link.url.clone(), status, detail: Some(detail.into()), videos: Vec::new(), target, ..Default::default() };
            }
            Err(err) => {
                let err = self.flood.note(err).await;
                let (status, detail) = classify_link_error(&err);
                return LinkInfo { url: link.url.clone(), status, detail: Some(detail.into()), videos: Vec::new(), target, ..Default::default() };
            }
        };
        let msgs = messages_of(res).0;
        let target_msg = msgs.into_iter().find(|m| match m {
            tl::enums::Message::Message(mm) => {
                mm.id == msg_id && PeerId::from(mm.peer_id.clone()).bot_api_dialog_id() == Some(target_chat)
            }
            _ => false,
        });
        let Some(target_msg) = target_msg else {
            return LinkInfo {
                url: link.url.clone(),
                status: "deleted",
                detail: Some("Tin đã bị xóa hoặc không còn xem được".into()),
                videos: Vec::new(),
                target,
                ..Default::default()
            };
        };
        let grouped_id = match &target_msg {
            tl::enums::Message::Message(m) => m.grouped_id,
            _ => None,
        };
        let mut videos = Vec::new();
        if let Some(gid) = grouped_id {
            if self.flood.check().await.is_ok() {
                let around: Vec<tl::enums::InputMessage> = album_window_ids(msg_id)
                    .map(|id| tl::enums::InputMessage::Id(tl::types::InputMessageId { id }))
                    .collect();
                let album_raw = if is_channel {
                    let channel = tl::enums::InputChannel::from(&peer);
                    within(client.invoke(&tl::functions::channels::GetMessages { channel, id: around })).await
                } else {
                    within(client.invoke(&tl::functions::messages::GetMessages { id: around })).await
                };
                match album_raw {
                    Ok(Ok(album_res)) => {
                        for am in messages_of(album_res).0 {
                            let same_group = matches!(&am, tl::enums::Message::Message(m)
                                if m.grouped_id == Some(gid)
                                && PeerId::from(m.peer_id.clone()).bot_api_dialog_id() == Some(target_chat));
                            if same_group {
                                if let Some(mut v) = video_of(&am, target_chat) {
                                    v.source_type = "linked";
                                    v.source_url = Some(link.url.clone());
                                    v.link_caption = origin_caption.clone();
                                    videos.push(v);
                                }
                            }
                        }
                    }
                    Ok(Err(e)) => { let _ = self.flood.note(map_err(&e)).await; }
                    Err(e) => { let _ = self.flood.note(e).await; }
                }
            }
        }
        if videos.is_empty() {
            if let Some(mut v) = video_of(&target_msg, target_chat) {
                v.source_type = "linked";
                v.source_url = Some(link.url.clone());
                v.link_caption = origin_caption;
                videos.push(v);
            }
        }
        if videos.is_empty() {
            return LinkInfo {
                url: link.url.clone(),
                status: "text_only",
                detail: Some("Tin đích chỉ có chữ, không chứa video đính kèm".into()),
                videos,
                part: Some(PartRef { chat_id: target_chat, message_id: msg_id, title: first_line(&target_msg) }),
                target,
                ..Default::default()
            };
        }
        LinkInfo { url: link.url.clone(), status: "ok", detail: None, videos, target, ..Default::default() }
    }

    /// Checks whether a public username corresponds to a chat already joined by the user.
    /// Never negative-caches `None` so newly loaded older dialogs remain discoverable.
    async fn resolve_joined_username(&self, client: &Client, username: &str) -> Result<Option<i64>, TgError> {
        let key = username.to_ascii_lowercase();
        if let Some(Some(cached)) = self.usernames.lock().await.get(&key).copied() {
            return Ok(Some(cached));
        }
        self.flood.check().await?;
        let res = match within(client.invoke(&tl::functions::contacts::ResolveUsername {
            username: username.to_string(),
            referer: None,
        }))
        .await?
        {
            Ok(r) => r,
            Err(e) => return Err(self.flood.note(map_err(&e)).await),
        };
        let tl::enums::contacts::ResolvedPeer::Peer(resolved) = res;
        let mut found: Option<i64> = None;
        let peers = self.peers.lock().await;
        for c in &resolved.chats {
            if let tl::enums::Chat::Channel(ch) = c {
                if let Some(dialog_id) = PeerId::channel(ch.id).and_then(|p| p.bot_api_dialog_id()) {
                    if peers.contains_key(&dialog_id) {
                        found = Some(dialog_id);
                        break;
                    }
                }
            }
        }
        drop(peers);
        if let Some(id) = found {
            self.usernames.lock().await.insert(key, Some(id));
        }
        Ok(found)
    }

    /// Downloads a small video thumbnail into the bounded RAM cache (never to disk).
    pub async fn fetch_thumb(&self, chat_id: i64, message_id: i32) -> Result<Option<String>, TgError> {
        if let Some(cached) = self.thumbs.lock().await.get(&(chat_id, message_id)) {
            return Ok(Some(format!("data:image/jpeg;base64,{}", base64_encode(&cached))));
        }
        self.flood.check().await?;
        let (client, home_dc) = {
            let guard = self.conn.lock().await;
            let conn = guard.as_ref().ok_or(TgError::NotConnected)?;
            (conn.client.clone(), conn.session.home_dc_id().map_err(|_| TgError::Internal)?)
        };
        let peer = self.peer_of(chat_id).await?;
        let (doc, _) = match fetch_document(&client, &peer, message_id, chat_id).await {
            Ok(found) => found,
            Err(e) => return Err(self.flood.note(e).await),
        };
        let Some(thumb_type) = pick_thumb_size(&doc) else {
            return Ok(None);
        };
        let location = tl::enums::InputFileLocation::InputDocumentFileLocation(
            tl::types::InputDocumentFileLocation {
                id: doc.id,
                access_hash: doc.access_hash,
                file_reference: doc.file_reference.clone(),
                thumb_size: thumb_type,
            },
        );
        let request = tl::functions::upload::GetFile {
            precise: false,
            cdn_supported: false,
            location,
            offset: 0,
            limit: 512 * 1024,
        };
        let (res, _) = match get_from_dc(
            &self.auth_copies,
            home_dc,
            doc.dc_id,
            |dc| {
                let request = &request;
                let client = client.clone();
                async move { client.invoke_in_dc(dc, request).await.map_err(file_err) }
            },
            |dc| copy_auth(&client, dc),
        )
        .await
        {
            Ok(r) => r,
            Err(e) => return Err(self.flood.note(e).await),
        };
        let bytes = match res {
            tl::enums::upload::File::File(f) => f.bytes,
            tl::enums::upload::File::CdnRedirect(_) => return Ok(None),
        };
        if bytes.is_empty() {
            return Ok(None);
        }
        let encoded = format!("data:image/jpeg;base64,{}", base64_encode(&bytes));
        self.thumbs.lock().await.put((chat_id, message_id), bytes);
        Ok(Some(encoded))
    }

    /// One page of a whole-chat search, reduced to the topics it proves have
    /// video (`which`: 0 videos, 1 files) or `t.me` links (`which`: 2 urls).
    pub async fn scan_topics(&self, chat_id: i64, which: usize, offset_id: i32) -> Result<ScanPage, TgError> {
        let client = self.client().await?;
        let peer = self.peer_of(chat_id).await?;
        let (messages, total, complete) = search(&client, &peer, &self.flood, None, which, offset_id).await?;
        let mut topics = Vec::new();
        let mut link_topics = Vec::new();
        let mut unknown = 0;
        if which == 2 {
            for m in messages.iter().filter(|m| !message_tme_links(m).is_empty()) {
                match topic_of(reply_header(m)) {
                    Some(t) if !link_topics.contains(&t) => link_topics.push(t),
                    Some(_) => {}
                    None => unknown += 1,
                }
            }
        } else {
            for m in messages.iter().filter(|m| video_of(m, chat_id).is_some()) {
                match topic_of(reply_header(m)) {
                    Some(t) if !topics.contains(&t) => topics.push(t),
                    Some(_) => {}
                    None => unknown += 1,
                }
            }
        }
        let lowest = messages.iter().filter_map(id_and_date).map(|(id, _)| id).min();
        Ok(ScanPage { topics, link_topics, unknown, total, next: lowest.filter(|_| !complete) })
    }

    /// Makes one video playable. Returns the file and its container label.
    pub async fn open(&self, chat_id: i64, message_id: i32) -> Result<(Arc<ChunkedFile>, VideoInfo), TgError> {
        let (client, home_dc) = {
            let guard = self.conn.lock().await;
            let conn = guard.as_ref().ok_or(TgError::NotConnected)?;
            (conn.client.clone(), conn.session.home_dc_id().map_err(|_| TgError::Internal)?)
        };
        let peer = self.peer_of(chat_id).await?;
        self.flood.check().await?;
        let (doc, info) = match fetch_document(&client, &peer, message_id, chat_id).await {
            Ok(found) => found,
            Err(e) => return Err(self.flood.note(e).await),
        };
        let size = u64::try_from(doc.size).ok().filter(|s| *s > 0).ok_or(TgError::Empty)?;
        let src = Arc::new(Document {
            client,
            peer,
            chat_id,
            message_id,
            size,
            doc: Mutex::new(doc),
            home_dc,
            auth_copies: Arc::clone(&self.auth_copies),
        });
        Ok((Arc::new(ChunkedFile::new(src, Arc::clone(&self.flood))), info))
    }
}

/// A group or channel the Owner is in.
#[derive(serde::Serialize)]
pub struct ChatInfo {
    pub id: i64,
    pub name: String,
    /// "channel", "forum" (a group with topics) or "group".
    pub kind: &'static str,
}

#[derive(serde::Serialize)]
pub struct ChatPage {
    pub chats: Vec<ChatInfo>,
    /// There are older conversations not listed yet.
    pub more: bool,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanPage {
    pub topics: Vec<i32>,
    pub link_topics: Vec<i32>,
    /// Videos whose topic could not be told.
    pub unknown: u32,
    /// Telegram's count for this filter.
    pub total: usize,
    pub next: Option<i32>,
}

/// The newest message of a topic, as the topic list already returns it.
#[derive(serde::Serialize, Clone, Default)]
pub struct Preview {
    pub sender: String,
    /// First line of its text or caption.
    pub text: String,
    pub video: bool,
    pub service: bool,
}

#[derive(serde::Serialize)]
pub struct TopicInfo {
    pub id: i32,
    pub title: String,
    /// Newest message in the topic, unix seconds.
    pub date: Option<i64>,
    pub preview: Preview,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoListPage {
    pub videos: Vec<VideoInfo>,
    pub parts: Vec<PartLink>,
    pub marks: Vec<LinkMark>,
    pub next_offset: Option<i32>,
    pub url_next_offset: Option<UrlCursor>,
    pub total: usize,
    pub has_unresolved_links: bool,
    pub link_error: Option<String>,
}

#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct VideoInfo {
    pub message_id: i32,
    pub document_id: String,
    pub source_chat_id: i64,
    pub source_type: &'static str,
    pub source_url: Option<String>,
    pub link_caption: Option<String>,
    pub file_name: Option<String>,
    pub caption: String,
    /// Album id, as text: it does not fit a JS number.
    pub grouped_id: Option<String>,
    pub size: i64,
    /// Seconds, when Telegram says so.
    pub duration: Option<i64>,
    pub date: i64,
    /// Container only. Telegram does not tell us the codec.
    pub kind: &'static str,
    pub stripped_thumb: Option<String>,
    pub has_thumb: bool,
}

#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PartRef {
    pub chat_id: i64,
    pub message_id: i32,
    /// First line of the target message.
    pub title: String,
}

/// The message one link points at.
#[derive(serde::Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LinkMark {
    pub chat_id: i64,
    pub message_id: i32,
}

/// The mark of a `t.me/c/` link; a username link needs its chat looked up first.
fn channel_mark(link: &ParsedTmeLink) -> Option<LinkMark> {
    let TmeTarget::Channel { channel_id, msg_id, .. } = &link.target else { return None };
    let chat_id = PeerId::channel(*channel_id)?.bot_api_dialog_id()?;
    Some(LinkMark { chat_id, message_id: *msg_id })
}

/// A part found while listing a topic's videos.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PartLink {
    pub url: String,
    pub label: String,
    pub chat_id: i64,
    pub message_id: i32,
    pub title: String,
    /// The listing message and the place in it, for ordering.
    pub origin_id: i32,
    pub start: usize,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PartMessage {
    pub message_id: i32,
    pub sender: String,
    pub text: String,
    pub date: i64,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PartNext {
    pub after: i32,
    pub had_video: bool,
    pub skip: Option<i32>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PartPage {
    pub anchor: PartMessage,
    pub videos: Vec<VideoInfo>,
    /// "text", "link", "end" or "limit".
    pub reason: &'static str,
    pub stop: Option<PartMessage>,
    pub next: Option<PartNext>,
}

#[derive(serde::Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct LinkInfo {
    pub url: String,
    /// Words beside the link, and its UTF-16 span in the message text.
    pub label: String,
    pub start: usize,
    pub end: usize,
    /// Set when the target has no video of its own: it opens as a part.
    pub part: Option<PartRef>,
    /// Set once the chat is known, whatever became of the message.
    pub target: Option<LinkMark>,
    pub status: &'static str,
    pub detail: Option<String>,
    pub videos: Vec<VideoInfo>,
}

#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct MessageInfo {
    pub message_id: i32,
    pub sender: String,
    pub text: String,
    pub date: i64,
    pub service: bool,
    pub video: Option<VideoInfo>,
    pub links: Vec<LinkInfo>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageBatch {
    pub messages: Vec<MessageInfo>,
    pub next_offset: Option<i32>,
    pub total: usize,
}

fn id_and_date(msg: &tl::enums::Message) -> Option<(i32, i32)> {
    match msg {
        tl::enums::Message::Message(m) => Some((m.id, m.date)),
        tl::enums::Message::Service(m) => Some((m.id, m.date)),
        tl::enums::Message::Empty(_) => None,
    }
}

/// Messages and Telegram's total count for the query.
fn messages_of(res: tl::enums::messages::Messages) -> (Vec<tl::enums::Message>, usize) {
    let (msgs, _, _, count) = messages_full(res);
    (msgs, count)
}

fn messages_full(
    res: tl::enums::messages::Messages,
) -> (Vec<tl::enums::Message>, Vec<tl::enums::User>, Vec<tl::enums::Chat>, usize) {
    use tl::enums::messages::Messages;
    match res {
        Messages::Messages(m) => {
            let n = m.messages.len();
            (m.messages, m.users, m.chats, n)
        }
        Messages::Slice(m) => {
            let c = m.count.max(0) as usize;
            (m.messages, m.users, m.chats, c)
        }
        Messages::ChannelMessages(m) => {
            let c = m.count.max(0) as usize;
            (m.messages, m.users, m.chats, c)
        }
        Messages::NotModified(_) => (Vec::new(), Vec::new(), Vec::new(), 0),
    }
}

fn document_of(msg: &tl::enums::Message) -> Option<tl::types::Document> {
    let tl::enums::Message::Message(msg) = msg else { return None };
    match msg.media.as_ref()? {
        tl::enums::MessageMedia::Document(d) => match d.document.as_ref()? {
            tl::enums::Document::Document(doc) => Some(doc.clone()),
            tl::enums::Document::Empty(_) => None,
        },
        _ => None,
    }
}

fn pick_thumb_size(doc: &tl::types::Document) -> Option<String> {
    let thumbs = doc.thumbs.as_ref()?;
    for preferred in ["m", "s", "x", "y"] {
        for t in thumbs {
            match t {
                tl::enums::PhotoSize::Size(s) if s.r#type == preferred => return Some(s.r#type.clone()),
                tl::enums::PhotoSize::PhotoCachedSize(s) if s.r#type == preferred => return Some(s.r#type.clone()),
                _ => {}
            }
        }
    }
    thumbs.iter().find_map(|t| match t {
        tl::enums::PhotoSize::Size(s) => Some(s.r#type.clone()),
        tl::enums::PhotoSize::PhotoCachedSize(s) => Some(s.r#type.clone()),
        _ => None,
    })
}

fn stripped_thumb_of(doc: &tl::types::Document) -> Option<String> {
    let thumbs = doc.thumbs.as_ref()?;
    for t in thumbs {
        if let tl::enums::PhotoSize::PhotoStrippedSize(s) = t {
            if let Some(jpeg) = decode_stripped_photo(&s.bytes) {
                return Some(format!("data:image/jpeg;base64,{}", base64_encode(&jpeg)));
            }
        }
    }
    None
}

fn video_of(msg: &tl::enums::Message, source_chat_id: i64) -> Option<VideoInfo> {
    let tl::enums::Message::Message(raw) = msg else { return None };
    let doc = document_of(msg)?;
    let file_name = doc.attributes.iter().find_map(|a| match a {
        tl::enums::DocumentAttribute::Filename(f) => Some(f.file_name.clone()),
        _ => None,
    });
    let kind = video_kind(file_name.as_deref(), &doc.mime_type)?;
    let duration = doc.attributes.iter().find_map(|a| match a {
        tl::enums::DocumentAttribute::Video(v) => Some(v.duration as i64),
        _ => None,
    });
    let has_thumb = pick_thumb_size(&doc).is_some();
    let stripped_thumb = stripped_thumb_of(&doc);
    Some(VideoInfo {
        message_id: raw.id,
        document_id: doc.id.to_string(),
        source_chat_id,
        source_type: "direct",
        source_url: None,
        link_caption: None,
        file_name,
        caption: raw.message.trim().to_string(),
        grouped_id: raw.grouped_id.map(|g| g.to_string()),
        size: doc.size,
        duration,
        date: raw.date as i64,
        kind,
        stripped_thumb,
        has_thumb,
    })
}

fn message_text(msg: &tl::enums::Message) -> String {
    match msg {
        tl::enums::Message::Message(m) => m.message.trim().to_string(),
        _ => String::new(),
    }
}

fn message_spots(msg: &tl::enums::Message) -> Vec<LinkSpot> {
    let tl::enums::Message::Message(m) = msg else { return Vec::new() };
    let hidden: Vec<(&str, i32, i32)> = m
        .entities
        .iter()
        .flatten()
        .filter_map(|e| match e {
            tl::enums::MessageEntity::TextUrl(u) => Some((u.url.as_str(), u.offset, u.length)),
            _ => None,
        })
        .collect();
    link_spots(&m.message, &hidden)
}

fn first_line(msg: &tl::enums::Message) -> String {
    let text = message_text(msg);
    match text.lines().next() {
        Some(line) => line.chars().take(80).collect(),
        None => "Tin gốc".into(),
    }
}

fn part_message(msg: &tl::enums::Message, names: &HashMap<i64, String>) -> PartMessage {
    let info = message_to_info(msg, 0, names, Vec::new());
    PartMessage { message_id: info.message_id, sender: info.sender, text: info.text, date: info.date }
}

fn part_item(msg: &tl::enums::Message, chat_id: i64) -> Option<PartItem> {
    let (id, _) = id_and_date(msg)?;
    let tl::enums::Message::Message(m) = msg else { return Some(PartItem { id, kind: PartKind::Other, album: None }) };
    let kind = if video_of(msg, chat_id).is_some() {
        PartKind::Video
    } else if !m.message.trim().is_empty()
        && matches!(m.media, None | Some(tl::enums::MessageMedia::Empty | tl::enums::MessageMedia::WebPage(_)))
    {
        PartKind::Text
    } else {
        PartKind::Other
    };
    Some(PartItem { id, kind, album: m.grouped_id })
}

fn message_tme_links(msg: &tl::enums::Message) -> Vec<ParsedTmeLink> {
    let tl::enums::Message::Message(m) = msg else { return Vec::new() };
    let entity_urls: Vec<&str> = m
        .entities
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .filter_map(|e| match e {
            tl::enums::MessageEntity::TextUrl(u) => Some(u.url.as_str()),
            _ => None,
        })
        .collect();
    extract_tme_links(&m.message, &entity_urls)
}

fn message_to_info(
    msg: &tl::enums::Message,
    chat_id: i64,
    names: &HashMap<i64, String>,
    links: Vec<LinkInfo>,
) -> MessageInfo {
    match msg {
        tl::enums::Message::Message(m) => MessageInfo {
            message_id: m.id,
            sender: match &m.from_id {
                Some(tl::enums::Peer::User(u)) => names.get(&u.user_id).cloned().unwrap_or_default(),
                _ => String::new(),
            },
            text: m.message.trim().to_string(),
            date: m.date as i64,
            service: false,
            video: video_of(msg, chat_id),
            links,
        },
        tl::enums::Message::Service(m) => MessageInfo {
            message_id: m.id,
            sender: String::new(),
            text: service_text(m, names),
            date: m.date as i64,
            service: true,
            video: None,
            links: Vec::new(),
        },
        tl::enums::Message::Empty(m) => MessageInfo {
            message_id: m.id,
            sender: String::new(),
            text: String::new(),
            date: 0,
            service: false,
            video: None,
            links: Vec::new(),
        },
    }
}

fn sender_names(users: &[tl::enums::User]) -> HashMap<i64, String> {
    users
        .iter()
        .filter_map(|u| match u {
            tl::enums::User::User(u) => Some((u.id, u.first_name.clone()?)),
            tl::enums::User::Empty(_) => None,
        })
        .collect()
}

/// What a service message says, using only names already in the response.
fn service_text(m: &tl::types::MessageService, names: &HashMap<i64, String>) -> String {
    use tl::enums::MessageAction as A;
    let place = if m.post { "kênh" } else { "nhóm" };
    let name = |id: i64| names.get(&id).map(|n| n.trim()).filter(|n| !n.is_empty());
    let actor_id = match &m.from_id {
        Some(tl::enums::Peer::User(u)) => Some(u.user_id),
        _ => None,
    };
    let actor = actor_id.and_then(name);
    let did = |what: String| match actor {
        Some(n) => format!("{n} đã {what}"),
        None => format!("Đã {what}"),
    };
    let member = |id: Option<i64>| id.and_then(name).unwrap_or("Một thành viên").to_string();
    let people = |ids: &[i64]| match ids.iter().map(|id| name(*id)).collect::<Option<Vec<_>>>() {
        Some(known) if !known.is_empty() => known.join(", "),
        _ if ids.len() > 1 => format!("{} người", ids.len()),
        _ => "một người".into(),
    };
    let quoted = |title: &str| match title.trim() {
        "" => String::new(),
        t => format!(" “{t}”"),
    };
    match &m.action {
        A::TopicCreate(a) => did(format!("tạo chủ đề{}", quoted(&a.title))),
        A::TopicEdit(a) => {
            let mut parts = Vec::new();
            if let Some(title) = &a.title {
                parts.push(format!("đổi tên chủ đề thành{}", quoted(title)));
            }
            if a.icon_emoji_id.is_some() {
                parts.push("đổi biểu tượng chủ đề".into());
            }
            if let Some(closed) = a.closed {
                parts.push(if closed { "đóng chủ đề" } else { "mở lại chủ đề" }.into());
            }
            if let Some(hidden) = a.hidden {
                parts.push(if hidden { "ẩn chủ đề" } else { "hiện chủ đề" }.into());
            }
            did(if parts.is_empty() { "sửa chủ đề".into() } else { parts.join(", ") })
        }
        A::PinMessage => did("ghim một tin nhắn".into()),
        A::ChatCreate(a) => did(format!("tạo nhóm{}", quoted(&a.title))),
        A::ChannelCreate(a) => did(format!("tạo {place}{}", quoted(&a.title))),
        A::ChatEditTitle(a) => did(format!("đổi tên {place} thành{}", quoted(&a.title))),
        A::ChatEditPhoto(_) => did(format!("đổi ảnh {place}")),
        A::ChatDeletePhoto => did(format!("xóa ảnh {place}")),
        A::ChatAddUser(a) if actor_id.is_some() && a.users.iter().all(|u| Some(*u) == actor_id) => {
            format!("{} đã vào {place}", member(actor_id))
        }
        A::ChatAddUser(a) => did(format!("thêm {} vào {place}", people(&a.users))),
        A::ChatJoinedByLink(_) => format!("{} đã vào {place} qua link mời", member(actor_id)),
        A::ChatJoinedByRequest => format!("{} đã được duyệt vào {place}", member(actor_id)),
        A::ChatDeleteUser(a) if actor_id == Some(a.user_id) => format!("{} đã rời {place}", member(actor_id)),
        // Without a sender there is no telling whether they left or were removed.
        A::ChatDeleteUser(a) if m.from_id.is_none() => format!("{} không còn trong {place}", member(Some(a.user_id))),
        A::ChatDeleteUser(a) => did(format!("xóa {} khỏi {place}", people(&[a.user_id]))),
        A::GroupCall(a) if a.duration.is_some() => did("kết thúc cuộc gọi nhóm".into()),
        A::GroupCall(_) => did("bắt đầu cuộc gọi nhóm".into()),
        A::GroupCallScheduled(_) => did("lên lịch cuộc gọi nhóm".into()),
        A::InviteToGroupCall(a) => did(format!("mời {} vào cuộc gọi nhóm", people(&a.users))),
        A::SetMessagesTtl(a) if a.period <= 0 => did("tắt tự xóa tin".into()),
        A::SetMessagesTtl(a) => {
            let (n, unit) = match a.period {
                p if p % 86_400 == 0 => (p / 86_400, "ngày"),
                p if p % 3_600 == 0 => (p / 3_600, "giờ"),
                p if p % 60 == 0 => (p / 60, "phút"),
                p => (p, "giây"),
            };
            did(format!("đặt tin tự xóa sau {n} {unit}"))
        }
        A::ChatMigrateTo(_) => "Nhóm đã được nâng cấp thành siêu nhóm".into(),
        A::ChannelMigrateFrom(a) => format!("Nhóm{} đã được nâng cấp thành siêu nhóm", quoted(&a.title)),
        _ => "Hoạt động khác của nhóm".into(),
    }
}

fn preview_of(msg: &tl::enums::Message, names: &HashMap<i64, String>) -> Preview {
    match msg {
        tl::enums::Message::Message(m) => Preview {
            sender: match &m.from_id {
                Some(tl::enums::Peer::User(u)) => names.get(&u.user_id).cloned().unwrap_or_default(),
                _ => String::new(),
            },
            text: m.message.trim().lines().next().unwrap_or("").chars().take(80).collect(),
            video: video_of(msg, 0).is_some(),
            service: false,
        },
        tl::enums::Message::Service(m) => Preview { text: service_text(m, names), service: true, ..Preview::default() },
        tl::enums::Message::Empty(_) => Preview::default(),
    }
}

fn reply_header(msg: &tl::enums::Message) -> Option<(bool, Option<i32>, Option<i32>)> {
    let tl::enums::Message::Message(m) = msg else { return None };
    match m.reply_to.as_ref()? {
        tl::enums::MessageReplyHeader::Header(h) => Some((h.forum_topic, h.reply_to_top_id, h.reply_to_msg_id)),
        _ => None,
    }
}

/// One page of the video (`which` 0), document (`which` 1), or URL (`which` 2) search.
async fn search(
    client: &Client,
    peer: &PeerRef,
    flood: &FloodGate,
    top_msg_id: Option<i32>,
    which: usize,
    offset_id: i32,
) -> Result<(Vec<tl::enums::Message>, usize, bool), TgError> {
    search_with_limit(client, peer, flood, top_msg_id, which, offset_id, SEARCH_LIMIT as i32).await
}

async fn search_with_limit(
    client: &Client,
    peer: &PeerRef,
    flood: &FloodGate,
    top_msg_id: Option<i32>,
    which: usize,
    offset_id: i32,
    limit: i32,
) -> Result<(Vec<tl::enums::Message>, usize, bool), TgError> {
    flood.check().await?;
    let filter = match which {
        0 => tl::enums::MessagesFilter::InputMessagesFilterVideo,
        1 => tl::enums::MessagesFilter::InputMessagesFilterDocument,
        _ => tl::enums::MessagesFilter::InputMessagesFilterUrl,
    };
    let req = tl::functions::messages::Search {
        peer: tl::enums::InputPeer::from(peer),
        q: String::new(),
        from_id: None,
        saved_peer_id: None,
        saved_reaction: None,
        top_msg_id,
        filter,
        min_date: 0,
        max_date: 0,
        offset_id,
        add_offset: 0,
        limit,
        max_id: 0,
        min_id: 0,
        hash: 0,
    };
    let res = match within(client.invoke(&req)).await? {
        Ok(r) => r,
        Err(e) => return Err(flood.note(map_err(&e)).await),
    };
    let complete = matches!(res, tl::enums::messages::Messages::Messages(_));
    let (messages, count) = messages_of(res);
    let complete = complete || messages.is_empty();
    Ok((messages, count, complete))
}

async fn fetch_document(
    client: &Client,
    peer: &PeerRef,
    message_id: i32,
    chat_id: i64,
) -> Result<(tl::types::Document, VideoInfo), TgError> {
    let chat = peer.id.bot_api_dialog_id().ok_or(TgError::FileGone)?;
    let msg = fetch_one(
        peer.id.kind() == PeerKind::Channel,
        chat,
        message_id,
        |is_channel| async move {
            let id = vec![tl::enums::InputMessage::Id(tl::types::InputMessageId { id: message_id })];
            let res = if is_channel {
                let channel = tl::enums::InputChannel::from(peer);
                timed(client.invoke(&tl::functions::channels::GetMessages { channel, id })).await?
            } else {
                timed(client.invoke(&tl::functions::messages::GetMessages { id })).await?
            };
            Ok(messages_of(res).0)
        },
        |m| match m {
            tl::enums::Message::Message(m) => {
                Some((m.id, PeerId::from(m.peer_id.clone()).bot_api_dialog_id()?))
            }
            _ => None,
        },
    )
    .await?;
    let info = video_of(&msg, chat_id).ok_or(TgError::FileGone)?;
    let doc = document_of(&msg).ok_or(TgError::FileGone)?;
    Ok((doc, info))
}

/// One Telegram document as a chunk source. `refresh` re-reads the message
/// so an expired file reference becomes valid again.
struct Document {
    client: Client,
    peer: PeerRef,
    chat_id: i64,
    message_id: i32,
    size: u64,
    doc: Mutex<tl::types::Document>,
    home_dc: i32,
    auth_copies: Arc<AuthCopies>,
}

fn file_err(e: InvocationError) -> FileCallError {
    match &e {
        InvocationError::Rpc(rpc) if rpc.is("AUTH_KEY_UNREGISTERED") => FileCallError::AuthMissing,
        InvocationError::Rpc(rpc) if rpc.is("FILE_MIGRATE_*") => match rpc.value {
            Some(dc) => FileCallError::Migrate(dc as i32),
            None => FileCallError::Other(TgError::Internal),
        },
        _ => FileCallError::Other(map_err(&e)),
    }
}

/// What grammers' own downloader does, which `invoke_in_dc` leaves out.
async fn copy_auth(client: &Client, dc_id: i32) -> Result<(), TgError> {
    let req = tl::functions::auth::ExportAuthorization { dc_id };
    let tl::enums::auth::ExportedAuthorization::Authorization(exported) = timed(client.invoke(&req)).await?;
    let req = tl::functions::auth::ImportAuthorization { id: exported.id, bytes: exported.bytes };
    match timed(client.invoke_in_dc(dc_id, &req)).await {
        // A refusal from the other datacenter says nothing about the session.
        Err(TgError::Session) => Err(TgError::Internal),
        res => res.map(|_| ()),
    }
}

impl ChunkSource for Document {
    fn total_len(&self) -> u64 {
        self.size
    }

    fn fetch_chunk(&self, index: u64) -> ChunkFuture<'_> {
        Box::pin(async move {
            let (location, dc_id) = {
                let doc = self.doc.lock().await;
                (
                    tl::enums::InputFileLocation::InputDocumentFileLocation(
                        tl::types::InputDocumentFileLocation {
                            id: doc.id,
                            access_hash: doc.access_hash,
                            file_reference: doc.file_reference.clone(),
                            thumb_size: String::new(),
                        },
                    ),
                    doc.dc_id,
                )
            };
            let request = tl::functions::upload::GetFile {
                precise: true,
                cdn_supported: false,
                location,
                offset: (index * CHUNK_SIZE) as i64,
                limit: CHUNK_SIZE as i32,
            };
            let (res, served_by) = get_from_dc(
                &self.auth_copies,
                self.home_dc,
                dc_id,
                |dc| {
                    let request = &request;
                    async move { self.client.invoke_in_dc(dc, request).await.map_err(file_err) }
                },
                |dc| copy_auth(&self.client, dc),
            )
            .await?;
            // Later chunks go straight to where the file turned out to be.
            self.doc.lock().await.dc_id = served_by;
            match res {
                tl::enums::upload::File::File(f) => Ok(f.bytes),
                tl::enums::upload::File::CdnRedirect(_) => Err(TgError::Internal),
            }
        })
    }

    fn refresh(&self) -> ChunkFuture<'_> {
        Box::pin(async move {
            let (doc, _) = fetch_document(&self.client, &self.peer, self.message_id, self.chat_id).await?;
            *self.doc.lock().await = doc;
            Ok(Vec::new())
        })
    }
}

#[cfg(test)]
mod service_text_tests {
    use super::*;
    use tl::enums::{InputGroupCall, MessageAction as A, Peer};
    use tl::types as t;

    fn service(action: A, from: Option<i64>, post: bool) -> tl::enums::Message {
        let user = |user_id| Peer::User(t::PeerUser { user_id });
        t::MessageService {
            out: false,
            mentioned: false,
            media_unread: false,
            reactions_are_possible: false,
            silent: false,
            post,
            legacy: false,
            id: 9,
            from_id: from.map(user),
            peer_id: Peer::Channel(t::PeerChannel { channel_id: 77 }),
            saved_peer_id: None,
            reply_to: None,
            date: 1_700_000_000,
            action,
            reactions: None,
            ttl_period: None,
        }
        .into()
    }

    /// Both places that show the message must agree.
    fn text(action: A, from: Option<i64>, post: bool) -> String {
        let names = HashMap::from([(1, "An".to_string()), (2, "Bình".to_string()), (3, " ".to_string())]);
        let msg = service(action, from, post);
        let info = message_to_info(&msg, 0, &names, Vec::new());
        let preview = preview_of(&msg, &names);
        assert!(info.service && preview.service && info.sender.is_empty() && preview.sender.is_empty());
        assert_eq!((info.message_id, info.date), (9, 1_700_000_000));
        assert_eq!(info.text, preview.text);
        info.text
    }

    #[track_caller]
    fn check(action: impl Into<A>, named: &str, unnamed: &str) {
        let action = action.into();
        assert_eq!(text(action.clone(), Some(1), false), named);
        assert_eq!(text(action, Some(999), false), unnamed);
    }

    #[test]
    fn topics() {
        let create = |title: &str| t::MessageActionTopicCreate {
            title_missing: false,
            title: title.into(),
            icon_color: 0,
            icon_emoji_id: None,
        };
        check(create("Phim"), "An đã tạo chủ đề “Phim”", "Đã tạo chủ đề “Phim”");
        check(create(""), "An đã tạo chủ đề", "Đã tạo chủ đề");
        let edit = |title: Option<&str>, icon_emoji_id, closed, hidden| t::MessageActionTopicEdit {
            title: title.map(Into::into),
            icon_emoji_id,
            closed,
            hidden,
        };
        check(edit(Some("Mới"), None, None, None), "An đã đổi tên chủ đề thành “Mới”", "Đã đổi tên chủ đề thành “Mới”");
        check(edit(None, Some(5), None, None), "An đã đổi biểu tượng chủ đề", "Đã đổi biểu tượng chủ đề");
        check(edit(None, None, Some(true), None), "An đã đóng chủ đề", "Đã đóng chủ đề");
        check(edit(None, None, Some(false), None), "An đã mở lại chủ đề", "Đã mở lại chủ đề");
        check(edit(None, None, None, Some(true)), "An đã ẩn chủ đề", "Đã ẩn chủ đề");
        check(edit(None, None, None, Some(false)), "An đã hiện chủ đề", "Đã hiện chủ đề");
        check(edit(None, None, Some(true), Some(true)), "An đã đóng chủ đề, ẩn chủ đề", "Đã đóng chủ đề, ẩn chủ đề");
        check(edit(None, None, None, None), "An đã sửa chủ đề", "Đã sửa chủ đề");
    }

    #[test]
    fn group_itself() {
        check(A::PinMessage, "An đã ghim một tin nhắn", "Đã ghim một tin nhắn");
        check(t::MessageActionChatCreate { title: "Hội".into(), users: vec![1] }, "An đã tạo nhóm “Hội”", "Đã tạo nhóm “Hội”");
        check(t::MessageActionChannelCreate { title: "Hội".into() }, "An đã tạo nhóm “Hội”", "Đã tạo nhóm “Hội”");
        check(t::MessageActionChatEditTitle { title: "Hội".into() }, "An đã đổi tên nhóm thành “Hội”", "Đã đổi tên nhóm thành “Hội”");
        let photo = tl::enums::Photo::Empty(t::PhotoEmpty { id: 0 });
        check(t::MessageActionChatEditPhoto { photo }, "An đã đổi ảnh nhóm", "Đã đổi ảnh nhóm");
        check(A::ChatDeletePhoto, "An đã xóa ảnh nhóm", "Đã xóa ảnh nhóm");
        let up = "Nhóm đã được nâng cấp thành siêu nhóm";
        check(t::MessageActionChatMigrateTo { channel_id: 5 }, up, up);
        let up = "Nhóm “Cũ” đã được nâng cấp thành siêu nhóm";
        check(t::MessageActionChannelMigrateFrom { title: "Cũ".into(), chat_id: 5 }, up, up);
        // Channel posts have no sender.
        assert_eq!(text(t::MessageActionChannelCreate { title: "K".into() }.into(), None, true), "Đã tạo kênh “K”");
        assert_eq!(text(A::ChatDeletePhoto, None, true), "Đã xóa ảnh kênh");
    }

    #[test]
    fn members() {
        let add = |users: &[i64]| t::MessageActionChatAddUser { users: users.to_vec() };
        check(add(&[2]), "An đã thêm Bình vào nhóm", "Đã thêm Bình vào nhóm");
        check(add(&[888]), "An đã thêm một người vào nhóm", "Đã thêm một người vào nhóm");
        check(add(&[2, 888]), "An đã thêm 2 người vào nhóm", "Đã thêm 2 người vào nhóm");
        assert_eq!(text(add(&[1]).into(), Some(1), false), "An đã vào nhóm");
        assert_eq!(text(add(&[999]).into(), Some(999), false), "Một thành viên đã vào nhóm");
        assert_eq!(text(add(&[3]).into(), Some(3), false), "Một thành viên đã vào nhóm", "blank name");
        check(t::MessageActionChatJoinedByLink { inviter_id: 2 }, "An đã vào nhóm qua link mời", "Một thành viên đã vào nhóm qua link mời");
        check(A::ChatJoinedByRequest, "An đã được duyệt vào nhóm", "Một thành viên đã được duyệt vào nhóm");
        let gone = |user_id| t::MessageActionChatDeleteUser { user_id };
        check(gone(2), "An đã xóa Bình khỏi nhóm", "Đã xóa Bình khỏi nhóm");
        check(gone(888), "An đã xóa một người khỏi nhóm", "Đã xóa một người khỏi nhóm");
        assert_eq!(text(gone(1).into(), Some(1), false), "An đã rời nhóm");
        assert_eq!(text(gone(999).into(), Some(999), false), "Một thành viên đã rời nhóm");
        assert_eq!(text(gone(2).into(), None, false), "Bình không còn trong nhóm");
    }

    #[test]
    fn calls_and_auto_delete() {
        let call = || InputGroupCall::Slug(t::InputGroupCallSlug { slug: String::new() });
        check(t::MessageActionGroupCall { call: call(), duration: None }, "An đã bắt đầu cuộc gọi nhóm", "Đã bắt đầu cuộc gọi nhóm");
        check(t::MessageActionGroupCall { call: call(), duration: Some(60) }, "An đã kết thúc cuộc gọi nhóm", "Đã kết thúc cuộc gọi nhóm");
        check(t::MessageActionGroupCallScheduled { call: call(), schedule_date: 1 }, "An đã lên lịch cuộc gọi nhóm", "Đã lên lịch cuộc gọi nhóm");
        check(t::MessageActionInviteToGroupCall { call: call(), users: vec![2] }, "An đã mời Bình vào cuộc gọi nhóm", "Đã mời Bình vào cuộc gọi nhóm");
        let ttl = |period| t::MessageActionSetMessagesTtl { period, auto_setting_from: None };
        check(ttl(0), "An đã tắt tự xóa tin", "Đã tắt tự xóa tin");
        check(ttl(604_800), "An đã đặt tin tự xóa sau 7 ngày", "Đã đặt tin tự xóa sau 7 ngày");
        check(ttl(3_600), "An đã đặt tin tự xóa sau 1 giờ", "Đã đặt tin tự xóa sau 1 giờ");
        check(ttl(120), "An đã đặt tin tự xóa sau 2 phút", "Đã đặt tin tự xóa sau 2 phút");
        check(ttl(5), "An đã đặt tin tự xóa sau 5 giây", "Đã đặt tin tự xóa sau 5 giây");
    }

    #[test]
    fn anything_else_is_not_guessed() {
        let other = "Hoạt động khác của nhóm";
        check(A::Empty, other, other);
        check(A::HistoryClear, other, other);
        check(t::MessageActionCustomAction { message: "bí mật".into() }, other, other);
        check(t::MessageActionBoostApply { boosts: 2 }, other, other);
    }
}
