const AppIcons = (() => {
  const ICONS = {
    brandPlay: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 4.2a1 1 0 0 1 1.52-.85l9.4 5.8a1 1 0 0 1 0 1.7l-9.4 5.8a1 1 0 0 1-1.52-.85V4.2Z" fill="currentColor" fill-opacity="0.24"/></svg>',
    gallery: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="3" width="6.2" height="6.2" rx="1.5"/><rect x="11.3" y="3" width="6.2" height="6.2" rx="1.5"/><rect x="2.5" y="10.8" width="6.2" height="6.2" rx="1.5"/><rect x="11.3" y="10.8" width="6.2" height="6.2" rx="1.5"/></svg>',
    series: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 4.5h11M3 7.5h14"/><rect x="2.5" y="10" width="15" height="7" rx="1.8"/><path d="m9 12.1 2.8 1.4L9 14.9v-2.8Z" fill="currentColor"/></svg>',
    player: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.2" y="3.5" width="15.6" height="11" rx="2"/><path d="M6.5 17h7"/><path d="m8.6 7.1 3.8 1.9-3.8 1.9V7.1Z" fill="currentColor"/></svg>',
    import: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3v9m0 0-3.2-3.2M10 12l3.2-3.2"/><path d="M3.2 13.2v1.8a2 2 0 0 0 2 2h9.6a2 2 0 0 0 2-2v-1.8"/></svg>',
    activity: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 2.5 4.5 11h5l-1 6.5L15.5 9h-5l.5-6.5Z"/></svg>',
    settings: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.8 15.5h8.7a3.3 3.3 0 0 0 .4-6.58A4.8 4.8 0 0 0 5.6 7.6 3.8 3.8 0 0 0 5.8 15.5Z"/></svg>',
    ai: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m10 2.5 1.6 4.1 4.1 1.6-4.1 1.6L10 13.9 8.4 9.8 4.3 8.2l4.1-1.6L10 2.5Z"/><path d="m15.5 13 0.8 2 2 0.8-2 0.8-0.8 2-0.8-2-2-0.8 2-0.8 0.8-2Z"/></svg>',
    play: '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M4.5 3.2a.8.8 0 0 1 1.22-.68l7.2 4.8a.8.8 0 0 1 0 1.36l-7.2 4.8a.8.8 0 0 1-1.22-.68V3.2Z"/></svg>',
    plus: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M8 3.2v9.6M3.2 8h9.6"/></svg>',
    check: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m3.5 8.3 3 3 6-6.5"/></svg>',
    search: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" aria-hidden="true"><circle cx="7.2" cy="7.2" r="4.6"/><path d="m10.7 10.7 2.8 2.8"/></svg>',
    sync: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.2 5.2A5.5 5.5 0 0 0 3.4 4.5M2.8 2.5v2.6h2.6"/><path d="M2.8 10.8a5.5 5.5 0 0 0 9.8.7m.6 2v-2.6h-2.6"/></svg>',
    folder: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.2 4.4a1.4 1.4 0 0 1 1.4-1.4h2.7l1.4 1.5h4.7a1.4 1.4 0 0 1 1.4 1.4v5.7a1.4 1.4 0 0 1-1.4 1.4H3.6a1.4 1.4 0 0 1-1.4-1.4V4.4Z"/></svg>',
    laptop: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="3.2" width="11" height="7.5" rx="1.2"/><path d="M1.5 12.6h13"/></svg>',
    shuffle: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 4.5h2.7l6.1 7h2.2M13.5 4.5h-2.2l-1.6 1.9M2.5 11.5h2.7l1.6-1.9"/><path d="m12 3 1.8 1.5L12 6M12 10l1.8 1.5L12 13"/></svg>',
    repeat: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7V5.5A1.5 1.5 0 0 1 4.5 4h8"/><path d="m11 2.3 1.8 1.7L11 5.7"/><path d="M13 9v1.5a1.5 1.5 0 0 1-1.5 1.5h-8"/><path d="m5 13.7-1.8-1.7L5 10.3"/></svg>',
    grip: '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="5.8" cy="4" r="1.15"/><circle cx="10.2" cy="4" r="1.15"/><circle cx="5.8" cy="8" r="1.15"/><circle cx="10.2" cy="8" r="1.15"/><circle cx="5.8" cy="12" r="1.15"/><circle cx="10.2" cy="12" r="1.15"/></svg>',
    arrowLeft: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12.8 8H3.4m0 0 3.7-3.7M3.4 8l3.7 3.7"/></svg>',
    arrowUp: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 12.6V3.5m0 0L4.5 7M8 3.5 11.5 7"/></svg>',
    arrowDown: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3.4v9.1m0 0L4.5 9M8 12.5 11.5 9"/></svg>',
    edit: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11.2 2.6a1.5 1.5 0 0 1 2.1 2.1L5.8 12.2 2.8 13l.8-3 7.6-7.4Z"/></svg>',
    trash: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 4.4h10M6.2 4.4V3a.8.8 0 0 1 .8-.8h2a.8.8 0 0 1 .8.8v1.4M4.3 4.4l.6 8.4a1.2 1.2 0 0 0 1.2 1.1h3.8a1.2 1.2 0 0 0 1.2-1.1l.6-8.4"/></svg>',
    close: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" aria-hidden="true"><path d="m4.2 4.2 7.6 7.6m0-7.6-7.6 7.6"/></svg>',
    grid: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><rect x="2.3" y="2.3" width="4.6" height="4.6" rx="1"/><rect x="9.1" y="2.3" width="4.6" height="4.6" rx="1"/><rect x="2.3" y="9.1" width="4.6" height="4.6" rx="1"/><rect x="9.1" y="9.1" width="4.6" height="4.6" rx="1"/></svg>',
    list: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M5.5 4.2h8M5.5 8h8M5.5 11.8h8M2.6 4.2h.1M2.6 8h.1M2.6 11.8h.1"/></svg>',
    star: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="m8 2.3 1.75 3.55 3.92.57-2.83 2.76.67 3.9L8 11.24 4.49 13.08l.67-3.9L2.33 6.42l3.92-.57L8 2.3Z"/></svg>',
    ocr: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.55" aria-hidden="true"><path d="M2.5 5.5V3.5a1 1 0 0 1 1-1h2M10.5 2.5h2a1 1 0 0 1 1 1v2M13.5 10.5v2a1 1 0 0 1-1 1h-2M5.5 13.5h-2a1 1 0 0 1-1-1v-2"/><path d="M5 8h6M6 10.5h4"/></svg>',
    whisper: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M3 6.5v3M5.5 4.5v7M8 2.5v11M10.5 4.5v7M13 6.5v3"/></svg>',
    coffee: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 5.5h7.8v3.8a3.4 3.4 0 0 1-3.4 3.4H6.4A3.4 3.4 0 0 1 3 9.3V5.5Z"/><path d="M10.8 6.3h1.3a1.7 1.7 0 0 1 0 3.4h-1.3M3 14h8.5"/></svg>',
    shieldCheck: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.1 3.2 4v3.8c0 3.1 2.05 5.45 4.8 6.2 2.75-.75 4.8-3.1 4.8-6.2V4L8 2.1Z"/><path d="m5.8 8 1.5 1.5 3-3.1"/></svg>',
    upload: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 10.5V2.8m0 0L4.8 6M8 2.8 11.2 6"/><path d="M2.6 11.2v1.6a1.4 1.4 0 0 0 1.4 1.4h8a1.4 1.4 0 0 0 1.4-1.4v-1.6"/></svg>',
    download: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.8v7.7m0 0L4.8 7.3M8 10.5l3.2-3.2"/><path d="M2.6 11.2v1.6a1.4 1.4 0 0 0 1.4 1.4h8a1.4 1.4 0 0 0 1.4-1.4v-1.6"/></svg>',
    cloud: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.6 12.6h7a2.6 2.6 0 0 0 .3-5.18 3.8 3.8 0 0 0-7.27-1.02A3 3 0 0 0 4.6 12.6Z"/></svg>',
    mic: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.8" y="2.2" width="4.4" height="7" rx="2.2"/><path d="M3.4 7.6a4.6 4.6 0 0 0 9.2 0M8 12.2v1.8m-2.2 0h4.4"/></svg>',
    sparkles: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m8 2 1.3 3.3L12.6 6.6 9.3 7.9 8 11.2 6.7 7.9 3.4 6.6l3.3-1.3L8 2Z"/><path d="m12.5 10.5.6 1.5 1.5.6-1.5.6-.6 1.5-.6-1.5-1.5-.6 1.5-.6.6-1.5Z"/></svg>',
  };

  function svg(name, className = '') {
    const raw = ICONS[name] || '';
    if (!raw || !className) return raw;
    return raw.replace('<svg ', `<svg class="${className}" `);
  }

  return { ICONS, svg };
})();

if (typeof module !== 'undefined') module.exports = AppIcons;
