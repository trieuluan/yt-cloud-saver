const test = require('node:test');
const assert = require('node:assert/strict');
const { search, create } = require('./command-palette');
const ThemePreset = require('./theme-preset');

test('theme presets validate and persist', () => {
  const root = { dataset: {} };
  const values = {};
  const storage = { setItem: (key, value) => { values[key] = value; } };
  assert.equal(ThemePreset.apply('cinema', root, storage), 'cinema');
  assert.equal(root.dataset.theme, 'cinema');
  assert.equal(values.ytcs_theme_preset, 'cinema');
  assert.equal(ThemePreset.apply('unknown', root, storage), 'youtube');
  assert.equal(ThemePreset.normalize('ice'), 'ice');
  assert.doesNotThrow(() => ThemePreset.apply('ice', root, { setItem() { throw Error('blocked'); } }));
});

test('search ranks title matches above metadata and supports accents and fuzzy matches', () => {
  const entries = [
    { title: 'Other', detail: 'Hướng dẫn video' },
    { title: 'Hướng dẫn', detail: 'Channel' },
    { title: 'Huge design', detail: '' },
  ];
  assert.deepEqual(search(entries, 'huong dan').map((entry) => entry.title), ['Hướng dẫn', 'Other']);
  assert.ok(search(entries, 'hgd').some((entry) => entry.title === 'Huge design'));
  assert.deepEqual(search(entries, 'xyz'), []);
  assert.deepEqual(search(entries, ''), entries);
});

test('Escape restores focus after trigger click and keyboard shortcut', () => {
  const listeners = {};
  const element = () => ({
    listeners: {}, children: [],
    addEventListener(name, callback) { this.listeners[name] = callback; },
    appendChild(child) { this.children.push(child); },
    replaceChildren() { this.children = []; },
    setAttribute() {}, removeAttribute() {},
    focus() { document.activeElement = this; },
  });
  const body = element();
  const input = element();
  const list = element();
  const overlay = element();
  overlay.querySelector = (selector) => selector === 'input' ? input : list;
  global.document = {
    body, activeElement: body,
    createElement: () => overlay,
    addEventListener: (name, callback) => { listeners[name] = callback; },
  };
  const trigger = element();
  const previous = element();
  try {
    create({ trigger, getEntries: () => [], onSelect() {}, loadCues() {} });
    trigger.listeners.click();
    listeners.keydown({ key: 'Escape', preventDefault() {}, stopImmediatePropagation() {} });
    assert.equal(document.activeElement, trigger);
    previous.focus();
    listeners.keydown({ key: 'k', metaKey: true, preventDefault() {} });
    listeners.keydown({ key: 'Escape', preventDefault() {}, stopImmediatePropagation() {} });
    assert.equal(document.activeElement, previous);
  } finally {
    delete global.document;
  }
});
