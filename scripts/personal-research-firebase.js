(function (root, factory) {
    'use strict';
    const contract = root.StockerboardPersonalContract || (typeof require === 'function' ? require('./personal-research-contract.js') : null);
    const api = factory(contract, root);
    if (typeof module === 'object' && module.exports) {
        module.exports = api;
    }
    root.StockerboardPersonalFirebase = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (Contract, root) {
    'use strict';

    let _initialized = false;
    let _mode = 'DISABLED';
    let _capabilities = Contract.getCapabilities('DISABLED');
    let _auth = null;
    let _db = null;
    let _functions = null;
    let _sdk = null;
    let _initError = null;
    let _dbError = null;
    let _emulatorsConnected = false;
    let _config = null;
    let _ready = Promise.resolve();

    const PRODUCTION_BLOCKED_HOSTS = [
        'identitytoolkit.googleapis.com',
        'securetoken.googleapis.com',
        'firestore.googleapis.com',
        'accounts.google.com',
        'cloudfunctions.net',
    ];

    function resetForTests() {
        _initialized = false;
        _mode = 'DISABLED';
        _capabilities = Contract.getCapabilities('DISABLED');
        _auth = null;
        _db = null;
        _functions = null;
        _sdk = null;
        _initError = null;
        _dbError = null;
        _emulatorsConnected = false;
        _config = null;
        _ready = Promise.resolve();
    }

    function installEmulatorNetworkFence(config) {
        const usesEmulators =
            config &&
            (config.mode === 'EMULATOR' ||
                ((config.mode === 'AUTH_ONLY' || config.mode === 'WATCHLIST_CLOUD_V1') && config.emulators));
        if (!usesEmulators || typeof root.fetch !== 'function') return;
        if (root.__SB_EMULATOR_FETCH_FENCED__) return;
        const origFetch = root.fetch.bind(root);
        root.fetch = function fencedFetch(resource, init) {
            const urlStr = typeof resource === 'string' ? resource : (resource && resource.url) || '';
            try {
                const parsed = new URL(urlStr, (root.location && root.location.href) || 'http://127.0.0.1:18081');
                if (PRODUCTION_BLOCKED_HOSTS.some((h) => parsed.hostname === h || parsed.hostname.endsWith('.' + h))) {
                    return Promise.reject(new Error(`EMULATOR_NETWORK_FENCE_BLOCKED: ${parsed.hostname}`));
                }
            } catch (_) {}
            return origFetch(resource, init);
        };
        root.__SB_EMULATOR_FETCH_FENCED__ = true;
    }

    function buildStateSnapshot() {
        return {
            ok: !_initError,
            initialized: _initialized,
            mode: _mode,
            capabilities: _capabilities,
            error: _initError,
            dbError: _dbError,
            auth: _auth,
            db: _db,
            functions: _functions,
            sdk: _sdk,
            emulatorsConnected: _emulatorsConnected,
        };
    }

    function initOnce(config, firebaseSdk) {
        if (_initialized) {
            return buildStateSnapshot();
        }
        const check = Contract.validateModeConfig(config);
        _config = config;
        _mode = check.mode;
        _capabilities = Contract.getCapabilities(_mode);
        if (!check.ok) {
            _initialized = true;
            _initError = check.reason;
            return buildStateSnapshot();
        }
        if (_mode === 'DISABLED') {
            _initialized = true;
            return buildStateSnapshot();
        }
        const sdk = firebaseSdk || root.firebase;
        if (!sdk || typeof sdk.initializeApp !== 'function') {
            _initialized = true;
            _initError = 'FIREBASE_SDK_UNAVAILABLE';
            return buildStateSnapshot();
        }

        try {
            if (config.emulators || _mode === 'EMULATOR') {
                installEmulatorNetworkFence(config);
            }
            if (!sdk.apps || !sdk.apps.length) {
                sdk.initializeApp(config.firebaseConfig);
            } else if (!sdk.app().options || sdk.app().options.projectId !== config.firebaseConfig.projectId) {
                _initialized = true;
                _initError = 'PREBOUND_PROJECT_CONFLICT';
                return buildStateSnapshot();
            }
            _sdk = sdk;

            _auth = typeof sdk.auth === 'function' ? sdk.auth() : null;
            if (!_auth) {
                throw new Error('ACCOUNT_SERVICES_INCOMPLETE');
            }

            // WATCHLIST_CLOUD_V1 instantiates Firestore directly and NEVER touches Cloud Functions.
            // If Firestore is temporarily unavailable in WATCHLIST_CLOUD_V1, Auth remains usable.
            if (_mode === 'WATCHLIST_CLOUD_V1') {
                _functions = null;
                try {
                    _db = typeof sdk.firestore === 'function' ? sdk.firestore() : null;
                    if (!_db) {
                        _dbError = 'FIRESTORE_UNAVAILABLE';
                    }
                } catch (fsErr) {
                    _db = null;
                    _dbError = (fsErr && fsErr.message) || 'FIRESTORE_INIT_ERROR';
                }
            } else if (_capabilities.callableFunctions) {
                _db = typeof sdk.firestore === 'function' ? sdk.firestore() : null;
                _functions = typeof sdk.functions === 'function' ? sdk.functions() : null;
                if (!_db || !_functions || typeof _functions.httpsCallable !== 'function') {
                    throw new Error('ACCOUNT_SERVICES_INCOMPLETE');
                }
            } else {
                // AUTH_ONLY: neither Firestore nor Functions.
                _db = null;
                _functions = null;
            }

            if (config.emulators) {
                const em = config.emulators;
                if (typeof _auth.useEmulator === 'function' && em.authUrl) {
                    _auth.useEmulator(em.authUrl, { disableWarnings: true });
                } else if (_mode === 'EMULATOR' || _mode === 'AUTH_ONLY' || _mode === 'WATCHLIST_CLOUD_V1') {
                    throw new Error('EMULATOR_CONNECTOR_MISSING');
                }

                if (_mode === 'WATCHLIST_CLOUD_V1' && _db) {
                    if (typeof _db.useEmulator !== 'function') {
                        _db = null;
                        _dbError = 'FIRESTORE_EMULATOR_CONNECTOR_MISSING';
                    } else {
                        _db.useEmulator(em.firestoreHost, Number(em.firestorePort));
                    }
                } else if (_mode === 'EMULATOR') {
                    if (typeof _db.useEmulator !== 'function' || typeof _functions.useEmulator !== 'function') {
                        throw new Error('EMULATOR_CONNECTOR_MISSING');
                    }
                    _db.useEmulator(em.firestoreHost, Number(em.firestorePort));
                    const fnUrl = new URL(em.functionsUrl);
                    _functions.useEmulator(fnUrl.hostname, Number(fnUrl.port));
                }
                _emulatorsConnected = true;
            }

            // Session-scoped Auth persistence preserves login across same-tab reloads.
            if (_auth && typeof _auth.setPersistence === 'function' && sdk.auth && sdk.auth.Auth && sdk.auth.Auth.Persistence) {
                _ready = _auth.setPersistence(sdk.auth.Auth.Persistence.SESSION);
            }

            // Persistent Firestore disk caching stays OFF across all modes in V1.
            _initialized = true;
            return buildStateSnapshot();
        } catch (err) {
            _initialized = true;
            _auth = null;
            _db = null;
            _functions = null;
            _initError = err && err.message ? err.message : 'FIREBASE_INIT_ERROR';
            return buildStateSnapshot();
        }
    }

    async function callManaged(name, payload) {
        if (_mode === 'WATCHLIST_CLOUD_V1' || _mode === 'AUTH_ONLY' || !_capabilities.callableFunctions) {
            const err = new Error('Callable backend is disabled in this mode.');
            err.code = 'FUNCTIONS_DISABLED_IN_MODE';
            throw err;
        }
        if (!_functions || typeof _functions.httpsCallable !== 'function') {
            const err = new Error('Private account service is unavailable.');
            err.code = 'UNAVAILABLE';
            throw err;
        }
        const fn = _functions.httpsCallable(name);
        const res = await fn(payload);
        return res && res.data !== undefined ? res.data : res;
    }

    function fieldValues() {
        const fs = _sdk && _sdk.firestore;
        const fv = fs && fs.FieldValue;
        return {
            serverTimestamp: () => (fv && typeof fv.serverTimestamp === 'function' ? fv.serverTimestamp() : new Date()),
            increment: (n) => (fv && typeof fv.increment === 'function' ? fv.increment(n) : n),
        };
    }

    // A blind SDK update can queue while offline, even without disk persistence.
    // Closure must fail online instead of being replayed after an account switch.
    async function closeWatchlistOnline(uid, operationId, isCurrentSession) {
        if (_mode !== 'WATCHLIST_CLOUD_V1' || !_db || !_auth || !_config || typeof root.fetch !== 'function') {
            throw Object.assign(new Error('Cloud erasure is unavailable; identity was not deleted.'), { code: 'CLOUD_UNAVAILABLE' });
        }
        const user = _auth.currentUser;
        if (!user || user.uid !== uid || typeof user.getIdToken !== 'function' || !isCurrentSession()) {
            throw Object.assign(new Error('Account changed before cloud erasure.'), { code: 'STALE_SESSION_DISCARDED' });
        }
        const token = await user.getIdToken(true);
        if (!isCurrentSession() || !_auth.currentUser || _auth.currentUser.uid !== uid) {
            throw Object.assign(new Error('Account changed before cloud erasure.'), { code: 'STALE_SESSION_DISCARDED' });
        }
        const database = `projects/${_config.firebaseConfig.projectId}/databases/(default)`;
        const em = _config.emulators;
        const origin = em ? `http://${em.firestoreHost}:${Number(em.firestorePort)}` : 'https://firestore.googleapis.com';
        const write = {
            update: { name: `${database}/documents/${Contract.SPARK_COLLECTION}/${uid}`, fields: {
                status: { stringValue: 'CLOSED' }, items: { mapValue: { fields: {} } },
                lastMutation: { mapValue: { fields: {
                    id: { stringValue: operationId }, kind: { stringValue: 'CLOSE' }, itemKey: { stringValue: '' },
                } } },
            } },
            updateMask: { fieldPaths: ['status', 'items', 'lastMutation'] },
            updateTransforms: [
                { fieldPath: 'generation', increment: { integerValue: '1' } },
                { fieldPath: 'revision', increment: { integerValue: '1' } },
                { fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' },
                { fieldPath: 'closedAt', setToServerValue: 'REQUEST_TIME' },
            ],
            currentDocument: { exists: true },
        };
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15000);
        try {
            const response = await root.fetch(`${origin}/v1/${database}/documents:commit`, {
                method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ writes: [write] }), signal: controller.signal,
            });
            if (!response.ok) {
                const code = response.status === 403 ? 'permission-denied' : response.status === 404 ? 'not-found' : 'unavailable';
                throw Object.assign(new Error('Cloud erasure was not confirmed; sign-in removal has not started.'), { code });
            }
            return { ok: true };
        } finally { clearTimeout(timer); }
    }

    return {
        initOnce,
        callManaged,
        fieldValues,
        closeWatchlistOnline,
        resetForTests,
        ready: () => _ready,
        getState: () => ({
            initialized: _initialized,
            mode: _mode,
            capabilities: _capabilities,
            error: _initError,
            dbError: _dbError,
            emulatorsConnected: _emulatorsConnected,
        }),
    };
});
