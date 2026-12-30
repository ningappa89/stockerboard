/* Progressive presentation enhancements. No financial or signal calculations. */
(function (root) {
    'use strict';
    const paths = {
        search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4 4"/>',
        trend: '<path d="m3 17 6-6 4 4 8-10M15 5h6v6"/>',
        target: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/>',
        grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
        journal: '<rect x="5" y="3" width="15" height="18" rx="2"/><path d="M9 3v18m4-12h4m-4 4h4"/>',
        star: '<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9Z"/>',
        sliders: '<path d="M4 7h5m4 0h7M4 17h9m4 0h3"/><circle cx="11" cy="7" r="2"/><circle cx="15" cy="17" r="2"/>',
        more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
    };
    function icon(name) {
        const span = document.createElement('span');
        span.innerHTML = `<svg class="pro-inline-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] || paths.trend}</svg>`;
        return span.firstElementChild;
    }
    function cleanLeadingIcon(node) {
        for (const text of node.childNodes) {
            if (text.nodeType !== 3 || !text.textContent.trim()) continue;
            text.textContent = text.textContent.replace(/^[\s\uFE0F\u200d\p{Extended_Pictographic}]+/u, '');
            break;
        }
    }
    function decorateNavigation() {
        const kinds = { tabBtnScreener: 'search', tabBtnBreakouts: 'trend', tabBtnConsolidations: 'target', tabBtnSectors: 'grid', tabBtnJournal: 'journal', tabBtnWatchlist: 'star' };
        document.querySelectorAll('#intermediateTerminal .tab-btn').forEach(button => {
            if (button.dataset.premiumIcon) return;
            button.dataset.premiumIcon = '1';
            cleanLeadingIcon(button);
            button.prepend(icon(kinds[button.id] || 'trend'));
        });
        const search = document.querySelector('#intermediateTerminal .search-icon');
        if (search && !search.querySelector('svg')) search.replaceChildren(icon('search'));
        document.querySelectorAll('#tab-sectors .sector-view-btn, #tab-sectors .metric-btn').forEach(cleanLeadingIcon);
        document.querySelectorAll('#intermediateTerminal .table-title').forEach(cleanLeadingIcon);
        const summary = document.querySelector('#screenAdvanced > summary');
        if (summary && !summary.dataset.premiumLabel) {
            summary.dataset.premiumLabel = '1';
            summary.replaceChildren(icon('sliders'), document.createTextNode('Filters'));
        }
        const sector = document.getElementById('screenerSectorSelect');
        if (sector) sector.setAttribute('aria-label', 'Filter by sector');
    }
    function decorateRows() {
        if (document.documentElement.dataset.uiMode !== 'pro') return;
        const watched = new Set(typeof root.getWatchlist === 'function' ? root.getWatchlist() : []);
        document.querySelectorAll('#screenerTable tbody tr[data-sym]').forEach(row => {
            const symbol = row.dataset.sym;
            const star = row.querySelector('.star-btn');
            if (star) {
                const saved = watched.has(symbol);
                star.textContent = saved ? '★' : '☆';
                star.setAttribute('aria-pressed', String(saved));
                star.setAttribute('aria-label', `${saved ? 'Remove' : 'Add'} ${symbol} ${saved ? 'from' : 'to'} watchlist`);
            }
            const cell = row.querySelector('td[data-field="company"]');
            if (!cell || cell.querySelector('.pro-company-link')) return;
            const link = document.createElement('a');
            link.className = 'pro-company-link';
            const url = new URL(root.location.href);
            url.hash = 'stock/' + encodeURIComponent(symbol);
            link.href = url.pathname + url.search + url.hash;
            link.addEventListener('click', event => {
                event.stopPropagation();
                if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
                event.preventDefault();
                root.openStockDrawer(symbol);
            });
            while (cell.firstChild) link.append(cell.firstChild);
            cell.append(link);
            // The native link replaces an extra sequential keyboard stop on the row.
            row.tabIndex = -1;
        });
    }
    function decorateHeatmap() {
        const panel = document.getElementById('tab-sectors');
        if (!panel) return;
        const legend = document.getElementById('heatmapLegendBar');
        if (legend && !panel.querySelector('.pro-heatmap-method')) {
            const details = document.createElement('details');
            details.className = 'pro-heatmap-method';
            const summary = document.createElement('summary');
            summary.textContent = 'Coverage & calculation details';
            details.append(summary);
            const note = document.querySelector('.sector-breadth-pills > :last-child');
            if (note && !note.classList.contains('sector-breadth-pill')) details.append(note);
            panel.querySelector('.table-card').append(details);
            details.append(legend);
            const definitions = document.createElement('p');
            definitions.textContent = 'Sector returns are medians of available 5-session stock returns in this snapshot. Strong gain: above 1.5%; slight gain: above 0% to 1.5%; flat / decline: 0% or below. These are current return bands, not evidence of improving momentum. Tiles show up to 6 leading stocks per sector. Uncertified history remains unavailable.';
            details.append(definitions);
        }
        for (const [selector, label] of [['.pill-leading', 'Strong gain'], ['.pill-improving', 'Slight gain'], ['.pill-lagging', 'Flat / decline']]) {
            const pill = panel.querySelector(selector);
            if (pill) pill.textContent = `${label} · ${pill.textContent.match(/\d+/)?.[0] || '0'}`;
        }
        panel.querySelectorAll('.sector-card').forEach(card => {
            const label = Array.from(card.querySelectorAll('span')).find(node => /^(Leading|Improving|Lagging)$/.test(node.textContent.trim()));
            if (label) label.textContent = { Leading: 'Strong gain', Improving: 'Slight gain', Lagging: 'Flat / decline' }[label.textContent.trim()];
        });
        panel.querySelectorAll('.treemap-group-header, .barometer-row, .sector-card').forEach(control => {
            control.tabIndex = 0;
            control.setAttribute('role', 'button');
            control.setAttribute('aria-label', control.title || 'Explore sector');
            control.addEventListener('keydown', event => {
                if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); control.click(); }
            });
        });
        panel.querySelectorAll('.treemap-stock-tile').forEach(tile => {
            const name = tile.querySelector('.tile-sub-name');
            if (name && tile.dataset.name) name.textContent = tile.dataset.name;
        });
        panel.querySelectorAll('.group-count').forEach(count => {
            count.textContent = count.textContent.replace('scrips · top performers', 'stocks');
        });
        if (root.matchMedia('(max-width: 768px)').matches) root.StockerboardPro?.setSectorView('barometer');
    }
    function decorateEmptyStates() {
        for (const [id, title, message] of [
            ['watchlistEmptyState', 'Build your research shortlist', 'Save companies with the star button, then compare and revisit them here.'],
            ['journalEmptyState', 'Record your first research setup', 'Open a company and choose Log setup. Your journal stays in this browser.'],
        ]) {
            const empty = document.getElementById(id);
            if (!empty || empty.dataset.premiumEmpty) continue;
            empty.dataset.premiumEmpty = '1';
            empty.classList.add('pro-empty-state');
            const heading = document.createElement('h3'); heading.textContent = title;
            const description = document.createElement('p'); description.textContent = message;
            const action = document.createElement('button'); action.type = 'button'; action.className = 'pro-empty-action'; action.textContent = 'Explore companies';
            action.onclick = () => { root.showProGroup('market'); document.getElementById('tableSearch')?.focus(); };
            empty.replaceChildren(heading, description, action);
        }
        document.querySelectorAll('#tab-journal span').forEach(node => {
            if (node.textContent.includes('ZERO-SERVER')) node.textContent = 'Saved in this browser';
        });
    }
    let actions, group, toolbar;
    let disclosures;
    function syncDisclosures() {
        const box = document.querySelector('.compliance-box');
        if (!box) return;
        if (document.documentElement.dataset.uiMode === 'pro') {
            if (!disclosures) {
                disclosures = document.createElement('details');
                disclosures.className = 'pro-disclosures';
                const summary = document.createElement('summary');
                summary.textContent = 'Research information & disclosures';
                disclosures.append(summary);
            }
            if (!disclosures.isConnected) { box.before(disclosures); disclosures.append(box); }
        } else if (disclosures?.isConnected) {
            disclosures.replaceWith(box);
        }
    }
    function positionActions() {
        if (!actions || !group || !toolbar) return;
        if (root.matchMedia('(max-width: 768px)').matches) {
            if (group.parentElement !== actions) actions.append(group);
        } else {
            actions.open = false;
            if (group.parentElement !== toolbar) toolbar.insertBefore(group, actions);
        }
    }
    function syncContext() {
        const terminal = document.getElementById('intermediateTerminal');
        const bottom = terminal?.querySelector('.filter-row-bottom');
        const sort = document.getElementById('investorSort');
        if (bottom && sort && sort.parentElement !== bottom) bottom.append(sort);
        const tab = terminal?.querySelector('.tab-content.active');
        const symbols = root.StockerboardPro?.symbols() || [];
        const collectionViews = ['tab-screener', 'tab-breakouts', 'tab-consolidations', 'tab-fundamentals', 'tab-actions', 'tab-stockme-analysis', 'tab-watchlist', 'tab-journal'];
        const growthOwnsControls = tab?.id === 'tab-growth-leaders'
            && (document.getElementById('growth-leaders-release') || tab.querySelector('.gl-load-error'));
        if (toolbar && tab) toolbar.style.display = !growthOwnsControls && collectionViews.includes(tab.id) ? '' : 'none';
        const copy = document.getElementById('btnProCopyTV');
        const csv = document.getElementById('btnProExportCSV');
        if (copy) copy.disabled = !symbols.length;
        if (csv) csv.disabled = !symbols.length;
        const toggle = document.getElementById('proOverviewToggle');
        if (toggle) {
            const expanded = toggle.getAttribute('aria-expanded') === 'true';
            const label = expanded ? 'Hide summary' : 'Market summary';
            if (toggle.textContent !== label) toggle.textContent = label;
            toggle.setAttribute('aria-label', expanded ? 'Hide market summary' : 'Show market summary');
        }
        const explorerActive = Boolean(tab && tab.id === 'tab-full-explorer');
        terminal?.classList.toggle('is-explorer-active', explorerActive);
        decorateRows();
    }
    function wrap(owner, name, after) {
        const original = owner?.[name];
        if (typeof original !== 'function' || original.__premiumWrapped) return;
        const wrapped = function () {
            const value = original.apply(this, arguments);
            after();
            return value;
        };
        wrapped.__premiumWrapped = true;
        owner[name] = wrapped;
    }
    function initMobileSiteMenu() {
        const topNav = document.querySelector('.top-nav');
        if (!topNav || topNav.querySelector('.pro-mobile-site-menu')) return;
        const inner = topNav.querySelector('.nav-inner, .top-nav-inner') || topNav;
        const brand = inner.querySelector('.brand-unit');
        if (!brand) return;
        const menu = document.createElement('details');
        menu.className = 'pro-mobile-site-menu';
        const summary = document.createElement('summary');
        summary.setAttribute('aria-label', 'Site menu');
        summary.title = 'Menu';
        summary.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16"/></svg>';
        const pop = document.createElement('div');
        pop.className = 'pro-mobile-site-popover';
        pop.setAttribute('role', 'menu');
        inner.querySelectorAll('.header-nav-links a').forEach(link => {
            const a = document.createElement('a');
            a.href = link.getAttribute('href') || '#';
            a.textContent = link.textContent.trim();
            a.setAttribute('role', 'menuitem');
            if (link.hasAttribute('aria-current')) a.setAttribute('aria-current', link.getAttribute('aria-current'));
            pop.append(a);
        });
        const modeRow = document.createElement('div');
        modeRow.className = 'pro-mobile-site-row';
        for (const [id, label] of [['btnModeFresher', 'Fresher'], ['btnModePro', 'Pro']]) {
            const src = document.getElementById(id);
            if (!src) continue;
            const b = document.createElement('button');
            b.type = 'button';
            b.textContent = label;
            b.setAttribute('role', 'menuitem');
            b.addEventListener('click', () => { menu.open = false; src.click(); });
            modeRow.append(b);
        }
        const themeBtn = document.createElement('button');
        themeBtn.type = 'button';
        themeBtn.className = 'pro-mobile-site-theme';
        themeBtn.setAttribute('role', 'menuitem');
        const syncThemeLabel = () => {
            const dark = document.documentElement.dataset.theme === 'dark';
            themeBtn.textContent = dark ? 'Switch to light theme' : 'Switch to dark theme';
        };
        syncThemeLabel();
        themeBtn.addEventListener('click', () => {
            menu.open = false;
            document.getElementById('themeToggleBtn')?.click();
            syncThemeLabel();
        });
        new MutationObserver(syncThemeLabel).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
        pop.append(modeRow, themeBtn);
        menu.append(summary, pop);
        brand.before(menu);
        document.addEventListener('click', e => { if (menu.open && !menu.contains(e.target)) menu.open = false; });
        document.addEventListener('keydown', e => {
            if (e.key === 'Escape' && menu.open) { e.preventDefault(); menu.open = false; summary.focus(); }
        });
    }
    function init() {
        const terminal = document.getElementById('intermediateTerminal');
        if (!terminal || terminal.dataset.premiumReady) return;
        terminal.dataset.premiumReady = '1';
        initMobileSiteMenu();
        decorateNavigation(); decorateRows(); decorateHeatmap(); decorateEmptyStates();
        syncDisclosures();
        new MutationObserver(syncDisclosures).observe(document.documentElement, { attributes: true, attributeFilter: ['data-ui-mode'] });
        toolbar = terminal.querySelector('.action-toolbar'); group = toolbar?.querySelector('.toolbar-group');
        if (toolbar && group) {
            actions = document.createElement('details'); actions.className = 'pro-mobile-actions';
            const summary = document.createElement('summary'); summary.setAttribute('aria-label', 'List actions'); summary.title = 'List actions'; summary.append(icon('more'));
            actions.append(summary); toolbar.append(actions); positionActions();
            actions.addEventListener('click', event => { if (event.target.closest('button')) actions.open = false; });
            document.addEventListener('click', event => { if (actions.open && !actions.contains(event.target)) actions.open = false; });
            document.addEventListener('keydown', event => {
                if (event.key === 'Escape' && actions.open) { event.preventDefault(); event.stopImmediatePropagation(); actions.open = false; summary.focus(); }
            }, true);
            root.matchMedia('(max-width: 768px)').addEventListener('change', positionActions);
        }
        wrap(root, 'renderScreenerPage', syncContext);
        wrap(root, 'updateWatchlistUI', decorateRows);
        wrap(root.StockerboardPro, 'syncToolbar', syncContext);
        const toggle = document.getElementById('proOverviewToggle');
        if (toggle) new MutationObserver(syncContext).observe(toggle, { attributes: true, attributeFilter: ['aria-expanded'] });
        syncContext();
    }
    root.StockerboardProWorkspace = { init, decorateRows };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
}(window));
