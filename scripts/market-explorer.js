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
      if (predicate && !predicate(r)) continue;
      out.push(r);
    }
    return out;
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
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.className = 'tab-btn';
    tab.dataset.proGroup = 'market';
    tab.textContent = 'Market Explorer';
    for (const child of previous.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) child.textContent = child.textContent.replace('Market Explorer', 'Technical screen');
    }
    previous.after(tab);
    const panel = document.createElement('section');
    panel.id = 'tab-full-explorer';
    panel.className = 'tab-content';
    panel.setAttribute('aria-label', 'Full market explorer');
    panel.innerHTML = `
      <div class="table-container">
        <h2>Market Explorer</h2>
        <p role="status" data-status></p>
        <div class="filter-row-top">
          <label>Company <input type="search" data-query placeholder="Name, symbol, or sector"></label>
          <label>Sector <select data-sector><option value="">All sectors</option></select></label>
          <label>Min. average traded value <input type="number" min="0" step="0.1" data-adv placeholder="₹ crore, 20 sessions"></label>
          <label>Max. P/E <input type="number" min="0" step="1" data-pe></label>
          <button type="button" data-csv disabled>Export CSV</button>
        </div>
        <div style="overflow:auto">
          <table><thead><tr><th>Company</th><th>Sector</th><th>EOD price</th><th>Quote date</th>
          <th>Avg. value (₹ Cr)</th><th>RS percentile</th><th>P/E</th></tr></thead><tbody></tbody></table>
        </div>
        <nav aria-label="Explorer pages"><button type="button" data-prev>Previous</button>
        <button type="button" data-next>Next</button></nav>
        <div data-studio></div>
      </div>`;
    technical.after(panel);
    const field = name => panel.querySelector(`[data-${name}]`);
    let data, loading, page = 1, matches = [], predicate;
    const format = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 });
    const numeric = name => field(name).value === '' ? null : field(name).valueAsNumber;
    function draw() {
      if (!data) return;
      matches = filterRecords(data.records, { query: field('query').value, sector: field('sector').value,
        minAdv20Cr: numeric('adv'), maxPe: numeric('pe'), predicate });
      const result = paginateRecords(matches, page);
      page = result.page;
      field('status').textContent = matches.length
        ? `${result.startIndex + 1}–${result.startIndex + result.rows.length} of ${matches.length} matching · ${data.meta.canonical_count} equities · ${data.meta.as_of}`
        : `No companies match these filters · ${data.meta.canonical_count} equities · ${data.meta.as_of}`;
      const body = panel.querySelector('tbody');
      body.replaceChildren();
      for (const row of result.rows) {
        const tr = body.insertRow();
        const link = document.createElement('a');
        link.href = '/?mode=pro#stock/' + encodeURIComponent(row.symbol);
        link.textContent = `${row.name} (${row.symbol})`;
        tr.insertCell().appendChild(link);
        for (const [key, value] of Object.entries({ sector: row.sector, close: row.close,
          price_as_of: row.price_as_of, adv20_cr: row.adv20_cr, rs_pct: row.rs_pct, pe: row.pe })) {
          const cell = tr.insertCell();
          cell.textContent = value == null ? '—' : typeof value === 'number' ? format.format(value) : value;
          if (key === 'adv20_cr' && row.adv_value_basis === 'EST_CLOSE_X_VOL') {
            cell.textContent = '≈' + cell.textContent;
            cell.title = 'Estimated using closing price × volume';
          }
        }
      }
      field('prev').disabled = page === 1;
      field('next').disabled = page === result.totalPages;
      field('csv').disabled = !matches.length;
    }
    tab.addEventListener('click', async () => {
      window.switchTab(panel.id, tab);
      if (data || loading) return;
      field('status').textContent = 'Loading the published market snapshot…';
      loading = true;
      try {
        data = await loadExplorerUniverse(undefined, sha256);
        const sectors = [...new Set(data.records.map(row => row.sector).filter(Boolean))].sort();
        sectors.forEach(sector => field('sector').add(new Option(sector, sector)));
        if (window.StockerboardStudio && window.StockerboardQueryEngine) {
          window.StockerboardStudio.mountPilot(field('studio'), data.records, (nextPredicate, restore) => {
            predicate = nextPredicate;
            if (restore) for (const name of ['query', 'sector', 'adv', 'pe']) field(name).value = '';
            page = 1;
            draw();
          });
        }
        draw();
      } catch (error) {
        field('status').textContent = error.message;
      } finally {
        loading = false;
      }
    });
    for (const name of ['query', 'sector', 'adv', 'pe']) {
      field(name).addEventListener('input', () => { page = 1; draw(); });
    }
    field('prev').addEventListener('click', () => { page -= 1; draw(); });
    field('next').addEventListener('click', () => { page += 1; draw(); });
    field('csv').addEventListener('click', () => {
      const fields = ['symbol', 'name', 'sector', 'close', 'price_as_of', 'adv20_cr', 'adv_value_basis', 'rs_pct', 'pe'];
      const url = URL.createObjectURL(new Blob([toCsv(matches, fields)], { type: 'text/csv;charset=utf-8' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = `stockerboard-explorer-${data.meta.as_of}.csv`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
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
    sortRecords,
    paginateRecords,
    toCsv,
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
