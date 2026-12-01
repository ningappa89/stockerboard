(function (root) {
    'use strict';
    function boot() {
        if (!root.StockerboardAccount) return;
        // APP_DATA is a global lexical binding on Home, not a window property.
        // Company routes receive the same explicit public config from the renderer.
        const pageData = typeof APP_DATA !== 'undefined' ? APP_DATA : root.APP_DATA;
        const config = root.StockerboardPersonalConfig || (pageData && pageData.auth_config) || { mode: 'DISABLED', enabled: false };
        root.StockerboardAccount.init({ config });
        if (config.identityUrl && (config.mode === 'EMULATOR' || config.mode === 'WATCHLIST_CLOUD_V1')) {
            root.StockerboardAccount.loadIdentityCatalogFromUrl(config.identityUrl);
        }
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
    else boot();
})(globalThis);
