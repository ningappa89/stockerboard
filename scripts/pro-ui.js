(function (root) {
    'use strict';

    const PREFS_KEY = 'stockerboard_pro_prefs_v1';
    const PREFS_VERSION = 1;
    const RISK_PRESETS = Object.freeze([0.5, 1, 2]);

    const palette = Object.freeze({
        'gain-strong': '#134e38',
        gain: '#1f644a',
        neutral: '#3c4d45',
        loss: '#7c243a',
        'loss-strong': '#64182b',
        unavailable: '#354149',
    });

    const textColorForTone = Object.freeze({
        'gain-strong': '#e4eee8',
        gain: '#e4eee8',
        neutral: '#e4eee8',
        loss: '#e4eee8',
        'loss-strong': '#e4eee8',
        unavailable: '#ffffff',
    });

    function parseMetricNumber(raw) {
        if (raw === null || raw === undefined || typeof raw === 'boolean') return null;
        if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
        const text = String(raw).trim();
        if (!text || /^(?:n\/?a|na|null|undefined|—|-|--)$/i.test(text)) return null;
        const cleaned = text.replace(/[₹,\s]/g, '').replace(/(?:%|x|×)$/i, '');
        if (!cleaned) return null;
        const parsed = Number(cleaned);
        return Number.isFinite(parsed) ? parsed : null;
    }

    function metricState(metric, rawValue) {
        const val = parseMetricNumber(rawValue);
        if (val === null) {
            return { text: 'N/A', tone: 'unavailable', available: false, value: null };
        }
        if (metric === 'volume_mult') {
            if (val < 0) return { text: 'N/A', tone: 'unavailable', available: false, value: null };
            const tone = val >= 2.5 ? 'gain-strong' : val >= 1.5 ? 'gain' : 'neutral';
            return { text: `${val.toFixed(2)}×`, tone, available: true, value: val };
        }
        if (metric === 'dist_52w') {
            // Normalized distance: <= 0 from signed source (e.g. -25.08)
            if (val > 0) return { text: 'N/A', tone: 'unavailable', available: false, value: null };
            const below = Math.abs(val);
            const tone = below <= 1.0 ? 'gain-strong' : below <= 6.0 ? 'gain' : 'neutral';
            const text = below < 0.005 ? 'At 52W high' : `${val.toFixed(2)}%`;
            return { text, tone, available: true, value: val };
        }
        // default: weekly return (%)
        const prefix = val >= 0 ? '+' : '';
        let tone = 'neutral';
        if (val >= 3.0) tone = 'gain-strong';
        else if (val >= 1.0) tone = 'gain';
        else if (val < -2.5) tone = 'loss-strong';
        else if (val <= -1.0) tone = 'loss';
        return { text: `${prefix}${val.toFixed(2)}%`, tone, available: true, value: val };
    }

    function validSimulation(entry, stopLoss, capital) {
        return Number.isFinite(entry)
            && Number.isFinite(stopLoss)
            && Number.isFinite(capital)
            && entry > 0
            && stopLoss > 0
            && stopLoss < entry
            && capital > 0;
    }

    function isExactTwoDecimals(value) {
        return Number.isFinite(value) && value > 0 && value <= 1e11 && Math.abs(value * 100 - Math.round(value * 100)) < 1e-6;
    }

    function cashPosition(capital, riskPercent, entry, stop) {
        if (!validSimulation(entry, stop, capital) || !Number.isFinite(riskPercent) || riskPercent <= 0 || riskPercent > 100) return null;
        if (isExactTwoDecimals(capital) && isExactTwoDecimals(entry) && isExactTwoDecimals(stop)
                && Math.abs(riskPercent * 100 - Math.round(riskPercent * 100)) < 1e-6 && typeof BigInt === 'function') {
            const capP = BigInt(Math.round(capital * 100));
            const entryP = BigInt(Math.round(entry * 100));
            const stopP = BigInt(Math.round(stop * 100));
            const lossP = entryP - stopP;
            const riskBps = BigInt(Math.round(riskPercent * 100));
            if (lossP <= 0n) return null;
            const budgetNum = capP * riskBps;
            const riskSizedQuantity = Number(budgetNum / (10000n * lossP));
            const cashCappedQuantity = Number(capP / entryP);
            const quantity = Math.min(riskSizedQuantity, cashCappedQuantity);
            const qtyB = BigInt(quantity);
            const riskPerShare = Number(lossP) / 100;
            const budget = Number(budgetNum) / 1000000;
            const allocation = Number(qtyB * entryP) / 100;
            const plannedRisk = Number(qtyB * lossP) / 100;
            const cashProportionPct = capP > 0n ? Number(((Number(qtyB * entryP) / Number(capP)) * 100).toFixed(2)) : 0;
            return {
                quantity,
                riskPerShare,
                budget,
                allocation,
                plannedRisk,
                riskSizedQuantity,
                cashCappedQuantity,
                cashLimitApplied: riskSizedQuantity > cashCappedQuantity,
                cashProportionPct,
            };
        }
        const riskPerShare = Number((entry - stop).toFixed(8));
        if (riskPerShare <= 0) return null;
        const budget = capital * (riskPercent / 100);
        const riskSizedQuantity = Math.floor(budget / riskPerShare);
        const cashCappedQuantity = Math.floor(capital / entry);
        let quantity = Math.min(riskSizedQuantity, cashCappedQuantity);
        if (!Number.isSafeInteger(quantity)) return null;
        if (quantity > 0 && (quantity * entry > capital || quantity * riskPerShare > budget)) quantity--;
        const allocation = quantity * entry;
        const plannedRisk = quantity * riskPerShare;
        return {
            quantity,
            riskPerShare,
            budget,
            allocation,
            plannedRisk,
            riskSizedQuantity,
            cashCappedQuantity,
            cashLimitApplied: riskSizedQuantity > cashCappedQuantity,
            cashProportionPct: capital > 0 ? Number(((allocation / capital) * 100).toFixed(2)) : 0,
        };
    }

    function journalEvidence(entries) {
        const groups = new Map();
        let assessed = 0;
        let followed = 0;
        for (const entry of entries || []) {
            if (!['target', 'stopped', 'closed', 'hit target', 'stopped out'].includes(String(entry.status).toLowerCase())) continue;
            const price = parseMetricNumber(entry.entry);
            const stop = parseMetricNumber(entry.stop_loss ?? entry.sl);
            const exit = parseMetricNumber(entry.exitPrice);
            if (!validSimulation(price, stop, 1) || exit === null || exit <= 0) continue;
            const name = entry.setup || entry.strategy || 'Untagged';
            const group = groups.get(name) || { name, count: 0, wins: 0, sumR: 0, gains: 0, losses: 0, assessed: 0, followed: 0 };
            const realized = (exit - price) / (price - stop);
            group.count++;
            group.sumR += realized;
            if (realized > 0) {
                group.wins++;
                group.gains += realized;
            } else {
                group.losses -= realized;
            }
            if (typeof entry.followedRules === 'boolean') {
                group.assessed++;
                assessed++;
                if (entry.followedRules) {
                    group.followed++;
                    followed++;
                }
            }
            groups.set(name, group);
        }
        return { groups: [...groups.values()], assessed, discipline: assessed ? 100 * followed / assessed : null };
    }

    const CASH_TWO_DECIMAL_PATTERN = /^\d+(?:\.\d{1,2})?$/;
    const MAX_SAVED_CASH = 1e11;

    function sanitizeRiskPreset(value) {
        const parsed = Number(value);
        return RISK_PRESETS.includes(parsed) ? parsed : 1;
    }

    function sanitizeSavedCash(value) {
        if (value === null || value === undefined || typeof value === 'boolean') return null;
        const cleaned = String(value).trim().replace(/[₹,\s]/g, '');
        if (!cleaned || !CASH_TWO_DECIMAL_PATTERN.test(cleaned)) return null;
        const num = Number(cleaned);
        if (!Number.isFinite(num) || num <= 0 || num > MAX_SAVED_CASH) return null;
        return cleaned;
    }

    function readPrefs() {
        const defaults = {
            version: PREFS_VERSION,
            columnPreset: 'balanced',
            overviewExpanded: false,
            riskPreset: 1,
            rememberCash: false,
            savedCash: null,
        };
        try {
            if (typeof localStorage === 'undefined') return defaults;
            const raw = localStorage.getItem(PREFS_KEY);
            if (!raw) return defaults;
            const parsed = JSON.parse(raw);
            if (!parsed || parsed.version !== PREFS_VERSION) return defaults;
            const rememberCash = parsed.rememberCash === true;
            const savedCash = rememberCash ? sanitizeSavedCash(parsed.savedCash) : null;
            return {
                version: PREFS_VERSION,
                columnPreset: parsed.columnPreset === 'technical' ? 'technical' : 'balanced',
                overviewExpanded: Boolean(parsed.overviewExpanded),
                riskPreset: sanitizeRiskPreset(parsed.riskPreset),
                rememberCash,
                savedCash,
            };
        } catch (_) {
            return defaults;
        }
    }

    function writePrefs(patch) {
        const next = Object.assign(readPrefs(), patch || {}, { version: PREFS_VERSION });
        next.riskPreset = sanitizeRiskPreset(next.riskPreset);
        next.rememberCash = next.rememberCash === true;
        next.savedCash = next.rememberCash ? sanitizeSavedCash(next.savedCash) : null;
        try {
            if (typeof localStorage !== 'undefined') localStorage.setItem(PREFS_KEY, JSON.stringify(next));
        } catch (_) {}
        return next;
    }

    let currentHeatmapMetric = 'return';
    let currentSectorView = 'treemap';

    function setSectorView(mode) {
        currentSectorView = mode || 'treemap';
        const treemap = document.getElementById('sectorTreemapView');
        const deck = document.getElementById('treemapControlDeck');
        const barometer = document.getElementById('sectorBarometerView');
        const cards = document.getElementById('sectorCardsView');
        if (treemap) treemap.style.display = currentSectorView === 'treemap' ? 'grid' : 'none';
        if (deck) deck.style.display = currentSectorView === 'treemap' ? 'flex' : 'none';
        if (barometer) barometer.style.display = currentSectorView === 'barometer' ? 'block' : 'none';
        if (cards) cards.style.display = currentSectorView === 'cards' ? 'grid' : 'none';

        for (const [id, key] of [['btnViewTreemap', 'treemap'], ['btnViewBarometer', 'barometer'], ['btnViewCards', 'cards']]) {
            const btn = document.getElementById(id);
            if (btn) {
                const active = currentSectorView === key;
                btn.classList.toggle('active', active);
                btn.setAttribute('aria-pressed', String(active));
            }
        }
        updateSectorCoverageSummary();
    }

    function setMetric(metricKey, silent) {
        if (!['return', 'dist_52w', 'volume_mult'].includes(metricKey)) metricKey = 'return';
        currentHeatmapMetric = metricKey;
        const buttons = document.querySelectorAll('.metric-btn');
        buttons.forEach(btn => {
            const matches = (metricKey === 'return' && btn.id === 'btnMetricReturn')
                || (metricKey === 'dist_52w' && btn.id === 'btnMetricDist')
                || (metricKey === 'volume_mult' && btn.id === 'btnMetricVol');
            btn.classList.toggle('active', matches);
            btn.setAttribute('aria-pressed', String(matches));
        });

        let availableCount = 0;
        let unavailableCount = 0;
        const pool = new Map(((typeof APP_DATA !== 'undefined' && APP_DATA.market_screener) || []).map(stock => [stock.symbol, stock]));
        const tiles = document.querySelectorAll('.treemap-stock-tile');
        const coverage = { return: 0, dist_52w: 0, volume_mult: 0 };
        tiles.forEach(tile => {
            let raw;
            const record = pool.get(tile.dataset.symbol);
            const model = record && root.StockerboardProViewModel
                ? root.StockerboardProViewModel.normalizeStock(record, { releaseAsOf: APP_DATA.session_date }) : null;
            for (const [key, value] of Object.entries({ return: tile.dataset.retRaw,
                dist_52w: model?.range.signedDistPct ?? null, volume_mult: model?.volume.relativeMultiple ?? null })) {
                if (metricState(key, value).available) coverage[key]++;
            }
            if (metricKey === 'return') raw = tile.dataset.retRaw;
            else if (metricKey === 'dist_52w') raw = model?.range.signedDistPct ?? null;
            else raw = model?.volume.relativeMultiple ?? null;

            const state = metricState(metricKey, raw);
            if (state.available) availableCount++;
            else unavailableCount++;

            const bg = palette[state.tone] || palette.unavailable;
            const fg = textColorForTone[state.tone] || '#ffffff';
            tile.style.background = bg;
            tile.style.borderColor = state.available ? 'rgba(255,255,255,0.18)' : 'rgba(148,163,184,0.35)';
            tile.dataset.metricTone = state.tone;
            const valEl = tile.querySelector('.tile-metric-val');
            if (valEl) {
                valEl.textContent = metricKey === 'dist_52w' && state.available && state.value < 0
                    ? `${Math.abs(state.value).toFixed(1)}% below`
                    : metricKey === 'dist_52w' && state.available ? model.range.distanceText : state.text;
                valEl.style.color = fg;
            }
            const detail = metricKey === 'dist_52w' && model ? model.range.distanceText : state.text;
            tile.title = `${tile.dataset.name || tile.dataset.symbol} · ${detail}`;
            tile.setAttribute('aria-label', tile.title);
        });

        for (const [id, key, label] of [['btnMetricReturn', 'return', 'Weekly return'],
            ['btnMetricDist', 'dist_52w', '52W / observed high'], ['btnMetricVol', 'volume_mult', 'Relative volume']]) {
            const button = document.getElementById(id);
            if (!button) continue;
            button.textContent = label + ' ';
            const count = document.createElement('span');
            count.className = 'metric-coverage';
            count.textContent = `${coverage[key]}/${tiles.length}`;
            button.append(count);
            button.setAttribute('aria-label', `${label}: ${coverage[key]} of ${tiles.length} stocks with data`);
        }

        updateHeatmapLegend(metricKey, availableCount, unavailableCount);
        updateSectorCoverageSummary();
        if (!silent && typeof showToast === 'function') {
            const labels = { return: 'Weekly return (%)', dist_52w: 'Below 52W high (%)', volume_mult: 'Relative volume (×)' };
            showToast(`Heatmap metric: ${labels[metricKey] || metricKey}`);
        }
    }

    function updateHeatmapLegend(metricKey, availableCount, unavailableCount) {
        const legendEl = document.getElementById('heatmapLegendBar');
        if (!legendEl) return;
        const descriptions = {
            return: 'Weekly price return: deep green ≥ +3% · green +1% to < +3% · neutral > −1% to < +1% · rose ≤ −1% · deep rose < −2.5% · slate unavailable.',
            dist_52w: 'Distance below 52-week high where verified; partial or unknown histories use the observed high. Deep green ≤ 1% below · green > 1% to 6% · neutral > 6% · slate unavailable. Each tile identifies its range.',
            volume_mult: 'Volume vs 20-session average (×): high activity does not indicate direction · slate unavailable.',
        };
        legendEl.textContent = `${descriptions[metricKey] || descriptions.return} (${availableCount} with data, ${unavailableCount} unavailable)`;
    }

    function updateSectorCoverageSummary() {
        const el = document.getElementById('sectorCoverageNotice');
        if (!el) return;
        const groups = document.querySelectorAll('#sectorTreemapView .treemap-sector-group');
        const tiles = document.querySelectorAll('#sectorTreemapView .treemap-stock-tile');
        const unavail = document.querySelectorAll('#sectorTreemapView .treemap-stock-tile[data-metric-tone="unavailable"]').length;
        const sectorCount = groups.length;
        const tileCount = tiles.length;
        if (!sectorCount) {
            el.textContent = '';
            return;
        }
        el.textContent = currentSectorView === 'treemap'
            ? `Top performers scope: ${tileCount} leading stocks across ${sectorCount} sectors · ${tileCount - unavail}/${tileCount} with ${currentHeatmapMetric === 'return' ? 'weekly returns' : currentHeatmapMetric === 'dist_52w' ? 'high-distance data' : 'relative volume'}. Up to 6 per sector; not the full market.`
            : `${sectorCount} sectors ranked by median 5-session return. Select a sector to explore its stocks.`;
    }

    function updateSearchStatus(query) {
        const statusEl = document.getElementById('heatmapSearchStatus');
        const tiles = document.querySelectorAll('#sectorTreemapView .treemap-stock-tile');
        const q = String(query || '').trim().toUpperCase();
        if (!statusEl) return;
        if (!q) {
            statusEl.textContent = '';
            return;
        }
        let matches = 0;
        tiles.forEach(tile => {
            const sym = (tile.dataset.symbol || '').toUpperCase();
            const name = (tile.dataset.name || '').toUpperCase();
            const sec = (tile.dataset.sector || '').toUpperCase();
            if (sym.includes(q) || name.includes(q) || sec.includes(q)) matches++;
        });
        statusEl.textContent = matches > 0
            ? `Spotlighted ${matches} of ${tiles.length} displayed top-performer tiles matching "${query.trim()}".`
            : `No displayed top-performer tiles match "${query.trim()}". Spotlight dims non-matching tiles.`;
    }

    function exportHeatmapCSV() {
        const board = document.getElementById('sectorTreemapView');
        const boardVisible = board && board.style.display !== 'none';
        let csv = '';
        let filename = '';
        if (boardVisible) {
            csv = 'Symbol,Company Name,Sector,Heatmap Metric,Value\n';
            const metricName = currentHeatmapMetric === 'dist_52w'
                ? 'Distance below 52W high'
                : currentHeatmapMetric === 'volume_mult'
                    ? 'Relative volume'
                    : 'Weekly return %';
            document.querySelectorAll('.treemap-stock-tile').forEach(tile => {
                const sym = tile.dataset.symbol || '';
                const name = (tile.dataset.name || sym).replaceAll('"', '""');
                const sector = (tile.dataset.sector || 'Sector unavailable').replaceAll('"', '""');
                const valEl = tile.querySelector('.tile-metric-val');
                const val = (valEl ? valEl.textContent : (tile.dataset.return || '')).trim().replaceAll('"', '""');
                csv += `"${sym}","${name}","${sector}","${metricName}","${val}"\n`;
            });
            filename = 'stockerboard_sector_top_performers.csv';
        } else {
            csv = 'Sector,Weekly return,Stocks in sector\n';
            document.querySelectorAll('.treemap-sector-group').forEach(group => {
                const name = group.querySelector('.group-sec-name')?.textContent.trim() || '';
                const ret = group.querySelector('.group-ret-badge')?.textContent.trim() || '';
                const countText = group.querySelector('.group-count')?.textContent || '';
                const match = countText.match(/(\d+)\s*(?:scrips|stocks)/i) || countText.match(/of\s+(\d+)/i);
                const count = match ? match[1] : '';
                csv += `"${name.replaceAll('"', '""')}","${ret.replaceAll('"', '""')}","${count}"\n`;
            });
            filename = 'stockerboard_sector_performance.csv';
        }

        const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
        const link = document.createElement('a');
        const url = URL.createObjectURL(blob);
        link.href = url;
        link.download = filename;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 100);
    }

    function symbols() {
        const activeTab = typeof document !== 'undefined' ? document.querySelector('.tab-content.active') : null;
        if (!activeTab) return [];
        if (activeTab.id === 'tab-screener') {
            if (typeof screenerFilteredRows !== 'undefined' && Array.isArray(screenerFilteredRows)) {
                return screenerFilteredRows.map(r => r.dataset.sym).filter(Boolean);
            }
            return Array.from(activeTab.querySelectorAll('#screenerTable tbody tr[data-sym]'))
                .filter(r => r.style.display !== 'none')
                .map(r => r.dataset.sym)
                .filter(Boolean);
        }
        return Array.from(activeTab.querySelectorAll('tbody tr[data-sym], tbody tr'))
            .filter(r => r.style.display !== 'none')
            .map(r => r.dataset.sym || r.querySelector('.star-btn')?.dataset.sym)
            .filter(Boolean);
    }

    function quoteRecord(data, sym) {
        const clean = String(sym || '').trim().toUpperCase();
        const row = (data?.universe || []).find(record => record[0] === clean);
        if (!row || typeof row[2] !== 'number' || !Number.isFinite(row[2]) || row[2] <= 0) return null;
        const date = row[6] || data.universe_as_of;
        if (!date) return null;
        return { symbol: row[0], company_name: row[1], cmp: row[2], sector: row[5], price_as_of: date };
    }

    function quote(sym) {
        return quoteRecord(typeof APP_DATA !== 'undefined' ? APP_DATA : root.APP_DATA, sym);
    }

    function validateSandbox(entry, sl, capital) {
        return validSimulation(Number(entry), Number(sl), Number(capital));
    }

    function validatePlaybook(entry, sl, capital) {
        if (arguments.length === 0 && typeof document !== 'undefined') {
            const value = id => parseMetricNumber(document.getElementById(id)?.value);
            return cashPosition(value('calcEquity'), value('calcRiskPct'), value('calcEntry'), value('calcSL')) !== null;
        }
        return validSimulation(Number(entry), Number(sl), Number(capital));
    }

    function renderRadar(entries) {
        const { groups, assessed, discipline } = journalEvidence(entries);
        const body = document.getElementById('radarSetupTableBody');
        const hero = document.getElementById('radarHeroCards');
        if (!body || !hero) return;
        body.replaceChildren();
        hero.replaceChildren();
        const empty = document.getElementById('radarNoData');
        if (empty) {
            empty.style.display = groups.length ? 'none' : 'block';
            empty.textContent = 'Record the actual exit price of a completed setup to see results.';
        }
        const score = document.getElementById('disciplineScoreVal');
        if (score) score.textContent = discipline === null ? 'Not enough data' : discipline.toFixed(1) + '%';
        const badge = document.getElementById('disciplineBadgeText');
        if (badge) badge.textContent = `${assessed} completed setups with recorded rule adherence`;
        const fill = document.getElementById('disciplineProgressFill');
        if (fill) fill.style.width = `${discipline ?? 0}%`;
        for (const id of ['leakTotalAmount', 'leakStopWideningVal', 'leakPrematureVal', 'leakOffPlaybookVal']) {
            const field = document.getElementById(id);
            if (field) field.textContent = 'Not assessed';
        }
        const head = body.closest('table')?.tHead;
        if (head) {
            head.replaceChildren();
            const row = head.insertRow();
            for (const label of ['Setup', 'Completed', 'Wins', 'Win rate', 'Average R per trade', 'Gain / loss R', 'Rule adherence']) {
                const cell = document.createElement('th');
                cell.scope = 'col';
                cell.textContent = label;
                row.append(cell);
            }
        }
        for (const group of groups) {
            const row = body.insertRow();
            for (const value of [group.name, group.count, group.wins, (100 * group.wins / group.count).toFixed(1) + '%',
                (group.sumR / group.count).toFixed(2), group.losses ? (group.gains / group.losses).toFixed(2) : 'No observed losses',
                group.assessed ? (100 * group.followed / group.assessed).toFixed(1) + '%' : 'Not enough data']) {
                row.insertCell().textContent = String(value);
            }
        }
    }
    function refreshQuoteOptions() {}

    function getActiveTabId() {
        const active = document.querySelector('#intermediateTerminal .tab-content.active');
        return active ? active.id : 'tab-screener';
    }

    function syncToolbar() {
        if (typeof document === 'undefined') return;
        const tabId = getActiveTabId();
        const syms = symbols();
        const copyCount = document.getElementById('tvCopyCount');
        const exportCount = document.getElementById('proExportCount');
        if (copyCount) copyCount.textContent = String(syms.length);
        if (exportCount) exportCount.textContent = String(syms.length);

        const copyBtn = document.getElementById('btnProCopyTV');
        if (copyBtn) {
            const labels = {
                'tab-screener': `Copy filtered symbols (${syms.length})`,
                'tab-sectors': 'Copy listed symbols',
                'tab-stockme-analysis': `Copy qualified symbols (${syms.length})`,
            };
            copyBtn.setAttribute('aria-label', labels[tabId] || `Copy ${syms.length} symbols`);
        }

        const searchLabel = document.querySelector('label[for="tableSearch"]');
        const searchInput = document.getElementById('tableSearch');
        if (searchInput) {
            const placeholders = {
                'tab-screener': 'Search companies, symbols, or sectors…',
                'tab-breakouts': 'Search 52W high stocks…',
                'tab-consolidations': 'Search near 52W high stocks…',
                'tab-fundamentals': 'Search high-ROE companies…',
                'tab-stockme-analysis': 'Search Stockerboard analysis…',
                'tab-actions': 'Search corporate actions…',
                'tab-watchlist': 'Search watchlist…',
                'tab-journal': 'Search decision journal…',
            };
            searchInput.placeholder = placeholders[tabId] || 'Search active view…';
        }
        if (searchLabel) {
            searchLabel.textContent = 'Search active view';
        }

        // Update preset aria-pressed and AND hint
        const presetButtons = document.querySelectorAll('.screener-preset-btn');
        presetButtons.forEach(btn => {
            btn.setAttribute('aria-pressed', String(btn.classList.contains('active')));
        });
        const andHint = document.getElementById('proAndFilterHint');
        if (andHint && typeof activeScreenerPresets !== 'undefined') {
            if (activeScreenerPresets.size > 1) {
                andHint.hidden = false;
                andHint.textContent = `Combining ${activeScreenerPresets.size} selected strategy filters with AND logic.`;
            } else {
                andHint.hidden = true;
                andHint.textContent = '';
            }
        }

        // Update overview summary strip from live card values
        syncOverviewStrip();

        // Hide table search toolbar cleanly on Sector Performance / Patterns tabs
        const toolbar = document.querySelector('#intermediateTerminal .action-toolbar');
        const activeGroup = document.querySelector('#intermediateTerminal .tab-bar')?.dataset.activeGroup || 'market';
        if (toolbar) {
            const growthOwnsControls = tabId === 'tab-growth-leaders';
            toolbar.style.display = (tabId === 'tab-sectors' || activeGroup === 'patterns' || growthOwnsControls) ? 'none' : '';
        }
    }

    function syncOverviewStrip() {
        const readVal = (sel) => {
            const el = document.querySelector(`#proOverviewPanel ${sel}`);
            return el ? el.textContent.replace(/\s+/g, ' ').trim() : '—';
        };
        const map = [
            ['proOvBreadth', '.card-macro .card-val'],
            ['proOvBreakouts', '.card-breakouts .card-val'],
            ['proOvNearHigh', '.card-consolidations .card-val'],
            ['proOvPattern', '.card-cup .card-val'],
        ];
        for (const [id, selector] of map) {
            const target = document.getElementById(id);
            if (target) target.textContent = readVal(selector);
        }
    }

    function applyColumnPreset(preset) {
        const terminal = document.getElementById('intermediateTerminal');
        const resolved = preset === 'technical' ? 'technical' : 'balanced';
        if (terminal) terminal.dataset.proColumns = resolved;
        for (const [id, key] of [['colPresetBalanced', 'balanced'], ['colPresetTechnical', 'technical']]) {
            const btn = document.getElementById(id);
            if (btn) {
                const active = resolved === key;
                btn.classList.toggle('active', active);
                btn.setAttribute('aria-pressed', String(active));
            }
        }
        writePrefs({ columnPreset: resolved });
    }

    function setOverviewExpanded(expanded, persist) {
        const panel = document.getElementById('proOverviewPanel');
        const btn = document.getElementById('proOverviewToggle');
        if (!panel || !btn) return;
        panel.hidden = !expanded;
        btn.setAttribute('aria-expanded', String(expanded));
        btn.textContent = expanded ? 'Hide summary' : 'Market summary';
        btn.setAttribute('aria-label', expanded ? 'Hide market summary' : 'Show market summary');
        if (persist) writePrefs({ overviewExpanded: expanded });
    }

    // Accessible Dialog Focus Manager for #stockDrawer
    let dialogReturnFocus = null;
    let dialogOpenState = false;
    let dossierReturnContext = null;
    const dialogBackgroundState = new Map();
    let dialogBackgroundObserver = null;
    let dialogBodyOverflow = '';

    function inertDialogBackground(drawer, overlay) {
        for (let branch = drawer; branch && branch !== document.body; branch = branch.parentElement) {
            for (const sibling of branch.parentElement?.children || []) {
                if (sibling === branch || sibling === overlay || /^(SCRIPT|STYLE|LINK)$/.test(sibling.tagName)) continue;
                if (!dialogBackgroundState.has(sibling)) dialogBackgroundState.set(sibling, sibling.inert);
                sibling.inert = true;
            }
        }
    }

    function getFocusableIn(container) {
        if (!container) return [];
        const selector = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), details > summary, [tabindex]:not([tabindex="-1"])';
        return Array.from(container.querySelectorAll(selector)).filter(el => {
            if (el.closest('[hidden], [inert]')) return false;
            const style = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
            return (!style || (style.display !== 'none' && style.visibility !== 'hidden'))
                && (!el.getClientRects || el.getClientRects().length > 0);
        });
    }

    function handleDrawerTrap(e) {
        if (!dialogOpenState) return;
        const drawer = document.getElementById('stockDrawer');
        if (!drawer) return;
        if (e.key === 'Tab') {
            const focusables = getFocusableIn(drawer);
            if (!focusables.length) {
                e.preventDefault();
                drawer.focus();
                return;
            }
            const first = focusables[0];
            const last = focusables[focusables.length - 1];
            if (e.shiftKey && (document.activeElement === first || document.activeElement === drawer)) {
                e.preventDefault();
                last.focus();
            } else if (!e.shiftKey && document.activeElement === last) {
                e.preventDefault();
                first.focus();
            }
        }
    }

    function setDialogOpen(isOpen) {
        const overlay = document.getElementById('drawerOverlay');
        const drawer = document.getElementById('stockDrawer');
        if (!drawer) return;
        if (isOpen) {
            if (!dialogOpenState) {
                dialogReturnFocus = document.activeElement && document.activeElement !== document.body
                    ? document.activeElement
                    : null;
                dialogBodyOverflow = document.body.style.overflow;
                // Disable all background branches, including the account launcher
                // outside .container, while retaining their previous inert states.
                inertDialogBackground(drawer, overlay);
                // Account controls can arrive after the dialog opens. Observe
                // only ancestor child lists, not the entire page subtree.
                if (typeof MutationObserver !== 'undefined') {
                    dialogBackgroundObserver = new MutationObserver(() => {
                        if (dialogOpenState) inertDialogBackground(drawer, overlay);
                    });
                    for (let branch = drawer; branch && branch !== document.body; branch = branch.parentElement) {
                        if (branch.parentElement) dialogBackgroundObserver.observe(branch.parentElement, { childList: true });
                    }
                }
            }
            dialogOpenState = true;
            if (overlay) {
                overlay.hidden = false;
                overlay.setAttribute('aria-hidden', 'true');
                overlay.classList.add('open');
            }
            drawer.hidden = false;
            drawer.inert = false;
            drawer.classList.add('open');
            document.body.style.overflow = 'hidden';
            document.addEventListener('keydown', handleDrawerTrap, true);
            requestAnimationFrame(() => {
                if (!dialogOpenState) return;
                const closeBtn = drawer.querySelector('.drawer-close, .drawer-close-btn') || getFocusableIn(drawer)[0] || drawer;
                closeBtn.focus({ preventScroll: true });
            });
        } else {
            const wasOpen = dialogOpenState;
            dialogOpenState = false;
            document.removeEventListener('keydown', handleDrawerTrap, true);
            dialogBackgroundObserver?.disconnect();
            dialogBackgroundObserver = null;
            for (const [node, inert] of dialogBackgroundState) node.inert = inert;
            dialogBackgroundState.clear();
            if (wasOpen) document.body.style.overflow = dialogBodyOverflow;
            drawer.classList.remove('open');
            drawer.inert = true;
            drawer.hidden = true;
            if (overlay) {
                overlay.classList.remove('open');
                overlay.hidden = true;
            }
            const returnEl = dialogReturnFocus;
            dialogReturnFocus = null;
            if (returnEl && returnEl.isConnected && typeof returnEl.focus === 'function') {
                requestAnimationFrame(() => returnEl.focus({ preventScroll: true }));
            }
        }
    }

    function init() {
        if (typeof document === 'undefined') return;
        const prefs = readPrefs();

        const drawer = document.getElementById('stockDrawer');
        const overlay = document.getElementById('drawerOverlay');
        if (drawer && !drawer.classList.contains('open')) {
            drawer.hidden = true;
            drawer.inert = true;
        }
        if (overlay && !overlay.classList.contains('open')) {
            overlay.hidden = true;
        }

        root.__sbSetDialogOpen = setDialogOpen;
        applyColumnPreset(prefs.columnPreset);
        setOverviewExpanded(prefs.overviewExpanded, false);

        // Keep native column-header semantics and expose sorting to keyboard users.
        document.querySelectorAll('#screenerTable th[onclick]').forEach(th => {
            if (!th.querySelector('button.pro-sort-trigger')) {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'pro-sort-trigger';
                button.setAttribute('aria-label', `Sort by ${th.textContent.trim()}`);
                while (th.firstChild) button.append(th.firstChild);
                th.append(button);
            }
            if (!th.hasAttribute('aria-sort')) th.setAttribute('aria-sort', 'none');
        });

        const toggleBtn = document.getElementById('proOverviewToggle');
        if (toggleBtn && !toggleBtn.dataset.bound) {
            toggleBtn.dataset.bound = '1';
            toggleBtn.addEventListener('click', () => {
                const panel = document.getElementById('proOverviewPanel');
                const next = panel ? panel.hidden : false;
                setOverviewExpanded(next, true);
            });
        }

        const balBtn = document.getElementById('colPresetBalanced');
        const techBtn = document.getElementById('colPresetTechnical');
        if (balBtn && !balBtn.dataset.bound) {
            balBtn.dataset.bound = '1';
            balBtn.addEventListener('click', () => applyColumnPreset('balanced'));
        }
        if (techBtn && !techBtn.dataset.bound) {
            techBtn.dataset.bound = '1';
            techBtn.addEventListener('click', () => applyColumnPreset('technical'));
        }

        const secSelect = document.getElementById('proMobileSectionSelect');
        if (secSelect && !secSelect.dataset.bound) {
            secSelect.dataset.bound = '1';
            secSelect.addEventListener('change', () => {
                if (typeof showProGroup === 'function') showProGroup(secSelect.value, true);
            });
        }

        // Enhance sortTable to keep aria-sort synchronized
        if (typeof root.sortTable === 'function' && !root.sortTable.__sbWrapped) {
            const origSortTable = root.sortTable;
            const wrappedSortTable = function (tableId, colIndex) {
                origSortTable(tableId, colIndex);
                const table = document.getElementById(tableId);
                if (!table) return;
                table.querySelectorAll('th').forEach((th, idx) => {
                    if (idx === colIndex) {
                        th.setAttribute('aria-sort', th.classList.contains('sorted-asc') ? 'ascending' : 'descending');
                    } else if (th.hasAttribute('aria-sort')) {
                        th.setAttribute('aria-sort', 'none');
                    }
                });
            };
            wrappedSortTable.__sbWrapped = true;
            root.sortTable = wrappedSortTable;
        }

        // Enhance exportActiveTableCSV for semantic Screener export without dates concatenated in numeric strings
        if (typeof root.exportActiveTableCSV === 'function' && !root.exportActiveTableCSV.__sbWrapped) {
            const origExport = root.exportActiveTableCSV;
            const wrappedExport = function () {
                const activeTab = document.querySelector('.tab-content.active');
                if (activeTab && activeTab.id === 'tab-sectors') {
                    exportHeatmapCSV();
                    return;
                }
                if (activeTab && activeTab.id === 'tab-screener' && root.StockerboardProViewModel) {
                    const vm = root.StockerboardProViewModel;
                    const rowsToExport = (typeof screenerFilteredRows !== 'undefined' && screenerFilteredRows.length)
                        ? screenerFilteredRows
                        : Array.from(document.querySelectorAll('#screenerTable tbody tr[data-sym]')).filter(r => r.style.display !== 'none');
                    const releaseAsOf = (typeof APP_DATA !== 'undefined' && APP_DATA.session_date) || null;
                    const stockMap = new Map(((typeof APP_DATA !== 'undefined' && APP_DATA.market_screener) || []).map(s => [s.symbol, s]));
                    const header = 'Symbol,Company Name,Sector,Price (INR),Range High (INR),Range Position %,Below High %,Range Coverage,Relative Volume,P/E,P/E Price As Of,ROE %,ROE Period End,Setup\n';
                    const lines = rowsToExport.map(row => {
                        const raw = stockMap.get(row.dataset.sym);
                        const model = raw
                            ? vm.normalizeStock(raw, { releaseAsOf })
                            : vm.stockModelFromDataset(row.dataset, { session_date: releaseAsOf });
                        const q = v => `"${String(v ?? '').replaceAll('"', '""')}"`;
                        return [
                            q(model.identity.symbol),
                            q(model.identity.name),
                            q(model.identity.sectorLabel),
                            q(model.quote.value ?? ''),
                            q(model.range.high ?? ''),
                            q(model.range.positionPct ?? ''),
                            q(model.range.distanceBelowHighPct ?? ''),
                            q(model.range.coverage),
                            q(model.volume.relativeMultiple ?? ''),
                            q(model.financials.pe.value ?? ''),
                            q(model.financials.pe.priceAsOf ?? ''),
                            q(model.financials.roe.value ?? ''),
                            q(model.financials.roe.periodEnd ?? ''),
                            q(model.signals.primaryLabel),
                        ].join(',');
                    });
                    const csv = header + lines.join('\n') + '\n';
                    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
                    const link = document.createElement('a');
                    const url = URL.createObjectURL(blob);
                    link.href = url;
                    link.download = `stockerboard_filtered_market_explorer_${releaseAsOf || 'latest'}.csv`;
                    link.click();
                    setTimeout(() => URL.revokeObjectURL(url), 100);
                    return;
                }
                origExport();
            };
            wrappedExport.__sbWrapped = true;
            root.exportActiveTableCSV = wrappedExport;
        }

        // Preserve return focus & scroll position when opening / closing full-page dossier
        if (typeof root.openStockDossier === 'function' && !root.openStockDossier.__sbWrapped) {
            const origOpenDossier = root.openStockDossier;
            root.openStockDossier = function (symbol, updateHistory) {
                if (!dossierReturnContext) {
                    const focus = dialogOpenState ? dialogReturnFocus : document.activeElement;
                    dossierReturnContext = { y: root.scrollY || 0, focus,
                        symbol: focus?.closest('[data-sym]')?.dataset.sym || null };
                }
                setDialogOpen(false);
                const result = origOpenDossier.call(this, symbol, updateHistory);
                requestAnimationFrame(() => {
                    const view = document.getElementById('stockDossierView');
                    const title = document.getElementById('dossierName');
                    if (dossierReturnContext && title && view && getComputedStyle(view).display !== 'none') {
                        title.tabIndex = -1;
                        title.focus({ preventScroll: true });
                    }
                });
                return result;
            };
            root.openStockDossier.__sbWrapped = true;
        }

        if (typeof root.closeStockDossier === 'function' && !root.closeStockDossier.__sbWrapped) {
            const origCloseDossier = root.closeStockDossier;
            root.closeStockDossier = function () {
                const res = origCloseDossier.apply(this, arguments);
                const context = dossierReturnContext;
                dossierReturnContext = null;
                if (context) {
                    requestAnimationFrame(() => {
                        let focus = context.focus?.isConnected ? context.focus : null;
                        if ((!focus || focus === document.body) && context.symbol) {
                            focus = Array.from(document.querySelectorAll('#screenerTable tr[data-sym]'))
                                .find(row => row.dataset.sym === context.symbol);
                        }
                        if (focus && focus !== document.body && !focus.closest('[hidden], [inert]')) {
                            focus.focus({ preventScroll: true });
                        }
                        root.scrollTo(0, context.y);
                    });
                }
                return res;
            };
            root.closeStockDossier.__sbWrapped = true;
        }

        // Keep #heatmapSearchStatus synchronized whenever heatmap spotlight search runs
        if (typeof root.filterHeatmapBySearch === 'function' && !root.filterHeatmapBySearch.__sbWrapped) {
            const origFilterHeatmap = root.filterHeatmapBySearch;
            root.filterHeatmapBySearch = function (query) {
                const res = origFilterHeatmap.apply(this, arguments);
                updateSearchStatus(query);
                return res;
            };
            root.filterHeatmapBySearch.__sbWrapped = true;
        }

        // Guard keyboard accessibility on interactive sector tiles, groups & barometer rows
        document.querySelectorAll('.treemap-stock-tile, .treemap-group-header, .barometer-row, .sector-card').forEach(node => {
            if (!node.hasAttribute('tabindex')) node.setAttribute('tabindex', '0');
            if (!node.hasAttribute('role')) node.setAttribute('role', 'button');
            if (!node.dataset.sbKeyBound) {
                node.dataset.sbKeyBound = '1';
                node.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        node.click();
                    }
                });
            }
        });

        // Label static sector badges explicitly as Sector weekly return so metric switches never mislead
        document.querySelectorAll('#sectorTreemapView .group-ret-badge').forEach(badge => {
            if (!badge.querySelector('.group-badge-label')) {
                const lbl = document.createElement('small');
                lbl.className = 'group-badge-label';
                lbl.textContent = 'Sector weekly return ';
                badge.prepend(lbl);
            }
        });

        // Apply honest tile colors/metrics & sector coverage on initial load
        setMetric(currentHeatmapMetric, true);
        updateSectorCoverageSummary();
        syncToolbar();
    }

    const exported = {
        palette,
        metricState,
        validSimulation,
        cashPosition,
        readPrefs,
        writePrefs,
        sanitizeRiskPreset,
        sanitizeSavedCash,
        RISK_PRESETS,
        setSectorView,
        setMetric,
        updateSearchStatus,
        exportHeatmapCSV,
        symbols,
        quote,
        quoteRecord,
        journalEvidence,
        validateSandbox,
        validatePlaybook,
        renderRadar,
        refreshQuoteOptions,
        syncToolbar,
        applyColumnPreset,
        setOverviewExpanded,
        setDialogOpen,
        init,
    };

    if (typeof module === 'object' && module.exports) {
        module.exports = exported;
    }
    root.StockerboardPro = exported;

    if (typeof document !== 'undefined') {
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', init);
        } else {
            init();
        }
    }
})(typeof window !== 'undefined' ? window : globalThis);
