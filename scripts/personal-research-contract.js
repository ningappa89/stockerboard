(function (root, factory) {
    'use strict';
    const api = factory();
    if (typeof module === 'object' && module.exports) {
        module.exports = api;
    }
    root.StockerboardPersonalContract = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    const PROTOCOL_VERSION = 'PERSONAL_RESEARCH_V1';
    const SCHEMA_VERSION = 1;
    const DEMO_PROJECT_ID = 'demo-stockerboard-personal-local';
    const SPARK_NOTICE_VERSION = 'WL_SPARK_NOTICE_V1';
    const SPARK_COLLECTION = 'watchlists_v1';
    const SPARK_CONTROL_COLLECTION = 'watchlist_control_v1';
    const SPARK_ENROLLMENT_COLLECTION = 'watchlist_enrollments_v1';

    const MODES = Object.freeze({
        DISABLED: 'DISABLED',
        AUTH_ONLY: 'AUTH_ONLY',
        WATCHLIST_CLOUD_V1: 'WATCHLIST_CLOUD_V1',
        EMULATOR: 'EMULATOR',
        PRODUCTION: 'PRODUCTION',
    });

    const MODE_CAPABILITIES = Object.freeze({
        DISABLED: Object.freeze({
            googleAuth: false,
            uidBrowserList: false,
            directFirestoreWatchlist: false,
            callableFunctions: false,
            cloudNotes: false,
            persistentOfflineQueue: false,
        }),
        AUTH_ONLY: Object.freeze({
            googleAuth: true,
            uidBrowserList: true,
            directFirestoreWatchlist: false,
            callableFunctions: false,
            cloudNotes: false,
            persistentOfflineQueue: false,
        }),
        WATCHLIST_CLOUD_V1: Object.freeze({
            googleAuth: true,
            uidBrowserList: true,
            directFirestoreWatchlist: true,
            callableFunctions: false,
            cloudNotes: false,
            persistentOfflineQueue: false,
        }),
        EMULATOR: Object.freeze({
            googleAuth: true,
            uidBrowserList: false,
            directFirestoreWatchlist: false,
            callableFunctions: true,
            cloudNotes: true,
            persistentOfflineQueue: false,
        }),
        PRODUCTION: Object.freeze({
            googleAuth: true,
            uidBrowserList: false,
            directFirestoreWatchlist: false,
            callableFunctions: true,
            cloudNotes: true,
            persistentOfflineQueue: false,
        }),
    });

    const STATES = Object.freeze({
        GUEST: 'GUEST',
        AUTH_LOADING: 'AUTH_LOADING',
        ACCOUNT_LOADING: 'ACCOUNT_LOADING',
        READY: 'READY',
        SAVING: 'SAVING',
        UNSAVED: 'UNSAVED',
        CONFLICT: 'CONFLICT',
        SUSPENDED: 'SUSPENDED',
        CLOSED: 'CLOSED',
        DELETING: 'DELETING',
        UNAVAILABLE: 'UNAVAILABLE',
    });

    const SYNC_STATUS = Object.freeze({
        LOCAL: 'LOCAL',
        LOADING: 'LOADING',
        SAVING: 'SAVING',
        SAVED: 'SAVED',
        SYNCED: 'SYNCED',
        UNSAVED: 'UNSAVED',
        CONFLICT: 'CONFLICT',
        SUSPENDED: 'SUSPENDED',
        UNAVAILABLE: 'UNAVAILABLE',
    });

    const BUDGETS = Object.freeze({
        GUEST_WATCHLIST_MAX: 3,
        ACCOUNT_WATCHLIST_MAX: 500,
        ACCOUNT_NOTES_MAX: 200,
        NOTE_TITLE_MAX_CHARS: 160,
        NOTE_BODY_MAX_UTF8_BYTES: 8192,
        EXPORT_MAX_BYTES: 2 * 1024 * 1024,
        LEGACY_IMPORT_MAX_BYTES: 512 * 1024,
        LEGACY_IMPORT_MAX_ITEMS: 1000,
        RECENT_AUTH_MAX_AGE_SECONDS: 900, // 15-minute internal policy
        IMPORT_PACING_MS: 25,
    });

    const ERROR_CLASSES = Object.freeze({
        AUTHENTICATION: 'authentication',
        PERMISSION: 'permission',
        VALIDATION: 'validation',
        IDENTITY_UNAVAILABLE: 'identity_unavailable',
        REVISION_CONFLICT: 'revision_conflict',
        QUOTA: 'quota',
        TRANSPORT: 'transport',
        MIGRATION: 'migration',
        DELETION: 'deletion',
    });

    const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
    const SAFE_SYMBOL_RE = /^[A-Z0-9&_.-]{1,40}$/;
    const SPARK_ITEM_KEY_RE = /^(C:[A-Za-z0-9_-]{1,64}|S:[A-Z0-9&_.-]{1,40})$/;

    function getCapabilities(mode) {
        return MODE_CAPABILITIES[mode] || MODE_CAPABILITIES.DISABLED;
    }

    function utf8ByteLength(str) {
        if (typeof str !== 'string') return 0;
        if (typeof TextEncoder !== 'undefined') {
            return new TextEncoder().encode(str).length;
        }
        return Buffer.byteLength(str, 'utf8');
    }

    function isSafeId(value) {
        return typeof value === 'string' && SAFE_ID_RE.test(value);
    }

    function normalizeSymbol(value) {
        if (typeof value !== 'string') return '';
        return value.trim().toUpperCase();
    }

    function isValidSymbol(value) {
        return typeof value === 'string' && SAFE_SYMBOL_RE.test(value);
    }

    function isValidSparkItemKey(key) {
        return typeof key === 'string' && key.length <= 66 && SPARK_ITEM_KEY_RE.test(key);
    }

    function parseSparkItemKey(key) {
        if (!isValidSparkItemKey(key)) {
            return { valid: false, kind: null, value: null };
        }
        return {
            valid: true,
            kind: key[0],
            value: key.slice(2),
        };
    }

    function toSparkItemKey({ symbol, companyId, identityStatus }) {
        if (identityStatus === 'RESOLVED' && isSafeId(companyId)) {
            const candidate = `C:${companyId}`;
            if (isValidSparkItemKey(candidate)) return candidate;
        }
        const sym = normalizeSymbol(symbol);
        if (isValidSymbol(sym)) {
            return `S:${sym}`;
        }
        return null;
    }

    function classifyFirestoreError(err) {
        const rawCode = String((err && err.code) || '').toLowerCase().replace(/^firestore\//, '').replace(/^functions\//, '').replace(/^auth\//, '');
        if (rawCode === 'permission-denied' || rawCode === 'unauthenticated') return ERROR_CLASSES.PERMISSION;
        if (rawCode === 'failed-precondition' || rawCode === 'aborted') return ERROR_CLASSES.REVISION_CONFLICT;
        if (rawCode === 'resource-exhausted') return ERROR_CLASSES.QUOTA;
        if (rawCode === 'unavailable' || rawCode === 'deadline-exceeded') return ERROR_CLASSES.TRANSPORT;
        if (rawCode === 'requires-recent-login' || rawCode === 'popup-closed-by-user') return ERROR_CLASSES.AUTHENTICATION;
        if (rawCode === 'invalid-argument') return ERROR_CLASSES.VALIDATION;
        return ERROR_CLASSES.TRANSPORT;
    }

    function validateModeConfig(config) {
        if (!config || typeof config !== 'object') {
            return { ok: false, mode: MODES.DISABLED, reason: 'MISSING_CONFIG' };
        }
        const mode = config.mode || MODES.DISABLED;
        if (mode === MODES.AUTH_ONLY && (config.enabled !== true || config.identity_enabled !== true)) {
            return { ok: true, mode: MODES.DISABLED, reason: 'IDENTITY_LOGIN_DISABLED' };
        }
        if (mode === MODES.PRODUCTION && config.personal_research_enabled !== true) {
            return { ok: true, mode: MODES.DISABLED, reason: 'ROLLOUT_DISABLED' };
        }
        if (mode === MODES.WATCHLIST_CLOUD_V1) {
            if (config.enabled !== true || config.identity_enabled !== true) {
                return { ok: true, mode: MODES.DISABLED, reason: 'IDENTITY_LOGIN_DISABLED' };
            }
            if (config.watchlist_cloud_enabled !== true) {
                // Identity stays available as AUTH_ONLY if cloud watchlist sync flag is off.
                const authFallback = validateModeConfig({ ...config, mode: MODES.AUTH_ONLY });
                return { ok: authFallback.ok, mode: MODES.AUTH_ONLY, reason: 'WATCHLIST_CLOUD_DISABLED' };
            }
        }
        if (!Object.values(MODES).includes(mode)) {
            return { ok: false, mode: MODES.DISABLED, reason: 'INVALID_MODE' };
        }
        if (mode === MODES.DISABLED) {
            return { ok: true, mode: MODES.DISABLED, reason: null };
        }
        const fb = config.firebaseConfig;
        if (!fb || typeof fb !== 'object' || !fb.projectId || !fb.apiKey) {
            return { ok: false, mode, reason: 'INCOMPLETE_FIREBASE_CONFIG' };
        }
        if (mode === MODES.AUTH_ONLY && (config.emulators || fb.projectId === DEMO_PROJECT_ID)) {
            if (fb.projectId !== DEMO_PROJECT_ID || config.emulators?.authUrl !== 'http://127.0.0.1:19099' || config.one_tap_enabled) {
                return { ok: false, mode, reason: 'AUTH_ONLY_EMULATOR_CONFIG_INVALID' };
            }
        }
        if (mode === MODES.WATCHLIST_CLOUD_V1 && (config.emulators || fb.projectId === DEMO_PROJECT_ID)) {
            const em = config.emulators;
            if (
                fb.projectId !== DEMO_PROJECT_ID ||
                !em ||
                em.authUrl !== 'http://127.0.0.1:19099' ||
                em.firestoreHost !== '127.0.0.1' ||
                Number(em.firestorePort) !== 18080 ||
                config.one_tap_enabled
            ) {
                return { ok: false, mode, reason: 'SPARK_EMULATOR_CONFIG_INVALID' };
            }
        }
        if (mode === MODES.EMULATOR) {
            if (fb.projectId !== DEMO_PROJECT_ID) {
                return { ok: false, mode, reason: 'EMULATOR_PROJECT_ID_MISMATCH' };
            }
            const em = config.emulators;
            if (!em || !em.authUrl || !em.firestoreHost || !em.firestorePort || !em.functionsUrl) {
                return { ok: false, mode, reason: 'INCOMPLETE_EMULATOR_ENDPOINTS' };
            }
            if (
                em.authUrl !== 'http://127.0.0.1:19099' ||
                em.firestoreHost !== '127.0.0.1' ||
                Number(em.firestorePort) !== 18080 ||
                em.functionsUrl !== 'http://127.0.0.1:15001'
            ) {
                return { ok: false, mode, reason: 'EMULATOR_ENDPOINT_MISMATCH' };
            }
            if (config.one_tap_enabled) {
                return { ok: false, mode, reason: 'ONE_TAP_MUST_BE_DISABLED_IN_EMULATOR' };
            }
        }
        return { ok: true, mode, reason: null };
    }

    function validateNoteDraft(draft) {
        if (!draft || typeof draft !== 'object') {
            return { ok: false, code: 'INVALID_NOTE_PAYLOAD', message: 'Note payload must be an object.' };
        }
        const title = typeof draft.title === 'string' ? draft.title.trim() : '';
        const body = typeof draft.body === 'string' ? draft.body : '';
        if (!title) {
            return { ok: false, code: 'EMPTY_NOTE_TITLE', message: 'Note title is required.' };
        }
        if (title.length > BUDGETS.NOTE_TITLE_MAX_CHARS) {
            return {
                ok: false,
                code: 'NOTE_TITLE_TOO_LONG',
                message: `Note title exceeds ${BUDGETS.NOTE_TITLE_MAX_CHARS} characters.`,
            };
        }
        const bytes = utf8ByteLength(body);
        if (!body.trim()) {
            return { ok: false, code: 'EMPTY_NOTE_BODY', message: 'Note body is required.' };
        }
        if (bytes > BUDGETS.NOTE_BODY_MAX_UTF8_BYTES) {
            return {
                ok: false,
                code: 'NOTE_BODY_TOO_LARGE',
                message: `Note body exceeds ${BUDGETS.NOTE_BODY_MAX_UTF8_BYTES} UTF-8 bytes.`,
            };
        }
        if (draft.noteId !== undefined && draft.noteId !== null && !isSafeId(draft.noteId)) {
            return { ok: false, code: 'INVALID_NOTE_ID', message: 'Invalid note identifier.' };
        }
        return {
            ok: true,
            value: {
                noteId: draft.noteId || null,
                title,
                body,
                companyId: typeof draft.companyId === 'string' ? draft.companyId.trim() : null,
                symbol: normalizeSymbol(draft.symbol || ''),
                releaseRef: typeof draft.releaseRef === 'string' ? draft.releaseRef.trim().slice(0, 128) : null,
            },
        };
    }

    function createMutationEnvelope({ operationId, accountEpoch, expectedRevision, command, payload }) {
        if (!isSafeId(operationId)) throw new Error('Invalid operationId');
        if (!Number.isInteger(accountEpoch) || accountEpoch < 0) throw new Error('Invalid accountEpoch');
        if (!Number.isInteger(expectedRevision) || expectedRevision < 0) throw new Error('Invalid expectedRevision');
        if (typeof command !== 'string' || !command) throw new Error('Invalid command');
        if (payload && typeof payload === 'object' && ('uid' in payload || 'ownerUid' in payload)) {
            throw new Error('Client payload must not specify uid');
        }
        return {
            protocolVersion: PROTOCOL_VERSION,
            operationId,
            accountEpoch,
            expectedRevision,
            command,
            payload: payload || {},
        };
    }

    return {
        PROTOCOL_VERSION,
        SCHEMA_VERSION,
        DEMO_PROJECT_ID,
        SPARK_NOTICE_VERSION,
        SPARK_COLLECTION,
        SPARK_CONTROL_COLLECTION,
        SPARK_ENROLLMENT_COLLECTION,
        MODES,
        MODE_CAPABILITIES,
        getCapabilities,
        STATES,
        SYNC_STATUS,
        BUDGETS,
        ERROR_CLASSES,
        SAFE_ID_RE,
        SAFE_SYMBOL_RE,
        SPARK_ITEM_KEY_RE,
        utf8ByteLength,
        isSafeId,
        normalizeSymbol,
        isValidSymbol,
        isValidSparkItemKey,
        parseSparkItemKey,
        toSparkItemKey,
        classifyFirestoreError,
        validateModeConfig,
        validateNoteDraft,
        createMutationEnvelope,
    };
});
