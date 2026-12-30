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
    {
      id: 'weekly', label: 'Weekly', title: 'Short-term momentum', view: 'weekly', sort: 'return_5_session_pct',
      rules: [['official_adv5_cr', '>=', 5, '5-session turnover ≥ ₹5 Cr/day'],
      ['return_5_session_pct', '>=', 1, '5-session return ≥ 1%'],
      ['sma20_dist_pct', '>', 0, 'Close above 20-session average']]
    },
    {
      id: 'monthly', label: 'Monthly', title: 'Trend and delivery', view: 'monthly', sort: 'return_20_session_pct',
      rules: [['adv_value_basis', '=', 'EXCHANGE_TURNOVER', 'Exchange-reported turnover'],
      ['adv20_cr', '>=', 5, '20-session turnover ≥ ₹5 Cr/day'],
      ['return_20_session_pct', '>=', 3, '20-session return ≥ 3%'],
      ['sma50_dist_pct', '>', 0, 'Close above 50-session average'],
      ['deliv_pct_20d', '>=', 35, '20-session delivery ≥ 35%']]
    },
    {
      id: 'quarterly', label: 'Quarterly', title: 'Ownership and trend', view: 'quarterly', sort: 'return_60_session_pct',
      rules: [['ownership_status', '=', 'AVAILABLE', 'Current comparable filings'],
      ['fii_change_pp', '>', 0, 'FPI holding increased'], ['dii_change_pp', '>', 0, 'DII holding increased'],
      ['adv_value_basis', '=', 'EXCHANGE_TURNOVER', 'Exchange-reported turnover'],
      ['adv20_cr', '>=', 5, '20-session turnover ≥ ₹5 Cr/day'],
      ['return_60_session_pct', '>', 0, '60-session return above 0%']]
    },
  ];
  const adminSwingScreens = [
    {
      id: 'monthly_price', label: 'Monthly · Admin', title: 'Price trend (no delivery check)', view: 'monthly_price', sort: 'return_20_session_pct',
      rules: [['adv_value_basis', '=', 'EXCHANGE_TURNOVER', 'Exchange-reported turnover'],
      ['adv20_cr', '>=', 5, '20-session turnover ≥ ₹5 Cr/day'],
      ['return_20_session_pct', '>=', 3, '20-session return ≥ 3%'],
      ['sma50_dist_pct', '>', 0, 'Close above 50-session average']]
    },
    {
      id: 'quarterly_rs', label: 'Quarterly · Admin', title: 'RS & trend (no ownership check)', view: 'quarterly_rs', sort: 'rs_vs_nifty500_pct',
      rules: [['adv_value_basis', '=', 'EXCHANGE_TURNOVER', 'Exchange-reported turnover'],
      ['adv20_cr', '>=', 5, '20-session turnover ≥ ₹5 Cr/day'],
      ['return_60_session_pct', '>', 0, '60-session return above 0%'],
      ['rs_vs_nifty500_pct', '>', 0, 'Excess vs Nifty 500 > 0 pp']]
    },
  ];
  const investorScreens = [
    {
      id: 'weekly_liquid', label: 'Weekly · Liquid', title: 'Short-term momentum with ADV20 ≥ ₹5 Cr', view: 'weekly', sort: 'return_5_session_pct',
      rules: [['official_adv5_cr', '>=', 5, '5-session turnover ≥ ₹5 Cr/day'],
      ['adv20_cr', '>=', 5, '20-session turnover ≥ ₹5 Cr/day'],
      ['return_5_session_pct', '>=', 1, '5-session return ≥ 1%'],
      ['sma20_dist_pct', '>', 0, 'Close above 20-session average']]
    },
    {
      id: 'quality_low_debt', label: 'Quality & Low Debt', title: 'Profitable companies with conservative leverage', view: 'valuation', sort: 'roe',
      rules: [['mcap_cr', '>=', 500, 'Market cap ≥ ₹500 Cr'],
      ['roe', '>=', 15, 'ROE ≥ 15%'],
      ['debt_to_equity', '<=', 0.5, 'Debt / Equity ≤ 0.5']]
    },
    {
      id: 'value_quality', label: 'Value + Quality', title: 'Reasonable multiples with solid ROE', view: 'valuation', sort: 'pe', sortDir: 'asc',
      rules: [['pe', '>', 0, 'Positive earnings'],
      ['pe', '<=', 20, 'P/E ≤ 20×'],
      ['pb', '>', 0, 'Positive book value'],
      ['pb', '<=', 3, 'P/B ≤ 3×'],
      ['roe', '>=', 12, 'ROE ≥ 12%']]
    },
    {
      id: 'liquid_momentum', label: 'Liquid Momentum', title: 'Sustained 20D trend with strong liquidity', view: 'performance', sort: 'return_20_session_pct',
      rules: [['adv20_cr', '>=', 10, '20-session turnover ≥ ₹10 Cr/day'],
      ['return_20_session_pct', '>=', 5, '20-session return ≥ 5%'],
      ['sma50_dist_pct', '>', 0, 'Close above 50-session average']]
    },
    {
      id: 'sma50_pullback', label: 'SMA50 Pullback', title: 'Uptrend stocks resting near their 50-day average', view: 'performance', sort: 'return_60_session_pct',
      rules: [['adv20_cr', '>=', 5, '20-session turnover ≥ ₹5 Cr/day'],
      ['return_60_session_pct', '>', 0, '60-session return > 0%'],
      ['sma50_dist_pct', '>=', -3, 'Within 3% below SMA50'],
      ['sma50_dist_pct', '<=', 3, 'Within 3% above SMA50']]
    },
  ];
  const performanceFields = [
    ['close', 'Close', '₹'], ['return_5_session_pct', '5D %', '%'],
    ['return_20_session_pct', '20D %', '%'], ['return_60_session_pct', '60D %', '%'],
    ['sma20_dist_pct', 'Vs SMA20', '%'], ['sma50_dist_pct', 'Vs SMA50', '%'],
    ['official_adv5_cr', 'ADV5 (Cr)', ''], ['adv20_cr', 'ADV20 (Cr)', ''],
    ['rs_pct', 'RS', ''], ['rs_vs_nifty500_pct', 'Vs N500', ' pp'],
  ];
  const valuationFields = [
    ['mcap_cr', 'Mcap (Cr)', ''], ['close', 'Close', '₹'],
    ['pe', 'P/E', '×'], ['pb', 'P/B', '×'],
    ['roe', 'ROE %', '%'], ['roce', 'ROCE %', '%'], ['debt_to_equity', 'D/E', ''],
    ['adv20_cr', 'ADV20 (Cr)', ''], ['rs_pct', 'RS', ''],
    ['sector', 'Sector', ''],
  ];
  const swingViews = {
    weekly: [['close', 'Close', '₹'], ['mcap_cr', 'Mcap (Cr)', ''],
    ['return_5_session_pct', '5D %', '%'], ['sma20_dist_pct', 'Vs SMA20', '%'],
    ['official_adv5_cr', 'ADV5 (Cr)', ''], ['adv20_cr', 'ADV20 (Cr)', ''],
    ['rs_pct', 'RS', ''], ['pe', 'P/E', '×']],
    monthly: [['close', 'Close', '₹'], ['mcap_cr', 'Mcap (Cr)', ''],
    ['return_20_session_pct', '20D %', '%'], ['sma50_dist_pct', 'Vs SMA50', '%'],
    ...tradingFields.slice(0, 3)],
    monthly_price: [['close', 'Close', '₹'], ['mcap_cr', 'Mcap (Cr)', ''],
    ['return_20_session_pct', '20D %', '%'], ['sma50_dist_pct', 'Vs SMA50', '%'],
    ['adv20_cr', 'ADV20 (Cr)', ''], ['rs_vs_nifty500_pct', 'Vs N500', ' pp']],
    quarterly: [['close', 'Close', '₹'], ['return_60_session_pct', '60D %', '%'], ...ownershipFields.filter(([key]) =>
      ['fii_change_pp', 'dii_change_pp', 'ownership_period'].includes(key)), ['adv20_cr', 'ADV20 (Cr)', '']],
    quarterly_rs: [['close', 'Close', '₹'], ['mcap_cr', 'Mcap (Cr)', ''],
    ['rs_vs_nifty500_pct', 'Vs N500', ' pp'], ['return_60_session_pct', '60D %', '%'],
    ['adv20_cr', 'ADV20 (Cr)', ''], ['sma50_dist_pct', 'Vs SMA50', '%']],
    performance: performanceFields,
    valuation: valuationFields,
  };
  const viewFields = view => swingViews[view] || (view === 'ownership' ? ownershipFields : tradingFields);

  /* Default ordering: the largest listed companies are what a reader expects to see
   * first. Explicit `?sort=` URLs and preset screens still win (see effectiveSort). */
  const DEFAULT_SORT_KEY = 'mcap_cr';
  const DEFAULT_SORT_DIR = 'desc';

  /* Registry names arrive SHOUTING in caps ("TATA CONSULTANCY SERV LT"). Title Case them
   * while preserving market acronyms so 2,600-row scans stay readable. */
  const COMPANY_ACRONYMS = new Set([
    'TCS', 'ITC', 'HDFC', 'ICICI', 'SBI', 'NTPC', 'ONGC', 'BHEL', 'GAIL', 'BEL', 'HAL',
    'L&T', 'M&M', 'WAM', 'IT', 'IIFL', 'PSU', 'BSE', 'NSE', 'NBFC', 'DX', 'SME', 'IPO',
    'REIT', 'AMC', 'GIC', 'IOB', 'PNB', 'LIC', 'CESC', 'DCM', 'IDFC', 'JSW', 'UAE', 'USA',
  ]);
  const COMPANY_ABBREVIATIONS = {
    LT: 'Ltd.', LTD: 'Ltd.', SERV: 'Services', SVCS: 'Services', MGMT: 'Mgmt', MFG: 'Mfg',
    INTL: 'International', INDIA: 'India', CORP: 'Corp.', CO: 'Co.', INDS: 'Industries',
  };
  const COMPANY_LOWER_CONNECTORS = new Set(['and', 'of', 'the', 'for', 'to', 'a', 'an']);

  function formatCompanyName(raw) {
    const text = String(raw == null ? '' : raw).trim();
    if (!text) return '';
    return text.split(/\s+/).map((token, idx) => {
      const upper = token.toUpperCase();
      const bare = upper.replace(/[.,]$/, '');
      if (COMPANY_ABBREVIATIONS[bare]) return COMPANY_ABBREVIATIONS[bare];
      if (COMPANY_ACRONYMS.has(bare)) return bare;
      if (/^\d/.test(token)) return token.toLowerCase();
      if (!/^[A-Za-z]/.test(token)) return token;
      if (idx > 0 && COMPANY_LOWER_CONNECTORS.has(bare.toLowerCase())) return upper.toLowerCase();
      return token.charAt(0).toUpperCase() + token.slice(1).toLowerCase();
    }).join(' ');
  }

  function evaluateScreenList(list, records) {
    return list.map(screen => {
      const covered = row => screen.rules.every(([key, op, expected]) => {
        if (op !== '=') return Number.isFinite(row[key]);
        return row[key] === expected;
      });
      const eligible = records.filter(covered);
      const predicate = row => covered(row) && screen.rules.every(([key, op, expected]) => {
        if (op === '=') return row[key] === expected;
        if (op === '>') return row[key] > expected;
        if (op === '>=') return row[key] >= expected;
        if (op === '<') return row[key] < expected;
        if (op === '<=') return row[key] <= expected;
        return false;
      });
      const matchCount = eligible.filter(predicate).length;
      return {
        ...screen, coverage: eligible.length, matchCount, predicate,
        fields: screen.rules.map(([key]) => key),
        query: screen.rules.map(([key, op, value]) => `${key} ${op} ${JSON.stringify(value)}`).join(' AND ')
      };
    });
  }

  function prepareSwingScreens(records, includeAdmin = false) {
    const list = includeAdmin ? [...swingScreens, ...adminSwingScreens] : swingScreens;
    return evaluateScreenList(list, records);
  }

  function prepareInvestorScreens(records) {
    return evaluateScreenList(investorScreens, records);
  }

  function computeSmaPoints(candles, window = 20) {
    if (!Array.isArray(candles) || candles.length < window) return [];
    const out = [];
    let sum = 0;
    for (let i = 0; i < candles.length; i += 1) {
      sum += Number(candles[i].close);
      if (i >= window) sum -= Number(candles[i - window].close);
      if (i >= window - 1) out.push({ time: candles[i].time, value: Number((sum / window).toFixed(2)) });
    }
    return out;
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
    const minAdv50Cr = Number.isFinite(opts.minAdv50Cr) ? opts.minAdv50Cr : null;
    const maxOffsetPct = Number.isFinite(opts.maxOffsetFromHighPct) ? opts.maxOffsetFromHighPct : null;
    const minPe = Number.isFinite(opts.minPe) ? opts.minPe : null;
    const maxPe = Number.isFinite(opts.maxPe) ? opts.maxPe : null;
    const minMcap = Number.isFinite(opts.minMcap) ? opts.minMcap : null;
    const maxMcap = Number.isFinite(opts.maxMcap) ? opts.maxMcap : null;
    const minPb = Number.isFinite(opts.minPb) ? opts.minPb : null;
    const maxPb = Number.isFinite(opts.maxPb) ? opts.maxPb : null;
    const minRoe = Number.isFinite(opts.minRoe) ? opts.minRoe : null;
    const maxDe = Number.isFinite(opts.maxDe) ? opts.maxDe : null;
    const minRet5 = Number.isFinite(opts.minRet5) ? opts.minRet5 : null;
    const minRet20 = Number.isFinite(opts.minRet20) ? opts.minRet20 : null;
    const minRet60 = Number.isFinite(opts.minRet60) ? opts.minRet60 : null;
    const minTrend = Number.isFinite(opts.minTrendScore) ? opts.minTrendScore : null;
    const predicate = typeof opts.predicate === 'function' ? opts.predicate : null;
    const ranges = (opts.institutionalRanges || []).filter(([, , value]) => Number.isFinite(value));

    const out = [];
    for (let i = 0; i < records.length; i += 1) {
      const r = records[i];
      if (q && !r._search.includes(q)) continue;
      if (sector && r.sector !== sector) continue;
      if (opts.eqOnly && r.series !== 'EQ') continue;
      if (requiredInstBits && (((r.institutional_mask || 0) & requiredInstBits) !== requiredInstBits)) continue;
      if (requiredSetupBits && (((r.setup_mask || 0) & requiredSetupBits) !== requiredSetupBits)) continue;
      if (minRs !== null && !(Number.isFinite(r.rs_pct) && r.rs_pct >= minRs)) continue;
      if (minAdv20Cr !== null && !(Number.isFinite(r.adv20_cr) && r.adv20_cr >= minAdv20Cr)) continue;
      if (minAdv50Cr !== null && !(Number.isFinite(r.adv50_cr) && r.adv50_cr >= minAdv50Cr)) continue;
      if (maxOffsetPct !== null && !(Number.isFinite(r.offset_from_high_pct) && r.offset_from_high_pct >= -Math.abs(maxOffsetPct))) continue;
      if (minPe !== null && !(Number.isFinite(r.pe) && r.pe >= minPe)) continue;
      if (maxPe !== null && !(Number.isFinite(r.pe) && r.pe > 0 && r.pe <= maxPe)) continue;
      if (minMcap !== null && !(Number.isFinite(r.mcap_cr) && r.mcap_cr >= minMcap)) continue;
      if (maxMcap !== null && !(Number.isFinite(r.mcap_cr) && r.mcap_cr <= maxMcap)) continue;
      if (minPb !== null && !(Number.isFinite(r.pb) && r.pb >= minPb)) continue;
      if (maxPb !== null && !(Number.isFinite(r.pb) && r.pb > 0 && r.pb <= maxPb)) continue;
      if (minRoe !== null && !(Number.isFinite(r.roe) && r.roe >= minRoe)) continue;
      if (maxDe !== null && !(Number.isFinite(r.debt_to_equity) && r.debt_to_equity <= maxDe)) continue;
      if (minRet5 !== null && !(Number.isFinite(r.return_5_session_pct) && r.return_5_session_pct >= minRet5)) continue;
      if (minRet20 !== null && !(Number.isFinite(r.return_20_session_pct) && r.return_20_session_pct >= minRet20)) continue;
      if (minRet60 !== null && !(Number.isFinite(r.return_60_session_pct) && r.return_60_session_pct >= minRet60)) continue;
      if (opts.aboveSma20 && !(Number.isFinite(r.sma20_dist_pct) && r.sma20_dist_pct > 0)) continue;
      if (opts.aboveSma50 && !(Number.isFinite(r.sma50_dist_pct) && r.sma50_dist_pct > 0)) continue;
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

  function mountAdminResearch(panel, snapshot, hash) {
    const endpoint = 'https://firestore.googleapis.com/v1/projects/gen-lang-client-0351310802/databases/(default)/documents/';
    const box = document.createElement('details');
    box.hidden = true;
    box.className = 'sb-private-research';
    box.style.cssText = 'margin:16px 0;padding:16px;border:1px solid #719c86;border-radius:14px;background:rgba(70,140,102,.06);color:inherit';
    box.innerHTML = '<summary style="cursor:pointer;font-weight:700">Admin Research · Institutional filters</summary><div role="status" style="margin:12px 0"></div><div data-private-body></div>';
    const message = box.querySelector('[role=status]');
    const body = box.querySelector('[data-private-body]');
    const heading = panel.querySelector('.sb-explorer-head-slim') || panel.querySelector('h2');
    if (heading) heading.after(box); else panel.prepend(box);
    let version = 0, timer, controller, auth;
    function clear() {
      version++; controller?.abort(); clearTimeout(timer);
      box.open = false; box.hidden = true; message.textContent = ''; body.replaceChildren();
    }
    async function read(path, user, signal) {
      const token = await user.getIdToken();
      const response = await fetch(endpoint + path, {
        headers: { Authorization: 'Bearer ' + token },
        cache: 'no-store', credentials: 'omit', redirect: 'error', signal
      });
      if (!response.ok) throw new Error(String(response.status));
      return (await response.json()).fields;
    }
    function render(data) {
      const stocks = new Map(snapshot.records.map(r => [r.symbol, r]));
      if (data.session !== snapshot.meta.as_of || data.gold !== snapshot.meta.gold_run_id ||
        data.explorer !== hash || data.rows.length !== stocks.size ||
        new Set(data.rows.map(row => row[0])).size !== stocks.size ||
        data.rows.some(row => row.length !== 9 || !stocks.has(row[0]))) throw Error('release');
      const labels = ['Min. 20-day turnover (₹ Cr)', 'Min. FPI change (pp)', 'Min. DII change (pp)',
        'Max. promoter pledge (%)', 'Min. delivery (%)', 'Min. excess vs Nifty 500 (pp)', 'Surveillance', 'Basic industry'];
      const make = (parent, tag, text = '') => {
        const el = document.createElement(tag); el.textContent = text; parent.append(el); return el;
      };
      const grid = make(body, 'div');
      grid.style.cssText = 'display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,205px),1fr));gap:14px';
      const available = (value, i) => i < 6 ? Number.isFinite(value) : i === 6 ? ['CLEAR', 'FLAGGED'].includes(value) : !!value;
      const inputs = labels.map((label, i) => {
        const values = data.rows.map(r => r[i + 1]).filter(v => available(v, i));
        const wrap = make(grid, 'label', label);
        wrap.style.cssText = 'display:flex;flex-direction:column;gap:6px;font-size:14px;font-weight:600';
        const field = make(wrap, i < 6 ? 'input' : 'select');
        if (i < 6) { field.type = 'number'; field.step = 'any'; field.placeholder = 'Any value'; }
        else { field.add(new Option('Any', '')); for (const v of [...new Set(values)].sort()) field.add(new Option(v, v)); }
        field.disabled = !values.length;
        field.style.cssText = 'padding:10px;min-height:44px;border-radius:8px;border:1px solid #81968c;min-width:0';
        make(wrap, 'small', values.length ? values.length.toLocaleString('en-IN') + ' covered' : 'No verified data');
        return field;
      });
      const tools = make(body, 'div');
      tools.style.cssText = 'display:flex;gap:10px;flex-wrap:wrap;margin:16px 0;align-items:center';
      const search = make(tools, 'input'); search.type = 'search'; search.placeholder = 'Company or symbol';
      search.setAttribute('aria-label', 'Search admin research'); search.style.cssText = 'padding:10px;max-width:100%;border-radius:8px';
      const button = (label, action) => {
        const b = make(tools, 'button', label); b.type = 'button'; b.onclick = action;
        b.style.cssText = 'padding:10px 14px;border-radius:9px;background:#225740;color:white;border:0;cursor:pointer'; return b;
      };
      let offset = 0;
      button('Clear', () => { search.value = ''; for (const f of inputs) f.value = ''; update(); });
      const prev = button('Previous', () => { offset -= 25; draw(); });
      const next = button('Next', () => { offset += 25; draw(); });
      const scroll = make(body, 'div'); scroll.style.overflowX = 'auto';
      const table = make(scroll, 'table'); table.style.width = '100%';
      const head = make(make(table, 'thead'), 'tr');
      const metrics = ['Turnover ₹ Cr', 'FPI Δ pp', 'DII Δ pp', 'Pledged %', 'Delivery %', 'Excess pp', 'Surveillance', 'Industry'];
      const visible = metrics.map((_, i) => i).filter(i => !inputs[i].disabled);
      for (const label of ['Company', 'Symbol', 'Close ₹', ...visible.map(i => metrics[i])]) make(head, 'th', label);
      const rows = make(table, 'tbody');
      function update() { offset = 0; draw(); }
      function draw() {
        const q = search.value.trim().toUpperCase();
        const filtered = data.rows.filter(r => {
          const s = stocks.get(r[0]);
          return (s.symbol + ' ' + s.name).toUpperCase().includes(q) &&
            inputs.every((f, i) => !f.value || (available(r[i + 1], i) &&
              (i >= 6 ? r[i + 1] === f.value : i === 3 ? r[i + 1] <= Number(f.value) : r[i + 1] >= Number(f.value))));
        }).sort((a, b) => (b[1] ?? -1) - (a[1] ?? -1));
        prev.disabled = offset === 0; next.disabled = offset + 25 >= filtered.length;
        message.textContent = 'Private · ' + data.session + ' · ' + filtered.length + ' matches · ' + visible.length +
          ' of 8 filters available. Missing values are excluded when filtered. Export disabled.';
        rows.replaceChildren();
        for (const r of filtered.slice(offset, offset + 25)) {
          const tr = make(rows, 'tr'), s = stocks.get(r[0]);
          for (const value of [s.name, s.symbol, s.close, ...visible.map(i => r[i + 1])]) {
            const td = make(tr, 'td', typeof value === 'number' ? value.toLocaleString('en-IN', { maximumFractionDigits: 3 }) : value ?? '—');
            td.style.padding = '10px';
          }
        }
        if (!filtered.length) make(make(rows, 'tr'), 'td', 'No companies match. Clear a filter to broaden your search.').colSpan = 3 + visible.length;
      }
      grid.oninput = search.oninput = update; draw();
    }
    async function identify(user) {
      clear();
      if (!user || !user.emailVerified) return;
      controller = new AbortController();
      const id = version;
      try {
        const role = await read('research_admins_v1/' + encodeURIComponent(user.uid), user, controller.signal);
        if (id === version && auth.currentUser === user && role.enabled.booleanValue === true) box.hidden = false;
      } catch { /* Normal accounts have no admin surface. */ }
    }
    box.ontoggle = async () => {
      if (box.hidden) return;
      if (!box.open) { version++; controller?.abort(); clearTimeout(timer); body.replaceChildren(); message.textContent = ''; return; }
      const user = auth.currentUser, id = ++version;
      controller = new AbortController();
      message.textContent = 'Checking private coverage…';
      try {
        const doc = await read('research_private_v1/explorer', user, controller.signal);
        if (id !== version || auth.currentUser !== user || !box.open) return;
        const remaining = Date.parse(doc.expiresAt.timestampValue) - Date.now();
        if (!(remaining > 0)) throw Error('expired');
        render(JSON.parse(doc.payload.stringValue));
        timer = setTimeout(() => identify(auth.currentUser), Math.min(remaining, 300000));
      } catch (e) {
        if (id !== version) return;
        if (e.message === '403' || e.message === '401') return clear();
        body.replaceChildren(); message.textContent = 'Private data is unavailable for this release. Close and reopen to retry.';
      }
    };
    window.addEventListener('pagehide', clear);
    window.addEventListener('stockerboard:signout', clear);
    window.addEventListener('pageshow', e => { if (e.persisted && auth) identify(auth.currentUser); });
    function connect() {
      if (!window.firebase?.apps?.length || !window.firebase.auth) return;
      if (!auth) { auth = window.firebase.auth(); auth.onIdTokenChanged(identify); }
    }
    connect(); window.addEventListener('focus', connect);
    if (!auth) { const poll = setInterval(() => { connect(); if (auth) clearInterval(poll); }, 1500); setTimeout(() => clearInterval(poll), 60000); }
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
      <header class="sb-research-header sb-research-header-compact sb-explorer-head-slim">
        <div class="sb-explorer-title-row">
          <h2 id="sb-explorer-title" tabindex="-1">Market Explorer</h2>
          <select class="sb-mobile-dest-select" data-mobile-dest aria-label="Pro destination"></select>
          <p class="sb-explorer-meta-inline">
            <strong data-kpi-matches>—</strong> <span data-kpi-of hidden>of <span data-kpi-universe>—</span> </span>equities<span data-kpi-date-wrap> · <span data-kpi-date>—</span></span><span class="sb-view-sort-pill" data-view-sort-pill hidden></span>${hasAdminWorklist ? ' · <span class="sb-meta-accent" data-kpi-ready>—</span>' : ''}
          </p>
        </div>
        <div class="sb-research-actions">
          <button class="sb-research-button" type="button" data-toggle-compare aria-pressed="false">Compare</button>
          <details class="sb-explorer-mobile-actions" data-mobile-actions>
            <summary class="sb-research-button" aria-label="Explorer actions" title="More actions">•••</summary>
            <div class="sb-mobile-actions-menu" role="menu">
              <label class="sb-menu-field sb-menu-view-field">Column view
                <select data-m-view aria-label="Column view"></select>
              </label>
              <button class="sb-research-button" type="button" role="menuitem" data-m-compare aria-pressed="false">Compare mode</button>
              <button class="sb-research-button" type="button" role="menuitem" data-open-palette>Commands <kbd class="sb-kbd" aria-hidden="true">Ctrl K</kbd></button>
              <button class="sb-research-button" type="button" role="menuitem" data-csv disabled>Export CSV</button>
              <button class="sb-research-button" type="button" role="menuitem" data-csv-allowed hidden>Export allowed</button>
              <p class="sb-menu-note" data-export-menu-note hidden></p>
              <button class="sb-research-button" type="button" role="menuitem" data-density aria-pressed="false">Compact rows</button>
              <button class="sb-research-button" type="button" role="menuitem" data-m-summary>Market summary</button>
            </div>
          </details>
        </div>
      </header>
      <div class="sb-research-workspace">
        <fieldset class="sb-explorer-toolbar" aria-label="Market filters" data-filters disabled>
          <div class="sb-toolbar-row">
            <label class="sb-search-inline">
              <span class="sb-sr-only">Search company, symbol, or sector</span>
              <input type="search" data-query placeholder="Company, symbol or sector" aria-keyshortcuts="/" autocomplete="off">
            </label>
            <div class="sb-toolbar-actions">
              <button class="sb-research-button sb-filter-trigger" type="button" data-open-filters aria-haspopup="dialog" aria-expanded="false">
                <span data-filter-label>Filters</span>
              </button>
              <details class="sb-quick-screens" data-quick-screens>
                <summary class="sb-research-button"><span class="sb-qs-label-long">Quick screens</span><span class="sb-qs-label-short">Screens</span> <span aria-hidden="true">▾</span></summary>
                <div class="sb-qs-popover">
                  <div class="sb-qs-confirm" data-qs-confirm hidden>
                    <p data-qs-confirm-text></p>
                    <div class="sb-qs-confirm-btns">
                      <button type="button" class="sb-research-button sb-research-primary sb-compact-btn" data-qs-replace>Replace filters</button>
                      <button type="button" class="sb-research-button sb-compact-btn" data-qs-cancel>Keep current</button>
                    </div>
                  </div>
                  <div class="sb-preset-strip" data-swing-screens role="group" aria-label="Quick screens"></div>
                  <details class="sb-unavailable-disclosure" data-unavailable-wrap hidden>
                    <summary data-unavailable-summary>Unavailable</summary>
                    <ul data-unavailable-list></ul>
                  </details>
                  <button class="sb-research-button sb-research-text sb-compact-btn" type="button" data-clear-swing hidden>Clear screen</button>
                </div>
              </details>
              <label class="sb-sort-inline" data-sort-wrap>
                <span class="sb-sr-only">Sort by</span>
                <select data-sort aria-label="Sort results">
                  <option value="mcap_cr:desc">Mcap ↓</option>
                  <option value="adv20_cr:desc">Most traded (ADV20)</option>
                  <option value="return_5_session_pct:desc">5D return ↓</option>
                  <option value="return_20_session_pct:desc">20D return ↓</option>
                  <option value="return_60_session_pct:desc">60D return ↓</option>
                  <option value="rs_pct:desc">Highest RS</option>
                  <option value="roe:desc">Highest ROE</option>
                  <option value="pe:asc">Lowest P/E</option>
                  <option value="pb:asc">Lowest P/B</option>
                  <option value="debt_to_equity:asc">Lowest D/E</option>
                  <option value="close:desc">Highest close</option>
                  <option value="name:asc">Company A–Z</option>
                </select>
              </label>
            </div>
          </div>
        </fieldset>

        <div class="sb-view-bar">
          <div class="sb-view-tabs" role="tablist" aria-label="Table column views" data-view-tabs>
            <button type="button" role="tab" data-view-tab="" aria-selected="true">Overview</button>
            <button type="button" role="tab" data-view-tab="performance" aria-selected="false">Performance</button>
            <button type="button" role="tab" data-view-tab="valuation" aria-selected="false">Valuation &amp; Quality</button>
            <button type="button" role="tab" data-view-tab="filtered" aria-selected="false" hidden>Matched</button>
          </div>
          <div class="sb-view-right" data-view-right>
            <span class="sb-hidden-sort-note" data-hidden-sort-note hidden></span>
            <label class="sb-sr-only" for="sb-columns-select">Column view</label>
            <select id="sb-columns-select" class="sb-compact-select" data-view aria-label="Column view">
              <option value="">Overview</option>
              <option value="performance">Performance</option>
              <option value="valuation">Valuation &amp; Quality</option>
              <option value="weekly">Weekly</option>
              <option value="filtered" hidden>Matched metrics</option>
              <option value="ownership">Ownership</option>
              <option value="trading">Trading quality</option>
              ${swingScreens.filter(s => s.id !== 'weekly').map(({ id, label }) => `<option value="${id}">${label} evidence</option>`).join('')}
              ${hasAdminWorklist ? adminSwingScreens.map(({ id, label }) => `<option value="${id}">${label} evidence</option>`).join('') : ''}
            </select>
            <button class="sb-research-button sb-research-text sb-compact-btn" type="button" data-reset aria-label="Reset all filters" hidden>Reset all</button>
          </div>
        </div>

        <p class="sb-sr-only" role="status" tabindex="-1" data-status>Loading the published market snapshot…</p>
        <p class="sb-offline-banner" role="status" data-offline-banner hidden></p>

        <div class="sb-compare-bar" data-compare-bar hidden aria-live="polite">
          <span data-compare-summary>0 selected</span>
          <div class="sb-research-actions">
            ${hasStudio ? '<button type="button" class="sb-research-button sb-research-primary sb-compact-btn" data-compare-selected>Compare in Studio ↗</button>' : ''}
            <button type="button" class="sb-research-button sb-research-text sb-compact-btn" data-clear-selected>Clear</button>
            <button type="button" class="sb-research-button sb-compact-btn" data-exit-compare>Done</button>
          </div>
        </div>

        <div class="sb-active-chips" data-chips hidden aria-label="Active filters"></div>
        <p class="sb-institutional-note sb-evidence-note" data-evidence-note hidden></p>
        <div class="sb-export-banner" data-export-note hidden>
          <p class="sb-institutional-note" data-export-reason>Export is unavailable for searches or filters using data with restricted download rights.</p>
        </div>
        <div class="sb-explorer-rule" data-active-rule hidden>
          <span>Studio query <code data-query-text></code></span>
          <div class="sb-research-actions">
            ${hasStudio ? '<button class="sb-research-button sb-research-text sb-compact-btn" type="button" data-edit-rule>Edit in Studio</button>' : ''}
            <button class="sb-research-button sb-research-text sb-compact-btn" type="button" data-clear-rule>Remove query</button>
          </div>
        </div>
        <div class="sb-explorer-empty" data-empty hidden>
          <h3 data-empty-title></h3><p data-empty-detail></p>
          <button class="sb-research-button" type="button" data-retry hidden>Retry loading</button>
        </div>
        <div class="sb-explorer-table" data-results hidden>
          <table role="table" aria-label="Market Explorer results">
            <thead role="rowgroup"><tr role="row"></tr></thead>
            <tbody role="rowgroup"></tbody>
          </table>
        </div>
        <footer class="sb-explorer-footer" data-footer hidden>
          <label>Rows per page <select data-size><option value="25" selected>25</option><option value="50">50</option><option value="100">100</option></select></label>
          <nav aria-label="Explorer pages">
            <button class="sb-research-button" type="button" data-first aria-label="First page">«</button>
            <button class="sb-research-button" type="button" data-prev>Previous</button>
            <span class="sb-page-jump">Page <input type="number" min="1" value="1" data-page-input aria-label="Jump to page"> <span data-page-total>of 1</span></span>
            <button class="sb-research-button" type="button" data-next>Next</button>
            <button class="sb-research-button" type="button" data-last aria-label="Last page">»</button>
          </nav>
        </footer>
      </div>
      <div class="sb-filter-drawer-backdrop" data-filter-backdrop hidden></div>
      <aside class="sb-filter-drawer" data-filter-drawer role="dialog" aria-modal="true" aria-label="All filters" hidden>
        <header class="sb-drawer-head">
          <div>
            <h3>Filters</h3>
            <p data-filter-state role="status">All companies</p>
          </div>
          <button type="button" class="sb-research-button" data-close-filters aria-label="Close filters">×</button>
        </header>
        <div class="sb-filter-drawer-body">
          <section class="sb-fd-section">
            <h4>Market &amp; industry</h4>
            <div class="sb-fd-grid">
              <div class="sb-fd-full">
                <span class="sb-fd-sublabel">Market cap</span>
                <div class="sb-cap-group" role="group" aria-label="Market cap bucket" data-cap-group>
                  <button type="button" data-cap="" aria-pressed="true">All caps</button>
                  <button type="button" data-cap="large" aria-pressed="false" title="≥ ₹20,000 Cr">Large</button>
                  <button type="button" data-cap="mid" aria-pressed="false" title="₹5,000 – 20,000 Cr">Mid</button>
                  <button type="button" data-cap="small" aria-pressed="false" title="₹500 – 5,000 Cr">Small</button>
                  <button type="button" data-cap="micro" aria-pressed="false" title="< ₹500 Cr">Micro</button>
                </div>
              </div>
              <label class="sb-check-row sb-fd-full" title="Show ordinary EQ series only (exclude BE/BZ/trade-to-trade)">
                <input type="checkbox" data-eq-only><span>Ordinary EQ series only</span>
              </label>
              <label>Sector <select data-sector><option value="">All sectors</option></select></label>
              ${hasAdminWorklist ? `<label>Basic industry <select data-industry aria-describedby="sb-count-industry"><option value="">All industries</option></select><span class="sb-filter-coverage" id="sb-count-industry" data-count-industry></span></label>` : ''}
            </div>
          </section>
          <section class="sb-fd-section">
            <h4>Price &amp; performance</h4>
            <div class="sb-fd-grid">
              <label>Min. 5D return (%) <input type="number" step="0.5" data-minret5 placeholder="Any" data-cov-key="return_5_session_pct"><span class="sb-filter-coverage" data-fstat-minret5></span></label>
              <label>Min. 20D return (%) <input type="number" step="0.5" data-minret20 placeholder="Any" data-cov-key="return_20_session_pct"><span class="sb-filter-coverage" data-fstat-minret20></span></label>
              <label>Min. 60D return (%) <input type="number" step="0.5" data-minret60 placeholder="Any" data-cov-key="return_60_session_pct"><span class="sb-filter-coverage" data-fstat-minret60></span></label>
              <label>Max. % from 52W high <input type="number" min="0" max="100" step="0.5" data-maxhigh placeholder="Any" data-cov-key="offset_from_high_pct"><span class="sb-filter-coverage" data-fstat-maxhigh></span></label>
            </div>
          </section>
          <section class="sb-fd-section">
            <h4>Quality &amp; growth</h4>
            <div class="sb-fd-grid">
              <label>Min. ROE (%) <input type="number" step="0.5" data-minroe placeholder="Any" data-cov-key="roe"><span class="sb-filter-coverage" data-fstat-minroe></span></label>
              <label>Max. Debt / Equity <input type="number" min="0" step="0.1" data-maxde placeholder="Any" data-cov-key="debt_to_equity"><span class="sb-filter-coverage" data-fstat-maxde></span></label>
            </div>
          </section>
          <section class="sb-fd-section">
            <h4>Valuation</h4>
            <div class="sb-fd-grid">
              <label>Min. P/E <input type="number" min="0" step="1" data-minpe placeholder="Any" data-cov-key="pe"><span class="sb-filter-coverage" data-fstat-minpe></span></label>
              <label>Max. P/E <input type="number" min="0" step="1" data-pe placeholder="Any" data-cov-key="pe"><span class="sb-filter-coverage" data-fstat-pe></span></label>
              <label>Min. P/B <input type="number" min="0" step="0.1" data-minpb placeholder="Any" data-cov-key="pb"><span class="sb-filter-coverage" data-fstat-minpb></span></label>
              <label>Max. P/B <input type="number" min="0" step="0.1" data-maxpb placeholder="Any" data-cov-key="pb"><span class="sb-filter-coverage" data-fstat-maxpb></span></label>
            </div>
          </section>
          <section class="sb-fd-section">
            <h4>Technicals</h4>
            <div class="sb-fd-grid">
              <label>Min. RS %ile (0–99) <input type="number" min="0" max="99" step="1" data-minrs placeholder="Any" data-cov-key="rs_pct"><span class="sb-filter-coverage" data-fstat-minrs></span></label>
              <label>Min. trend score <input type="number" min="0" max="100" step="1" data-mintrend placeholder="Any" data-cov-key="trend_score"><span class="sb-filter-coverage" data-fstat-mintrend></span></label>
              <label class="sb-check-row"><input type="checkbox" data-above-sma20><span>Close above SMA20</span></label>
              <label class="sb-check-row"><input type="checkbox" data-above-sma50><span>Close above SMA50</span></label>
            </div>
          </section>
          <section class="sb-fd-section">
            <h4>Liquidity &amp; risk</h4>
            <div class="sb-fd-grid">
              <label>Min. Mcap (₹ Cr) <input type="number" min="0" step="100" data-minmcap placeholder="Any" data-cov-key="mcap_cr"><span class="sb-filter-coverage" data-fstat-minmcap></span></label>
              <label>Max. Mcap (₹ Cr) <input type="number" min="0" step="100" data-maxmcap placeholder="Any" data-cov-key="mcap_cr"><span class="sb-filter-coverage" data-fstat-maxmcap></span></label>
              <label>Min. ADV20 (₹ Cr) <input type="number" min="0" step="0.5" data-adv placeholder="Any" data-cov-key="adv20_cr"><span class="sb-filter-coverage" data-fstat-adv></span></label>
              <label>Min. ADV50 (₹ Cr) <input type="number" min="0" step="0.5" data-adv50 placeholder="Any" data-cov-key="adv50_cr"><span class="sb-filter-coverage" data-fstat-adv50></span></label>
              ${hasAdminWorklist ? `
              <label>Turnover basis <select data-turnover aria-describedby="sb-count-turnover"><option value="">Any basis</option><option value="official">Verified exchange turnover</option></select><span class="sb-filter-coverage" id="sb-count-turnover" data-count-turnover></span></label>
              <label>Surveillance <select data-surveillance aria-describedby="sb-count-surveillance"><option value="">Any status</option><option value="CLEAR">Verified clear</option><option value="FLAGGED">Reported restriction</option><option value="UNAVAILABLE">Unknown</option></select><span class="sb-filter-coverage" id="sb-count-surveillance" data-count-surveillance></span></label>` : ''}
            </div>
          </section>
          ${hasAdminWorklist ? `
          <section class="sb-fd-section sb-institutional-filters">
            <h4>Ownership (Admin)</h4>
            <p class="sb-institutional-note" data-coverage></p>
            <div class="sb-fd-grid">
              ${screenFields.map(([id, , label, , min, max]) => `
                <label>${label}<input type="number" data-${id} min="${min}" max="${max}" step="0.01" placeholder="Any" aria-describedby="sb-count-${id}">
                  <span class="sb-filter-coverage" id="sb-count-${id}" data-count-${id}></span></label>
              `).join('')}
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
            <details class="sb-explorer-more" data-market-flows hidden>
              <summary>Market-wide FPI and DII flows</summary>
              <p class="sb-institutional-note" data-flow-summary></p>
            </details>
          </section>` : ''}
        </div>
        <footer class="sb-filter-drawer-foot">
          <button type="button" class="sb-research-button" data-cancel-filters>Cancel</button>
          <button type="button" class="sb-research-button" data-drawer-clear>Clear filters</button>
          <button type="button" class="sb-research-button sb-research-primary" data-apply-filters>Show matches</button>
        </footer>
      </aside>`;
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
    const extraFilterIds = ['minmcap', 'maxmcap', 'adv', 'adv50', 'minpe', 'pe', 'minpb', 'maxpb', 'minroe', 'maxde', 'minrs', 'minret5', 'minret20', 'minret60', 'maxhigh', 'mintrend'];
    const checkboxFilterIds = ['eq-only', 'above-sma20', 'above-sma50'];
    const institutionalFilterIds = hasAdminWorklist ? ['turnover', 'surveillance', 'industry', ...screenFields.map(([id]) => id)] : [];
    const filterNames = ['query', 'sector', ...extraFilterIds, ...institutionalFilterIds];
    const body = panel.querySelector('tbody');
    const tableHead = panel.querySelector('thead tr');
    const overviewHeaderMeta = [
      ['name', 'Company', ''],
      ['close', 'Close', 'sb-explorer-number'],
      ['return_5_session_pct', '5D %', 'sb-explorer-number'],
      ['return_20_session_pct', '20D %', 'sb-explorer-number'],
      ['mcap_cr', 'Market cap (₹ Cr)', 'sb-explorer-number'],
      ['pe', 'P/E', 'sb-explorer-number'],
      ['roe', 'ROE %', 'sb-explorer-number'],
      ['rs_pct', 'RS', 'sb-explorer-number'],
    ];
    const COLUMN_DEFINITIONS = {
      name: 'Company name and NSE symbol',
      close: 'Latest closing price (₹)',
      return_5_session_pct: '5-session price return (%)',
      return_20_session_pct: '20-session price return (%)',
      return_60_session_pct: '60-session price return (%)',
      mcap_cr: 'Market capitalization (₹ crore)',
      pe: 'Price-to-earnings ratio (×)',
      pb: 'Price-to-book ratio (×)',
      roe: 'Return on equity (%)',
      debt_to_equity: 'Debt-to-equity ratio',
      rs_pct: 'Relative strength percentile (0–99, 253 sessions)',
      adv20_cr: '20-session average daily traded value (₹ crore)',
      adv50_cr: '50-session average daily traded value (₹ crore)',
      official_adv5_cr: '5-session official exchange turnover (₹ crore)',
      sma20_dist_pct: 'Distance from 20-session simple moving average (%)',
      sma50_dist_pct: 'Distance from 50-session simple moving average (%)',
      fii_pct: 'Foreign portfolio investor holding (%)',
      fii_change_pp: 'QoQ FPI holding change (percentage points)',
      dii_pct: 'Domestic institutional investor holding (%)',
      dii_change_pp: 'QoQ DII holding change (percentage points)',
      deliv_pct_20d: '20-session delivery percentage (%)',
    };
    const isExplorerActive = () => panel.classList.contains('active');
    const syncExplorerModeClass = () => {
      document.getElementById('intermediateTerminal')?.classList.toggle('is-explorer-active', isExplorerActive());
    };
    syncExplorerModeClass();
    new MutationObserver(syncExplorerModeClass).observe(panel, { attributes: true, attributeFilter: ['class'] });

    // Mobile single Pro destination selector (mirrors .tab-bar routes grouped by section)
    const mobileDest = field('mobile-dest');
    const destGroupLabels = {
      market: 'Market screens',
      patterns: 'Patterns',
      stockme: 'Stockerboard analysis',
      growth: 'Growth Leaders',
      research: 'Learn & research',
      workspace: 'My workspace',
    };
    const rebuildMobileDest = () => {
      if (!mobileDest) return;
      const tabBar = document.querySelector('#intermediateTerminal .tab-bar');
      if (!tabBar) return;
      const groups = new Map();
      tabBar.querySelectorAll('.tab-btn').forEach(btn => {
        const grp = (btn.dataset.proGroup || 'market').split(/\s+/)[0];
        if (!groups.has(grp)) groups.set(grp, []);
        groups.get(grp).push(btn);
      });
      const frag = document.createDocumentFragment();
      for (const [grp, btns] of groups.entries()) {
        const og = document.createElement('optgroup');
        og.label = destGroupLabels[grp] || grp;
        btns.forEach(btn => {
          const target = btn.getAttribute('aria-controls') || '';
          const rawLabel = [...btn.childNodes]
            .filter(n => n.nodeType === Node.TEXT_NODE)
            .map(n => n.textContent.trim())
            .join(' ')
            .replace(/^[\s\uFE0F\u200d\p{Extended_Pictographic}]+/u, '')
            .trim() || btn.textContent.trim();
          const opt = new Option(rawLabel, target || btn.id);
          opt.dataset.btnId = btn.id || '';
          og.append(opt);
        });
        frag.append(og);
      }
      mobileDest.replaceChildren(frag);
      mobileDest.value = 'tab-full-explorer';
    };
    if (mobileDest) {
      rebuildMobileDest();
      mobileDest.addEventListener('change', () => {
        const opt = mobileDest.selectedOptions[0];
        const target = mobileDest.value;
        if (target === 'tab-full-explorer') return;
        const btn = (opt?.dataset?.btnId && document.getElementById(opt.dataset.btnId))
          || document.querySelector(`#intermediateTerminal .tab-bar [aria-controls="${target}"]`);
        if (btn) btn.click();
        else if (typeof root.switchTab === 'function') root.switchTab(target);
        root.setTimeout(() => { mobileDest.value = 'tab-full-explorer'; }, 50);
      });
    }

    const filterDrawer = field('filter-drawer');
    const filterBackdrop = field('filter-backdrop');
    const openFiltersBtn = field('open-filters');
    let filterDraftSnapshot = null;
    let drawerOpen = false;
    let draftClearsRule = false;
    const validateFilterRanges = () => {
      const ids = [...extraFilterIds, ...(hasAdminWorklist ? screenFields.map(([id]) => id) : [])];
      for (const [low, high, label] of [['minmcap','maxmcap','market cap'], ['minpe','pe','P/E'], ['minpb','maxpb','P/B']]) {
        const min = field(low), max = field(high);
        max.setCustomValidity(!min.disabled && min.valueAsNumber > max.valueAsNumber
          ? `Maximum ${label} must be at least the minimum.` : '');
      }
      const invalid = ids.filter(id => !field(id).disabled && !field(id).validity.valid);
      for (const id of ids) field(id).setAttribute('aria-invalid', String(invalid.includes(id)));
      return invalid;
    };
    const inerted = new Set();
    const setBackgroundInert = (active) => {
      if (!active) {
        for (const child of inerted) child.removeAttribute('inert');
        inerted.clear();
        return;
      }
      for (let branch = filterDrawer; branch && branch !== document.body; branch = branch.parentElement) {
        for (const child of branch.parentElement?.children || []) {
          if (child === branch || child === filterBackdrop || child.hasAttribute('inert')) continue;
          child.setAttribute('inert', '');
          inerted.add(child);
        }
      }
    };
    const captureFilterDraft = () => ({
      values: Object.fromEntries(filterNames.map(name => [name, field(name)?.value ?? ''])),
      checks: Object.fromEntries(checkboxFilterIds.map(id => [id, Boolean(field(id)?.checked)])),
      activeCap,
      activeSwingId: activeSwing?.id || null,
      columnView: field('view').value,
      page,
      scrollY: root.scrollY || 0,
    });
    const restoreFilterDraft = (snap) => {
      if (!snap) return;
      filterNames.forEach(name => { if (field(name) && name in snap.values) field(name).value = snap.values[name]; });
      checkboxFilterIds.forEach(id => { if (field(id) && id in snap.checks) field(id).checked = snap.checks[id]; });
      activeCap = snap.activeCap || '';
      syncCapButtons();
      const restoredSwing = snap.activeSwingId ? swingOptions.find(s => s.id === snap.activeSwingId) || null : null;
      if (restoredSwing !== activeSwing) selectSwing(restoredSwing, false);
      field('view').value = snap.columnView;
      page = snap.page || 1;
      draw();
    };
    const computeDraftProjection = () => {
      if (!data) return;
      const invalidRanges = validateFilterRanges();
      const base = filterRecords(data.records, {
        query: field('query').value,
        sector: field('sector').value,
        eqOnly: field('eq-only').checked,
        minMcap: numeric('minmcap'),
        maxMcap: numeric('maxmcap'),
        minAdv20Cr: numeric('adv'),
        minAdv50Cr: numeric('adv50'),
        minRs: numeric('minrs'),
        maxOffsetFromHighPct: numeric('maxhigh'),
        minPe: numeric('minpe'),
        maxPe: numeric('pe'),
        minPb: numeric('minpb'),
        maxPb: numeric('maxpb'),
        minRoe: numeric('minroe'),
        maxDe: numeric('maxde'),
        minRet5: numeric('minret5'),
        minRet20: numeric('minret20'),
        minRet60: numeric('minret60'),
        aboveSma20: field('above-sma20').checked,
        aboveSma50: field('above-sma50').checked,
        minTrendScore: numeric('mintrend'),
        predicate: row => (draftClearsRule || !predicate || predicate(row)) && (!activeSwing || activeSwing.predicate(row)),
      });
      const institutional = hasAdminWorklist ? {
        officialTurnover: Boolean(field('turnover').value), surveillance: field('surveillance').value,
        industry: field('industry').value,
        institutionalRanges: screenFields.filter(([id]) => !field(id).disabled && field(id).validity.valid && Number.isFinite(numeric(id)))
          .map(([id, key, , bound]) => [key, bound, numeric(id)])
      } : { officialTurnover: false, surveillance: '', industry: '', institutionalRanges: [] };
      const selectedKeys = new Set(institutional.institutionalRanges.map(([key]) => key));
      if (institutional.officialTurnover) selectedKeys.add('adv20_cr');
      if (institutional.surveillance) selectedKeys.add('surveillance_status');
      if (institutional.industry) selectedKeys.add('basic_industry');
      const projected = invalidRanges.length ? [] : (selectedKeys.size ? filterRecords(base, institutional) : base);
      field('filter-state').textContent = invalidRanges.length ? field(invalidRanges[0]).validationMessage : `${format.format(projected.length)} matching`;
      field('apply-filters').textContent = invalidRanges.length ? 'Fix values' : `Show ${format.format(projected.length)} matches`;
    };
    const setFilterDrawer = (show, { commit = false } = {}) => {
      if (show) {
        if (quickScreensEl) quickScreensEl.open = false;
        if (mobileActions) mobileActions.open = false;
        filterDraftSnapshot = captureFilterDraft();
        drawerOpen = true;
        filterDrawer.hidden = false;
        filterBackdrop.hidden = false;
        openFiltersBtn.setAttribute('aria-expanded', 'true');
        setBackgroundInert(true);
        computeDraftProjection();
        field('close-filters').focus();
      } else {
        if (commit) {
          const invalid = validateFilterRanges();
          if (invalid.length) {
            field(invalid[0]).reportValidity();
            return;
          }
          if (draftClearsRule) clearRule();
        }
        draftClearsRule = false;
        const snap = filterDraftSnapshot;
        filterDraftSnapshot = null;
        drawerOpen = false;
        filterDrawer.hidden = true;
        filterBackdrop.hidden = true;
        openFiltersBtn.setAttribute('aria-expanded', 'false');
        setBackgroundInert(false);
        if (!commit && snap) {
          restoreFilterDraft(snap);
          openFiltersBtn.focus();
          if (Number.isFinite(snap.scrollY)) {
            try { root.scrollTo({ top: snap.scrollY, behavior: 'instant' }); } catch (_e) { root.scrollTo(0, snap.scrollY); }
          }
        } else if (commit) {
          page = 1;
          draw();
          field('status')?.focus();
        }
      }
    };
    openFiltersBtn.addEventListener('click', () => setFilterDrawer(filterDrawer.hidden));
    const dismissFilters = () => { if (drawerOpen) setFilterDrawer(false); };
    root.addEventListener('popstate', dismissFilters);
    root.addEventListener('hashchange', dismissFilters);
    field('close-filters').addEventListener('click', () => setFilterDrawer(false, { commit: false }));
    field('cancel-filters')?.addEventListener('click', () => setFilterDrawer(false, { commit: false }));
    field('apply-filters').addEventListener('click', () => setFilterDrawer(false, { commit: true }));
    filterBackdrop.addEventListener('click', () => setFilterDrawer(false, { commit: false }));

    const quickScreensEl = field('quick-screens');
    if (quickScreensEl) {
      const qsSummary = quickScreensEl.querySelector('summary');
      document.addEventListener('click', (e) => {
        if (quickScreensEl.open && !quickScreensEl.contains(e.target)) quickScreensEl.open = false;
      });
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && quickScreensEl.open) {
          e.preventDefault();
          e.stopPropagation();
          quickScreensEl.open = false;
          qsSummary?.focus();
        }
      });
    }
    const mobileActions = field('mobile-actions');
    const menuViewSel = field('m-view');
    if (menuViewSel && field('view')) {
      menuViewSel.innerHTML = field('view').innerHTML;
      menuViewSel.addEventListener('change', () => {
        field('view').value = menuViewSel.value;
        viewSelected = true;
        draw();
        if (mobileActions) mobileActions.open = false;
      });
    }
    if (mobileActions) {
      const mSummary = mobileActions.querySelector('summary');
      field('open-palette')?.addEventListener('click', () => { mobileActions.open = false; root.StockerboardPalette?.open?.(); });
      field('m-compare')?.addEventListener('click', () => { mobileActions.open = false; setCompareMode(!compareMode); });
      field('m-summary')?.addEventListener('click', () => { mobileActions.open = false; document.getElementById('proOverviewToggle')?.click(); });
      field('density')?.addEventListener('click', () => { mobileActions.open = false; });
      field('csv')?.addEventListener('click', () => { mobileActions.open = false; });
      field('csv-allowed')?.addEventListener('click', () => { mobileActions.open = false; });
      document.addEventListener('click', (e) => {
        if (mobileActions.open && !mobileActions.contains(e.target)) mobileActions.open = false;
      });
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && mobileActions.open) {
          e.preventDefault();
          e.stopPropagation();
          mobileActions.open = false;
          mSummary?.focus();
        }
      });
    }
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !filterDrawer.hidden) {
        e.preventDefault();
        e.stopPropagation();
        setFilterDrawer(false, { commit: false });
      }
    });
    const CAP_BUCKETS = {
      large: [20000, null],
      mid: [5000, 20000],
      small: [500, 5000],
      micro: [null, 500],
    };
    let activeCap = '';
    const syncCapButtons = () => {
      field('cap-group').querySelectorAll('button').forEach(btn => {
        btn.setAttribute('aria-pressed', String(btn.dataset.cap === activeCap));
      });
    };
    field('cap-group').querySelectorAll('button').forEach(btn => {
      btn.addEventListener('click', () => {
        activeCap = activeCap === btn.dataset.cap && btn.dataset.cap !== '' ? '' : btn.dataset.cap;
        const bounds = CAP_BUCKETS[activeCap];
        field('minmcap').value = bounds && bounds[0] != null ? String(bounds[0]) : '';
        field('maxmcap').value = bounds && bounds[1] != null ? String(bounds[1]) : '';
        syncCapButtons();
        if (drawerOpen) computeDraftProjection();
        else { page = 1; draw(); }
      });
    });

    // Move Sort control cleanly between toolbar (mobile 3-action row) and view bar (desktop)
    const sortWrap = field('sort-wrap');
    const toolbarActions = panel.querySelector('.sb-toolbar-actions');
    const viewRight = field('view-right');
    const sortQuery = typeof root.matchMedia === 'function' ? root.matchMedia('(max-width: 767px)') : null;
    const syncSortPlacement = () => {
      if (!sortWrap || !toolbarActions || !viewRight) return;
      if (sortQuery?.matches) {
        if (sortWrap.parentElement !== toolbarActions) toolbarActions.append(sortWrap);
      } else if (sortWrap.parentElement !== viewRight) {
        viewRight.insertBefore(sortWrap, field('reset'));
      }
    };
    if (sortQuery) {
      if (typeof sortQuery.addEventListener === 'function') sortQuery.addEventListener('change', syncSortPlacement);
      else if (typeof sortQuery.addListener === 'function') sortQuery.addListener(syncSortPlacement);
      syncSortPlacement();
    }

    const syncViewTabs = (curView) => {
      field('view-tabs').querySelectorAll('[data-view-tab]').forEach(btn => {
        const isMatched = btn.dataset.viewTab === 'filtered';
        if (isMatched) btn.hidden = field('view').querySelector('[value="filtered"]').hidden;
        btn.setAttribute('aria-selected', String(btn.dataset.viewTab === curView));
      });
      if (menuViewSel && menuViewSel.value !== curView) menuViewSel.value = curView;
    };
    field('view-tabs').querySelectorAll('[data-view-tab]').forEach(btn => {
      btn.addEventListener('click', () => {
        field('view').value = btn.dataset.viewTab;
        viewSelected = true;
        draw();
      });
    });
    const selectedSymbols = new Set();
    let compareMode = false;
    const setCompareMode = (active) => {
      compareMode = Boolean(active);
      field('toggle-compare')?.setAttribute('aria-pressed', String(compareMode));
      field('m-compare')?.setAttribute('aria-pressed', String(compareMode));
      syncCompareBar();
    };
    field('toggle-compare')?.addEventListener('click', () => setCompareMode(!compareMode));
    field('exit-compare')?.addEventListener('click', () => {
      setCompareMode(false);
      const trigger = field('toggle-compare');
      (trigger?.getClientRects().length ? trigger : mobileActions?.querySelector('summary'))?.focus();
    });
    const syncCompareBar = () => {
      const bar = field('compare-bar');
      panel.classList.toggle('is-compare-mode', compareMode);
      bar.hidden = !compareMode;
      const list = [...selectedSymbols];
      const visibleSet = new Set(matches.map(r => r.symbol));
      const hiddenCount = list.filter(s => !visibleSet.has(s)).length;
      const hiddenNote = hiddenCount ? ` · ${hiddenCount} filtered out` : '';
      field('compare-summary').textContent = list.length
        ? `${list.length} selected · ${list.join(', ')}${hiddenNote}${list.length < 2 ? ' (pick 2–4)' : ''}`
        : 'Select 2–4 companies to compare in Studio';
      const cmpSelBtn = field('compare-selected');
      if (cmpSelBtn) cmpSelBtn.disabled = list.length < 2;
    };
    field('clear-selected').addEventListener('click', () => {
      selectedSymbols.clear();
      syncCompareBar();
      body.querySelectorAll('.sb-row-select').forEach(cb => { cb.checked = false; });
    });
    field('compare-selected')?.addEventListener('click', () => {
      const list = [...selectedSymbols];
      if (list.length < 2 || !studioPanel || !studioTab) return;
      open(studioPanel, studioTab, true);
      const inputs = studioPanel.querySelectorAll('[data-first],[data-second],[data-third],[data-fourth]');
      inputs.forEach((inp, i) => { inp.value = list[i] || ''; inp.dispatchEvent(new Event('input')); });
      studioPanel.querySelector('[data-compare-form]')?.requestSubmit();
    });
    const DENSITY_KEY = 'stockerboard_explorer_density_v1';
    let sortKey = '', sortDir = 'desc', totalPages = 1;
    let compactMode = false;
    try { compactMode = root.localStorage?.getItem(DENSITY_KEY) === 'compact'; } catch (_e) { /* noop */ }
    const applyDensity = () => {
      panel.classList.toggle('is-compact', compactMode);
      const dBtn = field('density');
      if (dBtn) {
        dBtn.setAttribute('aria-pressed', String(compactMode));
        dBtn.textContent = compactMode ? 'Comfortable rows' : 'Compact rows';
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
    /* Uniform per-metric decimal precision so columns scan cleanly (plan 2.1):
     * returns / ROE / SMA distance 1 dp, P/E & P/B 1 dp, D/E 2 dp, RS integer,
     * FPI/DII changes 2 dp, ADV 1 dp, market cap integer ₹ Cr (₹1.25 L Cr above 1 lakh Cr). */
    const fmt1 = new Intl.NumberFormat('en-IN', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
    const fmt2 = new Intl.NumberFormat('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const fmtInt = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 });
    const SIGNED_METRIC_RE = /(?:^return_|_return_pct$|_dist_pct$|_change_pp$|^rs_vs_nifty)/;
    const compactCr = v => Math.abs(v) >= 100000 ? `${fmt2.format(v / 100000)}L` : fmtInt.format(v);
    const metricText = (key, value, unit) => {
      if (!Number.isFinite(value)) return '—';
      if (key === 'close') return rupees.format(value);
      if (key === 'mcap_cr') return compactCr(value);
      if (key === 'rs_pct') return fmtInt.format(Math.round(value));
      if (key === 'pe' || key === 'pb') return `${fmt1.format(value)}×`;
      if (key === 'debt_to_equity') return fmt2.format(value);
      const signed = text => (SIGNED_METRIC_RE.test(key) && value > 0 ? `+${text}` : text);
      if (/_change_pp$/.test(key)) return signed(`${fmt2.format(value)} pp`);
      if (unit === '%' || unit === ' pp') return signed(`${fmt1.format(value)}${unit}`);
      return `${fmt2.format(value)}${unit || ''}`;
    };
    const numeric = name => field(name).value === '' ? null : field(name).valueAsNumber;
    const fieldsForView = view => view === 'filtered' ? matchedFields : viewFields(view);
    const open = (view, button, focus = false) => {
      root.switchTab(view.id, button);
      if (focus) view.querySelector('h2')?.focus();
      load();
    };

    /* One source of truth for ordering: an explicit user sort wins, then the active preset
     * screen's own sort, otherwise the Market Cap default (plan 2.1). */
    function effectiveSort() {
      if (sortKey) return [sortKey, sortDir];
      if (activeSwing?.sort) return [activeSwing.sort, activeSwing.sortDir || 'desc'];
      return [DEFAULT_SORT_KEY, DEFAULT_SORT_DIR];
    }

    function setSortControl() {
      const select = field('sort');
      select.querySelector('[data-custom-sort]')?.remove();
      const [key, dir] = effectiveSort();
      const value = `${key}:${dir}`;
      if (![...select.options].some(option => option.value === value)) {
        const label = [...overviewHeaderMeta, ...fieldsForView(field('view').value), ...ownershipFields, ...tradingFields]
          .find(([name]) => name === key)?.[1] || 'Selected column';
        const option = new Option(`${label} ${dir === 'asc' ? '↑' : '↓'}`, value);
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
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.className = 'sb-row-select';
      cb.checked = selectedSymbols.has(row.symbol);
      cb.setAttribute('aria-label', `Select ${row.symbol} to compare`);
      cb.addEventListener('change', () => {
        if (cb.checked) {
          if (selectedSymbols.size >= 4) {
            cb.checked = false;
            field('compare-summary').textContent = 'Four companies selected. Deselect one to add another.';
            return;
          }
          selectedSymbols.add(row.symbol);
        } else {
          selectedSymbols.delete(row.symbol);
        }
        syncCompareBar();
      });
      const link = document.createElement('a');
      link.href = '/?mode=pro#stock/' + encodeURIComponent(row.symbol);
      // Title Case keeps a 2,600-row scan readable; the raw registry name stays in the tooltip.
      link.textContent = formatCompanyName(row.name) || row.symbol;
      link.title = row.name || row.symbol;
      const subRow = document.createElement('span');
      subRow.className = 'sb-company-sub';
      const symText = document.createElement('span');
      symText.className = 'sb-company-sym';
      symText.textContent = row.symbol;
      subRow.append(symText);
      if (row.series && row.series !== 'EQ') {
        const ser = document.createElement('span');
        ser.className = 'sb-mini-badge is-warn';
        ser.textContent = row.series;
        ser.title = `Series ${row.series} (restricted / trade-to-trade)`;
        subRow.append(ser);
      }
      if (data?.meta?.as_of && row.price_as_of && row.price_as_of !== data.meta.as_of) {
        const sd = document.createElement('span');
        sd.className = 'sb-mini-badge is-stale';
        sd.textContent = formatDate(row.price_as_of);
        sd.title = `Earlier quote date vs snapshot ${formatDate(data.meta.as_of)}`;
        subRow.append(sd);
      }
      if (Number.isFinite(row.adv20_cr) && row.adv20_cr < 2) {
        const liq = document.createElement('span');
        // Neutral, muted pill — BE/series risk stays the only amber badge in the row.
        liq.className = 'sb-mini-badge is-muted';
        liq.textContent = 'Thin';
        liq.title = `20-session avg traded value ₹${fmt1.format(row.adv20_cr)} Cr (< ₹2 Cr)`;
        subRow.append(liq);
      }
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
        star.addEventListener('click', (ev) => { ev.stopPropagation(); root.toggleWatchlist(row.symbol, star); });
        actions.append(star);
      }
      const copySym = document.createElement('button');
      copySym.type = 'button';
      copySym.className = 'sb-row-action';
      copySym.textContent = 'Copy';
      copySym.title = `Copy ${row.symbol}`;
      copySym.addEventListener('click', async () => {
        try { await root.navigator.clipboard.writeText(row.symbol); copySym.textContent = '✓'; } catch (_e) { copySym.textContent = '—'; }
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
      const quickBtn = document.createElement('button');
      quickBtn.type = 'button';
      quickBtn.className = 'sb-row-action';
      quickBtn.textContent = 'Inspect';
      quickBtn.title = `Quick-view ${row.symbol}`;
      quickBtn.addEventListener('click', () => openDrawer(row, quickBtn));
      actions.append(quickBtn);
      const idMain = document.createElement('div');
      idMain.className = 'sb-company-id-main';
      const idText = document.createElement('div');
      idText.className = 'sb-company-id-text';
      idText.append(link, subRow);
      const track = actions.querySelector('.star-btn');
      idMain.append(cb);
      if (track) idMain.append(track);
      idMain.append(idText);
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'sb-company-more';
      more.textContent = '•••';
      more.setAttribute('aria-label', 'Actions for ' + row.symbol);
      more.setAttribute('aria-expanded', 'false');
      actions.hidden = true;
      more.addEventListener('click', () => {
        actions.hidden = !actions.hidden;
        more.setAttribute('aria-expanded', String(!actions.hidden));
      });
      identity.addEventListener('keydown', event => {
        if (event.key === 'Escape' && !actions.hidden) {
          more.click();
          more.focus();
        }
      });
      idMain.append(more);
      identity.append(idMain, actions);
      tr.append(identity);
      const estimated = row.adv20_cr != null && row.adv_value_basis === 'EST_CLOSE_X_VOL';
      const signCls = v => Number.isFinite(v) && v !== 0 ? (v > 0 ? 'sb-num-pos' : 'sb-num-neg') : null;
      let cells = [
        ['Close', metricText('close', row.close, '₹'), 'sb-explorer-number', null, null, row.close == null ? 'No quote available' : null, 'close'],
        ['5D %', metricText('return_5_session_pct', row.return_5_session_pct, '%'), 'sb-explorer-number', null, signCls(row.return_5_session_pct), null, 'd5'],
        ['20D %', metricText('return_20_session_pct', row.return_20_session_pct, '%'), 'sb-explorer-number', null, signCls(row.return_20_session_pct), null, 'd20'],
        ['Market cap (₹ Cr)', metricText('mcap_cr', row.mcap_cr, ''), 'sb-explorer-number', null, null,
          row.mcap_cr == null ? 'Market cap unavailable' : `₹${fmtInt.format(row.mcap_cr)} Cr`, 'mcap'],
        ['P/E', metricText('pe', row.pe, '×'), 'sb-explorer-number', null, null,
          row.pe == null ? (row.sector === 'Financial Services' ? 'Financial / bank valuation unavailable — see Financials tab' : 'Negative earnings or valuation unavailable') : null, 'extra'],
        ['ROE %', metricText('roe', row.roe, '%'), 'sb-explorer-number', null, signCls(row.roe),
          row.roe == null ? (row.sector === 'Financial Services' ? 'Financial / bank ROE unavailable — see Financials tab' : 'ROE unavailable') : null, 'extra'],
        ['RS', metricText('rs_pct', row.rs_pct, ''), 'sb-explorer-number', null, null, row.rs_pct == null ? 'Needs 253 sessions for RS rank' : null, 'extra'],
      ];
      const extraOnlyDetailPairs = [
        ['ADV20 (Cr)', row.adv20_cr == null ? '—' : `${estimated ? '≈' : ''}${fmt1.format(row.adv20_cr)}`],
        ['P/B', metricText('pb', row.pb, '×')],
        ['D/E', metricText('debt_to_equity', row.debt_to_equity, '')],
      ];
      const view = field('view').value;
      if (view) {
        cells = fieldsForView(view).map(([key, label, unit], i) => {
          const value = row[key];
          let display = value == null ? '—' : String(value);
          if (Number.isFinite(value)) {
            const estimatedValue = key === 'adv20_cr' && estimated ? '≈' : '';
            if (key === 'adv20_cr' || key === 'adv50_cr' || key === 'official_adv5_cr') {
              display = `${estimatedValue}${fmt1.format(value)}`;
            } else {
              display = `${estimatedValue}${metricText(key, value, unit)}`;
            }
          }
          if (key === 'ownership_period' && value) display = formatDate(value);
          if (key === 'surveillance_status') {
            const labelText = value === 'FLAGGED' ? (row.surveillance_label || 'Reported restriction')
              : value === 'CLEAR' ? 'Verified clear' : 'Unknown';
            const tone = value === 'FLAGGED' ? 'flagged' : value === 'CLEAR' ? 'clear' : 'unknown';
            return [label, labelText, 'sb-explorer-evidence', tone, null, value === 'UNAVAILABLE' ? 'No surveillance snapshot imported' : null, i < 4 ? ['close', 'd5', 'd20', 'mcap'][i] : 'extra'];
          }
          const isDelta = key.endsWith('_change_pp') || key.endsWith('_return_pct') || key.startsWith('return_')
            || key === 'rs_vs_nifty50_pct' || key === 'rs_vs_nifty500_pct' || key === 'roe'
            || key === 'sma20_dist_pct' || key === 'sma50_dist_pct' || key === 'sma200_dist_pct';
          const sc = isDelta && Number.isFinite(value) && value !== 0 ? (value > 0 ? 'sb-num-pos' : 'sb-num-neg') : null;
          return [label, display, typeof value === 'string' ? 'sb-explorer-evidence' : 'sb-explorer-number', null, sc, key === 'mcap_cr' && Number.isFinite(value) ? `₹${fmtInt.format(value)} Cr` : (value == null ? 'No certified data for this field' : null), i < 4 ? ['close', 'd5', 'd20', 'mcap'][i] : 'extra'];
        });
      }
      cells.forEach(([label, value, className, tone, sc, tip, slot], idx) => {
        const cell = tr.insertCell();
        cell.setAttribute('role', 'cell');
        const extraCls = idx >= 4 ? ' sb-cell-extra' : '';
        cell.className = (sc ? `${className} ${sc}` : className) + extraCls;
        cell.dataset.label = label;
        cell.dataset.cardSlot = slot || (idx < 4 ? ['close', 'd5', 'd20', 'mcap'][idx] : 'extra');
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
        if (estimated && (label === 'ADV20 (Cr)' || label === 'Avg. traded (₹ Cr)')) {
          cell.title = 'Estimated from closing price × volume over 20 sessions, in ₹ crore';
          cell.setAttribute('aria-label', `Estimated average traded value ${format.format(row.adv20_cr)} crore rupees`);
        }
      });
      if (!view) {
        extraOnlyDetailPairs.forEach(([label, val]) => {
          const cell = tr.insertCell();
          cell.setAttribute('role', 'cell');
          cell.className = 'sb-explorer-number sb-cell-extra sb-cell-mobile-only';
          cell.dataset.label = label;
          cell.dataset.cardSlot = 'extra';
          cell.textContent = val;
        });
      }
      const expandTd = tr.insertCell();
      expandTd.className = 'sb-card-expand-cell';
      const expandBtn = document.createElement('button');
      expandBtn.type = 'button';
      expandBtn.className = 'sb-card-expand';
      expandBtn.setAttribute('aria-expanded', 'false');
      expandBtn.setAttribute('aria-label', `Show more metrics and actions for ${row.symbol}`);
      const chevDown = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg>';
      const chevUp = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4 10 4-4 4 4"/></svg>';
      expandBtn.innerHTML = chevDown;
      expandBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const openNow = tr.classList.toggle('is-expanded');
        expandBtn.setAttribute('aria-expanded', String(openNow));
        expandBtn.setAttribute('aria-label', `${openNow ? 'Hide' : 'Show'} more metrics and actions for ${row.symbol}`);
        expandBtn.innerHTML = openNow ? chevUp : chevDown;
        actions.hidden = !openNow;
      });
      expandTd.append(expandBtn);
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
      setOrDel('ps', field('size').value !== '25' ? field('size').value : '');
      setOrDel('pg', page > 1 ? page : '');
      setOrDel('eqonly', field('eq-only').checked ? '1' : '');
      setOrDel('mcap_min', field('minmcap').value);
      setOrDel('mcap_max', field('maxmcap').value);
      setOrDel('pb_min', field('minpb').value);
      setOrDel('pb_max', field('maxpb').value);
      setOrDel('roe_min', field('minroe').value);
      setOrDel('de_max', field('maxde').value);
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
      put('minmcap', 'mcap_min');
      put('maxmcap', 'mcap_max');
      put('minpb', 'pb_min');
      put('maxpb', 'pb_max');
      put('minroe', 'roe_min');
      put('maxde', 'de_max');
      if (params.get('eqonly') === '1') field('eq-only').checked = true;
      put('view', 'view');
      viewSelected = Boolean(field('view').value);
      const swing = swingOptions.find(screen => screen.id === params.get('swing') && screen.coverage);
      if (swing) selectSwing(swing, false);
      if (params.get('ps') && ['25', '50', '100'].includes(params.get('ps'))) field('size').value = params.get('ps');
      const pg = Number(params.get('pg'));
      if (Number.isInteger(pg) && pg > 0) page = pg;
      const [key, direction] = (params.get('sort') || '').split(':');
      const available = [...overviewHeaderMeta, ...fieldsForView(field('view').value), ...performanceFields, ...valuationFields, ...ownershipFields, ...tradingFields];
      if ((direction === 'asc' || direction === 'desc') && available.some(([name]) => name === key)) {
        sortKey = key;
        sortDir = direction;
        setSortControl();
      }
    }

    function renderSkeletonRows() {
      const frag = document.createDocumentFragment();
      for (let i = 0; i < 10; i += 1) {
        const tr = document.createElement('tr');
        tr.className = 'sb-skeleton-row';
        for (let j = 0; j < 11; j += 1) {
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
      if (COLUMN_DEFINITIONS[key]) th.title = COLUMN_DEFINITIONS[key];
      const [activeKey, activeDir] = effectiveSort();
      const active = activeKey === key;
      const ascending = active && activeDir === 'asc';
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
      if (drawerOpen) {
        computeDraftProjection();
        return matches.length;
      }
      const invalidRanges = validateFilterRanges();
      const base = filterRecords(data.records, {
        query: field('query').value,
        sector: field('sector').value,
        eqOnly: field('eq-only').checked,
        minMcap: numeric('minmcap'),
        maxMcap: numeric('maxmcap'),
        minAdv20Cr: numeric('adv'),
        minAdv50Cr: numeric('adv50'),
        minRs: numeric('minrs'),
        maxOffsetFromHighPct: numeric('maxhigh'),
        minPe: numeric('minpe'),
        maxPe: numeric('pe'),
        minPb: numeric('minpb'),
        maxPb: numeric('maxpb'),
        minRoe: numeric('minroe'),
        maxDe: numeric('maxde'),
        minRet5: numeric('minret5'),
        minRet20: numeric('minret20'),
        minRet60: numeric('minret60'),
        aboveSma20: field('above-sma20').checked,
        aboveSma50: field('above-sma50').checked,
        minTrendScore: numeric('mintrend'),
        predicate: row => (!predicate || predicate(row)) && (!activeSwing || activeSwing.predicate(row)),
      });
      const institutional = hasAdminWorklist ? {
        officialTurnover: Boolean(field('turnover').value), surveillance: field('surveillance').value,
        industry: field('industry').value,
        institutionalRanges: screenFields.filter(([id]) => !field(id).disabled && field(id).validity.valid && Number.isFinite(numeric(id)))
          .map(([id, key, , bound]) => [key, bound, numeric(id)])
      } : { officialTurnover: false, surveillance: '', industry: '', institutionalRanges: [] };
      const selectedKeys = new Set(institutional.institutionalRanges.map(([key]) => key));
      if (institutional.officialTurnover) selectedKeys.add('adv20_cr');
      if (institutional.surveillance) selectedKeys.add('surveillance_status');
      if (institutional.industry) selectedKeys.add('basic_industry');
      if (selectedKeys.has('fii_change_pp') || selectedKeys.has('dii_change_pp') || selectedKeys.has('promoter_pledged_pct')) {
        selectedKeys.add('ownership_period');
      }
      const catalogFields = [...ownershipFields, ...tradingFields,
      ...Object.values(swingViews).flat(),
      ['close', 'Close', '₹'], ['rs_pct', 'RS percentile', ''], ['pe', 'P/E', '×']];
      const seenMetricKey = new Set();
      const customQueryKeys = rule && !activeSwing ? new Set(queryFields) : new Set();
      matchedFields = catalogFields.filter(([key]) => {
        if (seenMetricKey.has(key)) return false;
        if (selectedKeys.has(key) || customQueryKeys.has(key)) {
          seenMetricKey.add(key);
          return true;
        }
        return false;
      });
      const viewControl = field('view');
      viewControl.querySelector('[value="filtered"]').hidden = !matchedFields.length;
      if (viewControl.value === 'filtered' && !matchedFields.length) viewControl.value = '';
      if (matchedFields.length && !viewSelected && !activeSwing) viewControl.value = 'filtered';
      matches = selectedKeys.size ? filterRecords(base, institutional) : base;
      if (invalidRanges.length) matches = [];
      const [orderKey, orderDir] = effectiveSort();
      if (orderKey) matches = sortRecords(matches, orderKey, orderDir);
      setSortControl();
      const result = paginateRecords(matches, page, field('size').value);
      page = result.page;
      totalPages = result.totalPages;
      const range = `${format.format(result.startIndex + 1)}–${format.format(result.startIndex + result.rows.length)}`;
      field('status').textContent = invalidRanges.length ? 'Correct the highlighted filter values to see results.'
        : `${matches.length ? 'Showing ' + range : 'No matches'}${activeSwing ? ` · ${activeSwing.label} screen` : ''}`;
      const pubStatus = document.getElementById('publicationStatus');
      const isDelayedBanner = Boolean(pubStatus && /delayed/i.test(pubStatus.textContent || ''));
      const isFiltered = !invalidRanges.length && matches.length !== data.meta.canonical_count;
      field('kpi-universe').textContent = format.format(data.meta.canonical_count);
      field('kpi-matches').textContent = invalidRanges.length ? '—' : format.format(matches.length);
      field('kpi-date').textContent = formatDate(data.meta.as_of);
      if (field('kpi-of')) field('kpi-of').hidden = !isFiltered;
      if (field('kpi-date-wrap')) field('kpi-date-wrap').hidden = isDelayedBanner;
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
      const addRangeChip = (label, minVal, maxVal, unit, onClear) => {
        if (minVal !== '' && maxVal !== '') {
          addChip(`${label} ${minVal}–${maxVal}${unit}`, onClear);
        } else if (minVal !== '') {
          addChip(`${label} ≥ ${minVal}${unit}`, onClear);
        } else if (maxVal !== '') {
          addChip(`${label} ≤ ${maxVal}${unit}`, onClear);
        }
      };
      if (field('query').value.trim()) addChip(`Search: ${field('query').value.trim()}`, () => { field('query').value = ''; });
      if (field('sector').value) addChip(`Sector: ${field('sector').value}`, () => { field('sector').value = ''; });
      if (field('eq-only').checked) addChip('EQ only', () => { field('eq-only').checked = false; });
      addRangeChip('Mcap', field('minmcap').value, field('maxmcap').value, ' Cr', () => {
        field('minmcap').value = ''; field('maxmcap').value = ''; activeCap = ''; syncCapButtons();
      });
      if (field('adv').value !== '') addChip(`ADV20 ≥ ₹${field('adv').value} Cr`, () => { field('adv').value = ''; });
      if (field('adv50').value !== '') addChip(`ADV50 ≥ ₹${field('adv50').value} Cr`, () => { field('adv50').value = ''; });
      if (field('minrs').value !== '') addChip(`RS ≥ ${field('minrs').value}`, () => { field('minrs').value = ''; });
      if (field('maxhigh').value !== '') addChip(`Within ${field('maxhigh').value}% of 52W high`, () => { field('maxhigh').value = ''; });
      addRangeChip('P/E', field('minpe').value, field('pe').value, '×', () => {
        field('minpe').value = ''; field('pe').value = '';
      });
      addRangeChip('P/B', field('minpb').value, field('maxpb').value, '×', () => {
        field('minpb').value = ''; field('maxpb').value = '';
      });
      if (field('minroe').value !== '') addChip(`ROE ≥ ${field('minroe').value}%`, () => { field('minroe').value = ''; });
      if (field('maxde').value !== '') addChip(`D/E ≤ ${field('maxde').value}`, () => { field('maxde').value = ''; });
      if (field('minret5').value !== '') addChip(`5D ≥ ${field('minret5').value}%`, () => { field('minret5').value = ''; });
      if (field('minret20').value !== '') addChip(`20D ≥ ${field('minret20').value}%`, () => { field('minret20').value = ''; });
      if (field('minret60').value !== '') addChip(`60D ≥ ${field('minret60').value}%`, () => { field('minret60').value = ''; });
      if (field('above-sma20').checked) addChip('Above SMA20', () => { field('above-sma20').checked = false; });
      if (field('above-sma50').checked) addChip('Above SMA50', () => { field('above-sma50').checked = false; });
      if (field('mintrend').value !== '') addChip(`Trend ≥ ${field('mintrend').value}`, () => { field('mintrend').value = ''; });
      if (activeSwing) addChip(`${activeSwing.label}`, () => selectSwing(null));
      if (hasAdminWorklist) {
        for (const [id, , label, bound] of screenFields) {
          if (field(id).value !== '') addChip(`${label.split(' (')[0]} ${bound === 'max' ? '≤' : '≥'} ${field(id).value}`, () => { field(id).value = ''; });
        }
        if (field('turnover').value) addChip('Verified exchange turnover', () => { field('turnover').value = ''; });
        if (field('surveillance').value) addChip(`Surveillance: ${field('surveillance').value}`, () => { field('surveillance').value = ''; });
        if (field('industry').value) addChip(`Industry: ${field('industry').value}`, () => { field('industry').value = ''; });
      }
      const chipsWrap = field('chips');
      const hasNonQueryChips = chips.some(btn => !btn.textContent.startsWith('Search:'));
      if (hasNonQueryChips) {
        const clrBtn = document.createElement('button');
        clrBtn.type = 'button';
        clrBtn.className = 'sb-research-button sb-research-text sb-compact-btn';
        clrBtn.textContent = 'Clear filters';
        clrBtn.addEventListener('click', clearFiltersOnly);
        chips.push(clrBtn);
      }
      chipsWrap.replaceChildren(...chips);
      chipsWrap.hidden = !chips.length;
      const activeFilterCount = chips.length - Number(hasNonQueryChips) + Number(Boolean(rule));
      field('filter-label').textContent = activeFilterCount ? `Filters (${activeFilterCount})` : 'Filters';
      field('filter-state').textContent = invalidRanges.length ? 'Check filter values' : `${format.format(matches.length)} matching`;
      field('apply-filters').textContent = invalidRanges.length ? 'Fix values' : `Show ${format.format(matches.length)} matches`;
      const view = viewControl.value;
      syncViewTabs(view);
      const metrics = fieldsForView(view);
      const visibleKeys = new Set(['name', ...(view ? metrics.map(([k]) => k) : overviewHeaderMeta.slice(1).map(([k]) => k))]);
      const hiddenSortNote = field('hidden-sort-note');
      if (hiddenSortNote) {
        const sortVisible = !orderKey || visibleKeys.has(orderKey);
        hiddenSortNote.hidden = sortVisible;
        if (!sortVisible) {
          const sLabel = [...overviewHeaderMeta, ...performanceFields, ...valuationFields, ...ownershipFields, ...tradingFields]
            .find(([k]) => k === orderKey)?.[1] || orderKey;
          hiddenSortNote.textContent = `Sorted by ${sLabel} ${orderDir === 'asc' ? '↑' : '↓'}`;
        }
      }
      const viewSortPill = field('view-sort-pill');
      if (viewSortPill) {
        const parts = [];
        if (view) parts.push(viewControl.selectedOptions[0]?.textContent || view);
        if (sortKey && sortKey !== DEFAULT_SORT_KEY) {
          const sLabel = [...overviewHeaderMeta, ...performanceFields, ...valuationFields, ...ownershipFields, ...tradingFields]
            .find(([k]) => k === sortKey)?.[1] || sortKey;
          parts.push(`Sort: ${sLabel}`);
        }
        viewSortPill.hidden = !parts.length;
        viewSortPill.textContent = parts.length ? ` · ${parts.join(' · ')}` : '';
      }
      syncCompareBar();
      tableHead.replaceChildren(...(view
        ? [buildSortHeader('name', 'Company', ''), ...metrics.map(([key, label]) => buildSortHeader(key, label, 'sb-explorer-number'))]
        : overviewHeaderMeta.map(([key, label, cls]) => buildSortHeader(key, label, cls))));
      body.replaceChildren(...result.rows.map(renderRow));
      field('results').hidden = !matches.length;
      field('footer').hidden = !matches.length;
      field('empty').hidden = Boolean(matches.length);
      field('empty-title').textContent = invalidRanges.length ? 'Check your filter values' : 'No companies meet these rules.';
      field('empty-detail').textContent = invalidRanges.length
        ? 'Enter a value within the range for each highlighted field.'
        : `${format.format(data.records.length)} equities evaluated. Edit a threshold, clear a filter, or reset all.`;
      const evidenceNote = field('evidence-note');
      evidenceNote.hidden = !selectedKeys.size || !!invalidRanges.length;
      if (!evidenceNote.hidden) {
        const covered = base.filter(row => hasInstitutionalEvidence(row, institutional)).length;
        const hasOverlap = covered || data.records.some(row => hasInstitutionalEvidence(row, institutional));
        if (!hasOverlap) {
          evidenceNote.textContent = 'No companies have all selected data.';
        } else {
          evidenceNote.textContent = `${format.format(covered)} of ${format.format(base.length)} companies in the current scope have all selected institutional data.`;
        }
        if (!matches.length) {
          field('empty-title').textContent = hasOverlap ? 'No companies meet these rules.' : 'No companies have all selected data.';
          field('empty-detail').textContent = hasOverlap
            ? `${format.format(covered)} equities with comparable evidence evaluated. Edit thresholds or reset filters.`
            : 'Remove an institutional filter or check Admin data coverage for missing source batches.';
        }
      }
      field('retry').hidden = true;
      field('active-rule').hidden = !rule;
      field('query-text').textContent = rule;
      field('reset').hidden = !filterNames.some(name => field(name).value) && !checkboxFilterIds.some(id => field(id).checked) && !rule && !activeSwing && !invalidRanges.length;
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
      const exportFields = ['symbol', 'name', 'series', 'sector', 'mcap_cr', 'close', 'price_as_of', 'return_5_session_pct', 'return_20_session_pct', 'adv20_cr', 'adv_value_basis', 'pe', 'pb', 'roe', 'debt_to_equity', 'rs_pct',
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
          .find(([fieldKey]) => fieldKey === key)?.[1] || ({ adv_value_basis: 'turnover basis' }[key] ?? key.replaceAll('_', ' '));
        const reasonText = csv.restrictedSelection.length
          ? `Export requires an unrestricted result set. Clear filters or sorting that use ${csv.restrictedSelection.map(labelFor).join(', ')}.`
          : `Export available without ${csv.restrictedColumns.map(labelFor).join(', ')}.`;
        field('export-reason').textContent = reasonText;
        if (field('export-menu-note')) {
          field('export-menu-note').hidden = false;
          field('export-menu-note').textContent = reasonText;
        }
      } else if (field('export-menu-note')) {
        field('export-menu-note').hidden = true;
        field('export-menu-note').textContent = '';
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
      if (screen && data?.meta?.as_of && root.StockerboardQueryEngine?.computeScreenDiff) {
        try {
          const KEY = 'stockerboard_screen_snapshots_v1';
          const store = JSON.parse(root.localStorage?.getItem(KEY) || '{}') || {};
          const currSyms = data.records.filter(screen.predicate).map(r => r.symbol);
          const prev = store[screen.id];
          let noteEl = panel.querySelector('[data-qs-diff]');
          if (!noteEl) {
            noteEl = document.createElement('p');
            noteEl.className = 'sb-qs-diff';
            noteEl.setAttribute('data-qs-diff', '');
            field('swing-screens')?.before(noteEl);
          }
          if (prev && prev.asOf && prev.asOf !== data.meta.as_of && Array.isArray(prev.symbols)) {
            const diff = root.StockerboardQueryEngine.computeScreenDiff(prev.symbols, currSyms);
            noteEl.hidden = false;
            noteEl.textContent = `${screen.label} vs ${formatDate(prev.asOf)}: +${diff.entered.length} entered, −${diff.exited.length} exited` +
              (diff.entered.length ? ` (${diff.entered.slice(0, 5).join(', ')})` : '');
          } else {
            noteEl.hidden = false;
            noteEl.textContent = `${screen.label}: baseline saved (${formatDate(data.meta.as_of)}, ${format.format(currSyms.length)} matches) — updates when a newer snapshot loads.`;
          }
          if (!prev || prev.asOf !== data.meta.as_of) {
            store[screen.id] = { asOf: data.meta.as_of, symbols: currSyms.slice(0, 500) };
            root.localStorage?.setItem(KEY, JSON.stringify(store));
          }
        } catch (_e) { /* ignore storage errors */ }
      }
    }

    const hasManualFilters = () =>
      filterNames.some(name => name !== 'query' && field(name)?.value)
      || checkboxFilterIds.some(id => field(id)?.checked)
      || Boolean(rule);
    const clearFiltersOnly = () => {
      filterNames.forEach(name => { if (name !== 'query' && field(name)) field(name).value = ''; });
      checkboxFilterIds.forEach(id => { if (field(id)) field(id).checked = false; });
      activeCap = '';
      syncCapButtons();
      if (drawerOpen) draftClearsRule = true;
      else clearRule();
      const columnView = field('view').value;
      selectSwing(null, false);
      field('view').value = columnView;
      if (drawerOpen) computeDraftProjection();
      else { page = 1; draw(); }
    };
    let pendingScreen = null;
    function mountSwingScreens(records) {
      const container = field('swing-screens');
      container.replaceChildren();
      const baseSwings = prepareSwingScreens(records, hasAdminWorklist);
      const invScreens = prepareInvestorScreens(records);
      swingOptions = [...baseSwings, ...invScreens];
      const unavailable = [];
      const groupDefs = [
        ['Quality & Value', new Set(['quality_low_debt', 'value_quality'])],
        ['Momentum & Pullbacks', new Set(['liquid_momentum', 'sma50_pullback', 'weekly_liquid'])],
        ['Swing horizons', new Set(['weekly', 'monthly', 'quarterly'])],
        ['Admin screens', new Set(['monthly_price', 'quarterly_rs'])],
      ];
      const applyOrConfirmScreen = (screen) => {
        if (activeSwing === screen) {
          selectSwing(null);
          if (quickScreensEl) quickScreensEl.open = false;
          return;
        }
        if (hasManualFilters()) {
          pendingScreen = screen;
          field('qs-confirm-text').textContent = `“${screen.label}” will replace your current manual filters (${screen.rules.map(([, , , lbl]) => lbl).join(' · ')}).`;
          field('qs-confirm').hidden = false;
          return;
        }
        field('qs-confirm').hidden = true;
        selectSwing(screen);
        if (quickScreensEl) quickScreensEl.open = false;
      };
      field('qs-replace').onclick = () => {
        const next = pendingScreen;
        pendingScreen = null;
        field('qs-confirm').hidden = true;
        if (!next) return;
        filterNames.forEach(name => { if (name !== 'query' && field(name)) field(name).value = ''; });
        checkboxFilterIds.forEach(id => { if (field(id)) field(id).checked = false; });
        activeCap = '';
        syncCapButtons();
        clearRule();
        selectSwing(next);
        if (quickScreensEl) quickScreensEl.open = false;
      };
      field('qs-cancel').onclick = () => {
        pendingScreen = null;
        field('qs-confirm').hidden = true;
      };
      for (const [heading, idSet] of groupDefs) {
        const avail = swingOptions.filter(s => idSet.has(s.id) && s.coverage > 0);
        const missing = swingOptions.filter(s => idSet.has(s.id) && !s.coverage);
        unavailable.push(...missing);
        if (!avail.length) continue;
        const sec = document.createElement('div');
        sec.className = 'sb-qs-group';
        const h = document.createElement('h4');
        h.textContent = heading;
        sec.append(h);
        for (const screen of avail) {
          const pill = document.createElement('button');
          pill.type = 'button';
          pill.className = 'sb-preset-chip sb-qs-item';
          pill.dataset.screen = screen.id;
          pill.setAttribute('aria-pressed', 'false');
          const top = document.createElement('span');
          top.className = 'sb-qs-item-top';
          const lbl = document.createElement('strong');
          lbl.textContent = screen.label;
          const meta = document.createElement('span');
          meta.textContent = format.format(screen.matchCount);
          top.append(lbl, meta);
          const desc = document.createElement('span');
          desc.className = 'sb-qs-item-desc';
          desc.textContent = screen.rules.map(([, , , l]) => l).join(' · ');
          pill.append(top, desc);
          pill.addEventListener('click', () => applyOrConfirmScreen(screen));
          sec.append(pill);
        }
        container.append(sec);
      }
      const uWrap = field('unavailable-wrap');
      if (unavailable.length) {
        uWrap.hidden = false;
        field('unavailable-summary').textContent = `${unavailable.length} unavailable`;
        field('unavailable-list').replaceChildren(...unavailable.map(s => {
          const li = document.createElement('li');
          li.textContent = `${s.label} — ${s.title} (missing source data in this release)`;
          return li;
        }));
      } else {
        uWrap.hidden = true;
      }
    }

    // Slide-over Stock Quick-View Drawer 2.0 (timeframes, SMA20, Prev/Next j/k stepping)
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
    let drawerSymbol = null, drawerCandles = [], drawerRange = 126, drawerShowSma = true;

    function closeDrawer() {
      drawerAbort?.abort();
      drawerObs?.disconnect();
      try { drawerChart?.remove(); } catch (_e) { /* noop */ }
      drawerAbort = null; drawerObs = null; drawerChart = null;
      drawerSymbol = null; drawerCandles = [];
      drawer.hidden = true;
      drawerBackdrop.hidden = true;
      drawerTrigger?.focus?.();
      drawerTrigger = null;
    }
    drawerBackdrop.addEventListener('click', closeDrawer);
    function stepDrawer(delta) {
      if (drawer.hidden || !drawerSymbol || !matches.length) return;
      const idx = matches.findIndex(r => r.symbol === drawerSymbol);
      if (idx === -1) return;
      const next = matches[(idx + delta + matches.length) % matches.length];
      if (next) openDrawer(next, null);
    }
    document.addEventListener('keydown', (e) => {
      if (drawer.hidden) return;
      if (e.key === 'Escape') closeDrawer();
      else if (e.key === 'j' || e.key === 'ArrowDown') { e.preventDefault(); stepDrawer(1); }
      else if (e.key === 'k' || e.key === 'ArrowUp') { e.preventDefault(); stepDrawer(-1); }
    });

    function renderDrawerChart(chartBox) {
      drawerObs?.disconnect();
      try { drawerChart?.remove(); } catch (_e) { /* noop */ }
      drawerChart = null;
      const sliced = drawerCandles.slice(-drawerRange);
      if (sliced.length < 2 || !root.LightweightCharts) {
        chartBox.textContent = sliced.length < 2 ? 'Insufficient price history.' : 'Chart service unavailable.';
        return;
      }
      chartBox.textContent = '';
      const css = getComputedStyle(panel);
      const surf = css.getPropertyValue('--pro-surface').trim() || '#fff';
      const bord = css.getPropertyValue('--pro-border').trim() || '#e0e8e2';
      const muted = css.getPropertyValue('--pro-muted').trim() || '#54665b';
      drawerChart = root.LightweightCharts.createChart(chartBox, {
        width: chartBox.clientWidth || 380, height: 210,
        layout: { background: { color: surf }, textColor: muted },
        grid: { vertLines: { visible: false }, horzLines: { color: bord } },
        rightPriceScale: { borderColor: bord },
        timeScale: { borderColor: bord },
      });
      const series = drawerChart.addAreaSeries({ lineColor: '#0f766e', lineWidth: 2, topColor: '#0f766e33', bottomColor: '#0f766e00', priceLineVisible: true });
      series.setData(sliced.map(c => ({ time: c.time, value: Number(c.close) })));
      if (drawerShowSma) {
        const sma = computeSmaPoints(drawerCandles, 20).filter(pt => pt.time >= sliced[0].time);
        if (sma.length >= 2) {
          drawerChart.addLineSeries({ color: '#aa6825', lineWidth: 1.5, lineStyle: 2, priceLineVisible: false, lastValueVisible: false }).setData(sma);
        }
      }
      drawerChart.timeScale().fitContent();
      drawerObs = new ResizeObserver(() => { if (chartBox.clientWidth) drawerChart?.applyOptions({ width: chartBox.clientWidth }); });
      drawerObs.observe(chartBox);
    }

    async function openDrawer(row, triggerEl) {
      closeDrawer();
      drawerTrigger = triggerEl || null;
      drawerSymbol = row.symbol;
      drawer.replaceChildren();
      drawer.hidden = false;
      drawerBackdrop.hidden = false;
      const idx = matches.findIndex(r => r.symbol === row.symbol);
      const head = document.createElement('header');
      head.className = 'sb-drawer-head';
      const titleBox = document.createElement('div');
      const h3 = document.createElement('h3');
      h3.textContent = row.symbol;
      const sub = document.createElement('p');
      sub.textContent = [formatCompanyName(row.name), row.sector].filter(Boolean).join(' · ') || 'Equity snapshot';
      titleBox.append(h3, sub);
      const headBtns = document.createElement('div');
      headBtns.className = 'sb-drawer-nav';
      const prevBtn = document.createElement('button');
      prevBtn.type = 'button'; prevBtn.className = 'sb-research-button sb-compact-btn'; prevBtn.textContent = '‹';
      prevBtn.title = 'Previous stock (k)'; prevBtn.setAttribute('aria-label', 'Previous stock');
      prevBtn.disabled = matches.length < 2;
      prevBtn.addEventListener('click', () => stepDrawer(-1));
      const nextBtn = document.createElement('button');
      nextBtn.type = 'button'; nextBtn.className = 'sb-research-button sb-compact-btn'; nextBtn.textContent = '›';
      nextBtn.title = 'Next stock (j)'; nextBtn.setAttribute('aria-label', 'Next stock');
      nextBtn.disabled = matches.length < 2;
      nextBtn.addEventListener('click', () => stepDrawer(1));
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button'; closeBtn.className = 'sb-research-button sb-compact-btn';
      closeBtn.setAttribute('aria-label', 'Close quick view'); closeBtn.textContent = '×';
      closeBtn.addEventListener('click', closeDrawer);
      headBtns.append(prevBtn, nextBtn, closeBtn);
      head.append(titleBox, headBtns);

      const priceRow = document.createElement('div');
      priceRow.className = 'sb-drawer-price';
      const px = document.createElement('strong');
      px.textContent = row.close != null ? rupees.format(row.close) : '—';
      const dt = document.createElement('span');
      dt.textContent = [row.price_as_of ? `As of ${formatDate(row.price_as_of)}` : '', idx >= 0 ? `${idx + 1} / ${matches.length}` : ''].filter(Boolean).join(' · ');
      priceRow.append(px, dt);

      const badges = document.createElement('div');
      badges.className = 'sb-drawer-badges';
      if (row.series && row.series !== 'EQ') {
        const b = document.createElement('span'); b.className = 'sb-mini-badge is-warn'; b.textContent = `${row.series} series`; b.title = 'Restricted / trade-to-trade series'; badges.append(b);
      }
      if (Number.isFinite(row.adv20_cr) && row.adv20_cr < 2) {
        const b = document.createElement('span'); b.className = 'sb-mini-badge is-muted'; b.textContent = `Thin liquidity · ₹${fmt1.format(row.adv20_cr)} Cr ADV20`; badges.append(b);
      }
      if (data?.meta?.as_of && row.price_as_of && row.price_as_of !== data.meta.as_of) {
        const b = document.createElement('span'); b.className = 'sb-mini-badge is-stale'; b.textContent = `Earlier quote · ${formatDate(row.price_as_of)}`; badges.append(b);
      }

      const chartCtrl = document.createElement('div');
      chartCtrl.className = 'sb-drawer-chart-ctrl';
      const tfGrp = document.createElement('div');
      tfGrp.className = 'sb-segmented';
      const chartBox = document.createElement('div');
      chartBox.className = 'sb-drawer-chart';
      chartBox.textContent = 'Loading price chart…';
      for (const [label, days] of [['1M', 21], ['3M', 63], ['6M', 126], ['1Y', 252]]) {
        const b = document.createElement('button');
        b.type = 'button'; b.textContent = label;
        b.setAttribute('aria-pressed', String(drawerRange === days));
        b.addEventListener('click', () => {
          drawerRange = days;
          tfGrp.querySelectorAll('button').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
          if (drawerCandles.length) renderDrawerChart(chartBox);
        });
        tfGrp.append(b);
      }
      const smaLbl = document.createElement('label');
      smaLbl.className = 'sb-eq-toggle';
      const smaChk = document.createElement('input'); smaChk.type = 'checkbox'; smaChk.checked = drawerShowSma;
      smaChk.addEventListener('change', () => { drawerShowSma = smaChk.checked; if (drawerCandles.length) renderDrawerChart(chartBox); });
      smaLbl.append(smaChk, document.createTextNode('SMA20'));
      chartCtrl.append(tfGrp, smaLbl);

      const grid = document.createElement('dl');
      grid.className = 'sb-drawer-metrics';
      const advCmp = Number.isFinite(row.official_adv5_cr) && Number.isFinite(row.adv20_cr)
        ? `₹${fmt1.format(row.official_adv5_cr)} vs ₹${fmt1.format(row.adv20_cr)} Cr`
        : (row.adv20_cr != null ? `₹${fmt1.format(row.adv20_cr)} Cr` : '—');
      const metricPairs = [
        ['Market Cap', row.mcap_cr != null ? `₹${fmtInt.format(row.mcap_cr)} Cr` : '—'],
        ['Series', row.series || '—'],
        ['ADV5 vs ADV20', advCmp],
        ['RS %ile', metricText('rs_pct', row.rs_pct, '')],
        ['P/E', metricText('pe', row.pe, '×')],
        ['P/B', metricText('pb', row.pb, '×')],
        ['ROE %', metricText('roe', row.roe, '%')],
        ['ROCE %', metricText('roce', row.roce, '%')],
        ['Debt / Equity', metricText('debt_to_equity', row.debt_to_equity, '')],
        ['5D return', metricText('return_5_session_pct', row.return_5_session_pct, '%')],
        ['20D return', metricText('return_20_session_pct', row.return_20_session_pct, '%')],
        ['60D return', metricText('return_60_session_pct', row.return_60_session_pct, '%')],
        ['Vs SMA20 / SMA50', `${metricText('sma20_dist_pct', row.sma20_dist_pct, '%')} / ${metricText('sma50_dist_pct', row.sma50_dist_pct, '%')}`],
      ];
      if (hasAdminWorklist && Number.isFinite(row.rs_vs_nifty500_pct)) {
        metricPairs.push(['Vs Nifty 500', metricText('rs_vs_nifty500_pct', row.rs_vs_nifty500_pct, ' pp')]);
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
      const checkWrap = document.createElement('details');
      checkWrap.className = 'sb-check-ticker';
      const checkSummary = document.createElement('summary');
      checkSummary.textContent = 'Check against screen';
      checkWrap.append(checkSummary);
      const availChecks = (swingOptions || []).filter(s => s.coverage > 0 && Array.isArray(s.rules) && s.rules.length);
      if (availChecks.length && root.StockerboardQueryEngine?.evaluateRuleBreakdown) {
        const checkBody = document.createElement('div');
        checkBody.className = 'sb-check-ticker-body';
        const sel = document.createElement('select');
        sel.setAttribute('aria-label', 'Select screen to check');
        availChecks.forEach(s => sel.append(new Option(s.label, s.id)));
        const out = document.createElement('ul');
        out.className = 'sb-check-ticker-list';
        const renderCheck = () => {
          const sc = availChecks.find(s => s.id === sel.value) || availChecks[0];
          const res = root.StockerboardQueryEngine.evaluateRuleBreakdown(row, sc.rules);
          out.replaceChildren(...res.rules.map(r => {
            const li = document.createElement('li');
            li.dataset.status = r.status;
            const labelSpan = document.createElement('span');
            labelSpan.textContent = r.label || r.field;
            const valSpan = document.createElement('span');
            const actualTxt = r.actual == null ? '—' : (typeof r.actual === 'number' ? format.format(r.actual) : String(r.actual));
            const targetTxt = r.target == null ? '' : `${r.op} ${r.target}`;
            const gapTxt = r.gap != null ? ` (${r.gap >= 0 ? '+' : ''}${r.gap})` : '';
            const badgeTxt = r.status === 'PASS' ? 'PASS' : (r.status === 'FAIL' ? 'FAIL' : 'NO DATA');
            valSpan.textContent = `${actualTxt} vs ${targetTxt}${gapTxt} · ${badgeTxt}`;
            li.append(labelSpan, valSpan);
            return li;
          }));
        };
        sel.addEventListener('change', renderCheck);
        renderCheck();
        checkBody.append(sel, out);
        checkWrap.append(checkBody);
      } else {
        const msg = document.createElement('p');
        msg.className = 'sb-institutional-note';
        msg.textContent = 'No screen rule definitions loaded yet.';
        checkWrap.append(msg);
      }

      const flagsWrap = document.createElement('details');
      flagsWrap.className = 'sb-check-ticker sb-red-flags';
      const flagsSummary = document.createElement('summary');
      flagsSummary.textContent = 'Risk & red flags';
      const flagsList = document.createElement('ul');
      flagsList.className = 'sb-check-ticker-list';
      const surv = String(row.surveillance_status || 'UNAVAILABLE').toUpperCase();
      const rfRows = [
        ['Trading series', row.series && row.series !== 'EQ' ? 'WARN' : (row.series === 'EQ' ? 'OK' : 'NO_DATA'),
          row.series && row.series !== 'EQ' ? `Series ${row.series} (restricted)` : (row.series === 'EQ' ? 'Ordinary EQ' : 'Unreported')],
        ['20D liquidity', Number.isFinite(row.adv20_cr) && row.adv20_cr < 2 ? 'WARN' : (Number.isFinite(row.adv20_cr) ? 'OK' : 'NO_DATA'),
          Number.isFinite(row.adv20_cr) ? `₹${fmt1.format(row.adv20_cr)} Cr avg/day` : 'ADV20 unavailable'],
        ['ASM / GSM surveillance', surv === 'FLAGGED' ? 'ALERT' : (surv === 'CLEAR' ? 'OK' : 'NO_DATA'),
          surv === 'FLAGGED' ? (row.surveillance_label || 'Reported restriction') : (surv === 'CLEAR' ? 'Verified clear' : 'No surveillance report imported')],
        ['Promoter pledge', Number.isFinite(row.promoter_pledged_pct) && row.promoter_pledged_pct >= 10 ? 'WARN' : (Number.isFinite(row.promoter_pledged_pct) ? 'OK' : 'NO_DATA'),
          Number.isFinite(row.promoter_pledged_pct) ? `${fmt2.format(row.promoter_pledged_pct)}% pledged` : 'Unreported'],
        ['Quote freshness', data?.meta?.as_of && row.price_as_of && row.price_as_of !== data.meta.as_of ? 'WARN' : (row.price_as_of ? 'OK' : 'NO_DATA'),
          data?.meta?.as_of && row.price_as_of && row.price_as_of !== data.meta.as_of ? `Earlier quote (${formatDate(row.price_as_of)})` : (row.price_as_of ? `Current (${formatDate(row.price_as_of)})` : 'Unavailable')],
      ];
      flagsList.replaceChildren(...rfRows.map(([lbl, st, detail]) => {
        const li = document.createElement('li');
        li.dataset.status = st === 'OK' ? 'PASS' : (st === 'ALERT' ? 'FAIL' : (st === 'WARN' ? 'WARN' : 'MISSING_DATA'));
        const a = document.createElement('span'); a.textContent = lbl;
        const b = document.createElement('span'); b.textContent = `${detail} · ${st === 'NO_DATA' ? 'NO DATA' : st}`;
        li.append(a, b);
        return li;
      }));
      flagsWrap.append(flagsSummary, flagsList);

      drawer.append(head, priceRow);
      if (badges.childNodes.length) drawer.append(badges);
      drawer.append(chartCtrl, chartBox, grid, checkWrap, flagsWrap, foot);
      closeBtn.focus();

      if (!root.StockerboardData?.priceHistory || !root.LightweightCharts) {
        chartBox.textContent = 'Chart service unavailable.';
        return;
      }
      drawerAbort = new AbortController();
      try {
        const hist = await root.StockerboardData.priceHistory(row.symbol, row.price_as_of, { signal: drawerAbort.signal });
        if (drawerAbort?.signal.aborted || drawerSymbol !== row.symbol) return;
        drawerCandles = hist?.candles || [];
        renderDrawerChart(chartBox);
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
        mountAdminResearch(panel, snapshot, sha256);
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
            if (restore) {
              filterNames.forEach(name => { field(name).value = ''; });
              sortKey = '';
              sortDir = 'desc';
              viewSelected = false;
              field('view').value = '';
              selectSwing(null, false);
            }
            const norm = s => String(s || '').trim().replace(/\s+/g, ' ');
            const matchedSwing = nextRule
              ? swingOptions.find(opt => opt.coverage > 0 && norm(opt.query) === norm(nextRule))
              : null;
            if (matchedSwing) {
              predicate = null;
              rule = '';
              queryFields = [];
              selectSwing(matchedSwing, false);
            } else {
              predicate = nextPredicate;
              rule = nextRule;
              queryFields = fields;
            }
            page = 1;
            return draw();
          }, () => open(panel, tab, true));
        }
        // Auto-disable snapshot-gated filters with 0 non-null rows so users never silently hit 0 results
        for (const id of extraFilterIds) {
          const inp = field(id);
          const key = inp?.dataset?.covKey;
          if (!key) continue;
          const cnt = snapshot.records.reduce((n, r) => n + (Number.isFinite(r[key]) ? 1 : 0), 0);
          inp.disabled = cnt === 0;
          const badge = field(`fstat-${id}`);
          if (badge) {
            badge.dataset.ready = String(cnt > 0);
            badge.textContent = cnt > 0 ? `${format.format(cnt)} covered` : 'No data in snapshot';
          }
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
        const commands = field('open-palette');
        if (commands) commands.hidden = !root.StockerboardPalette?.open;
        draw();
        // Restore scroll position once after Explorer -> Studio/Company -> Back (non-private UI state only)
        try {
          const savedUi = JSON.parse(root.sessionStorage?.getItem('stockerboard_explorer_ui_v1') || 'null');
          if (savedUi && Number.isFinite(savedUi.scrollY) && savedUi.scrollY > 0) {
            root.sessionStorage.removeItem('stockerboard_explorer_ui_v1');
            root.requestAnimationFrame(() => root.scrollTo({ top: savedUi.scrollY, behavior: 'instant' }));
          }
        } catch (_e) { /* noop */ }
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

    const syncOfflineBanner = () => {
      const el = field('offline-banner');
      if (!el) return;
      const isOff = typeof navigator !== 'undefined' && navigator.onLine === false;
      el.hidden = !isOff;
      if (isOff) {
        el.textContent = data?.meta?.as_of
          ? `You are offline — showing the last loaded snapshot dated ${formatDate(data.meta.as_of)}.`
          : 'You are offline — reconnect to load the latest market snapshot.';
      }
    };
    window.addEventListener('offline', syncOfflineBanner);
    window.addEventListener('online', syncOfflineBanner);
    syncOfflineBanner();
    const saveScrollState = () => {
      if (!panel.classList.contains('active')) return;
      try {
        root.sessionStorage?.setItem('stockerboard_explorer_ui_v1', JSON.stringify({ scrollY: root.scrollY || 0, page }));
      } catch (_e) { /* noop */ }
    };
    window.addEventListener('pagehide', saveScrollState);
    panel.addEventListener('click', ev => {
      if (ev.target?.closest?.('a[href*="#stock/"], [data-open-studio], [data-compare-selected]')) saveScrollState();
    });
    const watchObserver = new MutationObserver(changes => {
      for (const { target } of changes) {
        if (target.matches('.star-btn')) target.setAttribute('aria-pressed', String(target.classList.contains('starred')));
      }
    });
    watchObserver.observe(body, { subtree: true, attributes: true, attributeFilter: ['class'] });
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
      viewSelected = false;
      field('view').value = '';
      page = 1;
      draw();
      field('query').focus();
    });
    field('edit-rule')?.addEventListener('click', () => {
      open(studioPanel, studioTab, true);
      const area = studioPanel?.querySelector('[data-rule]');
      if (area && rule) {
        if (area.closest('label')?.hidden) {
          const formulaBtn = [...(studioPanel?.querySelectorAll('.sb-segmented button') || [])]
            .find(b => b.textContent === 'Formula');
          formulaBtn?.click();
        }
        area.value = rule;
        area.dispatchEvent(new Event('input', { bubbles: true }));
        area.focus();
      }
    });
    const resetAllFilters = () => {
      filterNames.forEach(name => { if (field(name)) field(name).value = ''; });
      checkboxFilterIds.forEach(id => { if (field(id)) field(id).checked = false; });
      activeCap = '';
      syncCapButtons();
      sortKey = '';
      sortDir = 'desc';
      viewSelected = false;
      field('view').value = '';
      clearRule();
      selectSwing(null);
      field('query').focus();
    };
    field('reset').addEventListener('click', resetAllFilters);
    field('drawer-clear').addEventListener('click', clearFiltersOnly);
    field('clear-swing').addEventListener('click', () => {
      selectSwing(null);
      if (quickScreensEl) quickScreensEl.open = false;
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
      field(name).addEventListener('input', () => {
        if (name === 'minmcap' || name === 'maxmcap') { activeCap = ''; syncCapButtons(); }
        if (drawerOpen && name !== 'query' && name !== 'size') { computeDraftProjection(); return; }
        page = 1;
        draw();
      });
    }
    for (const id of checkboxFilterIds) {
      field(id).addEventListener('change', () => {
        if (drawerOpen) { computeDraftProjection(); return; }
        page = 1;
        draw();
      });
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
      const fields = ['symbol', 'name', 'series', 'sector', 'mcap_cr', 'close', 'price_as_of', 'return_5_session_pct', 'return_20_session_pct', 'adv20_cr', 'adv_value_basis', 'pe', 'pb', 'roe', 'debt_to_equity', 'rs_pct',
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
    const labels = {
      fpi_change: 'FPI change', dii_change: 'DII change', promoter_pledge: 'Promoter pledge',
      delivery_20: '20-session delivery', nifty500_excess: 'Nifty 500 relative return'
    };
    const states = {
      CERTIFIED: 'Certified in this release', IDENTITY_REVIEW: 'Security identity needs review',
      MISSING_FILING_FIELDS: 'Verified filing fields missing', CURRENT_QUOTE_REQUIRED: 'Current quote required',
      MISSING_BULK_SESSIONS: 'Delivery reports missing', BENCHMARK_HISTORY_REQUIRED: 'Benchmark history missing',
      BENCHMARK_CERTIFICATION_REQUIRED: 'Benchmark certification pending', STOCK_HISTORY_REVIEW: 'Stock history needs review',
      CERTIFICATION_OR_DISPLAY_REVIEW: 'Certification or display rights need review'
    };
    async function read(url, signal) {
      const response = await fetch(url, { cache: 'no-store', signal });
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
    prepareInvestorScreens,
    computeSmaPoints,
    loadExplorerUniverse,
    formatCompanyName,
    DEFAULT_SORT_KEY,
    DEFAULT_SORT_DIR,
  };

  root.StockerboardExplorer = api;
  if (typeof document !== 'undefined' && document.currentScript?.dataset.researchSha256) {
    mountExplorer(document.currentScript.dataset.researchSha256);
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
