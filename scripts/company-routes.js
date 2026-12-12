(function (root) {
    'use strict';

    const legacyPages = {
        overview: 'stockerboard_company_overview.html',
        financials: 'stockerboard_financials_tab.html',
        valuation: 'stockerboard_valuation_tab.html',
        peers: 'stockerboard_peers_tab.html',
        filings: 'stockerboard_filings_tab.html'
    };
    const validSymbol = /^[A-Z0-9&_.-]{1,40}$/;
    let registry;

    function normalizeTab(rawTab) {
        const key = String(rawTab || 'overview').trim().toLowerCase();
        return Object.hasOwn(legacyPages, key) ? key : 'overview';
    }

    function legacyUrl(symbol, tab) {
        return `/${legacyPages[normalizeTab(tab)]}?symbol=${encodeURIComponent(symbol)}`;
    }

    async function companyUrl(rawSymbol, tab = 'overview') {
        const symbol = String(rawSymbol || '').trim().toUpperCase();
        if (!validSymbol.test(symbol) || symbol.includes('..')) return '/stocks/';
        const safeTab = normalizeTab(tab);
        registry ||= fetch('/company_slug_registry_v1.json', { cache: 'no-cache' })
            .then(response => response.ok ? response.json() : null)
            .catch(() => null);
        const data = await registry;
        const lowerSym = symbol.toLowerCase();
        const company = Array.isArray(data?.companies) && data.companies.find(row =>
            row.status === 'ACTIVE_PILOT' && (
                row.symbol === symbol
                || row.canonical_slug?.toLowerCase() === lowerSym
                || row.legacy_symbols?.includes(symbol)
                || row.aliases?.some(a => String(a).toLowerCase() === lowerSym)
            ));
        const slug = company?.canonical_slug;
        if (typeof slug !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
            return legacyUrl(symbol, safeTab);
        }
        return `/stocks/${slug}/${safeTab === 'overview' ? '' : `?tab=${safeTab}`}`;
    }

    root.StockerboardCompanyRoutes = { companyUrl, normalizeTab, legacyUrl };
    if (typeof module !== 'undefined') module.exports = { companyUrl, normalizeTab, legacyUrl };
    if (!root.location) return;
    const pathTab = Object.keys(legacyPages).find(key => root.location.pathname === `/${legacyPages[key]}`);
    const params = new URLSearchParams(root.location.search || '');
    const hashSymbol = (root.location.hash || '').match(/^#stock\/([^/]+)$/)?.[1];
    let symbol = params.get('symbol');
    if (!symbol && hashSymbol) {
        try { symbol = decodeURIComponent(hashSymbol); } catch (_) { return; }
    }
    const reqTab = params.get('tab') || pathTab;
    if (pathTab && symbol) {
        companyUrl(symbol, reqTab).then(url => {
            if (url.startsWith('/stocks/') && url !== '/stocks/') root.location.replace(url);
        });
    }
})(typeof window !== 'undefined' ? window : globalThis);
