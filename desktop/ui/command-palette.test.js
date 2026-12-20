const test = require('node:test');
const assert = require('node:assert/strict');
const { search } = require('./command-palette');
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
