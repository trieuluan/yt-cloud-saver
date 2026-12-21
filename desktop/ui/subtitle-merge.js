// Merge versioned snapshots without mutating the current player state.
const SubtitleMerge = (() => {
  function applyBundle(current, next) {
    if (!next || !Array.isArray(next.cues)) return current;
    if (current && Number.isSafeInteger(current.rev) &&
        (!Number.isSafeInteger(next.rev) || next.rev <= current.rev)) return current;
    if (!current || !Array.isArray(current.cues)) return next;
    if (current.sourceFp && next.sourceFp && current.sourceFp !== next.sourceFp) return next;
    const old = new Map(current.cues.filter(cue => cue.id != null).map(cue => [cue.id, cue]));
    const seen = new Set();
    const cues = next.cues.map(cue => {
      if (cue.id != null) seen.add(cue.id);
      const previous = cue.id == null ? null : old.get(cue.id);
      return previous && JSON.stringify(previous) === JSON.stringify(cue) ? previous : cue;
    });
    // Legacy cues have no stable identity; only merge partial snapshots with IDs.
    if (next.cues.every(cue => cue.id != null)) {
      cues.push(...current.cues.filter(cue => cue.id != null && !seen.has(cue.id)));
      cues.sort((a, b) => (a.startMs ?? 0) - (b.startMs ?? 0));
    }
    return { ...next, cues };
  }
  return { applyBundle };
})();

if (typeof module !== 'undefined') module.exports = SubtitleMerge;
