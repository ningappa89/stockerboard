/* Multi-pane Research Studio controller (`1 / 2 / 4`-pane synchronized charts, Item 9).
 * Keeps public AUTH_ONLY intact (localStorage-only layouts & screens).
 * Uses a keyed registry so switching 50+ tickers cleanly disposes canvas & ResizeObservers.
 */
(function (root) {
  'use strict';

  function createStudioController(options = {}) {
    const panes = new Map();
    let syncTimeScale = options.syncTimeScale !== false;
    let syncCrosshair = options.syncCrosshair !== false;
    let syncingRange = false;
    let activePaneId = null;

    function registerPane(paneId, entry) {
      disposePane(paneId);
      panes.set(paneId, {
        paneId,
        symbol: entry.symbol || null,
        chart: entry.chart || null,
        series: entry.series || null,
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
      if (!activePaneId) activePaneId = paneId;
      return rec;
    }

    function disposePane(paneId) {
      const rec = panes.get(paneId);
      if (!rec) return false;
      try {
        if (rec.abortController && typeof rec.abortController.abort === 'function') {
          rec.abortController.abort();
        }
      } catch (_e) { /* noop */ }
      try {
        if (rec.resizeObserver && typeof rec.resizeObserver.disconnect === 'function') {
          rec.resizeObserver.disconnect();
        }
      } catch (_e) { /* noop */ }
      try {
        if (rec.onRange && rec.chart && typeof rec.chart.timeScale === 'function') {
          rec.chart.timeScale().unsubscribeVisibleLogicalRangeChange(rec.onRange);
        }
      } catch (_e) { /* noop */ }
      try {
        if (rec.chart && typeof rec.chart.remove === 'function') {
          rec.chart.remove();
        }
      } catch (_e) { /* noop */ }
      panes.delete(paneId);
      if (activePaneId === paneId) {
        activePaneId = panes.size ? panes.keys().next().value : null;
      }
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
      const next = (idx + delta + symbols.length) % symbols.length;
      return symbols[next];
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

  function mountPilot(container, records, applyQuery) {
    const engine = root.StockerboardQueryEngine;
    const controller = createStudioController();
    const quotes = new Map(records.map(row => [row.symbol, row]));
    let request;
    container.innerHTML = `
      <details>
        <summary>Research Studio</summary>
        <fieldset>
          <legend>Saved screens in this browser</legend>
          <label>Query <input data-rule placeholder="Example: pe < 25 AND adv20_cr >= 1"></label>
          <button type="button" data-apply>Apply query</button>
          <label>Name <input data-name maxlength="80"></label>
          <button type="button" data-save>Save screen</button>
          <label>Saved screens <select data-saved><option value="">Choose a screen</option></select></label>
        </fieldset>
        <fieldset>
          <legend>Compare published closing prices</legend>
          <label>First symbol <input data-first maxlength="30" placeholder="TCS"></label>
          <label>Second symbol <input data-second maxlength="30" placeholder="INFY"></label>
          <button type="button" data-compare>Compare</button>
          <label><input type="checkbox" data-sync checked> Synchronize charts</label>
        </fieldset>
        <p role="status" data-status></p>
        <div class="sb-studio-grid" data-layout="2"></div>
      </details>`;
    const field = name => container.querySelector(`[data-${name}]`);
    const grid = container.querySelector('.sb-studio-grid');
    const status = field('status');
    function refreshScreens() {
      const screens = engine.loadSavedScreens();
      field('saved').replaceChildren(new Option('Choose a screen', ''),
        ...screens.map(screen => new Option(screen.name, screen.name)));
    }
    function runQuery(restore = false) {
      const value = field('rule').value.trim();
      applyQuery(value ? engine.compileQuery(value).predicate : null, restore);
      status.textContent = value ? 'Query applied to Market Explorer.' : 'Query cleared.';
    }
    const handle = action => () => {
      try { action(); } catch (error) { status.textContent = error.message; }
    };
    field('apply').addEventListener('click', handle(() => runQuery()));
    field('save').addEventListener('click', handle(() => {
      engine.saveScreen({ name: field('name').value, query: field('rule').value, layout: 2 });
      refreshScreens();
      status.textContent = 'Screen saved in this browser.';
    }));
    field('saved').addEventListener('change', handle(() => {
      const entry = engine.loadSavedScreens().find(screen => screen.name === field('saved').value);
      if (!entry) return;
      field('name').value = entry.name;
      field('rule').value = entry.query;
      runQuery(true);
    }));
    field('sync').addEventListener('change', event => controller.setSyncTimeScale(event.target.checked));
    field('compare').addEventListener('click', async () => {
      request?.abort();
      controller.disposeAll();
      grid.replaceChildren();
      const symbols = ['first', 'second'].map(key => field(key).value.trim().toUpperCase());
      if (symbols[0] === symbols[1] || !symbols.every(symbol => quotes.has(symbol))) {
        status.textContent = 'Enter two different symbols from Market Explorer.';
        return;
      }
      if (!root.StockerboardData?.priceHistory || !root.LightweightCharts) {
        status.textContent = 'The chart service is unavailable.';
        return;
      }
      request = new AbortController();
      const { signal } = request;
      status.textContent = 'Loading published price history…';
      try {
        const pair = await Promise.all(symbols.map(symbol =>
          root.StockerboardData.priceHistory(symbol, quotes.get(symbol).price_as_of, { signal })));
        if (signal.aborted) return;
        const dates = new Set(pair[0].candles.map(candle => candle.time));
        const shared = new Set(pair[1].candles.map(candle => candle.time).filter(time => dates.has(time)));
        if (shared.size < 2) throw new Error('Too few common trading sessions to compare these companies.');
        const css = getComputedStyle(container);
        symbols.forEach((symbol, index) => {
          const pane = document.createElement('section');
          pane.className = 'sb-studio-pane';
          const title = document.createElement('h3');
          title.className = 'sb-studio-pane-header';
          const history = pair[index].candles.filter(candle => shared.has(candle.time));
          const first = history[0], last = history.at(-1);
          const change = ((last.close / first.close) - 1) * 100;
          title.textContent = `${symbol} · ${change.toFixed(1)}% · ${first.time} to ${last.time}`;
          const canvas = document.createElement('div');
          canvas.className = 'sb-studio-chart-canvas';
          pane.append(title, canvas);
          grid.appendChild(pane);
          const chart = root.LightweightCharts.createChart(canvas, { width: canvas.clientWidth, height: 240,
            layout: { background: { color: css.getPropertyValue('--bg-surface').trim() || '#fff' },
              textColor: css.getPropertyValue('--text-primary').trim() || '#172d22' } });
          const line = chart.addLineSeries({ color: index === 0 ? '#28805c' : '#57766c' });
          line.setData(controller.normalizeSeriesToPct(history));
          chart.timeScale().fitContent();
          const observer = typeof ResizeObserver === 'undefined' ? null
            : new ResizeObserver(() => chart.applyOptions({ width: canvas.clientWidth }));
          observer?.observe(canvas);
          controller.registerPane(symbol, { symbol, chart, series: line, resizeObserver: observer });
        });
        status.textContent = 'Price change from the first common close · Dividends excluded.';
      } catch (error) {
        if (!signal.aborted) {
          controller.disposeAll();
          grid.replaceChildren();
          status.textContent = error.message || 'The selected price histories are unavailable.';
        }
      }
    });
    refreshScreens();
  }

  const api = { createStudioController, mountPilot };
  root.StockerboardStudio = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
