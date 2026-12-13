/* Stockerboard Technicals & Risk workbench + Cash Position Simulator.
   Runs deterministic EOD market derivations from certified candles and safe position sizing.
   Never invents missing ratios, stock targets, or unverified pivot/stop scenarios. */
(function (root, factory) {
    const api = factory(root);
    if (typeof module === 'object' && module.exports) {
        module.exports = api;
    }
    if (root) {
        root.StockerboardTechnicalsRisk = api;
    }
}(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
    'use strict';

    const ANALYZER_VERSION = 'TR_ANALYZER_V1';
    const RISK_PRESETS = Object.freeze([0.5, 1, 2]);
    const MAX_INPUT_VALUE = 1e11;
    const TWO_DECIMAL_PATTERN = /^\d+(?:\.\d{1,2})?$/;

    function parseFiniteNumber(value) {
        if (value === null || value === undefined || typeof value === 'boolean' || value === '') return null;
        if (typeof value === 'number') return Number.isFinite(value) ? value : null;
        const text = String(value).trim();
        if (!text || /^(?:n\/?a|na|null|undefined|—|-|--)$/i.test(text)) return null;
        const cleaned = text.replace(/[₹,\s]/g, '').replace(/(?:%|x|×)$/i, '');
        if (!cleaned) return null;
        const n = Number(cleaned);
        return Number.isFinite(n) ? n : null;
    }

    function formatInr(value, digits = 2, fallback = '—') {
        const n = parseFiniteNumber(value);
        if (n === null) return fallback;
        const abs = Math.abs(n).toLocaleString('en-IN', {
            minimumFractionDigits: digits,
            maximumFractionDigits: digits,
        });
        return `${n < 0 ? '−' : ''}₹${abs}`;
    }

    function formatSignedPct(value, digits = 2, fallback = '—') {
        const n = parseFiniteNumber(value);
        if (n === null) return fallback;
        const fixed = Math.abs(n).toFixed(digits);
        return `${n > 0 ? '+' : (n < 0 ? '−' : '')}${fixed}%`;
    }

    function formatPlainPct(value, digits = 2, fallback = '—') {
        const n = parseFiniteNumber(value);
        if (n === null) return fallback;
        return `${n.toFixed(digits)}%`;
    }

    function formatShares(value, fallback = '—') {
        const n = parseFiniteNumber(value);
        if (n === null) return fallback;
        return Math.round(n).toLocaleString('en-IN');
    }

    function sanitizeRiskPreset(value) {
        const parsed = Number(value);
        return RISK_PRESETS.includes(parsed) ? parsed : 1;
    }

    function readRiskPreset() {
        const pro = root?.StockerboardPro;
        if (pro && typeof pro.readPrefs === 'function') {
            return sanitizeRiskPreset(pro.readPrefs().riskPreset);
        }
        return 1;
    }

    function writeRiskPreset(preset) {
        const validPreset = sanitizeRiskPreset(preset);
        const pro = root?.StockerboardPro;
        if (pro && typeof pro.writePrefs === 'function') {
            pro.writePrefs({ riskPreset: validPreset });
        }
        return validPreset;
    }

    function readCashPrefs() {
        const pro = root?.StockerboardPro;
        if (pro && typeof pro.readPrefs === 'function') {
            const prefs = pro.readPrefs();
            const rememberCash = Boolean(prefs?.rememberCash);
            if (!rememberCash) return { rememberCash: false, savedCash: null };
            const check = validatePositiveInrInput(prefs?.savedCash ?? '', 'Saved cash');
            return {
                rememberCash: true,
                savedCash: check.ok ? String(prefs.savedCash).trim().replace(/[₹,\s]/g, '') : null,
            };
        }
        return { rememberCash: false, savedCash: null };
    }

    function writeCashPrefs(rememberCash, cashText) {
        const remember = Boolean(rememberCash);
        let savedCash = null;
        if (remember && cashText !== null && cashText !== undefined) {
            const check = validatePositiveInrInput(cashText, 'Saved cash');
            if (check.ok) {
                savedCash = String(cashText).trim().replace(/[₹,\s]/g, '');
            }
        }
        const pro = root?.StockerboardPro;
        if (pro && typeof pro.writePrefs === 'function') {
            pro.writePrefs({ rememberCash: remember, savedCash });
        }
        return { rememberCash: remember, savedCash };
    }

    function formatRoundedInrText(value) {
        if (!Number.isFinite(value) || value <= 0) return null;
        const rounded = Math.round(value * 100) / 100;
        if (!Number.isFinite(rounded) || rounded <= 0 || rounded > MAX_INPUT_VALUE) return null;
        return rounded.toFixed(2);
    }

    function computeRMultipleTargets(entry, lossPerShare, shares = 0) {
        if (!Number.isFinite(entry) || entry <= 0 || !Number.isFinite(lossPerShare) || lossPerShare <= 0) {
            return [];
        }
        const entryP = BigInt(Math.round(entry * 100));
        const lossP = BigInt(Math.round(lossPerShare * 100));
        if (entryP <= 0n || lossP <= 0n) return [];
        const safeShares = Number.isInteger(shares) && shares >= 0 ? BigInt(shares) : 0n;
        return [1, 2, 3].map(multiple => {
            const multB = BigInt(multiple);
            const targetP = entryP + (lossP * multB);
            const gainP = safeShares * lossP * multB;
            return {
                multiple,
                label: `+${multiple}R`,
                price: Number(targetP) / 100,
                scenarioGain: Number(gainP) / 100,
            };
        });
    }

    function deriveStopReferencePrice(basePrice, opts) {
        if (!Number.isFinite(basePrice) || basePrice <= 0) return null;
        let rawStop = null;
        if (opts?.kind === 'pct') {
            const frac = Number(opts.fraction);
            if (!Number.isFinite(frac) || frac <= 0 || frac >= 1) return null;
            rawStop = basePrice * (1 - frac);
        } else if (opts?.kind === 'atr') {
            const mult = Number(opts.multiple);
            const atr = Number(opts.atr);
            if (!Number.isFinite(mult) || mult <= 0 || !Number.isFinite(atr) || atr <= 0) return null;
            rawStop = basePrice - (mult * atr);
        }
        const text = formatRoundedInrText(rawStop);
        if (!text) return null;
        const numeric = Number(text);
        const roundedBaseText = formatRoundedInrText(basePrice);
        const roundedBase = roundedBaseText !== null ? Number(roundedBaseText) : basePrice;
        if (!Number.isFinite(numeric) || numeric <= 0 || numeric >= roundedBase) return null;
        return { text, value: numeric };
    }

    function computeScenarioReferenceLevels(stock, analysis, enteredEntryText) {
        const closeNum = parseFiniteNumber(stock?.cmp ?? stock?.price?.close);
        const closeText = formatRoundedInrText(closeNum);
        const validClose = closeText !== null ? Number(closeText) : null;

        const entryPlaceholder = validClose !== null
            ? `e.g. ₹${validClose.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} (EOD close)`
            : 'Enter entry';

        const entryChips = [];
        if (closeText !== null && validClose !== null) {
            entryChips.push({
                key: 'eod_close',
                label: 'EOD close',
                text: closeText,
                value: validClose,
                basisNote: stock?.price_as_of ? `EOD close (${stock.price_as_of})` : 'Latest EOD close',
            });
        }
        const fullYear = stock?.price_range_meta?.coverage === 'FULL_YEAR';
        const high52wNum = fullYear ? parseFiniteNumber(stock?.high_52w) : null;
        const high52wText = formatRoundedInrText(high52wNum);
        if (high52wText !== null) {
            entryChips.push({
                key: 'high_52w',
                label: '52W high',
                text: high52wText,
                value: Number(high52wText),
                basisNote: '52-week high reference',
            });
        }

        const parsedEntered = enteredEntryText
            ? validatePositiveInrInput(enteredEntryText, 'Entry price')
            : { ok: false, value: null };
        const hasValidEntered = Boolean(parsedEntered.ok && parsedEntered.value > 0);
        const basePrice = hasValidEntered ? parsedEntered.value : validClose;
        const baseSource = hasValidEntered ? 'entered_entry' : (validClose !== null ? 'eod_close' : null);
        const baseFillEntryText = (!hasValidEntered && closeText !== null) ? closeText : null;

        const stopChips = [];
        if (basePrice !== null && basePrice > 0) {
            const pct5 = deriveStopReferencePrice(basePrice, { kind: 'pct', fraction: 0.05 });
            if (pct5) {
                stopChips.push({
                    key: 'pct_5',
                    label: '−5%',
                    text: pct5.text,
                    value: pct5.value,
                    baseFillEntryText,
                });
            }
            const atr14 = analysis?.atr14;
            if (atr14?.status === 'AVAILABLE' && Number.isFinite(atr14.atr) && atr14.atr > 0) {
                for (const mult of [1, 2]) {
                    const derived = deriveStopReferencePrice(basePrice, {
                        kind: 'atr',
                        multiple: mult,
                        atr: atr14.atr,
                    });
                    if (derived) {
                        stopChips.push({
                            key: `atr_${mult}`,
                            label: `−${mult}× ATR`,
                            text: derived.text,
                            value: derived.value,
                            baseFillEntryText,
                        });
                    }
                }
            }
        }

        return {
            entryPlaceholder,
            baseSource,
            entryChips,
            stopChips,
        };
    }

    function validatePositiveInrInput(rawText, label) {
        const trimmed = String(rawText ?? '').trim().replace(/[₹,\s]/g, '');
        if (!trimmed) return { ok: false, empty: true, error: null, value: null };
        if (trimmed.startsWith('-')) return { ok: false, empty: false, error: `${label} must be greater than zero.`, value: null };
        if (!TWO_DECIMAL_PATTERN.test(trimmed)) {
            return { ok: false, empty: false, error: `${label} accepts valid positive numbers with up to 2 decimals.`, value: null };
        }
        const value = Number(trimmed);
        if (!Number.isFinite(value) || value <= 0) {
            return { ok: false, empty: false, error: `${label} must be greater than zero.`, value: null };
        }
        if (value > MAX_INPUT_VALUE) {
            return { ok: false, empty: false, error: `${label} exceeds supported INR magnitude.`, value: null };
        }
        return { ok: true, empty: false, error: null, value };
    }

    function fallbackCashPosition(capital, riskPercent, entry, stop) {
        const capP = BigInt(Math.round(capital * 100));
        const entryP = BigInt(Math.round(entry * 100));
        const stopP = BigInt(Math.round(stop * 100));
        const lossP = entryP - stopP;
        if (capP <= 0n || entryP <= 0n || stopP <= 0n || lossP <= 0n) return null;
        const riskBps = BigInt(Math.round(riskPercent * 100));
        const budgetNum = capP * riskBps;
        const riskSizedQuantity = Number(budgetNum / (10000n * lossP));
        const cashCappedQuantity = Number(capP / entryP);
        const quantity = Math.min(riskSizedQuantity, cashCappedQuantity);
        const qtyB = BigInt(quantity);
        const allocation = Number(qtyB * entryP) / 100;
        const budget = Number(budgetNum) / 1000000;
        const plannedRisk = Number(qtyB * lossP) / 100;
        const cashProportionPct = capP > 0n ? Number(((Number(qtyB * entryP) / Number(capP)) * 100).toFixed(2)) : 0;
        return {
            quantity,
            riskPerShare: Number(lossP) / 100,
            budget,
            allocation,
            plannedRisk,
            riskSizedQuantity,
            cashCappedQuantity,
            cashLimitApplied: riskSizedQuantity > cashCappedQuantity,
            cashProportionPct,
        };
    }

    function evaluateScenarioSizing(params) {
        const cashCheck = validatePositiveInrInput(params.cashText, 'Available cash');
        const entryCheck = validatePositiveInrInput(params.entryText, 'Entry price');
        const stopCheck = validatePositiveInrInput(params.stopText, 'Stop price');
        const riskPct = sanitizeRiskPreset(params.riskPct);

        const allBlank = cashCheck.empty && entryCheck.empty && stopCheck.empty;
        if (allBlank) {
            return { status: 'EMPTY', riskPct, errors: {}, result: null };
        }

        const errors = {};
        if (cashCheck.error) errors.cash = cashCheck.error;
        else if (cashCheck.empty) errors.cash = 'Enter available cash in INR.';
        if (entryCheck.error) errors.entry = entryCheck.error;
        else if (entryCheck.empty) errors.entry = 'Enter scenario entry price.';
        if (stopCheck.error) errors.stop = stopCheck.error;
        else if (stopCheck.empty) errors.stop = 'Enter scenario stop price.';

        if (!Object.keys(errors).length && stopCheck.value >= entryCheck.value) {
            errors.stop = 'Stop price must be strictly lower than entry price.';
        }

        if (Object.keys(errors).length) {
            return { status: 'INVALID', riskPct, errors, result: null };
        }

        const cash = cashCheck.value;
        const entry = entryCheck.value;
        const stop = stopCheck.value;

        const cashFn = root?.StockerboardPro?.cashPosition || fallbackCashPosition;
        const sized = cashFn(cash, riskPct, entry, stop);
        if (!sized) {
            return { status: 'INVALID', riskPct, errors: { stop: 'Invalid sizing bounds.' }, result: null };
        }

        const riskSizedQty = Number.isInteger(sized.riskSizedQuantity)
            ? sized.riskSizedQuantity
            : Math.floor(sized.budget / sized.riskPerShare);
        const cashCappedQty = Number.isInteger(sized.cashCappedQuantity)
            ? sized.cashCappedQuantity
            : Math.floor(cash / entry);
        const cashLimitApplied = typeof sized.cashLimitApplied === 'boolean'
            ? sized.cashLimitApplied
            : riskSizedQty > cashCappedQty;
        const cashProportionPct = Number.isFinite(sized.cashProportionPct)
            ? sized.cashProportionPct
            : (cash > 0 ? Number(((sized.allocation / cash) * 100).toFixed(2)) : 0);

        let zeroReason = null;
        if (sized.quantity === 0) {
            if (cash < entry) {
                zeroReason = `Zero shares: entered cash (${formatInr(cash)}) is below one share at entry (${formatInr(entry)}).`;
            } else {
                zeroReason = `Zero shares: chosen risk budget (${formatInr(sized.budget)}) is below scenario loss per share (${formatInr(sized.riskPerShare)}).`;
            }
        }

        return {
            status: 'VALID',
            riskPct,
            errors: {},
            result: {
                cash,
                entry,
                stop,
                riskPct,
                shares: sized.quantity,
                lossPerShare: sized.riskPerShare,
                budget: sized.budget,
                positionCost: sized.allocation,
                estimatedLossAtStop: sized.plannedRisk,
                cashProportionPct,
                cashLimitApplied,
                riskSizedQty,
                cashCappedQty,
                zeroReason,
            },
        };
    }

    // ------------------------------------------------------------------
    // Pure EOD Market Analyzer (Phase 2 & 3 specification)
    // ------------------------------------------------------------------
    function isValidBar(c) {
        return c && typeof c === 'object'
            && typeof c.time === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(c.time)
            && Number.isFinite(c.open) && c.open > 0
            && Number.isFinite(c.high) && c.high > 0
            && Number.isFinite(c.low) && c.low > 0
            && Number.isFinite(c.close) && c.close > 0
            && c.high >= Math.max(c.open, c.close, c.low)
            && c.low <= Math.min(c.open, c.close, c.high)
            && Number.isFinite(c.volume) && c.volume >= 0;
    }

    function mean(values) {
        let total = 0;
        for (let i = 0; i < values.length; i++) total += values[i];
        return values.length ? total / values.length : null;
    }

    function computeSmaAt(closes, endIdxInclusive, length) {
        if (endIdxInclusive + 1 < length) return null;
        let sum = 0;
        for (let i = endIdxInclusive - length + 1; i <= endIdxInclusive; i++) {
            sum += closes[i];
        }
        return sum / length;
    }

    function computeSmaSeries(candles, period) {
        if (!Array.isArray(candles) || !Number.isInteger(period) || period < 1) return [];
        const clean = [];
        let prevTime = '';
        for (const c of candles) {
            if (!c || typeof c.time !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(c.time) || c.time <= prevTime) {
                return [];
            }
            if (!Number.isFinite(c.close) || c.close <= 0) return [];
            prevTime = c.time;
            clean.push({ time: c.time, close: c.close });
        }
        if (clean.length < period) return [];
        const series = [];
        let rolling = 0;
        for (let i = 0; i < clean.length; i++) {
            rolling += clean[i].close;
            if (i >= period) rolling -= clean[i - period].close;
            if (i >= period - 1) {
                series.push({ time: clean[i].time, value: Number((rolling / period).toFixed(4)) });
            }
        }
        return series;
    }

    const CERTIFIED_BASES = new Set(['ADJUSTED_CERTIFIED', 'NO_ADJUSTMENT_REQUIRED']);

    function seriesEligibility(candles, context = {}) {
        const provenance = context.dataProvenance || context.data_provenance;
        const priceDate = context.priceAsOf || context.price_as_of;
        const marketDate = context.marketSessionDate || context.market_session_date;
        const unavailable = reason => ({ price: false, volume: false, reason });
        if ((context.analyticsStatus || context.analytics_status || provenance?.analytics_status) === 'BLOCKED_INPUT') {
            return unavailable('ANALYTICS_BLOCKED');
        }
        if (provenance?.methodology_version !== 'TECH_RISK_CORPUS_V1') {
            return unavailable('ADJUSTMENT_BASIS_UNVERIFIED');
        }
        if (!priceDate || priceDate !== marketDate || candles.at(-1)?.time !== priceDate) {
            return unavailable('SERIES_NOT_CURRENT');
        }
        if (!candles.length || provenance.first_session !== candles[0].time
            || provenance.last_session !== priceDate || provenance.sessions_count !== candles.length) {
            return unavailable('SERIES_PROVENANCE_MISMATCH');
        }
        if (provenance.missing_sessions_in_window !== 0 || provenance.expected_sessions_in_window !== candles.length) {
            return unavailable('SERIES_COVERAGE_INCOMPLETE');
        }
        const price = CERTIFIED_BASES.has(provenance.price_basis);
        const volume = CERTIFIED_BASES.has(provenance.volume_basis);
        return { price, volume, reason: price && volume ? null : 'ADJUSTMENT_BASIS_UNVERIFIED' };
    }

    function formatWithheldReason(reason, context) {
        const code = String(reason || '').trim();
        const priceDate = context?.priceAsOf || context?.price_as_of || '';
        const reqMatch = /^REQUIRES_(\d+)_[A-Z0-9_]+_HAS_(\d+)$/.exec(code);
        if (reqMatch) {
            return `Needs at least ${reqMatch[1]} sessions (${reqMatch[2]} available).`;
        }
        switch (code) {
            case 'ADJUSTMENT_BASIS_UNVERIFIED':
                return 'Detailed metrics await certified per-bar price and volume adjustment records in the published snapshot.';
            case 'ANALYTICS_WITHHELD_IN_RELEASE':
                return 'Detailed technical indicators are withheld in this release pending verification.';
            case 'ANALYTICS_BLOCKED':
            case 'UNRESOLVED_CORPORATE_ACTION':
                return 'Detailed technical indicators are withheld while a corporate-action adjustment check is resolved.';
            case 'SERIES_NOT_CURRENT':
                return priceDate
                    ? `Detailed indicators require a current session quote (latest price ${priceDate}).`
                    : 'Detailed indicators require a quote matching the current market session.';
            case 'SERIES_PROVENANCE_MISMATCH':
                return 'Published price bars and certification provenance could not be reconciled.';
            case 'SERIES_COVERAGE_INCOMPLETE':
                return 'Detailed indicators require an uninterrupted exchange-session window without missing trading days.';
            case 'PRODUCER_BASELINE_MISMATCH':
                return 'The 20-session volume baseline did not reconcile against the certified snapshot.';
            case 'ZERO_AVERAGE_VOLUME':
                return 'Zero trailing volume prevents computing a reliable volume ratio.';
            case 'ZERO_DOWN_VOLUME':
                return 'No down-session volume occurred in the trailing 20 sessions.';
            case 'ZERO_30D_RANGE':
                return 'Zero 30-session price range prevents computing contraction.';
            case 'BENCHMARK_NOT_PUBLISHED':
            case 'BENCHMARK_UNAVAILABLE':
            case 'AWAITING_BENCHMARK_CHECK':
                return 'NIFTY 50 benchmark series is not published for this session yet.';
            case 'BENCHMARK_STALE_OR_GAPPED':
            case 'BENCHMARK_NOT_CURRENT_FOR_STOCK':
                return 'NIFTY 50 index history is awaiting recovery through the latest market session.';
            case 'INCOMPATIBLE_RETURN_BASIS':
                return 'Stock and benchmark return bases are not directly comparable for this window.';
            case 'PATTERN_SYMBOL_INDEX_NOT_PUBLISHED':
            case 'PATTERN_INDEX_NOT_PUBLISHED':
            case 'PATTERN_SYMBOL_FILE_MISSING':
            case 'PATTERN_SYMBOL_CHECKSUM_MISMATCH':
            case 'PATTERN_SYMBOL_CONTRACT_MISMATCH':
            case 'PATTERN_INDEX_LOAD_ERROR':
            case 'CHECKING_PATTERNS':
                return 'Per-company pattern scan summaries are not published for this session.';
            case 'INCOMPLETE_OR_INVALID_OHLCV':
                return 'Published OHLCV series is incomplete or fails validation checks.';
            default:
                if (code.startsWith('PATTERN_SESSION_MISMATCH')) {
                    return 'Published pattern index session does not match this company quote.';
                }
                return 'Detailed calculation requires certified daily history for this window.';
        }
    }

    function computeTechnicalMetrics(candles, context) {
        const ctx = context || {};
        const provenance = ctx.dataProvenance || ctx.data_provenance || null;
        const analyticsStatus = ctx.analyticsStatus || ctx.analytics_status || provenance?.analytics_status || null;
        const analyticsReason = ctx.analyticsReason || ctx.analytics_reason || provenance?.analytics_reason || null;
        const isBlocked = analyticsStatus === 'BLOCKED_INPUT'
            || (ctx.historyError && (!candles || !candles.length))
            || Boolean(ctx.inferredBlockedReason);

        const baseMeta = {
            version: ANALYZER_VERSION,
            symbol: ctx.symbol || null,
            priceAsOf: ctx.priceAsOf || null,
            marketSessionDate: ctx.marketSessionDate || null,
            priceBasis: provenance?.price_basis || ctx.priceBasis || 'PUBLISHED_EOD_OHLC_ADJUSTMENTS_NOT_ASSERTED',
            volumeBasis: provenance?.volume_basis || ctx.volumeBasis || 'PUBLISHED_EOD_OHLC_ADJUSTMENTS_NOT_ASSERTED',
            priceEligible: false,
            volumeEligible: false,
            blocked: Boolean(isBlocked),
            blockReason: isBlocked ? (analyticsReason || ctx.inferredBlockedReason || 'ANALYTICS_UNAVAILABLE') : null,
            candlesCount: Array.isArray(candles) ? candles.length : 0,
            validBarsCount: 0,
            hasStrictOhlcv: false,
            volume: { status: 'UNAVAILABLE', reason: 'MISSING_HISTORY' },
            atr14: { status: 'UNAVAILABLE', reason: 'MISSING_HISTORY' },
            adr20: { status: 'UNAVAILABLE', reason: 'MISSING_HISTORY' },
            contraction10v30: { status: 'UNAVAILABLE', reason: 'MISSING_HISTORY' },
            upDownVolume20: { status: 'UNAVAILABLE', reason: 'MISSING_HISTORY' },
            tradedValue20: { status: 'UNAVAILABLE', reason: 'MISSING_HISTORY' },
            sma: { status: 'UNAVAILABLE', values: {} },
            trendChecklist: {
                status: 'UNAVAILABLE',
                reason: 'PREREQUISITES_NOT_MET',
                excludesBenchmarkNote: 'Excludes benchmark relative strength until NIFTY 50 history is certified.',
                items: [],
            },
        };

        if (isBlocked) {
            for (const key of ['volume', 'atr14', 'adr20', 'contraction10v30', 'upDownVolume20', 'tradedValue20', 'trendChecklist']) {
                baseMeta[key] = {
                    status: 'WITHHELD',
                    reason: baseMeta.blockReason,
                    excludesBenchmarkNote: 'Excludes benchmark relative strength.',
                    items: [],
                };
            }
            baseMeta.sma = { status: 'WITHHELD', reason: baseMeta.blockReason, values: {} };
            return baseMeta;
        }

        if (!Array.isArray(candles) || candles.length === 0) {
            return baseMeta;
        }

        // Check chronological strictly increasing dates and matching OHLCV schema
        let prevTime = '';
        let mixedBasis = false;
        const validBars = [];
        for (const c of candles) {
            if (!isValidBar(c) || c.time <= prevTime) {
                mixedBasis = true;
                break;
            }
            prevTime = c.time;
            validBars.push(c);
        }

        if (mixedBasis || validBars.length !== candles.length) {
            baseMeta.withheldReason = 'INCOMPLETE_OR_INVALID_OHLCV';
            return baseMeta;
        }

        baseMeta.validBarsCount = validBars.length;
        baseMeta.hasStrictOhlcv = true;
        baseMeta.firstSession = validBars[0].time;
        baseMeta.lastSession = validBars[validBars.length - 1].time;

        const eligibility = seriesEligibility(validBars, ctx);
        baseMeta.priceEligible = eligibility.price;
        baseMeta.volumeEligible = eligibility.volume;
        baseMeta.withheldReason = eligibility.reason;
        const withheld = { status: 'WITHHELD', reason: eligibility.reason };
        if (!eligibility.price) {
            for (const key of ['atr14', 'adr20', 'contraction10v30', 'trendChecklist']) baseMeta[key] = { ...baseMeta[key], ...withheld };
            baseMeta.sma = { ...baseMeta.sma, ...withheld };
        }
        if (!eligibility.volume) baseMeta.volume = withheld;
        if (!eligibility.price || !eligibility.volume) {
            baseMeta.upDownVolume20 = withheld;
            baseMeta.tradedValue20 = withheld;
        }

        const latest = validBars[validBars.length - 1];
        const latestClose = latest.close;

        // 1. Volume ratio and strict >1.5x threshold (trailing 20 sessions including displayed bar)
        if (eligibility.volume && validBars.length >= 20) {
            const win20 = validBars.slice(-20);
            const sumVol = win20.reduce((acc, b) => acc + b.volume, 0);
            const avgVol20 = sumVol / 20;
            if (avgVol20 > 0) {
                const ratio = latest.volume / avgVol20;
                const threshold15xShares = Math.floor(1.5 * avgVol20) + 1;
                const goldAvgVol = parseFiniteNumber(ctx.goldAvgVolume20);
                const parityOk = goldAvgVol === null || Math.abs(goldAvgVol - avgVol20) <= Math.max(1, avgVol20 * 1e-4);
                baseMeta.volume = parityOk ? {
                    status: 'AVAILABLE',
                    latestVolume: latest.volume,
                    avgVolume20: avgVol20,
                    ratio,
                    ratioFormatted: `${ratio.toFixed(2)}×`,
                    threshold15xShares,
                    sampleCount: 20,
                    windowStart: win20[0].time,
                    windowEnd: latest.time,
                } : {
                    status: 'WITHHELD',
                    reason: 'PRODUCER_BASELINE_MISMATCH',
                };
            } else {
                baseMeta.volume = { status: 'UNAVAILABLE', reason: 'ZERO_AVERAGE_VOLUME' };
            }
        } else if (eligibility.volume) {
            baseMeta.volume = { status: 'UNAVAILABLE', reason: `REQUIRES_20_SESSIONS_HAS_${validBars.length}` };
        }

        // 2. Wilder ATR(14): requires >= 15 verified OHLC bars
        if (eligibility.price && validBars.length >= 15) {
            const trs = [];
            for (let i = 1; i < validBars.length; i++) {
                const cur = validBars[i];
                const prevClose = validBars[i - 1].close;
                const tr = Math.max(
                    cur.high - cur.low,
                    Math.abs(cur.high - prevClose),
                    Math.abs(cur.low - prevClose)
                );
                trs.push(tr);
            }
            let atr = mean(trs.slice(0, 14));
            for (let i = 14; i < trs.length; i++) {
                atr = (atr * 13 + trs[i]) / 14;
            }
            const atrPct = latestClose > 0 ? (atr / latestClose) * 100 : null;
            baseMeta.atr14 = Number.isFinite(atr) && atrPct !== null
                ? { status: 'AVAILABLE', atr, atrPct, seedBars: 14, totalBars: validBars.length }
                : { status: 'UNAVAILABLE', reason: 'INVALID_ATR_DIVISOR' };
        } else if (eligibility.price) {
            baseMeta.atr14 = { status: 'UNAVAILABLE', reason: `REQUIRES_15_BARS_HAS_${validBars.length}` };
        }

        // 3. ADR(20): mean of (high - low) / low * 100 over trailing 20 sessions
        if (eligibility.price && validBars.length >= 20) {
            const win20 = validBars.slice(-20);
            const adr = mean(win20.map(b => ((b.high - b.low) / b.low) * 100));
            baseMeta.adr20 = { status: 'AVAILABLE', adrPct: adr, sampleCount: 20 };
        } else if (eligibility.price) {
            baseMeta.adr20 = { status: 'UNAVAILABLE', reason: `REQUIRES_20_BARS_HAS_${validBars.length}` };
        }

        // 4. 10/30-session contraction ratio
        if (eligibility.price && validBars.length >= 30) {
            const rangeOf = slice => {
                let hi = -Infinity;
                let lo = Infinity;
                for (const b of slice) {
                    if (b.high > hi) hi = b.high;
                    if (b.low < lo) lo = b.low;
                }
                return lo > 0 ? (hi - lo) / lo : null;
            };
            const r10 = rangeOf(validBars.slice(-10));
            const r30 = rangeOf(validBars.slice(-30));
            if (r10 !== null && r30 !== null && r30 > 0) {
                baseMeta.contraction10v30 = { status: 'AVAILABLE', ratio: r10 / r30, range10Pct: r10 * 100, range30Pct: r30 * 100 };
            } else {
                baseMeta.contraction10v30 = { status: 'UNAVAILABLE', reason: 'ZERO_30D_RANGE' };
            }
        } else if (eligibility.price) {
            baseMeta.contraction10v30 = { status: 'UNAVAILABLE', reason: `REQUIRES_30_BARS_HAS_${validBars.length}` };
        }

        // 5. Up/down volume (20 sessions -> requires 21 closes, excludes flat closes)
        if (eligibility.price && eligibility.volume && validBars.length >= 21) {
            const startIdx = validBars.length - 20;
            let upVol = 0;
            let downVol = 0;
            let flatCount = 0;
            for (let i = startIdx; i < validBars.length; i++) {
                const diff = validBars[i].close - validBars[i - 1].close;
                if (diff > 0) upVol += validBars[i].volume;
                else if (diff < 0) downVol += validBars[i].volume;
                else flatCount++;
            }
            if (downVol > 0) {
                baseMeta.upDownVolume20 = { status: 'AVAILABLE', ratio: upVol / downVol, upVol, downVol, flatCount, sampleCount: 20 };
            } else {
                baseMeta.upDownVolume20 = { status: 'UNAVAILABLE', reason: 'ZERO_DOWN_VOLUME', upVol, downVol, flatCount };
            }
        } else if (eligibility.price && eligibility.volume) {
            baseMeta.upDownVolume20 = { status: 'UNAVAILABLE', reason: `REQUIRES_21_BARS_HAS_${validBars.length}` };
        }

        // 6. Estimated 20D Average Traded Value (close * volume / 1e7 Cr)
        if (eligibility.price && eligibility.volume && validBars.length >= 20) {
            const win20 = validBars.slice(-20);
            const avgCr = mean(win20.map(b => (b.close * b.volume) / 1e7));
            baseMeta.tradedValue20 = { status: 'AVAILABLE', avgTurnoverCr: avgCr, sampleCount: 20 };
        } else if (eligibility.price && eligibility.volume) {
            baseMeta.tradedValue20 = { status: 'UNAVAILABLE', reason: `REQUIRES_20_BARS_HAS_${validBars.length}` };
        }

        if (!eligibility.price) return baseMeta;

        // 7. SMAs & 200D 20-session slope
        const closes = validBars.map(b => b.close);
        const lastIdx = closes.length - 1;
        const smaValues = {};
        for (const period of [20, 50, 150, 200]) {
            const sma = computeSmaAt(closes, lastIdx, period);
            smaValues[period] = sma !== null ? {
                status: 'AVAILABLE',
                value: sma,
                distPct: ((latestClose / sma) - 1) * 100,
            } : {
                status: 'UNAVAILABLE',
                reason: `REQUIRES_${period}_CLOSES_HAS_${closes.length}`,
            };
        }
        let sma200Slope = { status: 'UNAVAILABLE', reason: `REQUIRES_220_CLOSES_HAS_${closes.length}` };
        if (closes.length >= 220) {
            const cur200 = smaValues[200].value;
            const prev200 = computeSmaAt(closes, lastIdx - 20, 200);
            const delta = cur200 - prev200;
            sma200Slope = {
                status: 'AVAILABLE',
                delta,
                direction: delta > 0 ? 'RISING' : (delta < 0 ? 'FALLING' : 'FLAT'),
            };
        }
        baseMeta.sma = { status: 'PARTIAL_OR_READY', values: smaValues, sma200Slope };

        // 8. Trend Checklist (7 rules; requires >= 220 closes AND verified full-year 52W range)
        const fullYear = ctx.hasFull52wHistory === true && Number.isFinite(ctx.low52w) && ctx.low52w > 0 && Number.isFinite(ctx.high52w) && ctx.high52w >= ctx.low52w;
        if (closes.length >= 220 && fullYear) {
            const s50 = smaValues[50].value;
            const s150 = smaValues[150].value;
            const s200 = smaValues[200].value;
            const items = [
                { key: 'above_sma50', label: 'Close above 50-day SMA', passed: latestClose > s50 },
                { key: 'above_sma150_200', label: 'Close above 150-day & 200-day SMA', passed: latestClose > s150 && latestClose > s200 },
                { key: 'sma150_above_200', label: '150-day SMA above 200-day SMA', passed: s150 > s200 },
                { key: 'sma200_rising', label: '200-day SMA higher than 20 sessions ago', passed: sma200Slope.delta > 0 },
                { key: 'sma50_above_150_200', label: '50-day SMA above 150-day & 200-day SMA', passed: s50 > s150 && s50 > s200 },
                { key: 'above_low_25pct', label: 'At least 25% above 52-week low', passed: latestClose >= ctx.low52w * 1.25 },
                { key: 'within_high_25pct', label: 'Within 25% of 52-week high', passed: latestClose >= ctx.high52w * 0.75 },
            ];
            baseMeta.trendChecklist = {
                status: 'AVAILABLE',
                passedCount: items.filter(i => i.passed).length,
                totalCount: 7,
                excludesBenchmarkNote: 'Excludes benchmark relative strength until NIFTY 50 history is certified.',
                items,
            };
        } else {
            const reasons = [];
            if (closes.length < 220) reasons.push(`needs ≥ 220 sessions (has ${closes.length})`);
            if (!fullYear) reasons.push('needs verified full 52-week range');
            baseMeta.trendChecklist = {
                status: 'UNAVAILABLE',
                reason: reasons.join('; '),
                excludesBenchmarkNote: 'Excludes benchmark relative strength.',
                items: [],
            };
        }

        return baseMeta;
    }

    // Phase 3A pure calculations: aligned common returns, 63-return Beta, normalized relative performance
    function computeBenchmarkComparison(stockCandles, indexCloses, options) {
        const opts = options || {};
        if (!Array.isArray(stockCandles) || !Array.isArray(indexCloses) || !stockCandles.length || !indexCloses.length) {
            return { status: 'UNAVAILABLE', reason: 'BENCHMARK_UNAVAILABLE' };
        }
        if (opts.basisCompatible === false) {
            return { status: 'WITHHELD', reason: 'INCOMPATIBLE_RETURN_BASIS' };
        }
        // Use the common consecutive suffix. Skipping a missing session would
        // turn one daily return into a multi-session return in the beta window.
        const aligned = [];
        for (let s = stockCandles.length - 1, b = indexCloses.length - 1; s >= 0 && b >= 0; s--, b--) {
            const stock = stockCandles[s];
            const index = indexCloses[b];
            if (!isValidBar(stock) || stock.time !== index?.time || !Number.isFinite(index.close) || index.close <= 0
                || (aligned.length && stock.time >= aligned.at(-1).time)) break;
            aligned.push({ time: stock.time, stockClose: stock.close, indexClose: index.close });
        }
        if (aligned.length < 2) {
            return {
                status: 'UNAVAILABLE',
                reason: 'BENCHMARK_NOT_CURRENT_FOR_STOCK',
                latestBenchmarkDate: indexCloses.at(-1)?.time || null,
            };
        }
        aligned.reverse();
        const baseRatio = aligned[0].stockClose / aligned[0].indexClose;
        const series = aligned.map(pt => ({
            time: pt.time,
            value: Number((100 * ((pt.stockClose / pt.indexClose) / baseRatio)).toFixed(4)),
        }));
        let beta = { status: 'UNAVAILABLE', reason: `REQUIRES_64_ALIGNED_CLOSES_HAS_${aligned.length}` };
        if (aligned.length >= 64) {
            const win = aligned.slice(-64);
            const rS = [];
            const rI = [];
            for (let i = 1; i < win.length; i++) {
                rS.push((win[i].stockClose / win[i - 1].stockClose) - 1);
                rI.push((win[i].indexClose / win[i - 1].indexClose) - 1);
            }
            const meanS = mean(rS);
            const meanI = mean(rI);
            let cov = 0;
            let varI = 0;
            for (let i = 0; i < rS.length; i++) {
                const ds = rS[i] - meanS;
                const di = rI[i] - meanI;
                cov += ds * di;
                varI += di * di;
            }
            if (varI > 0) {
                beta = {
                    status: 'AVAILABLE',
                    value: cov / varI,
                    returnPairs: 63,
                    startDate: win[0].time,
                    endDate: win[win.length - 1].time,
                };
            } else {
                beta = { status: 'UNAVAILABLE', reason: 'ZERO_BENCHMARK_VARIANCE' };
            }
        }
        return {
            status: 'AVAILABLE',
            indexName: opts.indexName || 'NIFTY 50',
            returnVariant: opts.returnVariant || 'PRICE_RETURN',
            startDate: aligned[0].time,
            endDate: aligned[aligned.length - 1].time,
            alignedCount: aligned.length,
            relativeSeries: series,
            latestRelativeValue: series[series.length - 1].value,
            beta,
        };
    }

    // ------------------------------------------------------------------
    // UI Controller & DOM Builder (Phase 1 + Phase 2 Progressive UI)
    // ------------------------------------------------------------------
    const activeStates = new Map();

    function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined && text !== null) node.textContent = String(text);
        return node;
    }

    function ratioStatusLabel(key, statusObj, rawValue, fallbackAsOf) {
        const st = statusObj?.status;
        const reason = statusObj?.reason;
        const parsed = parseFiniteNumber(rawValue);
        if (st === 'AVAILABLE' && parsed !== null) {
            const suffix = (key === 'roe' || key === 'roce') ? '%' : '×';
            const digits = key === 'pb' ? 2 : 1;
            const formatted = `${parsed.toFixed(digits)}${suffix}`;
            const metaParts = [];
            if (statusObj.scope) metaParts.push(String(statusObj.scope).toLowerCase());
            if (statusObj.source_period) metaParts.push(`period ${statusObj.source_period}`);
            if ((key === 'pe' || key === 'pb') && (statusObj.effective_as_of || fallbackAsOf)) {
                metaParts.push(`price ${statusObj.effective_as_of || fallbackAsOf}`);
            }
            return `${formatted}${metaParts.length ? ` (${metaParts.join(', ')})` : ''}`;
        }
        if (st === 'NOT_APPLICABLE' || reason === 'DOMAIN_NOT_APPLICABLE' || reason === 'NOT_APPLICABLE') {
            return 'Not applicable for this business type';
        }
        if (st === 'PENDING_LAYER' || reason === 'UNSUPPORTED_INPUT_CONTRACT') {
            return 'Pending layer certification';
        }
        if (reason === 'UNSUPPORTED_ATTRIBUTION_SEMANTICS') {
            return 'Unavailable (profit/equity attribution)';
        }
        if (reason === 'UNSUPPORTED_DOMAIN_SEMANTICS') {
            return 'Unavailable for this business type';
        }
        return 'Unavailable in this release';
    }

    function updateValuationCard(stock) {
        const peEl = document.getElementById('dossierPeVal');
        const subEl = document.getElementById('dossierRoeSub');
        if (!peEl || !subEl) return;

        const statuses = stock.ratios_status || stock.metric_availability || {};
        const peVal = parseFiniteNumber(stock.pe);
        const peAvail = (statuses.pe?.status === 'AVAILABLE' || (!statuses.pe && peVal !== null)) && peVal !== null;
        const peDate = statuses.pe?.effective_as_of || stock.valuation_as_of || null;

        peEl.textContent = peAvail ? `${peVal.toFixed(1)}× P/E` : '— Not available';

        const parts = [];
        if (peAvail && peDate) {
            parts.push(`Valuation price as of ${peDate}`);
        } else if (peDate && !peAvail) {
            parts.push(`Valuation unavailable as of ${peDate}`);
        }

        const roeVal = parseFiniteNumber(stock.roe);
        const roeStatus = statuses.roe?.status;
        if ((roeStatus === 'AVAILABLE' || (!roeStatus && roeVal !== null)) && roeVal !== null) {
            const pEnd = statuses.roe?.source_period ? ` (${statuses.roe.source_period})` : '';
            parts.push(`ROE ${roeVal.toFixed(1)}%${pEnd}`);
        }
        const roceVal = parseFiniteNumber(stock.roce);
        const roceStatus = statuses.roce?.status;
        if ((roceStatus === 'AVAILABLE' || (!roceStatus && roceVal !== null)) && roceVal !== null) {
            const pEnd = statuses.roce?.source_period ? ` (${statuses.roce.source_period})` : '';
            parts.push(`ROCE ${roceVal.toFixed(1)}%${pEnd}`);
        }

        subEl.textContent = parts.join(' · ');
        subEl.hidden = parts.length === 0;

        // Add/update details disclosure in Card 4 cleanly
        const card = peEl.closest('.dossier-bento-card');
        if (!card) return;
        let details = card.querySelector('.sb-val-details');
        if (!details) {
            details = el('details', 'sb-val-details');
            const summary = el('summary', '', 'Ratio status & basis');
            const list = el('ul', 'sb-val-details-list');
            details.append(summary, list);
            card.append(details);
        }
        const list = details.querySelector('.sb-val-details-list');
        list.replaceChildren();
        for (const [label, key, val] of [
            ['P/E', 'pe', stock.pe],
            ['P/B', 'pb', stock.pb],
            ['ROE', 'roe', stock.roe],
            ['ROCE', 'roce', stock.roce],
        ]) {
            list.append(el('li', '', `${label}: ${ratioStatusLabel(key, statuses[key], val, stock.valuation_as_of)}`));
        }
    }

    function createCalculatorIds(surface) {
        return surface === 'drawer' ? {
            root: 'drawerEduCard',
            cash: 'drawerSimCash',
            rememberCash: 'drawerSimRememberCash',
            entry: 'drawerSimEntry',
            stop: 'drawerSimStop',
            chipsHost: 'drawerSimChips',
            error: 'drawerSimError',
            output: 'drawerSimOutput',
            reset: 'drawerSimReset',
            presetsPrefix: 'drawerSimRisk',
        } : {
            root: 'dossierTechRiskCard',
            cash: 'dossierSimCash',
            rememberCash: 'dossierSimRememberCash',
            entry: 'dossierSimEntry',
            stop: 'dossierSimStop',
            chipsHost: 'dossierSimChips',
            error: 'dossierSimError',
            output: 'dossierSimOutput',
            reset: 'dossierSimReset',
            presetsPrefix: 'dossierSimRisk',
        };
    }

    function renderReferenceChips(surface) {
        const state = activeStates.get(surface);
        if (!state || !state.chipsHost) return;
        const levels = computeScenarioReferenceLevels(
            state.currentStock,
            state.latestAnalysis,
            state.entryInput.value
        );
        state.entryInput.placeholder = levels.entryPlaceholder;
        state.chipsHost.replaceChildren();

        if (!levels.entryChips.length && !levels.stopChips.length) {
            state.chipsHost.hidden = true;
            return;
        }
        state.chipsHost.hidden = false;

        const hint = el('span', 'sb-sim-chips-caption', 'Math reference fills (user-triggered · non-advisory):');
        state.chipsHost.append(hint);

        const groupsWrap = el('div', 'sb-sim-chips-groups');
        if (levels.entryChips.length) {
            const entryGroup = el('div', 'sb-sim-chip-group');
            entryGroup.setAttribute('role', 'group');
            entryGroup.setAttribute('aria-label', 'Entry reference fills');
            entryGroup.append(el('span', 'sb-sim-chip-group-lbl', 'Entry'));
            levels.entryChips.forEach(chip => {
                const btn = el('button', 'sb-sim-chip-btn', `${chip.label} · ${formatInr(chip.value, 2)}`);
                btn.type = 'button';
                btn.dataset.chipKind = 'entry';
                btn.dataset.chipKey = chip.key;
                btn.setAttribute('aria-label', `Fill scenario entry price with ${chip.label} ${formatInr(chip.value, 2)} (${chip.basisNote})`);
                btn.addEventListener('click', () => {
                    state.entryInput.value = chip.text;
                    renderReferenceChips(surface);
                    renderCalculatorResult(surface);
                });
                entryGroup.append(btn);
            });
            groupsWrap.append(entryGroup);
        }

        if (levels.stopChips.length) {
            const stopGroup = el('div', 'sb-sim-chip-group');
            stopGroup.setAttribute('role', 'group');
            const basisWord = levels.baseSource === 'entered_entry' ? 'entered entry' : 'EOD close';
            stopGroup.setAttribute('aria-label', `Stop reference offsets from ${basisWord}`);
            stopGroup.append(el('span', 'sb-sim-chip-group-lbl', `Stop vs ${basisWord}`));
            levels.stopChips.forEach(chip => {
                const btn = el('button', 'sb-sim-chip-btn', `${chip.label} · ${formatInr(chip.value, 2)}`);
                btn.type = 'button';
                btn.dataset.chipKind = 'stop';
                btn.dataset.chipKey = chip.key;
                const extra = chip.baseFillEntryText ? ` and set entry to EOD close ${formatInr(Number(chip.baseFillEntryText), 2)}` : '';
                btn.setAttribute('aria-label', `Fill scenario stop price ${chip.label} below ${basisWord} at ${formatInr(chip.value, 2)}${extra}`);
                btn.addEventListener('click', () => {
                    if (chip.baseFillEntryText && validatePositiveInrInput(state.entryInput.value, 'Entry price').empty) {
                        state.entryInput.value = chip.baseFillEntryText;
                    }
                    state.stopInput.value = chip.text;
                    renderReferenceChips(surface);
                    renderCalculatorResult(surface);
                });
                stopGroup.append(btn);
            });
            groupsWrap.append(stopGroup);
        }

        state.chipsHost.append(groupsWrap);
    }

    function buildSimulatorNode(surface) {
        const ids = createCalculatorIds(surface);
        const activePreset = readRiskPreset();
        const cashPrefs = readCashPrefs();
        const box = el('section', 'sb-sim-box');
        box.setAttribute('aria-labelledby', `${ids.root}SimTitle`);

        const hdr = el('div', 'sb-sim-header');
        const h3 = el('h3', 'sb-sim-heading', 'Cash Position Sizing Calculator');
        h3.id = `${ids.root}SimTitle`;
        const sub = el('p', 'sb-sim-sub', 'Manual user-entered scenario · Independent of company data · No investment advice or targets');
        hdr.append(h3, sub);

        const grid = el('div', 'sb-sim-grid');

        function inputField(id, labelText, placeholder) {
            const wrap = el('div', 'sb-sim-field');
            const lbl = el('label', '', labelText);
            lbl.setAttribute('for', id);
            const input = el('input', 'sb-sim-input');
            input.id = id;
            input.type = 'text';
            input.inputMode = 'decimal';
            input.autocomplete = 'off';
            input.placeholder = placeholder;
            input.value = '';
            wrap.append(lbl, input);
            return { wrap, input };
        }

        const fCash = inputField(ids.cash, 'Available cash (₹)', 'Enter cash');
        if (cashPrefs.rememberCash && cashPrefs.savedCash) {
            fCash.input.value = cashPrefs.savedCash;
        }
        const fEntry = inputField(ids.entry, 'Scenario entry price (₹)', 'Enter entry');
        const fStop = inputField(ids.stop, 'Scenario stop price (₹)', 'Enter stop');

        const presetWrap = el('div', 'sb-sim-field');
        const presetLabel = el('span', 'sb-sim-field-label', 'Risk budget preset');
        const presets = el('div', 'sb-sim-presets');
        presets.setAttribute('role', 'group');
        presets.setAttribute('aria-label', 'Risk budget percentage');

        const presetBtns = RISK_PRESETS.map(p => {
            const btn = el('button', 'sb-sim-preset-btn', `${p}%`);
            btn.type = 'button';
            btn.id = `${ids.presetsPrefix}_${String(p).replace('.', '_')}`;
            btn.dataset.riskPreset = String(p);
            btn.setAttribute('aria-pressed', String(p === activePreset));
            presets.append(btn);
            return btn;
        });
        presetWrap.append(presetLabel, presets);

        grid.append(fCash.wrap, fEntry.wrap, fStop.wrap, presetWrap);

        const chipsHost = el('div', 'sb-sim-chips-row');
        chipsHost.id = ids.chipsHost;
        chipsHost.hidden = true;

        const actionsRow = el('div', 'sb-sim-actions-row');
        const rememberWrap = el('div', 'sb-sim-remember-wrap');
        const rememberLabel = el('label', 'sb-sim-remember-label');
        rememberLabel.setAttribute('for', ids.rememberCash);
        const rememberInput = el('input', 'sb-sim-remember-input');
        rememberInput.type = 'checkbox';
        rememberInput.id = ids.rememberCash;
        rememberInput.checked = cashPrefs.rememberCash;
        rememberLabel.append(rememberInput, el('span', '', 'Remember cash on this device'));
        const rememberNote = el('span', 'sb-sim-remember-note', 'Saved only in local browser storage · Cleared on Reset');
        rememberWrap.append(rememberLabel, rememberNote);

        const actionControls = el('div', 'sb-sim-action-controls');
        const errEl = el('p', 'sb-sim-error', '');
        errEl.id = ids.error;
        errEl.setAttribute('role', 'status');
        errEl.hidden = true;
        const resetBtn = el('button', 'sb-sim-reset-btn', 'Reset inputs');
        resetBtn.type = 'button';
        resetBtn.id = ids.reset;
        actionControls.append(errEl, resetBtn);
        actionsRow.append(rememberWrap, actionControls);

        const outWrap = el('div', 'sb-sim-result-box');
        outWrap.id = ids.output;
        outWrap.setAttribute('aria-live', 'polite');

        box.append(hdr, grid, chipsHost, actionsRow, outWrap);

        const state = {
            surface,
            riskPct: activePreset,
            cashInput: fCash.input,
            rememberInput,
            entryInput: fEntry.input,
            stopInput: fStop.input,
            chipsHost,
            presetBtns,
            resetBtn,
            errEl,
            outWrap,
            currentStock: null,
            latestAnalysis: null,
        };
        activeStates.set(surface, state);

        fCash.input.addEventListener('input', () => {
            if (rememberInput.checked) {
                writeCashPrefs(true, fCash.input.value);
            }
            renderCalculatorResult(surface);
        });
        fEntry.input.addEventListener('input', () => {
            renderReferenceChips(surface);
            renderCalculatorResult(surface);
        });
        fStop.input.addEventListener('input', () => {
            renderCalculatorResult(surface);
        });
        rememberInput.addEventListener('change', () => {
            writeCashPrefs(rememberInput.checked, fCash.input.value);
        });
        presetBtns.forEach(btn => {
            btn.addEventListener('click', () => {
                const chosen = writeRiskPreset(Number(btn.dataset.riskPreset));
                state.riskPct = chosen;
                presetBtns.forEach(b => b.setAttribute('aria-pressed', String(Number(b.dataset.riskPreset) === chosen)));
                renderCalculatorResult(surface);
            });
        });
        resetBtn.addEventListener('click', () => {
            fCash.input.value = '';
            fEntry.input.value = '';
            fStop.input.value = '';
            rememberInput.checked = false;
            writeCashPrefs(false, null);
            state.riskPct = writeRiskPreset(1);
            presetBtns.forEach(b => b.setAttribute('aria-pressed', String(Number(b.dataset.riskPreset) === 1)));
            renderReferenceChips(surface);
            renderCalculatorResult(surface);
        });

        renderReferenceChips(surface);
        renderCalculatorResult(surface);
        return box;
    }

    function renderCalculatorResult(surface) {
        const state = activeStates.get(surface);
        if (!state) return null;
        const evalOut = evaluateScenarioSizing({
            cashText: state.cashInput.value,
            entryText: state.entryInput.value,
            stopText: state.stopInput.value,
            riskPct: state.riskPct,
        });

        state.cashInput.setAttribute('aria-invalid', String(Boolean(evalOut.errors.cash)));
        state.entryInput.setAttribute('aria-invalid', String(Boolean(evalOut.errors.entry)));
        state.stopInput.setAttribute('aria-invalid', String(Boolean(evalOut.errors.stop)));

        const errMessages = Object.values(evalOut.errors);
        state.errEl.hidden = errMessages.length === 0;
        state.errEl.textContent = errMessages.join(' ');

        state.outWrap.replaceChildren();
        if (evalOut.status === 'EMPTY') {
            state.outWrap.append(
                el('p', 'sb-tr-status-banner', `Enter available cash, scenario entry price, and stop price (risk budget ${evalOut.riskPct}%) to calculate whole shares. No defaults are assumed.`)
            );
            return evalOut;
        }
        if (evalOut.status === 'INVALID') {
            state.outWrap.append(
                el('p', 'sb-tr-status-banner is-warn', 'Correct the highlighted inputs above to evaluate position size.')
            );
            return evalOut;
        }

        const r = evalOut.result;
        const grid = el('div', 'sb-sim-results-grid');
        const stat = (label, value, toneClass) => {
            const card = el('div', 'sb-sim-stat');
            card.append(el('span', 'sb-sim-stat-lbl', label), el('strong', `sb-sim-stat-val${toneClass ? ' ' + toneClass : ''}`, value));
            return card;
        };
        grid.append(
            stat('Whole shares', formatShares(r.shares), r.shares > 0 ? 'sb-tr-tone-positive' : 'sb-tr-tone-warn'),
            stat('Modeled position cost', formatInr(r.positionCost, 2)),
            stat('Proportion of entered cash', formatPlainPct(r.cashProportionPct, 1)),
            stat(`Chosen risk budget (${r.riskPct}%)`, formatInr(r.budget, 2)),
            stat('Scenario loss / share', formatInr(r.lossPerShare, 2)),
            stat('Est. loss at assumed stop fill', formatInr(r.estimatedLossAtStop, 2), 'sb-tr-tone-negative')
        );

        const notes = el('div', 'sb-sim-notes');
        if (r.cashLimitApplied) {
            notes.append(el('span', 'sb-sim-cap-pill', 'Cash limit applied'));
        }
        if (r.zeroReason) {
            notes.append(el('p', 'sb-tr-status-banner is-warn', r.zeroReason));
        }
        const tv20 = state.latestAnalysis?.tradedValue20;
        if (tv20?.status === 'AVAILABLE' && tv20.avgTurnoverCr > 0 && r.positionCost > 0) {
            const shareOfDailyPct = ((r.positionCost / 1e7) / tv20.avgTurnoverCr) * 100;
            notes.append(el('span', '', `Scenario position cost equals ${shareOfDailyPct.toFixed(4)}% of estimated 20-day average daily traded value (${tv20.avgTurnoverCr.toFixed(2)} Cr).`));
        }
        notes.append(el('span', '', 'Overnight price gaps, brokerage fees, taxes, and slippage can make realized losses exceed modeled stop-fill estimates. Educational scenario only.'));

        const rMultiples = computeRMultipleTargets(r.entry, r.lossPerShare, r.shares);
        if (rMultiples.length > 0) {
            const rWrap = el('div', 'sb-sim-rmultiples');
            rWrap.append(
                el('p', 'sb-sim-rmultiples-hdr', 'Arithmetic R-multiples of your scenario (not a price forecast or target)')
            );
            const rGrid = el('div', 'sb-sim-rmultiples-grid');
            rMultiples.forEach(item => {
                const pill = el('div', 'sb-sim-rmultiple-pill');
                const gainText = r.shares > 0
                    ? `Modeled +${formatInr(item.scenarioGain, 2)}`
                    : '0 shares modeled';
                pill.append(
                    el('span', 'sb-sim-rmultiple-lbl', `${item.label} (+${item.multiple}× risk/sh)`),
                    el('strong', 'sb-sim-rmultiple-price', formatInr(item.price, 2)),
                    el('span', 'sb-sim-rmultiple-gain', gainText)
                );
                rGrid.append(pill);
            });
            rWrap.append(rGrid);
            state.outWrap.append(grid, rWrap, notes);
        } else {
            state.outWrap.append(grid, notes);
        }
        return evalOut;
    }

    function addDlRow(dl, label, valueText, tone) {
        const row = el('div', 'sb-tr-dl-row');
        row.append(el('dt', '', label), el('dd', tone ? `sb-tr-tone-${tone}` : '', valueText));
        dl.append(row);
    }

    let patternBySymbolPromise = null;
    async function sha256Hex(rawBuffer) {
        if (!globalThis.crypto?.subtle) return '';
        const digest = await globalThis.crypto.subtle.digest('SHA-256', rawBuffer);
        return [...new Uint8Array(digest)].map(v => v.toString(16).padStart(2, '0')).join('');
    }

    async function loadVerifiedPatternIndex(expectedSession) {
        const pin = document.getElementById('patterns-release')?.dataset;
        if (!expectedSession || pin?.session !== expectedSession || !/^[a-f0-9]{64}$/.test(pin.indexSha256 || '')) return null;
        if (!patternBySymbolPromise) {
            patternBySymbolPromise = (async () => {
                try {
                    const idxRes = await fetch('/pro-research/patterns/index.json', { cache: 'no-cache' });
                    if (!idxRes.ok) return { status: 'UNAVAILABLE', reason: 'PATTERN_INDEX_NOT_PUBLISHED', symbols: {} };
                    const manifestBytes = await idxRes.arrayBuffer();
                    if (await sha256Hex(manifestBytes) !== pin.indexSha256) {
                        return { status: 'UNAVAILABLE', reason: 'PATTERN_MANIFEST_CHECKSUM_MISMATCH', symbols: {} };
                    }
                    const manifest = JSON.parse(new TextDecoder().decode(manifestBytes));
                    if (manifest.contract !== 'STOCKME_PATTERNS_RESEARCH_V1' || manifest.session !== expectedSession) {
                        return { status: 'UNAVAILABLE', reason: 'PATTERN_MANIFEST_MISMATCH', symbols: {} };
                    }
                    const symMeta = manifest?.symbol_index;
                    if (symMeta?.path !== 'pro-research/patterns/by_symbol_v1.json' || !/^[a-f0-9]{64}$/.test(symMeta.sha256 || '')) {
                        return {
                            status: 'UNAVAILABLE',
                            reason: 'PATTERN_SYMBOL_INDEX_NOT_PUBLISHED',
                            session: manifest?.session || null,
                            availableFamilies: Object.entries(manifest?.families || {})
                                .filter(([, m]) => m?.status === 'AVAILABLE')
                                .map(([slug]) => slug),
                            symbols: {},
                        };
                    }
                    const symRes = await fetch('/' + symMeta.path, { cache: 'no-cache' });
                    if (!symRes.ok) return { status: 'UNAVAILABLE', reason: 'PATTERN_SYMBOL_FILE_MISSING', symbols: {} };
                    const raw = await symRes.arrayBuffer();
                    const actualSha = await sha256Hex(raw);
                    if (actualSha !== symMeta.sha256) {
                        return { status: 'UNAVAILABLE', reason: 'PATTERN_SYMBOL_CHECKSUM_MISMATCH', symbols: {} };
                    }
                    const doc = JSON.parse(new TextDecoder().decode(raw));
                    if (doc?.contract !== 'PATTERN_BY_SYMBOL_V1' || doc.session !== manifest.session || doc.gold_run_id !== manifest.gold_run_id) {
                        return { status: 'UNAVAILABLE', reason: 'PATTERN_SYMBOL_CONTRACT_MISMATCH', symbols: {} };
                    }
                    const enabled = new Set(
                        Object.entries(manifest?.families || {})
                            .filter(([, m]) => m?.status === 'AVAILABLE')
                            .map(([slug]) => slug)
                    );
                    return {
                        status: 'AVAILABLE',
                        session: doc.session || manifest?.session || null,
                        researchStage: manifest.research_stage,
                        availableFamilies: [...enabled],
                        symbols: doc.symbols && typeof doc.symbols === 'object' ? doc.symbols : {},
                    };
                } catch (_) {
                    return { status: 'UNAVAILABLE', reason: 'PATTERN_INDEX_LOAD_ERROR', symbols: {} };
                }
            })();
        }
        const loaded = await patternBySymbolPromise;
        if (loaded.status === 'AVAILABLE' && loaded.session !== expectedSession) {
            return { ...loaded, status: 'UNAVAILABLE', reason: `PATTERN_SESSION_MISMATCH_${loaded.session}`, symbols: {} };
        }
        return loaded;
    }

    function fillBenchmarkPanel(panel, stock, benchDoc) {
        panel.replaceChildren();
        panel.append(el('h3', 'sb-tr-panel-title', 'NIFTY 50 benchmark context'));
        if (!benchDoc || benchDoc.status !== 'AVAILABLE' || !Array.isArray(benchDoc.series) || !benchDoc.series.length) {
            const latestStr = benchDoc?.latest_session ? ` (latest verified session: ${benchDoc.latest_session})` : '';
            const msg = `${formatWithheldReason(benchDoc?.reason || 'BENCHMARK_UNAVAILABLE', stock)}${latestStr}`;
            panel.append(el('p', 'sb-tr-meta-date', msg));
            return;
        }
        const cmp = computeBenchmarkComparison(stock.candles || [], benchDoc.series, {
            indexName: benchDoc.index_name || 'NIFTY 50',
            returnVariant: benchDoc.return_variant || 'PRICE_RETURN',
            basisCompatible: seriesEligibility(stock.candles || [], stock).price && benchDoc.return_variant === 'PRICE_RETURN',
        });
        if (cmp.status !== 'AVAILABLE') {
            const latestStr = cmp.latestBenchmarkDate ? ` (benchmark through ${cmp.latestBenchmarkDate})` : '';
            panel.append(el('p', 'sb-tr-meta-date', `${formatWithheldReason(cmp.reason, stock)}${latestStr}`));
            return;
        }
        const dl = el('dl', 'sb-tr-dl');
        const relDelta = cmp.latestRelativeValue - 100;
        addDlRow(dl, `${cmp.indexName} rel index`, `${cmp.latestRelativeValue.toFixed(1)} (${formatSignedPct(relDelta, 1)})`, relDelta >= 0 ? 'positive' : 'negative');
        addDlRow(dl, '63-session beta', cmp.beta?.status === 'AVAILABLE' ? cmp.beta.value.toFixed(2) : formatWithheldReason(cmp.beta?.reason, stock));
        panel.append(dl, el('p', 'sb-tr-meta-date', `Aligned ${cmp.alignedCount} sessions (${cmp.startDate} to ${cmp.endDate}) · ${cmp.returnVariant === 'TOTAL_RETURN' ? 'Total Return' : 'Price Return'}.`));
    }

    function fillPatternPanel(panel, symbol, patternDoc, stock) {
        panel.replaceChildren();
        panel.append(el('h3', 'sb-tr-panel-title', 'Published pattern context'));
        if (!patternDoc || patternDoc.status !== 'AVAILABLE') {
            panel.append(el('p', 'sb-tr-meta-date', formatWithheldReason(patternDoc?.reason || 'PATTERN_SYMBOL_INDEX_NOT_PUBLISHED', stock)));
            return;
        }
        const dl = el('dl', 'sb-tr-dl');
        const enabledSet = new Set(patternDoc.availableFamilies || []);
        const rawEntries = Array.isArray(patternDoc.symbols?.[symbol]) ? patternDoc.symbols[symbol] : [];
        const visibleEntries = rawEntries.filter(item => item && enabledSet.has(item.family));
        if (!visibleEntries.length) {
            addDlRow(dl, 'Published matches', 'No active match');
            panel.append(dl, el('p', 'sb-tr-meta-date', `Snapshot ${patternDoc.session} · checked across ${enabledSet.size} active pattern families.`));
            return;
        }
        visibleEntries.forEach(item => {
            const stateLabel = String(item.state || 'PUBLISHED').replaceAll('_', ' ');
            addDlRow(dl, item.title || item.family, stateLabel);
        });
        const stage = patternDoc.researchStage === 'PREVIEW' ? 'Research preview' : 'Research snapshot';
        panel.append(dl, el('p', 'sb-tr-meta-date', `${stage} · ${patternDoc.session}`));
    }

    function appendMethodologyDisclosure(container, analysis) {
        const disc = el('details', 'sb-tr-disclosure');
        disc.append(el('summary', '', 'Data basis & formula methodology'));
        const body = el('div', 'sb-tr-disclosure-body');
        body.append(
            el('p', '', `Series basis: Price=${analysis.priceBasis} · Volume=${analysis.volumeBasis} · Window=${analysis.firstSession || '—'} to ${analysis.lastSession || '—'} (${analysis.validBarsCount} sessions).`),
            el('p', '', 'Volume ratio compares latest session volume to unrounded trailing 20-session mean (including displayed bar); >1.5× requires at least floor(1.5 × mean) + 1 whole shares.'),
            el('p', '', 'Wilder ATR(14) seeds from first 14 true ranges (>=15 bars). ADR(20) is mean((High − Low) / Low × 100) over 20 sessions. Contraction divides 10-session high/low range by 30-session range. Up/down volume compares 20 close-to-close changes excluding flat closes.'),
            el('p', '', 'NIFTY 50 relative performance and 63-session beta require a current certified benchmark series for this market date and remain withheld until benchmark recovery completes.')
        );
        disc.append(body);
        container.append(disc);
    }

    function appendContextGrid(stripWrap, host, stock) {
        const ctxGrid = el('div', 'sb-tr-context-grid');
        const benchPanel = el('div', 'sb-tr-panel');
        const patternPanel = el('div', 'sb-tr-panel');
        ctxGrid.append(benchPanel, patternPanel);
        stripWrap.append(ctxGrid);

        const symToken = stock.symbol || '';
        host.dataset.sbContextSymbol = symToken;
        if (stock.benchmark_data) {
            fillBenchmarkPanel(benchPanel, stock, stock.benchmark_data);
        } else {
            fillBenchmarkPanel(benchPanel, stock, { status: 'UNAVAILABLE', reason: 'AWAITING_BENCHMARK_CHECK' });
            if (typeof root.StockerboardData?.benchmark === 'function' && (stock.candles || []).length >= 2) {
                root.StockerboardData.benchmark().then(doc => {
                    if (host.dataset.sbContextSymbol === symToken && benchPanel.isConnected) {
                        fillBenchmarkPanel(benchPanel, stock, doc);
                    }
                }).catch(() => {});
            }
        }

        if (stock.pattern_context) {
            fillPatternPanel(patternPanel, symToken, stock.pattern_context, stock);
        } else {
            fillPatternPanel(patternPanel, symToken, { status: 'UNAVAILABLE', reason: 'CHECKING_PATTERNS' }, stock);
            const sessionTarget = stock.market_session_date || stock.price_as_of || null;
            if (symToken) {
                loadVerifiedPatternIndex(sessionTarget).then(doc => {
                    if (host.dataset.sbContextSymbol === symToken && patternPanel.isConnected) {
                        fillPatternPanel(patternPanel, symToken, doc, stock);
                    }
                }).catch(() => {});
            }
        }
    }

    function renderTechnicalStrip(host, stock, analysis) {
        const stripWrap = el('div', '');
        if (!stock) {
            stripWrap.append(el('p', 'sb-tr-status-banner', 'Select a company to view verified daily EOD observations.'));
            host.replaceChildren(stripWrap);
            return;
        }
        if (analysis.blocked || (!analysis.priceEligible && !analysis.volumeEligible)) {
            const reasonText = analysis.blocked
                ? `Detailed technical indicators withheld: ${formatWithheldReason(analysis.blockReason, stock)}`
                : formatWithheldReason(analysis.withheldReason || 'ADJUSTMENT_BASIS_UNVERIFIED', stock);
            const panel = el('div', 'sb-tr-panel');
            panel.append(el('h3', 'sb-tr-panel-title', 'Technical indicators status'));
            panel.append(el('p', `sb-tr-status-banner${analysis.blocked ? ' is-warn' : ''}`, `${reasonText} Published price quotes, valuation multiples, and the cash sizing calculator above remain active.`));
            const hasRange = stock.low_52w > 0 && stock.high_52w >= stock.low_52w;
            if (hasRange && !analysis.blocked) {
                const dlRange = el('dl', 'sb-tr-dl');
                const rangeLabel = stock.price_range_meta?.coverage === 'FULL_YEAR' ? '52-week range' : 'Observed range';
                addDlRow(dlRange, rangeLabel, `${formatInr(stock.low_52w)} – ${formatInr(stock.high_52w)}`);
                if (parseFiniteNumber(stock.dist_52w_pct) !== null) {
                    addDlRow(dlRange, 'From period high', formatSignedPct(stock.dist_52w_pct));
                }
                panel.append(dlRange);
            }
            stripWrap.append(panel);
            if (!analysis.blocked) {
                appendContextGrid(stripWrap, host, stock);
                appendMethodologyDisclosure(stripWrap, analysis);
            }
            host.replaceChildren(stripWrap);
            return;
        }

        const grid = el('div', 'sb-tr-strip');

        // Col 1: Volume & Liquidity
        const colVol = el('div', 'sb-tr-panel');
        colVol.append(el('h3', 'sb-tr-panel-title', 'Volume & traded value'));
        const dlVol = el('dl', 'sb-tr-dl');
        const v = analysis.volume;
        const volUnavailable = v.status !== 'AVAILABLE' ? (v.reason?.startsWith('REQUIRES_') ? `Needs ≥ 20 bars (${analysis.validBarsCount})` : 'Withheld') : null;
        addDlRow(dlVol, '20-session ratio', v.status === 'AVAILABLE' ? v.ratioFormatted : volUnavailable);
        addDlRow(dlVol, '20-session avg vol', v.status === 'AVAILABLE' ? `${formatShares(v.avgVolume20)} sh` : volUnavailable);
        addDlRow(dlVol, 'Strict >1.5× shares', v.status === 'AVAILABLE' ? `${formatShares(v.threshold15xShares)} sh` : volUnavailable);
        addDlRow(dlVol, '20D estimated traded value', analysis.tradedValue20.status === 'AVAILABLE' ? `₹${analysis.tradedValue20.avgTurnoverCr.toFixed(2)} Cr` : (analysis.validBarsCount < 20 ? `Needs ≥ 20 bars` : 'Unavailable'));
        const ud = analysis.upDownVolume20;
        addDlRow(dlVol, '20D up/down vol', ud.status === 'AVAILABLE' ? `${ud.ratio.toFixed(2)}×` : (analysis.validBarsCount < 21 ? `Needs ≥ 21 bars` : 'Unavailable'));
        colVol.append(dlVol);

        // Col 2: Volatility & Range Contraction
        const colAtr = el('div', 'sb-tr-panel');
        colAtr.append(el('h3', 'sb-tr-panel-title', 'Volatility & range'));
        const dlAtr = el('dl', 'sb-tr-dl');
        addDlRow(dlAtr, 'Wilder ATR (14)', analysis.atr14.status === 'AVAILABLE' ? `${formatInr(analysis.atr14.atr)} (${analysis.atr14.atrPct.toFixed(2)}%)` : `Needs ≥ 15 bars (${analysis.validBarsCount})`);
        addDlRow(dlAtr, '20-session ADR', analysis.adr20.status === 'AVAILABLE' ? `${analysis.adr20.adrPct.toFixed(2)}%` : `Needs ≥ 20 bars`);
        addDlRow(dlAtr, '10/30D contraction', analysis.contraction10v30.status === 'AVAILABLE' ? `${analysis.contraction10v30.ratio.toFixed(2)}×` : `Needs ≥ 30 bars`);
        const hasRange = stock.low_52w > 0 && stock.high_52w >= stock.low_52w;
        const rangeLabel = stock.price_range_meta?.coverage === 'FULL_YEAR' ? '52-week range' : 'Observed range';
        addDlRow(dlAtr, rangeLabel, hasRange ? `${formatInr(stock.low_52w)} – ${formatInr(stock.high_52w)}` : 'Unavailable');
        addDlRow(dlAtr, 'From period high', hasRange && parseFiniteNumber(stock.dist_52w_pct) !== null ? formatSignedPct(stock.dist_52w_pct) : 'Unavailable');
        colAtr.append(dlAtr);

        // Col 3: Moving Averages & Checklist
        const colMa = el('div', 'sb-tr-panel');
        colMa.append(el('h3', 'sb-tr-panel-title', 'Trend & moving averages'));
        const dlMa = el('dl', 'sb-tr-dl');
        for (const p of [20, 50, 150, 200]) {
            const item = analysis.sma.values[p];
            addDlRow(dlMa, `${p}D SMA`, item?.status === 'AVAILABLE' ? `${formatInr(item.value)} (${formatSignedPct(item.distPct, 1)})` : `Needs ≥ ${p} bars`,
                item?.status === 'AVAILABLE' ? (item.distPct >= 0 ? 'positive' : 'negative') : null);
        }
        const slope = analysis.sma.sma200Slope;
        addDlRow(dlMa, '200D SMA 20-bar trend', slope?.status === 'AVAILABLE' ? slope.direction.toLowerCase() : 'Needs ≥ 220 bars',
            slope?.status === 'AVAILABLE' ? (slope.direction === 'RISING' ? 'positive' : (slope.direction === 'FALLING' ? 'negative' : null)) : null);
        colMa.append(dlMa);

        grid.append(colVol, colAtr, colMa);
        stripWrap.append(grid);

        // Checklist card (7 objective rules when qualified)
        const chk = analysis.trendChecklist;
        const chkPanel = el('div', 'sb-tr-panel');
        const chkTitle = chk.status === 'AVAILABLE'
            ? `Technical trend checklist · 7 rules (${chk.passedCount}/7 met)`
            : 'Technical trend checklist · 7 rules';
        chkPanel.append(el('h3', 'sb-tr-panel-title', chkTitle));
        if (chk.status === 'AVAILABLE') {
            const list = el('ul', 'sb-tr-checklist-list');
            chk.items.forEach(item => {
                const li = el('li', 'sb-tr-checklist-item');
                li.append(el('span', '', item.label), el('strong', item.passed ? 'sb-tr-tone-positive' : 'sb-tr-tone-negative', item.passed ? 'Met' : 'Not met'));
                list.append(li);
            });
            chkPanel.append(list, el('p', 'sb-tr-meta-date', chk.excludesBenchmarkNote || ''));
        } else {
            const detail = chk.reason && !/^[A-Z0-9_]+$/.test(chk.reason)
                ? chk.reason
                : formatWithheldReason(chk.reason, stock);
            const suffix = chk.excludesBenchmarkNote ? ` ${chk.excludesBenchmarkNote}` : '';
            chkPanel.append(el('p', 'sb-tr-meta-date', `Checklist unavailable: ${detail}.${suffix}`));
        }
        stripWrap.append(chkPanel);

        // Phase 3A & 3B Read-Only Context (Benchmark + Verified Pattern Status)
        appendContextGrid(stripWrap, host, stock);
        appendMethodologyDisclosure(stripWrap, analysis);

        host.replaceChildren(stripWrap);
    }

    function mountSurface(surface, stock) {
        const ids = createCalculatorIds(surface);
        const card = document.getElementById(ids.root) || (surface === 'dossier' ? document.querySelector('#stockDossierView .fresher-edu-card') : null);
        if (!card) return;
        if (!card.id) card.id = ids.root;

        const existingState = activeStates.get(surface);
        const symbolChanged = existingState && existingState.currentSymbol && stock?.symbol && existingState.currentSymbol !== stock.symbol;

        let techStripHost = card.querySelector('.sb-tr-strip-host');
        if (!card.dataset.sbTrMounted) {
            card.dataset.sbTrMounted = '1';
            card.replaceChildren();

            const header = el('div', 'sb-tr-header');
            const titleWrap = el('div', 'sb-tr-title-wrap');
            titleWrap.append(el('span', '', 'Technical observations & risk sizing'));
            titleWrap.append(el('span', 'fresher-sebi-tag', 'Educational research · Non-advisory'));
            const dateChip = el('span', 'sb-tr-meta-date');
            dateChip.id = `${ids.root}DateBasis`;
            header.append(titleWrap, dateChip);

            techStripHost = el('div', 'sb-tr-strip-host');
            const simBox = buildSimulatorNode(surface);
            card.append(header, simBox, techStripHost);
        }

        const st = activeStates.get(surface);
        if (symbolChanged && st) {
            // Clear stock-specific manual scenario entry/stop when switching securities cleanly
            st.entryInput.value = '';
            st.stopInput.value = '';
        }
        if (st) st.currentSymbol = stock?.symbol || null;

        const hasRangeOrMetrics = Boolean(
            (stock?.high_52w != null && stock.high_52w > 0)
            || stock?.momentum_score !== null && stock?.momentum_score !== undefined
            || stock?.volume_multiplier
        );
        const inferredBlockedReason = (
            stock?.source === 'CURRENT_CERTIFIED_MARKET_AND_FINANCIAL_EXPORTS'
            && Array.isArray(stock?.candles) && stock.candles.length >= 2
            && !hasRangeOrMetrics && !stock?.data_provenance
        ) ? 'ANALYTICS_WITHHELD_IN_RELEASE' : null;

        const analysis = computeTechnicalMetrics(stock?.candles || [], {
            symbol: stock?.symbol,
            priceAsOf: stock?.price_as_of,
            marketSessionDate: stock?.market_session_date,
            analyticsStatus: stock?.analytics_status,
            analyticsReason: stock?.analytics_reason,
            dataProvenance: stock?.data_provenance,
            goldAvgVolume20: stock?.avg_volume_20,
            inferredBlockedReason,
            hasRangeOrMetrics,
            hasFull52wHistory: stock?.price_range_meta?.coverage === 'FULL_YEAR',
            low52w: stock?.low_52w,
            high52w: stock?.high_52w,
            historyError: stock?.history_error,
        });
        if (st) {
            st.currentStock = stock || null;
            st.latestAnalysis = analysis;
        }

        const dateChip = card.querySelector(`#${ids.root}DateBasis`);
        if (dateChip) {
            dateChip.textContent = stock?.price_as_of
                ? `EOD ${stock.price_as_of} · ${analysis.validBarsCount} bars`
                : 'Awaiting session date';
        }

        renderReferenceChips(surface);
        renderTechnicalStrip(techStripHost, stock, analysis);
        renderCalculatorResult(surface);
        return analysis;
    }

    function updateBentoCards(stock, analysis) {
        const setTxt = (id, text) => { const n = document.getElementById(id); if (n) n.textContent = text; };

        const volVal = document.getElementById('dossierVolVal');
        const volSub = document.getElementById('dossierVolSub');
        if (volVal) {
            if (analysis?.volume?.status === 'AVAILABLE') {
                volVal.textContent = analysis.volume.ratioFormatted;
                if (volSub) {
                    volSub.textContent = `Latest ${formatShares(analysis.volume.latestVolume)} vs ${formatShares(analysis.volume.avgVolume20)} (20D avg) · >1.5× threshold: ${formatShares(analysis.volume.threshold15xShares)} sh`;
                }
            } else {
                const hasPublishedMult = Boolean(stock?.volume_multiplier && !analysis?.blocked);
                volVal.textContent = hasPublishedMult ? String(stock.volume_multiplier).replace(/x$/i, '×') : '—';
                if (volSub) {
                    if (analysis?.blocked) {
                        volSub.textContent = formatWithheldReason(analysis.blockReason, stock);
                    } else if (hasPublishedMult) {
                        const dateStr = stock?.price_as_of ? `EOD ${stock.price_as_of}` : 'snapshot';
                        volSub.textContent = `Published screener ratio (${dateStr}) · ${formatWithheldReason(analysis?.volume?.reason || 'ADJUSTMENT_BASIS_UNVERIFIED', stock)}`;
                    } else {
                        volSub.textContent = formatWithheldReason(analysis?.volume?.reason || 'REQUIRES_20_SESSIONS_HAS_0', stock);
                    }
                }
            }
        }

        const regimeVal = document.getElementById('dossierRegimeVal');
        const regimeSub = document.getElementById('dossierRegimeSub');
        if (regimeVal && regimeSub) {
            if (analysis?.blocked) {
                regimeVal.textContent = 'Analytics withheld';
                regimeVal.style.color = 'var(--tr-warn)';
                regimeSub.textContent = formatWithheldReason(analysis.blockReason, stock);
            } else {
                const dist = parseFiniteNumber(stock?.dist_52w_pct);
                const fullYear = stock?.price_range_meta?.coverage === 'FULL_YEAR';
                if (fullYear && dist !== null && dist >= -0.5) {
                    regimeVal.textContent = 'At 52-week high';
                    regimeVal.style.color = 'var(--tr-positive)';
                    regimeSub.textContent = `Within 0.5% of 52-week high · EOD ${stock.price_as_of || '—'}`;
                } else if (fullYear && dist !== null && dist >= -3.5) {
                    regimeVal.textContent = 'Near 52-week high';
                    regimeVal.style.color = 'var(--tr-accent-ink)';
                    regimeSub.textContent = `${Math.abs(dist).toFixed(1)}% below 52-week high · EOD ${stock.price_as_of || '—'}`;
                } else if (stock?.price_as_of) {
                    regimeVal.textContent = 'No near-high flag';
                    regimeVal.style.color = 'var(--tr-text)';
                    regimeSub.textContent = `EOD close basis ${stock.price_as_of}`;
                } else {
                    regimeVal.textContent = 'Unavailable';
                    regimeVal.style.color = 'var(--tr-muted)';
                    regimeSub.textContent = 'Session snapshot unavailable';
                }
            }
        }

        const momVal = document.getElementById('dossierMomVal');
        const momSub = document.getElementById('dossierMomSub');
        if (momVal && momSub) {
            const mom = parseFiniteNumber(stock?.momentum_score);
            if (analysis?.blocked || mom === null) {
                momVal.textContent = '—';
                momSub.textContent = analysis?.blocked ? formatWithheldReason(analysis.blockReason, stock) : 'Proximity score unavailable';
            } else {
                momVal.textContent = `${mom}/100`;
                momSub.textContent = `52-week high proximity measure · ${stock?.price_as_of || 'dated EOD'}`;
            }
        }

        updateValuationCard(stock || {});
    }

    function renderDossierPanel(stock) {
        const analysis = mountSurface('dossier', stock);
        updateBentoCards(stock, analysis);
        return analysis;
    }

    function renderDrawerPanel(stock) {
        return mountSurface('drawer', stock);
    }

    function bootstrap() {
        mountSurface('dossier', null);
        const drawer = document.getElementById('stockDrawer');
        if (document.getElementById('drawerEduCard') && drawer && !drawer.hidden) {
            mountSurface('drawer', null);
        }
    }

    if (typeof document !== 'undefined') {
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', bootstrap);
        } else {
            bootstrap();
        }
    }

    return {
        ANALYZER_VERSION,
        RISK_PRESETS,
        evaluateScenarioSizing,
        computeRMultipleTargets,
        computeScenarioReferenceLevels,
        deriveStopReferencePrice,
        computeTechnicalMetrics,
        computeBenchmarkComparison,
        computeSmaSeries,
        seriesEligibility,
        validatePositiveInrInput,
        renderDossierPanel,
        renderDrawerPanel,
        renderCalculatorResult,
        updateValuationCard,
        readRiskPreset,
        writeRiskPreset,
        readCashPrefs,
        writeCashPrefs,
        _resetPatternIndexCacheForTest: () => { patternBySymbolPromise = null; },
    };
}));
