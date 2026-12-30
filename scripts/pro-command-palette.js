/* Global Cmd/Ctrl+K command palette for Stockerboard Pro (Item 8/9 UX 2.0).
 * Zero dependencies, strict DOM creation (no innerHTML), respects admin gating.
 */
(function (root) {
  'use strict';

  const SCREENS_KEY = 'stockerboard_studio_screens_v1';
  const BASKETS_KEY = 'stockerboard_studio_baskets_v1';

  function createEl(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function safeParseList(key) {
    try {
      const parsed = JSON.parse(root.localStorage?.getItem(key) || '[]');
      return Array.isArray(parsed) ? parsed : [];
    } catch (_e) {
      return [];
    }
  }

  /**
   * Pure ranking & admin-gating helper (exported for Node unit tests).
   * Lower score = higher priority. Exact symbol matches always rank first.
   */
  function rankItems(items, rawQuery, options = {}) {
    const hasAdmin = Boolean(options.hasAdminWorklist);
    const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 24;
    const query = String(rawQuery || '').trim().toLowerCase();
    const visible = (Array.isArray(items) ? items : []).filter(item => item && (!item.adminOnly || hasAdmin));

    if (!query) {
      return visible
        .filter(item => item.kind !== 'stock')
        .concat(visible.filter(item => item.kind === 'stock').slice(0, 6))
        .slice(0, limit);
    }

    const scored = [];
    for (const item of visible) {
      const sym = String(item.symbol || '').toLowerCase();
      const title = String(item.title || '').toLowerCase();
      const meta = String(item.keywords || item.meta || '').toLowerCase();
      let score = Infinity;
      if (sym && sym === query) score = 0;
      else if (sym && sym.startsWith(query)) score = 1;
      else if (title.startsWith(query)) score = 2;
      else if (sym && sym.includes(query)) score = 3;
      else if (title.includes(query)) score = 4;
      else if (meta.includes(query)) score = 5;
      else continue;
      // Tie-break: actions/nav/screens slightly ahead of raw stocks on non-exact text matches
      const kindTie = item.kind === 'stock' ? 0.2 : 0;
      scored.push({ item, score: score + kindTie });
    }
    scored.sort((a, b) => a.score - b.score || String(a.item.title || '').localeCompare(String(b.item.title || '')));
    return scored.slice(0, limit).map(entry => entry.item);
  }

  function clickTab(id) {
    const btn = document.getElementById(id) || document.querySelector(`[data-target="${id}"], [aria-controls="${id}"]`);
    if (btn && typeof btn.click === 'function') {
      btn.click();
      return true;
    }
    if (typeof root.switchTab === 'function') {
      root.switchTab(id);
      return true;
    }
    return false;
  }

  function buildCatalog() {
    const shell = root.StockerboardExplorerShell;
    const hasAdmin = Boolean(
      shell?.hasAdminWorklist
      ?? (typeof document !== 'undefined' && document.querySelector('meta[name="stockme-admin-institutional-worklist"]')?.content === 'enabled'),
    );
    const items = [];

    // Navigation
    items.push(
      {
        kind: 'nav',
        title: 'Market Explorer',
        meta: 'Tab · Screener',
        keywords: 'explore screen table universe filter',
        run: () => (shell?.openExplorer ? shell.openExplorer() : clickTab('tab-full-explorer')),
      },
      {
        kind: 'nav',
        title: 'Research Studio',
        meta: 'Tab · Charts & Queries',
        keywords: 'studio compare overlay split ratio query ast',
        run: () => (shell?.openStudio ? shell.openStudio() : clickTab('tab-research-studio')),
      },
      {
        kind: 'nav',
        title: 'Growth Leaders',
        meta: 'Tab · Growth',
        keywords: 'growth leaders stage 2 earnings',
        run: () => clickTab('tab-growth-leaders'),
      },
      {
        kind: 'nav',
        title: 'StockerBoard Analysis',
        meta: 'Tab · Score',
        keywords: 'analysis score 52 week high',
        run: () => clickTab('tab-stockme-analysis'),
      },
    );

    // Quick Actions
    items.push({
      kind: 'action',
      title: 'Apply Weekly screen',
      meta: 'Action · Swing',
      keywords: 'weekly swing momentum liquidity',
      run: () => shell?.applySwingById?.('weekly'),
    });
    if (hasAdmin) {
      items.push(
        {
          kind: 'action',
          adminOnly: true,
          title: 'Apply Monthly · Admin screen',
          meta: 'Admin · Price trend',
          keywords: 'monthly admin swing trend',
          run: () => shell?.applySwingById?.('monthly_price'),
        },
        {
          kind: 'action',
          adminOnly: true,
          title: 'Apply Quarterly · Admin screen',
          meta: 'Admin · RS & trend',
          keywords: 'quarterly admin swing rs nifty 500',
          run: () => shell?.applySwingById?.('quarterly_rs'),
        },
      );
    }
    const records = Array.isArray(shell?.getRecords?.()) ? shell.getRecords() : [];
    const symSet = new Set(records.map(r => r.symbol));
    if (symSet.has('TCS') && symSet.has('INFY')) {
      items.push({
        kind: 'action',
        title: 'Compare TCS vs INFY',
        meta: 'Action · Studio',
        keywords: 'compare tcs infy peers studio',
        run: () => shell?.compareSymbols?.(['TCS', 'INFY']),
      });
    }
    items.push(
      {
        kind: 'action',
        title: 'Toggle compact table density',
        meta: 'Action · View',
        keywords: 'density compact comfortable rows',
        run: () => shell?.toggleDensity?.(),
      },
      {
        kind: 'action',
        title: 'Toggle Dark / Light theme',
        meta: 'Action · Appearance',
        keywords: 'dark light theme mode appearance',
        run: () => {
          const toggle = document.getElementById('themeToggleBtn') || document.querySelector('.theme-toggle-btn');
          if (toggle) toggle.click();
          else {
            const cur = document.documentElement.getAttribute('data-theme') || 'light';
            const next = cur === 'dark' ? 'light' : 'dark';
            document.documentElement.setAttribute('data-theme', next);
            try { root.localStorage?.setItem('stockerboard_theme', next); } catch (_e) { /* noop */ }
          }
        },
      },
    );

    // Saved Screens
    for (const s of safeParseList(SCREENS_KEY)) {
      if (!s || typeof s.name !== 'string' || typeof s.query !== 'string') continue;
      items.push({
        kind: 'screen',
        title: s.name,
        meta: 'Saved screen',
        keywords: `saved screen ${s.query}`,
        run: () => {
          shell?.openStudio?.();
          const area = document.querySelector('#tab-research-studio [data-rule]');
          if (area) {
            area.value = s.query;
            area.dispatchEvent(new Event('input', { bubbles: true }));
            area.closest('form')?.requestSubmit();
            shell?.openExplorer?.();
          }
        },
      });
    }

    // Saved Peer Baskets
    for (const b of safeParseList(BASKETS_KEY)) {
      if (!b || typeof b.name !== 'string' || !Array.isArray(b.syms) || b.syms.length < 2) continue;
      items.push({
        kind: 'basket',
        title: b.name,
        meta: `Peer basket · ${b.syms.join(', ')}`,
        keywords: `basket compare ${b.syms.join(' ')}`,
        run: () => shell?.compareSymbols?.(b.syms),
      });
    }

    // Equities from loaded Explorer snapshot
    for (const r of records) {
      if (!r || !r.symbol) continue;
      items.push({
        kind: 'stock',
        symbol: r.symbol,
        title: r.symbol,
        meta: `${r.name || r.symbol}${r.sector ? ` · ${r.sector}` : ''}`,
        keywords: `${r.symbol} ${r.name || ''} ${r.sector || ''}`,
        run: () => shell?.inspectSymbol?.(r.symbol),
      });
    }

    return { items, hasAdmin };
  }

  function initPalette() {
    if (typeof document === 'undefined') return null;
    let backdrop = null;
    let input = null;
    let listEl = null;
    let activeIdx = 0;
    let currentItems = [];
    let openerFocus = null;

    function ensureDom() {
      if (backdrop) return;
      backdrop = createEl('div', 'sb-palette-backdrop');
      backdrop.hidden = true;
      backdrop.setAttribute('role', 'dialog');
      backdrop.setAttribute('aria-modal', 'true');
      backdrop.setAttribute('aria-label', 'Command palette');

      const box = createEl('div', 'sb-palette');
      input = createEl('input', 'sb-palette-input');
      input.type = 'search';
      input.setAttribute('aria-label', 'Search commands and companies');
      input.setAttribute('role', 'combobox');
      input.setAttribute('aria-expanded', 'true');
      input.setAttribute('aria-controls', 'sb-palette-options');
      input.placeholder = 'Jump to stock, screen, basket, or action…';
      input.autocomplete = 'off';
      input.spellcheck = false;

      listEl = createEl('ul', 'sb-palette-list');
      listEl.setAttribute('role', 'listbox');
      listEl.id = 'sb-palette-options';

      box.append(input, listEl);
      backdrop.append(box);
      document.body.append(backdrop);

      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) close();
      });
      input.addEventListener('input', () => renderList());
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          close();
        } else if (e.key === 'ArrowDown') {
          e.preventDefault();
          if (currentItems.length) {
            activeIdx = (activeIdx + 1) % currentItems.length;
            syncActive();
          }
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          if (currentItems.length) {
            activeIdx = (activeIdx - 1 + currentItems.length) % currentItems.length;
            syncActive();
          }
        } else if (e.key === 'Enter') {
          e.preventDefault();
          const chosen = currentItems[activeIdx];
          if (chosen && typeof chosen.run === 'function') {
            close();
            chosen.run();
          }
        }
      });
    }

    function syncActive() {
      input.setAttribute('aria-activedescendant', 'sb-command-' + activeIdx);
      const nodes = listEl.querySelectorAll('.sb-palette-item');
      nodes.forEach((node, i) => {
        const active = i === activeIdx;
        node.classList.toggle('is-active', active);
        node.setAttribute('aria-selected', String(active));
        if (active && typeof node.scrollIntoView === 'function') {
          node.scrollIntoView({ block: 'nearest' });
        }
      });
    }

    function renderList() {
      const { items, hasAdmin } = buildCatalog();
      currentItems = rankItems(items, input.value, { hasAdminWorklist: hasAdmin, limit: 24 });
      activeIdx = 0;
      if (currentItems.length) input.setAttribute('aria-activedescendant', 'sb-command-0');
      else input.removeAttribute('aria-activedescendant');
      if (!currentItems.length) {
        listEl.replaceChildren(createEl('li', 'sb-palette-empty', 'No matching stocks, screens, or actions.'));
        return;
      }
      listEl.replaceChildren(...currentItems.map((item, i) => {
        const li = createEl('li', `sb-palette-item${i === 0 ? ' is-active' : ''}`);
        li.setAttribute('role', 'option');
        li.id = 'sb-command-' + i;
        li.setAttribute('aria-selected', String(i === 0));
        const strong = createEl('strong', '', item.title);
        const span = createEl('span', '', item.meta || '');
        li.append(strong, span);
        li.addEventListener('mouseenter', () => { activeIdx = i; syncActive(); });
        li.addEventListener('click', () => {
          close();
          if (typeof item.run === 'function') item.run();
        });
        return li;
      }));
    }

    function open() {
      ensureDom();
      openerFocus = document.activeElement;
      backdrop.hidden = false;
      input.value = '';
      renderList();
      input.focus();
    }

    function close() {
      if (!backdrop || backdrop.hidden) return;
      backdrop.hidden = true;
      if (openerFocus && typeof openerFocus.focus === 'function') {
        try { openerFocus.focus(); } catch (_e) { /* noop */ }
      }
      openerFocus = null;
    }

    document.addEventListener('keydown', (e) => {
      if (backdrop && !backdrop.hidden && (e.key === 'Escape' || e.key === 'Tab')) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (e.key === 'Escape') close();
        else input.focus();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && String(e.key || '').toLowerCase() === 'k') {
        if (!document.querySelector('#tab-full-explorer.active, #tab-research-studio.active')) return;
        const active = document.activeElement;
        const isTyping = active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT' || active.isContentEditable);
        const otherDialogOpen = document.querySelector('.stock-drawer:not([hidden]), .sb-drawer:not([hidden]), .sb-filter-drawer:not([hidden]), [role="dialog"]:not([hidden]):not(.sb-palette-backdrop)');
        if ((!backdrop || backdrop.hidden) && (isTyping || otherDialogOpen)) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (backdrop && !backdrop.hidden) close();
        else open();
      }
    }, true);

    return { open, close, rankItems };
  }

  const api = initPalette() || { open: () => {}, close: () => {}, rankItems };
  root.StockerboardPalette = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { rankItems };
  }
})(typeof window !== 'undefined' ? window : globalThis);
