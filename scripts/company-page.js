function toggleTheme() {
    const html = document.documentElement;
    const current = html.getAttribute('data-theme') || 'light';
    const next = current === 'dark' ? 'light' : 'dark';
    html.setAttribute('data-theme', next);
    localStorage.setItem('stockerboard_theme', next);
}
function formatMarketDate(date) {
    return /^\d{4}-\d{2}-\d{2}$/.test(date)
        ? new Date(`${date}T00:00:00Z`).toLocaleDateString('en-GB', {
            day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC',
        })
        : date;
}

function mountCompanyOwnership(container, symbol) {
    if (!container || !window.StockerboardData?.institutionalOwnership) return;
    const status = container.querySelector('[data-ownership-status]');
    const values = container.querySelector('[data-ownership-values]');
    const source = container.querySelector('[data-ownership-filing]');
    let requested = false;
    container.addEventListener('toggle', async () => {
        if (!container.open || requested) return;
        requested = true;
        status.textContent = 'Checking certified shareholding…';
        try {
            const fact = await StockerboardData.institutionalOwnership(symbol);
            if (fact?.ownership_status !== 'AVAILABLE') {
                status.textContent = 'Current certified shareholding is unavailable for this company.';
                return;
            }
            for (const [key, label] of [
                ['promoter', 'Promoter holding'], ['fii', 'FPI holding'], ['dii', 'DII holding'],
                ['mutual_fund', 'Mutual fund holding'], ['promoter_pledged', 'Promoter shares pledged'],
            ]) {
                const value = fact[`${key}_pct`];
                if (!Number.isFinite(value)) continue;
                const term = document.createElement('dt');
                term.textContent = label;
                const amount = document.createElement('dd');
                const change = fact[`${key}_change_pp`];
                amount.textContent = `${value.toLocaleString('en-IN')}%` + (Number.isFinite(change)
                    ? ` · ${change > 0 ? '+' : ''}${change.toLocaleString('en-IN')} pp` : '');
                const group = document.createElement('div');
                group.append(term, amount);
                values.append(group);
            }
            status.textContent = `Quarter ended ${formatMarketDate(fact.ownership_period)}`
                + (fact.ownership_previous_period ? ` · Changes vs ${formatMarketDate(fact.ownership_previous_period)}` : '');
            if (fact.ownership_source_url) {
                const href = new URL(fact.ownership_source_url);
                if (href.protocol === 'https:' && !href.username && !href.password) {
                    source.href = href.href;
                    source.hidden = false;
                }
            }
        } catch (_) {
            requested = false;
            status.textContent = 'Ownership data could not load. Close and reopen to retry.';
        }
    });
}
async function loadCompanyValuation(symbol) {
    const statuses = document.querySelectorAll('[data-valuation-release]');
    try {
        const company = JSON.parse(document.getElementById('companyValuationPayload').textContent);
        if (company?.symbol !== symbol) throw new Error('No valuation entry for this company');
        for (const node of document.querySelectorAll('[data-valuation-value]')) {
            const key = node.dataset.valuationValue;
            const metric = company.metrics[key];
            if (metric?.status !== 'AVAILABLE' || !Number.isFinite(metric.value)) continue;
            const value = key === 'MARKET_CAP' ? metric.value / 1e7 : metric.value;
            const display = value.toLocaleString('en-IN', { maximumFractionDigits: 2 });
            node.textContent = key === 'MARKET_CAP' ? display : `${display}${key.endsWith('_YIELD') ? '%' : '×'}`;
        }
        for (const node of document.querySelectorAll('[data-valuation-basis]')) {
            const metric = company.metrics[node.dataset.valuationBasis];
            if (metric?.status !== 'AVAILABLE') {
                node.textContent = StockerboardData.reasonText(metric);
                continue;
            }
            node.textContent = [metric.price_as_of && `Price ${formatMarketDate(metric.price_as_of)}`,
                metric.financial_period_end && `Period ended ${formatMarketDate(metric.financial_period_end)}`,
                metric.period_basis && (metric.period_basis === 'TTM' ? 'TTM' : metric.period_basis === 'ANNUAL' ? 'Annual' : metric.period_basis === 'POINT_IN_TIME' ? 'Point-in-time' : metric.period_basis.toLowerCase()),
                metric.scope && metric.scope.toLowerCase()].filter(Boolean).join(' · ');
        }
        statuses.forEach(node => { node.textContent = `Valuation · ${formatMarketDate(company.valuation_date)}`; });

        // Compute derived Earnings Yield (1 ÷ P/E) when P/E is strictly positive
        const peMetric = company.metrics?.P_E;
        const eyVal = peMetric?.status === 'AVAILABLE' && Number.isFinite(peMetric.value) && peMetric.value > 0
            ? (100 / peMetric.value) : null;
        for (const eyNode of document.querySelectorAll('[data-earnings-yield]')) {
            eyNode.textContent = eyVal !== null ? `${eyVal.toLocaleString('en-IN', { maximumFractionDigits: 2 })}%` : '—';
        }
        for (const eyBasis of document.querySelectorAll('[data-earnings-yield-basis]')) {
            eyBasis.textContent = eyVal !== null ? `Derived from P/E (${formatMarketDate(peMetric.price_as_of || company.valuation_date)})` : 'Requires positive P/E';
        }

        // Group unavailable Valuation metrics cleanly below available cards
        const unavailStrip = document.getElementById('valUnavailableStrip');
        if (unavailStrip) {
            const labelMap = { EV_SALES: 'EV / Sales', EV_EBITDA: 'EV / EBITDA', DIVIDEND_YIELD: 'Dividend yield', FCF_YIELD: 'FCF yield', P_E: 'P/E', P_B: 'P/B' };
            const unavailChips = [];
            for (const [k, label] of Object.entries(labelMap)) {
                const m = company.metrics?.[k];
                const itemEl = document.querySelector(`[data-val-item="${k}"]`);
                if (m && m.status !== 'AVAILABLE') {
                    if (itemEl) itemEl.hidden = true;
                    const chip = document.createElement('span');
                    chip.className = 'val-unavail-chip';
                    chip.textContent = label;
                    chip.title = StockerboardData?.reasonText ? StockerboardData.reasonText(m) : (m.reason || 'Unavailable in this release');
                    unavailChips.push(chip);
                } else if (itemEl) {
                    itemEl.hidden = false;
                }
            }
            if (unavailChips.length) {
                unavailStrip.replaceChildren();
                const heading = document.createElement('strong');
                heading.textContent = 'Unavailable in this release:';
                unavailStrip.append(heading, ...unavailChips);
                unavailStrip.hidden = false;
            } else {
                unavailStrip.hidden = true;
            }
        }

        window.StockerboardCompanyValuation = {
            getMetrics: () => company.metrics || {},
            getSymbol: () => symbol,
        };
        window.StockerboardAnalytics?.track('company_opened', { symbol, entry_route: 'company' });
    } catch (error) {
        statuses.forEach(node => {
            node.replaceChildren(document.createTextNode('Certified valuation data is unavailable. '));
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.textContent = 'Retry Valuation';
            btn.className = 'fs-download';
            btn.onclick = () => loadCompanyValuation(symbol);
            node.appendChild(btn);
        });
    }
}

function formattedFilingAmount(cell) {
    return cell?.status === 'AVAILABLE' && Number.isFinite(cell.value)
        ? `₹${Math.round(cell.value / 1e7).toLocaleString('en-IN')}` : '—';
}

function groupFilings(doc) {
    if (typeof StockerboardData !== 'undefined' && StockerboardData.groupFilings) {
        return StockerboardData.groupFilings(doc);
    }
    if (typeof require !== 'undefined') return require('./research-data.js').groupFilings(doc);
    throw new Error('The filing reader is unavailable');
}

let filingsRequestToken = 0;
let filingsAbortController = null;
let allFilingGroups = [];

function renderFilingRows(tbody, groups) {
    tbody.replaceChildren();
    if (!groups.length) {
        const emptyRow = tbody.insertRow();
        const emptyCell = emptyRow.insertCell();
        emptyCell.colSpan = 5;
        emptyCell.textContent = 'No filings match the selected filters.';
        return;
    }
    for (const group of groups) {
        const row = tbody.insertRow();
        const periodCell = row.insertCell();
        periodCell.textContent = group.latestPeriodEnd || '—';
        if (group.isAmendmentCandidate) {
            const badge = document.createElement('span');
            badge.className = 'sb-badge-warn';
            badge.textContent = 'Revision';
            periodCell.appendChild(badge);
        }

        const coveredCell = row.insertCell();
        const summaryLine = document.createElement('div');
        const labels = [...new Set(group.periodsCovered.map(p => `${p.typeLabel} (${p.period_end})`))];
        summaryLine.textContent = labels.slice(0, 3).join(' · ') + (labels.length > 3 ? ` +${labels.length - 3} more` : '');
        coveredCell.appendChild(summaryLine);
        if (typeof window.StockerboardCompanyTabs?.openTab === 'function') {
            const jump = document.createElement('button');
            jump.type = 'button';
            jump.className = 'sb-filing-action';
            jump.textContent = 'View in Financials →';
            jump.onclick = () => window.StockerboardCompanyTabs.openTab('financials', {
                statement: group.primarySection,
                scope: group.primaryScope
            });
            coveredCell.appendChild(jump);
        }

        row.insertCell().textContent = group.scopes.join(', ') || '—';

        const statusCell = row.insertCell();
        const statusLabel = { AUDITED: 'Audited', UNAUDITED: 'Unaudited', LIMITED_REVIEW: 'Limited review' }[group.auditStatus] || 'Not stated';
        const statusBadge = document.createElement('span');
        statusBadge.className = 'sb-badge-status' + (group.auditStatus === 'AUDITED' ? ' is-audited' : '');
        statusBadge.textContent = statusLabel;
        statusCell.appendChild(statusBadge);

        const evidence = row.insertCell();
        const fpText = group.artifactSha256 ? `${group.artifactSha256.slice(0, 12)}…` : (group.filingIds[0] || group.key);
        const fpChip = document.createElement('button');
        fpChip.type = 'button';
        fpChip.className = 'sb-hash-chip';
        fpChip.title = group.artifactSha256 ? `Copy SHA-256: ${group.artifactSha256}` : fpText;
        fpChip.textContent = fpText + (group.artifactSha256 ? ' ⧉' : '');
        if (group.artifactSha256 && typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
            fpChip.onclick = async () => {
                try {
                    await navigator.clipboard.writeText(group.artifactSha256);
                    fpChip.textContent = 'Copied ✓';
                    setTimeout(() => { fpChip.textContent = `${group.artifactSha256.slice(0, 12)}… ⧉`; }, 1400);
                } catch (_) {}
            };
        }
        evidence.appendChild(fpChip);
        if (group.sourceUrls.length) {
            const link = document.createElement('a');
            link.href = group.sourceUrls[0];
            link.rel = 'noopener noreferrer';
            link.target = '_blank';
            link.textContent = 'Open source ↗';
            evidence.append(' ', link);
        }

        const details = document.createElement('details');
        details.className = 'sb-filing-details';
        const sum = document.createElement('summary');
        sum.textContent = `Provenance (${group.periodsCovered.length} periods` + (group.duplicateMirrorCount ? `, ${group.duplicateMirrorCount} mirror` : '') + ')';
        details.appendChild(sum);
        const meta = document.createElement('div');
        meta.className = 'sb-filing-meta';
        meta.textContent = [
            `Key: ${group.keyType}`,
            group.filingIds.length && `IDs: ${group.filingIds.join(', ')}`,
            group.sources.length && `Sources: ${group.sources.join(', ')}`,
            group.latestKnownAt && `Known: ${group.latestKnownAt}`,
            `Periods: ${group.periodsCovered.map(p => `${p.period_end} [${p.section}/${p.scope}]`).join('; ')}`
        ].filter(Boolean).join(' · ');
        details.appendChild(meta);
        evidence.appendChild(details);
    }
}

function wireFilingsFilters(tbody) {
    const bar = document.getElementById('filingsFilterBar');
    if (!bar || bar.dataset?.wired === '1') {
        if (bar) bar.hidden = allFilingGroups.length === 0;
        return;
    }
    if (bar.dataset) bar.dataset.wired = '1';
    bar.hidden = allFilingGroups.length === 0;
    let typeFilter = 'all';
    const scopeSel = document.getElementById('filingsScopeFilter');
    const auditSel = document.getElementById('filingsAuditFilter');
    const searchInp = document.getElementById('filingsSearchInput');
    const apply = () => {
        const sc = scopeSel?.value || 'all';
        const au = auditSel?.value || 'all';
        const q = (searchInp?.value || '').trim().toLowerCase();
        const filtered = allFilingGroups.filter(g => {
            if (typeFilter === 'annual' && !g.periodsCovered.some(p => /annual|balance|cash/i.test(p.section || p.typeLabel || ''))) return false;
            if (typeFilter === 'quarterly' && !g.periodsCovered.some(p => /quarter/i.test(p.section || p.typeLabel || ''))) return false;
            if (sc !== 'all' && !(g.scopes || []).includes(sc)) return false;
            if (au !== 'all' && g.auditStatus !== au) return false;
            if (q) {
                const hay = [g.latestPeriodEnd, ...(g.filingIds || []), g.artifactSha256 || '', ...(g.periodsCovered || []).map(p => `${p.period_end} ${p.typeLabel}`)].join(' ').toLowerCase();
                if (!hay.includes(q)) return false;
            }
            return true;
        });
        renderFilingRows(tbody, filtered);
    };
    bar.querySelectorAll?.('.sb-filter-chip').forEach(btn => {
        btn.addEventListener?.('click', () => {
            typeFilter = btn.dataset?.value || 'all';
            bar.querySelectorAll('.sb-filter-chip').forEach(b => b.setAttribute('aria-pressed', String(b === btn)));
            apply();
        });
    });
    scopeSel?.addEventListener?.('change', apply);
    auditSel?.addEventListener?.('change', apply);
    searchInp?.addEventListener?.('input', apply);
}

if (typeof window !== 'undefined') window.loadFilingsTable = async function(symbol, { refresh = false } = {}) {
    const status = document.getElementById('filingsTotalCount');
    const tbody = document.getElementById('filingsTableBody');
    const annualEl = document.getElementById('filingsAnnualPeriods');
    if (!tbody || !status) return;
    const token = ++filingsRequestToken;
    if (filingsAbortController) { try { filingsAbortController.abort(); } catch (_) {} }
    filingsAbortController = typeof AbortController !== 'undefined' ? new AbortController() : null;
    status.textContent = 'Loading…';
    try {
        const company = tbody.closest?.('[data-research-company]');
        const data = await (await StockerboardData.statements(symbol, {
            signal: filingsAbortController?.signal, refresh, expectedRelease: company?.dataset.statementRelease,
        })).json();
        if (token !== filingsRequestToken) return;
        const st = data.statements || {};
        const annualDates = [...new Set((st.annual_pnl || []).map(period => period.period_end))].sort().reverse();
        if (annualEl) annualEl.textContent = annualDates.join(', ') || '—';

        const groups = groupFilings(data);
        allFilingGroups = groups;
        const scoped = groups.filter(group => group.keyType !== 'unscoped_reference').length;
        status.textContent = groups.length
            ? `${scoped} verified${scoped < groups.length ? ` · ${groups.length - scoped} unconfirmed` : ''}`
            : 'No filings';
        window.StockerboardCompanyTabs?.setTabCount?.('filings', groups.length);
        renderFilingRows(tbody, groups);
        wireFilingsFilters(tbody);
    } catch (error) {
        if (error?.name === 'AbortError' || token !== filingsRequestToken) return;
        const releaseMismatch = /different releases|reload/i.test(error?.message || '');
        status.textContent = releaseMismatch ? error.message : 'Filing evidence is unavailable.';
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.textContent = releaseMismatch ? 'Reload page' : 'Retry Filings';
        retry.className = 'fs-download';
        retry.onclick = () => releaseMismatch ? window.location.reload() : window.loadFilingsTable(symbol, { refresh: true });
        tbody.replaceChildren();
        const rRow = tbody.insertRow();
        const rCell = rRow.insertCell();
        rCell.colSpan = 5;
        rCell.appendChild(retry);
    }
};

// Interactive Price History Chart
let allCandles = [];
let extendedCandles = null;
let extendedPriceBasis = null;
let extendedLoading = false;
let currentSymbol = null;
let currentTimeframe = '1Y';
let currentPlotCoords = [];
let chartAbortController = null;
let lwChart = null;
let lwShowSma50 = false;
let lwCleanup = null;

function activeSeries() {
    if ((currentTimeframe === '2Y' || currentTimeframe === '3Y' || currentTimeframe === 'ALL') && Array.isArray(extendedCandles) && extendedCandles.length > allCandles.length) {
        return extendedCandles;
    }
    return allCandles;
}

function sliceTimeframe(candles, tf) {
    if (!Array.isArray(candles)) return [];
    if (tf === '1M') return candles.slice(-22);
    if (tf === '3M') return candles.slice(-63);
    if (tf === '6M') return candles.slice(-126);
    if (tf === '1Y') return candles.slice(-252);
    if (tf === '2Y') return candles.slice(-504);
    if (tf === '3Y') return candles.slice(-756);
    return candles;
}

function updatePeriodDelta(candles, tf) {
    const pill = document.getElementById('companyPeriodDelta');
    if (!pill || !candles || candles.length < 2) return;
    const first = Number(candles[0].close);
    const last = Number(candles[candles.length - 1].close);
    if (!Number.isFinite(first) || !Number.isFinite(last) || first <= 0) return;
    const pct = ((last / first) - 1) * 100;
    pill.textContent = `${pct > 0 ? '+' : pct < 0 ? '−' : ''}${Math.abs(pct).toFixed(2)}% (${tf})`;
    pill.className = `price-delta-pill ${pct >= 0 ? 'is-pos' : 'is-neg'}`;
    pill.hidden = false;
}

function computeSma(candles, period = 50) {
    if (!Array.isArray(candles) || candles.length < period) return [];
    const out = [];
    let sum = 0;
    for (let i = 0; i < candles.length; i += 1) {
        sum += Number(candles[i].close);
        if (i >= period) sum -= Number(candles[i - period].close);
        if (i >= period - 1) out.push({ time: candles[i].time, value: Number((sum / period).toFixed(2)) });
    }
    return out;
}

function renderLightweightChart(tf) {
    const host = document.getElementById('lwChartBox');
    const svgBox = document.getElementById('chartBox');
    const smaBtn = document.getElementById('smaToggleBtn');
    const series = activeSeries();
    if (!host || typeof window === 'undefined' || !window.LightweightCharts || series.length < 2) return false;
    const sliced = sliceTimeframe(series, tf);
    if (sliced.length < 2) return false;
    if (lwCleanup) { try { lwCleanup(); } catch (_) {} lwCleanup = null; }
    host.hidden = false;
    if (svgBox) svgBox.hidden = true;
    if (smaBtn) { smaBtn.hidden = series.length < 50; smaBtn.setAttribute('aria-pressed', String(lwShowSma50)); }

    const theme = () => {
        const css = getComputedStyle(document.documentElement);
        return {
            layout: { background: { color: css.getPropertyValue('--surface').trim() || '#fff' }, textColor: css.getPropertyValue('--text-muted').trim() || '#64748B' },
            grid: { vertLines: { visible: false }, horzLines: { color: css.getPropertyValue('--border').trim() || '#E2E8F0' } },
            rightPriceScale: { borderColor: css.getPropertyValue('--border').trim() || '#E2E8F0' },
            timeScale: { borderColor: css.getPropertyValue('--border').trim() || '#E2E8F0' },
        };
    };
    const isUp = Number(sliced[sliced.length - 1].close) >= Number(sliced[0].close);
    const areaTheme = () => {
        const html = document.documentElement;
        const dark = html.dataset.theme === 'dark';
        const lineColor = dark
            ? getComputedStyle(html).getPropertyValue(isUp ? '--pos' : '--neg').trim() || (isUp ? '#65c99b' : '#ed8f82')
            : (isUp ? '#16a34a' : '#dc2626');
        const topColor = dark
            ? (isUp ? 'rgba(101,201,155,0.16)' : 'rgba(237,143,130,0.16)')
            : (isUp ? 'rgba(22,163,74,0.22)' : 'rgba(220,38,38,0.18)');
        return { lineColor, topColor };
    };
    lwChart = window.LightweightCharts.createChart(host, {
        ...theme(),
        width: host.clientWidth || 640,
        height: 270,
        localization: { priceFormatter: v => `₹${Number(v).toLocaleString('en-IN', { maximumFractionDigits: 2 })}` },
    });
    const area = lwChart.addAreaSeries({
        ...areaTheme(), lineWidth: 2,
        bottomColor: 'rgba(22,163,74,0)',
        priceLineVisible: true,
    });
    area.setData(sliced.map(c => ({ time: c.time, value: Number(c.close) })));
    if (lwShowSma50) {
        const fullSma = computeSma(series, 50);
        const minDate = sliced[0].time;
        const visSma = fullSma.filter(p => p.time >= minDate);
        if (visSma.length) {
            lwChart.addLineSeries({ color: '#d97706', lineWidth: 1.5, lineStyle: 2, title: 'SMA50', priceLineVisible: false }).setData(visSma);
        }
    }
    lwChart.timeScale().fitContent();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => { if (host.clientWidth && lwChart) lwChart.applyOptions({ width: host.clientWidth }); }) : null;
    const mo = typeof MutationObserver !== 'undefined' ? new MutationObserver(() => {
        if (lwChart) {
            lwChart.applyOptions(theme());
            area.applyOptions(areaTheme());
        }
    }) : null;
    ro?.observe(host);
    mo?.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    lwCleanup = () => { ro?.disconnect(); mo?.disconnect(); lwChart?.remove(); lwChart = null; };
    const footnote = document.getElementById('chartFootnote');
    const basisTag = series === extendedCandles
        ? (extendedPriceBasis === 'UNRESOLVED_CORPORATE_ACTION' ? ' · Raw (CA pending)' : ' · Silver extended')
        : '';
    if (footnote) footnote.textContent = `${sliced[0].time} to ${sliced.at(-1).time} · ${sliced.length} of ${series.length} published sessions${basisTag} · Daily EOD close`;
    updatePeriodDelta(sliced, tf);
    return true;
}

async function loadOverviewTrendBars(symbol) {
    const wrap = document.getElementById('perfTrendBars');
    if (!wrap || !window.StockerboardData?.statements) return;
    try {
        const company = wrap.closest?.('[data-research-company]');
        const doc = await (await StockerboardData.statements(symbol, { expectedRelease: company?.dataset?.statementRelease })).json();
        const scope = doc.default_scope || 'CONSOLIDATED';
        const annual = (doc.statements?.annual_pnl || [])
            .filter(p => p.scope === scope && p.metrics?.REVENUE_FROM_OPERATIONS?.status === 'AVAILABLE')
            .sort((a, b) => a.period_end.localeCompare(b.period_end))
            .slice(-5);
        if (annual.length < 2) return;
        const maxVal = Math.max(...annual.flatMap(p => [Math.abs(p.metrics.REVENUE_FROM_OPERATIONS?.value || 0), Math.abs(p.metrics.PROFIT_AFTER_TAX?.value || 0)]), 1);
        const head = document.createElement('div');
        head.className = 'perf-trend-head';
        head.append(document.createTextNode('Annual trend (₹ Cr)'));
        const leg = document.createElement('div');
        leg.className = 'perf-trend-legend';
        for (const [label, bg] of [['Revenue', 'color-mix(in srgb, var(--link-accent) 45%, transparent)'], ['PAT', 'var(--link-accent)']]) {
            const s = document.createElement('span');
            const dot = document.createElement('i');
            dot.className = 'perf-trend-dot';
            dot.style.background = bg;
            s.append(dot, document.createTextNode(label));
            leg.append(s);
        }
        head.append(leg);
        const grid = document.createElement('div');
        grid.className = 'perf-trend-bars';
        for (const p of annual) {
            const rev = p.metrics.REVENUE_FROM_OPERATIONS?.value || 0;
            const pat = p.metrics.PROFIT_AFTER_TAX?.value || 0;
            const grp = document.createElement('div');
            grp.className = 'perf-bar-group';
            grp.title = `${p.period_end}: Revenue ₹${Math.round(rev / 1e7).toLocaleString('en-IN')} Cr · PAT ₹${Math.round(pat / 1e7).toLocaleString('en-IN')} Cr`;
            const pair = document.createElement('div');
            pair.className = 'perf-bar-pair';
            const bRev = document.createElement('div');
            bRev.className = 'perf-bar perf-bar--rev';
            bRev.style.height = `${Math.max(4, Math.round((Math.abs(rev) / maxVal) * 100))}%`;
            const bPat = document.createElement('div');
            bPat.className = 'perf-bar perf-bar--pat';
            bPat.style.height = `${Math.max(4, Math.round((Math.abs(pat) / maxVal) * 100))}%`;
            pair.append(bRev, bPat);
            const lbl = document.createElement('span');
            lbl.className = 'perf-bar-lbl';
            lbl.textContent = `FY${p.period_end.slice(2, 4)}`;
            grp.append(pair, lbl);
            grid.append(grp);
        }
        wrap.replaceChildren(head, grid);
        wrap.hidden = false;
    } catch (_) {}
}

async function loadPriceHistory(symbol, { refresh = false } = {}) {
    if (symbol !== currentSymbol || refresh) {
        extendedCandles = null;
        extendedPriceBasis = null;
        extendedLoading = false;
    }
    currentSymbol = symbol;
    if (chartAbortController) { try { chartAbortController.abort(); } catch (_) {} }
    chartAbortController = typeof AbortController !== 'undefined' ? new AbortController() : null;
    try {
        const expectedDate = document.getElementById('companyMarketDate').dataset.asOf;
        const data = await StockerboardData.priceHistory(symbol, expectedDate, { signal: chartAbortController?.signal, refresh });
        if (data.candles && data.candles.length > 1) {
            const quote = document.getElementById('companyMarketPrice')?.textContent?.replace(/[₹,\s]/g, '');
            if (quote && Number.isFinite(Number(quote)) && Math.abs(data.candles.at(-1).close - Number(quote)) > 0.011) {
                const error = new Error('The chart and the selected company quote differ. Reload the company page.');
                error.code = 'QUOTE_MISMATCH';
                throw error;
            }
            allCandles = data.candles;
            const minCount = { '1M': 2, '3M': 23, '6M': 64, '1Y': 127, '2Y': 127, '3Y': 253, ALL: 2 };
            document.querySelectorAll('.time-btn').forEach(b => {
                const tf = b.textContent.trim();
                b.disabled = allCandles.length < (minCount[tf] || 2);
            });
            if (!renderLightweightChart(currentTimeframe)) renderChart(currentTimeframe);
        } else {
            const note = document.getElementById('chartFootnote');
            if (note) note.textContent = data.history_error || 'Insufficient published price history for chart.';
            document.querySelectorAll('.time-btn').forEach(b => b.disabled = true);
        }
    } catch (error) {
        if (error?.name === 'AbortError') return;
        const note = document.getElementById('chartFootnote');
        if (note) {
            const mismatch = error?.code === 'QUOTE_MISMATCH' || /does not match/i.test(error?.message || '');
            note.replaceChildren(document.createTextNode(
                mismatch ? error.message + ' ' : 'Certified price history is unavailable. ',
            ));
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.textContent = mismatch ? 'Reload page' : 'Retry Chart';
            btn.className = 'fs-download';
            btn.onclick = () => mismatch ? window.location.reload() : loadPriceHistory(symbol, { refresh: true });
            note.appendChild(btn);
        }
        document.querySelectorAll('.time-btn').forEach(button => { button.disabled = true; });
    }
}

if (typeof module !== 'undefined') module.exports = { groupFilings, formattedFilingAmount };

async function loadExtendedPriceHistory(symbol) {
    if (extendedLoading || !symbol || !window.StockerboardData?.priceHistoryExtended) return;
    extendedLoading = true;
    const note = document.getElementById('chartFootnote');
    const controller = chartAbortController;
    let unavailable = false;
    if (note) note.textContent = 'Loading longer price history…';
    try {
        const expectedDate = document.getElementById('companyMarketDate')?.dataset?.asOf || null;
        const ext = await StockerboardData.priceHistoryExtended(symbol, expectedDate, {signal:controller?.signal});
        if (controller !== chartAbortController || symbol !== currentSymbol) return;
        if (!ext?.candles?.length || !allCandles.length ||
            ext.candles.at(-1).time !== allCandles.at(-1).time ||
            Math.abs(ext.candles.at(-1).close - allCandles.at(-1).close) > 0.011)
            throw Error('Extended history does not match the published close');
        if (ext?.candles && ext.candles.length > allCandles.length) {
            extendedCandles = ext.candles;
            extendedPriceBasis = ext.price_basis || null;
        } else unavailable = true;
    } catch (_) {
        unavailable = true;
    } finally {
        if (controller === chartAbortController && symbol === currentSymbol) {
            extendedLoading = false;
            if (unavailable && ['2Y','3Y','ALL'].includes(currentTimeframe)) {
                setTimeframe('1Y');
                if (note) note.textContent = 'Longer history unavailable. ' + note.textContent;
            } else if (!renderLightweightChart(currentTimeframe)) renderChart(currentTimeframe);
        }
    }
}

function setTimeframe(tf) {
    currentTimeframe = tf;
    document.querySelectorAll('.time-btn').forEach(button => {
        const selected = button.textContent.trim() === tf;
        button.classList.toggle('active', selected);
        button.setAttribute('aria-pressed', String(selected));
    });
    if ((tf === '2Y' || tf === '3Y' || tf === 'ALL') && !extendedCandles && !extendedLoading && currentSymbol && window.StockerboardData?.priceHistoryExtended) {
        loadExtendedPriceHistory(currentSymbol);
        return;
    }
    if (!renderLightweightChart(tf)) renderChart(tf);
}

function renderChart(tf) {
    const series = activeSeries();
    if (!series || series.length < 2) return;
    const svg = document.getElementById('chartSvg');
    const { clientWidth: width, clientHeight: height } = svg;
    if (!width || !height) return;
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    let candles = sliceTimeframe(series, tf);
    if (candles.length < 2) candles = series.slice(-22);
    updatePeriodDelta(candles, tf);

    const startX = 70, plotWidth = width - startX - 12, topY = 20, baselineY = height - 30;
    const plotHeight = baselineY - topY;
    const closes = candles.map(c => c.close);
    const minP = Math.min(...closes), maxP = Math.max(...closes);
    const span = maxP - minP || 10;
    const pad = span * 0.08;
    const rawMin = Math.max(0, minP - pad), rawMax = maxP + pad;
    const rawStep = (rawMax - rawMin) / 3;
    const mag = Math.pow(10, Math.floor(Math.log10(rawStep)));
    const relStep = rawStep / mag;
    let niceStep = mag;
    if (relStep < 1.5) niceStep = 1 * mag;
    else if (relStep < 3.5) niceStep = 2 * mag;
    else if (relStep < 7.5) niceStep = 5 * mag;
    else niceStep = 10 * mag;

    const yMin = Math.floor(rawMin / niceStep) * niceStep;
    let yMax = yMin + 3 * niceStep;
    if (yMax < maxP) yMax += niceStep;

    const yTicks = Array.from({length: Math.round((yMax-yMin)/niceStep)+1}, (_,i) => yMax-i*niceStep);
    const gridG = document.getElementById('chartGrid');
    if (gridG) {
        gridG.innerHTML = '';
        yTicks.forEach(tickVal => {
            const yPos = topY + ((yMax - tickVal) / (yMax - yMin)) * plotHeight;
            const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
            line.setAttribute('x1', startX); line.setAttribute('y1', yPos); line.setAttribute('x2', width); line.setAttribute('y2', yPos);
            line.setAttribute('stroke', 'var(--border)'); line.setAttribute('stroke-width', '1');
            gridG.appendChild(line);
            const txt = document.createElementNS('http://www.w3.org/2000/svg', 'text');
            txt.setAttribute('x', '8'); txt.setAttribute('y', yPos + 4); txt.setAttribute('fill', 'var(--text-muted)');
            txt.setAttribute('font-size', '11'); txt.setAttribute('font-family', 'var(--font)');
            txt.textContent = '₹' + tickVal.toLocaleString('en-IN', { maximumFractionDigits: 2 });
            gridG.appendChild(txt);
        });
    }

    currentPlotCoords = [];
    const pts = [];
    const count = candles.length;
    const footnote = document.getElementById('chartFootnote');
    const basisTag = series === extendedCandles
        ? (extendedPriceBasis === 'UNRESOLVED_CORPORATE_ACTION' ? ' · Raw (CA pending)' : ' · Silver extended')
        : '';
    if (footnote) footnote.textContent = `${candles[0].time} to ${candles.at(-1).time} · ${count} of ${series.length} published sessions${basisTag} · Daily EOD close`;

    candles.forEach((c, i) => {
        const x = startX + (i / (count - 1)) * plotWidth;
        const y = topY + ((yMax - c.close) / (yMax - yMin)) * plotHeight;
        pts.push(`${x.toFixed(1)},${y.toFixed(1)}`);
        currentPlotCoords.push({ x, y, price: c.close, time: c.time });
    });

    const lineD = 'M ' + pts.join(' L ');
    const areaD = lineD + ` L ${(startX + plotWidth).toFixed(1)},${baselineY} L ${startX},${baselineY} Z`;
    const cl = document.getElementById('chartLine'); if (cl) cl.setAttribute('d', lineD);
    const ca = document.getElementById('chartArea'); if (ca) ca.setAttribute('d', areaD);

    const xG = document.getElementById('chartXAxis');
    if (xG) {
        xG.innerHTML = '';
        const ticks = width < 500 ? 3 : 5;
        const dateIndices = [...new Set(Array.from({length: ticks}, (_, i) => Math.round(i * (count - 1) / (ticks - 1))))];
        const dateFormat = tf === '1M' ? {month:'short',day:'numeric'} : {month:'short',year:'numeric'};
        dateIndices.forEach((cIdx, i) => {
            const c = candles[cIdx]; if (!c) return;
            const x = startX + (cIdx / (count - 1)) * plotWidth;
            const dObj = new Date(c.time);
            const label = dObj.toLocaleDateString('en-IN', dateFormat);
            const txt = document.createElementNS('http://www.w3.org/2000/svg', 'text');
            txt.setAttribute('x', x); txt.setAttribute('y', baselineY + 16);
            txt.setAttribute('text-anchor', i === 0 ? 'start' : i === dateIndices.length - 1 ? 'end' : 'middle');
            txt.setAttribute('fill', 'var(--text-muted)'); txt.setAttribute('font-size', '11'); txt.setAttribute('font-family', 'var(--font)');
            txt.textContent = label;
            xG.appendChild(txt);
        });
    }

    initChartHover(svg, startX, startX + plotWidth);
}

function initChartHover(svg, minX, maxX) {
    const box = document.getElementById('chartBox');
    const tooltip = document.getElementById('chartTooltip');
    const hoverLine = document.getElementById('hoverLine');
    const hoverPin = document.getElementById('hoverPin');
    if (!box || !tooltip || !hoverLine || !hoverPin) return;
    box.tabIndex = 0;
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', 'Price chart. Tap a point or use the arrow keys to inspect closes. Home and End jump to the first and last close.');
    if (document.getElementById('chartFootnote')) box.setAttribute('aria-describedby', 'chartFootnote');
    let live = document.getElementById('chartKeyboardStatus');
    if (!live) {
        live = document.createElement('span');
        live.id = 'chartKeyboardStatus';
        live.className = 'chart-keyboard-status';
        live.setAttribute('role', 'status');
        box.after(live);
    }
    let pointIndex = currentPlotCoords.length - 1;

    const hidePoint = () => {
        tooltip.style.display = 'none';
        hoverLine.setAttribute('opacity', '0');
        hoverPin.setAttribute('opacity', '0');
    };
    const showPoint = (index, announce = false) => {
        const closest = currentPlotCoords[index];
        if (!closest) return;
        pointIndex = index;
        hoverLine.setAttribute('x1', closest.x);
        hoverLine.setAttribute('x2', closest.x);
        hoverLine.setAttribute('opacity', '1');
        hoverPin.setAttribute('cx', closest.x);
        hoverPin.setAttribute('cy', closest.y);
        hoverPin.setAttribute('opacity', '1');

        const dObj = new Date(closest.time);
        const dateStr = dObj.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
        const price = closest.price.toLocaleString('en-IN', {minimumFractionDigits: 2, maximumFractionDigits: 2});
        tooltip.textContent = `₹${price} · ${dateStr}`;
        if (announce) live.textContent = `Closing price ₹${price} on ${dateStr}`;
        tooltip.style.display = 'block';
        const width = svg.getBoundingClientRect().width;
        const boxX = (closest.x / svg.viewBox.baseVal.width) * width;
        tooltip.style.left = Math.max(4, Math.min(boxX + 10, width - tooltip.offsetWidth - 4)) + 'px';
        tooltip.style.top = '12px';
    };
    const inspectPointer = (event, announce = false) => {
        const rect = svg.getBoundingClientRect();
        const x = ((event.clientX - rect.left) / rect.width) * svg.viewBox.baseVal.width;
        if (x < minX || x > maxX) return hidePoint();
        let best = 0;
        for (let i = 1; i < currentPlotCoords.length; i++) {
            if (Math.abs(currentPlotCoords[i].x - x) < Math.abs(currentPlotCoords[best].x - x)) best = i;
        }
        showPoint(best, announce);
    };
    box.onpointermove = event => inspectPointer(event, false);
    box.onpointerdown = event => inspectPointer(event, event.pointerType === 'touch');
    box.onpointerleave = event => {
        if (event.pointerType !== 'touch') hidePoint();
    };
    box.onpointercancel = hidePoint;
    box.onblur = hidePoint;
    box.onkeydown = (event) => {
        const last = currentPlotCoords.length - 1;
        if (last < 0) return;
        const next = {ArrowLeft: pointIndex - 1, ArrowRight: pointIndex + 1, Home: 0, End: last}[event.key];
        if (next === undefined) return;
        event.preventDefault();
        showPoint(Math.max(0, Math.min(next, last)), true);
    };
    hidePoint();
}

async function mountCorporateActions(container, symbol) {
    if (!container || !window.StockerboardData?.corporateActions) return;
    const statusEl = container.querySelector('[data-ca-status]');
    const listEl = container.querySelector('[data-ca-list]');
    const noteEl = container.querySelector('[data-ca-note]');
    if (!statusEl || !listEl) return;
    try {
        const res = await StockerboardData.corporateActions(symbol);
        const items = Array.isArray(res?.items) ? res.items : [];
        if (noteEl && res?.coverage_note) noteEl.textContent = res.coverage_note;
        if (!items.length) {
            statusEl.textContent = `No retained corporate actions in the NSE PR window${res?.latest_ex_date ? ` through ${formatMarketDate(res.latest_ex_date)}` : ''}.`;
            listEl.replaceChildren();
            return;
        }
        statusEl.textContent = `${items.length} retained event${items.length === 1 ? '' : 's'}${res?.latest_ex_date ? ` · Window through ${formatMarketDate(res.latest_ex_date)}` : ''}`;
        const frag = document.createDocumentFragment();
        for (const item of items.slice(0, 12)) {
            const row = document.createElement('div');
            row.className = 'ca-row';
            const top = document.createElement('div');
            top.className = 'ca-row-top';
            const badge = document.createElement('span');
            const kind = String(item.action_type || 'ACTION').toUpperCase();
            badge.className = `ca-badge ca-badge--${kind === 'DIVIDEND' ? 'div' : (kind === 'SPLIT' || kind === 'BONUS') ? 'cap' : 'other'}`;
            badge.textContent = kind;
            const ex = document.createElement('span');
            ex.className = 'ca-date';
            ex.textContent = item.ex_date ? `Ex: ${formatMarketDate(item.ex_date)}` : 'Ex: —';
            top.append(badge, ex);
            const desc = document.createElement('div');
            desc.className = 'ca-purpose';
            desc.textContent = item.raw_purpose || '—';
            const meta = document.createElement('div');
            meta.className = 'ca-meta';
            meta.textContent = [item.record_date ? `Record: ${formatMarketDate(item.record_date)}` : null, item.provider || 'NSE_PR'].filter(Boolean).join(' · ');
            row.append(top, desc, meta);
            frag.append(row);
        }
        listEl.replaceChildren(frag);
    } catch (_) {
        statusEl.textContent = 'Corporate actions history could not load.';
    }
}

if (typeof document !== 'undefined') document.addEventListener('DOMContentLoaded', () => {
    const companyEl = document.querySelector('[data-research-company]');
    const symbol = companyEl?.dataset?.symbol;
    if (!symbol) return;
    currentSymbol = symbol;
    mountCompanyOwnership(companyEl.querySelector('[data-company-ownership]'), symbol);
    mountCorporateActions(companyEl.querySelector('[data-corporate-actions]'), symbol);
    let priceHistoryRequested = false;
    const chartBox = document.getElementById('chartBox');
    if (chartBox && typeof ResizeObserver !== 'undefined') {
        new ResizeObserver(([entry]) => {
            if (!entry.contentRect.width) return;
            if (!priceHistoryRequested) {
                priceHistoryRequested = true;
                loadPriceHistory(symbol);
            } else {
                renderChart(currentTimeframe);
            }
        }).observe(chartBox);
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('orientationchange', () => {
            if (typeof requestAnimationFrame === 'function') {
                requestAnimationFrame(() => renderChart(currentTimeframe));
            } else {
                renderChart(currentTimeframe);
            }
        });
    }
    const smaBtn = document.getElementById('smaToggleBtn');
    if (smaBtn) {
        smaBtn.addEventListener?.('click', () => {
            lwShowSma50 = !lwShowSma50;
            renderLightweightChart(currentTimeframe);
        });
    }
    loadCompanyValuation(symbol);
    loadOverviewTrendBars(symbol);
});
