const ThemePreset = (() => {
  const allowed = ['youtube', 'cinema', 'ice'];
  const normalize = (value) => allowed.includes(value) ? value : 'youtube';
  const apply = (value, root, storage) => {
    const theme = normalize(value);
    root.dataset.theme = theme;
    try { storage.setItem('ytcs_theme_preset', theme); } catch {}
    return theme;
  };
  if (typeof document !== 'undefined') {
    let saved;
    try { saved = localStorage.getItem('ytcs_theme_preset'); } catch {}
    apply(saved, document.documentElement, { setItem() {} });
  }
  return { normalize, apply };
})();
if (typeof module !== 'undefined') module.exports = ThemePreset;
