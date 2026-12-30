const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const TelegramView = require('./telegram-view.js');
const TheaterPlayer = require('./theater-player.js');

const tick = () => new Promise((r) => setImmediate(r));

const KEY = 'ytcs_telegram_topics';
let stored;
test.beforeEach(() => {
  stored = new Map();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, String(v)), removeItem: (k) => stored.delete(k),
  } });
});

function harness(handlers) {
  const calls = [];
  const played = [];
  let interval = null;
  const countdownNode = { textContent: '' };
  const container = { innerHTML: '', dataset: {}, querySelectorAll: (q) => (q === '[data-countdown]' ? [countdownNode] : []), querySelector: () => null, addEventListener() {} };
  const invoke = async (cmd, args) => {
    calls.push([cmd, args]);
    const h = handlers[cmd];
    const out = typeof h === 'function' ? await h(args) : h;
    if (out instanceof Error) throw out.message;
    return out;
  };
  const timers = { setInterval: (fn) => { interval = fn; return 1; }, setTimeout: (fn) => { fn(); return 0; }, clearInterval: () => { interval = null; }, performance: { now: () => 1000 } };
  const ctrl = TelegramView.createController({ container, invoke, openPlayer: (s) => played.push(s), timers });
  return { ctrl, container, calls, played, countdownNode, second: async () => { interval?.(); await tick(); await tick(); } };
}

const video = (id, extra = {}) => ({ messageId: id, fileName: `E${id}.mp4`, caption: '', groupedId: null, size: 1.42 * 1073741824, duration: 2712, date: 1765548240, kind: 'MP4', ...extra });
const listing = {
  telegram_status: { enabled: true, hasKeys: true, hasSession: true },
  telegram_connect: true,
  telegram_chats: { chats: [{ id: -1001, name: 'Hội Quán · 动画', kind: 'forum' }], more: false },
  telegram_topics: [{ id: 5, title: 'Tam Thể · 三体', date: 1765548240 }],
};

test('login walks keys, phone, wrong code, right code, password', async () => {
  let codes = 0;
  const h = harness({
    telegram_status: { enabled: true, hasKeys: false, hasSession: false },
    telegram_connect: false,
    telegram_request_code: null,
    telegram_submit_code: () => (++codes === 1 ? new Error('telegram_bad_code') : 'password'),
    telegram_submit_password: 'done',
    telegram_chats: { chats: [], more: false },
  });
  await h.ctrl.open();
  assert.equal(h.ctrl.state().view, 'keys');
  await h.ctrl.act('keys', { apiId: '1', apiHash: 'x' });
  assert.equal(h.ctrl.state().view, 'phone');
  await h.ctrl.act('phone', { dial: '+84', number: '000 000 0000' });
  assert.equal(h.ctrl.state().view, 'code');
  assert.match(h.container.innerHTML, /\+84 ••• ••• 0000/);
  await h.ctrl.act('code', { code: '1 1 1 1 1' });
  assert.equal(h.ctrl.state().view, 'code');
  assert.match(h.container.innerHTML, /Mã không đúng/);
  await h.ctrl.act('code', { code: '22222' });
  assert.equal(h.ctrl.state().view, 'password');
  await h.ctrl.act('password', { password: 'p' });
  assert.equal(h.ctrl.state().view, 'list');
});

test('keychain failure has its own screen', async () => {
  const h = harness({ telegram_status: new Error('keychain_unavailable') });
  await h.ctrl.open();
  assert.match(h.container.innerHTML, /Không mở được keychain/);
});

test('flood counts down, blocks buttons, then retries once', async () => {
  let asked = 0;
  const h = harness({ ...listing, telegram_chats: () => (++asked === 1 ? new Error('telegram_flood') : listing.telegram_chats), telegram_wait: { waitSecs: 2 } });
  await h.ctrl.open();
  assert.match(h.container.innerHTML, /00:02/);
  assert.match(h.container.innerHTML, /data-act="reload" disabled/);
  await h.second();
  assert.equal(h.countdownNode.textContent, '00:01');
  assert.equal(asked, 1, 'nothing is sent while waiting');
  await h.second();
  assert.equal(asked, 2);
  assert.match(h.container.innerHTML, /Tam Thể/);
});

test('a flood wait on videos never claims the topic is empty', async () => {
  const h = harness({ ...listing, telegram_videos: new Error('telegram_flood'), telegram_wait: { waitSecs: 5 } });
  await h.ctrl.open();
  await h.ctrl.act('topic', { id: String(listing.telegram_topics[0].id) });
  assert.doesNotMatch(h.container.innerHTML, /không có video/);
  assert.match(h.container.innerHTML, /Chưa tải được danh sách video/);
});

test('hostile and Chinese names are escaped; empty topic says so', async () => {
  const evil = '<img src=x onerror=alert(1)> 三体';
  let empty = false;
  const h = harness({
    ...listing,
    telegram_chats: { chats: [{ id: -1001, name: evil }], more: false },
    telegram_topics: [{ id: 5, title: evil, date: null }],
    telegram_videos: () => ({ videos: empty ? [] : [video(1, { fileName: evil, caption: evil, kind: 'MKV' })], nextOffset: null, total: 1 }),
  });
  await h.ctrl.open();
  await h.ctrl.act('topic', { id: '5' });
  assert.doesNotMatch(h.container.innerHTML, /<img/);
  assert.match(h.container.innerHTML, /&lt;img src=x onerror=alert\(1\)&gt; 三体/);
  assert.match(h.container.innerHTML, /Có thể không phát được/);
  empty = true;
  await h.ctrl.act('topic', { id: '5' });
  assert.match(h.container.innerHTML, /Chủ đề này không có video/);
});

test('loading more appends without repeats and shows loaded / total', async () => {
  const h = harness({
    ...listing,
    telegram_videos: ({ offsetId }) => (offsetId
      ? { videos: [video(2), video(1)], nextOffset: null, total: 4 }
      : { videos: [video(3), video(2)], nextOffset: 2, total: 4 }),
  });
  await h.ctrl.open();
  await h.ctrl.act('topic', { id: '5' });
  assert.match(h.container.innerHTML, />2 đã tải</);
  await h.ctrl.act('more');
  assert.deepEqual(h.ctrl.state().videos.map((v) => v.messageId), [3, 2, 1]);
  assert.match(h.container.innerHTML, />3</);
  await h.ctrl.act('more');
  assert.equal(h.calls.filter(([c]) => c === 'telegram_videos').length, 2, 'no request once exhausted');
});

test('play passes only ids to the backend and hands the URL to the player', async () => {
  const h = harness({
    ...listing,
    telegram_videos: { videos: [video(9)], nextOffset: null, total: 1 },
    telegram_open: { streamUrl: 'http://127.0.0.1:1/telegram/stream/t', kind: 'MP4' },
  });
  await h.ctrl.open();
  await h.ctrl.act('topic', { id: '5' });
  await h.ctrl.act('play', { id: '9' });
  assert.deepEqual(h.calls.at(-1), ['telegram_open', { chatId: -1001, messageId: 9 }]);
  assert.equal(h.played[0].topicName, 'Tam Thể · 三体');
  assert.equal(h.played[0].clickedAt, 1000);
});

test('logout offline says to revoke the device; switching off forgets the screen', async () => {
  const h = harness({ ...listing, telegram_logout: false });
  await h.ctrl.open();
  await h.ctrl.act('logout', { forgetKeys: false });
  assert.equal(h.ctrl.state().view, 'phone');
  assert.match(h.container.innerHTML, /Cài đặt › Thiết bị/);
  h.ctrl.reset();
  assert.equal(h.container.innerHTML, '');
});

test('a revoked session returns to login', async () => {
  const h = harness({ ...listing, telegram_videos: new Error('telegram_session') });
  await h.ctrl.open();
  await h.ctrl.act('topic', { id: '5' });
  assert.equal(h.ctrl.state().view, 'phone');
  assert.match(h.container.innerHTML, /không còn hiệu lực/);
});

test('meter measures start, seek and real stops only', () => {
  let t = 100;
  const meter = TelegramView.createMeter(100, () => t);
  meter.waiting();
  t = 1900; meter.playing();
  meter.seeking(); meter.waiting(); t = 4200; meter.seeked(); meter.playing();
  meter.waiting(); meter.waiting(); meter.playing();
  assert.deepEqual(meter.values, { startMs: 1800, seekMs: 2300, stalls: 1 });
});

test('failure overlay follows the backend reason before the container', () => {
  const f = TelegramView.failureKind;
  assert.equal(f({ waitSecs: 9 }, 4, 'MP4'), 'waiting');
  assert.equal(f({ waitSecs: 0, playError: 'telegram_session' }, 2, 'MP4'), 'expired');
  assert.equal(f({ waitSecs: 0, playError: 'telegram_network' }, 4, 'MKV'), 'retry');
  assert.equal(f({ waitSecs: 0, playError: null }, 4, 'MKV'), 'unsupported');
  assert.equal(f({ waitSecs: 0, playError: null }, 2, 'MP4'), 'retry');
});

test('player: a Telegram source never touches the Drive library API', async () => {
  const saved = { document: global.document, fetch: global.fetch, cancelAnimationFrame: global.cancelAnimationFrame, requestAnimationFrame: global.requestAnimationFrame };
  const fetched = [];
  const invoked = [];
  const video = { play: async () => {}, pause() {}, load() {}, removeAttribute() {}, addEventListener() {}, currentTime: 30, duration: 100, paused: false };
  const node = () => ({ classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, style: {}, addEventListener() {}, setAttribute() {}, contains: () => false, querySelector: () => null, querySelectorAll: () => [], appendChild() {}, insertBefore() {}, append() {}, focus() {}, remove() {} });
  const nodes = {};
  const container = { ...node(), innerHTML: '', querySelector: (q) => (q === '#tpVideo' ? video : (nodes[q] ||= node())) };
  global.document = { addEventListener() {}, removeEventListener() {}, createElement: node, activeElement: null };
  global.fetch = async (url) => { fetched.push(url); return { ok: false }; };
  global.cancelAnimationFrame = () => {};
  global.requestAnimationFrame = () => 0;
  let mounted = 0;
  let cleaned = 0;
  try {
    const player = TheaterPlayer.createController({
      container,
      invokeCmd: async (cmd) => { invoked.push(cmd); return {}; },
      onExternalMounted: () => { mounted += 1; return () => { cleaned += 1; }; },
    });
    await player.openVideo({ videoId: 'telegram-9', title: '<b>x</b>', streamUrl: 'http://127.0.0.1:1/telegram/stream/t' });
    assert.match(container.innerHTML, /telegram\/stream\/t/);
    assert.match(container.innerHTML, /Danh sách Telegram/);
    assert.doesNotMatch(container.innerHTML, /\/thumb\/|Google Drive|<b>x<\/b>/);
    player.pausePlayback();
    player.closeExternal();
    assert.deepEqual(fetched, []);
    assert.deepEqual(invoked.filter((c) => c === 'save_playback_progress'), []);
    assert.equal(mounted, 1);
    assert.equal(cleaned, 1);
    assert.equal(player.getCurrentItem(), null);
    player.destroy();
    // Let the player's deferred focus handlers run while the fake document exists.
    await new Promise((r) => setTimeout(r, 300));
  } finally {
    Object.assign(global, saved);
  }
});

test('app wiring: off hides the menu, leaving the player ends the video, no copy-link button', () => {
  const app = fs.readFileSync(`${__dirname}/app.js`, 'utf8');
  const html = fs.readFileSync(`${__dirname}/index.html`, 'utf8');
  assert.match(html, /id="navTelegram" class="nav-btn hidden"/);
  assert.match(html, /API chính thức của Telegram/);
  assert.match(app, /onTelegramVideo && tab !== 'player'[\s\S]{0,120}closeExternal\(\)[\s\S]{0,80}telegram_close/);
  assert.doesNotMatch(html + fs.readFileSync(`${__dirname}/telegram-view.js`, 'utf8'), /Chép liên kết/);
});

const { describe, seasonOf, norm, highlight } = TelegramView;
const titles = (videos, complete = true) => describe(videos, complete).map((r) => r.title);

test('search ignores case and accents, đ is d, Chinese matches inside', () => {
  assert.ok(norm('Đấu Phá Thương Khung').includes(norm('dau pha')));
  assert.ok(norm('Võ Phu 贴地武夫').includes(norm('地武')));
  assert.ok(norm('MỄ LẠC'.normalize('NFD')).includes(norm('me lac')));
  assert.equal(highlight('Góc Mễ Lạc', 'me lac'), 'Góc <mark>Mễ Lạc</mark>');
  assert.equal(highlight('<b>', 'b'), '&lt;<mark>b</mark>&gt;');
});

test('a season only when the caption says so', () => {
  for (const [text, n] of [['Mùa 47', 47], ['MÙA 5 tập 2', 5], ['Phim X - Season 3', 3], ['第6季', 6], ['年番第十二季', 12], ['Mùa 47\nXem Mùa 47', 47]]) assert.equal(seasonOf(text), n, text);
  for (const text of ['', 'vosi5bq.6', 'mua 2 tặng 1', 'Mùa xuân 2024', 'Mùa 2024', 'Mùa 1-3', 'Season 1 & 2', 'Mùa 5.5', 'Mùa 1, xem tiếp Mùa 2', 'Mùa47x', '第季']) assert.equal(seasonOf(text), 0, text);
});

test('titles: caption, then file name, then the message id', () => {
  assert.deepEqual(titles([video(3, { caption: 'Dòng một\nDòng hai' }), video(2), video(1, { fileName: null })]), ['Dòng một\nDòng hai', 'E2.mp4', 'Video 1']);
  assert.equal(describe([video(3, { caption: 'x' })], true)[0].file, 'E3.mp4');
});

test('equal captions get part numbers that paging does not renumber', () => {
  const same = (id, extra) => video(id, { caption: 'Mùa 47\nVietsub', ...extra });
  assert.deepEqual(titles([same(12), same(11), video(5)]), ['Mùa 47 · Phần 1\nVietsub', 'Mùa 47 · Phần 2\nVietsub', 'E5.mp4']);
  // The group reaches the end of what is loaded: no number yet.
  assert.deepEqual(titles([same(12), same(11)], false), ['Mùa 47\nVietsub', 'Mùa 47\nVietsub']);
  // Numbers in the file names say the order outright, whatever was posted first.
  assert.deepEqual(titles([same(12, { fileName: 'a.1.mp4' }), same(11, { fileName: 'a.2.mp4' })], false), ['Mùa 47 · Phần 1\nVietsub', 'Mùa 47 · Phần 2\nVietsub']);
  assert.match(titles([video(2, { caption: 'd'.repeat(80) }), video(1, { caption: 'd'.repeat(80) })])[0], /^Phần 1 · d/);
});

test('one captioned album member names the others, also across two pages', async () => {
  const page1 = [video(30), video(22, { groupedId: '9' })];
  const page2 = [video(21, { groupedId: '9' }), video(20, { groupedId: '9', caption: 'Mùa 3' })];
  const h = harness({
    ...listing,
    telegram_videos: ({ offsetId }) => (offsetId ? { videos: page2, nextOffset: 20, total: 9 } : { videos: page1, nextOffset: 22, total: 9 }),
  });
  await h.ctrl.open();
  await h.ctrl.act('topic', { id: '5' });
  assert.equal(h.calls.filter(([c]) => c === 'telegram_videos').length, 2, 'the cut album pulls one more page');
  const rows = describe(h.ctrl.state().videos, false);
  assert.deepEqual(rows.filter((r) => r.video.groupedId).map((r) => r.caption), ['Mùa 3', 'Mùa 3', 'Mùa 3']);
  assert.match(h.container.innerHTML, /Mùa 3 · 3 video đã tải/);
  assert.match(h.container.innerHTML, /Không ghi mùa · 1 video đã tải/);
  // Two different captions in one album: nobody else borrows either.
  assert.deepEqual(titles([video(3, { groupedId: '1', caption: 'a' }), video(2, { groupedId: '1', caption: 'b' }), video(1, { groupedId: '1' })]), ['a', 'b', 'E1.mp4']);
});

test('no season anywhere means no group headers', async () => {
  const h = harness({ ...listing, telegram_videos: { videos: [video(1)], nextOffset: null, total: 1 } });
  await h.ctrl.open();
  await h.ctrl.act('topic', { id: '5' });
  assert.doesNotMatch(h.container.innerHTML, /tg-sec/);
});

const topic = (id, title, preview = {}) => ({ id, title, date: 1765548240, preview: { sender: '', text: '', video: false, service: false, ...preview } });
const group = {
  ...listing,
  telegram_topics: [topic(1, 'General'), topic(5, 'Tam Thể · 三体', { video: true }), topic(7, 'Đấu Phá', { sender: 'Út', text: 'hay quá' }), topic(8, 'Nhóm Chat')],
};
const statuses = (h) => Object.fromEntries(h.ctrl.state().topics.map((t) => [t.id, h.ctrl.state().status[t.id] || (t.preview.video ? 'has' : 'unknown')]));

test('labels: nothing is "no video" after a failed or unfinished search', async () => {
  let answer = new Error('telegram_network');
  const h = harness({ ...group, telegram_videos: () => answer });
  await h.ctrl.open();
  assert.match(h.container.innerHTML, /Có video 1.*Không có video 0.*Chưa kiểm 3/s);
  await h.ctrl.act('topic', { id: '7' });
  assert.equal(statuses(h)[7], 'unknown');
  assert.doesNotMatch(h.container.innerHTML, /Chủ đề này không có video/);
  answer = { videos: [], nextOffset: 40, total: 500 };
  await h.ctrl.act('topic', { id: '7' });
  assert.equal(statuses(h)[7], 'unknown');
  assert.match(h.container.innerHTML, /Chưa thấy video trong phần đã tải/);
  answer = { videos: [], nextOffset: null, total: 0 };
  await h.ctrl.act('topic', { id: '7' });
  assert.equal(statuses(h)[7], 'none');
  assert.match(h.container.innerHTML, /Chủ đề này không có video/);
});

test('a channel without topics has its own empty state', async () => {
  const h = harness({ ...listing, telegram_chats: { chats: [{ id: -1001, name: 'Kênh', kind: 'channel' }], more: false }, telegram_topics: [], telegram_videos: { videos: [], nextOffset: null, total: 0 } });
  await h.ctrl.open();
  assert.match(h.container.innerHTML, /Kênh này không dùng chủ đề/);
  await h.ctrl.act('topic', { id: '0' });
  assert.match(h.container.innerHTML, /Kênh này không có video/);
});

test('searching topics is local, moves with the arrows and Esc clears', async () => {
  const h = harness(group);
  await h.ctrl.open();
  const before = h.calls.length;
  await h.ctrl.act('topicQuery', { value: 'dau' });
  assert.match(h.container.innerHTML, /<mark>Đấu<\/mark> Phá/);
  assert.doesNotMatch(h.container.innerHTML, />General</);
  await h.ctrl.act('topicQuery', { value: 'zzz' });
  assert.match(h.container.innerHTML, /Không có chủ đề nào khớp/);
  await h.ctrl.act('clearTopic');
  assert.match(h.container.innerHTML, />General</);
  await h.ctrl.act('pick');
  await h.ctrl.act('groupQuery', { value: 'hoi quan' });
  assert.match(h.container.innerHTML, /<mark>Hội Quán<\/mark>/);
  assert.equal(h.calls.length, before, 'typing never calls Telegram');
});

const scanner = (pages, extra = {}) => harness({
  ...group,
  telegram_scan: ({ filter, offsetId }) => {
    const out = pages[`${filter}:${offsetId}`];
    return typeof out === 'function' ? out() : out;
  },
  ...extra,
});
const page = (topics, next, total = 0, unknown = 0) => ({ topics, unknown, total, next });
const scanCalls = (h) => h.calls.filter(([c]) => c === 'telegram_scan').length;

test('scan: counts first, then runs, then says which topics have none', async () => {
  const h = scanner({ '0:0': page([1], 900, 150), '1:0': page([], null, 0), '2:0': page([], null, 0), '0:900': page([7], 800), '0:800': page([], null) });
  await h.ctrl.open();
  await h.ctrl.act('scan');
  assert.equal(scanCalls(h), 3, 'stops to report the count over 3 filters');
  assert.match(h.container.innerHTML, /Cần thêm khoảng 2 lượt/);
  assert.equal(statuses(h)[8], 'unknown');
  await h.ctrl.act('scanRun');
  assert.deepEqual(statuses(h), { 1: 'has', 5: 'has', 7: 'has', 8: 'none' });
});

test('scan: a video with no topic keeps every other topic unchecked', async () => {
  for (const bad of [page([7], null, 2, 1), page([7, 999], null, 2)]) {
    const h = scanner({ '0:0': bad, '1:0': page([], null), '2:0': page([], null) });
    await h.ctrl.open();
    await h.ctrl.act('scan');
    assert.deepEqual(statuses(h), { 1: 'unknown', 5: 'has', 7: 'has', 8: 'unknown' });
    assert.match(h.container.innerHTML, /1 video không rõ chủ đề/);
  }
});

test('scan: flood wait pauses, concludes nothing, and resumes where it stopped', async () => {
  let flooded = true;
  const h = scanner({
    '0:0': page([1], 900, 150), '1:0': page([], null), '2:0': page([], null),
    '0:900': () => (flooded ? new Error('telegram_flood') : page([], null)),
  }, { telegram_wait: { waitSecs: 1 } });
  await h.ctrl.open();
  await h.ctrl.act('scan');
  await h.ctrl.act('scanRun');
  assert.match(h.container.innerHTML, /Đã tạm dừng, chưa kết luận|Đã tạm dừng/);
  assert.equal(statuses(h)[8], 'unknown');
  await h.ctrl.act('scanRun');
  assert.equal(scanCalls(h), 4, 'nothing is sent while waiting');
  flooded = false;
  await h.second();
  await h.ctrl.act('scanRun');
  assert.equal(statuses(h)[8], 'none');
});

test('scan: stopping or changing group drops the late answer', async () => {
  for (const leave of [(h) => h.ctrl.act('scanStop'), (h) => h.ctrl.act('chat', { id: '-2' }), (h) => h.ctrl.reset()]) {
    let release;
    const h = scanner({ '0:0': () => new Promise((r) => { release = r; }) });
    await h.ctrl.open();
    const running = h.ctrl.act('scan');
    await leave(h);
    release(page([8], null));
    await running;
    assert.equal(scanCalls(h), 1);
    assert.equal(h.ctrl.state().scan, null);
    assert.equal(h.ctrl.state().status[8], undefined);
  }
});

test('older conversations are appended and the open group stays', async () => {
  let fail = false;
  const h = harness({
    ...group,
    telegram_chats: (args) => {
      if (fail) return new Error('telegram_network');
      return args?.older
        ? { chats: [{ id: -1001, name: 'trùng' }, { id: -2, name: 'Nhóm cũ' }], more: false }
        : { chats: [{ id: -1001, name: 'Mới', kind: 'forum' }], more: true };
    },
  });
  await h.ctrl.open();
  await h.ctrl.act('topic', { id: '5' }).catch(() => {});
  const topics = h.ctrl.state().topics;
  fail = true;
  await h.ctrl.act('older');
  assert.equal(h.ctrl.state().chats.length, 1);
  assert.equal(h.ctrl.state().moreChats, true);
  fail = false;
  await h.ctrl.act('older');
  assert.deepEqual(h.ctrl.state().chats.map((c) => c.name), ['Mới', 'Nhóm cũ']);
  assert.equal(h.ctrl.state().chatId, -1001);
  assert.equal(h.ctrl.state().topics, topics);
});

test('scan can be started again while a topic is open, and keeps the videos', async () => {
  const h = scanner({ '0:0': page([1], 900, 150), '1:0': page([], null), '2:0': page([], null) }, { telegram_videos: { videos: [video(9)], nextOffset: null, total: 1 } });
  await h.ctrl.open();
  await h.ctrl.act('topic', { id: '5' });
  assert.match(h.container.innerHTML, /data-act="scan"[^>]*>Kiểm tra cả nhóm/);
  await h.ctrl.act('scan');
  assert.equal(scanCalls(h), 3);
  assert.match(h.container.innerHTML, /data-act="scanRun"/);
  assert.deepEqual(h.ctrl.state().videos.map((v) => v.messageId), [9]);
  assert.match(h.container.innerHTML, /data-act="play"/);
  await h.ctrl.act('scanStop');
  assert.match(h.container.innerHTML, /Kiểm tra cả nhóm/, 'after Cancel it is offered again');
  await h.ctrl.act('scan');
  await h.ctrl.act('scanStop');
  // A finished scan, or nothing left unchecked, hides it.
  const done = scanner({ '0:0': page([1, 7, 8], null, 3), '1:0': page([], null) }, { telegram_videos: { videos: [video(9)], nextOffset: null, total: 1 } });
  await done.ctrl.open();
  await done.ctrl.act('topic', { id: '5' });
  await done.ctrl.act('scan');
  await done.ctrl.act('scanStop');
  assert.doesNotMatch(done.container.innerHTML, /Kiểm tra cả nhóm/);
});

test('the badge icon has a size of its own', () => {
  const css = fs.readFileSync(`${__dirname}/styles.css`, 'utf8');
  assert.match(css, /\.tg-badge svg \{ width: 12px; height: 12px; \}/);
});

test('v3: S1/S01 season parsing, linked video dedupe, and opening right sourceChatId', async () => {
  assert.equal(TelegramView.seasonOf('S1 https://t.me/c/4307086989/1/791'), 1);
  assert.equal(TelegramView.seasonOf('S02 - Tập 3'), 2);
  const rows = TelegramView.describe([
    { ...video(791, { sourceChatId: -1009, sourceType: 'linked', linkCaption: 'S1 https://t.me/c/4307086989/1/791', caption: 'Tập 1' }) },
    { ...video(791, { sourceChatId: -1009, sourceType: 'linked', linkCaption: 'S1 https://t.me/c/4307086989/1/791', caption: 'Tập 1' }) },
    { ...video(791, { sourceChatId: -1001, sourceType: 'direct', caption: 'Bản gốc' }) },
  ], true);
  assert.equal(rows.length, 2, 'dedupes same (sourceChatId, messageId) while keeping same messageId across chats');
  assert.equal(rows[0].season, 1);

  const h = harness({
    ...group,
    telegram_videos: {
      videos: [{ ...video(791), sourceChatId: -1009, sourceType: 'linked', sourceUrl: 't.me/c/4307086989/1/791', linkCaption: 'S1 https://t.me/c/4307086989/1/791' }],
      nextOffset: null,
      total: 1,
    },
  });
  await h.ctrl.open();
  await h.ctrl.act('topic', { id: '5' });
  await h.ctrl.act('play', { id: '791', chatId: '-1009' });
  const openCall = h.calls.find(([c]) => c === 'telegram_open');
  assert.deepEqual(openCall[1], { chatId: -1009, messageId: 791 });
  assert.equal(h.played[0].sourceType, 'linked');
  assert.equal(h.played[0].sourceUrl, 't.me/c/4307086989/1/791');
});

test('v3: two tabs Video/Tin nhắn, 40-msg paging, and link error states', async () => {
  const h = harness({
    ...group,
    telegram_videos: { videos: [], nextOffset: null, total: 0 },
    telegram_messages: ({ offsetId }) => offsetId
      ? { messages: [{ messageId: 10, sender: 'Út', text: 'Tin cũ hơn', date: 1700000000, service: false, video: null, links: [] }], nextOffset: null, total: 2 }
      : {
          messages: [{
            messageId: 20, sender: 'Bot', text: 'S1 https://t.me/c/1/2/3', date: 1700000100, service: false, video: null,
            links: [
              { url: 't.me/c/1/2/3', status: 'not_joined', detail: 'Nhóm bạn chưa tham gia — app không tự vào nhóm', videos: [] },
              { url: 't.me/c/1/2/4', status: 'text_only', detail: 'Tin đích chỉ có chữ, không chứa video đính kèm', videos: [] },
            ],
          }],
          nextOffset: 20,
          total: 2,
        },
  });
  await h.ctrl.open();
  await h.ctrl.act('topic', { id: '5' });
  await h.ctrl.act('tab', { id: 'messages' });
  assert.match(h.container.innerHTML, /Nhóm bạn chưa tham gia/);
  assert.match(h.container.innerHTML, /Tin đích chỉ có chữ/);
  assert.match(h.container.innerHTML, /Chế độ chỉ đọc/);
  await h.ctrl.act('moreMsgs');
  assert.match(h.container.innerHTML, /Tin cũ hơn/);
});

test('service messages: centred line with time, same text in the preview, escaped', async () => {
  const text = 'An <b> đã đổi tên chủ đề thành “<img src=x>”';
  const date = 1700000100;
  const h = harness({
    ...group,
    telegram_topics: [topic(5, 'Tam Thể', { text, service: true })],
    telegram_videos: { videos: [], nextOffset: null, total: 0 },
    telegram_messages: {
      messages: [
        { messageId: 20, sender: '', text, date, service: true, video: null, links: [] },
        { messageId: 21, sender: 'Út', text: 'Chào', date, service: false, video: null, links: [] },
      ],
      nextOffset: null,
      total: 2,
    },
  });
  const safe = 'An &lt;b&gt; đã đổi tên chủ đề thành “&lt;img src=x&gt;”';
  await h.ctrl.open();
  assert.ok(h.container.innerHTML.includes(`<span class="tg-prev">${safe}</span>`));
  await h.ctrl.act('topic', { id: '5' });
  await h.ctrl.act('tab', { id: 'messages' });
  const html = h.container.innerHTML;
  const time = new Date(date * 1000).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
  assert.ok(html.includes(`<div class="tg-day tg-service">${safe} · ${time}</div>`));
  assert.equal(html.match(/class="tg-msg"/g).length, 1, 'only the normal message takes a full row');
  assert.equal(html.match(/class="tg-day"/g).length, 1, 'day label unchanged');
  assert.doesNotMatch(html, /<img src=x>|Hệ thống|Tin hệ thống/);
});

test('v3: scan filter 2 marks topics with links as link_unknown and scans 2 URL pages when video/file are empty', async () => {
  const h = scanner({
    '0:0': page([1], null, 1),
    '1:0': page([], null, 0),
    '2:0': { topics: [], linkTopics: [], unknown: 0, total: 150, next: 500 },
    '2:500': { topics: [], linkTopics: [8], unknown: 0, total: 150, next: null },
  });
  await h.ctrl.open();
  await h.ctrl.act('scan');
  assert.match(h.container.innerHTML, /Cần thêm khoảng 2 lượt/);
  await h.ctrl.act('scanRun');
  assert.equal(statuses(h)[8], 'link_unknown');
  assert.match(h.container.innerHTML, /Chưa kiểm \(có link\)/);
});

test('v3: S1 link on URL message #41 loads on second URL page and dedupes by documentId', async () => {
  const h = harness({
    ...group,
    telegram_videos: ({ urlCursor, skipVideos }) => {
      if (!urlCursor) {
        return {
          videos: [video(100, { documentId: '9007199254740993', sourceChatId: -1001, sourceType: 'direct' })],
          nextOffset: null,
          urlNextOffset: { offsetId: 41, linkIndex: 0 },
          total: 1,
          hasUnresolvedLinks: false,
          linkError: null,
        };
      }
      assert.equal(skipVideos, true);
      assert.deepEqual(urlCursor, { offsetId: 41, linkIndex: 0 });
      return {
        videos: [
          video(100, { documentId: '9007199254740993', sourceChatId: -1009, sourceType: 'linked', linkCaption: 'S1' }),
          video(791, { documentId: '9007199254740999', sourceChatId: -1009, sourceType: 'linked', linkCaption: 'S1 https://t.me/c/4307086989/1/791' }),
        ],
        nextOffset: null,
        urlNextOffset: null,
        total: 1,
        hasUnresolvedLinks: false,
        linkError: null,
      };
    },
  });
  await h.ctrl.open();
  await h.ctrl.act('topic', { id: '8' });
  assert.equal(h.ctrl.state().videos.length, 1);
  assert.match(h.container.innerHTML, /data-act="more"/);
  await h.ctrl.act('more');
  assert.equal(h.ctrl.state().videos.length, 2, 'dedupes same documentId across direct & linked, appends #791');
  assert.match(h.container.innerHTML, /Mùa 1/);
});

test('v3: chat merges linked album videos and openLink highlights exact target video', async () => {
  const albumVid = video(791, { documentId: '111', sourceChatId: -1009, sourceType: 'linked', groupedId: '55', linkCaption: 'S1' });
  const h = harness({
    ...group,
    telegram_videos: { videos: [], nextOffset: null, urlNextOffset: null, total: 0, hasUnresolvedLinks: true, linkError: 'telegram_network' },
    telegram_messages: {
      messages: [{
        messageId: 20, sender: 'Bot', text: 'S1 https://t.me/c/4307086989/1/791', date: 1700000100, service: false, video: null,
        links: [{ url: 't.me/c/4307086989/1/791', status: 'ok', detail: null, videos: [albumVid] }],
      }],
      nextOffset: null,
      total: 1,
    },
  });
  await h.ctrl.open();
  await h.ctrl.act('topic', { id: '8' });
  assert.doesNotMatch(h.container.innerHTML, /Chủ đề này không có video/, 'transient linkError never claims empty');
  await h.ctrl.act('tab', { id: 'messages' });
  assert.equal(h.ctrl.state().videos.length, 1, 'chat merges resolved linked video into st.videos');
  await h.ctrl.act('openLink', { target: '-1009-791' });
  assert.equal(h.ctrl.state().tab, 'videos');
  assert.match(h.container.innerHTML, /tg-vid is-target/);
});

test('v3: JS thumbCache bounds entries/bytes and reset clears it', () => {
  const c = TelegramView.createThumbCache(2, 10);
  c.set('a', '1234');
  c.set('b', '5678');
  assert.equal(c.get('a'), '1234');
  c.set('c', '9012');
  assert.equal(c.has('b'), false, 'evicts LRU b');
  assert.equal(c.size, 2);
  c.clear();
  assert.equal(c.size, 0);
  assert.equal(c.bytes, 0);
});

test('v3: loadVideos preserves unresolved state across pages and allows manual retry on linkError without auto-loop', async () => {
  let page = 0;
  const h = harness({
    ...group,
    telegram_videos: () => {
      page += 1;
      if (page === 1) {
        return {
          videos: [],
          nextOffset: null,
          urlNextOffset: { offsetId: 50, linkIndex: 15 },
          total: 0,
          hasUnresolvedLinks: true,
          linkError: 'telegram_network',
        };
      }
      return {
        videos: [],
        nextOffset: null,
        urlNextOffset: null,
        total: 0,
        hasUnresolvedLinks: false,
        linkError: null,
      };
    },
  });
  await h.ctrl.open();
  await h.ctrl.act('topic', { id: '8' });
  assert.equal(page, 1, 'never auto-loops on linkError');
  assert.match(h.container.innerHTML, /data-act="retryLinks"/);
  await h.ctrl.act('retryLinks');
  assert.equal(page, 2);
  assert.equal(h.ctrl.state().hasUnresolvedLinks, true, 'page 2 success does not erase page 1 unresolved state');
  assert.notEqual(h.ctrl.state().status[8], 'none', 'does not mark topic empty when earlier page had unresolved links');
  assert.doesNotMatch(h.container.innerHTML, /Chủ đề này không có video/);
});

test('a Telegram video is offered from where it was left, only that video, until logout', async () => {
  const h = harness({
    ...listing,
    telegram_videos: { videos: [video(9), video(10)], nextOffset: null, total: 2 },
    telegram_open: { streamUrl: 'http://127.0.0.1:1/telegram/stream/t', kind: 'MP4' },
    telegram_logout: false,
  });
  await h.ctrl.open();
  await h.ctrl.act('topic', { id: '5' });
  await h.ctrl.act('play', { id: '9' });
  const listeners = {};
  const node = () => ({ className: '', classList: { add() {}, remove() {} }, setAttribute() {}, addEventListener() {}, appendChild() {}, remove() {} });
  const el = { currentTime: 610, duration: 2712, addEventListener: (k, fn) => { listeners[k] = fn; }, removeEventListener() {} };
  const close = TelegramView.attachPlayer({
    root: { querySelector: (q) => (q === '#tpVideo' ? el : q === '#tpStage' ? node() : null) },
    source: h.played[0], invoke: async () => ({}), timers: { document: { createElement: node }, performance: { now: () => 0 } },
  });
  listeners.timeupdate();
  el.currentTime = 0; // teardown reloads the element
  listeners.timeupdate();
  close();
  await h.ctrl.act('play', { id: '10' });
  assert.equal(h.played.at(-1).playback, null);
  await h.ctrl.act('play', { id: '9' });
  assert.deepEqual(h.played.at(-1).playback, { positionSec: 610, durationSec: 2712 });
  await h.ctrl.act('logout', { forgetKeys: false });
  await h.ctrl.open();
  await h.ctrl.act('topic', { id: '5' });
  await h.ctrl.act('play', { id: '9' });
  assert.equal(h.played.at(-1).playback, null);
});

test('the side panel has no narrow strip left and carries its own close button', () => {
  const read = (f) => fs.readFileSync(`${__dirname}/${f}`, 'utf8');
  assert.doesNotMatch(read('styles.css') + read('theater-player.js'), /56px 1fr|minmax\(0, 1fr\) 56px|tp-rail-collapsed|tp-rc-/);
  assert.match(read('telegram-view.js'), /id="tpRailCollapseBtn"/);
});

// --- remembered topic status -------------------------------------------------

const none = { videos: [], nextOffset: null, total: 0 };
const one = { videos: [video(1)], nextOffset: null, total: 1 };
const tags = (h) => ['Tất cả', 'Có video', 'Không có video', 'Chưa kiểm'].map((l) => Number(h.container.innerHTML.match(new RegExp(`data-focus="f-\\w+">${l} (\\d+)<`))[1]));
const fullScan = { '0:0': page([1], null), '1:0': page([], null), '2:0': page([], null) };
// A group whose topic list the test can change between loads.
const remembering = (extra = {}) => {
  const box = { topics: group.telegram_topics };
  box.h = scanner(fullScan, { telegram_topics: () => box.topics, telegram_videos: none, telegram_logout: true, ...extra });
  return box;
};
const newer = (topics) => topics.map((t) => ({ ...t, date: t.date + 60 }));

test('remembered: reload, group switch and reopening the app keep the scan, with no extra calls', async () => {
  const chats = { chats: [{ id: -1001, name: 'A', kind: 'forum' }, { id: -2, name: 'B', kind: 'forum' }], more: false };
  const box = remembering({ telegram_chats: chats });
  await box.h.ctrl.open();
  await box.h.ctrl.act('scan');
  assert.deepEqual(tags(box.h), [4, 2, 2, 0]);
  for (const again of [() => box.h.ctrl.act('reload'), async () => { await box.h.ctrl.act('chat', { id: '-2' }); await box.h.ctrl.act('chat', { id: '-1001' }); }]) {
    box.h.calls.length = 0;
    await again();
    assert.deepEqual(tags(box.h), [4, 2, 2, 0]);
    assert.ok(box.h.calls.every(([c]) => c === 'telegram_chats' || c === 'telegram_topics'));
    assert.doesNotMatch(box.h.container.innerHTML, /data-act="scan"/);
    assert.match(box.h.container.innerHTML, /Chưa chọn chủ đề/);
  }
  const reopened = remembering({ telegram_chats: chats }).h;
  await reopened.ctrl.open();
  assert.deepEqual(tags(reopened), [4, 2, 2, 0]);
  assert.deepEqual(reopened.calls.map(([c]) => c), ['telegram_status', 'telegram_connect', 'telegram_chats', 'telegram_topics']);
});

test('remembered: a changed last message drops "none" and "link_unknown", never "has"', async () => {
  const box = remembering({ telegram_scan: ({ filter }) => ({ ...page(filter ? [] : [1], null), linkTopics: filter === 2 ? [7] : [] }) });
  await box.h.ctrl.open();
  await box.h.ctrl.act('scan');
  await box.h.ctrl.act('reload');
  assert.deepEqual(box.h.ctrl.state().status, { 1: 'has', 5: 'has', 7: 'link_unknown', 8: 'none' });
  for (const shift of [60, -60]) {
    box.topics = group.telegram_topics.map((t) => ({ ...t, date: t.date + shift }));
    stored.set(KEY, JSON.stringify({ '-1001': { 1: ['has', 1], 7: ['link_unknown', 1765548240], 8: ['none', 1765548240] } }));
    await box.h.ctrl.act('reload');
    assert.deepEqual(box.h.ctrl.state().status, { 1: 'has' });
    assert.deepEqual(tags(box.h), [4, 2, 0, 2]);
    assert.match(box.h.container.innerHTML, /2 chủ đề chưa biết/);
  }
});

test('remembered: opening a "has" topic that is now empty forgets it, also with a preview link', async () => {
  const box = remembering();
  box.topics = [topic(1, 'a'), topic(7, 'b', { text: 't.me/abcde/1' })];
  const date = topic(1).date;
  stored.set(KEY, JSON.stringify({ '-1001': { 1: ['has', date], 7: ['has', date], 99: ['has', date] } }));
  await box.h.ctrl.open();
  assert.equal(JSON.parse(stored.get(KEY))['-1001'][99], undefined, 'a deleted topic is pruned');
  await box.h.ctrl.act('topic', { id: '1' });
  await box.h.ctrl.act('topic', { id: '7' });
  await box.h.ctrl.act('reload');
  assert.deepEqual(box.h.ctrl.state().status, { 1: 'none' });
});

test('remembered: a list that may be cut short prunes nothing', async () => {
  const box = remembering();
  box.topics = Array.from({ length: 2000 }, (_, i) => topic(i + 1, 't'));
  stored.set(KEY, JSON.stringify({ '-1001': { 9999: ['has', 1] } }));
  await box.h.ctrl.open();
  assert.deepEqual(JSON.parse(stored.get(KEY))['-1001'][9999], ['has', 1]);
});

test('remembered: a scan stopped halfway keeps what it found and no "none"; a link video keeps its label', async () => {
  const box = remembering({ telegram_scan: () => page([7], 900, 500), telegram_videos: { ...one, videos: [video(1, { sourceType: 'linked' })] } });
  await box.h.ctrl.open();
  await box.h.ctrl.act('scan');
  await box.h.ctrl.act('scanStop');
  await box.h.ctrl.act('topic', { id: '8' });
  await box.h.ctrl.act('reload');
  assert.deepEqual(box.h.ctrl.state().status, { 5: 'has', 7: 'has', 8: 'has' });
  assert.match(box.h.container.innerHTML, /Có video qua link/);
});

test('remembered: only ids, status and time are stored, per group', async () => {
  const box = remembering();
  await box.h.ctrl.open();
  await box.h.ctrl.act('scan');
  const all = JSON.parse(stored.get(KEY));
  assert.deepEqual(Object.keys(all), ['-1001']);
  for (const [id, [status, date, ...rest]] of Object.entries(all['-1001'])) {
    assert.match(id, /^\d+$/);
    assert.ok(['has', 'none'].includes(status) && Number.isInteger(date) && !rest.length);
  }
  assert.doesNotMatch(stored.get(KEY), /General|Tam Thể|hay quá|Út|Hội Quán/);
  // Same topic ids in another group do not borrow the answers.
  const other = remembering({ telegram_chats: { chats: [{ id: -2, name: 'B', kind: 'forum' }], more: false } }).h;
  await other.ctrl.open();
  assert.deepEqual(other.ctrl.state().status, {});
});

test('remembered: logout and a lost session erase it, a passing error does not', async () => {
  const seed = () => stored.set(KEY, JSON.stringify({ '-1001': { 8: ['none', topic(8).date] } }));
  const erases = [
    async (h) => { await h.ctrl.open(); await h.ctrl.act('logout', { forgetKeys: false }); },
    async (h) => { await h.ctrl.open(); await h.ctrl.act('topic', { id: '8' }); },
  ];
  for (const [i, run] of erases.entries()) {
    seed();
    await run(remembering(i ? { telegram_videos: new Error('telegram_session') } : {}).h);
    assert.equal(stored.has(KEY), false);
  }
  for (const extra of [{ telegram_status: { enabled: true, hasKeys: true, hasSession: false } }, { telegram_connect: false }]) {
    seed();
    await remembering(extra).h.ctrl.open();
    assert.equal(stored.has(KEY), false);
  }
  for (const extra of [{ telegram_connect: new Error('telegram_network') }, { telegram_videos: new Error('telegram_network') }, { telegram_status: { enabled: false, hasKeys: false, hasSession: false } }]) {
    seed();
    const h = remembering(extra).h;
    await h.ctrl.open();
    if (extra.telegram_videos) await h.ctrl.act('topic', { id: '8' });
    assert.equal(stored.has(KEY), true);
  }
});

test('remembered: broken or unavailable storage changes nothing', async () => {
  for (const bad of ['{', 'null', '5', '[1]', '{"-1001":"x"}', '{"-1001":{"8":"none"}}']) {
    stored.set(KEY, bad);
    const h = remembering().h;
    await h.ctrl.open();
    assert.deepEqual(h.ctrl.state().status, {});
  }
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw new Error('blocked'); } });
  const h = remembering().h;
  await h.ctrl.open();
  await h.ctrl.act('scan');
  assert.deepEqual(tags(h), [4, 2, 2, 0]);
});

// --- parts: a link to a text message ---------------------------------------
const HEAD = { messageId: 955, sender: 'Means', text: '( FULL ) Season 8~11 <b>', date: 1765548240 };
const NEXT = { messageId: 960, sender: 'Means', text: 'Season 4~5', date: 1765589000 };
const part = (messageId, label, start) => ({ url: `t.me/c/1/1/${messageId}`, label, chatId: -1001, messageId, title: label, originId: 10, start });
const linked = (id) => video(id, { sourceType: 'linked', sourceChatId: -1001, caption: `Season ${id}` });
const partPage = (a) => (a.after == null
  ? { anchor: HEAD, videos: [956, 957].map(linked), reason: 'text', stop: NEXT, next: { after: 959, hadVideo: false, skip: 960 } }
  : { anchor: HEAD, videos: [linked(961)], reason: 'end', stop: null, next: null });
const withParts = (extra = {}) => harness({
  ...listing,
  telegram_videos: { videos: [], parts: [part(700, 'S1', 0), part(955, 'S8~11', 20)], nextOffset: null, total: 0 },
  telegram_part: partPage,
  telegram_open: { streamUrl: 'http://x', size: 1, kind: 'MP4', date: 0 },
  telegram_wait: { waitSecs: 2 },
  ...extra,
});
const openTopic = async (h) => { await h.ctrl.open(); await h.ctrl.act('topic', { id: '5' }); };
const openPart = (h, id = '-1001:955') => h.ctrl.act('part', { id });

test('part rows keep captions and file tooltip without a second filename line', async () => {
  const h = withParts({ telegram_part: { anchor: HEAD, videos: [linked(956), video(957, { sourceChatId: -1001 })], reason: 'end', stop: null, next: null } });
  await openTopic(h);
  await openPart(h);
  assert.match(h.container.innerHTML, /title="E956.mp4"/);
  assert.match(h.container.innerHTML, /class="tg-title" title="Season 956">Season 956/);
  assert.match(h.container.innerHTML, /class="tg-title" title="E957.mp4">E957.mp4/);
  assert.doesNotMatch(h.container.innerHTML, /class="tg-file"/);
  await h.ctrl.act('closePart');
  assert.doesNotMatch(h.container.innerHTML, /class="tg-file"/);
});

test('parts list in order, unread until tapped; then the group, and reading on stays outside it', async () => {
  const h = withParts();
  await openTopic(h);
  assert.equal(h.calls.filter(([c]) => c === 'telegram_part').length, 0, 'no scanning ahead');
  assert.ok(h.container.innerHTML.indexOf('>S1<') < h.container.innerHTML.indexOf('>S8~11<'));
  await openPart(h);
  assert.deepEqual(h.calls.at(-1), ['telegram_part', { chatId: -1001, messageId: 955, after: null, hadVideo: false, skip: null, stops: [700] }]);
  assert.match(h.container.innerHTML, /Tin gốc · Means/);
  assert.match(h.container.innerHTML, /&lt;b&gt;/);
  assert.match(h.container.innerHTML, /Dừng trước tin chữ lúc/);
  await h.ctrl.act('partMore');
  assert.match(h.container.innerHTML, /2 video S8~11 \+ 1 video tiếp/);
  await h.ctrl.act('play', { id: '961', chatId: '-1001' });
  assert.deepEqual(h.played[0].playlist.map((v) => v.messageId), [956, 957, 961]);
  await h.ctrl.act('closePart');
  assert.match(h.container.innerHTML, /S8~11 · 2 video/);
  assert.match(h.container.innerHTML, /Video 2</);
  await openPart(h);
  assert.equal(h.calls.filter(([c]) => c === 'telegram_part').length, 2, 'kept in memory');
});

test('after the read limit the rest still belongs to the part', async () => {
  const h = withParts({ telegram_part: (a) => (a.after == null
    ? { anchor: HEAD, videos: [linked(956)], reason: 'limit', stop: null, next: { after: 1055, hadVideo: true, skip: null } }
    : partPage({ after: null })) });
  await openTopic(h);
  await openPart(h);
  assert.match(h.container.innerHTML, /Đã đọc 100 tin/);
  await h.ctrl.act('partMore');
  await h.ctrl.act('closePart');
  assert.match(h.container.innerHTML, /S8~11 · 2 video/);
});

test('a late answer never replaces the screen opened after it', async () => {
  const waiting = [];
  const h = withParts({ telegram_part: (a) => new Promise((done) => waiting.push(() => done({ ...partPage(a), anchor: { ...HEAD, text: `anchor ${a.messageId}` } }))) });
  await openTopic(h);
  const first = openPart(h, '-1001:700');
  const second = openPart(h);
  waiting[1](); await second;
  waiting[0](); await first;
  assert.match(h.container.innerHTML, /anchor 955/);
  assert.doesNotMatch(h.container.innerHTML, /anchor 700/);
});

test('deleted anchor, flood wait and empty part each say what happened', async () => {
  const gone = withParts({ telegram_part: new Error('telegram_file_gone') });
  await openTopic(gone);
  await openPart(gone);
  assert.match(gone.container.innerHTML, /Tin gốc đã bị xóa/);

  let n = 0;
  const flood = withParts({ telegram_part: (a) => (++n === 1 ? new Error('telegram_flood') : partPage(a)) });
  await openTopic(flood);
  await openPart(flood);
  assert.match(flood.container.innerHTML, /00:02/);
  await flood.second(); await flood.second();
  assert.equal(n, 2);
  assert.match(flood.container.innerHTML, /Season 956/);

  const none = withParts({ telegram_part: { anchor: HEAD, videos: [], reason: 'end', stop: null, next: null } });
  await openTopic(none);
  await openPart(none);
  assert.match(none.container.innerHTML, /Không có video bên dưới tin gốc/);
  assert.doesNotMatch(none.container.innerHTML, /Xem tiếp/);
});

test('loading a part shows its own three placeholders', async () => {
  let finish;
  const h = withParts({ telegram_part: () => new Promise((resolve) => { finish = resolve; }) });
  await openTopic(h);
  const opening = openPart(h);
  assert.match(h.container.innerHTML, /Đang tải…/);
  assert.match(h.container.innerHTML, /Chỉ đọc khi bấm/);
  assert.equal((h.container.innerHTML.match(/class="tg-skeleton"/g) || []).length, 3);
  finish(partPage({}));
  await opening;
});

test('a part link becomes a button on its own line and the other words stay', async () => {
  const text = 'Danh sách <các> phần:\nS8~11 https://t.me/c/1/1/955\nhết';
  const start = text.indexOf('S8~11');
  const link = { url: 't.me/c/1/1/955', status: 'text_only', videos: [], label: 'S8~11', start, end: text.indexOf('\nhết'), part: { chatId: -1001, messageId: 955, title: 'x' } };
  const h = withParts({ telegram_messages: { messages: [{ messageId: 10, sender: 'M', text, date: 0, links: [link] }], nextOffset: null, total: 1 } });
  await openTopic(h);
  await h.ctrl.act('tab', { id: 'messages' });
  const html = h.container.innerHTML;
  assert.match(html, /Danh sách &lt;các&gt; phần:<\/span><button[^>]*data-act="part"/);
  assert.match(html, />hết<\/span>/);
  assert.doesNotMatch(html, /https:\/\/t\.me\/c\/1\/1\/955/);
});

// --- parts: the six replayed faults ------------------------------------------
const paneFor = (h) => {
  const pane = { scrollTop: 0, scrollHeight: 1000, clientHeight: 400 };
  const focused = [];
  h.container.querySelector = (q) => {
    if (q === '[data-videos]') return pane;
    const key = /data-focus="([^"]+)"/.exec(q)?.[1];
    return key ? { focus: () => focused.push(key) } : null;
  };
  return { pane, focused };
};
const gate = () => { let open; const wait = new Promise((r) => { open = r; }); return { wait, open }; };

test('link marks, not loaded videos, are where a part stops: both tabs and later pages', async () => {
  const mark = (messageId, chatId = -1001) => ({ chatId, messageId });
  const h = withParts({
    telegram_videos: (a) => (a.offsetId == null
      ? { videos: [linked(954), linked(953)], parts: [part(951, 'S1', 0)], marks: [mark(954), mark(999, -2002)], nextOffset: 900, total: 2 }
      : { videos: [], parts: [], marks: [mark(800)], nextOffset: null, total: 2 }),
    telegram_messages: { messages: [{ messageId: 10, text: 'x', date: 0, links: [{ url: 't.me/c/1/1/700', status: 'ok', videos: [], target: mark(700) }] }], nextOffset: null, total: 1 },
  });
  await openTopic(h);
  await h.ctrl.act('more');
  await h.ctrl.act('tab', { id: 'messages' });
  await openPart(h, '-1001:951');
  assert.deepEqual([...h.calls.at(-1)[1].stops].sort((a, b) => a - b), [700, 800, 954], '953 is only an album member; 999 is another chat');
});

test('a failed play or next page never hides the parts', async () => {
  const h = withParts({ telegram_videos: { videos: [], parts: [part(955, 'S8~11', 0)], nextOffset: null, total: 0 }, telegram_open: new Error('telegram_network') });
  await openTopic(h);
  await openPart(h);
  await h.ctrl.act('play', { id: '956', chatId: '-1001' });
  await h.ctrl.act('closePart');
  assert.match(h.container.innerHTML, /S8~11 · 2 video/);
  assert.match(h.container.innerHTML, /Không kết nối được Telegram/);

  const paged = withParts({ telegram_videos: (a) => (a.offsetId == null ? { videos: [], parts: [part(955, 'S8~11', 0)], nextOffset: 9, total: 0 } : new Error('telegram_network')) });
  await openTopic(paged);
  await paged.ctrl.act('more');
  assert.match(paged.container.innerHTML, /data-act="part"/);
});

test('a failed playlist pick is reported to the player, never retried behind its back', async () => {
  let code = null;
  const h = withParts({ telegram_open: () => (code ? new Error(code) : { streamUrl: 'http://x', size: 1, kind: 'MP4', date: 0 }) });
  await openTopic(h);
  await openPart(h);
  const pick = () => h.ctrl.act('play', { id: '957', chatId: '-1001', inPlayer: true });
  assert.equal(await pick(), undefined);
  code = 'telegram_network';
  assert.match(await pick(), /Không kết nối được Telegram/);
  code = 'secret /Users/x';
  assert.doesNotMatch(await pick(), /secret|Users/);
  code = 'telegram_flood';
  assert.match(await pick(), /00:02/);
  const opens = () => h.calls.filter(([c]) => c === 'telegram_open').length;
  const before = opens();
  await h.second(); await h.second();
  assert.equal(opens(), before);
  code = 'telegram_session';
  assert.match(await pick(), /Phiên đăng nhập/);
  assert.match(await pick(), /Phiên đăng nhập/, 'a second pick still says why');
});

test('the player shows the pick error beside the playlist', async () => {
  const listen = [];
  const pickButton = { addEventListener: (k, fn) => listen.push(fn), dataset: { tgPick: '1' } };
  const rail = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [pickButton] };
  const node = () => ({ classList: { add() {}, remove() {} }, setAttribute() {}, addEventListener() {}, appendChild() {}, remove() {} });
  const el = { addEventListener() {}, removeEventListener() {} };
  TelegramView.attachPlayer({
    root: { querySelector: (q) => (q === '#tpVideo' ? el : q === '#tpStage' ? node() : rail) },
    source: { size: 1, date: 0, kind: 'MP4', messageId: 1, playlist: [{ messageId: 1, title: 'a' }, { messageId: 2, title: 'b' }] },
    invoke: async () => ({}), onPick: async () => 'Lỗi <thử>', timers: { document: { createElement: node }, performance: { now: () => 0 } },
  });
  await listen[0]();
  assert.match(rail.innerHTML, /role="alert"[^]*Lỗi &lt;thử&gt;/);
});

test('collapsing while reading on drops the late stretch', async () => {
  const late = gate();
  let n = 0;
  const h = withParts({ telegram_part: async (a) => {
    n += 1;
    if (n === 1) return partPage(a);
    if (n === 2) return { anchor: HEAD, videos: [linked(961)], reason: 'text', stop: NEXT, next: { after: 970, hadVideo: false, skip: 971 } };
    if (n === 3) await late.wait;
    return { anchor: HEAD, videos: [linked(n === 3 ? 980 : 961)], reason: 'end', stop: null, next: null };
  } });
  await openTopic(h);
  await openPart(h);
  await h.ctrl.act('partMore');
  const reading = h.ctrl.act('partMore');
  await h.ctrl.act('partCollapse');
  late.open();
  await reading;
  assert.doesNotMatch(h.container.innerHTML, /Season 980|Season 961/);
  await h.ctrl.act('partMore');
  assert.equal(h.calls.at(-1)[1].after, 959, 'reads on from the first stretch again');
});

test('older messages arriving late leave the part alone; going back keeps place and focus', async () => {
  const late = gate();
  const h = withParts({ telegram_messages: async (a) => {
    if (a.offsetId != null) await late.wait;
    return { messages: [{ messageId: a.offsetId == null ? 20 : 10, text: 't', date: 0, links: [] }], nextOffset: a.offsetId == null ? 20 : null, total: 2 };
  } });
  await openTopic(h);
  const { pane, focused } = paneFor(h);
  await h.ctrl.act('tab', { id: 'messages' });
  pane.scrollTop = 300;
  const older = h.ctrl.act('moreMsgs');
  await h.ctrl.act('part', { id: '-1001:955', target: 'pm20-x' });
  pane.scrollTop = 50;
  pane.scrollHeight = 1600; // the list behind the part will be this tall
  late.open();
  await older;
  assert.equal(pane.scrollTop, 50);
  await h.ctrl.act('closePart');
  assert.equal(pane.scrollTop, 900, '700 from the bottom, as before');
  assert.equal(focused.at(-1), 'pm20-x');
});

test('the place kept for the player is used once, and only when it opened', async () => {
  let ok = false;
  const h = withParts({ telegram_open: () => (ok ? { streamUrl: 'http://x', size: 1, kind: 'MP4', date: 0 } : new Error('telegram_network')) });
  await openTopic(h);
  await openPart(h);
  const { pane } = paneFor(h);
  const play = () => h.ctrl.act('play', { id: '956', chatId: '-1001' });
  pane.scrollTop = 500;
  await play();
  pane.scrollTop = 1500;
  await h.ctrl.open();
  assert.equal(pane.scrollTop, 1500, 'a failed open keeps nothing');
  ok = true;
  pane.scrollTop = 500;
  await play();
  pane.scrollTop = 0;
  await h.ctrl.open();
  assert.equal(pane.scrollTop, 500);
  pane.scrollTop = 1500;
  await h.ctrl.open();
  assert.equal(pane.scrollTop, 1500);
});
