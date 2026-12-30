/* Multi-pane Research Studio controller (`1 / 2 / 4`-pane + Overlay synchronized charts, Item 9).
 * Keeps public AUTH_ONLY intact (localStorage-only layouts, screens & last comparison).
 * Uses a keyed registry so switching 50+ tickers cleanly disposes canvas, listeners & ResizeObservers.
 */
(function (root) {
  'use strict';

  const SERIES_COLORS = ['#166534', '#5475ae', '#aa6825', '#8c5e9d'];
  const STUDIO_PREFS_KEY = 'stockerboard_studio_prefs_v1';
  const BASKETS_STORAGE_KEY = 'stockerboard_studio_baskets_v1';
  const FIELD_GROUPS = [
    ['Identity', ['symbol', 'name', 'sector', 'industry', 'basic_industry', 'series']],
    ['Price & Range', ['close', 'change_pct', 'high_52w', 'low_52w', 'offset_from_high_pct', 'sessions_available']],
    ['Liquidity', ['adv20_cr', 'adv50_cr', 'official_adv5_cr', 'vol_mult_20', 'deliv_pct_20d']],
    ['Trend & Momentum', ['rs_pct', 'rs_vs_nifty50_pct', 'rs_vs_nifty500_pct', 'return_5_session_pct', 'return_20_session_pct', 'return_60_session_pct', 'sma20_dist_pct', 'sma50_dist_pct', 'sma200_dist_pct', 'atr14_pct', 'adr20_pct', 'trend_score']],
    ['Valuation & Quality', ['pe', 'pb', 'roe', 'roce', 'mcap_cr', 'debt_to_equity']],
    ['Ownership & Surveillance', ['promoter_pct', 'promoter_change_pp', 'fii_pct', 'fii_change_pp', 'dii_pct', 'dii_change_pp', 'mutual_fund_pct', 'mutual_fund_change_pp', 'promoter_pledged_pct', 'ownership_status', 'surveillance_status']],
  ];
  const OPERATORS = ['AND', 'OR', 'NOT', 'BETWEEN', 'IN ("A", "B")', 'IS NULL', 'IS NOT NULL'];
  const SAMPLE_PAIRS = [
    ['IT Peers', ['TCS', 'INFY']],
    ['Large Banks', ['HDFCBANK', 'ICICIBANK']],
    ['IT Quad', ['TCS', 'INFY', 'WIPRO', 'HCLTECH']],
  ];

  function createEl(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function escapeCsvCell(v) {
    if (v === null || v === undefined) return '';
    const s = typeof v === 'string' && /^[\s]*[=+@-]/.test(v) ? "'" + v : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }

  function sessionKey(time) {
    if (typeof time === 'string') return time;
    if (time && typeof time === 'object' && Number.isInteger(time.year)) {
      return `${time.year}-${String(time.month).padStart(2, '0')}-${String(time.day).padStart(2, '0')}`;
    }
    return null;
  }

  function createStudioController(options = {}) {
    const panes = new Map();
    let syncTimeScale = options.syncTimeScale !== false;
    let syncCrosshair = options.syncCrosshair !== false;
    let syncingRange = false;
    let syncingCrosshair = false;
    let activePaneId = null;

    function registerPane(paneId, entry) {
      disposePane(paneId);
      panes.set(paneId, {
        paneId,
        symbol: entry.symbol || null,
        chart: entry.chart || null,
        series: entry.series || null,
        dataMap: entry.dataMap || null,
        onReadout: typeof entry.onReadout === 'function' ? entry.onReadout : null,
        resizeObserver: entry.resizeObserver || null,
        abortController: entry.abortController || null,
        onCrosshair: null,
        onRange: null,
      });
      const rec = panes.get(paneId);
      if (rec.chart && typeof rec.chart.timeScale === 'function') {
        const ts = rec.chart.timeScale();
        if (ts && typeof ts.subscribeVisibleLogicalRangeChange === 'function') {
          rec.onRange = (range) => {
            if (!syncTimeScale || syncingRange || !range) return;
            syncingRange = true;
            try {
              for (const [otherId, other] of panes.entries()) {
                if (otherId === paneId || !other.chart || typeof other.chart.timeScale !== 'function') continue;
                other.chart.timeScale().setVisibleLogicalRange(range);
              }
            } finally {
              syncingRange = false;
            }
          };
          ts.subscribeVisibleLogicalRangeChange(rec.onRange);
        }
      }
      if (rec.chart && typeof rec.chart.subscribeCrosshairMove === 'function') {
        rec.onCrosshair = (param) => {
          if (syncingCrosshair) return;
          const time = param && param.time != null ? param.time : null;
          const key = sessionKey(time);
          if (rec.onReadout) {
            rec.onReadout(key, rec.dataMap?.get(key));
          }
          if (!syncCrosshair) return;
          syncingCrosshair = true;
          try {
            for (const [otherId, other] of panes.entries()) {
              if (otherId === paneId) continue;
              const val = other.dataMap?.get(key);
              if (other.onReadout) other.onReadout(key, val);
              if (other.chart && typeof other.chart.setCrosshairPosition === 'function' && other.series && val !== undefined && time != null) {
                try { other.chart.setCrosshairPosition(val, time, other.series); } catch (_e) { /* noop */ }
              } else if (other.chart && typeof other.chart.clearCrosshairPosition === 'function' && time == null) {
                try { other.chart.clearCrosshairPosition(); } catch (_e) { /* noop */ }
              }
            }
          } finally {
            syncingCrosshair = false;
          }
        };
        rec.chart.subscribeCrosshairMove(rec.onCrosshair);
      }
      if (!activePaneId) activePaneId = paneId;
      return rec;
    }

    function disposePane(paneId) {
      const rec = panes.get(paneId);
      if (!rec) return false;
      try {
        if (rec.abortController && typeof rec.abortController.abort === 'function') rec.abortController.abort();
      } catch (_e) { /* noop */ }
      try {
        if (rec.resizeObserver && typeof rec.resizeObserver.disconnect === 'function') rec.resizeObserver.disconnect();
      } catch (_e) { /* noop */ }
      try {
        if (rec.onRange && rec.chart && typeof rec.chart.timeScale === 'function') {
          rec.chart.timeScale().unsubscribeVisibleLogicalRangeChange(rec.onRange);
        }
      } catch (_e) { /* noop */ }
      try {
        if (rec.onCrosshair && rec.chart && typeof rec.chart.unsubscribeCrosshairMove === 'function') {
          rec.chart.unsubscribeCrosshairMove(rec.onCrosshair);
        }
      } catch (_e) { /* noop */ }
      try {
        if (rec.chart && typeof rec.chart.remove === 'function') rec.chart.remove();
      } catch (_e) { /* noop */ }
      panes.delete(paneId);
      if (activePaneId === paneId) activePaneId = panes.size ? panes.keys().next().value : null;
      return true;
    }

    function disposeAll() {
      for (const id of Array.from(panes.keys())) disposePane(id);
    }

    function setActivePane(paneId) {
      if (panes.has(paneId)) activePaneId = paneId;
      return activePaneId;
    }

    function normalizeSeriesToPct(candles) {
      if (!Array.isArray(candles) || candles.length === 0) return [];
      const base = Number(candles[0].close);
      if (!Number.isFinite(base) || base <= 0) return [];
      return candles.map((c) => ({
        time: c.time,
        value: Number((((Number(c.close) / base) - 1) * 100).toFixed(3)),
      }));
    }

    function computeCycleTarget(symbols, currentSymbol, delta) {
      if (!Array.isArray(symbols) || symbols.length === 0) return null;
      const idx = symbols.indexOf(currentSymbol);
      if (idx === -1) return symbols[0];
      return symbols[(idx + delta + symbols.length) % symbols.length];
    }

    function getState() {
      return {
        paneCount: panes.size,
        activePaneId,
        syncTimeScale,
        syncCrosshair,
        panes: Array.from(panes.values()).map((p) => ({ paneId: p.paneId, symbol: p.symbol })),
      };
    }

    return {
      registerPane,
      disposePane,
      disposeAll,
      setActivePane,
      setSyncTimeScale: (v) => { syncTimeScale = Boolean(v); },
      setSyncCrosshair: (v) => { syncCrosshair = Boolean(v); },
      normalizeSeriesToPct,
      computeCycleTarget,
      getState,
    };
  }

  function computeDrawdownSeries(candles) {
    if (!Array.isArray(candles) || candles.length === 0) return [];
    let peak = Number(candles[0].close);
    if (!Number.isFinite(peak) || peak <= 0) return [];
    return candles.map((c) => {
      const px = Number(c.close);
      if (Number.isFinite(px) && px > peak) peak = px;
      const dd = peak > 0 && Number.isFinite(px) ? ((px / peak) - 1) * 100 : 0;
      return { time: c.time, value: Number(dd.toFixed(3)) };
    });
  }

  function computePairRatioSeries(baseCandles, quoteCandles, maWindow = 50) {
    if (!Array.isArray(baseCandles) || !Array.isArray(quoteCandles)) return { ratio: [], ma: [] };
    const len = Math.min(baseCandles.length, quoteCandles.length);
    const ratio = [];
    for (let i = 0; i < len; i += 1) {
      const b = Number(baseCandles[i].close);
      const q = Number(quoteCandles[i].close);
      if (!Number.isFinite(b) || !Number.isFinite(q) || b <= 0 || q <= 0) continue;
      ratio.push({ time: baseCandles[i].time, value: Number((b / q).toFixed(4)) });
    }
    const ma = [];
    if (maWindow >= 2 && ratio.length >= maWindow) {
      let rolling = 0;
      for (let i = 0; i < ratio.length; i += 1) {
        rolling += ratio[i].value;
        if (i >= maWindow) rolling -= ratio[i - maWindow].value;
        if (i >= maWindow - 1) {
          ma.push({ time: ratio[i].time, value: Number((rolling / maWindow).toFixed(4)) });
        }
      }
    }
    return { ratio, ma };
  }

  function loadBaskets(storage) {
    const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!store) return [];
    try {
      const parsed = JSON.parse(store.getItem(BASKETS_STORAGE_KEY) || '[]');
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(b => b && typeof b.name === 'string' && Array.isArray(b.syms) && b.syms.length >= 2);
    } catch (_e) {
      return [];
    }
  }

  function saveBasket(basket, storage) {
    const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!store) return [];
    const name = String(basket?.name || '').trim().slice(0, 80);
    if (!name) throw new Error('Basket name is required');
    const syms = Array.isArray(basket?.syms) ? basket.syms.map(s => String(s || '').trim().toUpperCase()).filter(Boolean).slice(0, 4) : [];
    if (syms.length < 2) throw new Error('At least 2 symbols required');
    const list = loadBaskets(store).filter(b => b.name !== name);
    list.unshift({
      name,
      syms,
      range: basket.range || 'ALL',
      view: basket.view || 'overlay',
      mode: basket.mode || 'return',
      scale: basket.scale || 'linear',
      savedAt: new Date().toISOString(),
    });
    const bounded = list.slice(0, 30);
    store.setItem(BASKETS_STORAGE_KEY, JSON.stringify(bounded));
    return bounded;
  }

  function deleteBasket(name, storage) {
    const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!store) return [];
    const remaining = loadBaskets(store).filter(b => b.name !== String(name || '').trim());
    store.setItem(BASKETS_STORAGE_KEY, JSON.stringify(remaining));
    return remaining;
  }

  function computeWindowStats(candles) {
    if (!Array.isArray(candles) || candles.length < 2) return null;
    const closes = candles.map(c => Number(c.close)).filter(v => Number.isFinite(v) && v > 0);
    if (closes.length < 2) return null;
    const first = closes[0];
    const last = closes[closes.length - 1];
    const totalReturnPct = ((last / first) - 1) * 100;
    const years = Math.max(1 / 252, (closes.length - 1) / 252);
    const annReturnPct = (((last / first) ** (1 / years)) - 1) * 100;
    let peak = closes[0];
    let maxDrawdownPct = 0;
    let minClose = closes[0];
    let maxClose = closes[0];
    let upDays = 0;
    let ddStreak = 0;
    let maxDrawdownDays = 0;
    let worstDayPct = Infinity;
    let bestDayPct = -Infinity;
    let downsideSqSum = 0;
    const returns = [];
    for (let i = 0; i < closes.length; i += 1) {
      const px = closes[i];
      if (px >= peak) {
        peak = px;
        ddStreak = 0;
      } else {
        ddStreak += 1;
        if (ddStreak > maxDrawdownDays) maxDrawdownDays = ddStreak;
      }
      if (px > maxClose) maxClose = px;
      if (px < minClose) minClose = px;
      const dd = ((px / peak) - 1) * 100;
      if (dd < maxDrawdownPct) maxDrawdownPct = dd;
      if (i > 0) {
        const r = (px / closes[i - 1]) - 1;
        const rPct = r * 100;
        returns.push(r);
        if (r > 0) upDays += 1;
        if (r < 0) downsideSqSum += r * r;
        if (rPct < worstDayPct) worstDayPct = rPct;
        if (rPct > bestDayPct) bestDayPct = rPct;
      }
    }
    const currentDrawdownDays = ddStreak;
    const currentDrawdownPct = peak > 0 ? ((last / peak) - 1) * 100 : 0;
    const mean = returns.reduce((sum, r) => sum + r, 0) / returns.length;
    const variance = returns.reduce((sum, r) => sum + ((r - mean) ** 2), 0) / Math.max(1, returns.length - 1);
    const annVolPct = Math.sqrt(variance) * Math.sqrt(252) * 100;
    const downsideDevPct = Math.sqrt(downsideSqSum / returns.length) * Math.sqrt(252) * 100;
    const returnVolRatio = annVolPct > 0 ? annReturnPct / annVolPct : null;
    const sortinoLikeRatio = downsideDevPct > 0 ? annReturnPct / downsideDevPct : null;
    const winRatePct = (upDays / returns.length) * 100;
    return {
      firstClose: first,
      lastClose: last,
      minClose,
      maxClose,
      totalReturnPct,
      annReturnPct,
      maxDrawdownPct,
      currentDrawdownPct,
      maxDrawdownDays,
      currentDrawdownDays,
      worstDayPct: Number.isFinite(worstDayPct) ? worstDayPct : null,
      bestDayPct: Number.isFinite(bestDayPct) ? bestDayPct : null,
      annVolPct,
      downsideDevPct,
      returnVolRatio,
      sortinoLikeRatio,
      winRatePct,
      sessions: closes.length,
    };
  }

  function computeBetaVsSeries(targetCandles, baseCandles) {
    const n = Math.min(targetCandles.length, baseCandles.length);
    if (n < 3) return null;
    const rt = [];
    const rb = [];
    for (let i = 1; i < n; i += 1) {
      const tp = Number(targetCandles[i - 1].close), tc = Number(targetCandles[i].close);
      const bp = Number(baseCandles[i - 1].close), bc = Number(baseCandles[i].close);
      if (tp > 0 && tc > 0 && bp > 0 && bc > 0) {
        rt.push((tc / tp) - 1);
        rb.push((bc / bp) - 1);
      }
    }
    if (rb.length < 2) return null;
    const mt = rt.reduce((a, b) => a + b, 0) / rt.length;
    const mb = rb.reduce((a, b) => a + b, 0) / rb.length;
    let cov = 0, varB = 0;
    for (let i = 0; i < rb.length; i += 1) {
      cov += (rt[i] - mt) * (rb[i] - mb);
      varB += (rb[i] - mb) ** 2;
    }
    return varB > 0 ? cov / varB : null;
  }

  function computeCorrelationMatrix(histories) {
    const n = histories.length;
    const returnsList = histories.map((candles) => {
      const out = [];
      for (let i = 1; i < candles.length; i += 1) {
        const prev = Number(candles[i - 1].close);
        const cur = Number(candles[i].close);
        out.push(prev > 0 && cur > 0 ? (cur / prev) - 1 : 0);
      }
      return out;
    });
    const matrix = Array.from({ length: n }, () => Array(n).fill(null));
    for (let i = 0; i < n; i += 1) {
      matrix[i][i] = 1;
      const ri = returnsList[i];
      if (ri.length < 2) continue;
      const mi = ri.reduce((a, b) => a + b, 0) / ri.length;
      for (let j = i + 1; j < n; j += 1) {
        const rj = returnsList[j];
        if (rj.length !== ri.length) continue;
        const mj = rj.reduce((a, b) => a + b, 0) / rj.length;
        let cov = 0, vi = 0, vj = 0;
        for (let k = 0; k < ri.length; k += 1) {
          const di = ri[k] - mi;
          const dj = rj[k] - mj;
          cov += di * dj;
          vi += di * di;
          vj += dj * dj;
        }
        const denom = Math.sqrt(vi * vj);
        const corr = denom > 0 ? Math.max(-1, Math.min(1, cov / denom)) : null;
        matrix[i][j] = corr;
        matrix[j][i] = corr;
      }
    }
    return matrix;
  }

  function computeRollingCorrelation(candlesA, candlesB, window = 63) {
    if (!Array.isArray(candlesA) || !Array.isArray(candlesB) || window < 2) return [];
    const mapB = new Map(candlesB.map(c => [sessionKey(c.time) || String(c.time), Number(c.close)]));
    const aligned = [];
    for (const c of candlesA) {
      const key = sessionKey(c.time) || String(c.time);
      if (!mapB.has(key)) continue;
      const pa = Number(c.close);
      const pb = mapB.get(key);
      if (Number.isFinite(pa) && Number.isFinite(pb) && pa > 0 && pb > 0) {
        aligned.push({ time: c.time, a: pa, b: pb });
      }
    }
    if (aligned.length <= window) return [];
    const retA = [];
    const retB = [];
    const times = [];
    for (let i = 1; i < aligned.length; i += 1) {
      retA.push((aligned[i].a / aligned[i - 1].a) - 1);
      retB.push((aligned[i].b / aligned[i - 1].b) - 1);
      times.push(aligned[i].time);
    }
    const out = [];
    for (let i = window - 1; i < retA.length; i += 1) {
      let sumA = 0, sumB = 0;
      for (let k = i - window + 1; k <= i; k += 1) {
        sumA += retA[k];
        sumB += retB[k];
      }
      const mA = sumA / window;
      const mB = sumB / window;
      let cov = 0, vA = 0, vB = 0;
      for (let k = i - window + 1; k <= i; k += 1) {
        const dA = retA[k] - mA;
        const dB = retB[k] - mB;
        cov += dA * dB;
        vA += dA * dA;
        vB += dB * dB;
      }
      const denom = Math.sqrt(vA * vB);
      out.push({
        time: times[i],
        value: denom > 0 ? Number(Math.max(-1, Math.min(1, cov / denom)).toFixed(4)) : null,
      });
    }
    return out;
  }

  function formatQueryLiteral(raw) {
    const s = String(raw ?? '').trim();
    if (!s) return null;
    if (/^-?\d+(?:\.\d+)?$/.test(s)) return s;
    return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }

  function compileVisualRules(rules, combinator = 'AND') {
    const joiner = String(combinator || 'AND').toUpperCase() === 'OR' ? ' OR ' : ' AND ';
    const allowedOps = new Set(['>', '>=', '<', '<=', '=', '!=', 'BETWEEN', 'IS NULL', 'IS NOT NULL']);
    const clauses = [];
    for (const r of Array.isArray(rules) ? rules : []) {
      const field = String(r?.field || '').trim().toLowerCase();
      const op = String(r?.op || '').trim().toUpperCase();
      if (!field || !/^[a-z_][a-z0-9_]*$/.test(field) || !allowedOps.has(op)) continue;
      if (op === 'IS NULL' || op === 'IS NOT NULL') {
        clauses.push(`${field} ${op}`);
        continue;
      }
      if (op === 'BETWEEN') {
        const lo = formatQueryLiteral(r?.value);
        const hi = formatQueryLiteral(r?.value2);
        if (lo !== null && hi !== null) clauses.push(`${field} BETWEEN ${lo} AND ${hi}`);
        continue;
      }
      const lit = formatQueryLiteral(r?.value);
      if (lit !== null) clauses.push(`${field} ${op} ${lit}`);
    }
    return clauses.join(joiner);
  }

  function parseSimpleRulesToVisual(query, allowedFields) {
    const trimmed = String(query || '').trim();
    if (!trimmed) return { combinator: 'AND', rules: [{ field: 'adv20_cr', op: '>=', value: '5', value2: '' }] };
    // Reject parentheses, NOT, or IN(...) so advanced AST formulas are never mangled.
    if (/[()]|\bNOT\b|\bIN\s*\(/i.test(trimmed)) return null;
    const allowed = allowedFields instanceof Set ? allowedFields : new Set(Array.isArray(allowedFields) ? allowedFields : []);
    // Split on top-level AND / OR outside quotes while keeping BETWEEN lo AND hi intact.
    const parts = [];
    const seps = [];
    let buf = '';
    let quote = null;
    let inBetween = false;
    for (let i = 0; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (quote) {
        buf += ch;
        if (ch === '\\' && i + 1 < trimmed.length) { i += 1; buf += trimmed[i]; }
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; buf += ch; continue; }
      const rest = trimmed.slice(i);
      const prevOk = i === 0 || /\s/.test(trimmed[i - 1]);
      if (prevOk) {
        const bw = rest.match(/^BETWEEN\b/i);
        if (bw) { inBetween = true; buf += bw[0]; i += bw[0].length - 1; continue; }
        const sep = rest.match(/^(AND|OR)\b/i);
        if (sep && (i + sep[0].length >= trimmed.length || /\s/.test(trimmed[i + sep[0].length]))) {
          const word = sep[1].toUpperCase();
          if (word === 'AND' && inBetween) {
            inBetween = false;
            buf += sep[0];
            i += sep[0].length - 1;
            continue;
          }
          parts.push(buf.trim());
          seps.push(word);
          buf = '';
          i += sep[0].length - 1;
          continue;
        }
      }
      buf += ch;
    }
    if (quote) return null;
    if (buf.trim()) parts.push(buf.trim());
    if (!parts.length) return null;
    const uniqueSeps = new Set(seps);
    if (uniqueSeps.size > 1) return null;
    const combinator = uniqueSeps.has('OR') ? 'OR' : 'AND';
    const unquote = (raw) => {
      const s = raw.trim();
      if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
        return s.slice(1, -1).replace(/\\(["'\\])/g, '$1');
      }
      return s;
    };
    const rules = [];
    for (const part of parts) {
      let m = part.match(/^([a-z_][a-z0-9_]*)\s+IS\s+(NOT\s+)?NULL$/i);
      if (m) {
        const field = m[1].toLowerCase();
        if (allowed.size && !allowed.has(field)) return null;
        rules.push({ field, op: m[2] ? 'IS NOT NULL' : 'IS NULL', value: '', value2: '' });
        continue;
      }
      m = part.match(/^([a-z_][a-z0-9_]*)\s+BETWEEN\s+("[^"]*"|'[^']*'|[^\s]+)\s+AND\s+("[^"]*"|'[^']*'|[^\s]+)$/i);
      if (m) {
        const field = m[1].toLowerCase();
        if (allowed.size && !allowed.has(field)) return null;
        rules.push({ field, op: 'BETWEEN', value: unquote(m[2]), value2: unquote(m[3]) });
        continue;
      }
      m = part.match(/^([a-z_][a-z0-9_]*)\s*(>=|<=|!=|<>|>|<|=)\s*(.+)$/);
      if (m) {
        const field = m[1].toLowerCase();
        if (allowed.size && !allowed.has(field)) return null;
        const op = m[2] === '<>' ? '!=' : m[2];
        const rawVal = m[3].trim();
        if (!/^-?\d+(?:\.\d+)?$/.test(rawVal) && !/^("(?:\\.|[^"])*"|'(?:\\.|[^'])*')$/.test(rawVal)) return null;
        rules.push({ field, op, value: unquote(rawVal), value2: '' });
        continue;
      }
      return null;
    }
    return rules.length ? { combinator, rules } : null;
  }

  function defaultSortForQuery(fields) {
    const set = new Set(Array.isArray(fields) ? fields : []);
    if (set.has('return_5_session_pct') || set.has('official_adv5_cr')) return 'return_5_session_pct:desc';
    if (set.has('rs_vs_nifty500_pct') && set.has('return_60_session_pct')) return 'rs_vs_nifty500_pct:desc';
    if (set.has('return_60_session_pct')) return 'return_60_session_pct:desc';
    if (set.has('return_20_session_pct')) return 'return_20_session_pct:desc';
    if (set.has('rs_vs_nifty500_pct')) return 'rs_vs_nifty500_pct:desc';
    if (set.has('pe') && !set.has('rs_pct') && !set.has('adv20_cr')) return 'pe:asc';
    if (set.has('adv20_cr') && !set.has('rs_pct')) return 'adv20_cr:desc';
    return 'rs_pct:desc';
  }

  function enableSegmentedArrows(group) {
    if (!group) return;
    const buttons = () => Array.from(group.querySelectorAll('button:not(:disabled)'));
    group.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      const list = buttons();
      const idx = list.indexOf(document.activeElement);
      if (idx === -1 || list.length < 2) return;
      event.preventDefault();
      const next = list[(idx + (event.key === 'ArrowRight' ? 1 : -1) + list.length) % list.length];
      next.focus();
      next.click();
    });
  }

  function syncSegment(group, active) {
    const buttons = [...group.querySelectorAll('button')];
    const selected = buttons.find(button => button === active && !button.disabled) || buttons.find(button => !button.disabled);
    for (const button of buttons) {
      button.setAttribute('aria-pressed', String(button === selected));
      button.tabIndex = button === selected ? 0 : -1;
    }
  }

  function loadPrefs() {
    try {
      const parsed = JSON.parse(root.localStorage?.getItem(STUDIO_PREFS_KEY) || '{}');
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_e) {
      return {};
    }
  }

  function savePrefs(prefs) {
    try {
      root.localStorage?.setItem(STUDIO_PREFS_KEY, JSON.stringify(prefs));
    } catch (_e) { /* noop */ }
  }

  function parseStudioHash() {
    const hash = String(root.location?.hash || '');
    if (!hash.startsWith('#tab-research-studio?')) return null;
    const params = new URLSearchParams(hash.slice(hash.indexOf('?') + 1));
    const isoDate = v => (/^\d{4}-\d{2}-\d{2}$/.test(v || '') ? v : null);
    return {
      syms: (params.get('syms') || '').split(',').map(s => s.trim().toUpperCase()).filter(Boolean).slice(0, 4),
      range: ['3M', '6M', '1Y', 'ALL', 'CUSTOM'].includes(params.get('range')) ? params.get('range') : null,
      view: ['overlay', 'split'].includes(params.get('view')) ? params.get('view') : null,
      mode: ['return', 'drawdown', 'ratio'].includes(params.get('mode')) ? params.get('mode') : null,
      scale: ['linear', 'log'].includes(params.get('scale')) ? params.get('scale') : null,
      from: isoDate(params.get('from')),
      to: isoDate(params.get('to')),
    };
  }

  function insertAtCaret(textarea, snippet) {
    const start = textarea.selectionStart ?? textarea.value.length;
    const end = textarea.selectionEnd ?? textarea.value.length;
    const before = textarea.value.slice(0, start);
    const after = textarea.value.slice(end);
    const padBefore = before && !/\s|\($/.test(before) ? ' ' : '';
    const padAfter = after && !/^\s|\)/.test(after) ? ' ' : '';
    textarea.value = `${before}${padBefore}${snippet}${padAfter}${after}`;
    const pos = before.length + padBefore.length + snippet.length + padAfter.length;
    textarea.focus();
    textarea.setSelectionRange(pos, pos);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function corrColor(val) {
    if (val === null || !Number.isFinite(val)) return 'transparent';
    const alpha = (Math.abs(val) * 0.28).toFixed(3);
    return val >= 0 ? `rgba(15, 118, 110, ${alpha})` : `rgba(155, 65, 53, ${alpha})`;
  }

  function mountPilot(container, records, applyQuery, openExplorer) {
    const engine = root.StockerboardQueryEngine;
    const controller = createStudioController();
    const quotes = new Map(records.map(row => [row.symbol, row]));
    const formatter = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 });
    const rupees = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2 });
    const dates = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
    const formatDate = date => dates.format(new Date(`${date}T00:00:00Z`));
    const prefs = loadPrefs();
    const hashState = parseStudioHash();

    let request;
    let liveTimer = null;
    let lastComparison = null;
    let activeView = hashState?.view || (['overlay', 'split'].includes(prefs.view) ? prefs.view : 'overlay');
    let activeRange = hashState?.range || (['3M', '6M', '1Y', 'ALL'].includes(prefs.range) ? prefs.range : 'ALL');
    let activeMode = hashState?.mode || (['return', 'drawdown', 'ratio'].includes(prefs.mode) ? prefs.mode : 'return');
    let activeScale = activeMode === 'drawdown' ? 'linear'
      : (hashState?.scale || (['linear', 'log'].includes(prefs.scale) ? prefs.scale : 'linear'));
    let customFrom = hashState?.from || '';
    let customTo = hashState?.to || '';
    const hiddenSymbols = new Set();
    let activeOverlayChart = null;
    let activeSplitCharts = [];
    let rollingCorrCleanup = null;
    const disposeRollingCorr = () => {
      if (rollingCorrCleanup) {
        try { rollingCorrCleanup(); } catch (_e) { /* noop */ }
        rollingCorrCleanup = null;
      }
    };
    let showRollingCorr = false;
    let visualCombinator = 'AND';
    let visualMode = 'code';
    let visualRules = [{ field: 'adv20_cr', op: '>=', value: '5', value2: '' }];
    if (customFrom || customTo) activeRange = 'CUSTOM';

    const availableFields = new Set(engine?.ALLOWED_FIELDS || []);
    const populatedFields = new Set();
    for (const r of records) {
      for (const key of availableFields) {
        if (r[key] !== null && r[key] !== undefined && r[key] !== '') populatedFields.add(key);
      }
    }
    const validPresets = SAMPLE_PAIRS.filter(([, syms]) => syms.every(s => quotes.has(s)));
    // Peer baskets for the Compare card: sampled pairs first, then live sector peers
    // so the card never renders as an empty shell when a sample symbol is missing.
    const peerBaskets = validPresets.slice();
    if (!peerBaskets.length) {
      const peersBySector = new Map();
      for (const row of records) {
        if (!row.sector) continue;
        const bucket = peersBySector.get(row.sector);
        if (bucket) {
          if (bucket.length < 2) bucket.push(row);
        } else {
          peersBySector.set(row.sector, [row]);
        }
      }
      for (const [sector, rows] of peersBySector) {
        if (rows.length === 2) peerBaskets.push([`${sector} peers`, rows.map(r => r.symbol)]);
        if (peerBaskets.length >= 3) break;
      }
      if (!peerBaskets.length) {
        const liquid = records
          .filter(r => Number.isFinite(r.adv20_cr))
          .sort((a, b) => b.adv20_cr - a.adv20_cr)
          .slice(0, 2)
          .map(r => r.symbol);
        if (liquid.length === 2) peerBaskets.push(['Most liquid', liquid]);
      }
    }

    container.replaceChildren();
    const header = createEl('header', 'sb-research-header');
    const headLeft = createEl('div');
    const titleEl = createEl('h2', '', 'Research Studio');
    titleEl.id = 'sb-studio-title';
    titleEl.tabIndex = -1;
    headLeft.append(titleEl, createEl('p', '', 'Screen for ideas, then compare returns and risk.'));
    const backBtn = createEl('button', 'sb-research-button', '← Market Explorer');
    backBtn.type = 'button';
    backBtn.dataset.explorer = '';
    header.append(headLeft, backBtn);

    const tools = createEl('div', 'sb-studio-tools');
    // --- Card 1: Query builder ---
    const qCard = createEl('section', 'sb-studio-card');
    qCard.setAttribute('aria-labelledby', 'sb-screen-title');
    const qTitle = createEl('h3', '', 'Build a screen');
    qTitle.id = 'sb-screen-title';
    qCard.append(qTitle, createEl('p', '', 'Start with a preset or combine your own rules.'));

    const ruleForm = createEl('form');
    ruleForm.dataset.ruleForm = '';
    const builderModeGrp = createEl('div', 'sb-segmented');
    builderModeGrp.setAttribute('role', 'group');
    builderModeGrp.setAttribute('aria-label', 'Query builder mode');
    const codeModeBtn = createEl('button', '', 'Formula');
    codeModeBtn.type = 'button';
    codeModeBtn.setAttribute('aria-pressed', 'true');
    const visualModeBtn = createEl('button', '', 'Visual');
    visualModeBtn.type = 'button';
    visualModeBtn.setAttribute('aria-pressed', 'false');
    builderModeGrp.append(visualModeBtn, codeModeBtn);
    enableSegmentedArrows(builderModeGrp);

    const vrWrap = createEl('div', 'sb-vr-wrap');
    vrWrap.dataset.visualBuilder = '';
    vrWrap.hidden = true;
    const vrControls = createEl('div', 'sb-vr-controls');
    const vrMatchLabel = createEl('span', 'sb-studio-mini-label', 'Match');
    const vrCombGrp = createEl('div', 'sb-segmented');
    vrCombGrp.setAttribute('role', 'group');
    vrCombGrp.setAttribute('aria-label', 'Rule combinator');
    const vrAllBtn = createEl('button', '', 'All (AND)');
    vrAllBtn.type = 'button';
    vrAllBtn.setAttribute('aria-pressed', 'true');
    const vrAnyBtn = createEl('button', '', 'Any (OR)');
    vrAnyBtn.type = 'button';
    vrAnyBtn.setAttribute('aria-pressed', 'false');
    vrCombGrp.append(vrAllBtn, vrAnyBtn);
    const vrAddBtn = createEl('button', 'sb-research-button', '+ Add rule');
    vrAddBtn.type = 'button';
    vrControls.append(vrMatchLabel, vrCombGrp, vrAddBtn);
    const vrRows = createEl('div', 'sb-vr-wrap');
    vrWrap.append(vrControls, vrRows);

    const ruleLabel = createEl('label', '', 'Query');
    const ruleInputWrap = createEl('div', 'sb-ac-wrap');
    const ruleInput = createEl('textarea', 'sb-studio-query');
    ruleInput.dataset.rule = '';
    ruleInput.rows = 2;
    ruleInput.spellcheck = false;
    ruleInput.autocomplete = 'off';
    ruleInput.placeholder = 'pe > 0 AND pe <= 25 AND adv20_cr >= 5';
    ruleInput.setAttribute('aria-describedby', 'sb-query-help sb-query-status');
    const acList = createEl('ul', 'sb-ac-list');
    acList.setAttribute('role', 'listbox');
    acList.hidden = true;
    ruleInputWrap.append(ruleInput, acList);
    ruleLabel.append(ruleInputWrap);
    const liveStatus = createEl('p', 'sb-studio-status sb-studio-query-footer');
    liveStatus.id = 'sb-query-status';
    liveStatus.setAttribute('role', 'status');
    liveStatus.dataset.liveStatus = '';

    const opBar = createEl('div', 'sb-studio-op-bar');
    opBar.append(createEl('span', 'sb-studio-mini-label', 'Operators'));
    for (const op of OPERATORS) {
      const b = createEl('button', 'sb-op-chip', op);
      b.type = 'button';
      b.addEventListener('click', () => insertAtCaret(ruleInput, op));
      opBar.append(b);
    }

    const examples = createEl('div', 'sb-studio-examples');
    examples.id = 'sb-query-help';
    examples.append(createEl('span', '', 'Presets'));
    for (const [label, q] of [
      ['P/E ≤ 25', 'pe > 0 AND pe <= 25'],
      ['Top 20% RS', 'rs_pct >= 80'],
      ['Liquid Nifty 500 leaders', 'adv20_cr >= 5 AND rs_vs_nifty500_pct > 0'],
    ]) {
      const b = createEl('button', 'sb-research-button sb-research-text');
      b.type = 'button';
      b.dataset.example = q;
      b.append(createEl('span', 'sb-preset-label', label));
      try {
        const presetHits = records.filter(engine.compileQuery(q).predicate).length;
        b.append(createEl('span', 'sb-preset-tag', `${formatter.format(presetHits)} ${presetHits === 1 ? 'match' : 'matches'}`));
      } catch (_err) { /* untagged preset — compile errors surface when clicked */ }
      examples.append(b);
    }

    const fieldRef = createEl('details', 'sb-studio-field-ref');
    fieldRef.append(createEl('summary', '', 'Browse fields'));
    const refGroupsWrap = createEl('div', 'sb-studio-ref-groups');
    for (const [groupName, fields] of FIELD_GROUPS) {
      const visible = fields.filter(f => availableFields.has(f));
      if (!visible.length) continue;
      const g = createEl('div', 'sb-studio-ref-group');
      g.append(createEl('h4', '', groupName));
      const chips = createEl('div', 'sb-studio-ref-chips');
      for (const f of visible) {
        const hasData = populatedFields.has(f);
        const btn = createEl('button', `sb-field-chip${hasData ? '' : ' is-empty'}`, f);
        btn.type = 'button';
        btn.title = hasData ? `Insert ${f}` : `${f} — no data in this release`;
        btn.addEventListener('click', () => {
          if (visualMode === 'visual') setBuilderMode('code', false);
          insertAtCaret(ruleInput, f);
        });
        chips.append(btn);
      }
      g.append(chips);
      refGroupsWrap.append(g);
    }
    fieldRef.append(refGroupsWrap);

    const ruleActions = createEl('div', 'sb-research-actions sb-studio-rule-actions');
    const viewResBtn = createEl('button', 'sb-research-button sb-research-primary', 'View results in Explorer ↗');
    viewResBtn.type = 'button';
    viewResBtn.dataset.viewResults = '';
    viewResBtn.disabled = true;
    const applyBtn = createEl('button', 'sb-research-button', 'Apply only');
    applyBtn.type = 'submit';
    applyBtn.title = 'Apply this query to Market Explorer without leaving Research Studio';
    const clearQueryBtn = createEl('button', 'sb-research-button sb-research-text', 'Clear');
    clearQueryBtn.type = 'button';
    clearQueryBtn.hidden = true;
    ruleActions.append(viewResBtn, applyBtn, clearQueryBtn);

    const previewWrap = createEl('div', 'sb-studio-preview-wrap');
    previewWrap.dataset.previewWrap = '';
    previewWrap.hidden = true;
    const previewHeadBar = createEl('div', 'sb-studio-preview-bar');
    previewHeadBar.append(createEl('span', 'sb-studio-mini-label', 'Top 5 preview'));
    const previewSort = createEl('select');
    previewSort.setAttribute('aria-label', 'Sort top 5 preview');
    for (const [val, txt] of [
      ['rs_pct:desc', 'RS %ile ↓'],
      ['return_5_session_pct:desc', '5D return ↓'],
      ['return_20_session_pct:desc', '20D return ↓'],
      ['return_60_session_pct:desc', '60D return ↓'],
      ['rs_vs_nifty500_pct:desc', 'Vs Nifty 500 ↓'],
      ['adv20_cr:desc', 'ADV20 ↓'],
      ['pe:asc', 'P/E ↑'],
    ]) previewSort.append(new Option(txt, val));
    previewHeadBar.append(previewSort);
    const previewTable = createEl('table', 'sb-studio-risk-table');
    previewTable.setAttribute('aria-label', 'Query top matches preview');
    const pHead = createEl('thead');
    const pHeadTr = createEl('tr');
    const pMetricTh = createEl('th', 'sb-explorer-number', 'P/E');
    for (const [label, cls] of [['Symbol', ''], ['Close', 'sb-explorer-number'], ['ADV20', 'sb-explorer-number'], ['RS pct', 'sb-explorer-number']]) {
      pHeadTr.append(createEl('th', cls, label));
    }
    pHeadTr.append(pMetricTh, createEl('th', 'sb-explorer-number', 'Action'));
    pHead.append(pHeadTr);
    const previewBody = createEl('tbody');
    previewTable.append(pHead, previewBody);
    previewWrap.append(previewHeadBar, previewTable);

    const ruleStatus = createEl('p', 'sb-studio-status');
    ruleStatus.setAttribute('role', 'status');
    ruleStatus.dataset.ruleStatus = '';

    const savedDetails = createEl('details', 'sb-studio-saved');
    savedDetails.append(createEl('summary', '', 'Saved screens'));
    const savedControls = createEl('div', 'sb-studio-saved-controls');
    const savedOpen = createEl('div', 'sb-studio-saved-open');
    const savedLabel = createEl('label', '', 'Open saved screen');
    const savedSel = createEl('select');
    savedSel.dataset.saved = '';
    savedLabel.append(savedSel);
    const delBtn = createEl('button', 'sb-research-button', 'Delete');
    delBtn.type = 'button';
    delBtn.dataset.deleteScreen = '';
    delBtn.disabled = true;
    savedOpen.append(savedLabel, delBtn);

    const saveForm = createEl('form');
    saveForm.dataset.saveForm = '';
    const nameLabel = createEl('label', '', 'Screen name');
    const nameInput = createEl('input');
    nameInput.dataset.name = '';
    nameInput.maxLength = 80;
    nameInput.placeholder = 'Name this screen';
    nameInput.required = true;
    nameLabel.append(nameInput);
    const saveBtn = createEl('button', 'sb-research-button', 'Save screen');
    saveBtn.type = 'submit';
    saveForm.append(nameLabel, saveBtn);
    const backupRow = createEl('div', 'sb-studio-backup-row');
    const exportCfgBtn = createEl('button', 'sb-research-button', 'Export JSON');
    exportCfgBtn.type = 'button';
    const importCfgBtn = createEl('button', 'sb-research-button', 'Import JSON');
    importCfgBtn.type = 'button';
    const importCfgInput = createEl('input');
    importCfgInput.type = 'file';
    importCfgInput.accept = 'application/json,.json';
    importCfgInput.hidden = true;
    backupRow.append(exportCfgBtn, importCfgBtn, importCfgInput);
    savedControls.append(savedOpen, saveForm, backupRow);
    savedDetails.append(savedControls);

    ruleForm.append(examples, builderModeGrp, vrWrap, ruleLabel, liveStatus, opBar, fieldRef, ruleActions);
    qCard.append(ruleForm, previewWrap, ruleStatus, savedDetails);

    // --- Card 2: Compare stocks ---
    const cCard = createEl('section', 'sb-studio-card');
    cCard.setAttribute('aria-labelledby', 'sb-compare-title');
    const cTitle = createEl('h3', '', 'Compare stocks');
    cTitle.id = 'sb-compare-title';
    cCard.append(cTitle, createEl('p', '', 'Choose two to four stocks. Charts use shared trading dates.'));

    const compareForm = createEl('form');
    compareForm.dataset.compareForm = '';
    const symGrid = createEl('div', 'sb-studio-symbols sb-studio-symbols-4');
    const symbolInputs = [];
    const slotErrs = [];
    const datalist = createEl('datalist');
    datalist.id = 'sb-studio-symbols';
    const optFrag = document.createDocumentFragment();
    for (const row of records) {
      const option = document.createElement('option');
      option.value = row.symbol;
      option.label = row.name || row.symbol;
      optFrag.append(option);
    }
    datalist.append(optFrag);

    const defaults = hashState?.syms?.length >= 2 ? hashState.syms : (Array.isArray(prefs.syms) && prefs.syms.length >= 2 ? prefs.syms : []);
    [['first', 'Symbol 1', 'e.g. TCS', true], ['second', 'Symbol 2', 'e.g. INFY', true], ['third', 'Symbol 3', 'Optional', false], ['fourth', 'Symbol 4', 'Optional', false]].forEach(([key, label, ph, req], i) => {
      const wrap = createEl('div', 'sb-sym-slot');
      const lbl = createEl('label', '', label);
      const box = createEl('div', 'sb-sym-input-box');
      const inp = createEl('input');
      inp.dataset[key] = '';
      inp.id = `sb-studio-symbol-${i + 1}`;
      lbl.htmlFor = inp.id;
      inp.setAttribute('list', 'sb-studio-symbols');
      inp.maxLength = 30;
      inp.placeholder = ph;
      inp.autocomplete = 'off';
      inp.autocapitalize = 'characters';
      inp.required = req;
      if (defaults[i]) inp.value = defaults[i];
      const clr = createEl('button', 'sb-sym-clear', '×');
      clr.type = 'button';
      clr.setAttribute('aria-label', `Clear ${label}`);
      clr.hidden = !inp.value;
      clr.addEventListener('click', () => { inp.value = ''; clr.hidden = true; errEl.textContent = ''; inp.removeAttribute('aria-invalid'); inp.focus(); });
      inp.addEventListener('input', () => {
        clr.hidden = !inp.value;
        errEl.textContent = '';
        symbolInputs.forEach(o => o.removeAttribute('aria-invalid'));
      });
      const errEl = createEl('span', 'sb-sym-error');
      errEl.id = `${inp.id}-error`;
      inp.setAttribute('aria-describedby', errEl.id);
      box.append(inp, clr);
      wrap.append(lbl, box, errEl);
      symGrid.append(wrap);
      symbolInputs.push(inp);
      slotErrs.push(errEl);
    });

    const presetRow = createEl('div', 'sb-studio-examples');
    if (peerBaskets.length) {
      presetRow.append(createEl('span', '', 'Quick compare'));
      for (const [label, syms] of peerBaskets) {
        const b = createEl('button', 'sb-research-button sb-research-text');
        b.type = 'button';
        b.dataset.preset = syms.join(',');
        b.title = syms.join(' vs ');
        b.append(createEl('span', 'sb-preset-label', label));
        presetRow.append(b);
      }
    }
    if (defaults.length >= 2) {
      const replay = createEl('button', 'sb-research-button sb-research-text');
      replay.type = 'button';
      replay.dataset.preset = defaults.join(',');
      replay.title = 'Reload your last comparison';
      replay.append(createEl('span', 'sb-preset-label', `↻ Replay ${defaults.slice(0, 4).join(' vs ')}`));
      presetRow.append(replay);
    }
    const compareActions = createEl('div', 'sb-research-actions sb-studio-compare-actions');
    const compareBtn = createEl('button', 'sb-research-button sb-research-primary', 'Compare');
    compareBtn.type = 'submit';
    const swapBtn = createEl('button', 'sb-research-button', '⇄ Swap 1 & 2');
    swapBtn.type = 'button';
    swapBtn.addEventListener('click', () => {
      const tmp = symbolInputs[0].value;
      symbolInputs[0].value = symbolInputs[1].value;
      symbolInputs[1].value = tmp;
      symbolInputs.forEach(inp => inp.dispatchEvent(new Event('input')));
    });
    const syncLabel = createEl('label', 'sb-studio-check');
    const syncChk = createEl('input');
    syncChk.type = 'checkbox';
    syncChk.checked = true;
    syncLabel.append(syncChk, document.createTextNode(' Sync range & crosshair'));
    compareActions.append(compareBtn, swapBtn, syncLabel);

    const chartStatus = createEl('p', 'sb-studio-status');
    chartStatus.setAttribute('role', 'status');
    chartStatus.dataset.chartStatus = '';

    compareForm.append(symGrid, datalist, presetRow, compareActions);
    const basketDetails = createEl('details', 'sb-studio-saved');
    basketDetails.append(createEl('summary', '', 'Saved peer baskets'));
    const basketControls = createEl('div', 'sb-studio-saved-controls');
    const basketOpenRow = createEl('div', 'sb-studio-saved-open');
    const basketSelLabel = createEl('label', '', 'Load peer basket');
    const basketSel = createEl('select');
    basketSel.dataset.basketSelect = '';
    basketSelLabel.append(basketSel);
    const basketDelBtn = createEl('button', 'sb-research-button', 'Delete');
    basketDelBtn.type = 'button';
    basketDelBtn.disabled = true;
    basketOpenRow.append(basketSelLabel, basketDelBtn);
    const basketSaveForm = createEl('form');
    const basketNameLabel = createEl('label', '', 'Basket name');
    const basketNameInput = createEl('input');
    basketNameInput.maxLength = 80;
    basketNameInput.placeholder = 'e.g. IT Big 4';
    basketNameInput.required = true;
    basketNameLabel.append(basketNameInput);
    const basketSaveBtn = createEl('button', 'sb-research-button', 'Save basket');
    basketSaveBtn.type = 'submit';
    basketSaveForm.append(basketNameLabel, basketSaveBtn);
    basketControls.append(basketOpenRow, basketSaveForm);
    basketDetails.append(basketControls);
    cCard.append(compareForm, chartStatus, basketDetails);
    tools.append(qCard, cCard);

    // --- Comparison results panel ---
    const comparison = createEl('section', 'sb-studio-comparison');
    comparison.dataset.comparison = '';
    comparison.hidden = true;
    comparison.setAttribute('aria-labelledby', 'sb-comparison-title');
    const compHeader = createEl('header', 'sb-studio-comp-header');
    const compHeadLeft = createEl('div');
    const compTitle = createEl('h3', '', 'Relative performance & risk');
    compTitle.id = 'sb-comparison-title';
    const periodEl = createEl('p');
    periodEl.dataset.period = '';
    compHeadLeft.append(compTitle, periodEl);

    const toolbar = createEl('div', 'sb-studio-toolbar');
    const makeSeg = (label, attr, items, active) => {
      const grp = createEl('div', 'sb-segmented');
      grp.setAttribute('role', 'group');
      grp.setAttribute('aria-label', label);
      for (const [val, txt] of items) {
        const b = createEl('button', '', txt);
        b.type = 'button';
        b.dataset[attr] = val;
        b.setAttribute('aria-pressed', String(val === active));
        b.tabIndex = val === active ? 0 : -1;
        grp.append(b);
      }
      enableSegmentedArrows(grp);
      return grp;
    };
    const rangeGrp = makeSeg('Lookback window', 'range', [['3M', '3M'], ['6M', '6M'], ['1Y', '1Y'], ['ALL', 'ALL']], activeRange);
    const dateRangeWrap = createEl('div', 'sb-studio-date-range');
    const fromInput = createEl('input');
    fromInput.type = 'date';
    fromInput.setAttribute('aria-label', 'Start date');
    fromInput.value = customFrom;
    const toInput = createEl('input');
    toInput.type = 'date';
    toInput.setAttribute('aria-label', 'End date');
    toInput.value = customTo;
    dateRangeWrap.append(fromInput, createEl('span', '', '→'), toInput);
    const modeGrp = makeSeg('Metric mode', 'chartMode', [['return', 'Return %'], ['drawdown', 'Drawdown %'], ['ratio', 'Ratio (1÷2)']], activeMode);
    const scaleGrp = makeSeg('Price scale', 'chartScale', [['linear', 'Linear'], ['log', 'Log']], activeScale);
    const logScale = scaleGrp.querySelector('[data-chart-scale="log"]');
    logScale.disabled = activeMode === 'drawdown';
    logScale.title = 'Log scale applies to indexed returns (base 100) and price ratios (requires positive values)';
    const viewGrp = makeSeg('Chart layout', 'chartView', [['overlay', 'Overlay'], ['split', 'Split panes']], activeView);
    const splitBtn = viewGrp.querySelector('[data-chart-view="split"]');
    const exportCsvBtn = createEl('button', 'sb-research-button', 'Export CSV');
    exportCsvBtn.type = 'button';
    const exportPngBtn = createEl('button', 'sb-research-button', 'Export PNG');
    exportPngBtn.type = 'button';
    const copyTableBtn = createEl('button', 'sb-research-button', 'Copy table');
    copyTableBtn.type = 'button';
    const shareBtn = createEl('button', 'sb-research-button', 'Copy link');
    shareBtn.type = 'button';
    toolbar.append(rangeGrp, dateRangeWrap, modeGrp, scaleGrp, viewGrp, exportCsvBtn, exportPngBtn, copyTableBtn, shareBtn);
    const scaleNote = createEl('p', 'sb-studio-scale-note');
    scaleNote.hidden = true;
    compHeader.append(compHeadLeft, toolbar);

    const srSummary = createEl('p', 'sb-sr-only');
    srSummary.setAttribute('aria-live', 'polite');
    const compKpis = createEl('div', 'sb-studio-kpis');
    compKpis.dataset.compKpis = '';
    const grid = createEl('div', 'sb-studio-grid');
    grid.dataset.layout = '2';

    const riskWrap = createEl('div', 'sb-studio-risk-wrap');
    riskWrap.tabIndex = 0;
    riskWrap.setAttribute('role', 'region');
    riskWrap.setAttribute('aria-label', 'Comparison metrics. Scroll to see all columns.');
    const riskTable = createEl('table', 'sb-studio-risk-table');
    riskTable.setAttribute('aria-label', 'Comparison performance and risk summary');
    const rHead = createEl('thead');
    const rHeadTr = createEl('tr');
    for (const [txt, cls] of [
      ['Symbol', ''], ['Total return', 'sb-explorer-number'], ['Vs Symbol 1', 'sb-explorer-number'],
      ['Max DD', 'sb-explorer-number'], ['Current DD', 'sb-explorer-number'], ['Days underwater', 'sb-explorer-number'],
      ['Worst day', 'sb-explorer-number'], ['Best day', 'sb-explorer-number'],
      ['Ann. vol', 'sb-explorer-number'], ['Ret / Vol*', 'sb-explorer-number'], ['Sortino*', 'sb-explorer-number'],
      ['Beta vs 1', 'sb-explorer-number'], ['Win rate', 'sb-explorer-number'],
      ['Range (Low – High)', 'sb-explorer-number'], ['ADV20 (₹ Cr)', 'sb-explorer-number'], ['RS pct', 'sb-explorer-number'],
    ]) rHeadTr.append(createEl('th', cls, txt));
    rHead.append(rHeadTr);
    const riskBody = createEl('tbody');
    riskBody.dataset.riskBody = '';
    riskTable.append(rHead, riskBody);
    riskWrap.append(riskTable);

    const corrWrap = createEl('div', 'sb-studio-corr-wrap');
    corrWrap.hidden = true;
    const corrHeader = createEl('div', 'sb-studio-preview-bar');
    const corrTitle = createEl('h4', 'sb-studio-subhead', 'Pairwise daily return correlation');
    const rollCorrBtn = createEl('button', 'sb-research-button', 'Show rolling 63D correlation (1 vs 2)');
    rollCorrBtn.type = 'button';
    rollCorrBtn.dataset.toggleRollingCorr = '';
    rollCorrBtn.setAttribute('aria-pressed', 'false');
    corrHeader.append(corrTitle, rollCorrBtn);
    const corrTable = createEl('table', 'sb-studio-risk-table sb-corr-table');
    corrTable.setAttribute('aria-label', 'Daily return correlation matrix');
    const rollCorrBox = createEl('div', 'sb-studio-chart-canvas');
    rollCorrBox.style.height = '160px';
    rollCorrBox.style.marginTop = '12px';
    rollCorrBox.hidden = true;
    rollCorrBox.setAttribute('role', 'img');
    rollCorrBox.setAttribute('aria-label', 'Rolling 63-session return correlation between Symbol 1 and Symbol 2');
    corrWrap.append(corrHeader, corrTable, rollCorrBox);

    const fundWrap = createEl('div', 'sb-studio-corr-wrap');
    fundWrap.hidden = true;
    const fundTitle = createEl('h4', 'sb-studio-subhead', 'Peer fundamentals & liquidity');
    const fundTable = createEl('table', 'sb-studio-risk-table');
    fundTable.setAttribute('aria-label', 'Peer fundamentals comparison');
    fundWrap.append(fundTitle, fundTable);

    const attr = createEl('p', 'sb-studio-attribution');
    attr.append(
      document.createTextNode('Price returns exclude dividends and are aligned to exact common sessions. Volatility = daily return stdev × √252. *Ret / Vol = annualized return ÷ annualized volatility; *Sortino = annualized return ÷ downside deviation (target 0%, no risk-free rate deduction). Days underwater = current / max consecutive sessions below peak. Charts by '),
    );
    const tvLink = createEl('a', '', 'TradingView');
    tvLink.href = 'https://www.tradingview.com/';
    tvLink.target = '_blank';
    tvLink.rel = 'noopener noreferrer';
    attr.append(tvLink, document.createTextNode('.'));

    comparison.append(compHeader, scaleNote, srSummary, compKpis, grid, riskWrap, corrWrap, fundWrap, attr);
    container.append(header, tools, comparison);

    const status = (output, message, error = false) => {
      output.textContent = message;
      output.classList.toggle('sb-research-error', error);
    };

    let lastAppliedQuery = null;
    let userPickedPreviewSort = false;
    const normalizeQuery = (q) => String(q || '').trim().replace(/\s+/g, ' ');
    const openCurrentResults = () => {
      try {
        runQuery(true);
        if (openExplorer) openExplorer();
      } catch (error) {
        ruleInput.setAttribute('aria-invalid', 'true');
        status(ruleStatus, error.message, true);
      }
    };
    if (openExplorer) {
      backBtn.addEventListener('click', openExplorer);
      viewResBtn.addEventListener('click', openCurrentResults);
    } else {
      viewResBtn.hidden = true;
    }
    clearQueryBtn.addEventListener('click', () => {
      clearTimeout(liveTimer);
      ruleInput.value = '';
      ruleInput.removeAttribute('aria-invalid');
      userPickedPreviewSort = false;
      lastAppliedQuery = null;
      if (visualMode === 'visual') {
        visualRules = [{ field: 'adv20_cr', op: '>=', value: '5', value2: '' }];
        renderVisualRows();
      }
      savePrefs({ ...loadPrefs(), lastQuery: '' });
      applyQuery(null, true, '', []);
      syncPresetHighlight();
      updateLivePreview();
      status(ruleStatus, 'Query cleared.');
      if (visualMode === 'code') ruleInput.focus();
    });
    const hasAdminWorklist = document.querySelector('meta[name="stockme-admin-institutional-worklist"]')?.content === 'enabled';
    const missingScreens = [];
    for (const preset of examples.querySelectorAll('[data-example]')) {
      const missing = engine.compileQuery(preset.dataset.example).fields.filter(key => !populatedFields.has(key));
      if (missing.length) {
        const presetLabel = preset.querySelector('.sb-preset-label')?.textContent || preset.textContent;
        missingScreens.push(createEl('li', '', presetLabel + ' — Nifty 500 comparison or turnover unavailable'));
        preset.remove();
      }
    }
    const swingInputs = {
      official_adv5_cr: '5-session exchange turnover', adv_value_basis: '20-session exchange turnover',
      return_5_session_pct: '5-session returns', return_20_session_pct: '20-session returns',
      return_60_session_pct: '60-session returns', sma20_dist_pct: '20-session moving average',
      sma50_dist_pct: '50-session moving average', deliv_pct_20d: 'delivery data',
      ownership_status: 'comparable filings', fii_change_pp: 'FPI changes', dii_change_pp: 'DII changes',
      rs_vs_nifty500_pct: 'Nifty 500 comparison', adv20_cr: 'average traded value',
    };
    for (const screen of [
      ...(root.StockerboardExplorer?.prepareSwingScreens(records, hasAdminWorklist) || []),
      ...(root.StockerboardExplorer?.prepareInvestorScreens?.(records) || []),
    ]) {
      const suffix = (screen.label.includes('Admin') || screen.label.includes('Liquid') || screen.label.includes('Quality') || screen.label.includes('Pullback')) ? '' : ' swing';
      const b = createEl('button', `sb-research-button sb-research-text${screen.coverage === 0 ? ' is-unavailable-preset' : ''}`);
      b.type = 'button';
      b.dataset.example = screen.query;
      b.append(createEl('span', 'sb-preset-label', `${screen.label}${suffix}`));
      if (screen.coverage === 0) {
        const missing = screen.rules.filter(([key, op, value]) =>
          op === '=' ? !records.some(row => row[key] === value) : !populatedFields.has(key)
        ).map(([key]) => swingInputs[key] || key);
        b.title = missing.length ? 'Missing ' + missing.join(', ') : 'No stock has all required inputs';
        missingScreens.push(createEl('li', '', screen.label + ' — ' + b.title));
        continue;
      } else {
        b.append(createEl('span', 'sb-preset-tag', `${formatter.format(screen.matchCount)} ${screen.matchCount === 1 ? 'match' : 'matches'}`));
      }
      examples.append(b);
    }
    if (missingScreens.length) {
      const details = createEl('details', 'sb-studio-field-ref');
      const list = createEl('ul');
      list.append(...missingScreens);
      details.append(createEl('summary', '', 'Unavailable presets and missing data'), list);
      examples.append(details);
    }
    const syncPresetHighlight = () => {
      const cur = normalizeQuery(ruleInput.value);
      examples.querySelectorAll('[data-example]').forEach(btn => {
        btn.setAttribute('aria-pressed', String(normalizeQuery(btn.dataset.example) === cur));
      });
    };
    examples.querySelectorAll('[data-example]').forEach(button => {
      button.addEventListener('click', () => {
        clearTimeout(liveTimer);
        userPickedPreviewSort = false;
        ruleInput.value = button.dataset.example;
        ruleInput.removeAttribute('aria-invalid');
        ruleStatus.textContent = '';
        ruleStatus.classList.remove('sb-research-error');
        if (visualMode === 'visual') {
          const parsed = parseSimpleRulesToVisual(ruleInput.value, availableFields);
          if (parsed) {
            visualCombinator = parsed.combinator;
            visualRules = parsed.rules;
            syncSegment(vrCombGrp, visualCombinator === 'OR' ? vrAnyBtn : vrAllBtn);
            renderVisualRows();
          } else {
            setBuilderMode('code', false);
          }
        }
        savePrefs({ ...loadPrefs(), lastQuery: ruleInput.value });
        syncPresetHighlight();
        updateLivePreview();
        if (visualMode === 'code') ruleInput.focus();
      });
    });
    previewSort.addEventListener('change', () => { userPickedPreviewSort = true; updateLivePreview(); });
    exportCfgBtn.addEventListener('click', () => {
      const payload = {
        contract: 'STOCKERBOARD_STUDIO_BACKUP_V1',
        exportedAt: new Date().toISOString(),
        screens: engine.loadSavedScreens(),
        baskets: loadBaskets(),
      };
      const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = 'stockerboard-studio-backup.json';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      status(ruleStatus, `Exported ${payload.screens.length} screens and ${payload.baskets.length} peer baskets.`);
    });
    importCfgBtn.addEventListener('click', () => importCfgInput.click());
    importCfgInput.addEventListener('change', async () => {
      const file = importCfgInput.files?.[0];
      importCfgInput.value = '';
      if (!file) return;
      try {
        const doc = JSON.parse(await file.text());
        if (!doc || typeof doc !== 'object') throw new Error('Invalid JSON backup');
        let sCount = 0, bCount = 0;
        if (Array.isArray(doc.screens)) {
          for (const s of doc.screens.slice(0, 50)) {
            if (s?.name && typeof s.query === 'string') { engine.saveScreen(s); sCount += 1; }
          }
        }
        if (Array.isArray(doc.baskets)) {
          for (const b of doc.baskets.slice(0, 30)) {
            if (b?.name && Array.isArray(b.syms) && b.syms.length >= 2) { saveBasket(b); bCount += 1; }
          }
        }
        refreshScreens();
        refreshBaskets();
        status(ruleStatus, `Imported ${sCount} screens and ${bCount} peer baskets.`);
      } catch (err) {
        status(ruleStatus, `Import failed: ${err.message}`, true);
      }
    });
    presetRow.querySelectorAll('[data-preset]').forEach(button => {
      button.addEventListener('click', () => {
        const syms = button.dataset.preset.split(',');
        symbolInputs.forEach((inp, i) => {
          inp.value = syms[i] || '';
          inp.dispatchEvent(new Event('input'));
        });
        compareForm.requestSubmit();
      });
    });

    function refreshScreens() {
      const screens = engine.loadSavedScreens();
      savedSel.replaceChildren(
        new Option(screens.length ? 'Choose a screen' : 'No saved screens', ''),
        ...screens.map(screen => new Option(screen.name, screen.name)),
      );
      savedSel.disabled = !screens.length;
      delBtn.disabled = !savedSel.value;
    }

    function updateLivePreview() {
      const val = ruleInput.value.trim();
      clearQueryBtn.hidden = !val;
      if (!val) {
        liveStatus.textContent = '';
        liveStatus.classList.remove('sb-research-error');
        previewWrap.hidden = true;
        previewBody.replaceChildren();
        viewResBtn.disabled = true;
        viewResBtn.textContent = 'View results in Explorer ↗';
        applyBtn.disabled = false;
        return;
      }
      try {
        const compiled = engine.compileQuery(val);
        const hits = records.filter(compiled.predicate);
        const unavailable = compiled.fields.filter(key => !populatedFields.has(key));
        ruleInput.removeAttribute('aria-invalid');
        if (!userPickedPreviewSort) {
          const suggested = defaultSortForQuery(compiled.fields);
          if ([...previewSort.options].some(o => o.value === suggested)) previewSort.value = suggested;
        }
        const isApplied = lastAppliedQuery === normalizeQuery(val);
        const unavailNote = unavailable.length ? ` No data in this release · ${unavailable.join(', ')}.` : '';
        const stateNote = isApplied
          ? 'Synced with Market Explorer.'
          : 'Click “View results” to replace Market Explorer filters and inspect all matches.';
        const matchNoun = hits.length === 1 ? 'equity matches' : 'equities match';
        status(liveStatus, `Valid · ${formatter.format(hits.length)} of ${formatter.format(records.length)} ${matchNoun} · ${stateNote}${unavailNote}`);
        viewResBtn.disabled = false;
        viewResBtn.textContent = `View ${formatter.format(hits.length)} ${hits.length === 1 ? 'result' : 'results'} in Explorer ↗`;
        applyBtn.disabled = false;
        const [sKey, sDir] = previewSort.value.split(':');
        const metricMeta = {
          return_5_session_pct: ['5D ret', v => `${v > 0 ? '+' : ''}${formatter.format(v)}%`],
          return_20_session_pct: ['20D ret', v => `${v > 0 ? '+' : ''}${formatter.format(v)}%`],
          return_60_session_pct: ['60D ret', v => `${v > 0 ? '+' : ''}${formatter.format(v)}%`],
          rs_vs_nifty500_pct: ['Vs N500', v => `${v > 0 ? '+' : ''}${formatter.format(v)} pp`],
          pe: ['P/E', v => `${formatter.format(v)}×`],
          rs_pct: ['P/E', v => `${formatter.format(v)}×`],
          adv20_cr: ['P/E', v => `${formatter.format(v)}×`],
        };
        const usePe = sKey === 'rs_pct' || sKey === 'adv20_cr' || !metricMeta[sKey];
        const metricKey = usePe ? 'pe' : sKey;
        const [metricLabel, metricFmt] = metricMeta[metricKey];
        pMetricTh.textContent = metricLabel;
        const mult = sDir === 'asc' ? 1 : -1;
        const rankedHits = hits.slice().sort((a, b) => {
          const va = Number.isFinite(a[sKey]) ? a[sKey] : null;
          const vb = Number.isFinite(b[sKey]) ? b[sKey] : null;
          if (va === null && vb === null) return String(a.symbol || '').localeCompare(String(b.symbol || ''));
          if (va === null) return 1;
          if (vb === null) return -1;
          if (va !== vb) return (va - vb) * mult;
          return String(a.symbol || '').localeCompare(String(b.symbol || ''));
        });
        const top = rankedHits.slice(0, 5);
        previewBody.replaceChildren(...top.map(r => {
          const tr = document.createElement('tr');
          const symTd = createEl('th');
          symTd.scope = 'row';
          const sLink = createEl('a', 'sb-preview-link', r.symbol);
          sLink.href = '/?mode=pro#stock/' + encodeURIComponent(r.symbol);
          symTd.append(sLink);
          if (r.name) symTd.append(createEl('span', 'sb-risk-name', r.name));
          const actTd = createEl('td', 'sb-explorer-number');
          const addCmp = createEl('button', 'sb-row-action', '+ Compare');
          addCmp.type = 'button';
          addCmp.addEventListener('click', () => {
            const emptyIdx = symbolInputs.findIndex(inp => !inp.value.trim());
            const slotIdx = emptyIdx !== -1 ? emptyIdx : 1;
            symbolInputs[slotIdx].value = r.symbol;
            symbolInputs[slotIdx].dispatchEvent(new Event('input'));
            status(chartStatus, `Added ${r.symbol} to Symbol ${slotIdx + 1}.`);
          });
          actTd.append(addCmp);
          const mVal = r[metricKey];
          const mCls = metricKey !== 'pe' && Number.isFinite(mVal) && mVal !== 0
            ? `sb-explorer-number ${mVal > 0 ? 'sb-num-pos' : 'sb-num-neg'}`
            : 'sb-explorer-number';
          tr.append(
            symTd,
            createEl('td', 'sb-explorer-number', r.close != null ? rupees.format(r.close) : '—'),
            createEl('td', 'sb-explorer-number', r.adv20_cr != null ? formatter.format(r.adv20_cr) : '—'),
            createEl('td', 'sb-explorer-number', r.rs_pct != null ? formatter.format(r.rs_pct) : '—'),
            createEl('td', mCls, mVal != null ? metricFmt(mVal) : '—'),
            actTd,
          );
          return tr;
        }));
        previewWrap.hidden = !top.length;
      } catch (err) {
        ruleInput.setAttribute('aria-invalid', 'true');
        status(liveStatus, `Syntax error · ${err.message}`, true);
        previewWrap.hidden = true;
        previewBody.replaceChildren();
        viewResBtn.disabled = true;
        viewResBtn.textContent = 'View results in Explorer ↗';
      }
    }

    const sortedFields = Array.from(availableFields).sort();
    const canonicalSectors = [...new Set(records.map(r => r.sector).filter(Boolean))].sort();
    const enumOptionsByField = {
      sector: canonicalSectors,
      basic_industry: [...new Set(records.map(r => r.basic_industry).filter(Boolean))].sort(),
      surveillance_status: [...new Set(records.map(r => r.surveillance_status).filter(Boolean))].sort(),
      adv_value_basis: [...new Set(records.map(r => r.adv_value_basis).filter(Boolean))].sort(),
      ownership_status: [...new Set(records.map(r => r.ownership_status).filter(Boolean))].sort(),
    };
    const syncVisualToAst = () => {
      const ast = compileVisualRules(visualRules, visualCombinator);
      ruleInput.value = ast;
      ruleInput.removeAttribute('aria-invalid');
      ruleStatus.textContent = '';
      ruleStatus.classList.remove('sb-research-error');
      savePrefs({ ...loadPrefs(), lastQuery: ast });
      syncPresetHighlight();
      clearTimeout(liveTimer);
      liveTimer = setTimeout(updateLivePreview, 120);
    };
    const renderVisualRows = () => {
      vrRows.replaceChildren(...visualRules.map((rule, idx) => {
        const row = createEl('div', 'sb-vr-row');
        const fSel = document.createElement('select');
        fSel.setAttribute('aria-label', `Rule ${idx + 1} field`);
        for (const f of sortedFields) fSel.append(new Option(populatedFields.has(f) ? f : `${f} (no data)`, f));
        fSel.value = rule.field;
        const opSel = document.createElement('select');
        opSel.setAttribute('aria-label', `Rule ${idx + 1} operator`);
        for (const op of ['>', '>=', '<', '<=', '=', '!=', 'BETWEEN', 'IS NULL', 'IS NOT NULL']) opSel.append(new Option(op, op));
        opSel.value = rule.op;
        const valHolder = createEl('div');
        valHolder.style.display = 'flex';
        valHolder.style.gap = '4px';
        const needsValue = rule.op !== 'IS NULL' && rule.op !== 'IS NOT NULL';
        const fieldEnums = enumOptionsByField[rule.field];
        if (needsValue && fieldEnums?.length && (rule.op === '=' || rule.op === '!=')) {
          const sSel = document.createElement('select');
          sSel.setAttribute('aria-label', `Rule ${idx + 1} ${rule.field}`);
          sSel.style.width = '100%';
          sSel.append(new Option(`Choose ${rule.field.replaceAll('_', ' ')}`, ''), ...fieldEnums.map(opt => new Option(opt, opt)));
          sSel.value = rule.value || '';
          sSel.addEventListener('change', () => { rule.value = sSel.value; syncVisualToAst(); });
          valHolder.append(sSel);
        } else if (needsValue) {
          const v1 = document.createElement('input');
          v1.type = 'text';
          v1.placeholder = rule.op === 'BETWEEN' ? 'Min' : 'Value';
          v1.value = rule.value || '';
          v1.style.width = '100%';
          v1.setAttribute('aria-label', `Rule ${idx + 1} value`);
          v1.addEventListener('input', () => { rule.value = v1.value; syncVisualToAst(); });
          valHolder.append(v1);
          if (rule.op === 'BETWEEN') {
            const v2 = document.createElement('input');
            v2.type = 'text';
            v2.placeholder = 'Max';
            v2.value = rule.value2 || '';
            v2.style.width = '100%';
            v2.setAttribute('aria-label', `Rule ${idx + 1} max value`);
            v2.addEventListener('input', () => { rule.value2 = v2.value; syncVisualToAst(); });
            valHolder.append(v2);
          }
        } else {
          valHolder.append(createEl('span', 'sb-studio-mini-label', '—'));
        }
        const rmBtn = createEl('button', 'sb-vr-remove', '×');
        rmBtn.type = 'button';
        rmBtn.setAttribute('aria-label', `Remove rule ${idx + 1}`);
        rmBtn.disabled = visualRules.length <= 1;
        rmBtn.addEventListener('click', () => {
          visualRules.splice(idx, 1);
          renderVisualRows();
          syncVisualToAst();
        });
        fSel.addEventListener('change', () => { rule.field = fSel.value; rule.value = ''; rule.value2 = ''; renderVisualRows(); syncVisualToAst(); });
        opSel.addEventListener('change', () => { rule.op = opSel.value; renderVisualRows(); syncVisualToAst(); });
        row.append(fSel, opSel, valHolder, rmBtn);
        return row;
      }));
    };
    const setBuilderMode = (mode, syncFromInput = true) => {
      if (mode === 'visual' && syncFromInput && ruleInput.value.trim()) {
        const parsed = parseSimpleRulesToVisual(ruleInput.value, availableFields);
        if (!parsed) {
          syncSegment(builderModeGrp, codeModeBtn);
          status(ruleStatus, 'This formula uses parentheses, NOT, IN(...), or mixed AND/OR. Keep editing it in Formula mode.', true);
          return false;
        }
        visualCombinator = parsed.combinator;
        visualRules = parsed.rules;
        syncSegment(vrCombGrp, visualCombinator === 'OR' ? vrAnyBtn : vrAllBtn);
      }
      visualMode = mode;
      const isVisual = mode === 'visual';
      vrWrap.hidden = !isVisual;
      ruleLabel.hidden = isVisual;
      opBar.hidden = isVisual;
      syncSegment(builderModeGrp, isVisual ? visualModeBtn : codeModeBtn);
      if (isVisual) {
        if (!visualRules.length) visualRules.push({ field: 'adv20_cr', op: '>=', value: '5', value2: '' });
        renderVisualRows();
        if (syncFromInput) syncVisualToAst();
      }
      return true;
    };
    visualModeBtn.addEventListener('click', () => setBuilderMode('visual'));
    codeModeBtn.addEventListener('click', () => setBuilderMode('code'));
    vrAllBtn.addEventListener('click', () => { visualCombinator = 'AND'; syncSegment(vrCombGrp, vrAllBtn); syncVisualToAst(); });
    vrAnyBtn.addEventListener('click', () => { visualCombinator = 'OR'; syncSegment(vrCombGrp, vrAnyBtn); syncVisualToAst(); });
    vrAddBtn.addEventListener('click', () => {
      visualRules.push({ field: 'rs_pct', op: '>=', value: '70', value2: '' });
      renderVisualRows();
      syncVisualToAst();
    });
    let acIndex = -1;
    let acMatches = [];
    const closeAc = () => { acList.hidden = true; acList.replaceChildren(); acIndex = -1; acMatches = []; };
    const getActiveToken = () => {
      const pos = ruleInput.selectionStart ?? ruleInput.value.length;
      const before = ruleInput.value.slice(0, pos);
      const secMatch = before.match(/sector\s*(?:=|!=|IN\s*\([^)]*)\s*["']([^"']*)$/i);
      if (secMatch) {
        return { kind: 'sector', token: secMatch[1].toLowerCase(), start: pos - secMatch[1].length, end: pos };
      }
      const m = before.match(/([A-Za-z_][A-Za-z0-9_]*)$/);
      return m ? { kind: 'field', token: m[1].toLowerCase(), start: pos - m[1].length, end: pos } : null;
    };
    const applyAc = (name) => {
      const tok = getActiveToken();
      if (!tok) return;
      ruleInput.value = `${ruleInput.value.slice(0, tok.start)}${name}${ruleInput.value.slice(tok.end)}`;
      const nextPos = tok.start + name.length;
      ruleInput.setSelectionRange(nextPos, nextPos);
      closeAc();
      ruleInput.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const updateAc = () => {
      const tok = getActiveToken();
      if (!tok) { closeAc(); return; }
      if (tok.kind === 'sector') {
        acMatches = canonicalSectors.filter(s => s.toLowerCase().includes(tok.token)).slice(0, 10);
      } else {
        if (tok.token.length < 2) { closeAc(); return; }
        acMatches = sortedFields.filter(f => f.includes(tok.token) && f !== tok.token).slice(0, 8);
      }
      if (!acMatches.length) { closeAc(); return; }
      acIndex = 0;
      acList.replaceChildren(...acMatches.map((name, i) => {
        const li = createEl('li', i === 0 ? 'is-active' : '', name);
        li.setAttribute('role', 'option');
        li.addEventListener('mousedown', (e) => { e.preventDefault(); applyAc(name); });
        return li;
      }));
      acList.hidden = false;
    };
    ruleInput.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        closeAc();
        ruleForm.requestSubmit();
        return;
      }
      if (acList.hidden) return;
      if (e.key === 'ArrowDown') { e.preventDefault(); acIndex = (acIndex + 1) % acMatches.length; }
      else if (e.key === 'ArrowUp') { e.preventDefault(); acIndex = (acIndex - 1 + acMatches.length) % acMatches.length; }
      else if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); applyAc(acMatches[acIndex]); return; }
      else if (e.key === 'Escape') { closeAc(); return; }
      else return;
      acList.querySelectorAll('li').forEach((li, i) => li.classList.toggle('is-active', i === acIndex));
    });
    ruleInput.addEventListener('blur', () => setTimeout(closeAc, 120));
    ruleInput.addEventListener('input', () => {
      ruleInput.removeAttribute('aria-invalid');
      ruleStatus.textContent = '';
      ruleStatus.classList.remove('sb-research-error');
      savePrefs({ ...loadPrefs(), lastQuery: ruleInput.value });
      syncPresetHighlight();
      updateAc();
      clearTimeout(liveTimer);
      liveTimer = setTimeout(updateLivePreview, 200);
    });

    function runQuery(restore = true) {
      const value = ruleInput.value.trim();
      const compiled = value ? engine.compileQuery(value) : null;
      const count = applyQuery(compiled?.predicate || null, restore, value, compiled?.fields);
      ruleInput.removeAttribute('aria-invalid');
      lastAppliedQuery = value ? normalizeQuery(value) : null;
      const result = Number.isFinite(count) ? ` ${formatter.format(count)} matching ${count === 1 ? 'company' : 'companies'}.` : '';
      const unavailable = (compiled?.fields || []).filter(key => !populatedFields.has(key));
      const availability = unavailable.length ? ` No data in this release · ${unavailable.join(', ')}.` : '';
      status(ruleStatus, (value ? 'Applied to Market Explorer (previous filters cleared).' : 'Query cleared.') + result + availability);
      updateLivePreview();
      return count;
    }

    const handleRule = action => event => {
      event.preventDefault();
      try { action(); } catch (error) {
        ruleInput.setAttribute('aria-invalid', 'true');
        status(ruleStatus, error.message, true);
      }
    };
    ruleForm.addEventListener('submit', handleRule(() => runQuery(true)));
    saveForm.addEventListener('submit', handleRule(() => {
      const name = nameInput.value.trim();
      engine.saveScreen({ name, query: ruleInput.value, layout: 2 });
      refreshScreens();
      savedSel.value = name;
      delBtn.disabled = false;
      ruleInput.removeAttribute('aria-invalid');
      status(ruleStatus, `Saved “${name}” in this browser.`);
    }));
    savedSel.addEventListener('change', handleRule(() => {
      const selected = savedSel.value;
      delBtn.disabled = !selected;
      const entry = engine.loadSavedScreens().find(screen => screen.name === selected);
      if (!entry) return;
      userPickedPreviewSort = false;
      nameInput.value = entry.name;
      ruleInput.value = entry.query;
      if (visualMode === 'visual') {
        const parsed = parseSimpleRulesToVisual(entry.query, availableFields);
        if (parsed) {
          visualCombinator = parsed.combinator;
          visualRules = parsed.rules;
          syncSegment(vrCombGrp, visualCombinator === 'OR' ? vrAnyBtn : vrAllBtn);
          renderVisualRows();
        } else {
          setBuilderMode('code', false);
        }
      }
      syncPresetHighlight();
      runQuery(true);
    }));
    delBtn.addEventListener('click', () => {
      const selected = savedSel.value;
      if (!selected) return;
      engine.deleteScreen(selected);
      refreshScreens();
      status(ruleStatus, `Deleted saved screen “${selected}”.`);
    });

    syncChk.addEventListener('change', event => {
      controller.setSyncTimeScale(event.target.checked);
      controller.setSyncCrosshair(event.target.checked);
    });

    const chartTheme = () => {
      const css = getComputedStyle(container);
      const surface = css.getPropertyValue('--pro-surface').trim() || '#fff';
      const border = css.getPropertyValue('--pro-border').trim() || '#e0e8e2';
      const priceScaleMode = activeScale === 'log' && activeMode === 'return' ? 1 : 0; // 1 = Logarithmic when positive, guarded below
      return {
        layout: { background: { color: surface }, textColor: css.getPropertyValue('--pro-muted').trim() || '#54665b' },
        grid: { vertLines: { color: border, style: 3 }, horzLines: { color: border } },
        rightPriceScale: { borderColor: border, mode: priceScaleMode },
        timeScale: { borderColor: border, lockVisibleTimeRangeOnResize: true },
        crosshair: { mode: 0 },
      };
    };

    function refreshBaskets() {
      const baskets = loadBaskets();
      basketSel.replaceChildren(
        new Option(baskets.length ? 'Choose a peer basket' : 'No saved baskets', ''),
        ...baskets.map(b => new Option(`${b.name} (${b.syms.join(', ')})`, b.name)),
      );
      basketSel.disabled = !baskets.length;
      basketDelBtn.disabled = !basketSel.value;
    }
    basketSaveForm.addEventListener('submit', (event) => {
      event.preventDefault();
      try {
        const syms = symbolInputs.map(inp => inp.value.trim().toUpperCase()).filter(Boolean);
        saveBasket({ name: basketNameInput.value.trim(), syms, range: activeRange, view: activeView, mode: activeMode, scale: activeScale });
        refreshBaskets();
        basketSel.value = basketNameInput.value.trim();
        basketDelBtn.disabled = false;
        status(chartStatus, `Saved peer basket “${basketNameInput.value.trim()}”.`);
      } catch (err) {
        status(chartStatus, err.message, true);
      }
    });
    basketSel.addEventListener('change', () => {
      const entry = loadBaskets().find(b => b.name === basketSel.value);
      basketDelBtn.disabled = !entry;
      if (!entry) return;
      basketNameInput.value = entry.name;
      symbolInputs.forEach((inp, i) => { inp.value = entry.syms[i] || ''; inp.dispatchEvent(new Event('input')); });
      if (['3M', '6M', '1Y', 'ALL'].includes(entry.range)) { activeRange = entry.range; customFrom = ''; customTo = ''; fromInput.value = ''; toInput.value = ''; }
      if (['overlay', 'split'].includes(entry.view)) activeView = entry.view;
      if (['return', 'drawdown', 'ratio'].includes(entry.mode)) activeMode = entry.mode;
      if (['linear', 'log'].includes(entry.scale)) activeScale = entry.scale;
      compareForm.requestSubmit();
    });
    basketDelBtn.addEventListener('click', () => {
      const name = basketSel.value;
      if (!name) return;
      deleteBasket(name);
      refreshBaskets();
      status(chartStatus, `Deleted peer basket “${name}”.`);
    });

    function sliceCandles(candles, rangeKey) {
      if (rangeKey === 'CUSTOM') {
        return candles.filter(c => (!customFrom || c.time >= customFrom) && (!customTo || c.time <= customTo));
      }
      if (rangeKey === '3M') return candles.slice(-63);
      if (rangeKey === '6M') return candles.slice(-126);
      if (rangeKey === '1Y') return candles.slice(-252);
      return candles;
    }

    function persistCurrentPrefs() {
      if (!lastComparison) return;
      savePrefs({ syms: lastComparison.symbols, range: activeRange, view: activeView, mode: activeMode, scale: activeScale });
    }

    function buildSeriesData(candles) {
      return activeMode === 'drawdown' ? computeDrawdownSeries(candles) : controller.normalizeSeriesToPct(candles);
    }

    function updateRangeAvailability(totalSessions) {
      const minNeeded = { '3M': 2, '6M': 2, '1Y': 2, ALL: 2 };
      rangeGrp.querySelectorAll('button').forEach(b => {
        b.disabled = totalSessions < (minNeeded[b.dataset.range] || 2);
      });
    }

    function renderComparison() {
      if (!lastComparison) return;
      const { symbols, sharedHistories } = lastComparison;
      disposeRollingCorr();
      controller.disposeAll();
      activeOverlayChart = null;
      activeSplitCharts = [];
      grid.replaceChildren();
      const allDates = sharedHistories[0];
      fromInput.min = allDates[0].time;
      fromInput.max = allDates[allDates.length - 1].time;
      toInput.min = allDates[0].time;
      toInput.max = allDates[allDates.length - 1].time;
      const isRatio = activeMode === 'ratio';
      splitBtn.disabled = isRatio;
      if (isRatio && activeView === 'split') {
        activeView = 'overlay';
        syncSegment(viewGrp, viewGrp.querySelector('[data-chart-view="overlay"]'));
      }
      const sliced = sharedHistories.map(h => sliceCandles(h, activeRange));
      const sessionCount = sliced[0].length;
      updateRangeAvailability(sharedHistories[0].length);
      if (sessionCount < 2) {
        compKpis.replaceChildren();
        riskBody.replaceChildren();
        corrWrap.hidden = true;
        fundWrap.hidden = true;
        riskWrap.hidden = true;
        scaleNote.hidden = true;
        exportCsvBtn.disabled = true;
        exportPngBtn.disabled = true;
        copyTableBtn.disabled = true;
        shareBtn.disabled = true;
        periodEl.textContent = `Fewer than 2 common trading sessions in the ${activeRange} window.`;
        srSummary.textContent = periodEl.textContent;
        return;
      }
      riskWrap.hidden = false;
      exportCsvBtn.disabled = false;
      exportPngBtn.disabled = false;
      copyTableBtn.disabled = false;
      shareBtn.disabled = false;

      const firstDate = sliced[0][0].time;
      const lastDate = sliced[0][sessionCount - 1].time;
      const modeLabel = isRatio ? `Ratio (${symbols[0]} ÷ ${symbols[1]})` : (activeMode === 'drawdown' ? 'Drawdown %' : 'Return %');
      periodEl.textContent = `${formatDate(firstDate)} – ${formatDate(lastDate)} · ${formatter.format(sessionCount)} common sessions · ${activeRange} · ${modeLabel}`;

      const statsList = sliced.map(computeWindowStats);
      const baseReturn = statsList[0].totalReturnPct;
      const ranked = symbols.map((sym, i) => ({ sym, ret: statsList[i].totalReturnPct })).sort((a, b) => b.ret - a.ret);
      const leader = ranked[0];
      const laggard = ranked[ranked.length - 1];
      const spread = leader.ret - laggard.ret;
      const worstDd = statsList.reduce((best, s, i) => (s.maxDrawdownPct < best.dd ? { sym: symbols[i], dd: s.maxDrawdownPct } : best), { sym: symbols[0], dd: statsList[0].maxDrawdownPct });

      const makeKpi = (lbl, val, cls = '') => {
        const box = createEl('div', 'sb-explorer-kpi');
        box.append(createEl('span', '', lbl), createEl('strong', cls, val));
        return box;
      };
      if (isRatio) {
        const { ratio, ma } = computePairRatioSeries(sliced[0], sliced[1], 50);
        const curRatio = ratio[ratio.length - 1]?.value ?? null;
        const startRatio = ratio[0]?.value ?? null;
        const ratioChg = startRatio > 0 && curRatio != null ? ((curRatio / startRatio) - 1) * 100 : null;
        const curMa = ma.length ? ma[ma.length - 1].value : null;
        const vsMa = curMa > 0 && curRatio != null ? ((curRatio / curMa) - 1) * 100 : null;
        const vals = ratio.map(p => p.value);
        compKpis.replaceChildren(
          makeKpi(`${symbols[0]} ÷ ${symbols[1]}`, curRatio != null ? curRatio.toFixed(4) : '—'),
          makeKpi('Ratio change', ratioChg != null ? `${ratioChg > 0 ? '+' : ''}${ratioChg.toFixed(2)}%` : '—', ratioChg >= 0 ? 'sb-num-pos' : 'sb-num-neg'),
          makeKpi('Vs 50D SMA', vsMa != null ? `${vsMa > 0 ? '+' : ''}${vsMa.toFixed(2)}%` : 'Needs 50 sessions', vsMa == null ? '' : (vsMa >= 0 ? 'sb-num-pos' : 'sb-num-neg')),
          makeKpi('Ratio range', vals.length ? `${Math.min(...vals).toFixed(3)} – ${Math.max(...vals).toFixed(3)}` : '—'),
        );
      } else {
        compKpis.replaceChildren(
          makeKpi('Leader', `${leader.sym} (${leader.ret > 0 ? '+' : ''}${leader.ret.toFixed(1)}%)`, leader.ret >= 0 ? 'sb-num-pos' : 'sb-num-neg'),
          makeKpi('Spread (Leader − Laggard)', `${spread.toFixed(1)} pp`),
          makeKpi(`Base return (${symbols[0]})`, `${baseReturn > 0 ? '+' : ''}${baseReturn.toFixed(1)}%`, baseReturn >= 0 ? 'sb-num-pos' : 'sb-num-neg'),
          makeKpi('Deepest drawdown', `${worstDd.sym} (${worstDd.dd.toFixed(1)}%)`, 'sb-num-neg'),
        );
      }
      srSummary.textContent = `Comparison over ${sessionCount} common sessions. Leader ${leader.sym} at ${leader.ret.toFixed(1)} percent; laggard ${laggard.sym} at ${laggard.ret.toFixed(1)} percent; spread ${spread.toFixed(1)} percentage points; deepest drawdown ${worstDd.sym} at ${worstDd.dd.toFixed(1)} percent.`;

      riskBody.replaceChildren(...symbols.map((sym, i) => {
        const s = statsList[i];
        const q = quotes.get(sym) || {};
        const excess = i === 0 ? null : s.totalReturnPct - baseReturn;
        const beta = i === 0 ? 1 : computeBetaVsSeries(sliced[i], sliced[0]);
        const tr = document.createElement('tr');
        const symTh = document.createElement('th');
        symTh.scope = 'row';
        const dot = createEl('span', 'sb-legend-dot');
        dot.style.background = SERIES_COLORS[i];
        symTh.append(dot, createEl('strong', '', sym));
        if (q.name) symTh.append(createEl('span', 'sb-risk-name', q.name));
        tr.append(
          symTh,
          createEl('td', `sb-explorer-number ${s.totalReturnPct >= 0 ? 'sb-num-pos' : 'sb-num-neg'}`, `${s.totalReturnPct > 0 ? '+' : ''}${s.totalReturnPct.toFixed(2)}%`),
          createEl('td', `sb-explorer-number ${excess == null ? '' : (excess >= 0 ? 'sb-num-pos' : 'sb-num-neg')}`, excess == null ? 'Base' : `${excess > 0 ? '+' : ''}${excess.toFixed(2)} pp`),
          createEl('td', 'sb-explorer-number sb-num-neg', `${s.maxDrawdownPct.toFixed(2)}%`),
          createEl('td', `sb-explorer-number ${s.currentDrawdownPct < 0 ? 'sb-num-neg' : ''}`, `${s.currentDrawdownPct.toFixed(2)}%`),
          createEl('td', 'sb-explorer-number', `${s.currentDrawdownDays} / ${s.maxDrawdownDays}d`),
          createEl('td', 'sb-explorer-number sb-num-neg', s.worstDayPct != null ? `${s.worstDayPct.toFixed(2)}%` : '—'),
          createEl('td', 'sb-explorer-number sb-num-pos', s.bestDayPct != null ? `+${s.bestDayPct.toFixed(2)}%` : '—'),
          createEl('td', 'sb-explorer-number', `${s.annVolPct.toFixed(1)}%`),
          createEl('td', `sb-explorer-number ${s.returnVolRatio != null && s.returnVolRatio >= 0 ? 'sb-num-pos' : 'sb-num-neg'}`, s.returnVolRatio != null ? s.returnVolRatio.toFixed(2) : '—'),
          createEl('td', `sb-explorer-number ${s.sortinoLikeRatio != null && s.sortinoLikeRatio >= 0 ? 'sb-num-pos' : 'sb-num-neg'}`, s.sortinoLikeRatio != null ? s.sortinoLikeRatio.toFixed(2) : '—'),
          createEl('td', 'sb-explorer-number', beta != null ? beta.toFixed(2) : '—'),
          createEl('td', 'sb-explorer-number', `${s.winRatePct.toFixed(1)}%`),
          createEl('td', 'sb-explorer-number', `${rupees.format(s.minClose)} – ${rupees.format(s.maxClose)}`),
          createEl('td', 'sb-explorer-number', q.adv20_cr != null ? formatter.format(q.adv20_cr) : '—'),
          createEl('td', 'sb-explorer-number', q.rs_pct != null ? formatter.format(q.rs_pct) : '—'),
        );
        return tr;
      }));

      // Correlation matrix
      if (symbols.length >= 2) {
        const matrix = computeCorrelationMatrix(sliced);
        const cHead = document.createElement('thead');
        const cHeadTr = document.createElement('tr');
        cHeadTr.append(createEl('th', '', 'Symbol'));
        for (const sym of symbols) cHeadTr.append(createEl('th', 'sb-explorer-number', sym));
        cHead.append(cHeadTr);
        const cBody = document.createElement('tbody');
        symbols.forEach((sym, i) => {
          const tr = document.createElement('tr');
          const th = createEl('th', '', sym);
          th.scope = 'row';
          tr.append(th);
          symbols.forEach((_, j) => {
            const val = matrix[i][j];
            const td = createEl('td', 'sb-explorer-number', val != null ? val.toFixed(2) : '—');
            td.style.background = corrColor(val);
            tr.append(td);
          });
          cBody.append(tr);
        });
        corrTable.replaceChildren(cHead, cBody);
        corrWrap.hidden = false;
        const rollData = computeRollingCorrelation(sliced[0], sliced[1], 63);
        const canRoll = rollData.length >= 2;
        rollCorrBtn.disabled = !canRoll;
        rollCorrBtn.textContent = !canRoll
          ? 'Rolling 63D correlation (needs 64+ sessions)'
          : (showRollingCorr ? `Hide rolling 63D correlation (${symbols[0]} vs ${symbols[1]})` : `Show rolling 63D correlation (${symbols[0]} vs ${symbols[1]})`);
        rollCorrBtn.setAttribute('aria-pressed', String(showRollingCorr && canRoll));
        rollCorrBox.replaceChildren();
        rollCorrBox.hidden = !(showRollingCorr && canRoll);
        if (showRollingCorr && canRoll && root.LightweightCharts) {
          const rChart = root.LightweightCharts.createChart(rollCorrBox, {
            ...chartTheme(),
            rightPriceScale: { borderColor: getComputedStyle(container).getPropertyValue('--pro-border').trim() || '#e0e8e2', mode: 0 },
            width: rollCorrBox.clientWidth || 640,
            height: 160,
            localization: { priceFormatter: v => v.toFixed(2) },
          });
          const rLine = rChart.addLineSeries({ color: SERIES_COLORS[1], lineWidth: 2, title: 'Corr 63D', priceLineVisible: false });
          const cleanRoll = rollData.filter(pt => pt.value !== null && Number.isFinite(pt.value));
          rLine.setData(cleanRoll);
          if (typeof rLine.createPriceLine === 'function') {
            for (const [price, title, color] of [[0.5, '+0.5', '#166534'], [0, '0.0', '#64748b'], [-0.5, '-0.5', '#9b4135']]) {
              rLine.createPriceLine({ price, color, lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title });
            }
          }
          const rObs = new ResizeObserver(() => { if (rollCorrBox.clientWidth) rChart.applyOptions({ width: rollCorrBox.clientWidth }); });
          const rTheme = new MutationObserver(() => rChart.applyOptions({
            ...chartTheme(),
            rightPriceScale: { borderColor: getComputedStyle(container).getPropertyValue('--pro-border').trim() || '#e0e8e2', mode: 0 },
          }));
          rObs.observe(rollCorrBox);
          rTheme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
          rollingCorrCleanup = () => {
            rObs.disconnect();
            rTheme.disconnect();
            rChart.remove();
          };
          requestAnimationFrame(() => { if (rollCorrBox.isConnected) rChart.timeScale().fitContent(); });
        }
      } else {
        corrWrap.hidden = true;
      }

      // Fundamental & valuation peer strip
      const fHead = document.createElement('thead');
      const fHeadTr = document.createElement('tr');
      for (const [label, cls] of [
        ['Symbol', ''], ['Sector', ''], ['Close', 'sb-explorer-number'], ['ADV20 (₹ Cr)', 'sb-explorer-number'],
        ['RS pct', 'sb-explorer-number'], ['P/E', 'sb-explorer-number'], ['P/B', 'sb-explorer-number'],
        ['ROE (%)', 'sb-explorer-number'], ['Mcap (₹ Cr)', 'sb-explorer-number'], ['From 52W high', 'sb-explorer-number'],
      ]) fHeadTr.append(createEl('th', cls, label));
      fHead.append(fHeadTr);
      const fBody = document.createElement('tbody');
      for (let i = 0; i < symbols.length; i += 1) {
        const sym = symbols[i];
        const q = quotes.get(sym) || {};
        const tr = document.createElement('tr');
        const th = document.createElement('th');
        th.scope = 'row';
        const dot = createEl('span', 'sb-legend-dot');
        dot.style.background = SERIES_COLORS[i];
        th.append(dot, createEl('strong', '', sym));
        const valCell = (v, fmtFn) => {
          const td = createEl('td', 'sb-explorer-number', v != null ? fmtFn(v) : '—');
          if (v == null) td.title = 'Not available in this release';
          return td;
        };
        tr.append(
          th,
          createEl('td', '', q.sector || '—'),
          valCell(q.close, v => rupees.format(v)),
          valCell(q.adv20_cr, v => formatter.format(v)),
          valCell(q.rs_pct, v => formatter.format(v)),
          valCell(q.pe, v => `${formatter.format(v)}×`),
          valCell(q.pb, v => `${formatter.format(v)}×`),
          valCell(q.roe, v => `${formatter.format(v)}%`),
          valCell(q.mcap_cr, v => formatter.format(v)),
          valCell(q.offset_from_high_pct, v => `${formatter.format(v)}%`),
        );
        fBody.append(tr);
      }
      fundTable.replaceChildren(fHead, fBody);
      fundWrap.hidden = false;

      // Guard log scale: lightweight-charts log scale requires strictly positive values.
      const useIndexedBase100 = activeScale === 'log' && activeMode === 'return';
      scaleNote.hidden = !useIndexedBase100;
      if (useIndexedBase100) scaleNote.textContent = 'Indexed to base 100 because logarithmic scale requires strictly positive values.';
      const toChartSeries = (candles) => {
        if (useIndexedBase100) {
          const base = Number(candles[0].close);
          return candles.map(c => ({ time: c.time, value: Number(((Number(c.close) / base) * 100).toFixed(3)) }));
        }
        return buildSeriesData(candles);
      };
      const priceFmt = isRatio
        ? value => value.toFixed(3)
        : (useIndexedBase100 ? value => value.toFixed(1) : value => `${value > 0 ? '+' : ''}${value.toFixed(1)}%`);

      if (isRatio) {
        grid.dataset.layout = '1';
        const { ratio, ma } = computePairRatioSeries(sliced[0], sliced[1], 50);
        const pane = createEl('section', 'sb-studio-pane');
        const pHdr = createEl('header', 'sb-studio-pane-header');
        const pInfo = createEl('div');
        pInfo.append(createEl('h4', '', `Price Ratio: ${symbols[0]} ÷ ${symbols[1]}`));
        const readout = createEl('span', 'sb-pane-readout', 'Solid: Ratio · Dashed: 50-session SMA');
        pInfo.append(readout);
        pHdr.append(pInfo);
        const canvas = createEl('div', 'sb-studio-chart-canvas sb-studio-chart-tall');
        canvas.setAttribute('role', 'img');
        canvas.setAttribute('aria-label', `Price ratio ${symbols[0]} divided by ${symbols[1]}`);
        pane.append(pHdr, canvas);
        grid.append(pane);
        const chart = root.LightweightCharts.createChart(canvas, {
          ...chartTheme(), width: canvas.clientWidth || 640, height: 340,
          localization: { priceFormatter: priceFmt },
        });
        activeOverlayChart = chart;
        const ratioMap = new Map(ratio.map(p => [String(p.time), p.value]));
        const maMap = new Map(ma.map(p => [String(p.time), p.value]));
        const observer = new ResizeObserver(() => { if (canvas.clientWidth) chart.applyOptions({ width: canvas.clientWidth }); });
        const theme = new MutationObserver(() => chart.applyOptions(chartTheme()));
        controller.registerPane('ratio', {
          symbol: `${symbols[0]}/${symbols[1]}`,
          chart,
          dataMap: ratioMap,
          onReadout: (t, v) => {
            if (t == null || v === undefined) { readout.textContent = 'Solid: Ratio · Dashed: 50-session SMA'; return; }
            const mv = maMap.get(String(t));
            readout.textContent = `${formatDate(String(t))} · Ratio ${v.toFixed(4)}${mv !== undefined ? ` · SMA50 ${mv.toFixed(4)}` : ''}`;
          },
          resizeObserver: { disconnect() { observer.disconnect(); theme.disconnect(); } },
        });
        observer.observe(canvas);
        theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
        chart.addLineSeries({ color: SERIES_COLORS[0], lineWidth: 2, title: 'Ratio', priceLineVisible: false }).setData(ratio);
        if (ma.length) chart.addLineSeries({ color: SERIES_COLORS[2], lineWidth: 1.5, lineStyle: 2, title: 'SMA50', priceLineVisible: false }).setData(ma);
        requestAnimationFrame(() => { if (canvas.isConnected) chart.timeScale().setVisibleLogicalRange({ from: 0, to: Math.max(1, ratio.length - 1) }); });
      } else if (activeView === 'overlay') {
        grid.dataset.layout = '1';
        const pane = createEl('section', 'sb-studio-pane');
        const pHdr = createEl('header', 'sb-studio-pane-header');
        const pInfo = createEl('div');
        pInfo.append(createEl('h4', '', useIndexedBase100 ? 'Indexed performance (Base = 100, Log scale)' : (activeMode === 'drawdown' ? 'Underwater drawdown (%)' : 'Normalized return (%)')));
        const hoverDate = createEl('span', 'sb-pane-readout', 'Hover chart for date values · Click legend to hide · Shift+click to solo');
        const legend = createEl('div', 'sb-legend-bar');
        const seriesList = [];
        const legendButtons = [];
        const valueSpans = [];
        const seriesMaps = [];
        const plotted = sliced.map(toChartSeries);
        const defaultVals = symbols.map((_, i) => {
          const lastPt = plotted[i][plotted[i].length - 1];
          return lastPt ? (useIndexedBase100 ? lastPt.value.toFixed(1) : `${lastPt.value > 0 ? '+' : ''}${lastPt.value.toFixed(1)}%`) : '—';
        });
        const applyLegendState = () => {
          symbols.forEach((s, i) => {
            const visible = !hiddenSymbols.has(s);
            legendButtons[i].setAttribute('aria-pressed', String(visible));
            legendButtons[i].classList.toggle('is-muted', !visible);
            if (seriesList[i]) seriesList[i].applyOptions({ visible });
          });
        };
        symbols.forEach((s, i) => {
          const btn = createEl('button', 'sb-legend-toggle');
          btn.type = 'button';
          btn.setAttribute('aria-pressed', String(!hiddenSymbols.has(s)));
          const dot = createEl('span', 'sb-legend-dot');
          dot.style.background = SERIES_COLORS[i];
          const valSpan = createEl('span', 'sb-legend-val', defaultVals[i]);
          btn.append(dot, createEl('strong', '', s), valSpan);
          btn.addEventListener('click', (e) => {
            if (e.shiftKey) {
              const isSolo = symbols.filter(sym => !hiddenSymbols.has(sym)).length === 1 && !hiddenSymbols.has(s);
              hiddenSymbols.clear();
              if (!isSolo) symbols.forEach(sym => { if (sym !== s) hiddenSymbols.add(sym); });
            } else if (hiddenSymbols.has(s)) {
              hiddenSymbols.delete(s);
            } else if (symbols.length - hiddenSymbols.size > 1) {
              hiddenSymbols.add(s);
            }
            applyLegendState();
          });
          legendButtons.push(btn);
          valueSpans.push(valSpan);
          seriesMaps.push(new Map(plotted[i].map(pt => [String(pt.time), pt.value])));
          legend.append(btn);
        });
        pInfo.append(legend, hoverDate);
        pHdr.append(pInfo);
        const canvas = createEl('div', 'sb-studio-chart-canvas sb-studio-chart-tall');
        canvas.setAttribute('role', 'img');
        canvas.setAttribute('aria-label', `${modeLabel} comparison for ${symbols.join(', ')}`);
        pane.append(pHdr, canvas);
        grid.append(pane);
        const chart = root.LightweightCharts.createChart(canvas, {
          ...chartTheme(), width: canvas.clientWidth || 640, height: 340,
          localization: { priceFormatter: priceFmt },
        });
        activeOverlayChart = chart;
        const observer = new ResizeObserver(() => {
          if (canvas.clientWidth) chart.applyOptions({ width: canvas.clientWidth });
        });
        const theme = new MutationObserver(() => chart.applyOptions(chartTheme()));
        controller.registerPane('overlay', {
          symbol: symbols[0],
          chart,
          dataMap: seriesMaps[0],
          onReadout: (t) => {
            if (t == null) {
              hoverDate.textContent = 'Hover chart for date values · Click legend to hide · Shift+click to solo';
              valueSpans.forEach((sp, i) => { sp.textContent = defaultVals[i]; });
              return;
            }
            hoverDate.textContent = formatDate(String(t));
            valueSpans.forEach((sp, i) => {
              const v = seriesMaps[i].get(String(t));
              sp.textContent = v !== undefined ? (useIndexedBase100 ? v.toFixed(1) : `${v > 0 ? '+' : ''}${v.toFixed(2)}%`) : '—';
            });
          },
          resizeObserver: { disconnect() { observer.disconnect(); theme.disconnect(); } },
        });
        observer.observe(canvas);
        theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
        symbols.forEach((sym, i) => {
          const line = chart.addLineSeries({
            color: SERIES_COLORS[i], lineWidth: 2, title: sym,
            priceLineVisible: false, lastValueVisible: true, visible: !hiddenSymbols.has(sym),
          });
          line.setData(plotted[i]);
          seriesList.push(line);
        });
        requestAnimationFrame(() => {
          if (canvas.isConnected) chart.timeScale().setVisibleLogicalRange({ from: 0, to: sessionCount - 1 });
        });
      } else {
        grid.dataset.layout = symbols.length > 2 ? '4' : '2';
        const charts = [];
        symbols.forEach((symbol, index) => {
          const pane = createEl('section', 'sb-studio-pane');
          const s = statsList[index];
          const pHdr = createEl('header', 'sb-studio-pane-header');
          const identity = createEl('div');
          const h4 = createEl('h4');
          const dot = createEl('span', 'sb-legend-dot');
          dot.style.background = SERIES_COLORS[index];
          h4.append(dot, document.createTextNode(symbol));
          const readout = createEl('span', 'sb-pane-readout');
          readout.dataset.readout = '';
          readout.textContent = quotes.get(symbol)?.name || '';
          identity.append(h4, readout);
          const metricVal = activeMode === 'drawdown' ? s.maxDrawdownPct : s.totalReturnPct;
          const performance = createEl('strong', '', `${metricVal > 0 ? '+' : ''}${metricVal.toFixed(1)}%`);
          performance.dataset.direction = metricVal > 0 ? 'up' : metricVal < 0 ? 'down' : 'flat';
          pHdr.append(identity, performance);

          const canvas = createEl('div', 'sb-studio-chart-canvas');
          canvas.setAttribute('role', 'img');
          canvas.setAttribute('aria-label', `${symbol} ${modeLabel} starting ${formatDate(firstDate)}`);
          pane.append(pHdr, canvas);
          grid.append(pane);

          const chart = root.LightweightCharts.createChart(canvas, {
            ...chartTheme(), width: canvas.clientWidth || 320, height: 244,
            localization: { priceFormatter: priceFmt },
          });
          const seriesData = toChartSeries(sliced[index]);
          const dataMap = new Map(seriesData.map(pt => [String(pt.time), pt.value]));
          const color = activeMode === 'drawdown' ? '#9b4135' : SERIES_COLORS[index];
          const area = chart.addAreaSeries({
            lineColor: color, lineWidth: 2, topColor: color + '2e', bottomColor: color + '00',
            priceLineVisible: false, lastValueVisible: false,
          });
          area.setData(seriesData);

          const defaultSub = quotes.get(symbol)?.name || '';
          const observer = new ResizeObserver(() => {
            if (canvas.clientWidth) chart.applyOptions({ width: canvas.clientWidth });
          });
          const theme = new MutationObserver(() => chart.applyOptions(chartTheme()));
          controller.registerPane(symbol, {
            symbol,
            chart,
            series: area,
            dataMap,
            onReadout: (t, v) => {
              readout.textContent = t != null && v !== undefined
                ? `${formatDate(String(t))} · ${useIndexedBase100 ? v.toFixed(1) : `${v > 0 ? '+' : ''}${v.toFixed(2)}%`}`
                : defaultSub;
            },
            resizeObserver: { disconnect() { observer.disconnect(); theme.disconnect(); } },
          });
          observer.observe(canvas);
          theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
          charts.push({ chart, canvas });
          activeSplitCharts.push({ symbol, chart, metricText: `${metricVal > 0 ? '+' : ''}${metricVal.toFixed(1)}%` });
        });
        requestAnimationFrame(() => {
          for (const { chart, canvas } of charts) {
            if (canvas.isConnected) chart.timeScale().setVisibleLogicalRange({ from: 0, to: sessionCount - 1 });
          }
        });
      }
      persistCurrentPrefs();
    }

    const bindSeg = (grp, attr, setter) => {
      grp.querySelectorAll('button').forEach(btn => {
        btn.addEventListener('click', () => {
          setter(btn.dataset[attr]);
          syncSegment(grp, btn);
          renderComparison();
        });
      });
    };
    bindSeg(rangeGrp, 'range', v => { activeRange = v; customFrom = ''; customTo = ''; fromInput.value = ''; toInput.value = ''; });
    const applyCustomDates = () => {
      customFrom = fromInput.value;
      customTo = toInput.value;
      if (customFrom || customTo) {
        activeRange = 'CUSTOM';
        rangeGrp.querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', 'false'));
        renderComparison();
      }
    };
    fromInput.addEventListener('change', applyCustomDates);
    toInput.addEventListener('change', applyCustomDates);
    bindSeg(modeGrp, 'chartMode', v => {
      activeMode = v;
      logScale.disabled = v === 'drawdown';
      if (logScale.disabled) {
        activeScale = 'linear';
        syncSegment(scaleGrp, scaleGrp.querySelector('[data-chart-scale="linear"]'));
      }
    });
    bindSeg(scaleGrp, 'chartScale', v => { activeScale = v; });
    bindSeg(viewGrp, 'chartView', v => { activeView = v; });

    rollCorrBtn.addEventListener('click', () => {
      showRollingCorr = !showRollingCorr;
      renderComparison();
    });

    exportPngBtn.addEventListener('click', () => {
      if (!lastComparison) return;
      const downloadCanvas = (canvasEl) => {
        canvasEl.toBlob((blob) => {
          if (!blob) return;
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `stockerboard-studio-${lastComparison.symbols.join('-')}-${activeMode}-${activeRange}-${activeView}.png`;
          a.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        });
      };
      try {
        if (activeView === 'split' && activeSplitCharts.length >= 2) {
          const shots = activeSplitCharts.map(item => ({
            ...item,
            canvas: typeof item.chart?.takeScreenshot === 'function' ? item.chart.takeScreenshot() : null,
          })).filter(s => s.canvas);
          if (!shots.length) {
            status(chartStatus, 'Could not capture split pane charts in this browser.', true);
            return;
          }
          const cols = 2;
          const rows = Math.ceil(shots.length / cols);
          const pad = 16;
          const headerH = 52;
          const footerH = 26;
          const labelH = 26;
          const cellW = Math.max(...shots.map(s => s.canvas.width));
          const cellH = Math.max(...shots.map(s => s.canvas.height));
          const out = document.createElement('canvas');
          out.width = pad + cols * (cellW + pad);
          out.height = headerH + rows * (cellH + labelH + pad) + footerH;
          const ctx = out.getContext('2d');
          const dark = document.documentElement.getAttribute('data-theme') === 'dark';
          ctx.fillStyle = dark ? '#0e1420' : '#ffffff';
          ctx.fillRect(0, 0, out.width, out.height);
          ctx.fillStyle = dark ? '#f8fafc' : '#0f172a';
          ctx.font = '600 18px Plus Jakarta Sans, sans-serif';
          ctx.fillText(`Stockerboard Research Studio — ${lastComparison.symbols.join(' · ')}`, pad, 28);
          ctx.fillStyle = dark ? '#94a3b8' : '#475569';
          ctx.font = '500 12px Plus Jakarta Sans, sans-serif';
          ctx.fillText(`${periodEl.textContent || activeRange}`, pad, 45);
          shots.forEach((s, i) => {
            const c = i % cols;
            const r = Math.floor(i / cols);
            const x = pad + c * (cellW + pad);
            const y = headerH + r * (cellH + labelH + pad);
            ctx.fillStyle = dark ? '#f8fafc' : '#0f172a';
            ctx.font = '600 13px Plus Jakarta Sans, sans-serif';
            ctx.fillText(`${s.symbol}  ${s.metricText}`, x, y + 17);
            ctx.strokeStyle = dark ? 'rgba(255,255,255,0.12)' : '#e2e8f0';
            ctx.strokeRect(x, y + labelH, s.canvas.width, s.canvas.height);
            ctx.drawImage(s.canvas, x, y + labelH);
          });
          ctx.fillStyle = dark ? '#64748b' : '#94a3b8';
          ctx.font = '400 11px Plus Jakarta Sans, sans-serif';
          ctx.fillText('Price returns exclude dividends · Aligned to exact common sessions · Stockerboard Pro', pad, out.height - 9);
          downloadCanvas(out);
          return;
        }
        if (!activeOverlayChart || typeof activeOverlayChart.takeScreenshot !== 'function') {
          status(chartStatus, 'PNG export is unavailable for this view.');
          return;
        }
        downloadCanvas(activeOverlayChart.takeScreenshot());
      } catch (_e) {
        status(chartStatus, 'Could not export chart PNG in this browser.', true);
      }
    });

    copyTableBtn.addEventListener('click', async () => {
      const headers = Array.from(riskTable.querySelectorAll('thead th')).map(th => th.textContent.trim());
      const rows = Array.from(riskBody.querySelectorAll('tr')).map(tr =>
        Array.from(tr.children).map(cell => cell.textContent.replace(/\s+/g, ' ').trim()));
      const md = [
        `| ${headers.join(' | ')} |`,
        `| ${headers.map(() => '---').join(' | ')} |`,
        ...rows.map(r => `| ${r.join(' | ')} |`),
      ].join('\n');
      try {
        await root.navigator.clipboard.writeText(md);
        copyTableBtn.textContent = 'Copied MD';
      } catch (_e) {
        copyTableBtn.textContent = 'Copy unavailable';
      }
      setTimeout(() => { copyTableBtn.textContent = 'Copy table'; }, 1600);
    });

    exportCsvBtn.addEventListener('click', () => {
      if (!lastComparison) return;
      const { symbols, sharedHistories } = lastComparison;
      const sliced = sharedHistories.map(h => sliceCandles(h, activeRange));
      if (sliced[0].length < 2) return;
      const cols = ['date', ...symbols.flatMap(s => [`${s}_close`, `${s}_return_pct`])];
      const bases = sliced.map(h => Number(h[0].close));
      const lines = [cols.join(',')];
      for (let i = 0; i < sliced[0].length; i += 1) {
        const row = [sliced[0][i].time];
        for (let j = 0; j < symbols.length; j += 1) {
          const px = Number(sliced[j][i].close);
          row.push(px, Number((((px / bases[j]) - 1) * 100).toFixed(3)));
        }
        lines.push(row.map(escapeCsvCell).join(','));
      }
      const url = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `stockerboard-studio-${symbols.join('-')}-${activeRange}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });

    shareBtn.addEventListener('click', async () => {
      if (!lastComparison) return;
      const params = new URLSearchParams({
        syms: lastComparison.symbols.join(','),
        range: activeRange,
        view: activeView,
        mode: activeMode,
        scale: activeScale,
      });
      if (activeRange === 'CUSTOM') {
        if (customFrom) params.set('from', customFrom);
        if (customTo) params.set('to', customTo);
      }
      const url = new URL(root.location.href);
      url.searchParams.set('mode', 'pro');
      url.searchParams.delete('screen');
      url.hash = `tab-research-studio?${params}`;
      try {
        await root.navigator.clipboard.writeText(url.href);
        shareBtn.textContent = 'Link copied';
      } catch (_e) {
        shareBtn.textContent = 'Copy unavailable';
      }
      setTimeout(() => { shareBtn.textContent = 'Copy link'; }, 1800);
    });

    compareForm.addEventListener('submit', async event => {
      event.preventDefault();
      slotErrs.forEach(e => { e.textContent = ''; });
      const rawInputs = symbolInputs.map(input => input.value.trim().toUpperCase());
      let bad = false;
      const seen = new Set();
      rawInputs.forEach((s, i) => {
        if (!s) return;
        if (!quotes.has(s)) {
          symbolInputs[i].setAttribute('aria-invalid', 'true');
          slotErrs[i].textContent = 'Unknown symbol';
          bad = true;
        } else if (seen.has(s)) {
          symbolInputs[i].setAttribute('aria-invalid', 'true');
          slotErrs[i].textContent = 'Duplicate symbol';
          bad = true;
        }
        seen.add(s);
      });
      const symbols = rawInputs.filter(Boolean);
      if (bad || symbols.length < 2) {
        if (!bad) {
          symbolInputs[1].setAttribute('aria-invalid', 'true');
          slotErrs[1].textContent = 'Enter at least 2 symbols';
        }
        status(chartStatus, 'Enter 2 to 4 unique symbols from Market Explorer.', true);
        return;
      }
      if (!root.StockerboardData?.priceHistory || !root.LightweightCharts) {
        status(chartStatus, 'The chart service could not load. Reload this page and try again.', true);
        return;
      }
      request?.abort();
      disposeRollingCorr();
      controller.disposeAll();
      activeSplitCharts = [];
      const skel = createEl('div', 'sb-chart-skeleton');
      skel.setAttribute('aria-hidden', 'true');
      grid.dataset.layout = '1';
      grid.replaceChildren(skel);
      compKpis.replaceChildren();
      riskWrap.hidden = true;
      corrWrap.hidden = true;
      fundWrap.hidden = true;
      comparison.hidden = false;
      periodEl.textContent = `Loading common sessions for ${symbols.join(', ')}…`;
      lastComparison = null;
      request = new AbortController();
      const { signal } = request;
      status(chartStatus, `Loading published price histories for ${symbols.join(', ')}…`);
      try {
        const settled = await Promise.allSettled(symbols.map(symbol =>
          root.StockerboardData.priceHistory(symbol, quotes.get(symbol).price_as_of, { signal })));
        if (signal.aborted) return;
        const okPairs = [];
        const skipped = [];
        settled.forEach((res, i) => {
          if (res.status === 'fulfilled' && res.value?.candles?.length) okPairs.push([symbols[i], res.value.candles]);
          else skipped.push(symbols[i]);
        });
        if (okPairs.length < 2) {
          throw new Error(`Fewer than 2 symbols have published price history (${skipped.join(', ')} unavailable).`);
        }
        let shared = new Set(okPairs[0][1].map(c => c.time));
        for (let i = 1; i < okPairs.length; i += 1) {
          const nextDates = new Set(okPairs[i][1].map(c => c.time));
          shared = new Set([...shared].filter(t => nextDates.has(t)));
        }
        if (shared.size < 2) throw new Error('Too few common trading sessions to compare these companies.');
        lastComparison = {
          symbols: okPairs.map(([s]) => s),
          sharedHistories: okPairs.map(([, c]) => c.filter(pt => shared.has(pt.time))),
        };
        comparison.hidden = false;
        renderComparison();
        comparison.scrollIntoView?.({
          behavior: root.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
          block: 'nearest',
        });
        status(chartStatus, skipped.length
          ? `Showing ${lastComparison.symbols.join(', ')}. Skipped (no history): ${skipped.join(', ')}.`
          : `Comparison ready for ${lastComparison.symbols.join(', ')}.`);
      } catch (error) {
        if (!signal.aborted) {
          disposeRollingCorr();
          controller.disposeAll();
          grid.replaceChildren();
          comparison.hidden = true;
          lastComparison = null;
          status(chartStatus, error.message || 'The selected price histories are unavailable.', true);
        }
      }
    });

    refreshScreens();
    refreshBaskets();
    if (typeof prefs.lastQuery === 'string' && prefs.lastQuery.trim()) {
      ruleInput.value = prefs.lastQuery;
      syncPresetHighlight();
      updateLivePreview();
    }
    if (hashState?.syms.length >= 2) compareForm.requestSubmit();
  }

  const api = {
    createStudioController,
    computeWindowStats,
    computeDrawdownSeries,
    computeCorrelationMatrix,
    computeRollingCorrelation,
    compileVisualRules,
    parseSimpleRulesToVisual,
    defaultSortForQuery,
    computePairRatioSeries,
    computeBetaVsSeries,
    loadBaskets,
    saveBasket,
    deleteBasket,
    parseStudioHash,
    BASKETS_STORAGE_KEY,
    mountPilot,
  };
  root.StockerboardStudio = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
