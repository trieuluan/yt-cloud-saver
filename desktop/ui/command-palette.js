const CommandPalette = (() => {
  const normalize = (value) => String(value || '').toLocaleLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd');
  const score = (text, query) => {
    const value = normalize(text);
    if (!query) return 1;
    const position = value.indexOf(query);
    if (position >= 0) return 1000 - position;
    let index = 0;
    for (const char of value) if (char === query[index]) index += 1;
    return index === query.length ? 100 : 0;
  };
  const search = (entries, query) => {
    const normalized = normalize(query.trim());
    return entries.map((entry, index) => ({ entry, index, score: Math.max(score(entry.title, normalized), score(entry.detail, normalized) * 0.8) }))
      .filter((result) => result.score > 0)
      .sort((first, second) => second.score - first.score || first.index - second.index)
      .map((result) => result.entry);
  };
  const create = ({ trigger, getEntries, onSelect, loadCues }) => {
    const overlay = document.createElement('div');
    overlay.className = 'command-overlay';
    overlay.hidden = true;
    overlay.innerHTML = '<section class="command-dialog" role="dialog" aria-modal="true" aria-label="Tìm kiếm toàn bộ"><input class="command-input" type="search" placeholder="Tìm video, playlist, kênh hoặc câu thoại…" aria-label="Tìm kiếm" aria-controls="commandResults" aria-autocomplete="list" role="combobox" aria-expanded="true"><div id="commandResults" class="command-results" role="listbox"></div><div class="command-footer">↑↓ Di chuyển · Enter Mở · Esc Đóng</div></section>';
    document.body.appendChild(overlay);
    const input = overlay.querySelector('input');
    const list = overlay.querySelector('.command-results');
    let results = [];
    let selected = 0;
    let previousFocus = null;
    let sequence = 0;
    let cueEntries = [];
    const render = () => {
      results = search([...getEntries(), ...cueEntries], input.value).slice(0, 100);
      selected = Math.min(selected, Math.max(results.length - 1, 0));
      list.replaceChildren();
      if (!results.length) {
        const empty = document.createElement('div');
        empty.className = 'command-empty';
        empty.textContent = 'Không tìm thấy kết quả.';
        list.appendChild(empty);
      }
      results.forEach((result, index) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'command-result';
        button.id = `command-result-${index}`;
        button.setAttribute('role', 'option');
        button.setAttribute('aria-selected', String(index === selected));
        const text = document.createElement('span');
        text.textContent = result.title;
        const detail = document.createElement('small');
        detail.textContent = result.detail || '';
        text.appendChild(detail);
        const type = document.createElement('span');
        type.className = 'command-result-type';
        type.textContent = result.label;
        button.append(text, type);
        button.addEventListener('click', () => choose(index));
        list.appendChild(button);
      });
      if (results.length) input.setAttribute('aria-activedescendant', `command-result-${selected}`);
      else input.removeAttribute('aria-activedescendant');
    };
    const close = () => { overlay.hidden = true; sequence += 1; previousFocus?.focus(); };
    const choose = (index) => { const result = results[index]; if (result) { close(); onSelect(result); } };
    const open = () => {
      if (!overlay.hidden) return;
      previousFocus = document.activeElement === document.body ? trigger : document.activeElement;
      overlay.hidden = false;
      input.value = '';
      selected = 0;
      cueEntries = [];
      render();
      input.focus();
      const current = ++sequence;
      loadCues((entries) => {
        if (current !== sequence) return false;
        cueEntries = entries;
        render();
        return true;
      }, () => current === sequence);
    };
    trigger.addEventListener('click', () => { open(); previousFocus = trigger; });
    overlay.addEventListener('click', (event) => { if (event.target === overlay) close(); });
    input.addEventListener('input', () => { selected = 0; render(); });
    document.addEventListener('keydown', (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); if (overlay.hidden) open(); else close(); return; }
      if (overlay.hidden) return;
      if (event.key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation(); close(); }
      else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        if (results.length) { selected = (selected + (event.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length; render(); list.children[selected]?.scrollIntoView({ block: 'nearest' }); }
      } else if (event.key === 'Enter') { event.preventDefault(); choose(selected); }
      else if (event.key === 'Tab') { event.preventDefault(); input.focus(); }
    }, true);
    return { open, close };
  };
  return { search, create };
})();
if (typeof module !== 'undefined') module.exports = CommandPalette;
