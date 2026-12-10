const test = require('node:test');
const assert = require('node:assert/strict');
const { parseChannelId, pickChannelId } = require('./channel.js');

const ID = 'UC9wTlUepcyQE_g4P6TYek6A';

test('parseChannelId reads /channel/UC... only', () => {
  assert.equal(parseChannelId(`/channel/${ID}`), ID);
  assert.equal(parseChannelId(`https://www.youtube.com/channel/${ID}/videos`), ID);
  assert.equal(parseChannelId(`/channel/${ID}?x=1`), ID);
  assert.equal(parseChannelId('/@baobaorevieww'), '');
  assert.equal(parseChannelId('/channel/UCshort'), '');
  assert.equal(parseChannelId(''), '');
  assert.equal(parseChannelId(null), '');
});

test('pickChannelId takes first link with an ID', () => {
  assert.equal(pickChannelId(['/@a', `/channel/${ID}`, '/channel/UCzzzzzzzzzzzzzzzzzzzzzz']), ID);
  assert.equal(pickChannelId(['/@a', '/@b']), '');
  assert.equal(pickChannelId([]), '');
});
