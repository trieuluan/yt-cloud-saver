const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const TheaterPlayer = require('./theater-player.js');

test('seek zones respect theater boundaries', () => {
  assert.equal(TheaterPlayer.seekZone(34, 100), 'left');
  assert.equal(TheaterPlayer.seekZone(35, 100), 'center');
  assert.equal(TheaterPlayer.seekZone(65, 100), 'center');
  assert.equal(TheaterPlayer.seekZone(66, 100), 'right');
  assert.equal(TheaterPlayer.seekZone(0, 0), 'center');
});

test('speed memory separates playlists and channels and falls back to preferences', () => {
  const channel = TheaterPlayer.speedKey({ channelFolder: 'Channel' }, null);
  const playlist = TheaterPlayer.speedKey({ channelFolder: 'Channel' }, { id: 'p1' });
  const memory = { [channel]: 1.5, [playlist]: 0.75 };
  assert.equal(TheaterPlayer.rememberedSpeed(memory, channel, 1.25), 1.5);
  assert.equal(TheaterPlayer.rememberedSpeed(memory, playlist, 1.25), 0.75);
  assert.equal(TheaterPlayer.rememberedSpeed(memory, 'channel:other', 1.25), 1.25);
  assert.equal(TheaterPlayer.rememberedSpeed({ [channel]: 99 }, channel, 1), 1);
});

test('speed selection persists per context and is restored on reopening', async () => {
  const original = global.localStorage;
  const values = new Map();
  global.localStorage = { getItem: (key) => values.get(key) || null, setItem: (key, value) => values.set(key, value) };
  const env = createMockDomEnv({ prefs: { playbackRate: 1.25 } });
  try {
    await env.controller.openVideo({ videoId: 'a', channelFolder: 'A' });
    const rate = { getAttribute: () => '1.5', closest: (sel) => sel === '[data-tp-srate]' ? rate : null };
    env.handlers.click({ target: rate });
    assert.equal(JSON.parse(values.get('ytcs_speed_memory'))['channel:A'], 1.5);
    await env.controller.openVideo({ videoId: 'b', channelFolder: 'B' });
    assert.equal(env.video.playbackRate, 1.25);
    await env.controller.openVideo({ videoId: 'a', channelFolder: 'A' });
    assert.equal(env.video.playbackRate, 1.5);
    await env.controller.openVideo({ videoId: 'a', channelFolder: 'A' }, { id: 'playlist' });
    assert.equal(env.video.playbackRate, 1.25);
    env.handlers.click({ target: rate });
    assert.equal(JSON.parse(values.get('ytcs_speed_memory'))['playlist:playlist'], 1.5);
  } finally { env.cleanup(); global.localStorage = original; }
});

test('double click seeks without toggling playback', async () => {
  const env = createMockDomEnv();
  try {
    await env.controller.openVideo({ videoId: 'a' });
    env.video.currentTime = 50;
    env.handlers.click({ target: env.video, detail: 1 });
    env.handlers.click({ target: env.video, detail: 2 });
    env.handlers.dblclick({ target: env.video, clientX: 105 });
    await new Promise((resolve) => setTimeout(resolve, 240));
    assert.equal(env.video.currentTime, 40);
    assert.equal(env.video.paused, false);
    env.handlers.dblclick({ target: env.video, clientX: 145 });
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(env.video.currentTime, 50);
    let fullscreen = 0;
    env.getNode('#tpFullscreenBtn').click = () => { fullscreen++; };
    env.handlers.dblclick({ target: env.video, clientX: 125 });
    assert.equal(fullscreen, 1);
  } finally { env.cleanup(); }
});

test('nextSubMode cycles bilingual -> translated -> original -> off -> bilingual', () => {
  let m = 'bilingual';
  m = TheaterPlayer.nextSubMode(m);
  assert.equal(m, 'translated');
  m = TheaterPlayer.nextSubMode(m);
  assert.equal(m, 'original');
  m = TheaterPlayer.nextSubMode(m);
  assert.equal(m, 'off');
  m = TheaterPlayer.nextSubMode(m);
  assert.equal(m, 'bilingual');
});

test('isWatchedProgress marks >= 92% as completed', () => {
  assert.equal(TheaterPlayer.isWatchedProgress(91, 100), false);
  assert.equal(TheaterPlayer.isWatchedProgress(92, 100), true);
  assert.equal(TheaterPlayer.isWatchedProgress(0, 0), false);
});

test('computeDubRate stays bounded within [0.7, 3.5]', () => {
  const shortCue = { startMs: 0, endMs: 500 };
  const longText = 'Một câu thoại rất dài để kiểm tra tốc độ đọc thuyết minh AI tự động khớp khung hình';
  const r = TheaterPlayer.computeDubRate(longText, shortCue, 1.0, 1.0);
  assert.ok(r >= 1.0 && r <= 3.5);
});

test('getNextSeriesEpisode returns next episode or null at end', () => {
  const series = {
    id: 's1',
    episodes: [
      { videoId: 'ep1', episodeNumber: 1 },
      { videoId: 'ep2', episodeNumber: 2 },
    ],
  };
  assert.equal(TheaterPlayer.getNextSeriesEpisode(series, 'ep1').videoId, 'ep2');
  assert.equal(TheaterPlayer.getNextSeriesEpisode(series, 'ep2'), null);
});

test('pickDefaultLibraryItem prioritizes most recent in-progress video', () => {
  const items = [
    { videoId: 'v1', title: 'Done', playback: { positionSec: 90, durationSec: 100, completed: true, lastWatchedAt: '2026-12-20T12:00:00Z' } },
    { videoId: 'v2', title: 'Older Progress', playback: { positionSec: 40, durationSec: 100, completed: false, lastWatchedAt: '2026-12-20T10:00:00Z' } },
    { videoId: 'v3', title: 'Recent Progress', playback: { positionSec: 25, durationSec: 100, completed: false, lastWatchedAt: '2026-12-20T13:00:00Z' } },
  ];
  assert.equal(TheaterPlayer.pickDefaultLibraryItem(items).videoId, 'v3');
  assert.equal(TheaterPlayer.pickDefaultLibraryItem([{ videoId: 'v0' }]).videoId, 'v0');
  assert.equal(TheaterPlayer.pickDefaultLibraryItem([]), null);
});

test('buildShuffledQueue keeps startVideoId first and preserves all unique items', () => {
  const ids = ['v1', 'v2', 'v3', 'v4', 'v2'];
  const q = TheaterPlayer.buildShuffledQueue(ids, 'v3', () => 0.25);
  assert.equal(q[0], 'v3');
  assert.equal(q.length, 4);
  assert.deepEqual(new Set(q), new Set(['v1', 'v2', 'v3', 'v4']));
  assert.equal(TheaterPlayer.getNextQueueVideoId(q, 'v3'), q[1]);
  assert.equal(TheaterPlayer.getNextQueueVideoId(q, q[3]), null);
});

test('shortcutAction maps player shortcuts without intercepting other keys', () => {
  const shortcuts = { ' ': 'play', k: 'play', ArrowLeft: 'back5', j: 'back10', ArrowRight: 'forward5', l: 'forward10', m: 'mute', f: 'fullscreen', c: 'subtitles' };
  for (const [key, action] of Object.entries(shortcuts)) assert.equal(TheaterPlayer.shortcutAction(key), action);
  assert.equal(TheaterPlayer.shortcutAction('x'), null);
});

test('pause survives metadata reload and play toggle resumes', async () => {
  const saved = { document: global.document, fetch: global.fetch, requestAnimationFrame: global.requestAnimationFrame, cancelAnimationFrame: global.cancelAnimationFrame };
  const handlers = {};
  const element = () => ({ dataset: {}, classList: { add() {}, remove() {}, toggle() {} }, style: {}, setAttribute() {}, getAttribute() {}, closest() { return null; }, querySelector() { return null; }, insertBefore(child) { child.parentNode = this; }, appendChild(child) { child.parentNode = this; } });
  const nodes = new Map();
  const video = Object.assign(element(), {
    paused: true, duration: 100, currentTime: 0, buffered: { length: 0 }, plays: 0,
    play() { this.paused = false; this.plays++; this.onplay?.(); return Promise.resolve(); },
    pause() { this.paused = true; this.onpause?.(); },
    removeAttribute() {}, load() {},
  });
  nodes.set('#tpVideo', video);
  const container = {
    isConnected: true, getClientRects: () => [1], addEventListener(type, fn) { handlers[type] = fn; },
    querySelector(selector) { if (!nodes.has(selector)) nodes.set(selector, element()); return nodes.get(selector); },
    querySelectorAll: () => [], set innerHTML(value) {},
  };
  global.document = { addEventListener(type, fn) { handlers[type] = fn; }, activeElement: null };
  global.fetch = async () => ({ ok: false });
  global.requestAnimationFrame = () => 1;
  global.cancelAnimationFrame = () => {};
  const stage = container.querySelector('#tpStage');
  stage.contains = () => false;
  try {
    const controller = TheaterPlayer.createController({ container, invokeCmd: async () => ({}) });
    await controller.openVideo({ videoId: 'video', title: 'Video', durationSec: 100 });
    video.onloadedmetadata();
    assert.equal(video.plays, 1);
    const button = { id: 'tpPlayToggle', closest: (selector) => selector === '#tpPlayToggle' ? button : null };
    handlers.click({ target: button });
    assert.equal(video.paused, true);
    video.onloadedmetadata();
    assert.equal(video.plays, 1);
    handlers.click({ target: button });
    assert.equal(video.paused, false);
    assert.equal(video.plays, 2);
    video.id = 'tpVideo';
    handlers.click({ target: video });
    await new Promise((resolve) => setTimeout(resolve, 240));
    assert.equal(video.paused, true);
    video.onloadedmetadata();
    assert.equal(video.plays, 2);
    handlers.keydown({ target: { closest: () => null }, key: 'k', preventDefault() {} });
    assert.equal(video.paused, false);
    controller.destroy();
  } finally {
    Object.assign(global, saved);
  }
});

function createMockDomEnv({ subResponse = null, prefs = {}, layoutMemory, onExpandMini, onPlayLibraryItem, onProgressSaved, cueDom = false } = {}) {
  const saved = {
    document: global.document,
    window: global.window,
    fetch: global.fetch,
    requestAnimationFrame: global.requestAnimationFrame,
    cancelAnimationFrame: global.cancelAnimationFrame,
    localStorage: global.localStorage,
  };
  const handlers = {};
  const winHandlers = {};
  const savedPrefs = [];
  let animationFrame;
  const makeEl = (id = null) => {
    const classes = new Set();
    const attrs = new Map();
    const el = {
      id,
      dataset: {},
      set innerHTML(value) { this.html = value; this.firstChild = {}; },
      get innerHTML() { return this.html || ''; },
      textContent: '',
      style: {},
      classList: {
        add(...names) { names.forEach((n) => classes.add(n)); },
        remove(...names) { names.forEach((n) => classes.delete(n)); },
        toggle(name, force) {
          if (force === undefined) {
            if (classes.has(name)) classes.delete(name);
            else classes.add(name);
          } else if (force) classes.add(name);
          else classes.delete(name);
        },
        contains(name) { return classes.has(name); },
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      closest() { return null; },
      getBoundingClientRect() { return { left: 100, width: 50, top: 0, height: 38 }; },
      focus() {},
      replaceChildren(...children) { this.children = children; },
      appendChild(child) { child.parentNode = this; (this.children ||= []).push(child); return child; },
      insertBefore(child) { child.parentNode = this; return child; },
      querySelector() { return null; },
    };
    return el;
  };
  const nodes = new Map();
  const getNode = (sel) => {
    if (!nodes.has(sel)) nodes.set(sel, makeEl(sel.startsWith('#') ? sel.slice(1) : null));
    return nodes.get(sel);
  };
  const video = Object.assign(makeEl('tpVideo'), {
    paused: false,
    readyState: 4,
    duration: 120,
    currentTime: 10,
    volume: 0.85,
    muted: false,
    playbackRate: 1.0,
    buffered: { length: 0 },
    play() { this.paused = false; this.onplay?.(); return Promise.resolve(); },
    pause() { this.paused = true; this.onpause?.(); },
    removeAttribute(name) { if (name === 'src') this.src = ''; },
    load() { this.loadCount = (this.loadCount || 0) + 1; },
  });
  nodes.set('#tpVideo', video);
  const stage = getNode('#tpStage');
  stage.contains = () => false;
  const body = getNode('#tpDrawerBody');
  let cueRows = [];
  if (cueDom) {
    body.clientHeight = 500;
    body.scrollTop = 0;
    Object.defineProperty(body, 'innerHTML', {
      get() { return this.html || ''; },
      set(value) {
        this.html = value;
        cueRows = Array.from(value.matchAll(/class="tp-cue-row( active)?" data-cue-idx="(\d+)"/g), (match) => {
          const row = makeEl();
          row.dataset.cueIdx = match[2];
          row.offsetHeight = 70;
          if (match[1]) row.classList.add('active');
          return row;
        });
      },
    });
    body.querySelectorAll = () => cueRows;
  }

  const container = {
    classList: makeEl().classList,
    isConnected: true,
    getClientRects: () => [1],
    addEventListener(type, fn) { handlers[type] = fn; },
    querySelector(selector) {
      if (cueDom && selector.startsWith('.tp-cue-row[data-cue-idx=')) return cueRows.find((row) => selector.includes(`"${row.dataset.cueIdx}"`)) || null;
      return getNode(selector);
    },
    querySelectorAll(selector) { return cueDom && selector === '.tp-cue-row.active' ? cueRows.filter((row) => row.classList.contains('active')) : []; },
    set innerHTML(value) { this.html = value; },
  };
  if (layoutMemory) {
    const storage = { ytcs_sub_layout_memory: JSON.stringify(layoutMemory) };
    global.localStorage = { getItem: (key) => storage[key] ?? null, setItem: (key, value) => { storage[key] = value; } };
  }
  global.document = {
    createElement() { return makeEl(); },
    addEventListener(type, fn) { handlers[type] = fn; },
    removeEventListener(type) { delete handlers[type]; },
    activeElement: null,
    fullscreenElement: null,
  };
  global.window = {
    addEventListener(type, fn) { winHandlers[type] = fn; },
    removeEventListener(type) { delete winHandlers[type]; },
  };
  global.fetch = async (url) => {
    if (String(url).includes('/subtitles/')) {
      return subResponse ? { ok: true, json: async () => subResponse } : { ok: false };
    }
    return { ok: true, json: async () => ({ source: 'local' }) };
  };
  global.requestAnimationFrame = (callback) => { animationFrame = callback; return 1; };
  global.cancelAnimationFrame = () => {};

  const controller = TheaterPlayer.createController({
    container,
    invokeCmd: async () => ({}),
    getPlayerPrefs: () => prefs,
    onSavePrefs: (patch) => savedPrefs.push(patch),
    onExpandMini,
    onPlayLibraryItem,
    onProgressSaved,
  });

  return {
    controller,
    handlers,
    winHandlers,
    getNode,
    video,
    tick() { animationFrame(); },
    savedPrefs,
    container,
    getCueRows: () => cueRows,
    cleanup() {
      controller.destroy();
      Object.assign(global, saved);
    },
  };
}

test('mini playback keeps its icon between frames and toggles state', async () => {
  const env = createMockDomEnv();
  try {
    await env.controller.openVideo({ videoId: 'mini-play' });
    env.video.onloadedmetadata();
    const button = env.getNode('#tpMiniPlay');
    const click = () => env.handlers.click({ target: { closest: (selector) => selector === '#tpMiniPlay' ? button : null } });
    const icon = button.firstChild;
    assert.equal(button.dataset.state, 'playing');
    for (let frame = 0; frame < 3; frame++) {
      env.video.ontimeupdate();
      env.tick();
      assert.strictEqual(button.firstChild, icon);
    }
    click();
    assert.equal(env.video.paused, true);
    assert.equal(button.dataset.state, 'paused');
    assert.equal(button.getAttribute('aria-label'), 'Phát');
    assert.equal(button.getAttribute('title'), 'Phát');
    click();
    assert.equal(env.video.paused, false);
    assert.equal(button.dataset.state, 'playing');
    assert.equal(button.getAttribute('aria-label'), 'Tạm dừng');
    assert.equal(button.getAttribute('title'), 'Tạm dừng');
    click();
    assert.equal(env.video.paused, true);
    assert.equal(button.dataset.state, 'paused');
    assert.equal(button.getAttribute('aria-label'), 'Phát');
  } finally { env.cleanup(); }
});

test('mini timeline supports pointer dragging and keyboard seeking', async () => {
  const env = createMockDomEnv();
  try {
    await env.controller.openVideo({ videoId: 'mini-seek' });
    env.container.classList.add('tp-mini');
    const slider = env.getNode('#tpMiniProgress');
    slider.closest = (selector) => selector.includes('#tpMiniProgress') ? slider : null;
    env.handlers.pointerdown({ target: slider, clientX: 125 });
    assert.equal(env.video.currentTime, 60);
    env.winHandlers.pointermove({ clientX: 150 });
    env.winHandlers.pointerup();
    assert.equal(env.video.currentTime, 120);
    let prevented = false;
    env.handlers.keydown({ target: slider, key: 'ArrowLeft', preventDefault() { prevented = true; } });
    assert.equal(env.video.currentTime, 115);
    assert.equal(slider.getAttribute('aria-valuenow'), '115');
    assert.equal(prevented, true);
  } finally { env.cleanup(); }
});

test('relative seek bursts update the UI immediately and commit once', async () => {
  const env = createMockDomEnv();
  try {
    await env.controller.openVideo({ videoId: 'seek' });
    let position = 50;
    let writes = 0;
    Object.defineProperty(env.video, 'currentTime', { configurable: true, get: () => position, set: (value) => { position = value; writes++; } });
    const press = (key) => env.handlers.keydown({ target: { closest: () => null }, key, preventDefault() {} });
    press('ArrowRight'); press('ArrowRight'); press('l'); press('ArrowLeft');
    assert.equal(writes, 0);
    assert.equal(env.getNode('#tpCurTime').textContent, '1:05');
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(writes, 1);
    assert.equal(position, 65);
    assert.equal(env.video.paused, false);
    press('j'); press('ArrowLeft');
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(writes, 2);
    assert.equal(position, 50);
    press('l');
    env.controller.destroy();
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(writes, 2);
  } finally { env.cleanup(); }
});

test('ready and advancing events recover loading without resuming intentional pauses', async () => {
  const env = createMockDomEnv();
  try {
    await env.controller.openVideo({ videoId: 'recover' });
    const overlay = env.getNode('#tpLoadingOverlay');
    for (const event of ['onseeked', 'oncanplay', 'onplaying', 'ontimeupdate']) {
      env.video.onwaiting();
      env.video.paused = true;
      env.video[event]();
      assert.equal(overlay.classList.contains('hidden'), true, event);
      assert.equal(env.video.paused, false, event);
    }
    env.video.pause();
    env.video.onseeked();
    assert.equal(env.video.paused, true);
    env.video.readyState = 2;
    env.video.play();
    env.video.onwaiting();
    env.video.currentTime += 1;
    env.video.ontimeupdate();
    assert.equal(overlay.classList.contains('hidden'), true);
  } finally { env.cleanup(); }
});

test('loading overlay follows playback, buffering, pause and retry', async () => {
  const env = createMockDomEnv();
  try {
    await env.controller.openVideo({ videoId: 'v1', remotePath: 'drive:video', title: 'Video' });
    const overlay = env.getNode('#tpLoadingOverlay');
    const retry = env.getNode('#tpRetry');
    let loads = 0;
    env.video.load = () => { loads++; };
    env.video.onloadstart();
    assert.equal(overlay.classList.contains('hidden'), false);
    env.video.onplaying();
    assert.equal(overlay.classList.contains('hidden'), true);
    env.video.onwaiting();
    assert.equal(overlay.classList.contains('hidden'), false);
    env.video.oncanplay();
    assert.equal(overlay.classList.contains('hidden'), true);
    env.video.onstalled();
    env.video.pause();
    assert.equal(overlay.classList.contains('hidden'), true);
    env.video.onerror();
    assert.equal(loads, 1);
    env.video.onerror();
    assert.equal(overlay.classList.contains('hidden'), false);
    assert.equal(retry.classList.contains('hidden'), false);
    retry.onclick();
    assert.equal(loads, 2);
    assert.equal(env.video.paused, false);
    assert.equal(retry.classList.contains('hidden'), true);
    env.video.onplaying();
    assert.equal(overlay.classList.contains('hidden'), true);
  } finally { env.cleanup(); }
});

test('CORS retry restores paused position and reports a second error', async () => {
  const env = createMockDomEnv();
  try {
    await env.controller.openVideo({ videoId: 'cors', title: 'Test' }, null, { autoPlay: false });
    env.video.currentTime = 42;
    env.video.pause();
    let removed = 0, loads = 0;
    env.video.removeAttribute = (name) => { if (name === 'crossorigin') removed++; };
    env.video.load = () => { loads++; env.video.currentTime = 0; };
    env.video.onerror();
    assert.equal(removed, 1);
    assert.equal(loads, 1);
    env.video.onloadedmetadata();
    assert.equal(env.video.currentTime, 42);
    assert.equal(env.video.paused, true);
    env.video.onerror();
    assert.equal(loads, 1);
    assert.equal(env.getNode('#tpLoadingText').textContent, 'Không thể tải video');
  } finally { env.cleanup(); }
});

test('CORS retry restores playing state', async () => {
  const env = createMockDomEnv();
  try {
    await env.controller.openVideo({ videoId: 'cors-playing', title: 'Test' });
    env.video.currentTime = 37;
    env.video.load = () => { env.video.currentTime = 0; env.video.pause(); };
    env.video.onerror();
    env.video.onloadedmetadata();
    assert.equal(env.video.currentTime, 37);
    assert.equal(env.video.paused, false);
  } finally { env.cleanup(); }
});

test('volume pointer drag updates video volume smoothly and wheel adjusts by 5%', async () => {
  const env = createMockDomEnv({ prefs: { volume: 0.85, muted: false } });
  try {
    await env.controller.openVideo({ videoId: 'v1', title: 'Vol Test', durationSec: 120 });
    const slider = env.getNode('#tpVolumeSlider');
    slider.closest = (sel) => (sel === '#tpVolumeSlider' ? slider : null);

    // Drag to 40% (left: 100, width: 50 -> clientX: 120 => 0.40)
    env.handlers.pointerdown({ target: slider, clientX: 120, stopPropagation() {} });
    assert.ok(Math.abs(env.video.volume - 0.4) < 0.001);
    assert.equal(env.video.muted, false);

    // Drag to 0% -> mutes
    env.winHandlers.pointermove({ clientX: 100 });
    assert.equal(env.video.volume, 0);
    assert.equal(env.video.muted, true);

    // Drag to 72% -> unmutes
    env.winHandlers.pointermove({ clientX: 136 });
    assert.ok(Math.abs(env.video.volume - 0.72) < 0.001);
    assert.equal(env.video.muted, false);

    env.winHandlers.pointerup();
    assert.equal(env.savedPrefs.at(-1).muted, false);
    assert.ok(Math.abs(env.savedPrefs.at(-1).volume - 0.72) < 0.001);

    // Releasing drag over #tpVideo does not pause playback
    env.handlers.click({ target: env.video });
    assert.equal(env.video.paused, false);

    // Wheel up increases volume by 5%
    const volArea = env.getNode('#tpVolArea');
    volArea.closest = (sel) => (sel === '#tpVolArea' ? volArea : null);
    env.handlers.wheel({ target: volArea, deltaY: -100, preventDefault() {} });
    assert.ok(Math.abs(env.video.volume - 0.77) < 0.001);
    const mute = env.getNode('#tpMuteBtn');
    mute.closest = (sel) => sel === '#tpMuteBtn' ? mute : null;
    env.handlers.click({ target: mute });
    assert.equal(env.video.muted, true);
    env.handlers.click({ target: mute });
    assert.equal(env.video.muted, false);
  } finally {
    env.cleanup();
  }
});

test('CC and AI dubbing stay disabled when video has 0 cues without overwriting prefs', async () => {
  const env = createMockDomEnv({ subResponse: { cues: [] }, prefs: { subMode: 'bilingual', dubEnabled: true } });
  try {
    await env.controller.openVideo({ videoId: 'v_nosub', title: 'No Sub', durationSec: 100 });
    const subBtn = env.getNode('#tpSubBtn');
    const dubBtn = env.getNode('#tpDubBtn');
    assert.equal(subBtn.getAttribute('aria-disabled'), 'true');
    assert.equal(subBtn.classList.contains('is-on'), false);
    assert.equal(subBtn.classList.contains('is-unavailable'), true);
    assert.equal(env.getNode('#tpSubTip').textContent, 'Video chưa có phụ đề');

    assert.equal(dubBtn.getAttribute('aria-disabled'), 'true');
    assert.equal(dubBtn.classList.contains('is-dub-on'), false);
    assert.equal(dubBtn.classList.contains('is-unavailable'), true);

    // Clicking CC or pressing 'c' does not activate CC or overwrite saved prefs
    subBtn.closest = (sel) => (sel === '#tpSubBtn' ? subBtn : null);
    env.handlers.click({ target: subBtn });
    env.handlers.keydown({ target: { closest: () => null }, key: 'c', preventDefault() {} });
    assert.equal(subBtn.classList.contains('is-on'), false);
    assert.equal(env.savedPrefs.length, 0);
  } finally {
    env.cleanup();
  }
});

test('CC enables when cues exist and Settings gear changes speed and sub mode', async () => {
  const env = createMockDomEnv({
    subResponse: { cues: [{ startMs: 0, endMs: 2000, translated: 'Xin chào', original: 'Hello' }] },
    prefs: { subMode: 'bilingual', dubEnabled: false },
  });
  try {
    await env.controller.openVideo({ videoId: 'v_sub', title: 'With Sub', durationSec: 100 });
    const subBtn = env.getNode('#tpSubBtn');
    assert.equal(subBtn.getAttribute('aria-disabled'), 'false');
    assert.equal(subBtn.classList.contains('is-on'), true);

    // Toggle CC off -> on
    subBtn.closest = (sel) => (sel === '#tpSubBtn' ? subBtn : null);
    env.handlers.click({ target: subBtn });
    assert.equal(subBtn.classList.contains('is-on'), false);
    assert.equal(env.savedPrefs.at(-1).subMode, 'off');

    env.handlers.click({ target: subBtn });
    assert.equal(subBtn.classList.contains('is-on'), true);
    assert.equal(env.savedPrefs.at(-1).subMode, 'bilingual');

    // Open Settings gear and change playback speed to 1.5x
    const gearBtn = env.getNode('#tpSettingsBtn');
    gearBtn.closest = (sel) => (sel === '#tpSettingsBtn' ? gearBtn : null);
    env.handlers.click({ target: gearBtn });
    assert.equal(env.getNode('#tpSettingsMenu').classList.contains('is-open'), true);

    const rateOpt = {
      getAttribute: (k) => (k === 'data-tp-srate' ? '1.5' : null),
      closest: (sel) => (sel === '[data-tp-srate]' ? rateOpt : (sel === '#tpSettingsMenu' ? env.getNode('#tpSettingsMenu') : null)),
    };
    env.handlers.click({ target: rateOpt });
    assert.equal(env.video.playbackRate, 1.5);
    assert.equal(env.getNode('#tpGearBadge').textContent, '1.5×');

    for (const [attribute, value, expected] of [
      ['data-tp-ssub', 'original', { subMode: 'original' }],
      ['data-tp-sfont', '20', { fontSize: 20 }],
      ['data-tp-sdub-toggle', '', { dubEnabled: true }],
    ]) {
      const option = { getAttribute: () => value, closest: (selector) => selector === `[${attribute}]` ? option : null };
      env.handlers.click({ target: option });
      assert.deepEqual(env.savedPrefs.at(-1), expected);
    }

    // Escape closes Settings menu
    env.handlers.keydown({ target: { closest: () => null }, key: 'Escape', preventDefault() {} });
    assert.equal(env.getNode('#tpSettingsMenu').classList.contains('is-open'), false);
  } finally {
    env.cleanup();
  }
});

test('sign-only video exposes subtitle settings and persists sign style', async () => {
  const env = createMockDomEnv({ subResponse: { cues: [], signs: [{ translated: 'Bảng', startMs: 0, endMs: 20000 }] } });
  try {
    await env.controller.openVideo({ videoId: 'sign-only', title: 'Signs' });
    const gear = env.getNode('#tpSettingsBtn');
    gear.closest = (selector) => selector === '#tpSettingsBtn' ? gear : null;
    env.handlers.click({ target: gear });
    assert.match(env.getNode('#tpSettingsMenu').innerHTML, /data-tp-snav="subtitles"/);
    const nav = { closest: (selector) => selector === '[data-tp-snav]' ? nav : null, getAttribute: () => 'subtitles' };
    env.handlers.click({ target: nav });
    assert.match(env.getNode('#tpSettingsMenu').innerHTML, /Hòa vào phim/);
    const option = { closest: (selector) => selector === '[data-tp-sign-style]' ? option : null, getAttribute: () => 'box' };
    env.handlers.click({ target: option });
    assert.deepEqual(env.savedPrefs.at(-1), { signStyle: 'box' });
  } finally { env.cleanup(); }
});

test('mini controls expand and close; playlist shuffle preserves queue', async () => {
  let expansions = 0;
  const played = [];
  const savedProgress = [];
  const env = createMockDomEnv({ onExpandMini: () => { expansions++; }, onPlayLibraryItem: (...args) => played.push(args), onProgressSaved: (...args) => savedProgress.push(args) });
  try {
    const series = { id: 'playlist', episodes: [{ videoId: 'a' }, { videoId: 'b' }, { videoId: 'c' }] };
    await env.controller.openVideo({ videoId: 'a', title: 'A' }, series, { openPlaylistTab: true });
    const click = (selector, value) => {
      const node = { closest: (query) => query === selector ? node : null, getAttribute: () => value };
      env.handlers.click({ target: node });
    };
    click('#tpShuffleToggleBtn');
    click('[data-tp-play-next]');
    assert.equal(played.length, 1);
    assert.equal(played[0][2].shuffle, true);
    assert.deepEqual(new Set(played[0][2].customQueueIds), new Set(['a', 'b', 'c']));
    click('[data-tp-pick]', 'c');
    assert.equal(played[1][0], 'c');
    env.container.classList.add('tp-mini');
    click('[data-tp-mini-expand]');
    assert.equal(expansions, 1);
    env.video.src = 'stream';
    env.video.paused = false;
    env.container.querySelectorAll = (selector) => selector === 'video' ? [env.video] : [];
    const loadCount = env.video.loadCount || 0;
    click('[data-tp-mini-close]');
    assert.equal(env.video.paused, true);
    assert.equal(env.video.muted, true);
    assert.equal(env.video.src, '');
    assert.equal(env.video.loadCount, loadCount + 1);
    assert.equal(env.video.onplay, null);
    assert.equal(env.controller.getCurrentItem(), null);
    await Promise.resolve();
    assert.equal(savedProgress.at(-1)[0], 'a');
    assert.equal(env.container.classList.contains('hidden'), true);
    assert.equal(env.container.classList.contains('tp-mini'), false);
  } finally { env.cleanup(); }
});

test('clampFontSize, renderedVideoRect, and scaledFontSize handle 14-48px and letterboxing', () => {
  assert.equal(TheaterPlayer.clampFontSize(10), 14);
  assert.equal(TheaterPlayer.clampFontSize(56), 48);
  assert.equal(TheaterPlayer.clampFontSize(26), 26);

  // 9:16 portrait video inside 16:9 stage (800x450)
  const portraitRect = TheaterPlayer.computeRenderedVideoRect({ width: 800, height: 450 }, 1080, 1920);
  assert.ok(Math.abs(portraitRect.width - 253.125) < 0.5);
  assert.equal(portraitRect.height, 450);
  assert.ok(portraitRect.left > 270);

  assert.equal(TheaterPlayer.computeScaledFontSize(24, 1280, false), 24);
  assert.equal(TheaterPlayer.computeScaledFontSize(24, 1280, true), 32);
  assert.equal(TheaterPlayer.computeScaledFontSize(24, 1920, true), 40);
});

test('T keeps the side panel; Esc peels menu, panel, fullscreen, theater, but never while typing', async () => {
  const env = createMockDomEnv({
    subResponse: { cues: [{ startMs: 0, endMs: 2000, translated: 'Xin chào', original: 'Hello' }] },
    prefs: { theaterMode: false },
  });
  try {
    await env.controller.openVideo({ videoId: 'th1', title: 'Theater Test', durationSec: 100 });
    const body = { closest: () => null };
    const key = (k, target = body) => env.handlers.keydown({ target, key: k, preventDefault() {} });
    const closed = () => env.getNode('.theater-layout').classList.contains('is-rail-collapsed');
    const click = (selector) => {
      const target = { closest: (query) => (query === selector ? target : null) };
      env.handlers.click({ target });
    };

    key('t');
    assert.equal(env.controller.isTheaterMode(), true);
    assert.equal(closed(), false);
    assert.deepEqual(env.savedPrefs.at(-1), { theaterMode: true, theaterRailCollapsed: false });

    let exited = 0;
    global.document.fullscreenElement = {};
    global.document.exitFullscreen = () => { exited++; global.document.fullscreenElement = null; return Promise.resolve(); };
    click('#tpSettingsBtn');
    key('Escape');
    assert.equal(closed(), false);
    key('Escape', { closest: () => ({}) });
    assert.equal(closed(), false, 'typing keeps the layers');
    key('Escape');
    assert.equal(closed(), true);
    assert.equal(exited, 0);
    key('Escape');
    assert.equal(exited, 1);
    assert.equal(env.controller.isTheaterMode(), true);
    key('Escape');
    assert.equal(env.controller.isTheaterMode(), false);

    click('[data-tp-rail-open]');
    assert.equal(closed(), false);
  } finally { env.cleanup(); }
});

test('controls auto-hide only while playing with no menu open', async () => {
  const env = createMockDomEnv({ prefs: { theaterMode: true } });
  const realSetTimeout = global.setTimeout;
  const timers = [];
  try {
    await env.controller.openVideo({ videoId: 'idle', durationSec: 100 });
    const stage = env.getNode('#tpStage');
    const video = env.getNode('#tpVideo');
    stage.contains = () => false;
    global.setTimeout = (fn, ms) => { if (ms === 2500) timers.push(fn); return 0; };
    const press = () => env.handlers.keydown({ key: 'Tab', target: { closest: () => null }, preventDefault() {} });
    video.paused = true;
    press();
    assert.equal(timers.length, 0, 'paused never hides');
    video.paused = false;
    press();
    timers.pop()();
    assert.equal(stage.classList.contains('tp-idle'), true);
    press();
    assert.equal(stage.classList.contains('tp-idle'), false, 'any key wakes');
  } finally { global.setTimeout = realSetTimeout; env.cleanup(); }
});

test('rail menus retain scroll, restore playlist and expand a collapsed non-theater rail', async () => {
  const env = createMockDomEnv({ subResponse: { cues: [{ startMs: 0, endMs: 2000, translated: 'Xin chào' }] } });
  try {
    await env.controller.openVideo({ videoId: 'rail-menu' }, null, { openPlaylistTab: true });
    const click = (selector, attribute, value) => {
      const target = { closest: (query) => query === selector ? target : (query === '#tpSettingsMenu' ? env.getNode(query) : null), getAttribute: () => value };
      env.handlers.click({ target, stopPropagation() {} });
    };
    click('#tpRailCollapseBtn');
    assert.equal(env.getNode('.theater-layout').classList.contains('is-rail-collapsed'), true);
    click('#tpSettingsBtn');
    assert.equal(env.getNode('.theater-layout').classList.contains('is-rail-collapsed'), true);
    assert.equal(env.getNode('#tpSettingsMenu').parentNode, env.getNode('#tpStage'));
    click('[data-tp-snav]', 'data-tp-snav', 'dubbing');
    const menu = env.getNode('#tpSettingsMenu');
    assert.equal(env.getNode('.theater-layout').classList.contains('is-rail-collapsed'), false);
    assert.equal(menu.parentNode, env.getNode('#tpRailMenu'));
    let body = { scrollTop: 73 };
    env.getNode('#tpSettingsMenu').querySelector = () => body;
    const originalDescriptor = Object.getOwnPropertyDescriptor(menu, 'innerHTML');
    Object.defineProperty(menu, 'innerHTML', { get: originalDescriptor.get, set(value) { originalDescriptor.set.call(this, value); body = { scrollTop: 0 }; } });
    click('[data-tp-smultivoice]', 'data-tp-smultivoice', '1');
    assert.equal(body.scrollTop, 73);
    click('[data-tp-rail-menu-close]');
    assert.equal(env.getNode('.tp-rail-open').classList.contains('has-menu'), false);
    assert.match(env.getNode('#tpDrawerBody').innerHTML, /danh sách phát/i);
    click('#tpFontBtn');
    assert.equal(env.getNode('#tpSubPop').classList.contains('hidden'), false);
    env.handlers.keydown({ key: 'Escape', target: { closest: () => null }, preventDefault() {} });
    assert.equal(env.getNode('.tp-rail-open').classList.contains('has-menu'), false);
    assert.equal(env.getNode('#tpSubPop').classList.contains('hidden'), true);
    assert.match(env.getNode('#tpDrawerBody').innerHTML, /danh sách phát/i);
  } finally { env.cleanup(); }
});

test('root, speed and subtitles remain stage popups; dubbing and subtitle tune use the rail', async () => {
  const env = createMockDomEnv({ subResponse: { cues: [{ startMs: 0, endMs: 20000, translated: 'Xin chào' }] } });
  try {
    await env.controller.openVideo({ videoId: 'settings-placement' });
    const click = (selector, value) => {
      const target = { closest: (query) => query === selector ? target : (selector === '[data-tp-snav]' && query === '#tpSettingsMenu' ? env.getNode(query) : null), getAttribute: () => value };
      env.handlers.click({ target });
    };
    const stage = env.getNode('#tpStage');
    const rail = env.getNode('.tp-rail-open');
    const settings = env.getNode('#tpSettingsMenu');
    const railMenu = env.getNode('#tpRailMenu');
    click('#tpSettingsBtn');
    for (const view of ['speed', 'subtitles', 'root']) {
      click('[data-tp-snav]', view);
      assert.equal(settings.parentNode, stage);
      assert.equal(rail.classList.contains('has-menu'), false);
      if (view !== 'root') assert.match(settings.innerHTML, /data-tp-snav="root"/);
    }
    click('[data-tp-snav]', 'dubbing');
    assert.equal(settings.parentNode, railMenu);
    assert.equal(rail.classList.contains('has-menu'), true);
    assert.match(settings.innerHTML, /<span class="pop-title">Thuyết minh AI<\/span>/);
    assert.match(settings.innerHTML, /Đang tắt/);
    assert.equal((settings.innerHTML.match(/data-tp-rail-menu-close/g) || []).length, 1);
    assert.doesNotMatch(settings.innerHTML, /pop-back|data-tp-snav="root"/);
    click('[data-tp-snav]', 'root');
    assert.equal(settings.parentNode, stage);
    assert.equal(rail.classList.contains('has-menu'), false);
    click('[data-tp-snav]', 'fontsize');
    assert.equal(env.getNode('#tpSubPop').classList.contains('hidden'), false);
    assert.equal(rail.classList.contains('has-menu'), true);
    const subHtml = env.getNode('#tpSubPop').innerHTML;
    assert.match(subHtml, /<span class="pop-title">Phụ đề &amp; Đè Hardsub<\/span>/);
    assert.equal((subHtml.match(/data-tp-rail-menu-close/g) || []).length, 1);
    assert.doesNotMatch(subHtml, /pop-back|data-tp-close-subpop/);
    click('[data-tp-rail-menu-close]');
    assert.equal(rail.classList.contains('has-menu'), false);
    assert.equal(env.getNode('#tpSubPop').classList.contains('hidden'), true);
    click('#tpTheaterBtn');
    click('#tpSettingsBtn');
    click('[data-tp-snav]', 'speed');
    assert.equal(settings.parentNode, stage);
    assert.equal(rail.classList.contains('has-menu'), false);
    click('[data-tp-snav]', 'dubbing');
    assert.equal(settings.parentNode, railMenu);
    assert.equal(railMenu.parentNode, stage);
    click('[data-tp-rail-menu-close]');
    click('#tpTheaterBtn');
    global.document.fullscreenElement = stage;
    env.handlers.fullscreenchange();
    click('#tpSettingsBtn');
    click('[data-tp-snav]', 'subtitles');
    assert.equal(settings.parentNode, stage);
    assert.equal(rail.classList.contains('has-menu'), false);
  } finally { env.cleanup(); }
});

test('manual wheel pauses cue autoscroll until explicitly resumed', async () => {
  const env = createMockDomEnv({ subResponse: { cues: [{ startMs: 0, endMs: 20000, translated: 'Xin chào' }] } });
  try {
    await env.controller.openVideo({ videoId: 'scroll' });
    let scrolled = 0;
    const row = env.getNode('.tp-cue-row[data-cue-idx="0"]');
    row.scrollIntoView = () => { scrolled++; };
    env.handlers.wheel({ target: { closest: (selector) => selector === '#tpDrawerBody' }, deltaY: 100 });
    env.tick();
    assert.equal(scrolled, 0);
    const button = env.getNode('#tpAutoScrollBtn');
    button.closest = (selector) => selector === '#tpAutoScrollBtn' ? button : null;
    env.handlers.click({ target: button });
    env.tick();
    assert.equal(scrolled, 1);
  } finally { env.cleanup(); }
});

test('fullscreen and theater float settings while PiP keeps them in the rail', async () => {
  const env = createMockDomEnv({ subResponse: { cues: [{ startMs: 0, endMs: 20000, translated: 'Xin chào' }] } });
  try {
    await env.controller.openVideo({ videoId: 'fullscreen-menu' }, null, { openPlaylistTab: true });
    const click = (selector, value) => {
      const target = { closest: (query) => query === selector ? target : (query === '#tpSettingsMenu' ? env.getNode(query) : null), getAttribute: () => value };
      env.handlers.click({ target, stopPropagation() {} });
    };
    click('#tpSettingsBtn');
    click('[data-tp-snav]', 'dubbing');
    const menu = env.getNode('#tpRailMenu');
    const body = { scrollTop: 85 };
    env.getNode('#tpSettingsMenu').querySelector = () => body;
    const stage = env.getNode('#tpStage');
    const rail = env.getNode('.tp-rail-open');
    env.getNode('.theater-layout').requestFullscreen = () => { global.document.fullscreenElement = stage; return Promise.resolve(); };
    click('#tpFullscreenBtn');
    assert.equal(menu.classList.contains('is-visible'), true);
    env.handlers.fullscreenchange();
    assert.equal(menu.parentNode, stage);
    assert.equal(menu.classList.contains('is-floating'), true);
    assert.equal(menu.classList.contains('is-visible'), true);
    assert.match(env.getNode('#tpSettingsMenu').innerHTML, /Thuyết minh AI/);
    assert.equal(body.scrollTop, 85);
    click('#tpTheaterBtn');
    assert.equal(menu.parentNode, stage);
    assert.equal(menu.classList.contains('is-visible'), true);
    global.document.fullscreenElement = null;
    env.handlers.fullscreenchange();
    assert.equal(menu.parentNode, stage);
    env.handlers.keydown({ key: 't', target: { closest: () => null }, preventDefault() {} });
    assert.equal(menu.parentNode, rail);
    assert.equal(menu.classList.contains('is-floating'), false);
    assert.equal(rail.classList.contains('has-menu'), true);
    assert.match(env.getNode('#tpSettingsMenu').innerHTML, /Thuyết minh AI/);
    assert.equal(body.scrollTop, 85);
    click('#tpTheaterBtn');
    assert.equal(menu.parentNode, stage);
    assert.equal(menu.classList.contains('is-floating'), true);
    assert.equal(menu.classList.contains('is-visible'), true);
    assert.equal(body.scrollTop, 85);
    click('#tpTheaterBtn');
    assert.equal(menu.parentNode, rail);
    assert.match(env.getNode('#tpSettingsMenu').innerHTML, /Thuyết minh AI/);
    global.document.pictureInPictureElement = env.video;
    env.video.onenterpictureinpicture();
    assert.equal(menu.parentNode, rail);
    assert.equal(menu.classList.contains('is-visible'), true);
    click('[data-tp-rail-menu-close]');
    click('#tpSettingsBtn');
    click('[data-tp-snav]', 'dubbing');
    assert.equal(menu.parentNode, rail);
    assert.equal(menu.classList.contains('is-floating'), false);
    global.document.pictureInPictureElement = null;
    env.video.onleavepictureinpicture();
    assert.equal(menu.parentNode, rail);
    assert.equal(body.scrollTop, 85);
    global.document.fullscreenElement = stage;
    env.handlers.fullscreenchange();
    click('[data-tp-rail-menu-close]');
    assert.equal(menu.classList.contains('is-visible'), false);
    click('#tpFontBtn');
    assert.equal(menu.parentNode, stage);
    assert.equal(env.getNode('#tpSubPop').classList.contains('hidden'), false);
    global.document.fullscreenElement = null;
    env.handlers.fullscreenchange();
    assert.equal(menu.parentNode, rail);
    assert.equal(env.getNode('#tpSubPop').classList.contains('hidden'), false);
    env.handlers.keydown({ key: 'Escape', target: { closest: () => null }, preventDefault() {} });
    assert.equal(menu.classList.contains('is-visible'), false);
  } finally { env.cleanup(); }
});

test('subtitle overlay drag snaps center X=50%, clamps Y, and reset restores hardsubBox alignment', async () => {
  const env = createMockDomEnv({
    subResponse: {
      hardsubBox: { bottomPct: 10, heightPct: 12 },
      cues: [{ startMs: 0, endMs: 2000, translated: 'Câu 1', original: 'Line 1' }],
    },
    prefs: { subMode: 'bilingual', fontSize: 22 },
  });
  try {
    await env.controller.openVideo({ videoId: 'hs1', channelFolder: 'Chan1', durationSec: 100 });
    const stage = env.getNode('#tpStage');
    stage.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 500 });

    const tuneBtn = env.getNode('#tpSubTuneBtn');
    tuneBtn.closest = (sel) => (sel === '#tpSubTuneBtn' ? tuneBtn : null);
    env.handlers.click({ target: tuneBtn });
    assert.equal(env.getNode('#tpSubPop').classList.contains('hidden'), false);

    const subOv = env.getNode('#tpSubOverlay');
    subOv.closest = (sel) => (sel === '#tpSubOverlay' ? subOv : null);
    env.handlers.pointerdown({ target: subOv, clientX: 500, clientY: 390, stopPropagation() {} });
    // X=515 -> 51.5% -> snaps to 50%, Y=250 -> 50%
    env.winHandlers.pointermove({ clientX: 515, clientY: 250 });
    env.winHandlers.pointerup();
    assert.deepEqual(env.savedPrefs.at(-1), { subPosX: 50, subPosY: 50 });

    const resetBtn = env.getNode('#tpResetSubPosBtn');
    resetBtn.closest = (sel) => (sel === '#tpResetSubPosBtn' ? resetBtn : null);
    env.handlers.click({ target: resetBtn });
    // 100 - 10 - 12*0.5 = 84
    assert.deepEqual(env.savedPrefs.at(-1), { subPosX: 50, subPosY: 84 });
  } finally { env.cleanup(); }
});

test('hardsub alignment honors saved positions and uses a content-sized overlay', async () => {
  const subResponse = { hardsubBox: { bottomPct: 10, heightPct: 12 }, cues: [{ startMs: 0, endMs: 2000, translated: 'Xin chào' }] };
  for (const [layoutMemory, prefs, expected] of [
    [{}, { subPosY: 78 }, '84.00%'],
    [{ 'channel:Chan1': { subPosY: 67 } }, {}, '67.00%'],
    [{}, { subAutoAlignHardsub: false }, '78.00%'],
  ]) {
    const env = createMockDomEnv({ subResponse, layoutMemory, prefs });
    try {
      await env.controller.openVideo({ videoId: 'alignment', channelFolder: 'Chan1' });
      const overlay = env.getNode('#tpSubOverlay');
      assert.equal(overlay.style.top, expected);
      assert.equal(overlay.style.width, undefined);
      assert.doesNotMatch(env.container.html, /id="tpHardsubMask"/);
    } finally { env.cleanup(); }
  }
  const noBox = createMockDomEnv({ subResponse: { cues: subResponse.cues }, layoutMemory: {} });
  try {
    await noBox.controller.openVideo({ videoId: 'no-box' });
    assert.equal(noBox.getNode('#tpSubOverlay').style.top, '78.00%');
  } finally { noBox.cleanup(); }
  const css = fs.readFileSync(path.join(__dirname, 'styles.css'), 'utf8');
  assert.doesNotMatch(css, /\.tp-hardsub-mask/);
  assert.match(css, /\.tp-sub-overlay\s*\{[^}]*width:\s*max-content/s);
  assert.match(css, /\.tp-sub-overlay\.is-hardsub-aligned\.bg-blur,\s*\.tp-sub-overlay\.is-hardsub-aligned\.bg-solid\s*\{[^}]*background:\s*rgba\(6, 7, 10, 0\.98\)/s);
});

test('bottom hardsub alignment, reset and drag respect video bounds', async () => {
  const env = createMockDomEnv({
    subResponse: { hardsubBox: { bottomPct: 3.8, heightPct: 10.3 }, cues: [{ startMs: 0, endMs: 2000, translated: 'Xin chào' }] },
    layoutMemory: {},
  });
  try {
    env.getNode('#tpStage').getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 500 });
    await env.controller.openVideo({ videoId: 'bottom-hardsub' });
    const overlay = env.getNode('#tpSubOverlay');
    assert.equal(overlay.style.top, '91.05%');
    overlay.offsetHeight = 100;
    env.tick();
    assert.equal(overlay.style.top, '90.00%');
    overlay.offsetHeight = 0;
    const reset = env.getNode('#tpResetSubPosBtn');
    reset.closest = (selector) => selector === '#tpResetSubPosBtn' ? reset : null;
    env.handlers.click({ target: reset });
    assert.ok(Math.abs(env.savedPrefs.at(-1).subPosY - 91.05) < 0.001);
    const tune = env.getNode('#tpSubTuneBtn');
    tune.closest = (selector) => selector === '#tpSubTuneBtn' ? tune : null;
    env.handlers.click({ target: tune });
    overlay.closest = (selector) => selector === '#tpSubOverlay' ? overlay : null;
    env.handlers.pointerdown({ target: overlay, stopPropagation() {} });
    env.winHandlers.pointermove({ clientX: 500, clientY: 500 });
    env.winHandlers.pointerup();
    assert.equal(env.savedPrefs.at(-1).subPosY, 96);
    overlay.offsetHeight = 100;
    env.handlers.pointerdown({ target: overlay, stopPropagation() {} });
    env.winHandlers.pointermove({ clientX: 500, clientY: 500 });
    env.winHandlers.pointerup();
    assert.equal(env.savedPrefs.at(-1).subPosY, 90);
  } finally { env.cleanup(); }
});

test('browser TTS uses speechSynthesis vi-VN instead of /tts endpoint', async () => {
  const spoken = [];
  const savedSpeech = global.window?.speechSynthesis;
  const savedUtter = global.SpeechSynthesisUtterance;
  const env = createMockDomEnv({
    subResponse: { cues: [{ startMs: 0, endMs: 4000, speaker: 'M:A', translated: 'Xin chào', original: 'Hi' }] },
    prefs: { dubEnabled: true, dubVoice: 'browser', multiVoice: false },
  });
  global.window.speechSynthesis = { cancel() {}, speak(u) { spoken.push(u); } };
  global.SpeechSynthesisUtterance = function (text) { this.text = text; };
  try {
    await env.controller.openVideo({ videoId: 'br1', durationSec: 100 });
    env.video.currentTime = 1;
    env.tick();
    assert.equal(spoken.length, 1);
    assert.equal(spoken[0].text, 'Xin chào');
    assert.equal(spoken[0].lang, 'vi-VN');
  } finally {
    if (savedSpeech !== undefined) global.window.speechSynthesis = savedSpeech;
    if (savedUtter !== undefined) global.SpeechSynthesisUtterance = savedUtter;
    env.cleanup();
  }
});

test('cue lookup matches linear scan with gaps, overlaps and unsorted input', () => {
  let seed = 12345;
  const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  let start = 0;
  const cues = Array.from({ length: 20000 }, () => {
    start += Math.floor(random() * 8);
    return { startMs: start, endMs: start + Math.floor(random() * 12) };
  });
  for (let index = 0; index < 3000; index++) {
    const time = Math.floor(random() * (start + 20));
    const previous = Math.floor(random() * (cues.length + 1)) - 1;
    assert.equal(TheaterPlayer.findActiveCueIndex(cues, time, previous), cues.findIndex((cue) => time >= cue.startMs && time <= cue.endMs));
  }
  for (const sample of [
    [{ startMs: 0, endMs: 20 }, { startMs: 20, endMs: 30 }],
    [{ startMs: 0, endMs: 100 }, { startMs: 10, endMs: 30 }, { startMs: 30, endMs: 40 }],
    [{ startMs: 10, endMs: 20 }, { startMs: 0, endMs: 30 }],
    [{ startMs: 0, endMs: 10 }, { startMs: NaN, endMs: 100 }, { startMs: 5, endMs: 30 }],
  ]) {
    for (const time of [0, 10, 15, 20, 30, 40, 100, 101]) {
      for (let previous = -1; previous < sample.length; previous++) {
        assert.equal(TheaterPlayer.findActiveCueIndex(sample, time, previous), sample.findIndex((cue) => time >= cue.startMs && time <= cue.endMs));
      }
    }
  }
});

test('sorted overlapping cues use cached binary lookup', () => {
  let reads = 0;
  const cues = Array.from({ length: 20000 }, (_, index) => ({
    get startMs() { reads++; return index; },
    endMs: index + 10,
  }));
  assert.equal(TheaterPlayer.findActiveCueIndex(cues, 19000), 18990);
  reads = 0;
  assert.equal(TheaterPlayer.findActiveCueIndex(cues, 19000, 19000), 18990);
  assert.ok(reads < 100, `lookup read ${reads} cue starts`);
});

test('20000 cues stay virtual, update active classes, jump and debounce search', async () => {
  const cues = Array.from({ length: 20000 }, (_, index) => ({ startMs: index * 1000, endMs: index * 1000 + 900, translated: `Câu ${index}` }));
  const env = createMockDomEnv({ subResponse: { cues }, cueDom: true });
  try {
    await env.controller.openVideo({ videoId: 'large' });
    assert.ok(env.getCueRows().length < 100);
    env.video.currentTime = 0;
    env.tick();
    const first = env.getCueRows()[0];
    env.video.currentTime = 1;
    env.tick();
    assert.equal(env.getCueRows()[0], first);
    assert.equal(env.getCueRows().find((row) => row.dataset.cueIdx === '1').classList.contains('active'), true);
    const body = env.getNode('#tpDrawerBody');
    body.scrollTop = 19999 * 76;
    env.handlers.scroll({ target: body });
    assert.ok(env.getCueRows().some((row) => row.dataset.cueIdx === '19999'));
    env.handlers.input({ target: { id: 'tpCueSearch', value: 'Câu 19999' } });
    assert.ok(env.getCueRows().length > 1);
    await new Promise((resolve) => setTimeout(resolve, 180));
    assert.deepEqual(env.getCueRows().map((row) => row.dataset.cueIdx), ['19999']);
  } finally { env.cleanup(); }
});

test('disabled text track replaces cues only when bundle or mode changes', async () => {
  const savedCue = global.VTTCue;
  global.VTTCue = class { constructor(start, end, text) { Object.assign(this, { start, end, text }); } };
  const env = createMockDomEnv({ subResponse: { cues: [{ startMs: 0, endMs: 1000, translated: 'Một', original: 'One' }, { startMs: 1000, endMs: 2000, translated: 'Hai' }] } });
  const stored = [];
  let additions = 0;
  const track = { mode: 'disabled', get cues() { return this.mode === 'disabled' ? null : stored; }, addCue(cue) { additions++; stored.push(cue); }, removeCue(cue) { stored.splice(stored.indexOf(cue), 1); } };
  env.video.addTextTrack = () => track;
  try {
    await env.controller.openVideo({ videoId: 'track' });
    assert.equal(stored.length, 2);
    env.controller.syncLibraryContext([]);
    env.controller.syncLibraryContext([]);
    assert.equal(additions, 2);
    const target = { closest: (selector) => selector === '[data-tp-ssub]' ? target : null, getAttribute: () => 'original' };
    env.handlers.click({ target });
    assert.equal(stored.length, 1);
    assert.equal(track.mode, 'disabled');
    const second = { closest: (selector) => selector === '[data-tp-ssub]' ? second : null, getAttribute: () => 'bilingual' };
    env.handlers.click({ target: second });
    assert.equal(stored.length, 2);
  } finally { env.cleanup(); global.VTTCue = savedCue; }
});

test('manual subtitle position is clamped using measured bilingual overlay height', async () => {
  const env = createMockDomEnv({ subResponse: { cues: [{ startMs: 0, endMs: 20000, translated: 'Một', original: 'One' }] }, prefs: { subPosY: 96, subMode: 'bilingual', fontSize: 48 } });
  try {
    env.getNode('#tpStage').getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 500 });
    env.getNode('#tpSubOverlay').offsetHeight = 140;
    await env.controller.openVideo({ videoId: 'overlay' });
    env.tick();
    assert.ok(parseFloat(env.getNode('#tpSubOverlay').style.top) <= 86);
  } finally { env.cleanup(); }
});

test('partial cue window follows playback outside its current 40 cues', async () => {
  const cues = Array.from({ length: 100 }, (_, index) => ({ startMs: index * 1000, endMs: index * 1000 + 900, translated: `Câu ${index}` }));
  const env = createMockDomEnv({ subResponse: { cues, partial: true }, cueDom: true });
  try {
    await env.controller.openVideo({ videoId: 'partial' });
    env.video.currentTime = 80;
    env.tick();
    assert.ok(env.getCueRows().some((row) => row.dataset.cueIdx === '80'));
  } finally { env.cleanup(); }
});

test('sign coordinates respect letterboxing and clamp to the video', () => {
  const sign = { xPct: 25, yPct: 25, wPct: 50, hPct: 50 };
  const letterbox = TheaterPlayer.computeRenderedVideoRect({ width: 800, height: 600 }, 1920, 1080);
  assert.deepEqual(TheaterPlayer.computeSignRect(letterbox, sign), { left: 200, top: 187.5, width: 400, height: 225 });
  const pillarbox = TheaterPlayer.computeRenderedVideoRect({ width: 800, height: 600 }, 600, 800);
  assert.deepEqual(TheaterPlayer.computeSignRect(pillarbox, sign), { left: 287.5, top: 150, width: 225, height: 300 });
  assert.deepEqual(TheaterPlayer.computeSignRect(pillarbox, { xPct: 90, yPct: 95, wPct: 50, hPct: 50 }), { left: 580, top: 570, width: 45, height: 30 });
});

test('active signs render together, validate colors, and disappear in mini mode', async () => {
  const base = { startMs: 0, endMs: 20000, xPct: 10, yPct: 20, wPct: 30, hPct: 20 };
  const env = createMockDomEnv({ subResponse: { cues: [], signs: [
    { ...base, translated: '<b>One</b>', fgHex: 'red;display:none', bgHex: '#abcdef', solidPlate: true, fontStyle: 'serif' },
    { ...base, translated: 'Two', fgHex: '#123', bgHex: '#abc', solidPlate: false, fontStyle: 'unknown' },
    { ...base, translated: 'Three', bgHex: 'red;display:none', fontStyle: 'sans' },
    { ...base, translated: 'Pending', reviewStatus: 'pending' },
    { ...base, translated: 'Rejected', reviewStatus: 'rejected' },
    { ...base, translated: '' },
  ] } });
  try {
    const createElement = global.document.createElement;
    global.document.createElement = () => {
      const element = createElement();
      Object.defineProperties(element, {
        clientHeight: { value: 20 },
        clientWidth: { value: 100 },
        scrollHeight: { get() { return this.style.fontFamily === 'serif' && parseFloat(this.style.fontSize) > 12 ? 40 : 20; } },
        scrollWidth: { value: 100 },
      });
      return element;
    };
    await env.controller.openVideo({ videoId: 'signs' });
    Object.assign(env.video, { videoWidth: 1920, videoHeight: 1080, paused: true });
    Object.assign(env.getNode('#tpStage'), { clientWidth: 800, clientHeight: 600 });
    env.tick();
    const layer = env.getNode('#tpSignOverlay');
    assert.deepEqual(layer.children.map((el) => el.children[0].textContent), ['<b>One</b>', 'Two', 'Three']);
    assert.equal(layer.children[0].className, 'tp-sign has-solid-plate');
    assert.equal(layer.children[1].className, 'tp-sign');
    assert.equal(layer.children[0].style.color, '#ffffff');
    assert.equal(layer.children[0].style.backgroundColor, '#abcdef');
    assert.equal(layer.children[1].style.backgroundColor, '#aabbcce6');
    assert.equal(layer.children[2].style.backgroundColor, '#111827e6');
    assert.equal(layer.children[0].style.fontFamily, 'serif');
    assert.ok(parseFloat(layer.children[0].style.fontSize) <= 12);
    assert.equal(layer.children[1].style.fontFamily, 'sans-serif');
    assert.equal(layer.children[2].style.fontFamily, 'sans-serif');
    assert.equal(layer.children[0].style.top, '165px');
    env.container.classList.add('tp-mini');
    env.tick();
    assert.equal(layer.children.length, 0);
  } finally { env.cleanup(); }
});

test('sign stays boxed until stable, blends once, then locks on scene change', async () => {
  const sign = { startMs: 0, endMs: 20000, xPct: 10, yPct: 20, wPct: 30, hPct: 20, translated: 'Test' };
  const env = createMockDomEnv({ subResponse: { cues: [], signs: [sign] } });
  const savedBitmap = global.createImageBitmap;
  const savedPerformance = global.performance;
  let clock = 0, shade = 0, frameCallback;
  try {
    global.performance = { now: () => clock };
    const originalCreate = global.document.createElement;
    global.document.createElement = (tag) => {
      const element = originalCreate(tag);
      if (tag === 'canvas') element.getContext = () => ({ drawImage() {}, getImageData: () => ({ data: new Uint8ClampedArray(48 * 27 * 4).fill(shade) }) });
      return element;
    };
    const { framesMatch, framesStill } = require('./sign-blend.js');
    const patch = { width: 30, height: 20, close() {} };
    class Client {
      constructor() { this.cache = new Map(); }
      get() { return null; }
      put(key, sample, result) { this.cache.set(key, { result }); return true; }
      request() { return Promise.resolve({ patch, patchRect: { x: 0.1, y: 0.2, width: 0.3, height: 0.2 } }); }
      stopWorker() {}
      destroy() {}
    }
    global.window.SignBlend = { Client, framesMatch, framesStill };
    global.createImageBitmap = async () => ({ close() {} });
    env.video.requestVideoFrameCallback = (callback) => { frameCallback = callback; return 1; };
    env.video.cancelVideoFrameCallback = () => {};
    await env.controller.openVideo({ videoId: 'blend' });
    Object.assign(env.video, { videoWidth: 640, videoHeight: 360 });
    Object.assign(env.getNode('#tpStage'), { clientWidth: 800, clientHeight: 600 });
    const frame = () => { env.video.currentTime = clock / 1000; frameCallback(); };
    frame();
    assert.equal(env.getNode('#tpSignOverlay').children[0].className, 'tp-sign');
    shade = 20; clock = 100; frame();
    clock = 399; frame();
    assert.equal(env.getNode('#tpSignOverlay').children[0].className, 'tp-sign');
    clock = 401; frame();
    await new Promise((resolve) => setImmediate(resolve));
    clock = 420; frame();
    assert.equal(env.getNode('#tpSignOverlay').children[0].width, 30);
    shade = 100; clock = 440; frame();
    assert.equal(env.getNode('#tpSignOverlay').children[0].className, 'tp-sign');
    shade = 0; clock = 700; frame();
    assert.equal(env.getNode('#tpSignOverlay').children[0].className, 'tp-sign');
    clock = 21000; frame();
    clock = 800; frame();
    assert.equal(env.getNode('#tpSignOverlay').children[0].className, 'tp-sign');
    clock = 1101; frame();
    await new Promise((resolve) => setImmediate(resolve));
    clock = 1120; frame();
    assert.equal(env.getNode('#tpSignOverlay').children[0].width, 30);
  } finally {
    global.performance = savedPerformance;
    global.createImageBitmap = savedBitmap;
    env.cleanup();
  }
});

test('moving frames defer workers, stale replies are discarded, vanished ink locks box', async () => {
  const env = createMockDomEnv({ subResponse: { cues: [], signs: [{ startMs: 0, endMs: 20000, xPct: 10, yPct: 20, wPct: 30, hPct: 20, fgHex: '#fff', bgHex: '#000', translated: 'Test' }] } });
  const savedBitmap = global.createImageBitmap, savedPerformance = global.performance;
  let clock = 0, shade = 0, frameCallback, requests = [], closed = 0, ink = 100;
  try {
    global.performance = { now: () => clock };
    const originalCreate = global.document.createElement;
    global.document.createElement = (tag) => {
      const element = originalCreate(tag);
      if (tag === 'canvas') element.getContext = () => ({ drawImage() {}, getImageData: () => ({ data: new Uint8ClampedArray(48 * 27 * 4).fill(shade) }) });
      return element;
    };
    const { framesMatch, framesStill } = require('./sign-blend.js');
    class Client {
      constructor() { this.cache = new Map(); }
      request() { return new Promise((resolve) => requests.push(resolve)); }
      put(key, sample, result) { this.cache.set(key, { sample, result }); return true; }
      stopWorker() {} destroy() {}
    }
    global.window.SignBlend = { Client, framesMatch, framesStill, inkCount: () => ink };
    global.createImageBitmap = async () => ({ close() {} });
    env.video.requestVideoFrameCallback = (callback) => { frameCallback = callback; return 1; };
    env.video.cancelVideoFrameCallback = () => {};
    await env.controller.openVideo({ videoId: 'moving' });
    Object.assign(env.video, { videoWidth: 640, videoHeight: 360 });
    Object.assign(env.getNode('#tpStage'), { clientWidth: 800, clientHeight: 600 });
    const frame = () => { env.video.currentTime = clock / 1000; frameCallback(); };
    frame();
    for (let step = 1; step <= 6; step++) { clock = step * 100; shade = step * 10; frame(); }
    await new Promise(setImmediate);
    assert.equal(requests.length, 0);
    clock = 901; frame(); await new Promise(setImmediate);
    assert.equal(requests.length, 1);
    shade = 90; clock = 920; frame();
    requests[0]({ patch: { close() { closed++; } }, patchRect: {} });
    await new Promise(setImmediate);
    clock = 1000; frame();
    assert.equal(closed, 1);
    assert.equal(env.getNode('#tpSignOverlay').children[0].className, 'tp-sign');
    clock = 1221; frame(); await new Promise(setImmediate);
    assert.equal(requests.length, 2);
    requests[1]({ patch: { width: 20, height: 10, close() {} }, patchRect: { x: 0, y: 0, width: 1, height: 1 } });
    await new Promise(setImmediate);
    clock = 1240; frame();
    assert.equal(env.getNode('#tpSignOverlay').children[0].width, 20);
    ink = 0; clock = 1280; frame();
    assert.equal(env.getNode('#tpSignOverlay').children[0].className, 'tp-sign');
    ink = 100; clock = 1400; frame();
    assert.equal(env.getNode('#tpSignOverlay').children[0].className, 'tp-sign');
  } finally {
    global.performance = savedPerformance; global.createImageBitmap = savedBitmap; env.cleanup();
  }
});

test('canvas SecurityError keeps signs boxed without requesting a worker', async () => {
  const sign = { startMs: 0, endMs: 20000, xPct: 10, yPct: 20, wPct: 30, hPct: 20, translated: 'Test' };
  const env = createMockDomEnv({ subResponse: { cues: [], signs: [sign] } });
  let frameCallback, requests = 0;
  try {
    const originalCreate = global.document.createElement;
    global.document.createElement = (tag) => {
      const element = originalCreate(tag);
      if (tag === 'canvas') element.getContext = () => ({ drawImage() {}, getImageData() { throw new DOMException('Blocked', 'SecurityError'); } });
      return element;
    };
    global.window.SignBlend = { Client: class { constructor() { requests++; } }, framesMatch() { return true; } };
    env.video.requestVideoFrameCallback = (callback) => { frameCallback = callback; return 1; };
    env.video.cancelVideoFrameCallback = () => {};
    await env.controller.openVideo({ videoId: 'blocked-canvas' });
    Object.assign(env.video, { videoWidth: 640, videoHeight: 360 });
    Object.assign(env.getNode('#tpStage'), { clientWidth: 800, clientHeight: 600 });
    frameCallback();
    assert.equal(env.getNode('#tpSignOverlay').children[0].className, 'tp-sign');
    frameCallback();
    assert.equal(env.getNode('#tpSignOverlay').children[0].className, 'tp-sign');
    assert.equal(requests, 0);
  } finally { env.cleanup(); }
});

test('still cue retries null worker results after 200ms, at most three times', async () => {
  const env = createMockDomEnv({ subResponse: { cues: [], signs: [{ startMs: 0, endMs: 20000, xPct: 10, yPct: 20, wPct: 30, hPct: 20, translated: 'Test' }] } });
  const savedBitmap = global.createImageBitmap;
  let clock = 0, frameCallback, requests = 0;
  try {
    const originalCreate = global.document.createElement;
    global.document.createElement = (tag) => {
      const element = originalCreate(tag);
      if (tag === 'canvas') element.getContext = () => ({ drawImage() {}, getImageData: () => ({ data: new Uint8ClampedArray(48 * 27 * 4) }) });
      return element;
    };
    class Client {
      constructor() { this.cache = new Map(); }
      request() { requests++; return Promise.resolve(null); }
      stopWorker() {} destroy() {}
    }
    const { framesMatch, framesStill } = require('./sign-blend.js');
    global.window.SignBlend = { Client, framesMatch, framesStill };
    global.createImageBitmap = async () => ({ close() {} });
    env.video.requestVideoFrameCallback = (callback) => { frameCallback = callback; return 1; };
    env.video.cancelVideoFrameCallback = () => {};
    await env.controller.openVideo({ videoId: 'retry' });
    Object.assign(env.video, { videoWidth: 640, videoHeight: 360 });
    Object.assign(env.getNode('#tpStage'), { clientWidth: 800, clientHeight: 600 });
    const frame = async (at) => { clock = at; env.video.currentTime = clock / 1000; frameCallback(); await new Promise(setImmediate); };
    await frame(0); await frame(100); assert.equal(requests, 1);
    await frame(299); assert.equal(requests, 1);
    await frame(300); assert.equal(requests, 2);
    await frame(500); assert.equal(requests, 3);
    await frame(900); assert.equal(requests, 3);
    assert.equal(env.getNode('#tpSignOverlay').children[0].className, 'tp-sign');
  } finally { global.createImageBitmap = savedBitmap; env.cleanup(); }
});

test('still cue blends after a failed worker result and a successful retry', async () => {
  const env = createMockDomEnv({ subResponse: { cues: [], signs: [{ startMs: 0, endMs: 20000, xPct: 10, yPct: 20, wPct: 30, hPct: 20, translated: 'Test' }] } });
  const savedBitmap = global.createImageBitmap;
  let frameCallback, requests = 0;
  try {
    const originalCreate = global.document.createElement;
    global.document.createElement = (tag) => {
      const element = originalCreate(tag);
      if (tag === 'canvas') element.getContext = () => ({ drawImage() {}, getImageData: () => ({ data: new Uint8ClampedArray(48 * 27 * 4) }) });
      return element;
    };
    class Client {
      constructor() { this.cache = new Map(); }
      request() { requests++; return Promise.resolve(requests === 1 ? null : { patch: { width: 20, height: 10, close() {} }, patchRect: { x: 0, y: 0, width: 1, height: 1 } }); }
      put(key, sample, result) { this.cache.set(key, { sample, result }); return true; }
      stopWorker() {} destroy() {}
    }
    const { framesMatch, framesStill } = require('./sign-blend.js');
    global.window.SignBlend = { Client, framesMatch, framesStill };
    global.createImageBitmap = async () => ({ close() {} });
    env.video.requestVideoFrameCallback = (callback) => { frameCallback = callback; return 1; };
    env.video.cancelVideoFrameCallback = () => {};
    await env.controller.openVideo({ videoId: 'retry-success' });
    Object.assign(env.video, { videoWidth: 640, videoHeight: 360 });
    Object.assign(env.getNode('#tpStage'), { clientWidth: 800, clientHeight: 600 });
    const frame = async (at) => { env.video.currentTime = at / 1000; frameCallback(); await new Promise(setImmediate); };
    await frame(0); await frame(100); await frame(300); await frame(320);
    assert.equal(requests, 2);
    assert.equal(env.getNode('#tpSignOverlay').children[0].width, 20);
  } finally { global.createImageBitmap = savedBitmap; env.cleanup(); }
});

test('blended vertical sign survives gradual drift but drops on scene cut or vanished ink', async () => {
  let frameCallback = null, samplePixel = 10, ink = 20;
  const savedBitmap = global.createImageBitmap;
  const env = createMockDomEnv({
    subResponse: {
      videoId: 'vert-drift',
      cues: [],
      signs: [{ startMs: 0, endMs: 5000, xPct: 16, yPct: 30, wPct: 6, hPct: 36, fgHex: '#ecdeae', bgHex: '#0d0c1a', translated: 'Tô Hồng Tụ' }],
    },
  });
  try {
    const origCreate = global.document.createElement;
    global.document.createElement = (tag) => {
      const el = origCreate(tag);
      if (tag === 'canvas') el.getContext = () => ({
        font: '', measureText: (t) => ({ width: String(t).length * 8 }),
        drawImage() {},
        getImageData: () => ({ data: new Uint8ClampedArray(48 * 27 * 4).fill(samplePixel) }),
      });
      return el;
    };
    const { framesMatch, framesStill, framesDrift } = require('./sign-blend.js');
    const patch = { width: 20, height: 40, close() {} };
    class Client {
      constructor() { this.cache = new Map(); }
      async request() { return { useNew: true, patch, patchRect: { x: 0.16, y: 0.3, width: 0.06, height: 0.36 } }; }
      get(key) { return this.cache.get(key)?.result || null; }
      put(key, sample, result) { this.cache.set(key, { sample, result }); return true; }
      stopWorker() {} destroy() {}
    }
    global.window.SignBlend = {
      Client, framesMatch, framesStill, framesDrift,
      inkCount: () => ink,
      verticalEraseCue: (c) => ({ ...c, eraseOnly: true }),
      layoutVerticalSigns: (cues) => cues.map((cue, index) => ({ cue, index, bounds: { left: 100, top: 100, width: 50, height: 120 }, source: { left: 100, top: 100, width: 40, height: 120 }, lines: ['Tô', 'Hồng', 'Tụ'], fontSize: 16, fontFamily: 'sans-serif', clearStrips: [] })),
      appendVerticalSigns: (layer, layouts, _l, _t, getPatch) => {
        for (const l of layouts) {
          const d = origCreate('div');
          d.dataset.blended = String(Boolean(getPatch(l.cue)));
          layer.appendChild(d);
        }
      },
    };
    global.createImageBitmap = async () => ({ close() {} });
    env.video.requestVideoFrameCallback = (cb) => { frameCallback = cb; return 1; };
    env.video.cancelVideoFrameCallback = () => {};
    await env.controller.openVideo({ videoId: 'vert-drift' });
    Object.assign(env.video, { videoWidth: 640, videoHeight: 360 });
    Object.assign(env.getNode('#tpStage'), { clientWidth: 800, clientHeight: 600 });
    const frame = async (at) => { env.video.currentTime = at / 1000; frameCallback(); await new Promise(setImmediate); };
    await frame(0); await frame(100); await frame(320);
    assert.equal(env.getNode('#tpSignOverlay').children[0].dataset.blended, 'true');
    // Gradual drift: +4 then +4 (+8 total > 7 framesMatch vs origin, <= 16 framesDrift) -> stays blended
    samplePixel = 14; await frame(500);
    assert.equal(env.getNode('#tpSignOverlay').children[0].dataset.blended, 'true');
    samplePixel = 18; await frame(700);
    assert.equal(env.getNode('#tpSignOverlay').children[0].dataset.blended, 'true');
    // Vanished ink -> drops to box
    ink = 2; await frame(900);
    assert.equal(env.getNode('#tpSignOverlay').children[0].dataset.blended, 'false');
    // Re-blend at 1200..1600 then sudden scene cut (+30 jump vs prevSample) -> drops to box
    ink = 20; samplePixel = 18;
    await env.controller.openVideo({ videoId: 'vert-drift' });
    await frame(1200); await frame(1300); await frame(1550);
    assert.equal(env.getNode('#tpSignOverlay').children[0].dataset.blended, 'true');
    samplePixel = 48; await frame(1700);
    assert.equal(env.getNode('#tpSignOverlay').children[0].dataset.blended, 'false');
  } finally { global.createImageBitmap = savedBitmap; env.cleanup(); }
});

test('preloaded local sign blends on match, hides stale-frame box during grace, falls back to box on timeout, skips Drive, and cleans up on switch', async () => {
  const sign1 = { startMs: 1500, endMs: 4000, xPct: 10, yPct: 20, wPct: 30, hPct: 15, translated: 'Bảng hiệu 1' };
  const sign2 = { startMs: 15000, endMs: 18000, xPct: 10, yPct: 20, wPct: 30, hPct: 15, translated: 'Bảng hiệu 2' };
  const env = createMockDomEnv({ subResponse: { videoId: 'preload-test', cues: [], signs: [sign1, sign2] } });
  const savedBitmap = global.createImageBitmap;
  let mainShade = 10, preloadShade = 10, frameCallback = null, requests = 0;
  const createdVideos = [];
  const origAppend = env.container.appendChild;
  env.container.appendChild = (el) => { el.parentNode = env.container; };
  try {
    const originalCreate = global.document.createElement;
    global.document.createElement = (tag) => {
      const element = originalCreate(tag);
      if (tag === 'canvas') {
        element.getContext = () => ({
          drawImage(src) { element._shade = src === env.video ? mainShade : preloadShade; },
          getImageData() { return { data: new Uint8ClampedArray(48 * 27 * 4).fill(element._shade ?? mainShade) }; },
        });
      }
      if (tag === 'video') {
        const listeners = {};
        Object.assign(element, {
          readyState: 4, videoWidth: 640, videoHeight: 360, currentTime: 0,
          addEventListener(ev, fn) { (listeners[ev] ||= []).push(fn); },
          removeEventListener(ev, fn) { listeners[ev] = (listeners[ev] || []).filter((f) => f !== fn); },
          pause() { this.paused = true; },
          removeAttribute(name) { if (name === 'src') this.src = ''; },
          load() {},
          remove() { this.removed = true; },
          _emit(ev) { for (const fn of (listeners[ev] || []).splice(0)) fn(); },
        });
        Object.defineProperty(element, 'currentTime', {
          get() { return this._t || 0; },
          set(v) { this._t = v; queueMicrotask(() => element._emit('seeked')); },
        });
        createdVideos.push(element);
      }
      return element;
    };
    const { framesMatch, framesStill } = require('./sign-blend.js');
    class Client {
      constructor() { this.cache = new Map(); }
      request() {
        requests++;
        return Promise.resolve({ useNew: true, patch: { width: 24, height: 12, close() {} }, patchRect: { x: 0.1, y: 0.2, width: 0.3, height: 0.15 } });
      }
      get(key, sample) {
        const v = this.cache.get(key);
        return v && framesMatch(v.sample, sample) ? v.result : null;
      }
      put(key, sample, result) { this.cache.set(key, { sample, result }); return true; }
      stopWorker() {} destroy() { this.cache.clear(); }
    }
    global.window.SignBlend = { Client, framesMatch, framesStill };
    global.createImageBitmap = async () => ({ close() {} });
    env.video.requestVideoFrameCallback = (cb) => { frameCallback = cb; return 1; };
    env.video.cancelVideoFrameCallback = () => {};

    const step = async (atMs) => {
      env.video.currentTime = atMs / 1000;
      frameCallback();
      await new Promise(setImmediate);
      env.tick();
      await new Promise((r) => setTimeout(r, 25));
    };

    // 1. Drive video (no localPath) never creates hidden preload video
    env.video.src = 'http://127.0.0.1/stream/drive-test';
    await env.controller.openVideo({ videoId: 'drive-test' });
    Object.assign(env.video, { videoWidth: 640, videoHeight: 360, readyState: 4, paused: false });
    Object.assign(env.getNode('#tpStage'), { clientWidth: 800, clientHeight: 600 });
    await step(500);
    assert.equal(createdVideos.length, 0);
    assert.equal(requests, 0);

    // 2. Local video (with localPath) creates 1 hidden video and preloads sign1
    env.video.src = 'http://127.0.0.1/stream/preload-test';
    await env.controller.openVideo({ videoId: 'preload-test', localPath: '/tmp/preload-test.mp4' });
    Object.assign(env.video, { videoWidth: 640, videoHeight: 360, readyState: 4, paused: false });
    Object.assign(env.getNode('#tpStage'), { clientWidth: 800, clientHeight: 600 });
    await step(500);
    assert.equal(createdVideos.length, 1);
    assert.equal(requests, 1);

    // 3. Stale pre-cue frame at cue start (mainShade=80 != preloadShade=10) does NOT flash a box during grace
    mainShade = 80;
    env.video.currentTime = 1.505;
    frameCallback();
    await new Promise(setImmediate);
    env.tick();
    assert.equal(env.getNode('#tpSignOverlay').children.length, 0);

    // 4. Next decoded frame matches preload -> blends immediately without ever showing a box
    mainShade = 10;
    await step(1525);
    assert.equal(env.getNode('#tpSignOverlay').children[0].width, 24);
    assert.equal(requests, 1);

    // 5. Cue 2 preloads with preloadShade=10, but main frame stays mismatched (mainShade=80) -> grace expires -> shows box
    preloadShade = 10;
    await step(6500);
    assert.equal(requests, 2);
    mainShade = 80;
    env.video.currentTime = 15.01;
    frameCallback();
    await new Promise(setImmediate);
    env.tick();
    assert.equal(env.getNode('#tpSignOverlay').children.length, 0);
    await new Promise((r) => setTimeout(r, 95));
    frameCallback();
    assert.equal(env.getNode('#tpSignOverlay').children[0].className, 'tp-sign');

    // 6. Switching video cleans up hidden preload video
    await env.controller.openVideo({ videoId: 'other-video', localPath: '/tmp/other.mp4' });
    assert.equal(createdVideos[0].removed, true);
    assert.equal(createdVideos[0].src, '');
  } finally {
    env.container.appendChild = origAppend;
    global.createImageBitmap = savedBitmap;
    env.cleanup();
  }
});

test('seeking back re-preloads evicted signs without looping on rejected or >12 signs', async () => {
  const signs = Array.from({ length: 14 }, (_, i) => ({
    startMs: 1000 + i * 2000,
    endMs: 2500 + i * 2000,
    xPct: 10, yPct: 20, wPct: 30, hPct: 15,
    translated: `Biển ${i}`,
  }));
  const env = createMockDomEnv({ subResponse: { videoId: 'evict-test', cues: [], signs } });
  const savedBitmap = global.createImageBitmap;
  let frameCallback = null, requests = 0;
  const origAppend = env.container.appendChild;
  env.container.appendChild = (el) => { el.parentNode = env.container; };
  try {
    const originalCreate = global.document.createElement;
    global.document.createElement = (tag) => {
      const element = originalCreate(tag);
      if (tag === 'canvas') {
        element.getContext = () => ({
          drawImage() {},
          getImageData() { return { data: new Uint8ClampedArray(48 * 27 * 4).fill(15) }; },
        });
      }
      if (tag === 'video') {
        const listeners = {};
        Object.assign(element, {
          readyState: 4, videoWidth: 640, videoHeight: 360,
          addEventListener(ev, fn) { (listeners[ev] ||= []).push(fn); },
          removeEventListener(ev, fn) { listeners[ev] = (listeners[ev] || []).filter((f) => f !== fn); },
          pause() { this.paused = true; },
          removeAttribute(name) { if (name === 'src') this.src = ''; },
          load() {}, remove() { this.removed = true; },
          _emit(ev) { for (const fn of (listeners[ev] || []).splice(0)) fn(); },
        });
        Object.defineProperty(element, 'currentTime', {
          get() { return this._t || 0; },
          set(v) { this._t = v; queueMicrotask(() => element._emit('seeked')); },
        });
      }
      return element;
    };
    const { Client, framesMatch, framesStill } = require('./sign-blend.js');
    class MockClient extends Client {
      request(_img, cue) {
        requests++;
        if (cue.translated === 'Biển 1') return Promise.resolve(null);
        return Promise.resolve({ useNew: true, patch: { width: 20, height: 10, close() {} }, patchRect: { x: 0.1, y: 0.2, width: 0.3, height: 0.15 } });
      }
    }
    global.window.SignBlend = { Client: MockClient, framesMatch, framesStill };
    global.createImageBitmap = async () => ({ close() {} });
    env.video.requestVideoFrameCallback = (cb) => { frameCallback = cb; return 1; };
    env.video.cancelVideoFrameCallback = () => {};
    env.video.src = 'http://127.0.0.1/stream/evict-test';
    await env.controller.openVideo({ videoId: 'evict-test', localPath: '/tmp/evict.mp4' });
    Object.assign(env.video, { videoWidth: 640, videoHeight: 360, readyState: 4, paused: false });
    Object.assign(env.getNode('#tpStage'), { clientWidth: 800, clientHeight: 600 });

    const step = async (atMs) => {
      env.video.currentTime = atMs / 1000;
      frameCallback();
      await new Promise(setImmediate);
      env.tick();
      await new Promise((r) => setTimeout(r, 25));
    };

    // Advance forward so all 14 signs are preloaded; sign 0 is evicted from 12-patch cache, sign 1 is rejected (null)
    for (let t = 500; t <= 27000; t += 2000) await step(t);
    const reqAfterForward = requests;
    assert.equal(reqAfterForward, 14);
    // Re-stepping at 27000 without seeking does NOT loop on rejected sign 1 or evicted signs
    await step(27100);
    assert.equal(requests, 14);

    // Seek backwards to 500ms -> clears signPreloadDone -> sign 0 is re-preloaded and blends immediately at 1010ms
    await step(500);
    assert.equal(requests, 15);
    await step(1010);
    assert.equal(env.getNode('#tpSignOverlay').children[0].width, 20);
  } finally {
    env.container.appendChild = origAppend;
    global.createImageBitmap = savedBitmap;
    env.cleanup();
  }
});

test('stale preload callback cannot clear newer preload state, and mini mode tears down hidden video', async () => {
  const sign1 = { startMs: 1500, endMs: 4000, xPct: 10, yPct: 20, wPct: 30, hPct: 15, translated: 'Bảng 1' };
  const env = createMockDomEnv({ subResponse: { videoId: 'seq-test', cues: [], signs: [sign1] } });
  const savedBitmap = global.createImageBitmap;
  let frameCallback = null;
  const resolvers = [];
  const createdVideos = [];
  const origAppend = env.container.appendChild;
  env.container.appendChild = (el) => { el.parentNode = env.container; };
  try {
    const originalCreate = global.document.createElement;
    global.document.createElement = (tag) => {
      const element = originalCreate(tag);
      if (tag === 'canvas') {
        element.getContext = () => ({
          drawImage() {},
          getImageData() { return { data: new Uint8ClampedArray(48 * 27 * 4).fill(15) }; },
        });
      }
      if (tag === 'video') {
        const listeners = {};
        Object.assign(element, {
          readyState: 4, videoWidth: 640, videoHeight: 360,
          addEventListener(ev, fn) { (listeners[ev] ||= []).push(fn); },
          removeEventListener(ev, fn) { listeners[ev] = (listeners[ev] || []).filter((f) => f !== fn); },
          pause() { this.paused = true; },
          removeAttribute(name) { if (name === 'src') this.src = ''; },
          load() {}, remove() { this.removed = true; },
          _emit(ev) { for (const fn of (listeners[ev] || []).splice(0)) fn(); },
        });
        Object.defineProperty(element, 'currentTime', {
          get() { return this._t || 0; },
          set(v) { this._t = v; queueMicrotask(() => element._emit('seeked')); },
        });
        createdVideos.push(element);
      }
      return element;
    };
    const { framesMatch, framesStill } = require('./sign-blend.js');
    class Client {
      constructor() { this.cache = new Map(); }
      request() { return new Promise((resolve) => resolvers.push(resolve)); }
      get(key, sample) { const v = this.cache.get(key); return v && framesMatch(v.sample, sample) ? v.result : null; }
      put(key, sample, result) { this.cache.set(key, { sample, result }); return true; }
      stopWorker() {} destroy() { this.cache.clear(); }
    }
    global.window.SignBlend = { Client, framesMatch, framesStill };
    global.createImageBitmap = async () => ({ close() {} });
    env.video.requestVideoFrameCallback = (cb) => { frameCallback = cb; return 1; };
    env.video.cancelVideoFrameCallback = () => {};
    env.video.src = 'http://127.0.0.1/stream/seq-test';
    await env.controller.openVideo({ videoId: 'seq-test', localPath: '/tmp/seq.mp4' });
    Object.assign(env.video, { videoWidth: 640, videoHeight: 360, readyState: 4, paused: false });
    Object.assign(env.getNode('#tpStage'), { clientWidth: 800, clientHeight: 600 });

    // Start preload #1 (pending in resolvers[0])
    env.video.currentTime = 0.5;
    frameCallback();
    await new Promise(setImmediate);
    env.tick();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(resolvers.length, 1);

    // Switch style to box (teardown) then immediately back to blend and trigger preload #2 (resolvers[1])
    const clickStyle = (val) => {
      const opt = { closest: (sel) => sel === '[data-tp-sign-style]' ? opt : null, getAttribute: () => val };
      env.handlers.click({ target: opt });
    };
    clickStyle('box');
    clickStyle('blend');
    frameCallback();
    await new Promise(setImmediate);
    env.tick();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(resolvers.length, 2);

    // Resolve stale preload #1: must NOT clear signPreloadBusy of preload #2, so next frameCallback must NOT start a 3rd request
    resolvers[0]({ useNew: true, patch: { width: 20, height: 10, close() {} }, patchRect: { x: 0.1, y: 0.2, width: 0.3, height: 0.15 } });
    await new Promise(setImmediate);
    frameCallback();
    await new Promise(setImmediate);
    env.tick();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(resolvers.length, 2);

    // Resolve preload #2 cleanly
    resolvers[1]({ useNew: true, patch: { width: 20, height: 10, close() {} }, patchRect: { x: 0.1, y: 0.2, width: 0.3, height: 0.15 } });
    await new Promise(setImmediate);

    // Entering mini player tears down the hidden preload video
    const activeHidden = createdVideos[createdVideos.length - 1];
    assert.equal(activeHidden.removed, undefined);
    env.container.classList.add('tp-mini');
    frameCallback();
    assert.equal(activeHidden.removed, true);
    assert.equal(activeHidden.src, '');
  } finally {
    env.container.appendChild = origAppend;
    global.createImageBitmap = savedBitmap;
    env.cleanup();
  }
});

test('ensureSignFontsLoaded triggers one vertical re-render without ReferenceError or unhandledrejection', async () => {
  const rejections = [];
  const onRej = (err) => rejections.push(err);
  process.on('unhandledRejection', onRej);
  let resolveFonts;
  let loadCalls = 0;
  let layoutCalls = 0;
  const origSignBlend = global.window?.SignBlend;
  const sign = { startMs: 1000, endMs: 3000, original: '苏红袖', translated: 'Tô Hồng Tụ', xPct: 16, yPct: 30, wPct: 7, hPct: 37, fgHex: '#ECDEAE', bgHex: '#0D0C1A', solidPlate: true, fontStyle: 'serif', reviewStatus: 'approved' };
  const env = createMockDomEnv({ subResponse: { videoId: 'v-fonts', cues: [], signs: [sign] } });
  const origCreate = global.document.createElement;
  global.document.createElement = (tag) => {
    const el = origCreate(tag);
    if (tag === 'canvas') el.getContext = () => ({ measureText: (t) => ({ width: [...t].length * 10 }) });
    return el;
  };
  try {
    global.window.SignBlend = {
      ...require('./sign-blend.js'),
      ensureSignFontsLoaded() {
        loadCalls++;
        return new Promise((r) => { resolveFonts = r; });
      },
      layoutVerticalSigns(...args) {
        layoutCalls++;
        return require('./sign-blend.js').layoutVerticalSigns(...args);
      },
    };
    const controller = TheaterPlayer.createController({ container: env.container, getServerBase: () => 'http://127.0.0.1:1', invokeCmd: async () => ({}), getPlayerPrefs: () => ({ theaterMode: true, subMode: 'translated', muted: true }) });
    await controller.openVideo({ videoId: 'v-fonts', title: 'Fonts', duration: 10 }, null, { autoPlay: false });
    const stage = env.getNode('#tpStage');
    stage.clientWidth = 1280;
    stage.clientHeight = 720;
    env.getNode('#tpSignOverlay').isConnected = true;
    const v = env.getNode('#tpVideo');
    v.videoWidth = 1280;
    v.videoHeight = 720;
    v.readyState = 4;
    v.currentTime = 1.5;
    env.tick();
    const callsBefore = layoutCalls;
    assert.ok(callsBefore >= 1);
    resolveFonts();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(layoutCalls, callsBefore + 1);
    const loadsAfter = loadCalls;
    v.currentTime = 1.6;
    env.tick();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(loadCalls, loadsAfter);
    assert.equal(rejections.length, 0);
  } finally {
    global.document.createElement = origCreate;
    process.off('unhandledRejection', onRej);
    global.window.SignBlend = origSignBlend;
    env.cleanup();
  }
});

test('openVideo instantiates SignBlend.Client and calls preloadFonts when video has signs', async () => {
  const env = createMockDomEnv({
    subResponse: {
      videoId: 'v-preload',
      cues: [],
      signs: [{ startMs: 1000, endMs: 4000, xPct: 16, yPct: 32, wPct: 6, hPct: 36, translated: 'Tô Hồng Tụ', fgHex: '#ebd293', bgHex: '#0d0c1a' }],
    },
  });
  let clientCreated = 0;
  let workerPreloaded = 0;
  const origSignBlend = global.window.SignBlend;
  class FakeClient {
    constructor() { clientCreated += 1; }
    preloadFonts() { workerPreloaded += 1; }
    destroy() {}
  }
  global.window.SignBlend = {
    Client: FakeClient,
    ensureSignFontsLoaded: () => Promise.resolve(),
    layoutVerticalSigns: () => [],
    appendVerticalSigns: () => {},
  };
  try {
    const controller = TheaterPlayer.createController({ container: env.container, getServerBase: () => 'http://127.0.0.1:1', invokeCmd: async () => ({}), getPlayerPrefs: () => ({ theaterMode: true, subMode: 'translated', muted: true }) });
    await controller.openVideo({ videoId: 'v-preload', title: 'Preload', duration: 10 }, null, { autoPlay: false });
    assert.equal(clientCreated, 1);
    assert.equal(workerPreloaded, 1);
  } finally {
    global.window.SignBlend = origSignBlend;
    env.cleanup();
  }
});

test('YTCL-210 L6: scene cut at cue start with Worker null and ink0 != 0 hides prev scene and shows tight box immediately on right scene', async () => {
  const env = createMockDomEnv({
    subResponse: {
      videoId: 'v-l6-cut',
      cues: [],
      signs: [{ startMs: 1000, endMs: 2200, xPct: 20, yPct: 40, wPct: 24, hPct: 14, translated: 'Mèo Trần Mặc', fgHex: '#ffffff', bgHex: '#c8a898' }],
    },
  });
  let mainKind = 'prev';
  const origSignBlend = global.window.SignBlend;
  const origCreate = global.document.createElement;
  const origBitmap = global.createImageBitmap;
  global.createImageBitmap = async () => ({ close() {} });
  global.document.createElement = (tag) => {
    const el = origCreate(tag);
    if (tag === 'canvas') {
      let srcKind = 'prev';
      el.getContext = () => ({
        drawImage(v) { srcKind = v?.dataset?.pv ? ((v._ct || 0) < 1.15 ? 'prev' : 'sign') : mainKind; },
        getImageData: () => ({ data: new Uint8ClampedArray(48 * 27 * 4).fill(srcKind === 'prev' ? 30 : 180) }),
      });
    } else if (tag === 'video') {
      const listeners = {};
      el.dataset = { pv: '1' };
      el.videoWidth = 1280; el.videoHeight = 720; el.readyState = 4;
      el.addEventListener = (ev, fn) => { (listeners[ev] ||= []).push(fn); };
      el.removeEventListener = (ev, fn) => { listeners[ev] = (listeners[ev] || []).filter((f) => f !== fn); };
      el.pause = () => { el.paused = true; };
      el.removeAttribute = (name) => { if (name === 'src') el.src = ''; };
      el.load = () => {};
      el.remove = () => {};
      Object.defineProperty(el, 'currentTime', {
        get() { return this._ct || 0; },
        set(val) {
          this._ct = val;
          queueMicrotask(() => { for (const fn of (listeners.seeked || []).splice(0)) fn(); });
        },
      });
    }
    return el;
  };
  global.window.SignBlend = {
    framesStill: (a, b) => a[0] === b[0],
    framesMatch: (a, b) => a[0] === b[0],
    framesDrift: () => false,
    isSceneCut: (a, b) => a[0] !== b[0],
    frameDiff: (a, b) => ({ mean: Math.abs(a[0] - b[0]), changed: a[0] !== b[0] ? 1 : 0 }),
    isAbruptCut: (a, b) => Math.abs(a[0] - b[0]) > 18,
    inkCount: () => 15,
    trackSampleShift: () => ({ ok: false }),
    measureTightSignBox: () => (mainKind === 'sign' ? { xPct: 22, yPct: 43, wPct: 16, hPct: 6, angleDeg: -26 } : { xPct: 22, yPct: 43, wPct: 16, hPct: 6, angleDeg: -26 }),
    ensureSignFontsLoaded: () => Promise.resolve(),
    pickFontFamily: () => 'sans-serif',
    Client: class {
      constructor() { this.cache = new Map(); }
      preloadFonts() {}
      request() { return Promise.resolve(null); }
      put() { return false; }
      get() { return null; }
      stopWorker() {}
      destroy() {}
    },
  };
  try {
    let frameCallback = null;
    env.video.requestVideoFrameCallback = (cb) => { frameCallback = cb; return 1; };
    env.video.cancelVideoFrameCallback = () => {};
    const controller = TheaterPlayer.createController({ container: env.container, getServerBase: () => 'http://127.0.0.1:1', invokeCmd: async () => ({}), getPlayerPrefs: () => ({ theaterMode: true, subMode: 'translated', muted: true }) });
    await controller.openVideo({ videoId: 'v-l6-cut', title: 'Cut', duration: 10, localPath: '/tmp/v.mp4' }, null, { autoPlay: false });
    const v = env.container.querySelector('#tpVideo');
    const overlay = env.container.querySelector('#tpSignOverlay');
    v.src = 'http://127.0.0.1/stream/cut';
    v.videoWidth = 1280; v.videoHeight = 720; v.readyState = 4;
    v.paused = false;

    const step = async (sec) => {
      v.currentTime = sec;
      frameCallback?.();
      await new Promise(setImmediate);
      env.tick();
    };

    await new Promise((r) => setTimeout(r, 110));
    await step(0.5);
    await new Promise((r) => setTimeout(r, 10));
    env.tick();
    await new Promise((r) => setTimeout(r, 20));

    mainKind = 'prev';
    await step(1.0);
    assert.equal(overlay.children.length, 0);
    await step(1.12);
    assert.equal(overlay.children.length, 0);

    mainKind = 'sign';
    await step(1.16);
    assert.equal(overlay.children.length, 1);
    const box = overlay.children[0];
    assert.ok(box.style.transform.includes('-26deg'), `expected tight rotated box immediately, got ${box.style.transform}`);
    const stageW = env.container.querySelector('#tpStage').clientWidth || 880;
    assert.ok(parseFloat(box.style.width) < stageW * 0.2 || parseFloat(box.style.width) < 160, `expected tight width (~140.8px < 20% of 880), got ${box.style.width} (stageW=${stageW})`);
  } finally {
    global.document.createElement = origCreate;
    global.createImageBitmap = origBitmap;
    global.window.SignBlend = origSignBlend;
    env.cleanup();
  }
});

test('YTCL-210 L6: cue without scene cut shows immediately and paused on prev scene hides once preloaded', async () => {
  const env = createMockDomEnv({
    subResponse: {
      videoId: 'v-l6-nocut',
      cues: [],
      signs: [{ startMs: 1000, endMs: 2200, xPct: 20, yPct: 40, wPct: 24, hPct: 14, translated: 'Dữ lắm', fgHex: '#ffffff', bgHex: '#111111' }],
    },
  });
  let mainKind = 'sign';
  const origSignBlend = global.window.SignBlend;
  const origCreate = global.document.createElement;
  const origBitmap = global.createImageBitmap;
  global.createImageBitmap = async () => ({ close() {} });
  global.document.createElement = (tag) => {
    const el = origCreate(tag);
    if (tag === 'canvas') {
      let srcKind = 'sign';
      el.getContext = () => ({
        drawImage(v) { srcKind = v?.dataset?.pv ? (v.src?.includes('paused') && (v._ct || 0) < 1.15 ? 'prev' : 'sign') : mainKind; },
        getImageData: () => ({ data: new Uint8ClampedArray(48 * 27 * 4).fill(srcKind === 'prev' ? 30 : 180) }),
      });
    } else if (tag === 'video') {
      const listeners = {};
      el.dataset = { pv: '1' };
      el.videoWidth = 1280; el.videoHeight = 720; el.readyState = 4;
      el.addEventListener = (ev, fn) => { (listeners[ev] ||= []).push(fn); };
      el.removeEventListener = (ev, fn) => { listeners[ev] = (listeners[ev] || []).filter((f) => f !== fn); };
      el.pause = () => { el.paused = true; };
      el.removeAttribute = (name) => { if (name === 'src') el.src = ''; };
      el.load = () => {};
      el.remove = () => {};
      Object.defineProperty(el, 'currentTime', {
        get() { return this._ct || 0; },
        set(val) {
          this._ct = val;
          queueMicrotask(() => { for (const fn of (listeners.seeked || []).splice(0)) fn(); });
        },
      });
    }
    return el;
  };
  global.window.SignBlend = {
    framesStill: (a, b) => a[0] === b[0],
    framesMatch: (a, b) => a[0] === b[0],
    framesDrift: () => false,
    isSceneCut: (a, b) => a[0] !== b[0],
    frameDiff: (a, b) => ({ mean: Math.abs(a[0] - b[0]), changed: a[0] !== b[0] ? 1 : 0 }),
    isAbruptCut: (a, b) => Math.abs(a[0] - b[0]) > 18,
    inkCount: () => 20,
    trackSampleShift: () => ({ ok: false }),
    measureTightSignBox: () => ({ xPct: 22, yPct: 43, wPct: 16, hPct: 6, angleDeg: 0 }),
    ensureSignFontsLoaded: () => Promise.resolve(),
    pickFontFamily: () => 'sans-serif',
    Client: class {
      constructor() { this.cache = new Map(); }
      preloadFonts() {}
      request() { return Promise.resolve(null); }
      put() { return false; }
      get() { return null; }
      stopWorker() {}
      destroy() {}
    },
  };
  try {
    const controller = TheaterPlayer.createController({ container: env.container, getServerBase: () => 'http://127.0.0.1:1', invokeCmd: async () => ({}), getPlayerPrefs: () => ({ theaterMode: true, subMode: 'translated', muted: true }) });
    await controller.openVideo({ videoId: 'v-l6-nocut', title: 'NoCut', duration: 10, localPath: '/tmp/v.mp4' }, null, { autoPlay: false });
    const v = env.container.querySelector('#tpVideo');
    const overlay = env.container.querySelector('#tpSignOverlay');
    v.src = 'http://127.0.0.1/stream/nocut';
    v.videoWidth = 1280; v.videoHeight = 720; v.readyState = 4;
    v.paused = false;
    v.currentTime = 1.0;
    env.tick();
    assert.equal(overlay.children.length, 1);

    let frameCallback2 = null;
    env.video.requestVideoFrameCallback = (cb) => { frameCallback2 = cb; return 1; };
    await controller.openVideo({ videoId: 'v-l6-nocut', title: 'PausedCut', duration: 10, localPath: '/tmp/v.mp4' }, null, { autoPlay: false });
    const v2 = env.container.querySelector('#tpVideo');
    const overlay2 = env.container.querySelector('#tpSignOverlay');
    v2.src = 'http://127.0.0.1/stream/paused';
    v2.videoWidth = 1280; v2.videoHeight = 720; v2.readyState = 4;
    v2.paused = true;
    mainKind = 'prev';
    v2.currentTime = 1.0;
    env.tick();
    await new Promise((r) => setTimeout(r, 10));
    env.tick();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(overlay2.children.length, 0);

    // Resume playback past cut point -> box must reappear immediately
    v2.paused = false;
    mainKind = 'sign';
    v2.currentTime = 1.2;
    frameCallback2?.();
    await new Promise(setImmediate);
    env.tick();
    assert.equal(overlay2.children.length, 1);
  } finally {
    global.document.createElement = origCreate;
    global.createImageBitmap = origBitmap;
    global.window.SignBlend = origSignBlend;
    env.cleanup();
  }
});

test('YTCL-210 L7: gradual fade-in and camera pan are NOT hidden; abrupt cut followed by moving new scene shows immediately after cut', async () => {
  const env = createMockDomEnv({
    subResponse: {
      videoId: 'v-l7',
      cues: [],
      signs: [{ startMs: 1000, endMs: 2500, xPct: 20, yPct: 40, wPct: 24, hPct: 14, translated: 'Nhà ăn tầng 3', fgHex: '#ffffff', bgHex: '#111111' }],
    },
  });
  let mode = 'fade'; // 'fade' | 'pan' | 'cut-move'
  let mainTime = 0.5;
  const origSignBlend = global.window.SignBlend;
  const origCreate = global.document.createElement;
  const origBitmap = global.createImageBitmap;
  const shadeAt = (t) => {
    if (mode === 'fade') return Math.min(255, Math.max(0, Math.round((t - 1.0) * 160))); // +6.4 per 40ms, +56 over 350ms
    if (mode === 'pan') return Math.min(255, Math.max(0, Math.round((t - 1.0) * 200)));  // +8 per 40ms, +70 over 350ms
    return t < 1.08 ? 20 : 140 + Math.round((t - 1.08) * 150); // abrupt +120 jump at 1.08s, then keeps moving (+6/40ms)
  };
  global.createImageBitmap = async () => ({ close() {} });
  global.document.createElement = (tag) => {
    const el = origCreate(tag);
    if (tag === 'canvas') {
      let val = 0;
      el.getContext = () => ({
        drawImage(v) { val = shadeAt(v?.dataset?.pv ? (v._ct || 0) : mainTime); },
        getImageData: () => ({ data: new Uint8ClampedArray(48 * 27 * 4).fill(val) }),
      });
    } else if (tag === 'video') {
      const listeners = {};
      el.dataset = { pv: '1' };
      el.videoWidth = 1280; el.videoHeight = 720; el.readyState = 4;
      el.addEventListener = (ev, fn) => { (listeners[ev] ||= []).push(fn); };
      el.removeEventListener = (ev, fn) => { listeners[ev] = (listeners[ev] || []).filter((f) => f !== fn); };
      el.pause = () => { el.paused = true; };
      el.removeAttribute = (name) => { if (name === 'src') el.src = ''; };
      el.load = () => {};
      el.remove = () => {};
      Object.defineProperty(el, 'currentTime', {
        get() { return this._ct || 0; },
        set(v) { this._ct = v; queueMicrotask(() => { for (const fn of (listeners.seeked || []).splice(0)) fn(); }); },
      });
    }
    return el;
  };
  global.window.SignBlend = {
    framesStill: (a, b) => Math.abs(a[0] - b[0]) <= 3,
    framesMatch: (a, b) => Math.abs(a[0] - b[0]) <= 7,
    framesDrift: () => false,
    isSceneCut: (a, b) => Math.abs(a[0] - b[0]) > 12,
    frameDiff: (a, b) => ({ mean: Math.abs(a[0] - b[0]), changed: Math.abs(a[0] - b[0]) > 24 ? 1 : 0 }),
    isAbruptCut: (a, b) => Math.abs(a[0] - b[0]) > 18,
    inkCount: () => 20,
    trackSampleShift: () => ({ ok: false }),
    measureTightSignBox: () => null,
    ensureSignFontsLoaded: () => Promise.resolve(),
    pickFontFamily: () => 'sans-serif',
    Client: class {
      constructor() { this.cache = new Map(); }
      preloadFonts() {}
      request() { return Promise.resolve(null); }
      put() { return false; }
      get() { return null; }
      stopWorker() {}
      destroy() {}
    },
  };
  try {
    const runScenario = async (scenario) => {
      mode = scenario;
      let frameCallback = null;
      env.video.requestVideoFrameCallback = (cb) => { frameCallback = cb; return 1; };
      env.video.cancelVideoFrameCallback = () => {};
      const controller = TheaterPlayer.createController({ container: env.container, getServerBase: () => 'http://127.0.0.1:1', invokeCmd: async () => ({}), getPlayerPrefs: () => ({ theaterMode: true, subMode: 'translated', muted: true }) });
      await controller.openVideo({ videoId: `v-l7-${scenario}`, title: scenario, duration: 10, localPath: '/tmp/v.mp4' }, null, { autoPlay: false });
      const v = env.container.querySelector('#tpVideo');
      const overlay = env.container.querySelector('#tpSignOverlay');
      v.src = `http://127.0.0.1/stream/${scenario}`;
      v.videoWidth = 1280; v.videoHeight = 720; v.readyState = 4; v.paused = false;
      const step = async (sec) => { mainTime = sec; v.currentTime = sec; frameCallback?.(); await new Promise(setImmediate); env.tick(); };
      await new Promise((r) => setTimeout(r, 110));
      await step(0.5);
      await new Promise((r) => setTimeout(r, 20));
      env.tick();
      await new Promise((r) => setTimeout(r, 20));
      await step(1.0);
      return { overlay, step, at100: overlay.children.length };
    };

    // 1. Fade-in must NOT be hidden at startMs
    const fadeRes = await runScenario('fade');
    assert.equal(fadeRes.at100, 1);

    // 2. Camera pan must NOT be hidden at startMs
    const panRes = await runScenario('pan');
    assert.equal(panRes.at100, 1);

    // 3. Abrupt cut at 1.08s followed by moving new scene: hidden at 1.00..1.04, shown immediately at 1.08+
    const cutRes = await runScenario('cut-move');
    assert.equal(cutRes.at100, 0);
    await cutRes.step(1.04);
    assert.equal(cutRes.overlay.children.length, 0);
    await cutRes.step(1.12);
    assert.equal(cutRes.overlay.children.length, 1);
  } finally {
    global.document.createElement = origCreate;
    global.createImageBitmap = origBitmap;
    global.window.SignBlend = origSignBlend;
    env.cleanup();
  }
});

test('YTCL-210 L8: blended horizontal sign uses framesMatch (not framesStill) and ink0 === 0 without scene cut does NOT hide', async () => {
  const env = createMockDomEnv({
    subResponse: {
      videoId: 'v-l8-rules',
      cues: [],
      signs: [{ startMs: 1000, endMs: 3000, xPct: 20, yPct: 40, wPct: 24, hPct: 14, translated: 'Nhà ăn', fgHex: '#ffffff', bgHex: '#111111' }],
    },
  });
  let shade = 100;
  const origSignBlend = global.window.SignBlend;
  const origCreate = global.document.createElement;
  const origBitmap = global.createImageBitmap;
  global.createImageBitmap = async () => ({ close() {} });
  global.document.createElement = (tag) => {
    const el = origCreate(tag);
    if (tag === 'canvas') {
      el.getContext = () => ({
        drawImage() {},
        getImageData: () => ({ data: new Uint8ClampedArray(48 * 27 * 4).fill(shade) }),
      });
    }
    return el;
  };
  global.window.SignBlend = {
    framesStill: (a, b) => Math.abs(a[0] - b[0]) <= 3,
    framesMatch: (a, b) => Math.abs(a[0] - b[0]) <= 7,
    framesDrift: () => false,
    isSceneCut: () => false,
    isAbruptCut: () => false,
    frameDiff: () => ({ mean: 0, changed: 0 }),
    inkCount: () => 0, // ink0 === 0 at startMs, no scene cut!
    ensureSignFontsLoaded: () => Promise.resolve(),
    pickFontFamily: () => 'sans-serif',
    Client: class {
      constructor() { this.cache = new Map(); }
      preloadFonts() {}
      request() { return Promise.resolve({ useNew: true, patch: { width: 40, height: 20, close() {} }, patchRect: { x: 0.2, y: 0.4, width: 0.24, height: 0.14 } }); }
      put(k, s, r) { this.cache.set(k, { sample: s, result: r }); return true; }
      get(k, s) { const v = this.cache.get(k); return v && Math.abs(v.sample[0] - s[0]) <= 7 ? v.result : null; }
      stopWorker() {}
      destroy() {}
    },
  };
  try {
    const controller = TheaterPlayer.createController({ container: env.container, getServerBase: () => 'http://127.0.0.1:1', invokeCmd: async () => ({}), getPlayerPrefs: () => ({ theaterMode: true, subMode: 'translated', muted: true }) });
    await controller.openVideo({ videoId: 'v-l8-rules', title: 'L8', duration: 10 }, null, { autoPlay: false });
    const v = env.container.querySelector('#tpVideo');
    const overlay = env.container.querySelector('#tpSignOverlay');
    v.videoWidth = 1280; v.videoHeight = 720; v.readyState = 4; v.paused = false;

    // 1. ink0 === 0 without signSceneCutAt must still show fallback box immediately at startMs
    v.currentTime = 1.05;
    env.tick();
    assert.equal(overlay.children.length, 1);
    assert.equal(overlay.children[0].className, 'tp-sign');

    // 2. Settle >= 300ms -> blend
    await new Promise((r) => setTimeout(r, 110));
    v.currentTime = 1.2; env.tick();
    await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 110));
    v.currentTime = 1.55; env.tick();
    assert.equal(overlay.children.length, 1);
    assert.equal(overlay.children[0].width, 40);

    // 3. Diff = 5 (fails framesStill <= 3, passes framesMatch <= 7): must STAY blended!
    shade = 105;
    await new Promise((r) => setTimeout(r, 110));
    v.currentTime = 1.7; env.tick();
    assert.equal(overlay.children.length, 1);
    assert.equal(overlay.children[0].width, 40);
  } finally {
    global.document.createElement = origCreate;
    global.createImageBitmap = origBitmap;
    global.window.SignBlend = origSignBlend;
    env.cleanup();
  }
});

test('YTCL-210 L9: tightBox stays stable across gentle motion and only re-measures on real scene cut', async () => {
  const env = createMockDomEnv({
    subResponse: {
      videoId: 'v-l9-stable-tight',
      cues: [],
      signs: [{ startMs: 1000, endMs: 4000, xPct: 20, yPct: 40, wPct: 24, hPct: 14, translated: 'Mèo Trần Mặc', fgHex: '#ffffff', bgHex: '#111111' }],
    },
  });
  let shade = 100;
  let measureCalls = 0;
  const origSignBlend = global.window.SignBlend;
  const origCreate = global.document.createElement;
  const origBitmap = global.createImageBitmap;
  global.createImageBitmap = async () => ({ close() {} });
  global.document.createElement = (tag) => {
    const el = origCreate(tag);
    if (tag === 'canvas') {
      el.getContext = () => ({
        drawImage() {},
        getImageData: () => ({ data: new Uint8ClampedArray(48 * 27 * 4).fill(shade) }),
      });
    }
    return el;
  };
  global.window.SignBlend = {
    framesStill: (a, b) => Math.abs(a[0] - b[0]) <= 3,
    framesMatch: (a, b) => Math.abs(a[0] - b[0]) <= 7,
    framesDrift: () => false,
    isSceneCut: (a, b) => Math.abs(a[0] - b[0]) > 15,
    isAbruptCut: () => false,
    frameDiff: () => ({ mean: 0, changed: 0 }),
    measureTightSignBox: () => {
      measureCalls += 1;
      return { xPct: 22, yPct: 42, wPct: 12 + measureCalls, hPct: 8, angleDeg: 35.5 };
    },
    ensureSignFontsLoaded: () => Promise.resolve(),
    pickFontFamily: () => 'sans-serif',
    Client: class {
      constructor() { this.cache = new Map(); }
      preloadFonts() {}
      request() { return Promise.resolve(null); }
      put() { return true; }
      get() { return null; }
      stopWorker() {}
      destroy() {}
    },
  };
  try {
    const controller = TheaterPlayer.createController({ container: env.container, getServerBase: () => 'http://127.0.0.1:1', invokeCmd: async () => ({}), getPlayerPrefs: () => ({ theaterMode: true, subMode: 'translated', muted: true }) });
    await controller.openVideo({ videoId: 'v-l9-stable-tight', title: 'L9', duration: 10 }, null, { autoPlay: false });
    const v = env.container.querySelector('#tpVideo');
    const overlay = env.container.querySelector('#tpSignOverlay');
    v.videoWidth = 1280; v.videoHeight = 720; v.readyState = 4; v.paused = false;

    v.currentTime = 1.05;
    env.tick();
    assert.equal(measureCalls, 1);
    const firstWidth = overlay.children[0].style.width;

    // Gentle motion (diff = 6: fails framesStill <= 3, NOT isSceneCut > 15): must NOT re-measure
    shade = 106;
    await new Promise((r) => setTimeout(r, 110));
    v.currentTime = 1.2; env.tick();
    shade = 112;
    await new Promise((r) => setTimeout(r, 110));
    v.currentTime = 1.35; env.tick();
    assert.equal(measureCalls, 1);
    assert.equal(overlay.children[0].style.width, firstWidth);

    // Real scene cut (diff = 30 > 15): MUST re-measure
    shade = 142;
    await new Promise((r) => setTimeout(r, 110));
    v.currentTime = 1.5; env.tick();
    assert.equal(measureCalls, 2);
  } finally {
    global.document.createElement = origCreate;
    global.createImageBitmap = origBitmap;
    global.window.SignBlend = origSignBlend;
    env.cleanup();
  }
});

test('layout motion: rapid switches leave nothing behind; reduced motion and no element.animate switch at once', () => {
  const saved = { document: global.document, matchMedia: global.matchMedia, getComputedStyle: global.getComputedStyle };
  const live = new Set();
  const classes = new Set();
  let immersive = false;
  let style = null;
  const header = {
    classList: { contains: () => false },
    getBoundingClientRect: () => (immersive && style === null ? { left: 0, top: 0, width: 0, height: 0 } : { left: 0, top: 0, width: 800, height: 50 }),
    getAttribute: () => style,
    setAttribute: (k, v) => { style = v; },
    removeAttribute: () => { style = null; },
    style: { setProperty: () => { style = 'ghost'; } },
  };
  const animate = () => { const a = { cancel() { live.delete(a); } }; live.add(a); return a; };
  header.animate = animate;
  const stage = { animate, getBoundingClientRect: () => (immersive ? { left: 0, top: 0, width: 800, height: 450 } : { left: 100, top: 60, width: 400, height: 225 }) };
  const container = {
    style: {},
    classList: { add: (...n) => n.forEach((x) => classes.add(x)), remove: (...n) => n.forEach((x) => classes.delete(x)), contains: (x) => classes.has(x) },
    querySelector: (s) => (s === '#tpStage' ? stage : null),
  };
  let reduced = false;
  global.document = { querySelectorAll: () => [header] };
  global.matchMedia = () => ({ matches: reduced });
  global.getComputedStyle = () => ({ opacity: '1', display: 'flex' });
  try {
    const motion = TheaterPlayer.createLayoutMotion(container);
    for (let i = 0; i < 5; i++) motion.run(() => { immersive = !immersive; }, 200);
    assert.equal(immersive, true);
    assert.equal(live.size, 2, 'only the latest motion is running (stage + leaving header)');
    assert.equal(style, 'ghost');
    [...live][0].onfinish();
    assert.equal(live.size, 0);
    assert.equal(style, null);
    assert.equal(classes.size, 0);

    reduced = true;
    motion.run(() => { immersive = false; }, 200);
    assert.equal(immersive, false);
    assert.equal(live.size, 0);

    reduced = false;
    delete stage.animate;
    motion.run(() => { immersive = true; }, 200);
    assert.equal(immersive, true);
    assert.equal(classes.size, 0);
  } finally {
    Object.assign(global, saved);
  }
});

test('side panel motion: controls follow the frame edge, seek track scales, nested runs do not restart', () => {
  const saved = { document: global.document, matchMedia: global.matchMedia, getComputedStyle: global.getComputedStyle };
  let open = true;
  const played = new Map();
  const el = (name, rect) => ({
    classList: { contains: () => false },
    getBoundingClientRect: rect,
    animate(frames) { played.set(name, [...(played.get(name) || []), frames]); return { cancel() {} }; },
  });
  const width = () => (open ? 660 : 1000);
  const video = Object.assign(el('video'), { videoWidth: 1000, videoHeight: 500, offsetLeft: 0, offsetTop: 0, offsetWidth: 660, offsetHeight: 500, style: {} });
  const nodes = {
    '#tpVideo': video,
    '#tpStage': el('stage', () => ({ left: 0, top: 0, width: width(), height: 500 })),
    '.tp-ctrl-right': el('right', () => ({ left: width() - 200, top: 450, width: 200, height: 40 })),
    '.tp-timeline-rail': el('track', () => ({ width: width() - 20 })),
  };
  const container = { style: {}, classList: { add() {}, remove() {}, contains: () => false }, querySelector: (q) => nodes[q] || null };
  global.document = { querySelectorAll: () => [] };
  global.matchMedia = () => ({ matches: false });
  global.getComputedStyle = () => ({ opacity: '1', display: 'flex' });
  try {
    const motion = TheaterPlayer.createLayoutMotion(container);
    motion.run(() => motion.run(() => { open = false; }, 210, { pictureOnly: true }), 210, { pictureOnly: true });
    assert.equal(played.get('right').length, 1);
    assert.equal(played.get('right')[0][0].transform, 'translate(-340px, 0px)');
    assert.equal(played.get('track')[0][0].scale, `${640 / 980} 1`);
    assert.equal(video.style.clipPath, 'inset(85px 0px)');
    motion.cancel();
    assert.equal(video.style.clipPath, '');
  } finally {
    Object.assign(global, saved);
  }
});
