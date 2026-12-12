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
        statuses.forEach(node => { node.textContent = `Valuation release · ${formatMarketDate(company.valuation_date)}`; });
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

if (typeof window !== 'undefined') window.loadFilingsTable = async function(symbol, { refresh = false } = {}) {
    const status = document.getElementById('filingsTotalCount');
    const tbody = document.getElementById('filingsTableBody');
    const annualEl = document.getElementById('filingsAnnualPeriods');
    if (!tbody || !status) return;
    const token = ++filingsRequestToken;
    if (filingsAbortController) { try { filingsAbortController.abort(); } catch (_) {} }
    filingsAbortController = typeof AbortController !== 'undefined' ? new AbortController() : null;
    status.textContent = 'Loading verified filings…';
    try {
        const company = tbody.closest?.('[data-research-company]');
        const data = await (await StockerboardData.statements(symbol, {
            signal: filingsAbortController?.signal, refresh, expectedRelease: company?.dataset.statementRelease,
        })).json();
        if (token !== filingsRequestToken) return;
        tbody.replaceChildren();
        const st = data.statements || {};
        const annualDates = [...new Set((st.annual_pnl || []).map(period => period.period_end))].sort().reverse();
        if (annualEl) annualEl.textContent = annualDates.join(', ') || '—';

        const groups = groupFilings(data);
        const scoped = groups.filter(group => group.keyType !== 'unscoped_reference').length;
        status.textContent = groups.length
            ? `${scoped} verified filing documents${scoped < groups.length ? ` · ${groups.length - scoped} unconfirmed references` : ''}`
            : 'No filing evidence available';

        for (const group of groups) {
            const row = tbody.insertRow();
            const periodCell = row.insertCell();
            periodCell.textContent = group.latestPeriodEnd || '—';
            if (group.isAmendmentCandidate) {
                const badge = document.createElement('span');
                badge.textContent = 'Revision / distinct hash';
                badge.style.cssText = 'display:inline-block;margin-left:6px;padding:1px 6px;border-radius:4px;font-size:0.72rem;background:#fef3c7;color:#92400e;';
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
                jump.textContent = 'View in Financials →';
                jump.style.cssText = 'margin-top:4px;background:none;border:none;padding:8px 0;min-height:44px;display:inline-flex;align-items:center;color:var(--accent);font-size:0.78rem;cursor:pointer;font-weight:600;';
                jump.onclick = () => window.StockerboardCompanyTabs.openTab('financials', {
                    statement: group.primarySection,
                    scope: group.primaryScope
                });
                coveredCell.appendChild(jump);
            }

            row.insertCell().textContent = group.scopes.join(', ') || '—';
            row.insertCell().textContent = { AUDITED: 'Audited', UNAUDITED: 'Unaudited', LIMITED_REVIEW: 'Limited review' }[group.auditStatus] || 'Not stated';

            const evidence = row.insertCell();
            if (group.artifactSha256) {
                const code = document.createElement('code');
                code.title = group.artifactSha256;
                code.textContent = `${group.artifactSha256.slice(0, 12)}…`;
                evidence.appendChild(code);
            } else {
                const code = document.createElement('code');
                code.textContent = group.filingIds[0] || group.key;
                evidence.appendChild(code);
            }
            if (group.sourceUrls.length) {
                const link = document.createElement('a');
                link.href = group.sourceUrls[0];
                link.rel = 'noopener noreferrer';
                link.target = '_blank';
                link.textContent = 'Open source';
                evidence.append(' ', link);
            }

            const details = document.createElement('details');
            details.style.marginTop = '4px';
            const sum = document.createElement('summary');
            sum.textContent = `Provenance (${group.periodsCovered.length} covered periods` + (group.duplicateMirrorCount ? `, ${group.duplicateMirrorCount} mirror entries` : '') + ')';
            sum.style.cssText = 'cursor:pointer;font-size:0.75rem;color:var(--text-muted);min-height:44px;display:inline-flex;align-items:center;';
            details.appendChild(sum);
            const meta = document.createElement('div');
            meta.style.cssText = 'font-size:0.75rem;color:var(--text-muted);margin-top:4px;';
            meta.textContent = [
                `Key basis: ${group.keyType}`,
                group.filingIds.length && `Filing IDs: ${group.filingIds.join(', ')}`,
                group.sources.length && `Sources: ${group.sources.join(', ')}`,
                group.latestKnownAt && `Known at: ${group.latestKnownAt}`,
                `Periods: ${group.periodsCovered.map(p => `${p.period_end} [${p.section}/${p.scope}]`).join('; ')}`
            ].filter(Boolean).join(' · ');
            details.appendChild(meta);
            evidence.appendChild(details);
        }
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
let currentTimeframe = '1Y';
let currentPlotCoords = [];
let chartAbortController = null;

async function loadPriceHistory(symbol, { refresh = false } = {}) {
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
            document.querySelectorAll('.time-btn').forEach(b => b.disabled = false);
            renderChart(currentTimeframe);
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

function setTimeframe(tf) {
    currentTimeframe = tf;
    document.querySelectorAll('.time-btn').forEach(button => {
        const selected = button.textContent.trim() === tf;
        button.classList.toggle('active', selected);
        button.setAttribute('aria-pressed', String(selected));
    });
    renderChart(tf);
}

function renderChart(tf) {
    if (!allCandles || allCandles.length < 2) return;
    const svg = document.getElementById('chartSvg');
    const { clientWidth: width, clientHeight: height } = svg;
    if (!width || !height) return;
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    let candles = allCandles;
    if (tf === '1M') candles = allCandles.slice(-22);
    else if (tf === '6M') candles = allCandles.slice(-126);
    else if (tf === '1Y') candles = allCandles.slice(-252);
    if (candles.length < 2) candles = allCandles.slice(-22);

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
    if (footnote) footnote.textContent = `${candles[0].time} to ${candles.at(-1).time} · ${count} of ${allCandles.length} published sessions · Daily EOD close`;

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

if (typeof document !== 'undefined') document.addEventListener('DOMContentLoaded', () => {
    const companyEl = document.querySelector('[data-research-company]');
    const symbol = companyEl?.dataset?.symbol;
    if (!symbol) return;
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
    loadCompanyValuation(symbol);
});
