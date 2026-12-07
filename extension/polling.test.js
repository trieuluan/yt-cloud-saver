const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

test('polling backs off on errors, recovers, and ignores stopped requests', async () => {
  const source = fs.readFileSync(require.resolve('./content.js'), 'utf8');
  const code = source.slice(source.indexOf('  function stopPolling()'), source.indexOf('  async function triggerSaveVideo'));
  let scheduled, delay, resolveRequest;
  const rendered = [];
  const context = vm.createContext({
    pollTimer: null, currentJob: null, ACTIVE_STATUSES: new Set(['queued']),
    setTimeout: (fn, ms) => { scheduled = fn; delay = ms; return fn; },
    clearTimeout: () => {}, renderJobState: job => rendered.push(job),
    sendBg: () => new Promise((resolve, reject) => { resolveRequest = { resolve, reject }; }),
  });
  vm.runInContext(code, context);
  context.startPolling('job');
  assert.equal(delay, 1200);
  let running = scheduled();
  resolveRequest.reject(new Error('offline'));
  await running;
  assert.equal(delay, 2400);
  running = scheduled();
  resolveRequest.resolve({ job: { status: 'queued' } });
  await running;
  assert.equal(delay, 1200);
  assert.equal(rendered.length, 1);
  running = scheduled();
  context.stopPolling();
  resolveRequest.resolve({ job: { status: 'done' } });
  await running;
  assert.equal(rendered.length, 1);
});
