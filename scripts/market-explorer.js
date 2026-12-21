/* Full-universe in-memory Market Explorer engine (`EXPLORER_UNIVERSE_V1`, Item 8).
 * Decodes the compact columnar payload (~2,632+ rows) and executes search, multi-filter,
 * sorting, pagination, and CSV export purely in memory without DOM tr scanning.
 */
(function (root) {
  'use strict';

  const BIT_ORDINARY_EQ = 1 << 0;
  const BIT_PRICE_10 = 1 << 1;
  const BIT_PRICE_50 = 1 << 2;
  const BIT_ADV20_1CR = 1 << 3;
  const BIT_ADV20_5CR = 1 << 4;
  const BIT_ADV50_1CR = 1 << 5;
  const BIT_MIN_50_SESS = 1 << 6;
  const BIT_FULL_252 = 1 << 7;
  const BIT_NO_SURVEILLANCE = 1 << 8;
  const BIT_HIGH_DELIVERY = 1 << 9;

  const SETUP_BREAKOUT = 1 << 0;
  const SETUP_COILED = 1 << 1;
  const SETUP_POCKET_PIVOT = 1 << 2;
  const SETUP_STAGE2 = 1 << 3;
  const SETUP_VCP_HEURISTIC = 1 << 4;

  const screenFields = [
    ['fii-change', 'fii_change_pp', 'Min. FPI change (pp)', 'min', -100, 100],
    ['dii-change', 'dii_change_pp', 'Min. DII change (pp)', 'min', -100, 100],
    ['pledge', 'promoter_pledged_pct', 'Max. promoter shares pledged (%)', 'max', 0, 100],
    ['delivery', 'deliv_pct_20d', 'Min. delivery over 20 sessions (%)', 'min', 0, 100],
    ['relative', 'rs_vs_nifty500_pct', 'Min. excess vs Nifty 500 (pp)', 'min', -1000, 1000],
  ];
  const ownershipFields = [
    ['fii_pct', 'FPI holding', '%'], ['fii_change_pp', 'FPI change', ' pp'],
    ['dii_pct', 'DII holding', '%'], ['dii_change_pp', 'DII change', ' pp'],
    ['mutual_fund_pct', 'Mutual funds', '%'], ['promoter_pct', 'Promoter holding', '%'],
    ['promoter_pledged_pct', 'Promoter shares pledged', '%'], ['ownership_period', 'Filing period', ''],
  ];
  const tradingFields = [
    ['adv20_cr', 'Avg. traded (₹ Cr)', ''], ['deliv_pct_20d', 'Delivery (20 sessions)', '%'],
    ['surveillance_status', 'Surveillance', ''], ['rs_vs_nifty50_pct', 'Vs Nifty 50', ' pp'],
    ['rs_vs_nifty500_pct', 'Vs Nifty 500', ' pp'], ['basic_industry', 'Basic industry', ''],
  ];
  const swingScreens = [
    { id: 'weekly', label: 'Weekly', title: 'Short-term momentum', view: 'weekly', sort: 'return_5_session_pct',
      rules: [['official_adv5_cr', '>=', 5, '5-session turnover ≥ ₹5 Cr/day'],
        ['return_5_session_pct', '>=', 1, '5-session return ≥ 1%'],
        ['sma20_dist_pct', '>', 0, 'Close above 20-session average']] },
    { id: 'monthly', label: 'Monthly', title: 'Trend and delivery', view: 'monthly', sort: 'return_20_session_pct',
      rules: [['adv_value_basis', '=', 'EXCHANGE_TURNOVER', 'Exchange-reported turnover'],
        ['adv20_cr', '>=', 5, '20-session turnover ≥ ₹5 Cr/day'],
        ['return_20_session_pct', '>=', 3, '20-session return ≥ 3%'],
        ['sma50_dist_pct', '>', 0, 'Close above 50-session average'],
        ['deliv_pct_20d', '>=', 35, '20-session delivery ≥ 35%']] },
    { id: 'quarterly', label: 'Quarterly', title: 'Ownership and trend', view: 'quarterly', sort: 'return_60_session_pct',
      rules: [['ownership_status', '=', 'AVAILABLE', 'Current comparable filings'],
        ['fii_change_pp', '>', 0, 'FPI holding increased'], ['dii_change_pp', '>', 0, 'DII holding increased'],
        ['adv_value_basis', '=', 'EXCHANGE_TURNOVER', 'Exchange-reported turnover'],
        ['adv20_cr', '>=', 5, '20-session turnover ≥ ₹5 Cr/day'],
        ['return_60_session_pct', '>', 0, '60-session return above 0%']] },
  ];
  const adminSwingScreens = [
    { id: 'monthly_price', label: 'Monthly · Admin', title: 'Price trend (no delivery check)', view: 'monthly_price', sort: 'return_20_session_pct',
      rules: [['adv_value_basis', '=', 'EXCHANGE_TURNOVER', 'Exchange-reported turnover'],
        ['adv20_cr', '>=', 5, '20-session turnover ≥ ₹5 Cr/day'],
        ['return_20_session_pct', '>=', 3, '20-session return ≥ 3%'],
        ['sma50_dist_pct', '>', 0, 'Close above 50-session average']] },
    { id: 'quarterly_rs', label: 'Quarterly · Admin', title: 'RS & trend (no ownership check)', view: 'quarterly_rs', sort: 'rs_vs_nifty500_pct',
      rules: [['adv_value_basis', '=', 'EXCHANGE_TURNOVER', 'Exchange-reported turnover'],
        ['adv20_cr', '>=', 5, '20-session turnover ≥ ₹5 Cr/day'],
        ['return_60_session_pct', '>', 0, '60-session return above 0%'],
        ['rs_vs_nifty500_pct', '>', 0, 'Excess vs Nifty 500 > 0 pp']] },
  ];
  const swingViews = {
    weekly: [['return_5_session_pct', '5-session return', '%'], ['sma20_dist_pct', 'Distance from 20-session average', '%'],
      ['official_adv5_cr', '5-session avg. traded (₹ Cr)', ''], ['surveillance_status', 'Surveillance', '']],
    monthly: [['return_20_session_pct', '20-session return', '%'], ['sma50_dist_pct', 'Distance from 50-session average', '%'],
      ...tradingFields.slice(0, 3)],
    monthly_price: [['return_20_session_pct', '20-session return', '%'], ['sma50_dist_pct', 'Distance from 50-session average', '%'],
      ['adv20_cr', '20-session avg. traded (₹ Cr)', ''], ['rs_vs_nifty500_pct', 'Vs Nifty 500', ' pp']],
    quarterly: [['return_60_session_pct', '60-session return', '%'], ...ownershipFields.filter(([key]) =>
      ['fii_change_pp', 'dii_change_pp', 'ownership_period'].includes(key)), ['adv20_cr', 'Avg. traded (₹ Cr)', '']],
    quarterly_rs: [['rs_vs_nifty500_pct', 'Vs Nifty 500', ' pp'], ['return_60_session_pct', '60-session return', '%'],
      ['adv20_cr', '20-session avg. traded (₹ Cr)', ''], ['sma50_dist_pct', 'Distance from 50-session average', '%']],
  };
  const viewFields = view => swingViews[view] || (view === 'ownership' ? ownershipFields : tradingFields);

  function prepareSwingScreens(records, includeAdmin = false) {
    const list = includeAdmin ? [...swingScreens, ...adminSwingScreens] : swingScreens;
    return list.map(screen => {
      const covered = row => screen.rules.every(([key, op, expected]) => {
        if (op !== '=') return Number.isFinite(row[key]);
        return row[key] === expected;
      });
      const eligible = records.filter(covered);
      const predicate = row => covered(row) && screen.rules.every(([key, op, expected]) =>
        op === '=' || (op === '>' ? row[key] > expected : row[key] >= expected));
      const matchCount = eligible.filter(predicate).length;
      return { ...screen, coverage: eligible.length, matchCount, predicate,
        fields: screen.rules.map(([key]) => key),
        query: screen.rules.map(([key, op, value]) => `${key} ${op} ${JSON.stringify(value)}`).join(' AND ') };
    });
  }

  function csvPermission(record, key) {
    if (key === 'ownership_status' && record.ownership_status !== 'AVAILABLE') return true;
    if (ownershipFields.some(([name]) => name === key) || /^(?:promoter|fii|dii|mutual_fund|ownership)_/.test(key)) {
      return record.ownership_csv === true;
    }
    if (key === 'deliv_pct_20d') return record.delivery_csv === true;
    if (key === 'official_adv5_cr') return record.adv5_csv === true;
    if (key === 'rs_vs_nifty500_pct') return record.rs_nifty500_csv !== false;
    if (key.startsWith('surveillance_')) return record.surveillance_csv === true;
    if (key === 'adv20_cr' || key === 'adv_value_basis') {
      return record.adv_value_basis !== 'EXCHANGE_TURNOVER' || record.adv20_csv === true;
    }
    if (key === 'adv50_cr' || key === 'adv50_value_basis') {
      return record.adv50_value_basis !== 'EXCHANGE_TURNOVER' || record.adv50_csv === true;
    }
    if (['industry', 'sector', 'basic_industry', 'taxonomy', 'classification_as_of'].includes(key)) {
      return record.classification_csv !== false;
    }
    return true;
  }

  function planCsvExport(records, matches, selectionFields, columns) {
    const restricted = (rows, keys) => [...new Set(keys)].filter(key =>
      rows.some(row => row[key] != null && !csvPermission(row, key)));
    const restrictedSelection = restricted(records, selectionFields);
    const restrictedColumns = restricted(matches, columns);
    return {
      restrictedSelection,
      restrictedColumns,
      allowedColumns: restrictedSelection.length ? [] : columns.filter(key => !restrictedColumns.includes(key)),
    };
  }

  function decodeExplorerPayload(doc) {
    if (!doc || doc.contract !== 'EXPLORER_UNIVERSE_V1' || !Array.isArray(doc.columns) || !Array.isArray(doc.rows)) {
      throw new Error('Invalid EXPLORER_UNIVERSE_V1 payload');
    }
    const cols = doc.columns;
    if (new Set(cols).size !== cols.length || !cols.includes('symbol') || !cols.includes('close') ||
        (doc.canonical_count != null && doc.canonical_count !== doc.rows.length)) {
      throw new Error('Explorer population does not reconcile');
    }
    const records = new Array(doc.rows.length);
    const symbols = new Set();
    for (let i = 0; i < doc.rows.length; i += 1) {
      const tuple = doc.rows[i];
      if (!Array.isArray(tuple) || tuple.length !== cols.length) throw new Error('Invalid Explorer row');
      const obj = Object.create(null);
      for (let c = 0; c < cols.length; c += 1) {
        obj[cols[c]] = c < tuple.length ? tuple[c] : null;
      }
      if (!/^[A-Z0-9&_.-]+$/.test(obj.symbol) || symbols.has(obj.symbol)) throw new Error('Invalid Explorer symbol');
      symbols.add(obj.symbol);
      obj._search = `${obj.symbol || ''} ${obj.name || ''} ${obj.sector || ''}`.toLowerCase();
      records[i] = obj;
    }
    return {
      meta: {
        contract: doc.contract,
        as_of: doc.as_of,
        gold_run_id: doc.gold_run_id,
        valuation_release_id: doc.valuation_release_id || null,
        canonical_count: doc.canonical_count ?? records.length,
        blocked_count: doc.blocked_count ?? 0,
        institutional_coverage: doc.institutional_coverage || {},
        market_flows: doc.market_flows || null,
      },
      records,
    };
  }

  function filterRecords(records, opts = {}) {
    const q = String(opts.query || '').trim().toLowerCase();
    const sector = opts.sector && opts.sector !== 'ALL' ? String(opts.sector) : null;
    const requiredInstBits = Number(opts.institutionalMask || 0);
    const requiredSetupBits = Number(opts.setupMask || 0);
    const minRs = Number.isFinite(opts.minRs) ? opts.minRs : null;
    const minAdv20Cr = Number.isFinite(opts.minAdv20Cr) ? opts.minAdv20Cr : null;
    const maxOffsetPct = Number.isFinite(opts.maxOffsetFromHighPct) ? opts.maxOffsetFromHighPct : null;
    const minPe = Number.isFinite(opts.minPe) ? opts.minPe : null;
    const maxPe = Number.isFinite(opts.maxPe) ? opts.maxPe : null;
    const minTrend = Number.isFinite(opts.minTrendScore) ? opts.minTrendScore : null;
    const predicate = typeof opts.predicate === 'function' ? opts.predicate : null;
    const ranges = (opts.institutionalRanges || []).filter(([, , value]) => Number.isFinite(value));

    const out = [];
    for (let i = 0; i < records.length; i += 1) {
      const r = records[i];
      if (q && !r._search.includes(q)) continue;
      if (sector && r.sector !== sector) continue;
      if (requiredInstBits && (((r.institutional_mask || 0) & requiredInstBits) !== requiredInstBits)) continue;
      if (requiredSetupBits && (((r.setup_mask || 0) & requiredSetupBits) !== requiredSetupBits)) continue;
      if (minRs !== null && !(Number.isFinite(r.rs_pct) && r.rs_pct >= minRs)) continue;
      if (minAdv20Cr !== null && !(Number.isFinite(r.adv20_cr) && r.adv20_cr >= minAdv20Cr)) continue;
      if (maxOffsetPct !== null && !(Number.isFinite(r.offset_from_high_pct) && r.offset_from_high_pct >= -Math.abs(maxOffsetPct))) continue;
      if (minPe !== null && !(Number.isFinite(r.pe) && r.pe >= minPe)) continue;
      if (maxPe !== null && !(Number.isFinite(r.pe) && r.pe > 0 && r.pe <= maxPe)) continue;
      if (minTrend !== null && !(Number.isFinite(r.trend_score) && r.trend_score >= minTrend)) continue;
      if (opts.officialTurnover && r.adv_value_basis !== 'EXCHANGE_TURNOVER') continue;
      if (opts.surveillance && r.surveillance_status !== opts.surveillance) continue;
      if (opts.industry && r.basic_industry !== opts.industry) continue;
      if (ranges.some(([key, bound, value]) =>
        !Number.isFinite(r[key]) || (bound === 'min' ? r[key] < value : r[key] > value))) continue;
      if (predicate && !predicate(r)) continue;
      out.push(r);
    }
    return out;
  }

  function hasInstitutionalEvidence(row, opts) {
    return (opts.institutionalRanges || []).every(([key, , value]) => !Number.isFinite(value) || Number.isFinite(row[key]))
      && (!opts.officialTurnover || (row.adv_value_basis === 'EXCHANGE_TURNOVER' && Number.isFinite(row.adv20_cr)))
      && (!opts.industry || Boolean(row.basic_industry))
      && (!opts.surveillance || (opts.surveillance === 'UNAVAILABLE'
        ? row.surveillance_status === 'UNAVAILABLE' : ['CLEAR', 'FLAGGED'].includes(row.surveillance_status)));
  }

  function sortRecords(records, key, direction = 'desc') {
    const dir = direction === 'asc' ? 1 : -1;
    const copy = records.slice();
    copy.sort((a, b) => {
      const va = a[key];
      const vb = b[key];
      const na = va === null || va === undefined || (typeof va === 'number' && !Number.isFinite(va));
      const nb = vb === null || vb === undefined || (typeof vb === 'number' && !Number.isFinite(vb));
      if (na && nb) return String(a.symbol || '').localeCompare(String(b.symbol || ''));
      if (na) return 1;  // Always place missing values last regardless of direction
      if (nb) return -1;
      if (typeof va === 'number' && typeof vb === 'number') {
        if (va !== vb) return (va - vb) * dir;
      } else {
        const cmp = String(va).localeCompare(String(vb));
        if (cmp !== 0) return cmp * dir;
      }
      return String(a.symbol || '').localeCompare(String(b.symbol || ''));
    });
    return copy;
  }

  function paginateRecords(records, page = 1, pageSize = 24) {
    const safeSize = Math.max(1, Math.min(200, Number(pageSize) || 24));
    const total = records.length;
    const totalPages = Math.max(1, Math.ceil(total / safeSize));
    const safePage = Math.max(1, Math.min(totalPages, Number(page) || 1));
    const start = (safePage - 1) * safeSize;
    return {
      page: safePage,
      pageSize: safeSize,
      total,
      totalPages,
      startIndex: start,
      rows: records.slice(start, start + safeSize),
    };
  }

  function toCsv(records, columns) {
    const cols = columns || [
      'symbol', 'name', 'sector', 'series', 'close', 'change_pct',
      'offset_from_high_pct', 'adv20_cr', 'rs_pct', 'deliv_pct_20d',
      'pe', 'pb', 'roe', 'mcap_cr', 'surveillance_label', 'analytics_status',
    ];
    const esc = (v) => {
      if (v === null || v === undefined) return '';
      const s = typeof v === 'string' && /^[\s]*[=+@-]/.test(v) ? "'" + v : String(v);
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = [cols.join(',')];
    for (let i = 0; i < records.length; i += 1) {
      lines.push(cols.map((c) => esc(records[i][c])).join(','));
    }
    return lines.join('\n');
  }

  async function loadExplorerUniverse(url = '/stocks/explorer_universe_v1.json', sha256) {
    const res = await fetch(url, { cache: 'no-cache' });
    if (!res.ok) throw new Error(`Explorer universe unavailable (HTTP ${res.status})`);
    if (sha256) {
      const raw = await res.arrayBuffer();
      const actual = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', raw)),
        byte => byte.toString(16).padStart(2, '0')).join('');
      if (actual !== sha256) throw new Error('Explorer release changed. Reload this page.');
      return decodeExplorerPayload(JSON.parse(new TextDecoder().decode(raw)));
    }
    const doc = await res.json();
    return decodeExplorerPayload(doc);
  }

  function mountExplorer(sha256) {
    const previous = document.getElementById('tabBtnScreener');
    const technical = document.getElementById('tab-screener');
    if (!previous || !technical || document.getElementById('tab-full-explorer')) return;
    const hasStudio = Boolean(root.StockerboardStudio && root.StockerboardQueryEngine);
    const hasAdminWorklist = document.querySelector('meta[name="stockme-admin-institutional-worklist"]')?.content === 'enabled';
    const makeTab = (label, target) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'tab-btn';
      button.dataset.proGroup = 'market';
      button.textContent = label;
      button.setAttribute('aria-controls', target);
      return button;
    };
    const tab = makeTab('Market Explorer', 'tab-full-explorer');
    const studioTab = hasStudio ? makeTab('Research Studio', 'tab-research-studio') : null;
    for (const child of previous.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) child.textContent = child.textContent.replace('Market Explorer', 'Technical screen');
    }
    previous.after(tab);
    if (studioTab) tab.after(studioTab);
    const panel = document.createElement('section');
    panel.id = 'tab-full-explorer';
    panel.className = 'tab-content sb-research';
    panel.setAttribute('aria-labelledby', 'sb-explorer-title');
    panel.innerHTML = `
      <header class="sb-research-header sb-research-header-compact">
        <div>
          <h2 id="sb-explorer-title" tabindex="-1">Market Explorer</h2>
          <p class="sb-status-pill-inline" data-header-pill><span class="sb-live-dot" aria-hidden="true"></span><span data-header-pill-text>Loading snapshot…</span></p>
        </div>
        <div class="sb-research-actions">
          <button class="sb-research-button" type="button" data-open-palette title="Open command palette (Ctrl+K)">Search <kbd class="sb-kbd" aria-hidden="true">⌘K</kbd></button>
          <button class="sb-research-button" type="button" data-csv disabled>Export CSV</button>
          <button class="sb-research-button" type="button" data-csv-allowed hidden>Export allowed columns</button>
          ${hasStudio ? '<button class="sb-research-button sb-research-primary" type="button" data-open-studio>Research Studio <span aria-hidden="true">↗</span></button>' : ''}
        </div>
      </header>
      <div class="sb-research-workspace">
        <div class="sb-explorer-kpis" data-kpis>
          <div class="sb-explorer-kpi"><span>Universe</span><strong data-kpi-universe>—</strong></div>
          <div class="sb-explorer-kpi"><span>Matching</span><strong data-kpi-matches>—</strong></div>
          <div class="sb-explorer-kpi"><span>Snapshot</span><strong data-kpi-date>—</strong></div>
          ${hasAdminWorklist ? '<div class="sb-explorer-kpi"><span>Institutional filters</span><strong data-kpi-ready>—</strong></div>' : ''}
        </div>
        <details class="sb-explorer-disclosure" data-filter-disclosure open>
          <summary><span data-filter-label>Filters</span><span class="sb-filter-disclosure-count" data-filter-state>All companies</span></summary>
        <fieldset class="sb-explorer-filters" aria-label="Market filters" data-filters disabled>
          <div class="sb-explorer-filters-main">
            <label><span>Company <kbd class="sb-kbd" aria-hidden="true">/</kbd></span><input type="search" data-query placeholder="Search name, symbol, or sector" autocomplete="off"></label>
            <label>Sector <select data-sector><option value="">All sectors</option></select></label>
            <label>Sort by <select data-sort>
              <option value="">Default order</option><option value="name:asc">Company A–Z</option>
              <option value="adv20_cr:desc">Most traded</option><option value="rs_pct:desc">Highest relative strength</option>
              <option value="pe:asc">Lowest P/E</option><option value="close:desc">Highest close</option>
            </select></label>
          </div>
          <div class="sb-swing-strip-wrap">
            <div class="sb-swing-strip" data-swing-screens role="group" aria-label="Swing trade screens"></div>
            <button class="sb-research-button sb-research-text" type="button" data-clear-swing hidden>Clear screen</button>
          </div>
          <details class="sb-explorer-more">
            <summary>More filters</summary>
            <div class="sb-explorer-filters-extra">
              <label>Min. avg. traded value (₹ Cr) <input type="number" min="0" step="0.1" data-adv placeholder="Any value"></label>
              <label>Min. RS percentile (0–99) <input type="number" min="0" max="99" step="1" data-minrs placeholder="Any rank"></label>
              <label>Max. % from 52W high <input type="number" min="0" max="100" step="0.5" data-maxhigh placeholder="Any distance"></label>
              <label>Min. P/E <input type="number" min="0" step="1" data-minpe placeholder="Any multiple"></label>
              <label>Max. P/E <input type="number" min="0" step="1" data-pe placeholder="Any multiple"></label>
              <label>Min. trend score <input type="number" min="0" max="100" step="1" data-mintrend placeholder="Any score"></label>
            </div>
          </details>
          ${hasAdminWorklist ? `
          <details class="sb-explorer-more sb-institutional-filters">
            <summary>Institutional filters</summary>
            <p class="sb-institutional-note" data-coverage></p>
            <div class="sb-institutional-grid">
              ${screenFields.map(([id, , label, , min, max]) => `
                <label>${label}<input type="number" data-${id} min="${min}" max="${max}" step="0.01" placeholder="Any value" aria-describedby="sb-count-${id}">
                  <span class="sb-filter-coverage" id="sb-count-${id}" data-count-${id}></span></label>
              `).join('')}
              <label>Turnover basis <select data-turnover aria-describedby="sb-count-turnover"><option value="">Any basis</option><option value="official">Verified exchange turnover</option></select><span class="sb-filter-coverage" id="sb-count-turnover" data-count-turnover></span></label>
              <label>Surveillance <select data-surveillance aria-describedby="sb-count-surveillance"><option value="">Any status</option><option value="CLEAR">Verified clear</option><option value="FLAGGED">Reported restriction</option><option value="UNAVAILABLE">Unknown</option></select><span class="sb-filter-coverage" id="sb-count-surveillance" data-count-surveillance></span></label>
              <label>Basic industry <select data-industry aria-describedby="sb-count-industry"><option value="">All industries</option></select><span class="sb-filter-coverage" id="sb-count-industry" data-count-industry></span></label>
            </div>
            <details class="sb-admin-coverage" data-admin-coverage>
              <summary>Admin data coverage</summary>
              <p class="sb-institutional-note" role="status" data-admin-status>Open to view the latest source audit.</p>
              <ul class="sb-admin-source-list" data-admin-sources hidden></ul>
              <form class="sb-admin-stock-lookup" data-admin-lookup hidden>
                <label>Check a stock <input name="symbol" placeholder="NSE symbol" maxlength="32" autocapitalize="characters" required></label>
                <button class="sb-research-button" type="submit">Check coverage</button>
              </form>
              <p class="sb-institutional-note" role="status" data-admin-stock-status></p>
              <dl class="sb-admin-stock-evidence" data-admin-stock-evidence hidden></dl>
            </details>
          </details>
          <details class="sb-explorer-more" data-market-flows hidden>
            <summary>Market-wide FPI and DII flows</summary>
            <p class="sb-institutional-note" data-flow-summary></p>
          </details>` : ''}
        </fieldset>
        </details>
        <div class="sb-explorer-result">
          <p role="status" data-status>Loading the published market snapshot…</p>
          <div class="sb-research-actions">
            <label>Columns <select data-view><option value="">Overview</option><option value="filtered" hidden>Matched metrics</option><option value="ownership">Ownership</option><option value="trading">Trading quality</option>${swingScreens.map(({id, label}) => `<option value="${id}">${label} evidence</option>`).join('')}${hasAdminWorklist ? adminSwingScreens.map(({id, label}) => `<option value="${id}">${label} evidence</option>`).join('') : ''}</select></label>
            <button class="sb-research-button" type="button" data-density aria-pressed="false" title="Toggle compact table density">Compact</button>
            <button class="sb-research-button sb-research-text" type="button" data-reset hidden>Clear filters</button>
          </div>
        </div>
        <div class="sb-active-chips" data-chips hidden aria-label="Active filters"></div>
        <p class="sb-institutional-note sb-evidence-note" data-evidence-note hidden></p>
        <div class="sb-export-banner" data-export-note hidden>
          <p class="sb-institutional-note" data-export-reason>Export is unavailable for searches or filters using data with restricted download rights.</p>
        </div>
        <div class="sb-explorer-rule" data-active-rule hidden>
          <span>Studio query <code data-query-text></code></span>
          <button class="sb-research-button sb-research-text" type="button" data-clear-rule>Remove query</button>
        </div>
        <div class="sb-explorer-empty" data-empty hidden>
          <h3 data-empty-title></h3><p data-empty-detail></p>
          <button class="sb-research-button" type="button" data-retry hidden>Retry loading</button>
        </div>
        <div class="sb-explorer-table" data-results hidden>
          <table role="table" aria-label="Market Explorer results">
            <thead role="rowgroup"><tr role="row">
              <th scope="col">Company</th><th scope="col" class="sb-explorer-sector">Sector</th>
              <th scope="col" class="sb-explorer-number">Close</th>
              <th scope="col" class="sb-explorer-date">Quote date</th>
              <th scope="col" class="sb-explorer-number">Avg. traded (₹ Cr)</th>
              <th scope="col" class="sb-explorer-number">RS percentile</th>
              <th scope="col" class="sb-explorer-number">P/E</th>
            </tr></thead>
            <tbody role="rowgroup"></tbody>
          </table>
        </div>
        <footer class="sb-explorer-footer" data-footer hidden>
          <label>Rows per page <select data-size><option>12</option><option>24</option><option>48</option></select></label>
          <nav aria-label="Explorer pages">
            <button class="sb-research-button" type="button" data-first aria-label="First page">«</button>
            <button class="sb-research-button" type="button" data-prev>Previous</button>
            <span class="sb-page-jump">Page <input type="number" min="1" value="1" data-page-input aria-label="Jump to page"> <span data-page-total>of 1</span></span>
            <button class="sb-research-button" type="button" data-next>Next</button>
            <button class="sb-research-button" type="button" data-last aria-label="Last page">»</button>
          </nav>
        </footer>
      </div>`;
    technical.after(panel);
    const studioPanel = hasStudio ? document.createElement('section') : null;
    if (studioPanel) {
      studioPanel.id = 'tab-research-studio';
      studioPanel.className = 'tab-content sb-research';
      studioPanel.setAttribute('aria-label', 'Research Studio');
      studioPanel.innerHTML = `
        <header class="sb-research-header"><h2 tabindex="-1">Research Studio</h2></header>
        <div class="sb-explorer-empty"><p role="status">Loading the published market snapshot…</p>
        <button type="button" class="sb-research-button" hidden>Retry loading</button></div>`;
      panel.after(studioPanel);
    }
    const field = name => panel.querySelector(`[data-${name}]`);
    const narrow = root.matchMedia('(max-width: 600px)');
    const filterDisclosure = field('filter-disclosure');
    const updateFilterDisclosure = () => { filterDisclosure.open = !narrow.matches; };
    narrow.addEventListener('change', updateFilterDisclosure);
    updateFilterDisclosure();
    const extraFilterIds = ['adv', 'minrs', 'maxhigh', 'minpe', 'pe', 'mintrend'];
    const institutionalFilterIds = hasAdminWorklist ? ['turnover', 'surveillance', 'industry', ...screenFields.map(([id]) => id)] : [];
    const filterNames = ['query', 'sector', ...extraFilterIds, ...institutionalFilterIds];
    const body = panel.querySelector('tbody');
    const tableHead = panel.querySelector('thead tr');
    const overviewHeaderMeta = [
      ['name', 'Company', ''],
      ['sector', 'Sector', 'sb-explorer-sector'],
      ['close', 'Close', 'sb-explorer-number'],
      ['price_as_of', 'Quote date', 'sb-explorer-date'],
      ['adv20_cr', 'Avg. traded (₹ Cr)', 'sb-explorer-number'],
      ['rs_pct', 'RS percentile', 'sb-explorer-number'],
      ['pe', 'P/E', 'sb-explorer-number'],
    ];
    const DENSITY_KEY = 'stockerboard_explorer_density_v1';
    let sortKey = '', sortDir = 'desc', totalPages = 1;
    let compactMode = false;
    try { compactMode = root.localStorage?.getItem(DENSITY_KEY) === 'compact'; } catch (_e) { /* noop */ }
    const applyDensity = () => {
      panel.classList.toggle('is-compact', compactMode);
      const dBtn = field('density');
      if (dBtn) {
        dBtn.setAttribute('aria-pressed', String(compactMode));
        dBtn.textContent = compactMode ? 'Comfortable' : 'Compact';
      }
    };
    applyDensity();
    field('density').addEventListener('click', () => {
      compactMode = !compactMode;
      try { root.localStorage?.setItem(DENSITY_KEY, compactMode ? 'compact' : 'comfortable'); } catch (_e) { /* noop */ }
      applyDensity();
    });
    let data, loading, page = 1, matches = [], predicate, rule = '', queryFields = [], activeSwing = null;
    let matchedFields = [], viewSelected = false, allowedExportCols = [], swingOptions = [];
    const format = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 });
    const rupees = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
    const dates = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
    const formatDate = value => value ? dates.format(new Date(`${value}T00:00:00Z`)) : '—';
    const numeric = name => field(name).value === '' ? null : field(name).valueAsNumber;
    const fieldsForView = view => view === 'filtered' ? matchedFields : viewFields(view);
    const open = (view, button, focus = false) => {
      root.switchTab(view.id, button);
      if (focus) view.querySelector('h2')?.focus();
      load();
    };

    function setSortControl() {
      const select = field('sort');
      select.querySelector('[data-custom-sort]')?.remove();
      if (!sortKey) { select.value = ''; return; }
      const value = `${sortKey}:${sortDir}`;
      if (![...select.options].some(option => option.value === value)) {
        const label = [...overviewHeaderMeta, ...fieldsForView(field('view').value), ...ownershipFields, ...tradingFields]
          .find(([key]) => key === sortKey)?.[1] || 'Selected column';
        const option = new Option(`${label} ${sortDir === 'asc' ? '↑' : '↓'}`, value);
        option.dataset.customSort = '';
        select.add(option);
      }
      select.value = value;
    }

    const isQaPreview = Boolean(document.querySelector('meta[name="stockme-admin-preview-scope"][content="qa"]'));
    if (hasAdminWorklist) mountAdminCoverage(field, format, formatDate, isQaPreview);

    function renderRow(row) {
      const tr = document.createElement('tr');
      tr.setAttribute('role', 'row');
      const identity = document.createElement('th');
      identity.scope = 'row';
      identity.className = 'sb-explorer-company';
      const link = document.createElement('a');
      link.href = '/?mode=pro#stock/' + encodeURIComponent(row.symbol);
      link.textContent = row.name || row.symbol;
      const symbol = document.createElement('span');
      symbol.textContent = row.name ? row.symbol : '';
      const mobile = document.createElement('span');
      mobile.className = 'sb-explorer-mobile-meta';
      mobile.textContent = [row.sector, row.price_as_of && formatDate(row.price_as_of)].filter(Boolean).join(' · ');
      const actions = document.createElement('span');
      actions.className = 'sb-row-actions';
      if (typeof root.toggleWatchlist === 'function' && typeof root.getWatchlist === 'function') {
        const star = document.createElement('button');
        star.type = 'button';
        star.className = 'star-btn';
        star.dataset.sym = row.symbol;
        star.classList.toggle('starred', root.getWatchlist().includes(row.symbol));
        star.textContent = '★';
        star.setAttribute('aria-label', 'Track ' + row.symbol + ' in watchlist');
        star.setAttribute('aria-pressed', String(star.classList.contains('starred')));
        star.addEventListener('click', () => root.toggleWatchlist(row.symbol, star));
        actions.append(star);
      }
      const copySym = document.createElement('button');
      copySym.type = 'button';
      copySym.className = 'sb-row-action';
      copySym.textContent = 'Copy';
      copySym.title = `Copy ${row.symbol}`;
      copySym.addEventListener('click', async () => {
        try { await root.navigator.clipboard.writeText(row.symbol); copySym.textContent = 'Copied'; } catch (_e) { copySym.textContent = '—'; }
        setTimeout(() => { copySym.textContent = 'Copy'; }, 1200);
      });
      actions.append(copySym);
      if (studioPanel && studioTab) {
        const cmpBtn = document.createElement('button');
        cmpBtn.type = 'button';
        cmpBtn.className = 'sb-row-action';
        cmpBtn.textContent = 'Compare';
        cmpBtn.title = `Open ${row.symbol} in Research Studio`;
        cmpBtn.addEventListener('click', () => {
          open(studioPanel, studioTab, true);
          const first = studioPanel.querySelector('[data-first]');
          if (first) {
            first.value = row.symbol;
            first.dispatchEvent(new Event('input'));
            studioPanel.querySelector('[data-second]')?.focus();
          }
        });
        actions.append(cmpBtn);
      }
      const monoColors = ['#0f766e', '#1d4ed8', '#9a3412', '#6d28d9', '#0369a1', '#166534'];
      const hashSym = [...String(row.symbol || '')].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) | 0, 0);
      const avatar = document.createElement('span');
      avatar.className = 'sb-monogram';
      avatar.setAttribute('aria-hidden', 'true');
      avatar.style.setProperty('--mono-bg', monoColors[Math.abs(hashSym) % monoColors.length]);
      avatar.textContent = String(row.symbol || '?').replace(/[^A-Z0-9]/gi, '').slice(0, 2).toUpperCase();
      const idMain = document.createElement('div');
      idMain.className = 'sb-company-id-main';
      idMain.append(avatar);
      const idText = document.createElement('div');
      idText.className = 'sb-company-id-text';
      const quickBtn = document.createElement('button');
      quickBtn.type = 'button';
      quickBtn.className = 'sb-row-action';
      quickBtn.textContent = 'Inspect';
      quickBtn.title = `Quick-view ${row.symbol}`;
      quickBtn.addEventListener('click', () => openDrawer(row, quickBtn));
      actions.append(quickBtn);
      idText.append(link, symbol, mobile, actions);
      idMain.append(idText);
      identity.append(idMain);
      tr.append(identity);
      const estimated = row.adv20_cr != null && row.adv_value_basis === 'EST_CLOSE_X_VOL';
      let cells = [
        ['Sector', row.sector || '—', 'sb-explorer-sector', null, null, row.sector ? null : 'Sector not yet mapped'],
        ['Close', row.close == null ? '—' : rupees.format(row.close), 'sb-explorer-number', null, null, row.close == null ? 'No quote available' : null],
        ['Quote date', formatDate(row.price_as_of), 'sb-explorer-date', null, null, null],
        ['Avg. traded (₹ Cr)', row.adv20_cr == null ? '—' : `${estimated ? '≈' : ''}${format.format(row.adv20_cr)}`, 'sb-explorer-number', null, null, row.adv20_cr == null ? 'Insufficient trading sessions' : null],
        ['RS percentile', row.rs_pct == null ? '—' : format.format(row.rs_pct), 'sb-explorer-number', null, null, row.rs_pct == null ? 'Needs 253 sessions for RS rank' : null],
        ['P/E', row.pe == null ? '—' : `${format.format(row.pe)}×`, 'sb-explorer-number', null, null, row.pe == null ? 'Negative earnings or valuation unavailable' : null],
      ];
      const view = field('view').value;
      if (view) {
        cells = fieldsForView(view).map(([key, label, unit]) => {
          const value = row[key];
          let display = value == null ? '—' : String(value);
          if (Number.isFinite(value)) {
            const estimatedValue = key === 'adv20_cr' && estimated ? '≈' : '';
            display = `${estimatedValue}${unit === ' pp' && value > 0 ? '+' : ''}${format.format(value)}${unit}`;
          }
          if (key === 'ownership_period' && value) display = formatDate(value);
          if (key === 'surveillance_status') {
            const labelText = value === 'FLAGGED' ? (row.surveillance_label || 'Reported restriction')
              : value === 'CLEAR' ? 'Verified clear' : 'Unknown';
            const tone = value === 'FLAGGED' ? 'flagged' : value === 'CLEAR' ? 'clear' : 'unknown';
            return [label, labelText, 'sb-explorer-evidence', tone, null, value === 'UNAVAILABLE' ? 'No surveillance snapshot imported' : null];
          }
          const isDelta = key.endsWith('_change_pp') || key.endsWith('_return_pct') || key.startsWith('return_')
            || key === 'rs_vs_nifty50_pct' || key === 'rs_vs_nifty500_pct'
            || key === 'sma20_dist_pct' || key === 'sma50_dist_pct' || key === 'sma200_dist_pct';
          const signClass = isDelta && Number.isFinite(value) && value !== 0 ? (value > 0 ? 'sb-num-pos' : 'sb-num-neg') : null;
          return [label, display, typeof value === 'string' ? 'sb-explorer-evidence' : 'sb-explorer-number', null, signClass, value == null ? 'No certified data for this field' : null];
        });
      }
      for (const [label, value, className, tone, signClass, tip] of cells) {
        const cell = tr.insertCell();
        cell.setAttribute('role', 'cell');
        cell.className = signClass ? `${className} ${signClass}` : className;
        cell.dataset.label = label;
        if (tip) cell.title = tip;
        if (tone) {
          const pill = document.createElement('span');
          pill.className = 'sb-status-pill';
          pill.dataset.tone = tone;
          pill.textContent = value;
          cell.append(pill);
        } else {
          cell.textContent = value;
        }
        if (estimated && label === 'Avg. traded (₹ Cr)') {
          cell.title = 'Estimated from closing price × volume over 20 sessions, in ₹ crore';
          cell.setAttribute('aria-label', `Estimated average traded value ${format.format(row.adv20_cr)} crore rupees`);
        }
      }
      return tr;
    }

    function syncUrlState() {
      if (!root.history?.replaceState || root.location.hash.startsWith('#stock/')) return;
      const params = new URLSearchParams(root.location.search);
      const setOrDel = (k, v) => { if (v !== '' && v != null && v !== false) params.set(k, String(v)); else params.delete(k); };
      setOrDel('eq', field('query').value.trim());
      setOrDel('sec', field('sector').value);
      setOrDel('adv', field('adv').value);
      setOrDel('minrs', field('minrs').value);
      setOrDel('maxh', field('maxhigh').value);
      setOrDel('minpe', field('minpe').value);
      setOrDel('maxpe', field('pe').value);
      setOrDel('trend', field('mintrend').value);
      setOrDel('sort', sortKey ? `${sortKey}:${sortDir}` : '');
      setOrDel('swing', activeSwing?.id);
      setOrDel('view', field('view').value);
      setOrDel('ps', field('size').value !== '12' ? field('size').value : '');
      setOrDel('pg', page > 1 ? page : '');
      if (panel.classList.contains('active')) setOrDel('screen', 'explorer');
      const qs = params.toString();
      root.history.replaceState(null, '', `${root.location.pathname}${qs ? '?' + qs : ''}${root.location.hash}`);
    }

    function restoreUrlState() {
      const params = new URLSearchParams(root.location.search);
      const put = (name, key) => { const v = params.get(key); if (v != null && field(name)) field(name).value = v; };
      put('query', 'eq');
      put('sector', 'sec');
      put('adv', 'adv');
      put('minrs', 'minrs');
      put('maxhigh', 'maxh');
      put('minpe', 'minpe');
      put('pe', 'maxpe');
      put('mintrend', 'trend');
      put('view', 'view');
      viewSelected = Boolean(field('view').value);
      const swing = swingOptions.find(screen => screen.id === params.get('swing') && screen.coverage);
      if (swing) selectSwing(swing, false);
      if (params.get('ps') && ['12', '24', '48'].includes(params.get('ps'))) field('size').value = params.get('ps');
      const pg = Number(params.get('pg'));
      if (Number.isInteger(pg) && pg > 0) page = pg;
      const [key, direction] = (params.get('sort') || '').split(':');
      const available = [...overviewHeaderMeta, ...fieldsForView(field('view').value), ...ownershipFields, ...tradingFields];
      if ((direction === 'asc' || direction === 'desc') && available.some(([name]) => name === key)) {
        sortKey = key;
        sortDir = direction;
        setSortControl();
      }
    }

    function renderSkeletonRows() {
      const frag = document.createDocumentFragment();
      for (let i = 0; i < 8; i += 1) {
        const tr = document.createElement('tr');
        tr.className = 'sb-skeleton-row';
        for (let j = 0; j < 7; j += 1) {
          const td = document.createElement('td');
          const bar = document.createElement('span');
          bar.className = 'sb-skeleton-bar';
          td.append(bar);
          tr.append(td);
        }
        frag.append(tr);
      }
      body.replaceChildren(frag);
      field('results').hidden = false;
    }

    function buildSortHeader(key, label, className) {
      const th = document.createElement('th');
      th.scope = 'col';
      if (className) th.className = className;
      const active = (sortKey || activeSwing?.sort) === key;
      const ascending = Boolean(sortKey) && sortDir === 'asc';
      if (active) th.setAttribute('aria-sort', ascending ? 'ascending' : 'descending');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'sb-th-sort';
      btn.dataset.sortKey = key;
      btn.textContent = label;
      const icon = document.createElement('span');
      icon.setAttribute('aria-hidden', 'true');
      icon.className = 'sb-sort-glyph';
      icon.textContent = active ? (ascending ? ' ↑' : ' ↓') : ' ↕';
      btn.append(icon);
      btn.addEventListener('click', () => {
        const wasFocused = document.activeElement === btn;
        sortDir = (active ? !ascending : ['name', 'sector', 'pe'].includes(key)) ? 'asc' : 'desc';
        sortKey = key;
        setSortControl();
        page = 1;
        draw();
        if (wasFocused) [...tableHead.querySelectorAll('button')].find(button => button.dataset.sortKey === key)?.focus();
      });
      const mobileLabel = document.createElement('span');
      mobileLabel.className = 'sb-th-mobile-label';
      mobileLabel.textContent = label;
      th.append(btn, mobileLabel);
      return th;
    }

    function draw() {
      if (!data) return;
      const activeScreenIds = hasAdminWorklist ? screenFields.map(([id]) => id) : [];
      const numericIds = [...extraFilterIds, ...activeScreenIds];
      const invalidRanges = numericIds.filter(id => !field(id).disabled && !field(id).validity.valid);
      for (const id of numericIds) {
        field(id).setAttribute('aria-invalid', String(invalidRanges.includes(id)));
      }
      const base = filterRecords(data.records, {
        query: field('query').value,
        sector: field('sector').value,
        minAdv20Cr: numeric('adv'),
        minRs: numeric('minrs'),
        maxOffsetFromHighPct: numeric('maxhigh'),
        minPe: numeric('minpe'),
        maxPe: numeric('pe'),
        minTrendScore: numeric('mintrend'),
        predicate: row => (!predicate || predicate(row)) && (!activeSwing || activeSwing.predicate(row)),
      });
      const institutional = hasAdminWorklist ? {
        officialTurnover: Boolean(field('turnover').value), surveillance: field('surveillance').value,
        industry: field('industry').value,
        institutionalRanges: screenFields.filter(([id]) => !field(id).disabled && field(id).validity.valid && Number.isFinite(numeric(id)))
          .map(([id, key, , bound]) => [key, bound, numeric(id)]) } : { officialTurnover: false, surveillance: '', industry: '', institutionalRanges: [] };
      const selectedKeys = new Set(institutional.institutionalRanges.map(([key]) => key));
      if (institutional.officialTurnover) selectedKeys.add('adv20_cr');
      if (institutional.surveillance) selectedKeys.add('surveillance_status');
      if (institutional.industry) selectedKeys.add('basic_industry');
      if (selectedKeys.has('fii_change_pp') || selectedKeys.has('dii_change_pp') || selectedKeys.has('promoter_pledged_pct')) {
        selectedKeys.add('ownership_period');
      }
      matchedFields = [...ownershipFields, ...tradingFields].filter(([key]) => selectedKeys.has(key));
      const viewControl = field('view');
      viewControl.querySelector('[value="filtered"]').hidden = !matchedFields.length;
      if (viewControl.value === 'filtered' && !matchedFields.length) viewControl.value = '';
      if (matchedFields.length && !viewSelected && !activeSwing) viewControl.value = 'filtered';
      matches = selectedKeys.size ? filterRecords(base, institutional) : base;
      if (invalidRanges.length) matches = [];
      const orderKey = sortKey || activeSwing?.sort;
      if (orderKey) matches = sortRecords(matches, orderKey, sortKey ? sortDir : 'desc');
      setSortControl();
      const result = paginateRecords(matches, page, field('size').value);
      page = result.page;
      totalPages = result.totalPages;
      const universe = `${format.format(data.meta.canonical_count)} equities`;
      const range = `${format.format(result.startIndex + 1)}–${format.format(result.startIndex + result.rows.length)}`;
      let summary = `0 matches · ${universe}`;
      if (matches.length === data.meta.canonical_count && matches.length) {
        summary = `${range} of ${universe}`;
      } else if (matches.length) {
        summary = `${range} of ${format.format(matches.length)} matching · ${universe}`;
      }
      field('status').textContent = invalidRanges.length ? 'Correct the highlighted filter values to see results.'
        : `${summary} · ${formatDate(data.meta.as_of)}${activeSwing ? ` · ${activeSwing.label} screen` : ''}`;
      field('kpi-universe').textContent = format.format(data.meta.canonical_count);
      field('kpi-matches').textContent = invalidRanges.length ? '—' : format.format(matches.length);
      field('kpi-date').textContent = formatDate(data.meta.as_of);
      const chips = [];
      const addChip = (label, onRemove) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'sb-chip';
        btn.setAttribute('aria-label', `Remove filter: ${label}`);
        const text = document.createElement('span');
        text.textContent = label;
        const close = document.createElement('span');
        close.setAttribute('aria-hidden', 'true');
        close.textContent = '×';
        btn.append(text, close);
        btn.addEventListener('click', () => { onRemove(); page = 1; draw(); });
        chips.push(btn);
      };
      if (field('query').value.trim()) addChip(`Search: ${field('query').value.trim()}`, () => { field('query').value = ''; });
      if (field('sector').value) addChip(`Sector: ${field('sector').value}`, () => { field('sector').value = ''; });
      if (field('adv').value !== '') addChip(`ADV ≥ ₹${field('adv').value} Cr`, () => { field('adv').value = ''; });
      if (field('minrs').value !== '') addChip(`RS ≥ ${field('minrs').value}`, () => { field('minrs').value = ''; });
      if (field('maxhigh').value !== '') addChip(`Within ${field('maxhigh').value}% of 52W high`, () => { field('maxhigh').value = ''; });
      if (field('minpe').value !== '') addChip(`P/E ≥ ${field('minpe').value}`, () => { field('minpe').value = ''; });
      if (field('pe').value !== '') addChip(`P/E ≤ ${field('pe').value}`, () => { field('pe').value = ''; });
      if (field('mintrend').value !== '') addChip(`Trend ≥ ${field('mintrend').value}`, () => { field('mintrend').value = ''; });
      if (activeSwing) addChip(`${activeSwing.label} screen`, () => selectSwing(null));
      if (hasAdminWorklist) {
        for (const [id, , label, bound] of screenFields) {
          if (field(id).value !== '') addChip(`${label.split(' (')[0]} ${bound === 'max' ? '≤' : '≥'} ${field(id).value}`, () => { field(id).value = ''; });
        }
        if (field('turnover').value) addChip('Verified exchange turnover', () => { field('turnover').value = ''; });
        if (field('surveillance').value) addChip(`Surveillance: ${field('surveillance').value}`, () => { field('surveillance').value = ''; });
        if (field('industry').value) addChip(`Industry: ${field('industry').value}`, () => { field('industry').value = ''; });
      }
      const chipsWrap = field('chips');
      chipsWrap.replaceChildren(...chips);
      chipsWrap.hidden = !chips.length;
      const activeFilterCount = chips.length + Number(Boolean(rule));
      field('filter-label').textContent = activeFilterCount ? `Filters (${activeFilterCount})` : 'Filters';
      field('filter-state').textContent = invalidRanges.length ? 'Check filter values' : `${format.format(matches.length)} matching`;
      const view = viewControl.value;
      const metrics = fieldsForView(view);
      tableHead.replaceChildren(...(view
        ? [buildSortHeader('name', 'Company', ''), ...metrics.map(([key, label]) => buildSortHeader(key, label, 'sb-explorer-number'))]
        : overviewHeaderMeta.map(([key, label, cls]) => buildSortHeader(key, label, cls))));
      body.replaceChildren(...result.rows.map(renderRow));
      field('results').hidden = !matches.length;
      field('footer').hidden = !matches.length;
      field('empty').hidden = Boolean(matches.length);
      field('empty-title').textContent = invalidRanges.length ? 'Check your filter values' : 'No companies match';
      field('empty-detail').textContent = invalidRanges.length ? 'Enter a value within the range for each highlighted field.'
        : 'Try a different search or clear a filter to broaden the results.';
      const evidenceNote = field('evidence-note');
      evidenceNote.hidden = !selectedKeys.size || !!invalidRanges.length;
      if (!evidenceNote.hidden) {
        const covered = base.filter(row => hasInstitutionalEvidence(row, institutional)).length;
        const hasOverlap = covered || data.records.some(row => hasInstitutionalEvidence(row, institutional));
        if (!hasOverlap) {
          evidenceNote.textContent = 'No companies in this release have all the selected institutional data.';
        } else {
          evidenceNote.textContent = `${format.format(covered)} of ${format.format(base.length)} companies in the current scope have all selected institutional data.`;
        }
        if (!matches.length) {
          field('empty-detail').textContent = covered ? 'Companies with the required data returned zero matches at these thresholds.'
            : 'Clear an institutional filter or widen your search or swing screen to check a larger group.';
        }
      }
      field('retry').hidden = true;
      field('active-rule').hidden = !rule;
      field('query-text').textContent = rule;
      field('reset').hidden = !filterNames.some(name => field(name).value) && !rule && !activeSwing && !invalidRanges.length;
      field('clear-swing').hidden = !activeSwing;
      field('first').disabled = page === 1;
      field('prev').disabled = page === 1;
      field('next').disabled = page === result.totalPages;
      field('last').disabled = page === result.totalPages;
      field('page-input').value = String(page);
      field('page-input').max = String(result.totalPages);
      field('page-total').textContent = `of ${result.totalPages}`;
      const selectionFields = [...new Set([...queryFields, ...(activeSwing?.fields || []),
        ...screenFields.filter(([id]) => hasAdminWorklist && field(id).value).map(([, key]) => key),
        ...(field('query').value || field('sector').value ? ['sector'] : []),
        ...(field('adv').value || (hasAdminWorklist && field('turnover').value) ? ['adv20_cr'] : []),
        ...(hasAdminWorklist && field('surveillance').value ? ['surveillance_status'] : []),
        ...(hasAdminWorklist && field('industry').value ? ['basic_industry'] : []),
        ...(orderKey ? [orderKey] : [])])];
      const exportFields = ['symbol', 'name', 'sector', 'close', 'price_as_of', 'adv20_cr', 'adv_value_basis', 'rs_pct', 'pe',
        ...(view ? fieldsForView(view) : []).map(([key]) => key)];
      const uniqueExport = [...new Set(exportFields)];
      const csv = planCsvExport(data.records, matches, selectionFields, uniqueExport);
      const restricted = csv.restrictedSelection.length || csv.restrictedColumns.length;
      allowedExportCols = csv.allowedColumns;
      field('csv').disabled = !matches.length || Boolean(restricted);
      field('export-note').hidden = !restricted;
      const partialExport = Boolean(restricted && matches.length && allowedExportCols.length);
      field('csv').hidden = partialExport;
      field('csv-allowed').hidden = !partialExport;
      if (restricted) {
        const labelFor = key => [...overviewHeaderMeta, ...ownershipFields, ...tradingFields, ...metrics]
          .find(([fieldKey]) => fieldKey === key)?.[1] || ({adv_value_basis: 'turnover basis'}[key] ?? key.replaceAll('_', ' '));
        field('export-reason').textContent = csv.restrictedSelection.length
          ? `Export requires an unrestricted result set. Clear filters or sorting that use ${csv.restrictedSelection.map(labelFor).join(', ')}.`
          : `Export available without ${csv.restrictedColumns.map(labelFor).join(', ')}.`;
      }
      syncUrlState();
      return matches.length;
    }

    function selectSwing(screen, redraw = true) {
      if (activeSwing && field('view').value === activeSwing.view) field('view').value = '';
      activeSwing = screen;
      if (screen) field('view').value = screen.view;
      for (const button of field('swing-screens').querySelectorAll('[data-screen]')) {
        const selected = button.dataset.screen === screen?.id;
        button.setAttribute('aria-pressed', String(selected));
        button.classList.toggle('is-active', selected);
      }
      if (redraw) {
        page = 1;
        draw();
      }
    }

    function mountSwingScreens(records) {
      const container = field('swing-screens');
      container.replaceChildren();
      swingOptions = prepareSwingScreens(records, hasAdminWorklist);
      for (const screen of swingOptions) {
        const pill = document.createElement('button');
        pill.type = 'button';
        pill.className = `sb-swing-pill${screen.coverage ? '' : ' is-unavailable'}`;
        pill.dataset.screen = screen.id;
        pill.disabled = !screen.coverage;
        pill.setAttribute('aria-pressed', 'false');
        pill.title = screen.coverage
          ? `${screen.title} — ${screen.rules.map(([, , , lbl]) => lbl).join(' · ')}`
          : `${screen.title} — requires missing source data`;
        const lbl = document.createElement('strong');
        lbl.textContent = screen.label;
        const meta = document.createElement('span');
        meta.textContent = screen.coverage ? `${format.format(screen.matchCount)}` : 'No data';
        pill.append(lbl, meta);
        pill.addEventListener('click', () => selectSwing(activeSwing === screen ? null : screen));
        container.append(pill);
      }
    }

    // Slide-over Stock Quick-View Drawer
    const drawerBackdrop = document.createElement('div');
    drawerBackdrop.className = 'sb-drawer-backdrop';
    drawerBackdrop.hidden = true;
    const drawer = document.createElement('aside');
    drawer.className = 'sb-drawer';
    drawer.setAttribute('role', 'dialog');
    drawer.setAttribute('aria-modal', 'false');
    drawer.setAttribute('aria-label', 'Stock quick view');
    drawer.hidden = true;
    panel.append(drawerBackdrop, drawer);
    let drawerChart = null, drawerObs = null, drawerAbort = null, drawerTrigger = null;

    function closeDrawer() {
      drawerAbort?.abort();
      drawerObs?.disconnect();
      try { drawerChart?.remove(); } catch (_e) { /* noop */ }
      drawerAbort = null; drawerObs = null; drawerChart = null;
      drawer.hidden = true;
      drawerBackdrop.hidden = true;
      drawerTrigger?.focus?.();
      drawerTrigger = null;
    }
    drawerBackdrop.addEventListener('click', closeDrawer);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !drawer.hidden) closeDrawer();
    });

    async function openDrawer(row, triggerEl) {
      closeDrawer();
      drawerTrigger = triggerEl || null;
      drawer.replaceChildren();
      drawer.hidden = false;
      drawerBackdrop.hidden = false;
      const head = document.createElement('header');
      head.className = 'sb-drawer-head';
      const titleBox = document.createElement('div');
      const h3 = document.createElement('h3');
      h3.textContent = row.symbol;
      const sub = document.createElement('p');
      sub.textContent = [row.name, row.sector].filter(Boolean).join(' · ') || 'Equity snapshot';
      titleBox.append(h3, sub);
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'sb-research-button';
      closeBtn.setAttribute('aria-label', 'Close quick view');
      closeBtn.textContent = '×';
      closeBtn.addEventListener('click', closeDrawer);
      head.append(titleBox, closeBtn);

      const priceRow = document.createElement('div');
      priceRow.className = 'sb-drawer-price';
      const px = document.createElement('strong');
      px.textContent = row.close != null ? rupees.format(row.close) : '—';
      const dt = document.createElement('span');
      dt.textContent = row.price_as_of ? `As of ${formatDate(row.price_as_of)}` : '';
      priceRow.append(px, dt);

      const chartBox = document.createElement('div');
      chartBox.className = 'sb-drawer-chart';
      chartBox.textContent = 'Loading price chart…';

      const grid = document.createElement('dl');
      grid.className = 'sb-drawer-metrics';
      const metricPairs = [
        ['ADV20 (₹ Cr)', row.adv20_cr != null ? format.format(row.adv20_cr) : '—'],
        ['RS %ile', row.rs_pct != null ? format.format(row.rs_pct) : '—'],
        ['P/E', row.pe != null ? `${format.format(row.pe)}×` : '—'],
        ['5D return', Number.isFinite(row.return_5_session_pct) ? `${row.return_5_session_pct > 0 ? '+' : ''}${format.format(row.return_5_session_pct)}%` : '—'],
        ['20D return', Number.isFinite(row.return_20_session_pct) ? `${row.return_20_session_pct > 0 ? '+' : ''}${format.format(row.return_20_session_pct)}%` : '—'],
        ['60D return', Number.isFinite(row.return_60_session_pct) ? `${row.return_60_session_pct > 0 ? '+' : ''}${format.format(row.return_60_session_pct)}%` : '—'],
        ['Vs SMA20', Number.isFinite(row.sma20_dist_pct) ? `${row.sma20_dist_pct > 0 ? '+' : ''}${format.format(row.sma20_dist_pct)}%` : '—'],
        ['Vs SMA50', Number.isFinite(row.sma50_dist_pct) ? `${row.sma50_dist_pct > 0 ? '+' : ''}${format.format(row.sma50_dist_pct)}%` : '—'],
      ];
      if (hasAdminWorklist && Number.isFinite(row.rs_vs_nifty500_pct)) {
        metricPairs.push(['Vs Nifty 500', `${row.rs_vs_nifty500_pct > 0 ? '+' : ''}${format.format(row.rs_vs_nifty500_pct)} pp`]);
      }
      for (const [k, v] of metricPairs) {
        const dtEl = document.createElement('dt'); dtEl.textContent = k;
        const ddEl = document.createElement('dd'); ddEl.textContent = v;
        grid.append(dtEl, ddEl);
      }

      const foot = document.createElement('div');
      foot.className = 'sb-drawer-actions';
      const fullLink = document.createElement('a');
      fullLink.className = 'sb-research-button sb-research-primary';
      fullLink.href = '/?mode=pro#stock/' + encodeURIComponent(row.symbol);
      fullLink.textContent = 'Open full research ↗';
      foot.append(fullLink);
      if (studioPanel && studioTab) {
        const cmpBtn = document.createElement('button');
        cmpBtn.type = 'button';
        cmpBtn.className = 'sb-research-button';
        cmpBtn.textContent = 'Compare in Studio';
        cmpBtn.addEventListener('click', () => {
          closeDrawer();
          open(studioPanel, studioTab, true);
          const first = studioPanel.querySelector('[data-first]');
          if (first) {
            first.value = row.symbol;
            first.dispatchEvent(new Event('input'));
            studioPanel.querySelector('[data-second]')?.focus();
          }
        });
        foot.append(cmpBtn);
      }
      drawer.append(head, priceRow, chartBox, grid, foot);
      closeBtn.focus();

      if (!root.StockerboardData?.priceHistory || !root.LightweightCharts) {
        chartBox.textContent = 'Chart service unavailable.';
        return;
      }
      drawerAbort = new AbortController();
      try {
        const hist = await root.StockerboardData.priceHistory(row.symbol, row.price_as_of, { signal: drawerAbort.signal });
        if (drawerAbort?.signal.aborted) return;
        const candles = (hist?.candles || []).slice(-126);
        if (candles.length < 2) { chartBox.textContent = 'Insufficient price history.'; return; }
        chartBox.textContent = '';
        const css = getComputedStyle(panel);
        const surf = css.getPropertyValue('--pro-surface').trim() || '#fff';
        const bord = css.getPropertyValue('--pro-border').trim() || '#e0e8e2';
        const muted = css.getPropertyValue('--pro-muted').trim() || '#54665b';
        drawerChart = root.LightweightCharts.createChart(chartBox, {
          width: chartBox.clientWidth || 360, height: 210,
          layout: { background: { color: surf }, textColor: muted },
          grid: { vertLines: { visible: false }, horzLines: { color: bord } },
          rightPriceScale: { borderColor: bord },
          timeScale: { borderColor: bord },
        });
        const series = drawerChart.addAreaSeries({ lineColor: '#0f766e', lineWidth: 2, topColor: '#0f766e33', bottomColor: '#0f766e00' });
        series.setData(candles.map(c => ({ time: c.time, value: Number(c.close) })));
        drawerChart.timeScale().fitContent();
        drawerObs = new ResizeObserver(() => { if (chartBox.clientWidth) drawerChart?.applyOptions({ width: chartBox.clientWidth }); });
        drawerObs.observe(chartBox);
      } catch (_e) {
        if (!drawerAbort?.signal.aborted) chartBox.textContent = 'Price history unavailable.';
      }
    }

    async function load() {
      if (data || loading) return;
      field('status').textContent = 'Loading the published market snapshot…';
      field('empty').hidden = true;
      renderSkeletonRows();
      if (studioPanel) {
        studioPanel.querySelector('[role="status"]').textContent = 'Loading the published market snapshot…';
        studioPanel.querySelector('button').hidden = true;
      }
      loading = true;
      try {
        const snapshot = await loadExplorerUniverse(undefined, sha256);
        const sectors = [...new Set(snapshot.records.map(row => row.sector).filter(Boolean))].sort();
        field('sector').replaceChildren(new Option('All sectors', ''), ...sectors.map(s => new Option(s, s)));
        if (hasAdminWorklist) {
          const industries = [...new Set(snapshot.records.map(row => row.basic_industry).filter(Boolean))].sort();
          field('industry').replaceChildren(new Option('All industries', ''), ...industries.map(ind => new Option(ind, ind)));
          field('industry').disabled = !industries.length;
          const coverage = snapshot.meta.institutional_coverage;
          const counts = [...screenFields.map(([id, key]) => [id, key]), ['turnover', 'official_adv20'],
            ['surveillance', 'surveillance'], ['industry', 'basic_industry']];
          for (const [id, key] of counts) {
            const count = coverage[key] || 0;
            field(id).disabled = !count;
            const badge = field(`count-${id}`);
            badge.dataset.ready = String(count > 0);
            badge.textContent = count ? `${format.format(count)} ${count === 1 ? 'company' : 'companies'} covered` : (isQaPreview ? 'No preview data' : 'No certified data');
          }
          const readyCount = counts.filter(([, key]) => (coverage[key] || 0) > 0).length;
          const kpiReady = field('kpi-ready');
          if (kpiReady) {
            kpiReady.textContent = `${readyCount} / ${counts.length} ready`;
            kpiReady.dataset.accent = String(readyCount > 0);
          }
          const coverageScope = isQaPreview ? 'data in this QA preview. The source audit below tracks release certification.' : 'certified data in this release. See Admin data coverage for missing source batches.';
          field('coverage').textContent = `Companies must meet every selected filter. A change from 7% to 8% is 1 percentage point (pp). ${readyCount} of ${counts.length} filters ${readyCount === 1 ? 'has' : 'have'} ${coverageScope}`;
          const marketFlows = snapshot.meta.market_flows;
          if (marketFlows?.session === snapshot.meta.as_of && marketFlows.rows?.length) {
            field('market-flows').hidden = false;
            field('flow-summary').textContent = `${formatDate(marketFlows.session)} · ${marketFlows.rows.map(row =>
              `${row.category} ${format.format(row.net_cr)} ₹ Cr (${row.scope}, ${row.status.toLowerCase()})`).join(' · ')}`;
          }
        }
        if (studioPanel) {
          root.StockerboardStudio.mountPilot(studioPanel, snapshot.records, (nextPredicate, restore, nextRule, fields = []) => {
            predicate = nextPredicate;
            rule = nextRule;
            queryFields = fields;
            if (restore) {
              filterNames.forEach(name => { field(name).value = ''; });
              selectSwing(null);
            }
            page = 1;
            return draw();
          }, () => open(panel, tab, true));
        }
        data = snapshot;
        mountSwingScreens(snapshot.records);
        restoreUrlState();
        field('filters').disabled = false;
        const pillText = field('header-pill-text');
        if (pillText) {
          const instNote = hasAdminWorklist ? ` · ${field('kpi-ready')?.textContent || '0/8'} institutional${isQaPreview ? ' (QA)' : ''}` : '';
          pillText.textContent = `${formatDate(snapshot.meta.as_of)} · ${format.format(snapshot.meta.canonical_count)} equities${instNote}`;
        }
        root.StockerboardExplorerShell = {
          getRecords: () => snapshot.records,
          hasAdminWorklist,
          openExplorer: () => open(panel, tab, true),
          openStudio: studioPanel && studioTab ? () => open(studioPanel, studioTab, true) : null,
          inspectSymbol: (sym) => {
            const match = snapshot.records.find(r => r.symbol === String(sym || '').toUpperCase());
            if (!match) return false;
            open(panel, tab, false);
            openDrawer(match, null);
            return true;
          },
          compareSymbols: (syms) => {
            if (!studioPanel || !studioTab || !Array.isArray(syms) || syms.length < 2) return false;
            open(studioPanel, studioTab, true);
            const inputs = studioPanel.querySelectorAll('[data-first],[data-second],[data-third],[data-fourth]');
            inputs.forEach((inp, i) => { inp.value = syms[i] || ''; inp.dispatchEvent(new Event('input')); });
            studioPanel.querySelector('[data-compare-form]')?.requestSubmit();
            return true;
          },
          applySwingById: (id) => {
            const s = swingOptions.find(opt => opt.id === id && opt.coverage > 0);
            if (!s) return false;
            open(panel, tab, true);
            selectSwing(s);
            return true;
          },
          toggleDensity: () => field('density')?.click(),
        };
        field('open-palette')?.addEventListener('click', () => root.StockerboardPalette?.open?.());
        draw();
      } catch (_) {
        field('status').textContent = 'The market snapshot is unavailable.';
        field('empty-title').textContent = 'Market data could not load';
        field('empty-detail').textContent = 'Retry the download. If the site has just updated, reload this page.';
        field('empty').hidden = false;
        field('retry').hidden = false;
        if (studioPanel) {
          studioPanel.querySelector('[role="status"]').textContent = 'Market data could not load. Retry or reload this page.';
          studioPanel.querySelector('button').hidden = false;
        }
      } finally {
        loading = false;
      }
    }

    const watchObserver = new MutationObserver(changes => {
      for (const {target} of changes) {
        if (target.matches('.star-btn')) target.setAttribute('aria-pressed', String(target.classList.contains('starred')));
      }
    });
    watchObserver.observe(body, {subtree: true, attributes: true, attributeFilter: ['class']});
    tab.addEventListener('click', () => open(panel, tab));
    studioTab?.addEventListener('click', () => open(studioPanel, studioTab));
    studioPanel?.querySelector('button').addEventListener('click', load);
    field('open-studio')?.addEventListener('click', () => open(studioPanel, studioTab, true));
    field('retry').addEventListener('click', load);
    const clearRule = () => {
      predicate = null;
      rule = '';
      queryFields = [];
      studioPanel?.querySelector('[data-rule-status]')?.replaceChildren();
    };
    field('clear-rule').addEventListener('click', () => {
      clearRule();
      page = 1;
      draw();
      field('query').focus();
    });
    field('reset').addEventListener('click', () => {
      filterNames.forEach(name => { field(name).value = ''; });
      viewSelected = false;
      clearRule();
      selectSwing(null);
      field('query').focus();
    });
    field('clear-swing').addEventListener('click', () => {
      selectSwing(null);
      field('query').focus();
    });
    field('view').addEventListener('input', () => { viewSelected = true; draw(); });
    field('sort').addEventListener('input', () => {
      const val = field('sort').value;
      if (val && val.includes(':')) [sortKey, sortDir] = val.split(':');
      else { sortKey = ''; sortDir = 'desc'; }
      page = 1;
      draw();
    });
    for (const name of [...filterNames, 'size']) {
      field(name).addEventListener('input', () => { page = 1; draw(); });
    }
    field('query').addEventListener('keydown', event => {
      if (event.key === 'Escape' && field('query').value) {
        field('query').value = '';
        page = 1;
        draw();
      }
    });
    const scrollToTable = () => field('results')?.scrollIntoView({
      behavior: root.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'nearest',
    });
    document.addEventListener('keydown', event => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (!panel.classList.contains('active')) return;
      const tag = document.activeElement?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || document.activeElement?.isContentEditable) return;
      if (event.key === '/') { event.preventDefault(); field('query').focus(); }
      else if (event.key === '[' && page > 1) { page -= 1; draw(); scrollToTable(); }
      else if (event.key === ']' && page < totalPages) { page += 1; draw(); scrollToTable(); }
    });
    field('first').addEventListener('click', () => { page = 1; draw(); scrollToTable(); });
    field('prev').addEventListener('click', () => { page = Math.max(1, page - 1); draw(); scrollToTable(); });
    field('next').addEventListener('click', () => { page = Math.min(totalPages, page + 1); draw(); scrollToTable(); });
    field('last').addEventListener('click', () => { page = totalPages; draw(); scrollToTable(); });
    field('page-input').addEventListener('change', () => {
      const next = Number(field('page-input').value);
      if (Number.isInteger(next) && next >= 1) { page = Math.min(totalPages, next); draw(); scrollToTable(); }
    });
    field('csv-allowed').addEventListener('click', () => {
      if (!matches.length || !allowedExportCols.length) return;
      const exportRows = matches.map(row => Object.fromEntries(allowedExportCols.map(key =>
        [key, csvPermission(row, key) ? row[key] : null])));
      const url = URL.createObjectURL(new Blob([toCsv(exportRows, allowedExportCols)], { type: 'text/csv;charset=utf-8' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = `stockerboard-explorer-allowed-${data.meta.as_of}.csv`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
    field('csv').addEventListener('click', () => {
      if (field('csv').disabled) return;
      const view = field('view').value;
      const fields = ['symbol', 'name', 'sector', 'close', 'price_as_of', 'adv20_cr', 'adv_value_basis', 'rs_pct', 'pe',
        ...(view ? fieldsForView(view) : []).map(([key]) => key)];
      const columns = [...new Set(fields)];
      const exportRows = matches.map(row => Object.fromEntries(columns.map(key =>
        [key, csvPermission(row, key) ? row[key] : null])));
      const url = URL.createObjectURL(new Blob([toCsv(exportRows, columns)], { type: 'text/csv;charset=utf-8' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = `stockerboard-explorer-${data.meta.as_of}.csv`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
    const initialUrl = new URL(root.location.href);
    if (studioPanel && initialUrl.hash.startsWith('#tab-research-studio?')) {
      open(studioPanel, studioTab);
    } else if (initialUrl.searchParams.get('screen') === 'explorer' && !initialUrl.hash.startsWith('#stock/')) {
      open(panel, tab);
    }
  }

  function mountAdminCoverage(field, format, formatDate, isQaPreview) {
    const endpoint = '/admin/institutional-status';
    const panel = field('admin-coverage');
    let loaded = false, loading = false, stockRequest;
    const labels = {fpi_change: 'FPI change', dii_change: 'DII change', promoter_pledge: 'Promoter pledge',
      delivery_20: '20-session delivery', nifty500_excess: 'Nifty 500 relative return'};
    const states = {CERTIFIED: 'Certified in this release', IDENTITY_REVIEW: 'Security identity needs review',
      MISSING_FILING_FIELDS: 'Verified filing fields missing', CURRENT_QUOTE_REQUIRED: 'Current quote required',
      MISSING_BULK_SESSIONS: 'Delivery reports missing', BENCHMARK_HISTORY_REQUIRED: 'Benchmark history missing',
      BENCHMARK_CERTIFICATION_REQUIRED: 'Benchmark certification pending', STOCK_HISTORY_REVIEW: 'Stock history needs review',
      CERTIFICATION_OR_DISPLAY_REVIEW: 'Certification or display rights need review'};
    async function read(url, signal) {
      const response = await fetch(url, {cache: 'no-store', signal});
      if (response.status === 401) throw new Error('Sign in again to view admin coverage.');
      if (response.status === 404) throw new Error('No matching stock or worklist for this release.');
      if (!response.ok) throw new Error('Coverage could not load. Try again.');
      return response.json();
    }
    const loadOverview = async () => {
      if (loaded || loading) return;
      loading = true;
      field('admin-status').textContent = 'Loading the source audit…';
      try {
        const report = await read(endpoint);
        const pubCount = report.approved_sources || 0;
        const intCount = report.internal_approved_sources || 0;
        const intakeParts = [];
        intakeParts.push(pubCount === 0 ? '0 public approvals' : `${format.format(pubCount)} public ${pubCount === 1 ? 'approval' : 'approvals'}`);
        if (intCount > 0) intakeParts.push(`${format.format(intCount)} internal-only ${intCount === 1 ? 'approval' : 'approvals'}`);
        const scope = isQaPreview ? ' · QA preview coverage is shown separately above' : '';
        field('admin-status').textContent = `${formatDate(report.session)} release audit · ${format.format(report.universe)} stocks · ${intakeParts.join(' · ')}${scope}`;
        const coverage = key => `${format.format(report.coverage[key])} certified`;
        const metrics = [
          ['FPI, DII and promoter pledges', `${format.format(report.ownership.issuer_quarters)} issuer-quarter targets · ${formatDate(report.ownership.prior)} and ${formatDate(report.ownership.quarter)} · ${format.format(report.identity_holds)} identity holds · FPI ${coverage('fpi_change')}, DII ${coverage('dii_change')}, pledge ${coverage('promoter_pledge')}`],
          ['20-session delivery', `${format.format(report.delivery.missing)} bulk reports missing · ${formatDate(report.delivery.first)} to ${formatDate(report.delivery.last)} · ${coverage('delivery_20')}`],
          ['Nifty 500 relative return', `${format.format(report.benchmark.missing)} index closes missing · ${formatDate(report.benchmark.first)} to ${formatDate(report.benchmark.last)} · ${coverage('nifty500_excess')}`],
          ['Official turnover', `${format.format(report.turnover.files)} retained files checked · ${format.format(report.turnover.observations)} observations validated${intCount > 0 ? ' · internal-only policy active' : ''}`],
        ];
        field('admin-sources').replaceChildren(...metrics.map(([name, evidence]) => {
          const item = document.createElement('li');
          const title = document.createElement('strong');
          title.textContent = name;
          const detail = document.createElement('span');
          detail.textContent = evidence;
          item.append(title, detail);
          return item;
        }));
        field('admin-sources').hidden = false;
        field('admin-lookup').hidden = false;
        loaded = true;
      } catch (error) {
        field('admin-status').textContent = error.message;
      } finally {
        loading = false;
      }
    };
    panel.addEventListener('toggle', () => { if (panel.open) loadOverview(); });
    panel.closest('.sb-institutional-filters')?.addEventListener('toggle', event => {
      if (event.currentTarget.open && !panel.open) panel.open = true;
      if (event.currentTarget.open) loadOverview();
    });
    field('admin-lookup').addEventListener('submit', async event => {
      event.preventDefault();
      const symbol = event.currentTarget.elements.symbol.value.trim().toUpperCase();
      stockRequest?.abort();
      if (!/^[A-Z0-9&_.-]{1,32}$/.test(symbol)) {
        stockRequest = null;
        field('admin-stock-evidence').hidden = true;
        field('admin-stock-status').textContent = 'Enter a valid NSE symbol.';
        return;
      }
      const request = new AbortController();
      stockRequest = request;
      const evidence = field('admin-stock-evidence');
      evidence.hidden = true;
      field('admin-stock-status').textContent = 'Checking stock coverage…';
      try {
        const row = await read(`${endpoint}?symbol=${encodeURIComponent(symbol)}`, request.signal);
        if (stockRequest !== request) return;
        field('admin-stock-status').textContent = `${row.symbol} · Quote ${formatDate(row.quote_session)}`;
        evidence.replaceChildren(...Object.entries(labels).flatMap(([key, label]) => {
          const term = document.createElement('dt');
          const value = document.createElement('dd');
          term.textContent = label;
          value.textContent = states[row[key]] || 'Review required';
          return [term, value];
        }));
        evidence.hidden = false;
      } catch (error) {
        if (stockRequest === request) field('admin-stock-status').textContent = error.message;
      }
    });
  }

  const api = {
    BIT_ORDINARY_EQ,
    BIT_PRICE_10,
    BIT_PRICE_50,
    BIT_ADV20_1CR,
    BIT_ADV20_5CR,
    BIT_ADV50_1CR,
    BIT_MIN_50_SESS,
    BIT_FULL_252,
    BIT_NO_SURVEILLANCE,
    BIT_HIGH_DELIVERY,
    SETUP_BREAKOUT,
    SETUP_COILED,
    SETUP_POCKET_PIVOT,
    SETUP_STAGE2,
    SETUP_VCP_HEURISTIC,
    decodeExplorerPayload,
    filterRecords,
    hasInstitutionalEvidence,
    sortRecords,
    paginateRecords,
    toCsv,
    csvPermission,
    planCsvExport,
    prepareSwingScreens,
    loadExplorerUniverse,
  };

  root.StockerboardExplorer = api;
  if (typeof document !== 'undefined' && document.currentScript?.dataset.researchSha256) {
    mountExplorer(document.currentScript.dataset.researchSha256);
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
