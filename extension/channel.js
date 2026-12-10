(() => {
  // Collab videos list several channels; "A và 5 người khác" has no link to a single channel.
  // Only a /channel/UC... href is a stable ID; handles (/@x) are not, so skip them.
  function parseChannelId(href) {
    const m = /\/channel\/(UC[\w-]{22})(?:[/?#]|$)/.exec(String(href || ''));
    return m ? m[1] : '';
  }

  function pickChannelId(hrefs) {
    for (const h of hrefs) {
      const id = parseChannelId(h);
      if (id) return id;
    }
    return '';
  }

  const api = { parseChannelId, pickChannelId };
  if (typeof globalThis !== 'undefined') globalThis.YTCS_CHANNEL = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
