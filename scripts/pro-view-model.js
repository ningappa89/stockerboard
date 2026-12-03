(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) {
        module.exports = api;
    }
    if (root) {
        root.StockerboardProViewModel = api;
    }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    const VIEW_MODEL_VERSION = 'PRO_VM_V1';
    const SUPPORTED_VERSIONS = Object.freeze([VIEW_MODEL_VERSION]);
    const SCREENER_COL_PRESETS = Object.freeze({
        balanced: ['watch', 'company', 'setup', 'price', 'position', 'volmult', 'pe', 'roe'],
        technical: ['watch', 'company', 'symbol', 'setup', 'sector', 'price', 'high52', 'position', 'volume', 'volmult', 'pe', 'roe'],
    });
    const SECTOR_MISSING_LABEL = 'Sector unavailable';

    function validateVersion(version) {
        return SUPPORTED_VERSIONS.includes(String(version || ''));
    }

    function parseFinite(value) {
        if (value === null || value === undefined || typeof value === 'boolean') return null;
        if (typeof value === 'number') return Number.isFinite(value) ? value : null;
        const cleaned = String(value).trim();
        if (!cleaned || /^(?:n\/?a|na|null|undefined|—|-|--)$/i.test(cleaned)) return null;
        const normalized = cleaned.replace(/[₹,\s]/g, '').replace(/(?:%|x|×)$/i, '');
        if (!normalized) return null;
        const parsed = Number(normalized);
        return Number.isFinite(parsed) ? parsed : null;
    }

    function formatInr(value, fallback) {
        const parsed = parseFinite(value);
        if (parsed === null) return fallback !== undefined ? fallback : 'Unavailable';
        return '₹' + parsed.toLocaleString('en-IN', {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
        });
    }

    function formatPercent(value, options) {
        const opts = options || {};
        const digits = Number.isInteger(opts.digits) ? opts.digits : 2;
        const fallback = opts.fallback !== undefined ? opts.fallback : 'Unavailable';
        const parsed = parseFinite(value);
        if (parsed === null) return fallback;
        const fixed = parsed.toFixed(digits);
        const prefix = opts.signed && parsed > 0 ? '+' : '';
        return `${prefix}${fixed}%`;
    }

    function formatMultiple(value, options) {
        const opts = options || {};
        const digits = Number.isInteger(opts.digits) ? opts.digits : 2;
        const fallback = opts.fallback !== undefined ? opts.fallback : 'Unavailable';
        const parsed = parseFinite(value);
        if (parsed === null) return fallback;
        return `${parsed.toFixed(digits)}×`;
    }

    function formatShares(value, fallback) {
        const parsed = parseFinite(value);
        if (parsed === null) return fallback !== undefined ? fallback : 'Unavailable';
        return Math.round(parsed).toLocaleString('en-IN');
    }

    function normalizeIdentity(raw) {
        const symbol = String(raw.symbol || '').trim().toUpperCase();
        const rawSector = typeof raw.sector === 'string' ? raw.sector.trim() : '';
        const classified = Boolean(rawSector) && rawSector !== SECTOR_MISSING_LABEL;
        return {
            symbol,
            companyId: raw.company_id || raw.companyId || null,
            name: String(raw.company_name || raw.name || symbol || 'Unnamed security').trim(),
            sector: classified ? rawSector : null,
            sectorLabel: classified ? rawSector : SECTOR_MISSING_LABEL,
            classificationStatus: classified ? 'CLASSIFIED' : 'UNCLASSIFIED',
        };
    }

    function normalizeQuote(raw, context) {
        const ctx = context || {};
        if (ctx.loadError || raw.quote_status === 'LOAD_ERROR') {
            return {
                value: null,
                formatted: 'Load error',
                asOf: null,
                releaseAsOf: ctx.releaseAsOf || null,
                differsFromRelease: false,
                status: 'LOAD_ERROR',
            };
        }
        const value = parseFinite(raw.cmp ?? raw.price ?? raw.close);
        const asOf = raw.price_as_of || raw.quote_as_of || ctx.releaseAsOf || null;
        const releaseAsOf = ctx.releaseAsOf || null;
        const differsFromRelease = Boolean(asOf && releaseAsOf && asOf !== releaseAsOf);
        if (value === null || value <= 0) {
            return {
                value: null,
                formatted: 'Unavailable',
                asOf,
                releaseAsOf,
                differsFromRelease,
                status: 'UNAVAILABLE',
            };
        }
        return {
            value,
            formatted: formatInr(value),
            asOf,
            releaseAsOf,
            differsFromRelease,
            status: 'AVAILABLE',
        };
    }

    function computeRange(raw, context) {
        const ctx = context || {};
        const price = parseFinite(raw.cmp ?? raw.price ?? raw.close);
        const low = parseFinite(raw.low_52w ?? raw.low);
        const high = parseFinite(raw.high_52w ?? raw.high);
        const quoteAsOf = raw.price_as_of || raw.quote_as_of || ctx.releaseAsOf || null;
        const explicitRangeAsOf = raw.range_as_of || null;
        const partial = ['PARTIAL', 'PARTIAL_OBSERVED', 'PARTIAL_HISTORY'].includes(raw.range_coverage)
            || raw.partial_history === true
            || raw.has_full_52w_history === false
            || (parseFinite(raw.range_sessions) !== null && parseFinite(raw.range_sessions) < 200);
        const full = !partial && (['FULL_52W', 'FULL_YEAR'].includes(raw.range_coverage) || raw.has_full_52w_history === true);
        const coverage = full ? 'FULL_52W' : (partial ? 'PARTIAL_OBSERVED' : 'UNKNOWN');
        const periodNoun = full ? '52W high' : 'observed high';
        const label = full ? '52W position' : 'Observed range';

        if (raw.range_status === 'UNAVAILABLE' || (explicitRangeAsOf && quoteAsOf && explicitRangeAsOf !== quoteAsOf)) {
            return {
                low,
                high,
                asOf: explicitRangeAsOf,
                coverage: 'UNAVAILABLE',
                positionPct: null,
                distanceBelowHighPct: null,
                signedDistPct: null,
                isAtHigh: false,
                label,
                distanceText: 'Unavailable',
                positionText: 'Unavailable',
                status: 'UNAVAILABLE',
                reason: raw.range_status === 'UNAVAILABLE' ? 'SOURCE_MISMATCH' : 'DATE_MISMATCH',
            };
        }

        const asOf = explicitRangeAsOf || quoteAsOf;

        // When explicit low & high exist, validate strictly and compute both measures directly.
        if (low !== null || high !== null) {
            if (price === null || price <= 0 || low === null || high === null || low < 0 || high <= 0 || high <= low || price < low || price > high) {
                return {
                    low,
                    high,
                    asOf,
                    coverage: 'UNAVAILABLE',
                    positionPct: null,
                    distanceBelowHighPct: null,
                    signedDistPct: null,
                    isAtHigh: false,
                    label,
                    distanceText: 'Unavailable',
                    positionText: 'Unavailable',
                    status: 'UNAVAILABLE',
                    reason: (price !== null && low !== null && high !== null && (price < low || price > high))
                        ? 'OUT_OF_BOUNDS'
                        : 'INVALID_OR_MISSING_RANGE',
                };
            }
            const span = high - low;
            const positionPct = 100 * (price - low) / span;
            const distanceBelowHighPct = 100 * (high - price) / high;
            const isAtHigh = Math.abs(high - price) < 1e-9 || distanceBelowHighPct < 0.005;
            const signedDistPct = -distanceBelowHighPct;
            const distanceText = isAtHigh
                ? (full ? 'At 52W high' : 'At observed high')
                : `${distanceBelowHighPct.toFixed(1)}% below ${periodNoun}`;
            return {
                low,
                high,
                asOf,
                coverage,
                positionPct: Number(positionPct.toFixed(2)),
                distanceBelowHighPct: isAtHigh ? 0 : Number(distanceBelowHighPct.toFixed(2)),
                signedDistPct: isAtHigh ? 0 : Number(signedDistPct.toFixed(2)),
                isAtHigh,
                label,
                distanceText,
                positionText: `${Math.round(positionPct)}%`,
                status: 'AVAILABLE',
                reason: null,
            };
        }

        // Canonical universe rows without high/low endpoints: normalize signed distance if valid, never fabricate position.
        const rawSigned = parseFinite(raw.dist_52w_pct);
        if (price !== null && price > 0 && rawSigned !== null && rawSigned <= 0 && rawSigned >= -100) {
            const distanceBelowHighPct = Math.abs(rawSigned);
            const isAtHigh = distanceBelowHighPct < 0.005;
            return {
                low: null,
                high: null,
                asOf,
                coverage,
                positionPct: null,
                distanceBelowHighPct: isAtHigh ? 0 : Number(distanceBelowHighPct.toFixed(2)),
                signedDistPct: isAtHigh ? 0 : Number((-distanceBelowHighPct).toFixed(2)),
                isAtHigh,
                label,
                distanceText: isAtHigh
                    ? (full ? 'At 52W high' : 'At observed high')
                    : `${distanceBelowHighPct.toFixed(1)}% below ${periodNoun}`,
                positionText: 'Unavailable',
                status: 'PARTIAL_DISTANCE_ONLY',
                reason: 'ENDPOINTS_UNAVAILABLE',
            };
        }

        return {
            low: null,
            high: null,
            asOf,
            coverage: 'UNAVAILABLE',
            positionPct: null,
            distanceBelowHighPct: null,
            signedDistPct: null,
            isAtHigh: false,
            label,
            distanceText: 'Unavailable',
            positionText: 'Unavailable',
            status: 'UNAVAILABLE',
            reason: 'MISSING_RANGE',
        };
    }

    function normalizeSignals(raw, context) {
        const ctx = context || {};
        if (raw.signal_status === 'UNAVAILABLE' || raw.signals_unavailable === true) {
            return {
                tags: [],
                primaryKey: null,
                primaryLabel: 'Setup unavailable',
                tableLabel: 'Setup unavailable',
                additionalCount: 0,
                evidenceDate: raw.signal_as_of || ctx.releaseAsOf || null,
                tooltip: 'Setup signal classification unavailable in this release',
                status: 'UNAVAILABLE',
            };
        }

        const hasFlagContract = (
            typeof raw.is_confluence === 'boolean'
            || typeof raw.is_vcp === 'boolean'
            || typeof raw.is_pocket_pivot === 'boolean'
            || typeof raw.is_stage2 === 'boolean'
            || typeof raw.is_compounder === 'boolean'
            || typeof raw.setup_type === 'string'
        );
        if (!hasFlagContract) {
            return {
                tags: [],
                primaryKey: null,
                primaryLabel: 'Setup unavailable',
                tableLabel: 'Setup unavailable',
                additionalCount: 0,
                evidenceDate: raw.signal_as_of || ctx.releaseAsOf || null,
                tooltip: 'Technical setup signals are not included in this population',
                status: 'UNAVAILABLE',
            };
        }

        const tags = [];
        if (raw.is_vcp === true) tags.push({ key: 'VCP', label: 'VCP', badgeClass: 'badge-vcp', preset: 'VCP' });
        if (raw.is_pocket_pivot === true) tags.push({ key: 'POCKET_PIVOT', label: 'Pocket Pivot', badgeClass: 'badge-pivot', preset: 'POCKET_PIVOT' });
        if (raw.is_stage2 === true) tags.push({ key: 'STAGE2', label: 'Stage 2 trend', badgeClass: 'badge-stage2', preset: 'STAGE2' });
        if (raw.is_compounder === true) tags.push({ key: 'HIGH_ROE', label: 'High ROE', badgeClass: 'badge-compounder', preset: 'HIGH_ROE' });

        const evidenceDate = raw.signal_as_of || raw.price_as_of || ctx.releaseAsOf || null;

        if (raw.is_confluence === true) {
            const detailLabels = tags.map(t => t.label).join(' + ');
            return {
                tags,
                primaryKey: 'CONFLUENCE',
                primaryLabel: 'Multi-Confluence',
                tableLabel: 'Multi-Confluence',
                additionalCount: Math.max(0, tags.length - 1),
                badgeClass: 'badge-confluence',
                preset: 'CONFLUENCE',
                evidenceDate,
                tooltip: detailLabels
                    ? `Multiple supported conditions (${tags.length}): ${detailLabels}${evidenceDate ? ' · ' + evidenceDate : ''}`
                    : `Multiple supported conditions${evidenceDate ? ' · ' + evidenceDate : ''}`,
                status: 'AVAILABLE',
            };
        }

        if (tags.length >= 1) {
            const first = tags[0];
            return {
                tags,
                primaryKey: first.key,
                primaryLabel: first.label,
                tableLabel: first.label,
                additionalCount: tags.length - 1,
                badgeClass: first.badgeClass,
                preset: first.preset,
                evidenceDate,
                tooltip: `${first.label}${evidenceDate ? ' · verified ' + evidenceDate : ''}`,
                status: 'AVAILABLE',
            };
        }

        return {
            tags: [],
            primaryKey: null,
            primaryLabel: 'No tagged setup',
            tableLabel: '—',
            additionalCount: 0,
            badgeClass: '',
            preset: null,
            evidenceDate,
            tooltip: 'No tagged setup condition in this snapshot',
            status: 'NO_TAGGED_SETUP',
        };
    }

    function normalizeMomentum(raw, context) {
        const ctx = context || {};
        const score = parseFinite(raw.momentum_score);
        // This screen's score is derived from distance to the high. A held
        // range must not leave its dependent score looking trustworthy.
        if (raw.signals_unavailable === true || raw.range_status === 'UNAVAILABLE'
                || score === null || score < 0 || score > 100) {
            return {
                score: null,
                formatted: 'Unavailable',
                band: 'unavailable',
                asOf: raw.price_as_of || ctx.releaseAsOf || null,
                policyVersion: ctx.policyVersion || raw.pro_policy || null,
                status: 'UNAVAILABLE',
            };
        }
        const band = score >= 85 ? 'strong' : (score >= 70 ? 'balanced' : 'neutral');
        return {
            score: Math.round(score),
            formatted: `${Math.round(score)}/100`,
            band,
            asOf: raw.price_as_of || ctx.releaseAsOf || null,
            policyVersion: ctx.policyVersion || raw.pro_policy || null,
            status: 'AVAILABLE',
        };
    }

    function normalizeVolume(raw, context) {
        const ctx = context || {};
        const rawShares = parseFinite(raw.volume_raw ?? raw.volume);
        const shares = rawShares !== null && rawShares >= 0 ? rawShares : null;
        const relativeMultiple = parseFinite(raw.volume_multiplier);
        const asOf = raw.price_as_of || ctx.releaseAsOf || null;
        return {
            shares,
            sharesFormatted: formatShares(shares),
            relativeMultiple: (relativeMultiple !== null && relativeMultiple >= 0) ? relativeMultiple : null,
            relativeFormatted: (relativeMultiple !== null && relativeMultiple >= 0)
                ? formatMultiple(relativeMultiple, { digits: 2 })
                : 'Unavailable',
            referencePeriod: '20-session average',
            asOf,
            status: (relativeMultiple !== null && relativeMultiple >= 0) ? 'AVAILABLE' : 'UNAVAILABLE',
        };
    }

    function normalizeFinancialMetric(key, raw, releaseAsOf, loadState) {
        if (loadState && loadState.ok === false) {
            return {
                value: null,
                formatted: 'Load error',
                status: 'LOAD_ERROR',
                priceAsOf: null,
                periodEnd: null,
                scope: null,
                reason: 'FETCH_FAILED',
                differsFromRelease: false,
            };
        }
        const statusObj = (raw.ratio_status && raw.ratio_status[key]) || null;
        const isValuation = key === 'pe' || key === 'pb';
        const priceAsOf = isValuation ? (raw.pe_price_as_of || raw.ratio_price_as_of || null) : null;
        const periodEnd = statusObj?.source_period || (!isValuation ? (raw.roe_period_end || null) : null);
        const scope = statusObj?.scope || null;
        const reason = statusObj?.reason || null;
        const rawValue = parseFinite(raw[key]);
        const contractStatus = statusObj?.status;

        const isUnavailableState = contractStatus && contractStatus !== 'AVAILABLE';
        if (isUnavailableState || rawValue === null) {
            return {
                value: null,
                formatted: '—',
                status: 'UNAVAILABLE',
                priceAsOf,
                periodEnd,
                scope,
                reason: reason || 'UNAVAILABLE',
                differsFromRelease: false,
            };
        }

        const staleValuation = isValuation && Boolean(
            raw.valuation_is_current === false
            || (priceAsOf && releaseAsOf && priceAsOf !== releaseAsOf)
        );
        const formatted = isValuation
            ? formatMultiple(rawValue, { digits: 2 })
            : formatPercent(rawValue, { digits: 2 });

        return {
            value: rawValue,
            formatted,
            status: staleValuation ? 'HISTORICAL' : 'AVAILABLE',
            priceAsOf,
            periodEnd,
            scope,
            reason: staleValuation ? 'HISTORICAL_VALUATION_DATE' : (reason || 'OK'),
            differsFromRelease: staleValuation,
        };
    }

    function normalizeStock(raw, context) {
        if (!raw || typeof raw !== 'object') {
            throw new TypeError('normalizeStock requires a stock record object');
        }
        const ctx = { ...(context || {}) };
        if (ctx.version && !validateVersion(ctx.version)) {
            throw new Error(`Unsupported display-model version: ${ctx.version}`);
        }
        const releaseAsOf = ctx.releaseAsOf || raw.session_date || null;
        ctx.releaseAsOf = releaseAsOf;
        return {
            version: VIEW_MODEL_VERSION,
            population: ctx.population || raw.population || 'technicalScreen',
            identity: normalizeIdentity(raw),
            quote: normalizeQuote(raw, ctx),
            range: computeRange(raw, ctx),
            momentum: normalizeMomentum(raw, ctx),
            volume: normalizeVolume(raw, ctx),
            signals: normalizeSignals(raw, ctx),
            financials: {
                pe: normalizeFinancialMetric('pe', raw, releaseAsOf, ctx.financialLoadState),
                pb: normalizeFinancialMetric('pb', raw, releaseAsOf, ctx.financialLoadState),
                roe: normalizeFinancialMetric('roe', raw, releaseAsOf, ctx.financialLoadState),
                roce: normalizeFinancialMetric('roce', raw, releaseAsOf, ctx.financialLoadState),
            },
            provenance: {
                releaseAsOf,
                ratioReleaseId: raw.ratio_source_release_id || ctx.ratioReleaseId || null,
                policyVersion: ctx.policyVersion || null,
            },
        };
    }

    function stockModelFromDataset(dataset, fallback) {
        if (!dataset) return null;
        const fb = fallback || {};
        // Preserve source status, scope, dates and partial-history metadata. An
        // explicitly empty dataset value clears a value; it cannot revive a stale fallback.
        const record = { ...fb };
        for (const [dataKey, key] of Object.entries({
            sym: 'symbol', name: 'company_name', sec: 'sector',
            priceAsOf: 'price_as_of', rangeAsOf: 'range_as_of',
            rangeCoverage: 'range_coverage', peDate: 'pe_price_as_of',
        })) {
            if (Object.hasOwn(dataset, dataKey)) record[key] = dataset[dataKey] || null;
        }
        for (const [dataKey, key] of Object.entries({
            cmp: 'cmp', high52: 'high_52w', low52: 'low_52w', dist: 'dist_52w_pct',
            mom: 'momentum_score', volraw: 'volume_raw', volmult: 'volume_multiplier',
            pe: 'pe', roe: 'roe', rangeSessions: 'range_sessions',
        })) {
            if (Object.hasOwn(dataset, dataKey)) record[key] = parseFinite(dataset[dataKey]);
        }
        for (const key of ['pe', 'roe']) {
            if (record[key] === -1 && record.ratio_status?.[key]?.status !== 'AVAILABLE') record[key] = null;
        }
        for (const [dataKey, key] of Object.entries({
            vcp: 'is_vcp', pivot: 'is_pocket_pivot', stage2: 'is_stage2',
            compounder: 'is_compounder', confluence: 'is_confluence',
        })) {
            if (Object.hasOwn(dataset, dataKey)) record[key] = dataset[dataKey] === '1';
        }
        if (Object.hasOwn(dataset, 'valuationState')) {
            record.valuation_is_current = dataset.valuationState === 'current';
        }
        return normalizeStock(record, { releaseAsOf: fb.session_date || null });
    }

    return {
        VIEW_MODEL_VERSION,
        SUPPORTED_VERSIONS,
        SCREENER_COL_PRESETS,
        SECTOR_MISSING_LABEL,
        validateVersion,
        parseFinite,
        formatInr,
        formatPercent,
        formatMultiple,
        formatShares,
        computeRange,
        normalizeSignals,
        normalizeStock,
        stockModelFromDataset,
    };
}));
