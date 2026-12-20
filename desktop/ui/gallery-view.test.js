const { test } = require('node:test');
const assert = require('node:assert/strict');
const { popoverPosition } = require('./gallery-view');

test('playlist popover clamps horizontally and flips above bottom triggers', () => {
  const bounds = { width: 282, height: 200 };
  assert.deepEqual(popoverPosition({ right: 80, top: 50, bottom: 75 }, bounds, 1000, 760), { left: 12, top: 81 });
  assert.deepEqual(popoverPosition({ right: 1100, top: 50, bottom: 75 }, bounds, 1000, 760), { left: 706, top: 81 });
  assert.deepEqual(popoverPosition({ right: 500, top: 700, bottom: 725 }, bounds, 1000, 760), { left: 218, top: 494 });
  assert.deepEqual(popoverPosition({ right: 500, top: 100, bottom: 125 }, bounds, 1000, 250), { left: 218, top: 12 });
});
