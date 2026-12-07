const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

test('manifest key matches server extension origin', () => {
  const manifest = require('./manifest.json');
  const hash = createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex');
  const id = [...hash.slice(0, 32)].map(c => String.fromCharCode(97 + parseInt(c, 16))).join('');
  const server = readFileSync(join(__dirname, '../desktop/src-tauri/src/server.rs'), 'utf8');
  assert.match(server, new RegExp(`const EXTENSION_ORIGIN: &str = "chrome-extension://${id}";`));
});
