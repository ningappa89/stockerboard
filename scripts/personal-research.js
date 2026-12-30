(function (root, factory) {
    'use strict';
    const contract = root.StockerboardPersonalContract || (typeof require === 'function' ? require('./personal-research-contract.js') : null);
    const storage = root.StockerboardPersonalStorage || (typeof require === 'function' ? require('./personal-research-storage.js') : null);
    const fbAdapter = root.StockerboardPersonalFirebase || (typeof require === 'function' ? require('./personal-research-firebase.js') : null);
    const api = factory(contract, storage, fbAdapter, root);
    if (typeof module === 'object' && module.exports) {
        module.exports = api;
    }
    root.StockerboardAccount = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (Contract, Storage, FirebaseAdapter, root) {
    'use strict';

    const DEFAULT_STATE = () => ({
        mode: Contract.MODES.DISABLED,
        capabilities: Contract.getCapabilities(Contract.MODES.DISABLED),
        lifecycleState: Contract.STATES.GUEST,
        identityStatus: 'GUEST',
        storageChoice: 'GUEST_BROWSER',
        cloudStatus: 'NOT_ENABLED',
        syncStatus: Contract.SYNC_STATUS.LOCAL,
        syncMessage: 'Guest storage on this browser',
        user: null, // { uid, email, displayName, photoURL }
        accountEpoch: null, // In EMULATOR/PRODUCTION = accountEpoch; in WATCHLIST_CLOUD_V1 = doc generation
        revision: 0,
        serverObservedRevision: 0,
        noticeVersion: Contract.SPARK_NOTICE_VERSION,
        noticeAcknowledgedAt: null,
        runtimeControl: { loaded: false, stage: null, writesEnabled: false, enrolled: null },
        closureState: { step: 'NONE' },
        watchlist: [], // Array of { itemId, itemKey, symbol, companyId, securityId, companyName, identityStatus }
        notes: [],     // Only populated in legacy EMULATOR/PRODUCTION modes
        legacyPreview: null,
        importSources: null,
        importProgress: null,
        identityIndex: new Map(), // symbol -> { companyId, companyName, isin, series, securityId, status }
        companyIdIndex: new Map(), // companyId -> { symbol, companyName, isin, series, securityId, status }
        identityMappingVersion: null,
        lastError: null,
        diagnostics: null,
    });

    let _state = DEFAULT_STATE();
    let _sessionGeneration = 0;
    let _subscribers = new Set();
    let _unsubscribes = [];
    let _authUnsubscribe = null;
    let _pendingTimers = new Set();
    let _inFlightOps = 0;
    let _localStorageRef = null;
    let _broadcast = null;
    let _firebaseInitialized = false;
    let _authDeps = null;
    let _loaded = {};
    let _pendingViewRevision = -1;
    let _sparkSnapshotUnconfirmed = false;
    const _retryEnvelopes = new Map();
    let _deleteRequest = null;
    let _closingUid = null;

    function notify() {
        const snapshot = getSnapshot();
        for (const fn of _subscribers) {
            try { fn(snapshot); } catch (_) { }
        }
    }

    function getSnapshot() {
        return {
            mode: _state.mode,
            capabilities: { ..._state.capabilities },
            lifecycleState: _state.lifecycleState,
            identityStatus: _state.identityStatus,
            storageChoice: _state.storageChoice,
            cloudStatus: _state.cloudStatus,
            syncStatus: _state.syncStatus,
            syncMessage: _state.syncMessage,
            user: _state.user ? { ..._state.user } : null,
            accountEpoch: _state.accountEpoch,
            revision: _state.revision,
            serverObservedRevision: _state.serverObservedRevision,
            noticeVersion: _state.noticeVersion,
            noticeAcknowledgedAt: _state.noticeAcknowledgedAt,
            runtimeControl: { ..._state.runtimeControl },
            closureState: { ..._state.closureState },
            watchlist: _state.watchlist.map((w) => ({ ...w })),
            watchlistSymbols: _state.watchlist.map((w) => w.symbol),
            notes: _state.notes.map((n) => ({ ...n })),
            legacyPreview: _state.legacyPreview ? { ..._state.legacyPreview } : null,
            importSources: _state.importSources ? JSON.parse(JSON.stringify(_state.importSources)) : null,
            importProgress: _state.importProgress ? { ..._state.importProgress } : null,
            identityMappingVersion: _state.identityMappingVersion,
            lastError: _state.lastError,
            diagnostics: _state.diagnostics ? { ..._state.diagnostics } : null,
        };
    }

    function subscribe(fn) {
        if (typeof fn !== 'function') return () => { };
        _subscribers.add(fn);
        fn(getSnapshot());
        return () => _subscribers.delete(fn);
    }

    function detachAllListenersAndTimers() {
        for (const unsub of _unsubscribes) {
            try { unsub(); } catch (_) { }
        }
        _unsubscribes = [];
        for (const tid of _pendingTimers) {
            clearTimeout(tid);
        }
        _pendingTimers.clear();
    }

    function makeOperationId(prefix) {
        const rnd = Math.random().toString(36).slice(2, 10);
        return `${prefix}_${Date.now().toString(36)}_${rnd}`.slice(0, 64);
    }

    function recordDiagnostic(code, category, opId) {
        _state.diagnostics = {
            version: 1,
            mode: _state.mode,
            storageChoice: _state.storageChoice,
            cloudStatus: _state.cloudStatus,
            lifecycleState: _state.lifecycleState,
            errorCategory: category || Contract.ERROR_CLASSES.TRANSPORT,
            errorCode: code || 'UNKNOWN',
            lastOpId: opId || null,
            timestamp: new Date().toISOString(),
        };
    }

    function setupBroadcastChannel() {
        if (_broadcast || typeof BroadcastChannel === 'undefined') return;
        try {
            _broadcast = new BroadcastChannel('stockerboard_personal_session');
            if (typeof _broadcast.unref === 'function') _broadcast.unref();
            _broadcast.onmessage = (ev) => {
                const msg = ev && ev.data;
                if (!msg || typeof msg !== 'object') return;
                // Only invalidation metadata crosses tabs — zero note bodies, tokens, or watchlists.
                if (msg.type === 'SESSION_INVALIDATED' && _state.user && Storage.fnv1aDigest(_state.user.uid) === msg.uidHash) {
                    _sessionGeneration += 1;
                    detachAllListenersAndTimers();
                    clearSignedInMemoryToGuest();
                }
            };
        } catch (_) { }
    }

    function broadcastInvalidation(uid) {
        if (!_broadcast || !uid) return;
        try {
            _broadcast.postMessage({
                type: 'SESSION_INVALIDATED',
                uidHash: Storage.fnv1aDigest(uid),
            });
        } catch (_) { }
    }

    function resolveSymbolIdentity(symbol) {
        const sym = Contract.normalizeSymbol(symbol);
        if (!Contract.isValidSymbol(sym)) {
            return { symbol: sym, companyId: null, itemKey: null, identityStatus: 'INVALID_SYMBOL' };
        }
        const entry = _state.identityIndex.get(sym);
        if (entry && entry.companyId && entry.status === 'RESOLVED') {
            return {
                symbol: sym,
                companyId: entry.companyId,
                securityId: entry.securityId || null,
                isin: entry.isin || null,
                series: entry.series || null,
                companyName: entry.companyName || sym,
                itemKey: `C:${entry.companyId}`,
                identityStatus: 'RESOLVED',
            };
        }
        return {
            symbol: sym,
            companyId: null,
            itemKey: `S:${sym}`,
            identityStatus: 'UNRESOLVED_PUBLIC_IDENTITY',
        };
    }

    function sparkItemsMapToWatchlist(itemsMap) {
        const list = [];
        if (!itemsMap || typeof itemsMap !== 'object') return list;
        for (const [key, flag] of Object.entries(itemsMap)) {
            if (flag !== true) continue;
            const parsed = Contract.parseSparkItemKey(key);
            if (!parsed.valid) continue;
            if (parsed.kind === 'C') {
                const catalog = _state.companyIdIndex.get(parsed.value);
                if (catalog) {
                    list.push({
                        itemId: parsed.value,
                        itemKey: key,
                        symbol: catalog.symbol,
                        companyId: parsed.value,
                        companyName: catalog.companyName,
                        securityId: catalog.securityId || null,
                        isin: catalog.isin || null,
                        identityStatus: 'RESOLVED',
                    });
                } else {
                    list.push({
                        itemId: parsed.value,
                        itemKey: key,
                        symbol: parsed.value,
                        companyId: parsed.value,
                        companyName: parsed.value,
                        identityStatus: 'UNRESOLVED_PUBLIC_IDENTITY',
                    });
                }
            } else {
                const resolved = resolveSymbolIdentity(parsed.value);
                list.push({
                    itemId: `SYM_${parsed.value}`,
                    itemKey: key,
                    symbol: parsed.value,
                    companyId: resolved.companyId,
                    companyName: resolved.companyName || parsed.value,
                    identityStatus: resolved.identityStatus,
                });
            }
        }
        list.sort((a, b) => String(a.symbol).localeCompare(String(b.symbol)));
        return list;
    }

    function findSparkStoredKey(watchlist, sym) {
        const ref = resolveSymbolIdentity(sym);
        const match = watchlist.find((w) => w.symbol === sym || (ref.companyId && w.companyId === ref.companyId) || w.itemKey === ref.itemKey);
        if (match && match.itemKey) return match.itemKey;
        return ref.itemKey;
    }

    function loadGuestIntoState() {
        const guest = Storage.readGuestWatchlist(_localStorageRef);
        _state.user = null;
        _state.identityStatus = 'GUEST';
        _state.storageChoice = 'GUEST_BROWSER';
        _state.cloudStatus = 'NOT_ENABLED';
        _state.closureState = { step: 'NONE' };
        _state.runtimeControl = { loaded: false, stage: null, writesEnabled: false, enrolled: null };
        _state.accountEpoch = null;
        _state.revision = 0;
        _state.serverObservedRevision = 0;
        _state.noticeAcknowledgedAt = null;
        _state.notes = [];
        _state.legacyPreview = null;
        _state.importSources = null;
        _state.importProgress = null;
        _state.lastError = null;
        _state.watchlist = guest.symbols.map((sym) => {
            const ref = resolveSymbolIdentity(sym);
            return {
                itemId: ref.companyId || `SYM_${sym}`,
                itemKey: ref.itemKey,
                symbol: sym,
                companyId: ref.companyId,
                identityStatus: ref.identityStatus,
            };
        });
        _state.lifecycleState = Contract.STATES.GUEST;
        _state.syncStatus = Contract.SYNC_STATUS.LOCAL;
        _state.syncMessage = 'Saved on this browser (guest limit: 3 companies)';
    }

    function clearSignedInMemoryToGuest() {
        _state.user = null;
        _state.accountEpoch = null;
        _state.revision = 0;
        _state.serverObservedRevision = 0;
        _state.notes = [];
        _state.legacyPreview = null;
        _state.importSources = null;
        _state.importProgress = null;
        loadGuestIntoState();
        notify();
    }

    function setIdentityCatalog(catalogPayload) {
        if (!catalogPayload || typeof catalogPayload !== 'object') return;
        const map = new Map();
        const revMap = new Map();
        const companies = catalogPayload.companies || {};
        for (const [sym, info] of Object.entries(companies)) {
            if (!info || !info.company_id || info.identity_status !== 'RESOLVED') continue;
            const norm = Contract.normalizeSymbol(sym);
            const rec = {
                symbol: norm,
                companyId: info.company_id,
                companyName: info.company_name || norm,
                isin: info.isin || null,
                series: info.series || null,
                securityId: info.security_id || null,
                status: 'RESOLVED',
            };
            map.set(norm, rec);
            revMap.set(info.company_id, rec);
        }
        _state.identityIndex = map;
        _state.companyIdIndex = revMap;
        _state.identityMappingVersion = catalogPayload.release_id || catalogPayload.version || 'PUBLIC_IDENTITY_V1';
        if (!_state.user) {
            loadGuestIntoState();
            notify();
        } else if (_state.mode === Contract.MODES.WATCHLIST_CLOUD_V1 && _state.watchlist.length) {
            _state.watchlist = _state.watchlist.map((w) => {
                if (w.itemKey && w.itemKey.startsWith('C:')) {
                    const cat = revMap.get(w.itemKey.slice(2));
                    if (cat) {
                        return { ...w, symbol: cat.symbol, companyName: cat.companyName, identityStatus: 'RESOLVED' };
                    }
                }
                const resolved = resolveSymbolIdentity(w.symbol);
                return { ...w, companyId: resolved.companyId || w.companyId, companyName: resolved.companyName || w.companyName, identityStatus: resolved.identityStatus };
            });
            notify();
        }
    }

    async function loadIdentityCatalogFromUrl(url) {
        if (!url || typeof root.fetch !== 'function') return false;
        try {
            const resp = await root.fetch(url, { cache: 'no-cache' });
            if (!resp.ok) return false;
            const data = await resp.json();
            setIdentityCatalog(data);
            return true;
        } catch (_) {
            return false;
        }
    }

    function refreshSyncLabelFromRevision() {
        if (_state.mode === Contract.MODES.AUTH_ONLY && _state.user) {
            if (_state.storageChoice === 'CLOUD_SPARK') {
                _state.syncStatus = Contract.SYNC_STATUS.UNAVAILABLE;
                _state.syncMessage = 'Cloud saving unavailable — switch to This browser to view local list';
                return;
            }
            _state.syncStatus = _state.lastError ? Contract.SYNC_STATUS.UNSAVED : Contract.SYNC_STATUS.LOCAL;
            _state.syncMessage = _state.lastError ? 'Browser watchlist could not be saved' : 'Saved on this browser only; cloud saving is off';
            return;
        }

        if (_state.mode === Contract.MODES.WATCHLIST_CLOUD_V1) {
            if (!_state.user) {
                _state.syncStatus = Contract.SYNC_STATUS.LOCAL;
                _state.syncMessage = 'Saved on this browser (guest limit: 3 companies)';
                return;
            }
            if (_state.closureState.step === 'CLOUD_CLOSED_AUTH_PENDING') {
                _state.syncStatus = Contract.SYNC_STATUS.UNAVAILABLE;
                _state.syncMessage = 'Deletion incomplete — sign-in removal still pending';
                return;
            }
            if (_state.lifecycleState === Contract.STATES.DELETING) {
                _state.syncStatus = Contract.SYNC_STATUS.LOADING;
                _state.syncMessage = 'Closing cloud watchlist...';
                return;
            }
            if (_state.cloudStatus === 'SUSPENDED' || _state.lifecycleState === Contract.STATES.SUSPENDED) {
                _state.syncStatus = Contract.SYNC_STATUS.SUSPENDED;
                _state.syncMessage = 'Account saving restricted';
                return;
            }
            if (_state.cloudStatus === 'CLOSED' || _state.lifecycleState === Contract.STATES.CLOSED) {
                _state.syncStatus = Contract.SYNC_STATUS.UNAVAILABLE;
                _state.syncMessage = 'Cloud watchlist closed';
                return;
            }
            if (_state.storageChoice === 'OWNER_BROWSER') {
                _state.syncStatus = _state.lastError ? Contract.SYNC_STATUS.UNSAVED : Contract.SYNC_STATUS.LOCAL;
                _state.syncMessage = _state.lastError
                    ? 'Browser watchlist could not be saved'
                    : _state.cloudStatus === 'UNAVAILABLE'
                        ? 'This browser (cloud saving unavailable)'
                        : 'This browser (cloud saving off)';
                return;
            }
            if (_state.lifecycleState === Contract.STATES.ACCOUNT_LOADING || _state.cloudStatus === 'LOADING') {
                _state.syncStatus = Contract.SYNC_STATUS.LOADING;
                _state.syncMessage = 'Loading saved companies...';
                return;
            }
            if (_state.lifecycleState === Contract.STATES.SAVING || _inFlightOps > 0) {
                _state.syncStatus = Contract.SYNC_STATUS.SAVING;
                _state.syncMessage = 'Saving...';
                return;
            }
            if (_state.lifecycleState === Contract.STATES.CONFLICT) {
                _state.syncStatus = Contract.SYNC_STATUS.CONFLICT;
                _state.syncMessage = 'Conflict — refresh or review list';
                return;
            }
            if (_state.lifecycleState === Contract.STATES.UNSAVED) {
                _state.syncStatus = Contract.SYNC_STATUS.UNSAVED;
                _state.syncMessage = 'Not saved';
                return;
            }
            if (_state.cloudStatus === 'UNAVAILABLE' || _state.lifecycleState === Contract.STATES.UNAVAILABLE) {
                _state.syncStatus = Contract.SYNC_STATUS.UNAVAILABLE;
                _state.syncMessage = 'Cloud saving unavailable';
                return;
            }
            if (_state.cloudStatus === 'WRITES_PAUSED') {
                _state.syncStatus = _loaded.watchlist ? Contract.SYNC_STATUS.SYNCED : Contract.SYNC_STATUS.LOCAL;
                _state.syncMessage = 'Saved to account (cloud writes temporarily paused)';
                return;
            }
            if (_sparkSnapshotUnconfirmed) {
                _state.syncStatus = Contract.SYNC_STATUS.LOCAL;
                _state.syncMessage = 'Waiting for server confirmation (cached snapshot)';
                return;
            }
            if (_loaded.watchlist && _state.serverObservedRevision >= _state.revision) {
                _state.syncStatus = Contract.SYNC_STATUS.SYNCED;
                _state.syncMessage = 'Saved to account';
            } else {
                _state.syncStatus = Contract.SYNC_STATUS.SAVED;
                _state.syncMessage = 'Saved to account';
            }
            return;
        }

        if (_state.lifecycleState === Contract.STATES.UNAVAILABLE) {
            _state.syncStatus = Contract.SYNC_STATUS.UNAVAILABLE;
            _state.syncMessage = 'Private saving unavailable';
            return;
        }
        if (!_state.user) {
            _state.syncStatus = Contract.SYNC_STATUS.LOCAL;
            _state.syncMessage = 'Saved on this browser (guest limit: 3 companies)';
            return;
        }
        if (_state.lifecycleState === Contract.STATES.SAVING || _inFlightOps > 0) {
            _state.syncStatus = Contract.SYNC_STATUS.SAVING;
            _state.syncMessage = 'Saving changes...';
            return;
        }
        if (_state.lifecycleState === Contract.STATES.CONFLICT) {
            _state.syncStatus = Contract.SYNC_STATUS.CONFLICT;
            _state.syncMessage = 'Version conflict — refresh required';
            return;
        }
        if (_state.lifecycleState === Contract.STATES.UNSAVED) {
            _state.syncStatus = Contract.SYNC_STATUS.UNSAVED;
            _state.syncMessage = 'Unsaved changes';
            return;
        }
        if (_loaded.profile && _loaded.watchlist && _loaded.notes && _state.serverObservedRevision >= _state.revision && _state.revision >= 0) {
            _state.syncStatus = Contract.SYNC_STATUS.SYNCED;
            _state.syncMessage = 'Synced to your private account';
        } else {
            _state.syncStatus = Contract.SYNC_STATUS.SAVED;
            _state.syncMessage = 'Saved to server';
        }
    }

    function summarizeSourceSymbols(symbols) {
        const resolvedItems = (symbols || []).map((sym) => resolveSymbolIdentity(sym));
        const unresolvedCount = resolvedItems.filter((item) => item.identityStatus !== 'RESOLVED').length;
        return { resolvedItems, unresolvedCount };
    }

    function inspectLegacyImportOpportunity(uid) {
        const legacy = Storage.inspectLegacyBrowserWatchlist(_localStorageRef);
        if (legacy.status === 'EMPTY') {
            _state.legacyPreview = null;
        } else {
            const prior = legacy.digest ? Storage.getLocalMigrationDecision(uid, legacy.digest, _localStorageRef) : null;
            _state.legacyPreview = prior
                ? null
                : {
                    ...legacy,
                    resolvedItems: (legacy.items || []).map((sym) => resolveSymbolIdentity(sym)),
                };
        }

        const ownerLocal = Storage.inspectOwnerBrowserWatchlist(uid, _localStorageRef);
        const guest = Storage.readGuestWatchlist(_localStorageRef);
        const uidSummary = summarizeSourceSymbols(ownerLocal.symbols);
        const guestSummary = summarizeSourceSymbols(guest.symbols);
        const legacySummary = summarizeSourceSymbols(legacy.items);
        _state.importSources = {
            uidBrowser: {
                status: ownerLocal.status,
                count: ownerLocal.symbols.length,
                items: ownerLocal.symbols.slice(),
                unresolvedCount: uidSummary.unresolvedCount,
                digest: ownerLocal.digest,
                rawForExport: ownerLocal.rawForExport,
                error: ownerLocal.error,
            },
            guest: {
                status: guest.symbols.length ? 'AVAILABLE' : 'EMPTY',
                count: guest.symbols.length,
                items: guest.symbols.slice(),
                unresolvedCount: guestSummary.unresolvedCount,
                digest: guest.symbols.length ? Storage.fnv1aDigest(JSON.stringify(guest.symbols)) : null,
            },
            legacy: {
                status: legacy.status,
                count: (legacy.items || []).length,
                items: (legacy.items || []).slice(),
                unresolvedCount: legacySummary.unresolvedCount,
                digest: legacy.digest || null,
                rawForExport: legacy.rawForExport || null,
                error: legacy.error || null,
            },
        };
    }

    async function readSparkRuntimeAndEnrollment(db, uid) {
        const rtSnap = await db.collection(Contract.SPARK_CONTROL_COLLECTION).doc('runtime').get();
        if (!rtSnap.exists) {
            return { loaded: true, valid: false, stage: null, writesEnabled: false, enrolled: null };
        }
        const rt = rtSnap.data() || {};
        const valid =
            rt.schemaVersion === 1 &&
            (rt.stage === 'PILOT' || rt.stage === 'GENERAL') &&
            typeof rt.writesEnabled === 'boolean';
        if (!valid) {
            return { loaded: true, valid: false, stage: null, writesEnabled: false, enrolled: null };
        }
        let enrolled = null;
        if (rt.stage === 'PILOT') {
            try {
                const enSnap = await db.collection(Contract.SPARK_ENROLLMENT_COLLECTION).doc(uid).get();
                enrolled = Boolean(enSnap.exists && enSnap.data() && enSnap.data().enabled === true);
            } catch (_) {
                enrolled = false;
            }
        }
        return {
            loaded: true,
            valid: true,
            stage: rt.stage,
            writesEnabled: rt.writesEnabled,
            enrolled,
        };
    }

    function attachSparkListener(uid, gen, expectedGeneration) {
        if (!_authDeps || !_authDeps.db) return;
        const db = _authDeps.db;
        const ref = db.collection(Contract.SPARK_COLLECTION).doc(uid);

        const unsub = ref.onSnapshot(
            { includeMetadataChanges: true },
            (snap) => {
                if (gen !== _sessionGeneration || !_state.user || _state.user.uid !== uid) return;
                if (!snap.exists) {
                    return;
                }
                const fromCache = Boolean(snap.metadata && snap.metadata.fromCache);
                const hasPending = Boolean(snap.metadata && snap.metadata.hasPendingWrites);
                const d = snap.data() || {};

                if (d.status === 'SUSPENDED') {
                    detachAllListenersAndTimers();
                    _state.watchlist = [];
                    _state.cloudStatus = 'SUSPENDED';
                    _state.lifecycleState = Contract.STATES.SUSPENDED;
                    _state.lastError = 'ACCOUNT_SUSPENDED';
                    refreshSyncLabelFromRevision();
                    notify();
                    return;
                }
                if (d.status === 'CLOSED') {
                    detachAllListenersAndTimers();
                    _state.watchlist = [];
                    _state.cloudStatus = 'CLOSED';
                    _state.lifecycleState = Contract.STATES.CLOSED;
                    _state.accountEpoch = Number.isInteger(d.generation) ? d.generation : _state.accountEpoch;
                    _state.revision = Number.isInteger(d.revision) ? d.revision : _state.revision;
                    refreshSyncLabelFromRevision();
                    notify();
                    return;
                }

                const docGen = Number.isInteger(d.generation) ? d.generation : 0;
                const docRev = Number.isInteger(d.revision) ? d.revision : 0;
                const serverConfirmed = !fromCache && !hasPending;

                if (serverConfirmed) {
                    const curGen = Number.isInteger(_state.accountEpoch) ? _state.accountEpoch : -1;
                    const curObsRev = Number.isInteger(_state.serverObservedRevision) ? _state.serverObservedRevision : -1;
                    if (docGen < curGen || (docGen === curGen && docRev < curObsRev)) {
                        return;
                    }
                    _loaded.watchlist = true;
                    _sparkSnapshotUnconfirmed = false;
                    _state.accountEpoch = docGen;
                    _state.revision = Math.max(_state.revision, docRev);
                    _pendingViewRevision = docRev;
                    _state.serverObservedRevision = docRev;
                    _state.noticeVersion = d.noticeVersion || Contract.SPARK_NOTICE_VERSION;
                    if (d.noticeAcknowledgedAt) {
                        _state.noticeAcknowledgedAt =
                            typeof d.noticeAcknowledgedAt.toDate === 'function'
                                ? d.noticeAcknowledgedAt.toDate().toISOString()
                                : String(d.noticeAcknowledgedAt);
                    }
                    _state.watchlist = sparkItemsMapToWatchlist(d.items || {});
                    _state.cloudStatus = _state.runtimeControl.writesEnabled ? 'ACTIVE' : 'WRITES_PAUSED';
                    if (_state.lifecycleState !== Contract.STATES.CONFLICT) {
                        _state.lifecycleState = Contract.STATES.READY;
                    }
                } else if (expectedGeneration === undefined || docGen === expectedGeneration) {
                    // Pending/cached snapshots never replace confirmed contents or claim account saving.
                    _sparkSnapshotUnconfirmed = true;
                    if (!_loaded.watchlist && _state.serverObservedRevision < 0) {
                        _state.watchlist = sparkItemsMapToWatchlist(d.items || {});
                    }
                }
                refreshSyncLabelFromRevision();
                notify();
            },
            (err) => {
                if (gen !== _sessionGeneration) return;
                const cls = Contract.classifyFirestoreError(err);
                if (cls === Contract.ERROR_CLASSES.PERMISSION) {
                    detachAllListenersAndTimers();
                    _state.watchlist = [];
                    _state.cloudStatus = 'SUSPENDED';
                    _state.lifecycleState = Contract.STATES.SUSPENDED;
                    _state.lastError = (err && err.code) || 'PERMISSION_DENIED';
                } else {
                    _state.cloudStatus = 'UNAVAILABLE';
                    _state.lifecycleState = Contract.STATES.UNAVAILABLE;
                    _state.lastError = (err && err.code) || 'LISTENER_UNAVAILABLE';
                }
                recordDiagnostic(_state.lastError, cls, null);
                refreshSyncLabelFromRevision();
                notify();
            }
        );
        _unsubscribes.push(unsub);
    }

    async function handleSparkAuthChanged(user, gen) {
        if (!_authDeps || !_authDeps.db) {
            // Only honor browser storage if the user explicitly chose BROWSER; never silently substitute it.
            const pref = Storage.getStoragePreference(user.uid, _localStorageRef);
            _state.cloudStatus = 'UNAVAILABLE';
            _state.runtimeControl = { loaded: false, stage: null, writesEnabled: false, enrolled: null };
            _state.lastError = (_authDeps && _authDeps.dbError) || 'FIRESTORE_UNAVAILABLE';
            if (pref === 'BROWSER') {
                const local = Storage.readOwnerBrowserWatchlist(user.uid, _localStorageRef);
                _state.storageChoice = 'OWNER_BROWSER';
                _state.watchlist = local.symbols.map((symbol) => ({ itemId: 'SYM_' + symbol, itemKey: 'S:' + symbol, symbol, ...resolveSymbolIdentity(symbol) }));
                _state.lifecycleState = local.ok ? Contract.STATES.READY : Contract.STATES.UNAVAILABLE;
            } else {
                _state.storageChoice = 'CLOUD_SPARK';
                _state.watchlist = [];
                _state.lifecycleState = Contract.STATES.UNAVAILABLE;
            }
            inspectLegacyImportOpportunity(user.uid);
            recordDiagnostic(_state.lastError, Contract.ERROR_CLASSES.TRANSPORT, null);
            refreshSyncLabelFromRevision();
            notify();
            return;
        }

        const db = _authDeps.db;
        _state.lifecycleState = Contract.STATES.ACCOUNT_LOADING;
        _state.cloudStatus = 'LOADING';
        _state.syncStatus = Contract.SYNC_STATUS.LOADING;
        _state.syncMessage = 'Loading saved companies...';
        notify();

        try {
            let rt = { loaded: false, valid: false, stage: null, writesEnabled: false, enrolled: null };
            try {
                rt = await readSparkRuntimeAndEnrollment(db, user.uid);
            } catch (_) {
                rt = { loaded: false, valid: false, stage: null, writesEnabled: false, enrolled: null };
            }
            if (gen !== _sessionGeneration || !_state.user || _state.user.uid !== user.uid) return;
            _state.runtimeControl = {
                loaded: rt.loaded,
                stage: rt.stage,
                writesEnabled: Boolean(rt.writesEnabled),
                enrolled: rt.enrolled,
            };

            const docSnap = await db.collection(Contract.SPARK_COLLECTION).doc(user.uid).get();
            if (gen !== _sessionGeneration || !_state.user || _state.user.uid !== user.uid) return;

            inspectLegacyImportOpportunity(user.uid);

            if (docSnap.exists) {
                const d = docSnap.data() || {};
                if (d.status === 'CLOSED') {
                    _state.storageChoice = 'CLOUD_SPARK';
                    _state.cloudStatus = 'CLOSED';
                    _state.lifecycleState = Contract.STATES.CLOSED;
                    _state.accountEpoch = Number.isInteger(d.generation) ? d.generation : 0;
                    _state.revision = Number.isInteger(d.revision) ? d.revision : 0;
                    _state.watchlist = [];
                    _state.closureState = { step: 'CLOUD_CLOSED_AUTH_PENDING' };
                    refreshSyncLabelFromRevision();
                    notify();
                    return;
                }
                if (d.status === 'SUSPENDED') {
                    _state.storageChoice = 'CLOUD_SPARK';
                    _state.cloudStatus = 'SUSPENDED';
                    _state.lifecycleState = Contract.STATES.SUSPENDED;
                    _state.watchlist = [];
                    refreshSyncLabelFromRevision();
                    notify();
                    return;
                }

                // Active cloud document exists.
                _state.accountEpoch = Number.isInteger(d.generation) ? d.generation : 0;
                _state.revision = Number.isInteger(d.revision) ? d.revision : 0;
                _state.noticeVersion = d.noticeVersion || Contract.SPARK_NOTICE_VERSION;

                const pref = Storage.getStoragePreference(user.uid, _localStorageRef);
                if (pref === 'BROWSER') {
                    const local = Storage.readOwnerBrowserWatchlist(user.uid, _localStorageRef);
                    _state.storageChoice = 'OWNER_BROWSER';
                    _state.cloudStatus = rt.valid && rt.writesEnabled ? 'ACTIVE' : 'WRITES_PAUSED';
                    _state.watchlist = local.symbols.map((symbol) => ({ itemId: 'SYM_' + symbol, itemKey: 'S:' + symbol, symbol, ...resolveSymbolIdentity(symbol) }));
                    _state.lastError = local.ok ? null : local.code;
                    _state.lifecycleState = local.ok ? Contract.STATES.READY : Contract.STATES.UNAVAILABLE;
                    refreshSyncLabelFromRevision();
                    notify();
                    return;
                }

                _state.storageChoice = 'CLOUD_SPARK';
                _state.watchlist = sparkItemsMapToWatchlist(d.items || {});
                _state.cloudStatus = !rt.valid ? 'UNAVAILABLE' : !rt.writesEnabled ? 'WRITES_PAUSED' : rt.stage === 'PILOT' && !rt.enrolled ? 'WRITES_PAUSED' : 'ACTIVE';
                _state.lifecycleState = Contract.STATES.READY;
                _loaded.watchlist = !(docSnap.metadata && docSnap.metadata.fromCache);
                _sparkSnapshotUnconfirmed = !_loaded.watchlist;
                _state.serverObservedRevision = _loaded.watchlist ? _state.revision : -1;
                attachSparkListener(user.uid, gen, _state.accountEpoch);
                refreshSyncLabelFromRevision();
                notify();
                return;
            }

            // No cloud document yet -> primary storage stays on This browser (no auto-upload).
            const local = Storage.readOwnerBrowserWatchlist(user.uid, _localStorageRef);
            _state.storageChoice = 'OWNER_BROWSER';
            if (!rt.valid) {
                _state.cloudStatus = 'UNAVAILABLE';
            } else if (rt.stage === 'PILOT' && !rt.enrolled) {
                _state.cloudStatus = 'NOT_ENROLLED';
            } else if (!rt.writesEnabled) {
                _state.cloudStatus = 'WRITES_PAUSED';
            } else {
                _state.cloudStatus = 'NOT_ENABLED';
            }
            _state.watchlist = local.symbols.map((symbol) => ({ itemId: 'SYM_' + symbol, itemKey: 'S:' + symbol, symbol, ...resolveSymbolIdentity(symbol) }));
            _state.lastError = local.ok ? null : local.code;
            _state.lifecycleState = local.ok ? Contract.STATES.READY : Contract.STATES.UNAVAILABLE;
            refreshSyncLabelFromRevision();
            notify();
        } catch (err) {
            if (gen !== _sessionGeneration) return;
            const cls = Contract.classifyFirestoreError(err);
            _state.watchlist = [];
            if (cls === Contract.ERROR_CLASSES.PERMISSION) {
                // Suspended documents deny ordinary reads — never pretend list is empty.
                _state.storageChoice = 'CLOUD_SPARK';
                _state.cloudStatus = 'SUSPENDED';
                _state.lifecycleState = Contract.STATES.SUSPENDED;
                _state.lastError = (err && err.code) || 'PERMISSION_DENIED';
            } else {
                // Never silently substitute an old browser list on a failed authoritative cloud read.
                const pref = Storage.getStoragePreference(user.uid, _localStorageRef);
                _state.cloudStatus = 'UNAVAILABLE';
                _state.lastError = (err && err.code) || (err && err.message) || 'CLOUD_READ_FAILED';
                if (pref === 'BROWSER') {
                    const local = Storage.readOwnerBrowserWatchlist(user.uid, _localStorageRef);
                    _state.storageChoice = 'OWNER_BROWSER';
                    _state.watchlist = local.symbols.map((symbol) => ({ itemId: 'SYM_' + symbol, itemKey: 'S:' + symbol, symbol, ...resolveSymbolIdentity(symbol) }));
                    _state.lifecycleState = local.ok ? Contract.STATES.READY : Contract.STATES.UNAVAILABLE;
                } else {
                    _state.storageChoice = 'CLOUD_SPARK';
                    _state.watchlist = [];
                    _state.lifecycleState = Contract.STATES.UNAVAILABLE;
                }
            }
            inspectLegacyImportOpportunity(user.uid);
            recordDiagnostic(_state.lastError, cls, null);
            refreshSyncLabelFromRevision();
            notify();
        }
    }

    async function handleAuthChanged(user) {
        if (_closingUid && user && user.uid === _closingUid) {
            // Same-UID token refresh / reauthentication during active closure must not abort closure.
            return;
        }
        const gen = ++_sessionGeneration;
        _loaded = {};
        _pendingViewRevision = -1;
        _sparkSnapshotUnconfirmed = false;
        _retryEnvelopes.clear();
        detachAllListenersAndTimers();
        _inFlightOps = 0;
        _state.lastError = null;
        _state.importProgress = null;
        _state.closureState = { step: 'NONE' };

        if (!user || !user.uid) {
            clearSignedInMemoryToGuest();
            return;
        }

        // Immediately clear any prior account's records before loading the new account.
        _state.watchlist = [];
        _state.notes = [];
        _state.legacyPreview = null;
        _state.importSources = null;
        _state.accountEpoch = null;
        _state.revision = 0;
        _state.serverObservedRevision = 0;
        _state.identityStatus = 'SIGNED_IN';
        _state.user = {
            uid: user.uid,
            email: user.email || '',
            displayName: user.displayName || '',
            photoURL: user.photoURL || '',
        };

        if (_state.mode === Contract.MODES.AUTH_ONLY) {
            const pref = Storage.getStoragePreference(user.uid, _localStorageRef);
            if (pref === 'CLOUD') {
                // Rollback to AUTH_ONLY must not silently substitute an old browser list for a selected cloud list.
                _state.storageChoice = 'CLOUD_SPARK';
                _state.cloudStatus = 'UNAVAILABLE';
                _state.watchlist = [];
                _state.lastError = 'CLOUD_ROLLED_BACK';
                _state.lifecycleState = Contract.STATES.UNAVAILABLE;
                inspectLegacyImportOpportunity(user.uid);
                refreshSyncLabelFromRevision();
                notify();
                return;
            }
            _state.storageChoice = 'OWNER_BROWSER';
            _state.cloudStatus = 'NOT_ENABLED';
            const local = Storage.readOwnerBrowserWatchlist(user.uid, _localStorageRef);
            _state.watchlist = local.symbols.map((symbol) => ({ itemId: 'SYM_' + symbol, itemKey: 'S:' + symbol, symbol, ...resolveSymbolIdentity(symbol) }));
            _state.lastError = local.ok ? null : local.code;
            _state.lifecycleState = local.ok ? Contract.STATES.READY : Contract.STATES.UNAVAILABLE;
            inspectLegacyImportOpportunity(user.uid);
            refreshSyncLabelFromRevision();
            notify();
            return;
        }

        if (_state.mode === Contract.MODES.WATCHLIST_CLOUD_V1) {
            await handleSparkAuthChanged(user, gen);
            return;
        }

        _state.lifecycleState = Contract.STATES.ACCOUNT_LOADING;
        _state.syncStatus = Contract.SYNC_STATUS.LOADING;
        _state.syncMessage = 'Loading your private account...';
        notify();

        try {
            const boot = await _authDeps.callManaged('bootstrapAccount', {
                protocolVersion: Contract.PROTOCOL_VERSION,
                identityMappingVersion: _state.identityMappingVersion,
            });
            if (gen !== _sessionGeneration || !_state.user || _state.user.uid !== user.uid) return;

            if (boot.lifecycle === 'DELETING' || boot.lifecycle === 'DELETED') {
                _state.lifecycleState = Contract.STATES.DELETING;
                _state.syncStatus = Contract.SYNC_STATUS.UNAVAILABLE;
                _state.syncMessage = boot.lifecycle === 'DELETED' ? 'Account deleted' : 'Account deletion in progress';
                notify();
                return;
            }

            _state.accountEpoch = boot.accountEpoch;
            _state.revision = boot.revision || 0;
            if (boot.lifecycle === 'MIGRATING') {
                _state.lifecycleState = Contract.STATES.UNAVAILABLE;
                _state.lastError = boot.migrationError || 'LEGACY_MIGRATION_REVIEW_REQUIRED';
                _state.syncStatus = Contract.SYNC_STATUS.UNAVAILABLE;
                _state.syncMessage = 'Legacy data needs review. Export remains available in Settings.';
                notify();
                return;
            }
            _state.serverObservedRevision = -1;
            _state.lifecycleState = Contract.STATES.READY;
            inspectLegacyImportOpportunity(user.uid);
            attachOwnerListeners(user.uid, gen);
            refreshSyncLabelFromRevision();
            notify();
        } catch (err) {
            if (gen !== _sessionGeneration) return;
            _state.lifecycleState = Contract.STATES.UNAVAILABLE;
            _state.syncStatus = Contract.SYNC_STATUS.UNAVAILABLE;
            _state.syncMessage = 'Private account service unavailable';
            _state.lastError = (err && err.message) || 'BOOTSTRAP_FAILED';
            notify();
        }
    }

    function listenerFailed(err, gen) {
        if (gen !== _sessionGeneration) return;
        _state.lifecycleState = Contract.STATES.UNAVAILABLE;
        _state.lastError = err?.code || 'LISTENER_UNAVAILABLE';
        refreshSyncLabelFromRevision();
        notify();
    }

    function attachOwnerListeners(uid, gen) {
        if (!_authDeps || !_authDeps.db) return;
        const db = _authDeps.db;

        const userDocUnsub = db.collection('users').doc(uid).onSnapshot({ includeMetadataChanges: true }, (snap) => {
            if (gen !== _sessionGeneration) return;
            if (!snap.exists) return;
            const d = snap.data() || {};
            if (d.lifecycle === 'DELETING' || d.lifecycle === 'DELETED') {
                _sessionGeneration += 1;
                detachAllListenersAndTimers();
                _state.watchlist = [];
                _state.notes = [];
                _state.lifecycleState = Contract.STATES.DELETING;
                _state.syncStatus = Contract.SYNC_STATUS.UNAVAILABLE;
                notify();
                return;
            }
            _loaded.profile = !snap.metadata?.fromCache;
            if (Number.isInteger(d.revision) && _loaded.profile) {
                _pendingViewRevision = d.revision;
                if (d.revision > _state.revision) {
                    _state.revision = d.revision;
                }
                refreshSyncLabelFromRevision();
                notify();
            }
        }, (err) => listenerFailed(err, gen));
        _unsubscribes.push(userDocUnsub);

        const wlUnsub = db.collection('users').doc(uid).collection('watchlistItems').where('accountEpoch', '==', _state.accountEpoch).onSnapshot({ includeMetadataChanges: true }, (snap) => {
            if (gen !== _sessionGeneration) return;
            const items = [];
            snap.forEach((doc) => {
                const d = doc.data() || {};
                if (d.symbol) {
                    items.push({ itemId: doc.id, ...d });
                }
            });
            items.sort((a, b) => String(a.symbol).localeCompare(String(b.symbol)));
            _state.watchlist = items;
            _loaded.watchlist = !snap.metadata?.fromCache;
            refreshSyncLabelFromRevision();
            notify();
        }, (err) => {
            if (gen !== _sessionGeneration) return;
            listenerFailed(err, gen);
        });
        _unsubscribes.push(wlUnsub);

        const notesUnsub = db.collection('users').doc(uid).collection('notes').where('accountEpoch', '==', _state.accountEpoch).onSnapshot({ includeMetadataChanges: true }, (snap) => {
            if (gen !== _sessionGeneration) return;
            const notes = [];
            snap.forEach((doc) => {
                notes.push({ noteId: doc.id, ...(doc.data() || {}) });
            });
            notes.sort((a, b) => String(b.updatedAtMs || '').localeCompare(String(a.updatedAtMs || '')));
            _state.notes = notes;
            _loaded.notes = !snap.metadata?.fromCache;
            refreshSyncLabelFromRevision();
            notify();
        }, (err) => listenerFailed(err, gen));
        _unsubscribes.push(notesUnsub);
        if (typeof db.onSnapshotsInSync === 'function') {
            _unsubscribes.push(db.onSnapshotsInSync(() => {
                if (gen !== _sessionGeneration || !_loaded.profile || !_loaded.notes || !_loaded.watchlist) return;
                _state.serverObservedRevision = _pendingViewRevision;
                refreshSyncLabelFromRevision();
                notify();
            }));
        }
    }

    function init(options) {
        if (_firebaseInitialized && !options?.forceReinit) return getSnapshot();
        const opts = options || {};
        _localStorageRef = opts.storage || null;
        setupBroadcastChannel();
        if (opts.identityCatalog) {
            setIdentityCatalog(opts.identityCatalog);
        }
        const config = root.StockerboardPersonalConfig || opts.config || (root.APP_DATA && root.APP_DATA.auth_config) || { enabled: false, mode: 'DISABLED' };
        const adapter = opts.firebaseAdapter || FirebaseAdapter;
        const fbRes = adapter.initOnce(config, opts.firebaseSdk);
        _state.mode = fbRes.mode;
        _state.capabilities = fbRes.capabilities || Contract.getCapabilities(fbRes.mode);
        _firebaseInitialized = true;

        if (!fbRes.ok && _state.mode !== Contract.MODES.DISABLED) {
            _authDeps = null;
            loadGuestIntoState();
            _state.identityStatus = 'UNAVAILABLE';
            _state.lifecycleState = Contract.STATES.UNAVAILABLE;
            _state.syncStatus = Contract.SYNC_STATUS.UNAVAILABLE;
            _state.syncMessage = 'Private account configuration unavailable';
            _state.lastError = fbRes.error;
            recordDiagnostic(fbRes.error, Contract.ERROR_CLASSES.IDENTITY_UNAVAILABLE, null);
            notify();
            return getSnapshot();
        }

        if (_state.mode === Contract.MODES.DISABLED || !fbRes.auth) {
            _authDeps = null;
            loadGuestIntoState();
            notify();
            return getSnapshot();
        }

        _authDeps = {
            auth: fbRes.auth,
            db: fbRes.db,
            dbError: fbRes.dbError || null,
            sdk: fbRes.sdk || opts.firebaseSdk || root.firebase || null,
            fieldValues: typeof adapter.fieldValues === 'function' ? adapter.fieldValues : () => ({
                serverTimestamp: () => new Date(),
                increment: (n) => n,
            }),
            closeWatchlistOnline: opts.closeWatchlistOnline || adapter.closeWatchlistOnline,
            callManaged: opts.callManaged || adapter.callManaged,
        };
        loadGuestIntoState();
        _state.lifecycleState = Contract.STATES.AUTH_LOADING;
        _state.syncStatus = Contract.SYNC_STATUS.LOADING;
        notify();

        if (typeof _authUnsubscribe === 'function') {
            try { _authUnsubscribe(); } catch (_) { }
            _authUnsubscribe = null;
        }
        Promise.resolve(adapter.ready ? adapter.ready() : undefined).then(() => {
            _authUnsubscribe = fbRes.auth.onAuthStateChanged(handleAuthChanged);
        }).catch((err) => listenerFailed(err, _sessionGeneration));
        return getSnapshot();
    }

    async function signInWithEmailPassword(email, password) {
        if (!_authDeps || !_authDeps.auth) throw new Error('Authentication unavailable');
        return _authDeps.auth.signInWithEmailAndPassword(email, password);
    }

    async function signInWithGoogle() {
        const GoogleAuthProvider =
            (root && root.firebase && root.firebase.auth && root.firebase.auth.GoogleAuthProvider) ||
            (_authDeps && _authDeps.sdk && _authDeps.sdk.auth && _authDeps.sdk.auth.GoogleAuthProvider);
        if (!_authDeps?.auth || !GoogleAuthProvider) throw new Error('Authentication unavailable');
        const provider = new GoogleAuthProvider();
        if (typeof provider.setCustomParameters === 'function') {
            provider.setCustomParameters({ prompt: 'select_account' });
        }
        return _authDeps.auth.signInWithPopup(provider);
    }

    async function signOut() {
        const uid = _state.user && _state.user.uid;
        _sessionGeneration += 1;
        detachAllListenersAndTimers();
        _inFlightOps = 0;
        clearSignedInMemoryToGuest();
        if (uid) broadcastInvalidation(uid);
        if (_authDeps && _authDeps.auth && typeof _authDeps.auth.signOut === 'function') {
            await _authDeps.auth.signOut();
        }
    }

    async function enableCloudSync({ acknowledgedNotice } = {}) {
        if (_state.mode !== Contract.MODES.WATCHLIST_CLOUD_V1) {
            return { ok: false, code: 'MODE_NOT_WATCHLIST_CLOUD' };
        }
        if (!_state.user || !_authDeps || !_authDeps.db) {
            return { ok: false, code: 'CLOUD_UNAVAILABLE' };
        }
        if (acknowledgedNotice !== true) {
            return { ok: false, code: 'NOTICE_ACKNOWLEDGMENT_REQUIRED', noticeVersion: Contract.SPARK_NOTICE_VERSION };
        }
        if (_state.cloudStatus === 'NOT_ENROLLED') {
            return { ok: false, code: 'NOT_ENROLLED' };
        }
        if (_state.cloudStatus === 'SUSPENDED' || _state.cloudStatus === 'CLOSED') {
            return { ok: false, code: `ACCOUNT_${_state.cloudStatus}` };
        }

        const gen = _sessionGeneration;
        const uid = _state.user.uid;
        const db = _authDeps.db;
        const fv = _authDeps.fieldValues();
        const opId = makeOperationId('init');
        const ref = db.collection(Contract.SPARK_COLLECTION).doc(uid);

        _inFlightOps += 1;
        _state.lifecycleState = Contract.STATES.SAVING;
        refreshSyncLabelFromRevision();
        notify();

        try {
            const res = await db.runTransaction(async (tx) => {
                const snap = await tx.get(ref);
                if (gen !== _sessionGeneration || !_state.user || _state.user.uid !== uid) {
                    const err = new Error('Session changed before cloud initialization.');
                    err.code = 'aborted';
                    err.customCode = 'STALE_SESSION_DISCARDED';
                    throw err;
                }
                if (snap.exists) {
                    return { alreadyExists: true, data: snap.data() || {} };
                }
                const initialDoc = {
                    schemaVersion: 1,
                    ownerUid: uid,
                    status: 'ACTIVE',
                    generation: 0,
                    revision: 0,
                    items: {},
                    noticeVersion: Contract.SPARK_NOTICE_VERSION,
                    noticeAcknowledgedAt: fv.serverTimestamp(),
                    createdAt: fv.serverTimestamp(),
                    updatedAt: fv.serverTimestamp(),
                    closedAt: null,
                    lastMutation: { id: opId, kind: 'INIT', itemKey: '' },
                };
                tx.set(ref, initialDoc);
                return { alreadyExists: false, data: { ...initialDoc, items: {} } };
            });

            if (gen !== _sessionGeneration || !_state.user || _state.user.uid !== uid) {
                return { ok: false, code: 'STALE_SESSION_DISCARDED' };
            }
            _inFlightOps = Math.max(0, _inFlightOps - 1);

            const d = res.data || {};
            if (d.status === 'CLOSED' || d.status === 'SUSPENDED') {
                _state.cloudStatus = d.status;
                _state.lifecycleState = d.status === 'CLOSED' ? Contract.STATES.CLOSED : Contract.STATES.SUSPENDED;
                _state.watchlist = [];
                refreshSyncLabelFromRevision();
                notify();
                return { ok: false, code: `ACCOUNT_${d.status}` };
            }

            Storage.setStoragePreference(uid, 'CLOUD', _localStorageRef);
            _state.storageChoice = 'CLOUD_SPARK';
            _state.accountEpoch = Number.isInteger(d.generation) ? d.generation : 0;
            _state.revision = Number.isInteger(d.revision) ? d.revision : 0;
            _state.serverObservedRevision = _state.revision;
            _state.cloudStatus = 'ACTIVE';
            _state.lifecycleState = Contract.STATES.READY;
            _state.watchlist = sparkItemsMapToWatchlist(d.items || {});
            _state.lastError = null;
            _loaded.watchlist = true;
            _sparkSnapshotUnconfirmed = false;
            inspectLegacyImportOpportunity(uid);
            detachAllListenersAndTimers();
            attachSparkListener(uid, gen, _state.accountEpoch);
            refreshSyncLabelFromRevision();
            notify();
            return { ok: true, alreadyExists: Boolean(res.alreadyExists) };
        } catch (err) {
            if (gen !== _sessionGeneration) return { ok: false, code: 'STALE_SESSION_DISCARDED' };
            _inFlightOps = Math.max(0, _inFlightOps - 1);
            const code = (err && err.code) || 'ENABLE_CLOUD_FAILED';
            const cls = Contract.classifyFirestoreError(err);
            _state.lastError = (err && err.message) || code;
            _state.lifecycleState = cls === Contract.ERROR_CLASSES.PERMISSION ? Contract.STATES.UNAVAILABLE : Contract.STATES.UNSAVED;
            recordDiagnostic(code, cls, opId);
            refreshSyncLabelFromRevision();
            notify();
            return { ok: false, code, message: _state.lastError };
        }
    }

    async function switchStorageChoice(target) {
        if (!_state.user || (_state.mode !== Contract.MODES.WATCHLIST_CLOUD_V1 && _state.mode !== Contract.MODES.AUTH_ONLY)) {
            return { ok: false, code: 'NOT_SUPPORTED' };
        }
        if (target === 'OWNER_BROWSER') {
            _sessionGeneration += 1;
            _inFlightOps = 0;
            _retryEnvelopes.clear();
            _sparkSnapshotUnconfirmed = false;
            Storage.setStoragePreference(_state.user.uid, 'BROWSER', _localStorageRef);
            detachAllListenersAndTimers();
            const local = Storage.readOwnerBrowserWatchlist(_state.user.uid, _localStorageRef);
            _state.storageChoice = 'OWNER_BROWSER';
            if (_state.mode === Contract.MODES.AUTH_ONLY) {
                _state.cloudStatus = 'NOT_ENABLED';
            }
            _state.watchlist = local.symbols.map((symbol) => ({ itemId: 'SYM_' + symbol, itemKey: 'S:' + symbol, symbol, ...resolveSymbolIdentity(symbol) }));
            _state.lastError = local.ok ? null : local.code;
            _state.lifecycleState = local.ok ? Contract.STATES.READY : Contract.STATES.UNAVAILABLE;
            inspectLegacyImportOpportunity(_state.user.uid);
            refreshSyncLabelFromRevision();
            notify();
            return { ok: true, storageChoice: 'OWNER_BROWSER' };
        }
        if (target === 'CLOUD_SPARK') {
            if (_state.mode !== Contract.MODES.WATCHLIST_CLOUD_V1 || !_authDeps || !_authDeps.db) {
                return { ok: false, code: 'CLOUD_UNAVAILABLE' };
            }
            const nextGen = ++_sessionGeneration;
            _inFlightOps = 0;
            _retryEnvelopes.clear();
            detachAllListenersAndTimers();
            Storage.setStoragePreference(_state.user.uid, 'CLOUD', _localStorageRef);
            await handleSparkAuthChanged(_state.user, nextGen);
            return { ok: true, storageChoice: _state.storageChoice };
        }
        return { ok: false, code: 'INVALID_STORAGE_CHOICE' };
    }

    async function runSparkSingleKeyMutation(sym, explicitKind) {
        const gen = _sessionGeneration;
        const uid = _state.user.uid;
        const capturedGeneration = Number.isInteger(_state.accountEpoch) ? _state.accountEpoch : 0;
        const capturedRevision = Number.isInteger(_state.revision) ? _state.revision : 0;
        const db = _authDeps.db;
        const fv = _authDeps.fieldValues();
        const ref = db.collection(Contract.SPARK_COLLECTION).doc(uid);

        const storedKey = findSparkStoredKey(_state.watchlist, sym);
        const retryKey = `spark:${uid}:${capturedGeneration}:${sym}`;
        const opId = _retryEnvelopes.get(retryKey)?.id || makeOperationId('wl');
        const resolvedRef = resolveSymbolIdentity(sym);

        const existingMatch = _state.watchlist.find((w) => w.symbol === sym || (resolvedRef.companyId && w.companyId === resolvedRef.companyId));
        const kind = explicitKind || (existingMatch ? 'REMOVE' : 'ADD');
        const targetKey = kind === 'REMOVE' ? storedKey : resolvedRef.itemKey;
        if (!Contract.isValidSparkItemKey(targetKey)) {
            return { ok: false, code: 'INVALID_SYMBOL' };
        }

        _retryEnvelopes.set(retryKey, { id: opId, kind, targetKey });
        _inFlightOps += 1;
        _state.lifecycleState = Contract.STATES.SAVING;
        _state.lastError = null;
        refreshSyncLabelFromRevision();
        notify();

        try {
            const outcome = await db.runTransaction(async (tx) => {
                // Zero UI mutations or notify calls inside Firestore transaction callback!
                const assertTxSessionCurrent = () => {
                    if (
                        gen !== _sessionGeneration ||
                        !_state.user ||
                        _state.user.uid !== uid ||
                        _state.storageChoice !== 'CLOUD_SPARK' ||
                        _state.accountEpoch !== capturedGeneration
                    ) {
                        const err = new Error('Session or storage choice changed before write.');
                        err.code = 'aborted';
                        err.customCode = 'STALE_SESSION_DISCARDED';
                        throw err;
                    }
                };
                assertTxSessionCurrent();
                const snap = await tx.get(ref);
                assertTxSessionCurrent();
                if (!snap.exists) {
                    const err = new Error('Cloud watchlist not initialized.');
                    err.code = 'failed-precondition';
                    throw err;
                }
                const d = snap.data() || {};
                if (d.status !== 'ACTIVE') {
                    const err = new Error(`Cloud watchlist is ${d.status}.`);
                    err.code = 'permission-denied';
                    throw err;
                }
                if (d.generation !== capturedGeneration) {
                    const err = new Error('Watchlist generation changed in another session.');
                    err.code = 'failed-precondition';
                    err.generationChanged = true;
                    throw err;
                }
                const items = d.items && typeof d.items === 'object' ? { ...d.items } : {};
                let effectiveKey = targetKey;

                if (kind === 'ADD') {
                    const symAltKey = `S:${sym}`;
                    if (items[targetKey] === true || items[symAltKey] === true) {
                        return { noop: true, watched: true, data: d };
                    }
                    if (Object.keys(items).length >= Contract.BUDGETS.ACCOUNT_WATCHLIST_MAX) {
                        const err = new Error('Watchlist limit of 500 companies reached.');
                        err.code = 'resource-exhausted';
                        err.customCode = 'WATCHLIST_LIMIT_REACHED';
                        throw err;
                    }
                    items[targetKey] = true;
                } else {
                    const candidateKeys = [targetKey, resolvedRef.itemKey, `S:${sym}`].filter(Boolean);
                    const presentKey = candidateKeys.find((k) => items[k] === true);
                    if (!presentKey) {
                        return { noop: true, watched: false, data: d };
                    }
                    effectiveKey = presentKey;
                    delete items[presentKey];
                }

                const nextRevision = (d.revision || 0) + 1;
                const nextDoc = {
                    items,
                    revision: nextRevision,
                    updatedAt: fv.serverTimestamp(),
                    lastMutation: { id: opId, kind, itemKey: effectiveKey },
                };
                assertTxSessionCurrent();
                tx.update(ref, nextDoc);
                return {
                    noop: false,
                    watched: kind === 'ADD',
                    data: { ...d, items, revision: nextRevision, lastMutation: { id: opId, kind, itemKey: effectiveKey } },
                };
            });

            if (gen !== _sessionGeneration || !_state.user || _state.user.uid !== uid || _state.accountEpoch !== capturedGeneration) {
                return { ok: false, code: 'STALE_SESSION_DISCARDED' };
            }
            _inFlightOps = Math.max(0, _inFlightOps - 1);
            _retryEnvelopes.delete(retryKey);

            const d = outcome.data || {};
            const curGen = Number.isInteger(_state.accountEpoch) ? _state.accountEpoch : -1;
            const curObsRev = Number.isInteger(_state.serverObservedRevision) ? _state.serverObservedRevision : -1;
            const curRev = Number.isInteger(_state.revision) ? _state.revision : -1;
            const outGen = Number.isInteger(d.generation) ? d.generation : _state.accountEpoch;
            const outRev = Number.isInteger(d.revision) ? d.revision : 0;
            const ackIsStale = outGen < curGen || (outGen === curGen && outRev < Math.max(curObsRev, curRev));
            if (!ackIsStale) {
                _state.accountEpoch = outGen;
                _state.revision = Math.max(_state.revision, outRev);
                _state.serverObservedRevision = Math.max(curObsRev, outRev);
                _state.watchlist = sparkItemsMapToWatchlist(d.items || {});
                _sparkSnapshotUnconfirmed = false;
                _loaded.watchlist = true;
            }
            _state.lifecycleState = Contract.STATES.READY;
            _state.lastError = null;
            refreshSyncLabelFromRevision();
            notify();
            return { ok: true, watched: outcome.watched, noop: outcome.noop, revision: _state.revision };
        } catch (err) {
            if (gen !== _sessionGeneration || !_state.user || _state.user.uid !== uid) {
                return { ok: false, code: 'STALE_SESSION_DISCARDED' };
            }
            _inFlightOps = Math.max(0, _inFlightOps - 1);
            const cls = Contract.classifyFirestoreError(err);
            let outCode = (err && (err.customCode || err.code)) || 'MUTATION_FAILED';
            let message = (err && err.message) || outCode;

            // Lost-acknowledgment reconciliation: check authoritative state if transport failed.
            if (cls === Contract.ERROR_CLASSES.TRANSPORT || cls === Contract.ERROR_CLASSES.REVISION_CONFLICT) {
                try {
                    const authoritative = await ref.get();
                    if (gen === _sessionGeneration && _state.user && _state.user.uid === uid && authoritative.exists) {
                        const sd = authoritative.data() || {};
                        _state.watchlist = sparkItemsMapToWatchlist(sd.items || {});
                        _state.accountEpoch = Number.isInteger(sd.generation) ? sd.generation : _state.accountEpoch;
                        _state.revision = Number.isInteger(sd.revision) ? sd.revision : _state.revision;
                        if (sd.generation !== capturedGeneration) {
                            _retryEnvelopes.delete(retryKey);
                            _state.lifecycleState = Contract.STATES.CONFLICT;
                            outCode = 'GENERATION_FENCED';
                            message = 'List was cleared or modified in another session.';
                        } else if (sd.lastMutation && sd.lastMutation.id === opId) {
                            // Original write actually succeeded on server!
                            _retryEnvelopes.delete(retryKey);
                            _state.serverObservedRevision = _state.revision;
                            _sparkSnapshotUnconfirmed = Boolean(authoritative.metadata && authoritative.metadata.fromCache);
                            _state.lifecycleState = Contract.STATES.READY;
                            _state.lastError = null;
                            refreshSyncLabelFromRevision();
                            notify();
                            return { ok: true, watched: kind === 'ADD', reconciled: true, revision: _state.revision };
                        } else if (sd.revision > capturedRevision) {
                            // Newer concurrent mutation superseded ours — do NOT blindly replay!
                            _retryEnvelopes.delete(retryKey);
                            _state.lifecycleState = Contract.STATES.CONFLICT;
                            outCode = 'CONCURRENT_UPDATE_RECONCILED';
                            message = 'List changed on another session. Review current saved items before retrying.';
                        } else {
                            _state.lifecycleState = Contract.STATES.UNSAVED;
                        }
                    } else {
                        _state.lifecycleState = Contract.STATES.UNSAVED;
                    }
                } catch (_) {
                    _state.lifecycleState = Contract.STATES.UNSAVED;
                }
            } else if (cls === Contract.ERROR_CLASSES.PERMISSION) {
                _retryEnvelopes.delete(retryKey);
                // Reconcile runtime control and doc status before ever labeling an active user suspended.
                let reconciled = false;
                try {
                    const freshRt = await readSparkRuntimeAndEnrollment(db, uid);
                    if (gen !== _sessionGeneration || !_state.user || _state.user.uid !== uid) {
                        return { ok: false, code: 'STALE_SESSION_DISCARDED' };
                    }
                    _state.runtimeControl = {
                        loaded: freshRt.loaded,
                        stage: freshRt.stage,
                        writesEnabled: Boolean(freshRt.writesEnabled),
                        enrolled: freshRt.enrolled,
                    };
                    if (!freshRt.valid) {
                        _state.cloudStatus = 'UNAVAILABLE';
                        _state.lifecycleState = Contract.STATES.UNAVAILABLE;
                        reconciled = true;
                    } else if (!freshRt.writesEnabled || (freshRt.stage === 'PILOT' && !freshRt.enrolled)) {
                        _state.cloudStatus = 'WRITES_PAUSED';
                        _state.lifecycleState = Contract.STATES.READY;
                        outCode = 'CLOUD_WRITES_PAUSED';
                        message = 'Cloud writes are temporarily paused.';
                        reconciled = true;
                    } else {
                        try {
                            const checkSnap = await ref.get();
                            if (gen !== _sessionGeneration || !_state.user || _state.user.uid !== uid) {
                                return { ok: false, code: 'STALE_SESSION_DISCARDED' };
                            }
                            if (checkSnap.exists) {
                                const sd = checkSnap.data() || {};
                                if (sd.status === 'SUSPENDED') {
                                    _state.watchlist = [];
                                    _state.cloudStatus = 'SUSPENDED';
                                    _state.lifecycleState = Contract.STATES.SUSPENDED;
                                    reconciled = true;
                                } else if (sd.status === 'CLOSED') {
                                    _state.watchlist = [];
                                    _state.cloudStatus = 'CLOSED';
                                    _state.lifecycleState = Contract.STATES.CLOSED;
                                    reconciled = true;
                                } else {
                                    _state.cloudStatus = 'UNAVAILABLE';
                                    _state.lifecycleState = Contract.STATES.UNAVAILABLE;
                                    reconciled = true;
                                }
                            }
                        } catch (docErr) {
                            if (gen !== _sessionGeneration || !_state.user || _state.user.uid !== uid) {
                                return { ok: false, code: 'STALE_SESSION_DISCARDED' };
                            }
                            if (Contract.classifyFirestoreError(docErr) === Contract.ERROR_CLASSES.PERMISSION) {
                                _state.watchlist = [];
                                _state.cloudStatus = 'SUSPENDED';
                                _state.lifecycleState = Contract.STATES.SUSPENDED;
                                reconciled = true;
                            }
                        }
                    }
                } catch (_) {
                    reconciled = false;
                }
                if (!reconciled) {
                    _state.cloudStatus = 'UNAVAILABLE';
                    _state.lifecycleState = Contract.STATES.UNAVAILABLE;
                }
            } else if (outCode === 'WATCHLIST_LIMIT_REACHED') {
                _retryEnvelopes.delete(retryKey);
                _state.lifecycleState = Contract.STATES.READY;
            } else {
                _state.lifecycleState = cls === Contract.ERROR_CLASSES.REVISION_CONFLICT ? Contract.STATES.CONFLICT : Contract.STATES.UNSAVED;
            }

            _state.lastError = message;
            recordDiagnostic(outCode, cls, opId);
            refreshSyncLabelFromRevision();
            notify();
            return { ok: false, code: outCode, message };
        }
    }

    async function toggleWatchlistSymbol(symbol) {
        const sym = Contract.normalizeSymbol(symbol);
        if (!Contract.isValidSymbol(sym)) {
            return { ok: false, code: 'INVALID_SYMBOL' };
        }
        if (_state.mode === Contract.MODES.AUTH_ONLY && _state.user && _state.storageChoice === 'CLOUD_SPARK') {
            return { ok: false, code: 'CLOUD_UNAVAILABLE' };
        }
        if ((_state.mode === Contract.MODES.AUTH_ONLY || (_state.mode === Contract.MODES.WATCHLIST_CLOUD_V1 && _state.storageChoice === 'OWNER_BROWSER')) && _state.user) {
            if (_state.lifecycleState === Contract.STATES.UNAVAILABLE) return { ok: false, code: 'BROWSER_WATCHLIST_UNREADABLE' };
            const exists = _state.watchlist.some((w) => w.symbol === sym);
            const symbols = exists ? _state.watchlist.map((w) => w.symbol).filter((s) => s !== sym) : [..._state.watchlist.map((w) => w.symbol), sym];
            return { ...saveBrowserWatchlist(symbols), watched: !exists };
        }

        // Guest path: strict 3-company limit via versioned guest key
        if (!_state.user) {
            const cur = Storage.readGuestWatchlist(_localStorageRef).symbols;
            const exists = cur.includes(sym);
            const next = exists ? cur.filter((s) => s !== sym) : [...cur, sym];
            if (!exists && cur.length >= Contract.BUDGETS.GUEST_WATCHLIST_MAX) {
                return { ok: false, code: 'GUEST_LIMIT_REACHED', limit: Contract.BUDGETS.GUEST_WATCHLIST_MAX };
            }
            const writeRes = Storage.writeGuestWatchlist(next, _localStorageRef);
            loadGuestIntoState();
            notify();
            return { ok: writeRes.ok, watched: !exists, count: _state.watchlist.length };
        }

        if (_state.mode === Contract.MODES.WATCHLIST_CLOUD_V1) {
            if (_state.cloudStatus === 'SUSPENDED' || _state.cloudStatus === 'CLOSED') {
                return { ok: false, code: `ACCOUNT_${_state.cloudStatus}` };
            }
            if (_state.cloudStatus === 'WRITES_PAUSED') {
                return { ok: false, code: 'CLOUD_WRITES_PAUSED', message: 'Cloud writes are temporarily paused.' };
            }
            if (![Contract.STATES.READY, Contract.STATES.UNSAVED, Contract.STATES.CONFLICT].includes(_state.lifecycleState)) {
                return { ok: false, code: 'ACCOUNT_NOT_READY', state: _state.lifecycleState };
            }
            return runSparkSingleKeyMutation(sym);
        }

        if (![Contract.STATES.READY, Contract.STATES.UNSAVED, Contract.STATES.CONFLICT].includes(_state.lifecycleState)) {
            return { ok: false, code: 'ACCOUNT_NOT_READY', state: _state.lifecycleState };
        }

        const gen = _sessionGeneration;
        const uid = _state.user.uid;
        const existing = _state.watchlist.find((w) => w.symbol === sym);
        const retry = _retryEnvelopes.get('wl:' + sym);
        const command = retry ? retry.command : existing ? 'WATCHLIST_REMOVE' : 'WATCHLIST_ADD';
        const ref = resolveSymbolIdentity(sym);

        const envelope = retry || Contract.createMutationEnvelope({
            operationId: makeOperationId('wl'),
            accountEpoch: _state.accountEpoch,
            expectedRevision: _state.revision,
            command,
            payload: existing
                ? { itemId: existing.itemId, symbol: sym }
                : {
                    symbol: sym,
                    companyId: ref.companyId,
                    securityId: ref.securityId || null,
                    isin: ref.isin || null,
                    identityStatus: ref.identityStatus,
                    identityMappingVersion: _state.identityMappingVersion,
                },
        });

        _retryEnvelopes.set('wl:' + sym, envelope);
        _inFlightOps += 1;
        _state.lifecycleState = Contract.STATES.SAVING;
        refreshSyncLabelFromRevision();
        notify();

        try {
            const res = await _authDeps.callManaged('mutatePersonalResearch', envelope);
            if (gen !== _sessionGeneration || !_state.user || _state.user.uid !== uid) {
                return { ok: false, code: 'STALE_SESSION_DISCARDED' };
            }
            _inFlightOps = Math.max(0, _inFlightOps - 1);
            _state.revision = Math.max(_state.revision, res.revision);
            if (Array.isArray(res.watchlist)) {
                _state.watchlist = res.watchlist;
            } else if (command === 'WATCHLIST_ADD' && !_state.watchlist.some((w) => w.itemId === res.itemId)) {
                _state.watchlist = [..._state.watchlist, { itemId: res.itemId || ref.companyId || `SYM_${sym}`, symbol: sym, companyId: ref.companyId, identityStatus: ref.identityStatus }];
            } else if (command === 'WATCHLIST_REMOVE') {
                _state.watchlist = _state.watchlist.filter((w) => w.symbol !== sym);
            }
            _state.lifecycleState = Contract.STATES.READY;
            refreshSyncLabelFromRevision();
            notify();
            _retryEnvelopes.delete('wl:' + sym);
            return { ok: true, watched: command === 'WATCHLIST_ADD', revision: res.revision };
        } catch (err) {
            if (gen !== _sessionGeneration) return { ok: false, code: 'STALE_SESSION_DISCARDED' };
            _inFlightOps = Math.max(0, _inFlightOps - 1);
            const code = (err && err.code) || 'MUTATION_FAILED';
            _state.lifecycleState = String(code).toLowerCase().replace('functions/', '') === 'failed-precondition' ? Contract.STATES.CONFLICT : Contract.STATES.UNSAVED;
            _state.lastError = (err && err.message) || code;
            refreshSyncLabelFromRevision();
            notify();
            return { ok: false, code, message: _state.lastError };
        }
    }

    function readCurrentSourceDigest(sourceName, uid) {
        if (sourceName === 'uidBrowser') {
            return Storage.inspectOwnerBrowserWatchlist(uid, _localStorageRef).digest || null;
        }
        if (sourceName === 'guest') {
            const guest = Storage.readGuestWatchlist(_localStorageRef);
            return guest.symbols.length ? Storage.fnv1aDigest(JSON.stringify(guest.symbols)) : null;
        }
        if (sourceName === 'legacy') {
            return Storage.inspectLegacyBrowserWatchlist(_localStorageRef).digest || null;
        }
        return null;
    }

    async function importToCloudFromSource(sourceName, selectedSymbols, options = {}) {
        if (_state.mode !== Contract.MODES.WATCHLIST_CLOUD_V1) {
            return { ok: false, code: 'MODE_NOT_WATCHLIST_CLOUD' };
        }
        if (!_state.user || _state.storageChoice !== 'CLOUD_SPARK' || _state.cloudStatus !== 'ACTIVE') {
            return { ok: false, code: 'CLOUD_NOT_ACTIVE' };
        }
        const sources = _state.importSources;
        if (!sources || !sources[sourceName]) {
            return { ok: false, code: 'UNKNOWN_IMPORT_SOURCE' };
        }
        const src = sources[sourceName];
        const candidateSymbols = Array.isArray(selectedSymbols) ? selectedSymbols : src.items || [];
        const normalizedCandidates = [...new Set(candidateSymbols.map(Contract.normalizeSymbol).filter(Contract.isValidSymbol))];

        const existingSymbols = new Set(_state.watchlist.map((w) => w.symbol));
        const existingKeys = new Set(_state.watchlist.map((w) => w.itemKey).filter(Boolean));
        const missingSymbols = [];
        for (const sym of normalizedCandidates) {
            const ref = resolveSymbolIdentity(sym);
            if (!existingSymbols.has(sym) && !(ref.itemKey && existingKeys.has(ref.itemKey))) {
                missingSymbols.push(sym);
            }
        }

        const remainingCapacity = Math.max(0, Contract.BUDGETS.ACCOUNT_WATCHLIST_MAX - _state.watchlist.length);
        if (missingSymbols.length > remainingCapacity) {
            return {
                ok: false,
                code: 'OVER_CAPACITY_CHOICE_REQUIRED',
                count: _state.watchlist.length + missingSymbols.length,
                limit: Contract.BUDGETS.ACCOUNT_WATCHLIST_MAX,
                remainingCapacity,
            };
        }

        if (!missingSymbols.length) {
            if (sourceName === 'legacy' && src.digest) {
                Storage.setLocalMigrationDecision(_state.user.uid, src.digest, 'IMPORTED', _localStorageRef);
                _state.legacyPreview = null;
                inspectLegacyImportOpportunity(_state.user.uid);
                notify();
            }
            return { ok: true, importedCount: 0, skippedDuplicates: normalizedCandidates.length };
        }

        const gen = _sessionGeneration;
        const uid = _state.user.uid;
        const capturedGeneration = _state.accountEpoch;
        const pacingMs = typeof options.pacingMs === 'number' ? options.pacingMs : Contract.BUDGETS.IMPORT_PACING_MS;

        let completed = 0;
        let failed = 0;
        let lastErr = null;
        const remainingKeys = [...missingSymbols];

        _state.importProgress = {
            active: true,
            sourceName,
            sourceDigest: src.digest,
            capturedGeneration,
            total: missingSymbols.length,
            completed: 0,
            failed: 0,
            remainingKeys: remainingKeys.slice(),
            lastError: null,
        };
        notify();

        for (let i = 0; i < missingSymbols.length; i++) {
            const sym = missingSymbols[i];
            if (gen !== _sessionGeneration || !_state.user || _state.user.uid !== uid || _state.accountEpoch !== capturedGeneration || _state.cloudStatus !== 'ACTIVE') {
                _state.importProgress = {
                    active: false,
                    sourceName,
                    sourceDigest: src.digest,
                    capturedGeneration,
                    total: missingSymbols.length,
                    completed,
                    failed,
                    remainingKeys: missingSymbols.slice(i),
                    lastError: 'SESSION_OR_GENERATION_CHANGED',
                };
                notify();
                return { ok: false, code: 'IMPORT_FENCED', completed, total: missingSymbols.length };
            }
            if (readCurrentSourceDigest(sourceName, uid) !== src.digest) {
                inspectLegacyImportOpportunity(uid);
                _state.importProgress = {
                    active: false,
                    sourceName,
                    sourceDigest: src.digest,
                    capturedGeneration,
                    total: missingSymbols.length,
                    completed,
                    failed,
                    remainingKeys: missingSymbols.slice(i),
                    lastError: 'IMPORT_SOURCE_CHANGED',
                };
                notify();
                return { ok: false, code: 'IMPORT_SOURCE_CHANGED', completed, failed, total: missingSymbols.length };
            }
            const res = await runSparkSingleKeyMutation(sym, 'ADD');
            if (res.ok) {
                completed += 1;
            } else {
                failed += 1;
                lastErr = res.code || res.message || 'IMPORT_STEP_FAILED';
                _state.importProgress = {
                    active: false,
                    sourceName,
                    sourceDigest: src.digest,
                    capturedGeneration,
                    total: missingSymbols.length,
                    completed,
                    failed,
                    remainingKeys: missingSymbols.slice(i),
                    lastError: lastErr,
                };
                notify();
                return { ok: false, code: lastErr, completed, failed, total: missingSymbols.length };
            }
            _state.importProgress = {
                active: i + 1 < missingSymbols.length,
                sourceName,
                sourceDigest: src.digest,
                capturedGeneration,
                total: missingSymbols.length,
                completed,
                failed,
                remainingKeys: missingSymbols.slice(i + 1),
                lastError: null,
            };
            notify();
            if (pacingMs > 0 && i + 1 < missingSymbols.length) {
                await new Promise((r) => setTimeout(r, pacingMs));
            }
        }

        if (sourceName === 'legacy' && src.digest) {
            Storage.setLocalMigrationDecision(uid, src.digest, 'IMPORTED', _localStorageRef);
            _state.legacyPreview = null;
        }
        inspectLegacyImportOpportunity(uid);
        _state.importProgress = {
            active: false,
            sourceName,
            sourceDigest: src.digest,
            capturedGeneration,
            total: missingSymbols.length,
            completed,
            failed: 0,
            remainingKeys: [],
            lastError: null,
        };
        notify();
        return { ok: true, importedCount: completed, total: missingSymbols.length };
    }

    async function clearCloudWatchlist() {
        if (_state.mode !== Contract.MODES.WATCHLIST_CLOUD_V1) {
            return { ok: false, code: 'MODE_NOT_WATCHLIST_CLOUD' };
        }
        if (!_state.user || !_authDeps || !_authDeps.db) {
            return { ok: false, code: 'CLOUD_UNAVAILABLE' };
        }
        if (_state.cloudStatus === 'SUSPENDED' || _state.cloudStatus === 'CLOSED') {
            return { ok: false, code: `ACCOUNT_${_state.cloudStatus}` };
        }
        const gen = _sessionGeneration;
        const uid = _state.user.uid;
        const db = _authDeps.db;
        const fv = _authDeps.fieldValues();
        const opId = makeOperationId('clr');
        const ref = db.collection(Contract.SPARK_COLLECTION).doc(uid);

        _inFlightOps += 1;
        _state.lifecycleState = Contract.STATES.SAVING;
        _state.importProgress = null;
        _retryEnvelopes.clear();
        refreshSyncLabelFromRevision();
        notify();

        try {
            const res = await db.runTransaction(async (tx) => {
                const snap = await tx.get(ref);
                if (gen !== _sessionGeneration || !_state.user || _state.user.uid !== uid || _state.storageChoice !== 'CLOUD_SPARK') {
                    const err = new Error('Session or storage choice changed before clear.');
                    err.code = 'aborted';
                    err.customCode = 'STALE_SESSION_DISCARDED';
                    throw err;
                }
                if (!snap.exists) return { noop: true };
                const d = snap.data() || {};
                if (d.status !== 'ACTIVE') {
                    const err = new Error(`Cannot clear when status is ${d.status}.`);
                    err.code = 'permission-denied';
                    throw err;
                }
                const nextGen = (d.generation || 0) + 1;
                const nextRev = (d.revision || 0) + 1;
                tx.update(ref, {
                    items: {},
                    generation: nextGen,
                    revision: nextRev,
                    updatedAt: fv.serverTimestamp(),
                    lastMutation: { id: opId, kind: 'CLEAR', itemKey: '' },
                });
                return { noop: false, generation: nextGen, revision: nextRev };
            });
            if (gen !== _sessionGeneration || !_state.user || _state.user.uid !== uid) {
                return { ok: false, code: 'STALE_SESSION_DISCARDED' };
            }
            _inFlightOps = Math.max(0, _inFlightOps - 1);
            const curGen = Number.isInteger(_state.accountEpoch) ? _state.accountEpoch : -1;
            const curObsRev = Number.isInteger(_state.serverObservedRevision) ? _state.serverObservedRevision : -1;
            const curRev = Number.isInteger(_state.revision) ? _state.revision : -1;
            const ackIsStale = !res.noop && (
                res.generation < curGen ||
                (res.generation === curGen && res.revision < Math.max(curObsRev, curRev))
            );
            if (!res.noop && !ackIsStale) {
                _state.accountEpoch = res.generation;
                _state.revision = res.revision;
                _state.serverObservedRevision = Math.max(curObsRev, res.revision);
                _state.watchlist = [];
                _sparkSnapshotUnconfirmed = false;
                _loaded.watchlist = true;
            } else if (res.noop && curObsRev < 0) {
                _state.watchlist = [];
            }
            _state.lifecycleState = Contract.STATES.READY;
            _state.lastError = null;
            refreshSyncLabelFromRevision();
            notify();
            return { ok: true, ...res };
        } catch (err) {
            if (gen !== _sessionGeneration) return { ok: false, code: 'STALE_SESSION_DISCARDED' };
            _inFlightOps = Math.max(0, _inFlightOps - 1);
            const code = (err && err.code) || 'CLEAR_FAILED';
            _state.lastError = (err && err.message) || code;
            _state.lifecycleState = Contract.STATES.UNSAVED;
            recordDiagnostic(code, Contract.classifyFirestoreError(err), opId);
            refreshSyncLabelFromRevision();
            notify();
            return { ok: false, code, message: _state.lastError };
        }
    }

    async function closeCloudAccount(options = {}) {
        if (_state.mode !== Contract.MODES.WATCHLIST_CLOUD_V1) {
            return { ok: false, code: 'MODE_NOT_WATCHLIST_CLOUD' };
        }
        if (!_state.user || !_authDeps || !_authDeps.auth) {
            throw new Error('Sign in required');
        }
        const db = _authDeps.db;
        if (_state.cloudStatus !== 'CLOSED' && !db) {
            throw Object.assign(new Error('Cloud erasure is unavailable; identity was not deleted.'), { code: 'CLOUD_UNAVAILABLE' });
        }
        const uid = _state.user.uid;
        const auth = _authDeps.auth;
        const sdk = _authDeps.sdk || root.firebase;
        const fv = _authDeps.fieldValues();
        const opId = makeOperationId('cls');
        const gen = ++_sessionGeneration;
        _closingUid = uid;

        detachAllListenersAndTimers();
        _inFlightOps = 0;
        _retryEnvelopes.clear();
        _state.importProgress = null;
        _state.lifecycleState = Contract.STATES.DELETING;
        _state.closureState = { step: 'REAUTHENTICATING' };
        refreshSyncLabelFromRevision();
        notify();

        try {
            // 1. Recent authentication check via explicit Google reauth (or test hook)
            const curUser = auth.currentUser || _state.user;
            if (typeof options.reauthenticateFn === 'function') {
                await options.reauthenticateFn(curUser);
            } else if (curUser && typeof curUser.reauthenticateWithPopup === 'function' && sdk?.auth?.GoogleAuthProvider) {
                const provider = new sdk.auth.GoogleAuthProvider();
                if (typeof provider.setCustomParameters === 'function') {
                    provider.setCustomParameters({ prompt: 'select_account' });
                }
                const reauthRes = await curUser.reauthenticateWithPopup(provider);
                const reauthUid = (reauthRes && reauthRes.user && reauthRes.user.uid) || (auth.currentUser && auth.currentUser.uid);
                if (reauthUid && reauthUid !== uid) {
                    throw Object.assign(new Error('Reauthenticated with a different account.'), { code: 'REAUTH_UID_MISMATCH' });
                }
            }
            if (gen !== _sessionGeneration) return { ok: false, code: 'STALE_SESSION_DISCARDED' };

            // 2. Commit Firestore CLOSED online first (never queue offline in SDK; never delete Auth without confirmation).
            if (_state.cloudStatus !== 'CLOSED') {
                const ref = db.collection(Contract.SPARK_COLLECTION).doc(uid);
                let docExists = true;
                if (_state.cloudStatus === 'NOT_ENABLED' || _state.cloudStatus === 'NOT_ENROLLED') {
                    try {
                        const probe = await ref.get();
                        docExists = Boolean(probe.exists);
                    } catch (probeErr) {
                        if (Contract.classifyFirestoreError(probeErr) === Contract.ERROR_CLASSES.PERMISSION) {
                            // permission-denied implies SUSPENDED doc exists -> proceed with online CLOSE
                            docExists = true;
                        } else {
                            throw probeErr;
                        }
                    }
                }
                if (docExists) {
                    if (typeof _authDeps.closeWatchlistOnline !== 'function') {
                        throw Object.assign(new Error('Cloud erasure is unavailable; identity was not deleted.'), { code: 'CLOUD_UNAVAILABLE' });
                    }
                    await _authDeps.closeWatchlistOnline(uid, opId, () => gen === _sessionGeneration && _state.user && _state.user.uid === uid);
                }
            }

            if (gen !== _sessionGeneration) return { ok: false, code: 'STALE_SESSION_DISCARDED' };
            _state.watchlist = [];
            _state.cloudStatus = 'CLOSED';
            _state.closureState = { step: 'CLOUD_CLOSED_AUTH_PENDING' };
            _state.lifecycleState = Contract.STATES.CLOSED;
            refreshSyncLabelFromRevision();
            notify();

            // 3. Delete Firebase Auth user ONLY AFTER Firestore CLOSE commits.
            const liveUser = auth.currentUser;
            if (!liveUser || typeof liveUser.delete !== 'function') {
                const err = new Error('Auth deletion unavailable; cloud list is closed and deletion can be resumed.');
                err.code = 'AUTH_DELETE_UNAVAILABLE';
                throw err;
            }
            await liveUser.delete();

            // liveUser.delete() itself fires onAuthStateChanged(null) which advances _sessionGeneration.
            if (_state.user && _state.user.uid !== uid) {
                return { ok: false, code: 'STALE_SESSION_DISCARDED' };
            }
            broadcastInvalidation(uid);
            clearSignedInMemoryToGuest();
            return { ok: true, status: 'CLOSED', authDeleted: true };
        } catch (err) {
            if (_state.user && _state.user.uid !== uid) return { ok: false, code: 'STALE_SESSION_DISCARDED' };
            const code = (err && err.code) || 'CLOSE_FAILED';
            _state.lastError = (err && err.message) || code;
            if (_state.cloudStatus === 'CLOSED') {
                _state.closureState = { step: 'CLOUD_CLOSED_AUTH_PENDING' };
                _state.lifecycleState = Contract.STATES.CLOSED;
            } else if (String(code).includes('popup-closed-by-user') || String(code).includes('cancelled-popup-request')) {
                _state.closureState = { step: 'NONE' };
                _state.lifecycleState = _state.cloudStatus === 'SUSPENDED' ? Contract.STATES.SUSPENDED : Contract.STATES.READY;
            } else {
                _state.lifecycleState = _state.cloudStatus === 'SUSPENDED' ? Contract.STATES.SUSPENDED : Contract.STATES.UNAVAILABLE;
            }
            recordDiagnostic(code, Contract.classifyFirestoreError(err), opId);
            refreshSyncLabelFromRevision();
            notify();
            throw err;
        } finally {
            if (_closingUid === uid) _closingUid = null;
        }
    }

    async function saveNote(draft) {
        if (_state.mode === Contract.MODES.AUTH_ONLY || _state.mode === Contract.MODES.WATCHLIST_CLOUD_V1) {
            return { ok: false, code: 'CLOUD_NOTES_DISABLED' };
        }
        if (!_state.user) return { ok: false, code: 'SIGN_IN_REQUIRED' };
        if (![Contract.STATES.READY, Contract.STATES.UNSAVED, Contract.STATES.CONFLICT].includes(_state.lifecycleState)) {
            return { ok: false, code: 'ACCOUNT_NOT_WRITABLE' };
        }
        const validated = Contract.validateNoteDraft(draft);
        if (!validated.ok) return validated;

        const gen = _sessionGeneration;
        const uid = _state.user.uid;
        const isUpdate = Boolean(validated.value.noteId);
        const draftKey = 'note:' + JSON.stringify(validated.value);
        const envelope = _retryEnvelopes.get(draftKey) || Contract.createMutationEnvelope({
            operationId: makeOperationId('note'),
            accountEpoch: _state.accountEpoch,
            expectedRevision: _state.revision,
            command: isUpdate ? 'NOTE_UPDATE' : 'NOTE_CREATE',
            payload: validated.value,
        });

        _retryEnvelopes.set(draftKey, envelope);
        _inFlightOps += 1;
        _state.lifecycleState = Contract.STATES.SAVING;
        refreshSyncLabelFromRevision();
        notify();

        try {
            const res = await _authDeps.callManaged('mutatePersonalResearch', envelope);
            if (gen !== _sessionGeneration || !_state.user || _state.user.uid !== uid) {
                return { ok: false, code: 'STALE_SESSION_DISCARDED' };
            }
            _inFlightOps = Math.max(0, _inFlightOps - 1);
            _state.revision = Math.max(_state.revision, res.revision);
            _state.lifecycleState = Contract.STATES.READY;
            refreshSyncLabelFromRevision();
            notify();
            _retryEnvelopes.delete(draftKey);
            return { ok: true, noteId: res.noteId, revision: res.revision };
        } catch (err) {
            if (gen !== _sessionGeneration) return { ok: false, code: 'STALE_SESSION_DISCARDED' };
            _inFlightOps = Math.max(0, _inFlightOps - 1);
            _state.lifecycleState = Contract.STATES.UNSAVED;
            _state.lastError = (err && err.message) || 'NOTE_SAVE_FAILED';
            refreshSyncLabelFromRevision();
            notify();
            return { ok: false, code: (err && err.code) || 'NOTE_SAVE_FAILED', message: _state.lastError };
        }
    }

    async function deleteNote(noteId) {
        if (_state.mode === Contract.MODES.AUTH_ONLY || _state.mode === Contract.MODES.WATCHLIST_CLOUD_V1) {
            return { ok: false, code: 'CLOUD_NOTES_DISABLED' };
        }
        if (!_state.user || !Contract.isSafeId(noteId)) return { ok: false, code: 'INVALID_REQUEST' };
        const gen = _sessionGeneration;
        const uid = _state.user.uid;
        const envelope = Contract.createMutationEnvelope({
            operationId: makeOperationId('ndel'),
            accountEpoch: _state.accountEpoch,
            expectedRevision: _state.revision,
            command: 'NOTE_DELETE',
            payload: { noteId },
        });
        _inFlightOps += 1;
        _state.lifecycleState = Contract.STATES.SAVING;
        refreshSyncLabelFromRevision();
        notify();
        try {
            const res = await _authDeps.callManaged('mutatePersonalResearch', envelope);
            if (gen !== _sessionGeneration || !_state.user || _state.user.uid !== uid) {
                return { ok: false, code: 'STALE_SESSION_DISCARDED' };
            }
            _inFlightOps = Math.max(0, _inFlightOps - 1);
            _state.revision = Math.max(_state.revision, res.revision);
            _state.notes = _state.notes.filter((n) => n.noteId !== noteId);
            _state.lifecycleState = Contract.STATES.READY;
            refreshSyncLabelFromRevision();
            notify();
            return { ok: true, revision: res.revision };
        } catch (err) {
            if (gen !== _sessionGeneration) return { ok: false, code: 'STALE_SESSION_DISCARDED' };
            _inFlightOps = Math.max(0, _inFlightOps - 1);
            _state.lifecycleState = Contract.STATES.UNSAVED;
            _state.lastError = (err && err.message) || 'NOTE_DELETE_FAILED';
            refreshSyncLabelFromRevision();
            notify();
            return { ok: false, message: _state.lastError };
        }
    }

    async function importLegacySelected(selectedSymbols) {
        if (!_state.user || !_state.legacyPreview) return { ok: false, code: 'NO_LEGACY_SOURCE' };
        if (_state.mode === Contract.MODES.WATCHLIST_CLOUD_V1 && _state.storageChoice === 'CLOUD_SPARK') {
            return importToCloudFromSource('legacy', selectedSymbols || _state.legacyPreview.items);
        }
        if (_state.mode === Contract.MODES.AUTH_ONLY && _state.storageChoice === 'CLOUD_SPARK') {
            return { ok: false, code: 'CLOUD_UNAVAILABLE' };
        }
        if (_state.mode === Contract.MODES.AUTH_ONLY || (_state.mode === Contract.MODES.WATCHLIST_CLOUD_V1 && _state.storageChoice === 'OWNER_BROWSER')) {
            if (_state.lifecycleState === Contract.STATES.UNAVAILABLE) return { ok: false, code: 'BROWSER_WATCHLIST_UNREADABLE' };
            const result = saveBrowserWatchlist([..._state.watchlist.map((w) => w.symbol), ...(selectedSymbols || _state.legacyPreview.items)]);
            if (result.ok) {
                Storage.setLocalMigrationDecision(_state.user.uid, _state.legacyPreview.digest, 'IMPORTED', _localStorageRef);
                _state.legacyPreview = null;
                inspectLegacyImportOpportunity(_state.user.uid);
                notify();
            }
            return result;
        }
        const gen = _sessionGeneration;
        const uid = _state.user.uid;
        const sourceDigest = _state.legacyPreview.digest;
        const items = (selectedSymbols || _state.legacyPreview.items || []).map((s) => resolveSymbolIdentity(s));
        const res = await _authDeps.callManaged('importLegacyWatchlist', {
            protocolVersion: Contract.PROTOCOL_VERSION,
            accountEpoch: _state.accountEpoch,
            expectedRevision: _state.revision,
            sourceDigest,
            identityMappingVersion: _state.identityMappingVersion,
            items,
        });
        if (gen !== _sessionGeneration || !_state.user || _state.user.uid !== uid) {
            return { ok: false, code: 'STALE_SESSION_DISCARDED' };
        }
        Storage.setLocalMigrationDecision(uid, sourceDigest, 'IMPORTED', _localStorageRef);
        _state.legacyPreview = null;
        if (Number.isInteger(res.revision)) {
            _state.revision = Math.max(_state.revision, res.revision);
        }
        refreshSyncLabelFromRevision();
        notify();
        return { ok: true, ...res };
    }

    function skipLegacyImport() {
        if (!_state.user || !_state.legacyPreview) return;
        if (_state.legacyPreview.digest) {
            Storage.setLocalMigrationDecision(_state.user.uid, _state.legacyPreview.digest, 'SKIPPED', _localStorageRef);
        }
        _state.legacyPreview = null;
        inspectLegacyImportOpportunity(_state.user.uid);
        notify();
    }

    async function exportAccountData() {
        if (!_state.user || !_authDeps) throw new Error('Sign in required');
        if (_state.mode === Contract.MODES.AUTH_ONLY && _state.storageChoice === 'CLOUD_SPARK') {
            throw new Error('Cloud export is unavailable while cloud watchlist sync is turned off');
        }
        if (_state.mode === Contract.MODES.AUTH_ONLY || (_state.mode === Contract.MODES.WATCHLIST_CLOUD_V1 && _state.storageChoice === 'OWNER_BROWSER')) {
            if (_state.lastError && _state.lifecycleState === Contract.STATES.UNAVAILABLE) {
                throw new Error('Browser watchlist is unreadable or unsaved; export was not completed');
            }
            return {
                version: 1,
                storage: 'THIS_BROWSER_ONLY',
                items: _state.watchlist.map((w) => ({
                    symbol: w.symbol,
                    referenceKey: w.itemKey || `S:${w.symbol}`,
                    companyId: w.companyId || null,
                    identityStatus: w.identityStatus,
                })),
                watchlist: _state.watchlist.map((w) => w.symbol),
                exportedAt: new Date().toISOString(),
            };
        }
        if (_state.mode === Contract.MODES.WATCHLIST_CLOUD_V1) {
            if (_state.cloudStatus === 'SUSPENDED' || _state.cloudStatus === 'CLOSED') {
                throw new Error(`Export unavailable while cloud watchlist status is ${_state.cloudStatus}`);
            }
            return {
                version: 1,
                schemaVersion: 1,
                storage: 'FIRESTORE_SPARK_WATCHLIST_V1',
                noticeVersion: _state.noticeVersion,
                generation: _state.accountEpoch,
                revision: _state.revision,
                items: _state.watchlist.map((w) => ({
                    symbol: w.symbol,
                    referenceKey: w.itemKey,
                    companyId: w.companyId || null,
                    identityStatus: w.identityStatus,
                })),
                watchlist: _state.watchlist.map((w) => w.symbol),
                exportedAt: new Date().toISOString(),
            };
        }
        const uid = _state.user.uid;
        const gen = _sessionGeneration;
        const result = await _authDeps.callManaged('exportAccountData', { protocolVersion: Contract.PROTOCOL_VERSION, accountEpoch: _state.accountEpoch });
        if (gen !== _sessionGeneration || _state.user?.uid !== uid) throw new Error('STALE_SESSION_DISCARDED');
        return result;
    }

    function exportDiagnostics() {
        return {
            version: 1,
            protocolVersion: Contract.PROTOCOL_VERSION,
            appVersion: _state.identityMappingVersion || 'STOCKERBOARD_SPARK_V1',
            mode: _state.mode,
            storageChoice: _state.storageChoice,
            cloudStatus: _state.cloudStatus,
            lifecycleState: _state.lifecycleState,
            syncStatus: _state.syncStatus,
            runtimeStage: _state.runtimeControl.stage,
            writesEnabled: _state.runtimeControl.writesEnabled,
            lastDiagnostic: _state.diagnostics ? { ..._state.diagnostics } : null,
            exportedAt: new Date().toISOString(),
        };
    }

    async function deleteAccount({ mode = 'CLEAR_CLOUD_DATA', reauthenticateFn } = {}) {
        if (_state.mode === Contract.MODES.AUTH_ONLY) {
            throw new Error('Cloud accounts are disabled; use the browser watchlist clear control');
        }
        if (_state.mode === Contract.MODES.WATCHLIST_CLOUD_V1) {
            if (mode === 'CLEAR_CLOUD_DATA') {
                return clearCloudWatchlist();
            }
            return closeCloudAccount({ reauthenticateFn });
        }
        if (!_state.user || !_authDeps) throw new Error('Sign in required');
        const uid = _state.user.uid;
        if (!_deleteRequest || _deleteRequest.uid !== uid || _deleteRequest.confirmScope !== mode) {
            _deleteRequest = { uid, protocolVersion: Contract.PROTOCOL_VERSION, accountEpoch: _state.accountEpoch, confirmScope: mode };
        }
        const gen = ++_sessionGeneration;
        detachAllListenersAndTimers();
        _inFlightOps = 0;
        _state.lifecycleState = Contract.STATES.DELETING;
        _state.syncStatus = Contract.SYNC_STATUS.LOADING;
        _state.syncMessage = 'Deleting cloud research data...';
        notify();
        try {
            const { uid: ignored, ...payload } = _deleteRequest;
            const res = await _authDeps.callManaged('deleteAccountData', payload);
            if (gen !== _sessionGeneration || _state.user?.uid !== uid) return { ok: false, code: 'STALE_SESSION_DISCARDED' };
            broadcastInvalidation(uid);
            _deleteRequest = null;
            clearSignedInMemoryToGuest();
            await _authDeps.auth.signOut();
            return res;
        } catch (err) {
            if (gen !== _sessionGeneration || _state.user?.uid !== uid) return { ok: false, code: 'STALE_SESSION_DISCARDED' };
            _state.lifecycleState = Contract.STATES.UNAVAILABLE;
            _state.lastError = err.code || err.message;
            refreshSyncLabelFromRevision();
            notify();
            throw err;
        }
    }

    function deduplicateCanonicalSymbols(symbols) {
        const deduped = [];
        const seenCompanies = new Set();
        const seenSymbols = new Set();
        for (const raw of Array.isArray(symbols) ? symbols : []) {
            const sym = Contract.normalizeSymbol(raw);
            if (!Contract.isValidSymbol(sym) || seenSymbols.has(sym)) continue;
            const resolved = resolveSymbolIdentity(sym);
            const canonicalKey = resolved.companyId ? `C:${resolved.companyId}` : null;
            if (canonicalKey && seenCompanies.has(canonicalKey)) continue;
            seenSymbols.add(sym);
            if (canonicalKey) seenCompanies.add(canonicalKey);
            deduped.push(sym);
        }
        return deduped;
    }

    function saveBrowserWatchlist(symbols) {
        const result = Storage.writeOwnerBrowserWatchlist(_state.user.uid, deduplicateCanonicalSymbols(symbols), _localStorageRef);
        if (result.ok) {
            _state.watchlist = result.symbols.map((symbol) => ({ itemId: 'SYM_' + symbol, itemKey: 'S:' + symbol, symbol, ...resolveSymbolIdentity(symbol) }));
            _state.lastError = null;
            _state.lifecycleState = Contract.STATES.READY;
            inspectLegacyImportOpportunity(_state.user.uid);
        } else {
            _state.lastError = result.code;
            _state.lifecycleState = Contract.STATES.UNSAVED;
        }
        refreshSyncLabelFromRevision();
        notify();
        return result;
    }

    function clearRetainedBrowserSource(sourceName) {
        if (!_state.user) return false;
        if (sourceName === 'uidBrowser') {
            Storage.clearOwnerBrowserWatchlist(_state.user.uid, _localStorageRef);
        } else if (sourceName === 'guest') {
            Storage.clearGuestWatchlist(_localStorageRef);
        } else if (sourceName === 'legacy') {
            Storage.clearLegacyBrowserWatchlist(_localStorageRef);
            _state.legacyPreview = null;
        } else {
            return false;
        }
        inspectLegacyImportOpportunity(_state.user.uid);
        notify();
        return true;
    }

    async function importGuestWatchlist() {
        if (!_state.user) return { ok: false, code: 'SIGN_IN_REQUIRED' };
        if (_state.mode === Contract.MODES.WATCHLIST_CLOUD_V1 && _state.storageChoice === 'CLOUD_SPARK') {
            return importToCloudFromSource('guest');
        }
        if (_state.mode !== Contract.MODES.AUTH_ONLY && _state.mode !== Contract.MODES.WATCHLIST_CLOUD_V1) {
            return { ok: false, code: 'SIGN_IN_REQUIRED' };
        }
        if (_state.lifecycleState === Contract.STATES.UNAVAILABLE) return { ok: false, code: 'BROWSER_WATCHLIST_UNREADABLE' };
        return saveBrowserWatchlist([..._state.watchlist.map((w) => w.symbol), ...Storage.readGuestWatchlist(_localStorageRef).symbols]);
    }

    async function replaceWatchlist(symbols) {
        if (!Array.isArray(symbols) || symbols.some((s) => typeof s !== 'string')) return { ok: false, code: 'INVALID_SYMBOL' };
        if (_state.mode === Contract.MODES.AUTH_ONLY && _state.user && _state.storageChoice === 'CLOUD_SPARK') {
            return { ok: false, code: 'CLOUD_UNAVAILABLE' };
        }
        if ((_state.mode === Contract.MODES.AUTH_ONLY || (_state.mode === Contract.MODES.WATCHLIST_CLOUD_V1 && _state.storageChoice === 'OWNER_BROWSER')) && _state.user) {
            if (_state.lifecycleState === Contract.STATES.UNAVAILABLE && symbols.length) return { ok: false, code: 'BROWSER_WATCHLIST_UNREADABLE' };
            if (symbols.length === 0 && _state.lifecycleState === Contract.STATES.UNAVAILABLE) {
                Storage.clearOwnerBrowserWatchlist(_state.user.uid, _localStorageRef);
            }
            return saveBrowserWatchlist(symbols);
        }
        const uid = _state.user?.uid || null;
        const gen = _sessionGeneration;
        const normalized = [...new Set(symbols.map(Contract.normalizeSymbol))];
        if (!uid) {
            const result = Storage.writeGuestWatchlist(normalized, _localStorageRef);
            if (result.ok) {
                loadGuestIntoState();
                notify();
            }
            return result;
        }
        if (_state.mode === Contract.MODES.WATCHLIST_CLOUD_V1 && normalized.length === 0) {
            return clearCloudWatchlist();
        }
        for (const current of [..._state.watchlist]) {
            if (!normalized.includes(current.symbol)) {
                const result = await toggleWatchlistSymbol(current.symbol);
                if (!result.ok) return result;
                if (gen !== _sessionGeneration || _state.user?.uid !== uid) return { ok: false, code: 'STALE_SESSION_DISCARDED' };
            }
        }
        for (const symbol of normalized) {
            if (!_state.watchlist.some((w) => w.symbol === symbol)) {
                const result = await toggleWatchlistSymbol(symbol);
                if (!result.ok) return result;
                if (gen !== _sessionGeneration || _state.user?.uid !== uid) return { ok: false, code: 'STALE_SESSION_DISCARDED' };
            }
        }
        return { ok: true };
    }

    async function startFresh() {
        if (_state.mode === Contract.MODES.AUTH_ONLY || _state.mode === Contract.MODES.WATCHLIST_CLOUD_V1) {
            throw new Error('Cloud accounts cannot be reset with startFresh');
        }
        if (!_state.user) throw new Error('Sign in required');
        await _authDeps.callManaged('bootstrapAccount', { protocolVersion: Contract.PROTOCOL_VERSION, startFresh: true });
        return handleAuthChanged(_state.user);
    }

    function resetForTests() {
        _sessionGeneration += 1;
        detachAllListenersAndTimers();
        if (typeof _authUnsubscribe === 'function') {
            try { _authUnsubscribe(); } catch (_) { }
            _authUnsubscribe = null;
        }
        if (_broadcast && typeof _broadcast.close === 'function') {
            try { _broadcast.close(); } catch (_) { }
            _broadcast = null;
        }
        _inFlightOps = 0;
        _loaded = {};
        _pendingViewRevision = -1;
        _sparkSnapshotUnconfirmed = false;
        _retryEnvelopes.clear();
        _deleteRequest = null;
        _closingUid = null;
        _firebaseInitialized = false;
        _authDeps = null;
        _state = DEFAULT_STATE();
        if (FirebaseAdapter && typeof FirebaseAdapter.resetForTests === 'function') {
            FirebaseAdapter.resetForTests();
        }
    }

    return {
        init,
        subscribe,
        getSnapshot,
        setIdentityCatalog,
        loadIdentityCatalogFromUrl,
        resolveSymbolIdentity,
        signInWithEmailPassword,
        signInWithGoogle,
        signOut,
        enableCloudSync,
        switchStorageChoice,
        importToCloudFromSource,
        clearCloudWatchlist,
        closeCloudAccount,
        clearRetainedBrowserSource,
        toggleWatchlistSymbol,
        replaceWatchlist,
        importGuestWatchlist,
        startFresh,
        saveNote,
        deleteNote,
        importLegacySelected,
        skipLegacyImport,
        exportAccountData,
        exportDiagnostics,
        deleteAccount,
        getSessionGeneration: () => _sessionGeneration,
        resetForTests,
    };
});
