const { test } = require('node:test');
const assert = require('node:assert/strict');
const { pollSubtitles } = require('./subtitle-source.js');
const { applyBundle } = require('./subtitle-merge.js');

test('polls version, merges snapshot and stops on completion', async () => {
  let scheduled, updates = [], calls = [];
  const fetchFn = async (url) => {
    calls.push(url);
    if (url.endsWith('/status')) return {ok:true, json:async () => ({version:2, complete:true})};
    return {ok:true, json:async () => ({rev:2, complete:true, cues:[{id:'a', translated:'ok'}]})};
  };
  const poll = pollSubtitles({base:'http://localhost', videoId:'v', initial:{rev:1, cues:[{id:'a'}]}, fetchFn, merge:applyBundle, position:()=>3, onBundle:b=>updates.push(b), setTimer:fn=>(scheduled=fn, 1), clearTimer:()=>{}});
  await scheduled();
  assert.equal(updates.length, 1);
  assert.equal(updates[0].cues[0].translated, 'ok');
  assert.match(calls[1], /since=1/);
  poll.stop();
});
