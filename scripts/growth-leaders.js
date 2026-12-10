/* Stockerboard Growth Leaders presentation layer. Zero frontend EPS/RS/extension calculations. */
(function (root) {
    'use strict';

    const STATUS_LABELS = Object.freeze({
        QUALIFIED: ['Met core growth rules', 'gl-badge-pass'],
        NOT_QUALIFIED: ['Below growth rules', 'gl-badge-fail'],
        INCOMPLETE: ['Insufficient data', 'gl-badge-incomplete'],
        REVIEW_REQUIRED: ['Review required', 'gl-badge-review'],
        BLOCKED_IDENTITY: ['Identity held', 'gl-badge-review'],
    });

    const SETUP_LABELS = Object.freeze({
        FORMING: ['Forming setup', 'gl-badge-neutral'],
        EARLY_ENTRY_PREVIEW: ['Early-entry preview', 'gl-badge-incomplete'],
        BREAKOUT_PRICE_ONLY: ['Price breakout only', 'gl-badge-incomplete'],
        CONFIRMED_IN_ZONE: ['Confirmed (in zone)', 'gl-badge-pass'],
        EXTENDED: ['Extended', 'gl-badge-review'],
        HISTORICAL: ['Historical breakout', 'gl-badge-neutral'],
        INVALIDATED: ['Invalidated', 'gl-badge-fail'],
        EXPIRED: ['Expired', 'gl-badge-neutral'],
        RESEARCH_PREVIEW: ['Research preview', 'gl-badge-incomplete'],
        UNAVAILABLE: ['No verified pattern', 'gl-badge-neutral'],
    });

    const CHECK_TITLES = Object.freeze({
        SECURITY_ELIGIBILITY: 'Canonical equity',
        TRADABILITY: 'Tradability (Close >= ₹10, Avg >= ₹1 Cr)',
        ELIGIBLE_DISCOVERY: 'Near 52W High (<= 5%)',
        C_CORE: 'Quarterly EPS YoY (>= 25%)',
        C_REVENUE_SUPPORT: 'Revenue YoY (>= 20% support)',
        A_CORE: '3Y Annual EPS CAGR (>= 25%)',
        L_CORE: '12M Relative Strength (>= 80th %ile)',
        INDUSTRY_CONTEXT: 'Industry Group Context',
        I_OWNERSHIP_EVIDENCE: 'Institutional Ownership Evidence',
        M_MARKET_CONTEXT: 'Market Condition',
    });

    function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined && text !== null) node.textContent = String(text);
        return node;
    }

    function companyHref(link, symbol) {
        link.href = '/stockerboard_company_overview.html?symbol=' + encodeURIComponent(symbol);
        Promise.resolve(root.StockerboardCompanyRoutes?.companyUrl(symbol)).then(href => {
            if (href) link.href = href;
        }).catch(() => {});
    }

    function fmtNum(v, digits = 2, suffix = '') {
        if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—';
        return Number(v).toLocaleString('en-IN', { minimumFractionDigits: digits, maximumFractionDigits: digits }) + suffix;
    }

    function fmtMoney(v) {
        if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—';
        return '₹' + Number(v).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }

    function badge(map, key, overrideLabel) {
        const [label, cls] = map[key] || [key || 'Unavailable', 'gl-badge-neutral'];
        return el('span', `gl-badge ${cls}`, overrideLabel || label);
    }

    function shardBucket(symbol) {
        const ch = String(symbol || '').slice(0, 1).toUpperCase();
        return /^[A-Z0-9]$/.test(ch) ? ch : '_';
    }

    async function fetchVerifiedJson(path, expectedSha) {
        const res = await fetch('/' + String(path).replace(/^\/+/, ''), { cache: 'no-store' });
        if (!res.ok) throw new Error('Growth Leaders release unavailable');
        const bytes = await res.arrayBuffer();
        if (!expectedSha || !root.crypto?.subtle) throw new Error('Growth Leaders integrity verification unavailable');
        if (expectedSha) {
            const digest = await root.crypto.subtle.digest('SHA-256', bytes);
            const hex = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
            if (hex !== expectedSha) throw new Error('Growth Leaders checksum mismatch');
        }
        return JSON.parse(new TextDecoder().decode(bytes));
    }

    const state = {
        index: null,
        candidatesPayload: null,
        shardCache: new Map(),
        activeView: 'qualified', // qualified | candidates | incomplete
        setupFilter: 'all',
        search: '',
        sortBy: 'default',
        expandedSymbol: null,
        returnContextBtn: null,
        page: 0,
        pageSize: 20,
    };

    function selectView(container, view) {
        state.activeView = view;
        state.page = 0;
        state.expandedSymbol = null;
        render(container);
        container.querySelector(`[data-gl-view="${view}"]`)?.focus({ preventScroll: true });
    }

    function reasonLabel(reason) {
        const labels = {
            OK: 'This rule is met.',
            CURRENT_PERIOD_NOT_CERTIFIED: 'The latest reporting period is not yet certified.',
            INSUFFICIENT_ANNUAL_HISTORY: 'Four comparable annual EPS periods are required.',
            NO_CERTIFIED_QUARTERLY_STATEMENTS: 'Certified quarterly earnings are unavailable.',
            REPORTING_SCHEDULE_UNVERIFIED: 'The company reporting cycle still needs verification.',
            OWNERSHIP_HISTORY_MISSING: 'Certified institutional ownership history is unavailable.',
            SOURCE_CONFLICT: 'Source values conflict and need review.',
        };
        return labels[reason] || String(reason || 'Evidence unavailable').toLowerCase().replaceAll('_', ' ').replace(/^./, ch => ch.toUpperCase());
    }

    function currentRows() {
        const payload = state.candidatesPayload;
        if (!payload) return [];
        let base = state.activeView === 'qualified'
            ? (payload.qualified || [])
            : (payload.candidates || []);
        if (state.activeView === 'incomplete') {
            base = payload.evidence_gaps || payload.incomplete || [];
        }
        if (state.setupFilter !== 'all') {
            base = base.filter(r => r.setup_status === state.setupFilter);
        }
        if (state.search) {
            const q = state.search.toLowerCase();
            base = base.filter(r =>
                String(r.symbol || '').toLowerCase().includes(q)
                || String(r.company_name || '').toLowerCase().includes(q)
                || String(r.sector || '').toLowerCase().includes(q)
            );
        }
        const rows = base.slice();
        if (state.sortBy === 'rs') {
            rows.sort((a, b) => (b.rs_percentile ?? -1) - (a.rs_percentile ?? -1) || a.symbol.localeCompare(b.symbol));
        } else if (state.sortBy === 'eps') {
            rows.sort((a, b) => (b.quarterly_eps_yoy_pct ?? -1e9) - (a.quarterly_eps_yoy_pct ?? -1e9) || a.symbol.localeCompare(b.symbol));
        } else if (state.sortBy === 'dist') {
            rows.sort((a, b) => (a.distance_from_high_pct ?? 999) - (b.distance_from_high_pct ?? 999) || a.symbol.localeCompare(b.symbol));
        }
        return rows;
    }

    async function loadDetailForSymbol(symbol) {
        const bucket = shardBucket(symbol);
        if (state.shardCache.has(bucket)) {
            return state.shardCache.get(bucket).companies?.[symbol] || null;
        }
        const meta = state.index?.detail_shards?.[bucket];
        if (!meta) return null;
        const shard = await fetchVerifiedJson(meta.path, meta.sha256);
        if (shard.release_id !== state.index.release_id || shard.market_session !== state.index.market_session) {
            throw new Error('Growth Leaders detail release mismatch');
        }
        state.shardCache.set(bucket, shard);
        return shard.companies?.[symbol] || null;
    }

    function openInPatterns(symbol, familySlug) {
        const slug = familySlug || 'vcp';
        const btn = document.querySelector(`[aria-controls="tab-${slug}"]`) || document.getElementById('tabBtnCupWithHandle');
        if (typeof root.switchTab === 'function' && btn) {
            if (typeof root.showProGroup === 'function') root.showProGroup('patterns', false);
            root.switchTab(`tab-${slug}`, btn);
        }
        Promise.resolve(root.StockerboardPatterns?.open?.(slug)).then(() => {
            const panel = document.querySelector(`[data-pattern-family="${slug}"]`);
            const input = panel?.querySelector('.pattern-search');
            if (input) {
                input.value = symbol;
                input.dispatchEvent(new Event('input', { bubbles: true }));
            }
        });
        showReturnPill();
    }

    function showReturnPill() {
        if (!state.returnContextBtn) {
            const btn = el('button', 'gl-btn gl-btn-primary gl-return-pill', '← Back to Growth Leaders');
            btn.type = 'button';
            btn.onclick = () => {
                btn.hidden = true;
                const growthBtn = document.getElementById('tabBtnGrowthLeaders');
                if (typeof root.showProGroup === 'function') root.showProGroup('growth', false);
                if (typeof root.switchTab === 'function' && growthBtn) root.switchTab('tab-growth-leaders', growthBtn);
            };
            document.body.append(btn);
            state.returnContextBtn = btn;
        }
        state.returnContextBtn.hidden = false;
    }

    function buildEvidenceView(detail, compactRow) {
        const wrap = el('div', 'gl-evidence-body');
        if (!detail) {
            wrap.append(el('p', '', 'Detailed rule evidence unavailable for this symbol.'));
            return wrap;
        }
        const grid = el('div', 'gl-checks-grid');
        const checks = detail.checks || {};
        for (const key of Object.keys(CHECK_TITLES)) {
            const c = checks[key];
            if (!c) continue;
            const card = el('div', 'gl-check-card');
            const head = el('header');
            head.append(el('strong', '', CHECK_TITLES[key]));
            const bClass = c.state === 'PASS' ? 'gl-badge-pass' : (c.state === 'FAIL' ? 'gl-badge-fail' : 'gl-badge-incomplete');
            head.append(el('span', `gl-badge ${bClass}`, c.state));
            const metaLines = [];
            if (c.actual_value !== null && c.actual_value !== undefined) {
                metaLines.push(`Value: ${c.actual_value}${c.unit === 'PERCENT' ? '%' : ''}` + (c.threshold_value !== undefined && c.threshold_value !== null ? ` (rule: ${c.threshold_value}${c.unit === 'PERCENT' ? '%' : ''})` : ''));
            }
            if (c.period_end) metaLines.push(`Period: ${c.period_end}${c.comparison_period_end ? ' vs ' + c.comparison_period_end : ''}`);
            if (c.scope || c.eps_basis) metaLines.push(`Scope/Basis: ${[c.scope, c.eps_basis].filter(Boolean).join(' · ')}`);
            if (c.required_periods) metaLines.push(`Periods: ${c.available_periods ?? 0}/${c.required_periods}`);
            if (c.known_at) metaLines.push(`Known by: ${c.known_at}`);
            if (c.detail) metaLines.push(c.detail);
            card.append(head, el('p', 'gl-check-reason', reasonLabel(c.reason)), el('div', 'gl-check-meta', metaLines.join(' · ')));
            if (c.fact_references?.length) {
                const evidence = el('details', 'gl-check-meta');
                evidence.append(el('summary', '', 'Statement evidence'));
                evidence.append(el('pre', '', JSON.stringify(c.fact_references, null, 2)));
                card.append(evidence);
            }
            grid.append(card);
        }
        wrap.append(grid);

        const actions = el('div', 'gl-filters');
        const companyLink = el('a', 'gl-btn', `Open ${compactRow.symbol} company research ↗`);
        companyHref(companyLink, compactRow.symbol);
        actions.append(companyLink);
        if (compactRow.primary_pattern_family) {
            const patBtn = el('button', 'gl-btn gl-btn-primary', `View ${compactRow.primary_pattern_family} chart in Patterns →`);
            patBtn.type = 'button';
            patBtn.onclick = () => openInPatterns(compactRow.symbol, compactRow.primary_pattern_family);
            actions.append(patBtn);
        }
        wrap.append(actions);
        return wrap;
    }

    function exportGrowthCSV(rows) {
        const header = ['Symbol', 'Company', 'Price', 'FromHighPct', 'QtrEpsYoYPct', 'Annual3YCagrPct', 'RSPercentile', 'ResearchStatus', 'SetupStatus'];
        const lines = [header.join(',')];
        for (const r of rows) {
            const vals = [
                r.symbol,
                `"${String(r.company_name || '').replace(/"/g, '""')}"`,
                r.close ?? '',
                r.distance_from_high_pct ?? '',
                r.quarterly_eps_yoy_pct ?? '',
                r.annual_eps_cagr_3y_pct ?? '',
                r.rs_percentile ?? '',
                STATUS_LABELS[r.growth_status]?.[0] || r.growth_status,
                r.setup_label || SETUP_LABELS[r.setup_status]?.[0] || r.setup_status,
            ];
            lines.push(vals.join(','));
        }
        const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `stockerboard_growth_leaders_${state.activeView}.csv`;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    function render(container) {
        const idx = state.index;
        const summary = idx.summary || {};
        const rows = currentRows();
        const pages = Math.max(1, Math.ceil(rows.length / state.pageSize));
        state.page = Math.min(state.page, pages - 1);
        const visibleRows = rows.slice(state.page * state.pageSize, (state.page + 1) * state.pageSize);

        const rootPanel = el('div', 'gl-panel');

        // Heading
        const heading = el('div', 'gl-heading');
        const left = el('div');
        left.append(
            el('span', 'gl-eyebrow', 'Evidence-based growth research'),
            el('h2', '', 'Growth Leaders'),
            el('p', '', 'Explore companies near their yearly highs, then review earnings growth, price strength and pattern evidence.')
        );
        const chips = el('div', 'gl-meta-chips');
        chips.append(
            el('span', 'gl-session', `As of ${summary.market_session}`),
            el('span', 'gl-chip', summary.market_context?.system_mode === 'UNKNOWN' ? 'Market context unavailable' : `Market: ${summary.market_context?.system_mode || 'Unavailable'}`),
            el('span', 'gl-chip gl-chip-preview', idx.feature_mode === 'preview' ? 'Research preview' : 'Research view')
        );
        heading.append(left, chips);
        rootPanel.append(heading);

        // Population & gap summary KPIs with explicit denominators
        const kpis = el('div', 'gl-kpis');
        const total = summary.canonical_assessed_count || 0;
        for (const [val, lbl, note] of [
            [summary.near_high_candidate_count ?? 0, 'Near yearly highs', `${Number(summary.eligible_count ?? 0).toLocaleString('en-IN')} eligible equities`],
            [summary.qualified_count ?? 0, 'Growth qualified', 'All required core rules met'],
            [summary.evidence_gap_count ?? ((summary.incomplete_count ?? 0) + (summary.review_required_count ?? 0)),
                summary.evidence_gap_count == null ? 'Incomplete or under review' : 'Evidence gaps',
                `Across ${Number(total).toLocaleString('en-IN')} companies assessed`],
            [summary.blocked_identity_count ?? 0, 'Identity held', 'Excluded until verified'],
        ]) {
            const box = el('div', 'gl-kpi');
            box.append(el('span', 'gl-kpi-label', lbl), el('strong', '', Number(val).toLocaleString('en-IN')), el('small', '', note));
            kpis.append(box);
        }
        rootPanel.append(kpis);
        if (summary.data_readiness && summary.data_readiness !== 'COMPLETE') {
            const notice = el('div', 'gl-coverage-note');
            notice.append(el('strong', '', 'Evidence coverage is incomplete.'), document.createTextNode(
                summary.evidence_gap_count == null
                    ? ' A company can fail a growth rule and still lack earnings evidence.'
                    : ` ${summary.candidate_evidence_gap_count} near-high candidates need evidence. This includes candidates that also failed a growth rule.`));
            rootPanel.append(notice);
        }

        // Method disclosure
        const method = el('details', 'stockme-method');
        method.append(el('summary', '', 'Methodology, limitations & coverage'));
        method.append(el('p', '', `${summary.method_label || 'CAN SLIM-inspired research'} · Policy ${idx.policy_version} · Release ${idx.release_id}`));
        method.append(el('p', '', `Core qualification requires: active canonical equity, close >= ₹10, 50-session mean value (raw close × raw volume) >= ₹1 Cr, within 5% of 365-day certified high, latest quarterly EPS YoY >= 25%, 3-year annual EPS CAGR >= 25% across 4 comparable annual periods, and 12M relative strength >= 80th percentile across the eligible cohort (n=${summary.rs_cohort?.cohort_size ?? 0}). Annual 4-year depth and universe institutional ownership are incomplete where missing; incomplete checks never qualify. Setup states preserve existing independent pattern-validation holds.`));
        rootPanel.append(method);

        // Subtabs + filters
        const controls = el('div', 'gl-controls');
        const subtabs = el('div', 'gl-subtabs');
        for (const [id, label] of [
            ['qualified', `Growth qualified (${(state.candidatesPayload?.qualified || []).length})`],
            ['candidates', `Near-high candidates (${(state.candidatesPayload?.candidates || []).length})`],
            ['incomplete', state.candidatesPayload?.evidence_gaps ? 'Evidence gaps' : 'Insufficient data'],
        ]) {
            const btn = el('button', 'gl-subtab', label);
            btn.type = 'button';
            btn.setAttribute('aria-pressed', String(state.activeView === id));
            btn.dataset.glView = id;
            btn.onclick = () => selectView(container, id);
            subtabs.append(btn);
        }

        const filters = el('div', 'gl-filters');
        const search = document.createElement('input');
        search.type = 'search';
        search.placeholder = 'Search symbol, company, sector...';
        search.value = state.search;
        search.setAttribute('aria-label', 'Search Growth Leaders');
        search.oninput = () => {
            const position = search.selectionStart;
            state.search = search.value;
            state.page = 0;
            render(container);
            const fresh = container.querySelector('input[type="search"]');
            fresh?.focus({ preventScroll: true });
            fresh?.setSelectionRange(position, position);
        };

        const setupSel = document.createElement('select');
        setupSel.setAttribute('aria-label', 'Filter by setup status');
        for (const [val, lbl] of [['all', 'All setup states'], ...Object.entries(SETUP_LABELS).map(([key, value]) => [key, value[0]])]) {
            setupSel.append(new Option(lbl, val));
        }
        setupSel.value = state.setupFilter;
        setupSel.onchange = () => { state.setupFilter = setupSel.value; state.page = 0; render(container); container.querySelector('[aria-label="Filter by setup status"]')?.focus(); };

        const sortSel = document.createElement('select');
        sortSel.setAttribute('aria-label', 'Sort Growth Leaders');
        for (const [val, lbl] of [
            ['default', 'Sort: Policy order'],
            ['rs', 'Sort: RS percentile ↓'],
            ['eps', 'Sort: Quarterly EPS YoY ↓'],
            ['dist', 'Sort: Nearest 52W high ↑'],
        ]) {
            sortSel.append(new Option(lbl, val));
        }
        sortSel.value = state.sortBy;
        sortSel.onchange = () => { state.sortBy = sortSel.value; state.page = 0; render(container); container.querySelector('[aria-label="Sort Growth Leaders"]')?.focus(); };

        const csvBtn = el('button', 'gl-btn', 'Export CSV');
        csvBtn.setAttribute('aria-label', `Export view CSV (${rows.length})`);
        csvBtn.type = 'button';
        csvBtn.disabled = rows.length === 0;
        csvBtn.onclick = () => exportGrowthCSV(rows);

        const copyBtn = el('button', 'gl-btn', 'Copy symbols');
        copyBtn.setAttribute('aria-label', `Copy symbols (${rows.length})`);
        copyBtn.type = 'button';
        copyBtn.disabled = rows.length === 0;
        copyBtn.onclick = async () => {
            try {
                await root.navigator.clipboard.writeText(rows.map(row => row.symbol).join(','));
                copyBtn.textContent = `Copied ${rows.length} symbols`;
            } catch (_) {
                copyBtn.textContent = 'Copy unavailable';
            }
        };

        filters.append(search, setupSel, sortSel);
        controls.append(subtabs, filters);
        rootPanel.append(controls);
        const results = el('div', 'gl-results-bar');
        const resultCount = el('p', 'gl-results-summary', rows.length ? `Showing ${state.page * state.pageSize + 1}–${Math.min((state.page + 1) * state.pageSize, rows.length)} of ${rows.length} companies` : 'No companies in this view');
        resultCount.tabIndex = -1;
        const exports = el('div', 'gl-export-actions');
        exports.append(copyBtn, csvBtn);
        results.append(resultCount, exports);
        rootPanel.append(results);

        // Empty state (strictly zero fallback to non-qualifiers)
        if (!rows.length) {
            const empty = el('div', 'gl-empty');
            empty.append(el('span', 'gl-empty-mark', '↗'), el('h3', '', state.activeView === 'qualified' ? 'No companies qualify yet' : 'No matching companies'));
            empty.append(el('p', '', state.activeView === 'qualified'
                ? 'Zero companies met all core growth rules in this session. Explore near-high candidates or inspect incomplete evidence to understand why.'
                : 'No companies match the active filters in this view.'));
            const action = el('button', 'gl-btn gl-btn-primary', state.activeView === 'qualified' ? 'Explore near-high candidates' : 'Clear filters');
            action.type = 'button';
            action.onclick = () => {
                if (state.activeView === 'qualified') selectView(container, 'candidates');
                else { state.search = ''; state.setupFilter = 'all'; state.page = 0; render(container); container.querySelector('input[type="search"]')?.focus(); }
            };
            empty.append(action);
            rootPanel.append(empty);
            container.replaceChildren(rootPanel);
            return;
        }

        // Desktop table (DTO-backed, expandable evidence row)
        const tableWrap = el('div', 'gl-table-wrap');
        const table = el('table', 'gl-table');
        table.innerHTML = '<thead><tr><th>Company</th><th class="col-right">Price</th><th class="col-right">From high</th><th class="col-right">Qtr EPS YoY</th><th class="col-right">RS %ile</th><th>Research status</th><th>Setup status</th></tr></thead>';
        const tbody = el('tbody');

        const mobileList = el('div', 'gl-mobile-cards');

        const toggleEvidence = async (r) => {
            state.expandedSymbol = state.expandedSymbol === r.symbol ? null : r.symbol;
            render(container);
            const controls = container.querySelectorAll(`[data-sym="${CSS.escape(r.symbol)}"] button`);
            Array.from(controls).find(button => button.getClientRects().length)?.focus({ preventScroll: true });
        };

        for (const r of visibleRows) {
            const tr = el('tr');
            tr.dataset.sym = r.symbol;
            const compTd = el('td');
            const link = el('a', 'stockme-company', r.company_name || r.symbol);
            companyHref(link, r.symbol);
            compTd.append(link, el('span', 'stockme-symbol', r.symbol));

            const expBtn = el('button', 'gl-btn', state.expandedSymbol === r.symbol ? 'Hide' : 'Evidence');
            expBtn.type = 'button';
            expBtn.setAttribute('aria-expanded', String(state.expandedSymbol === r.symbol));
            expBtn.onclick = () => toggleEvidence(r);
            compTd.append(expBtn);

            tr.append(
                compTd,
                el('td', 'col-right mono', fmtMoney(r.close)),
                el('td', 'col-right mono', fmtNum(r.distance_from_high_pct, 2, '%')),
                el('td', 'col-right mono', fmtNum(r.quarterly_eps_yoy_pct, 1, '%')),
                el('td', 'col-right mono', fmtNum(r.rs_percentile, 1)),
            );
            const gTd = el('td'); gTd.append(badge(STATUS_LABELS, r.growth_status));
            const sTd = el('td'); sTd.append(badge(SETUP_LABELS, r.setup_status, r.setup_label));
            tr.append(gTd, sTd);
            tbody.append(tr);

            // Mobile card using exact same DTO fields
            const card = el('article', 'gl-card');
            card.dataset.sym = r.symbol;
            const top = el('div', 'gl-card-top');
            const idBox = el('div');
            const mLink = el('a', 'stockme-company', r.company_name || r.symbol);
            companyHref(mLink, r.symbol);
            idBox.append(mLink, el('div', 'stockme-symbol', `${r.symbol} · ${fmtMoney(r.close)} (${fmtNum(r.distance_from_high_pct, 2, '%')} from high)`));
            top.append(idBox, badge(STATUS_LABELS, r.growth_status));
            const dl = el('dl', 'gl-card-metrics');
            for (const [k, v] of [
                ['Qtr EPS YoY', fmtNum(r.quarterly_eps_yoy_pct, 1, '%')],
                ['3Y EPS CAGR', fmtNum(r.annual_eps_cagr_3y_pct, 1, '%')],
                ['RS %ile', fmtNum(r.rs_percentile, 1)],
                ['Setup', r.setup_label || SETUP_LABELS[r.setup_status]?.[0] || r.setup_status],
            ]) {
                const wrap = el('div');
                wrap.append(el('dt', '', k), el('dd', '', v));
                dl.append(wrap);
            }
            const mBtn = el('button', 'gl-btn', state.expandedSymbol === r.symbol ? 'Hide evidence' : 'Inspect evidence');
            mBtn.type = 'button';
            mBtn.setAttribute('aria-expanded', String(state.expandedSymbol === r.symbol));
            mBtn.onclick = () => toggleEvidence(r);
            card.append(top, dl, mBtn);

            if (state.expandedSymbol === r.symbol) {
                const evRow = el('tr', 'gl-evidence-row');
                const evTd = el('td');
                evTd.colSpan = 7;
                evTd.textContent = 'Loading certified evidence...';
                evRow.append(evTd);
                tbody.append(evRow);

                const mEv = el('div', 'gl-evidence-body');
                mEv.textContent = 'Loading certified evidence...';
                card.append(mEv);

                loadDetailForSymbol(r.symbol).then(detail => {
                    if (state.expandedSymbol !== r.symbol) return;
                    evTd.replaceChildren(buildEvidenceView(detail, r));
                    mEv.replaceChildren(buildEvidenceView(detail, r));
                }).catch(() => {
                    evTd.textContent = 'Unable to load detailed evidence shard.';
                    mEv.textContent = 'Unable to load detailed evidence shard.';
                });
            }
            mobileList.append(card);
        }

        table.append(tbody);
        tableWrap.append(table);
        rootPanel.append(tableWrap, mobileList);
        if (pages > 1) {
            const paging = el('nav', 'gl-pagination');
            paging.setAttribute('aria-label', 'Growth Leaders result pages');
            const previous = el('button', 'gl-btn', 'Previous');
            const next = el('button', 'gl-btn', 'Next');
            previous.type = next.type = 'button';
            previous.disabled = state.page === 0;
            next.disabled = state.page === pages - 1;
            function move(delta) {
                state.page += delta;
                state.expandedSymbol = null;
                render(container);
                container.querySelector('.gl-results-summary')?.focus();
            }
            previous.onclick = () => move(-1);
            next.onclick = () => move(1);
            paging.append(previous, el('span', '', `Page ${state.page + 1} of ${pages}`), next);
            rootPanel.append(paging);
        }
        container.replaceChildren(rootPanel);
    }

    async function init() {
        const container = document.getElementById('tab-growth-leaders');
        const cfgEl = document.getElementById('growth-leaders-release');
        if (!container || !cfgEl || cfgEl.dataset.mode === 'disabled') return;
        try {
            const idx = await fetchVerifiedJson('pro-research/growth-leaders/index.json', cfgEl.dataset.indexSha256);
            if (!idx || idx.status !== 'AVAILABLE' || !['preview', 'enabled'].includes(idx.feature_mode)
                || idx.feature_mode !== cfgEl.dataset.mode || idx.market_session !== cfgEl.dataset.session) {
                throw new Error('Growth Leaders release is unavailable for this session');
            }
            const cand = await fetchVerifiedJson(idx.candidates_path, idx.candidates_sha256);
            if (cand.release_id !== idx.release_id || cand.market_session !== idx.market_session
                || cand.feature_mode !== idx.feature_mode || cand.input_sha256 !== idx.input_sha256) {
                throw new Error('Growth Leaders candidate release mismatch');
            }
            state.index = idx;
            state.candidatesPayload = cand;
            state.activeView = 'qualified';
            render(container);
            function restoreGrowthRoute() {
                if (root.location.hash !== '#tab-growth-leaders') return;
                if (typeof root.showProGroup === 'function') root.showProGroup('growth');
            }
            root.addEventListener('hashchange', restoreGrowthRoute);
            restoreGrowthRoute();
        } catch (err) {
            console.warn('Growth Leaders could not load:', err.message);
            container.replaceChildren(el('p', 'gl-load-error', 'Growth Leaders is unavailable for this session. Its release could not be verified. Other Pro research remains available.'));
        }
    }

    root.StockerboardGrowthLeaders = { init };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
}(window));
