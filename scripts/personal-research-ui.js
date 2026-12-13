(function (root) {
    'use strict';

    const Account = root.StockerboardAccount;
    const Contract = root.StockerboardPersonalContract;
    const Storage = root.StockerboardPersonalStorage;

    let _mounted = false;
    let _unsavedDraftText = '';
    let _activePanel = null; // 'watchlist' | 'notes' | 'settings' | 'legacy'
    let _editingNote = null;
    let _ownerKey = null;
    let _draft = { symbol: '', title: '', body: '' };
    let _formMessage = '';
    let _noticeChecked = false;
    let _opener = null;
    const _backgroundInert = new Map();
    let _bodyOverflow = '';

    function el(tag, attrs, text) {
        const node = document.createElement(tag);
        if (attrs) {
            for (const [k, v] of Object.entries(attrs)) {
                if (k === 'className') node.className = v;
                else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
                else if (v !== undefined && v !== null) node.setAttribute(k, String(v));
            }
        }
        if (text !== undefined && text !== null) node.textContent = String(text);
        return node;
    }

    function escapeHtmlSafeStatus(status, snap) {
        if (snap && snap.mode === 'WATCHLIST_CLOUD_V1' && snap.user) {
            if (snap.closureState && snap.closureState.step === 'CLOUD_CLOSED_AUTH_PENDING') return 'Deletion incomplete';
            if (snap.cloudStatus === 'SUSPENDED') return 'Account saving restricted';
            if (snap.cloudStatus === 'CLOSED') return 'Cloud account closed';
            if (snap.storageChoice === 'OWNER_BROWSER') return 'This browser';
            if (snap.lifecycleState === 'ACCOUNT_LOADING' || status === 'LOADING') return 'Loading saved companies...';
            if (status === 'SAVING') return 'Saving...';
            if (status === 'SYNCED' || status === 'SAVED') return 'Saved to account';
            if (status === 'UNSAVED') return 'Not saved';
            if (status === 'CONFLICT') return 'Conflict';
            if (status === 'UNAVAILABLE') return 'Cloud saving unavailable';
        }
        const map = {
            LOCAL: 'Local',
            LOADING: 'Loading',
            SAVING: 'Saving',
            SAVED: 'Saved',
            SYNCED: 'Synced',
            UNSAVED: 'Unsaved',
            CONFLICT: 'Conflict',
            SUSPENDED: 'Restricted',
            UNAVAILABLE: 'Unavailable',
        };
        return map[status] || 'Local';
    }

    function downloadJsonFile(filename, dataObj) {
        const payload = typeof dataObj === 'string' ? dataObj : JSON.stringify(dataObj, null, 2);
        const url = URL.createObjectURL(new Blob([payload], { type: 'application/json' }));
        const a = el('a', { href: url, download: filename });
        document.body.append(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
    }

    function ensureDrawer() {
        let drawer = document.getElementById('sbPersonalDrawer');
        if (drawer) return drawer;
        drawer = el('aside', {
            id: 'sbPersonalDrawer',
            className: 'sb-pr-drawer',
            role: 'dialog',
            'aria-modal': 'true',
            'aria-labelledby': 'sbPrDrawerTitle',
            hidden: 'hidden',
        });
        document.body.appendChild(drawer);
        document.addEventListener('keydown', (ev) => {
            if (ev.key === 'Tab' && !drawer.hidden) {
                const nodes = [...drawer.querySelectorAll('button,input,textarea,a[href]')].filter((n) => !n.disabled && !n.hidden && n.getClientRects().length);
                const first = nodes[0];
                const last = nodes[nodes.length - 1];
                if (!drawer.contains(document.activeElement)) {
                    ev.preventDefault(); first?.focus();
                } else if (ev.shiftKey && document.activeElement === first) {
                    ev.preventDefault();
                    last?.focus();
                } else if (!ev.shiftKey && document.activeElement === last) {
                    ev.preventDefault();
                    first?.focus();
                }
            }
            if (ev.key === 'Escape' && !drawer.hidden) {
                closeDrawer();
            }
        });
        return drawer;
    }

    function closeDrawer() {
        const drawer = document.getElementById('sbPersonalDrawer');
        if (drawer) {
            drawer.hidden = true;
            drawer.replaceChildren();
        }
        _activePanel = null;
        for (const [node, inert] of _backgroundInert) { if (node.isConnected) node.inert = inert; }
        _backgroundInert.clear();
        document.body.style.overflow = _bodyOverflow;
        if (_opener && _opener.isConnected) _opener.focus();
    }

    function openDrawer(panel) {
        if (!_activePanel) {
            _opener = document.activeElement;
            _bodyOverflow = document.body.style.overflow;
        }
        _activePanel = panel;
        renderDrawer(Account ? Account.getSnapshot() : null);
        const drawer = ensureDrawer();
        for (const node of document.body.children) {
            if (node !== drawer && !_backgroundInert.has(node)) { _backgroundInert.set(node, node.inert); node.inert = true; }
        }
        document.body.style.overflow = 'hidden';
        drawer.querySelector('.sb-pr-close')?.focus();
    }

    function renderDrawer(snap) {
        if (!_activePanel || !snap) return;
        const focused = document.activeElement;
        const focusLabel = focused?.getAttribute('aria-label');
        const focusText = focused?.textContent;
        const selection = focused?.selectionStart;
        const drawer = ensureDrawer();
        drawer.hidden = false;
        drawer.replaceChildren();

        const header = el('div', { className: 'sb-pr-header' });
        const titleMap = {
            watchlist: 'Personal Watchlist',
            notes: 'Private Research Notes',
            settings: 'Account & Privacy Settings',
            legacy: 'Import Previous Browser Watchlist',
        };
        header.append(
            el('h2', { id: 'sbPrDrawerTitle', className: 'sb-pr-title' }, titleMap[_activePanel] || 'Personal Research'),
            el('button', { type: 'button', className: 'sb-pr-close', 'aria-label': 'Close panel', onClick: closeDrawer }, '✕')
        );
        drawer.append(header);

        const body = el('div', { className: 'sb-pr-body' });

        if (snap.user) {
            const acctBar = el('div', { className: 'sb-pr-account-bar' });
            acctBar.append(
                el('span', { className: 'sb-pr-account-email' }, snap.user.email || snap.user.uid),
                el('span', { className: `sb-pr-status sb-pr-status-${snap.syncStatus.toLowerCase()}`, role: 'status', 'aria-live': 'polite' }, escapeHtmlSafeStatus(snap.syncStatus, snap))
            );
            body.append(acctBar);
        }

        if (_activePanel === 'legacy' && snap.legacyPreview) {
            renderLegacyPanel(body, snap);
        } else if (_activePanel === 'notes') {
            renderNotesPanel(body, snap);
        } else if (_activePanel === 'settings') {
            renderSettingsPanel(body, snap);
        } else {
            renderWatchlistPanel(body, snap);
        }

        drawer.append(body);
        const restore = focusLabel ? [...drawer.querySelectorAll('[aria-label]')].find((n) => n.getAttribute('aria-label') === focusLabel)
            : focusText && [...drawer.querySelectorAll('button')].find(n => n.textContent === focusText);
        if (restore) {
            restore.focus();
            if (typeof selection === 'number' && restore.setSelectionRange) restore.setSelectionRange(selection, selection);
        }
    }

    function renderWatchlistPanel(body, snap) {
        if (snap.user && snap.cloudStatus === 'SUSPENDED') {
            body.append(
                el('div', { className: 'sb-pr-card' },
                    el('p', { className: 'sb-pr-card-title' }, 'Account saving restricted'),
                    el('p', { className: 'sb-pr-muted' }, 'Cloud watchlist access for this account is currently restricted. You can request help or close the cloud account from Settings.')
                ),
                el('button', { type: 'button', className: 'sb-pr-btn-secondary', onClick: () => openDrawer('settings') }, 'Open Account Settings')
            );
            return;
        }
        if (snap.user && (snap.cloudStatus === 'CLOSED' || (snap.closureState && snap.closureState.step === 'CLOUD_CLOSED_AUTH_PENDING'))) {
            body.append(
                el('div', { className: 'sb-pr-card' },
                    el('p', { className: 'sb-pr-card-title' }, 'Cloud watchlist closed'),
                    el('p', { className: 'sb-pr-muted' }, snap.syncMessage || 'Your cloud watchlist has been cleared and closed.')
                ),
                el('button', { type: 'button', className: 'sb-pr-btn-secondary', onClick: () => openDrawer('settings') }, 'Review Account Closure')
            );
            return;
        }
        if (snap.user && snap.lifecycleState === 'ACCOUNT_LOADING') {
            body.append(el('div', { className: 'sb-pr-empty', role: 'status', 'aria-live': 'polite' }, 'Loading saved companies...'));
            return;
        }
        if (snap.user && snap.storageChoice === 'CLOUD_SPARK' && snap.cloudStatus === 'UNAVAILABLE' && !snap.watchlist.length) {
            body.append(el('p', { role: 'status', 'aria-live': 'polite' }, 'Cloud watchlist could not be loaded. This does not mean your saved list is empty. Retry from Account Settings or explicitly choose browser storage.'),
                el('button', { type: 'button', className: 'sb-pr-btn-secondary', onClick: () => openDrawer('settings') }, 'Open Account Settings'));
            return;
        }

        const storageDesc = !snap.user
            ? 'Guest watchlist stores up to 3 companies on this browser only.'
            : (snap.mode === 'AUTH_ONLY' || snap.storageChoice === 'OWNER_BROWSER')
                ? 'Up to 500 companies are saved for this Google account on this browser only. They do not sync to other devices. Clearing site data removes them.'
                : 'Watchlist entries are synced to your Google account (up to 500 companies). Market and valuation numbers come from shared certified Stockerboard releases.';

        body.append(el('p', { className: 'sb-pr-muted' }, storageDesc));

        if (snap.mode === 'AUTH_ONLY' && snap.user && Storage.readGuestWatchlist().symbols.length) {
            body.append(el('p', { className: 'sb-pr-muted' }, 'Your guest watchlist is preserved separately. Copy it here only if it belongs to you.'));
            body.append(el('button', {
                type: 'button',
                className: 'sb-pr-btn-secondary',
                onClick: async () => {
                    const result = await Account.importGuestWatchlist();
                    if (!result.ok) body.append(el('p', { role: 'alert' }, result.code));
                },
            }, 'Copy guest watchlist into this list'));
        }

        if (snap.mode === 'WATCHLIST_CLOUD_V1' && snap.user && snap.storageChoice === 'OWNER_BROWSER' && snap.cloudStatus === 'NOT_ENABLED') {
            body.append(
                el('div', { className: 'sb-pr-card' },
                    el('p', { className: 'sb-pr-card-title' }, 'Optional cross-device watchlist sync'),
                    el('p', { className: 'sb-pr-muted' }, 'Enable Spark cloud saving in Settings to access up to 500 companies across devices.'),
                    el('button', { type: 'button', className: 'sb-pr-btn-primary', onClick: () => openDrawer('settings') }, 'Review & enable account saving')
                )
            );
        }

        if (!snap.watchlist.length) {
            body.append(el('div', { className: 'sb-pr-empty' }, 'No companies in your watchlist yet. Add a company from search or any company research page.'));
            return;
        }

        const ul = el('ul', { className: 'sb-pr-list' });
        const generation = Account.getSessionGeneration();
        const panel = _activePanel;
        for (const item of snap.watchlist) {
            const li = el('li', { className: 'sb-pr-list-item' });
            const info = el('div', { className: 'sb-pr-item-meta' });
            info.append(
                el('a', { href: `/stockerboard_company_overview.html?symbol=${encodeURIComponent(item.symbol)}`, className: 'sb-pr-symbol-link' }, item.symbol),
                el('small', { className: 'sb-pr-muted' }, item.companyId ? `Issuer ${item.companyId}` : 'Unresolved issuer reference')
            );
            const remove = async () => {
                if (generation !== Account.getSessionGeneration() ||
                    !Account.getSnapshot().watchlistSymbols.includes(item.symbol)) return;
                clearWatchlistFeedback('sbDrawerWatchlistFeedback');
                const res = await Account.toggleWatchlistSymbol(item.symbol);
                if (generation !== Account.getSessionGeneration() || _activePanel !== panel) return;
                if (res && !res.ok) {
                    // The account update can rebuild the drawer before the action returns.
                    const currentBody = document.getElementById('sbPersonalDrawer')?.querySelector('.sb-pr-body');
                    renderWatchlistFailure(currentBody, res, remove, 'sbDrawerWatchlistFeedback');
                } else {
                    clearWatchlistFeedback('sbDrawerWatchlistFeedback');
                }
            };
            const removeBtn = el('button', {
                type: 'button',
                className: 'sb-pr-btn-secondary',
                'aria-label': `Remove ${item.symbol} from watchlist`,
                onClick: remove,
            }, 'Remove');
            li.append(info, removeBtn);
            ul.append(li);
        }
        body.append(ul);
    }

    function renderNotesPanel(body, snap) {
        if (snap.mode === 'AUTH_ONLY' || snap.mode === 'WATCHLIST_CLOUD_V1') {
            body.append(el('p', { className: 'sb-pr-muted' }, 'Private cloud notes are not enabled in this release. Your existing local Decision Journal remains stored only in this browser.'));
            return;
        }
        if (!snap.user) {
            body.append(el('div', { className: 'sb-pr-empty' }, 'Sign in to save private plain-text notes linked to companies.'));
            return;
        }

        body.append(el('p', { className: 'sb-pr-muted' }, 'Private notes are visible only to this account. They are separate from the local Decision Journal on this device.'));

        const activeSymbol = getCurrentCompanySymbol();
        const form = el('form', { className: 'sb-pr-note-form' });
        const symInput = el('input', {
            type: 'text',
            className: 'sb-pr-input',
            placeholder: 'Symbol (e.g. TCS)',
            maxlength: '40',
            value: _draft.symbol || activeSymbol || '',
            'aria-label': 'Company symbol',
        });
        const titleInput = el('input', {
            type: 'text',
            className: 'sb-pr-input',
            placeholder: 'Note title (plain text, max 160 chars)',
            maxlength: '160',
            value: _draft.title || '',
            'aria-label': 'Note title',
        });
        const bodyInput = el('textarea', {
            className: 'sb-pr-textarea',
            placeholder: 'Plain-text research notes (max 8 KiB)...',
            rows: '5',
            'aria-label': 'Note body',
        });
        bodyInput.value = _draft.body || '';
        symInput.addEventListener('input', () => { _draft.symbol = symInput.value; });
        titleInput.addEventListener('input', () => { _draft.title = titleInput.value; });
        bodyInput.addEventListener('input', () => {
            _unsavedDraftText = bodyInput.value;
            _draft.body = bodyInput.value;
        });

        const msgBox = el('div', { className: 'sb-pr-form-msg', role: 'status', 'aria-live': 'polite' }, _formMessage);
        const btnRow = el('div', { className: 'sb-pr-actions' });
        const saveBtn = el('button', { type: 'submit', className: 'sb-pr-btn-primary' }, _editingNote ? 'Update Note' : 'Save Private Note');
        const copyBtn = el('button', {
            type: 'button',
            className: 'sb-pr-btn-secondary',
            onClick: async () => {
                try {
                    if (!navigator.clipboard) throw new Error('Clipboard unavailable');
                    await navigator.clipboard.writeText(`${_draft.title}\n\n${_draft.body}`);
                    msgBox.textContent = 'Draft copied to clipboard.';
                } catch (_) {
                    msgBox.textContent = 'Copy unavailable. Select and copy the draft manually.';
                }
            },
        }, 'Copy draft');
        btnRow.append(saveBtn, copyBtn);

        form.addEventListener('submit', async (ev) => {
            ev.preventDefault();
            const owner = _ownerKey;
            const gen = Account.getSessionGeneration();
            _formMessage = 'Saving...';
            const capturedDraft = { ..._draft };
            const res = await Account.saveNote({
                noteId: _editingNote ? _editingNote.noteId : null,
                symbol: capturedDraft.symbol || symInput.value,
                title: capturedDraft.title,
                body: capturedDraft.body,
            });
            if (owner !== _ownerKey || gen !== Account.getSessionGeneration()) return;
            if (res.ok) {
                _draft = { symbol: '', title: '', body: '' };
                _unsavedDraftText = '';
                _editingNote = null;
                _formMessage = 'Saved.';
            } else {
                _formMessage = `Unsaved (${res.message || res.code}). Retry Save or Copy draft.`;
            }
            renderDrawer(Account.getSnapshot());
        });

        form.append(symInput, titleInput, bodyInput, msgBox, btnRow);
        body.append(form);

        const list = el('div', { className: 'sb-pr-notes-list' });
        if (!snap.notes.length) {
            list.append(el('div', { className: 'sb-pr-empty' }, 'No saved private notes yet.'));
        } else {
            for (const note of snap.notes) {
                const card = el('article', { className: 'sb-pr-note-card' });
                card.append(
                    el('div', { className: 'sb-pr-note-head' }, `${note.symbol || 'GENERAL'} · ${note.title}`),
                    el('pre', { className: 'sb-pr-note-body' }, note.body),
                    el('div', { className: 'sb-pr-actions' }, '')
                );
                const actions = card.lastChild;
                actions.append(
                    el('button', {
                        type: 'button',
                        className: 'sb-pr-btn-secondary',
                        onClick: () => {
                            _editingNote = note;
                            _draft = { symbol: note.symbol || '', title: note.title, body: note.body };
                            _unsavedDraftText = note.body;
                            renderDrawer(Account.getSnapshot());
                        },
                    }, 'Edit'),
                    el('button', {
                        type: 'button',
                        className: 'sb-pr-btn-danger',
                        onClick: async () => { await Account.deleteNote(note.noteId); },
                    }, 'Delete')
                );
                list.append(card);
            }
        }
        body.append(list);
    }

    function renderLegacyPanel(body, snap) {
        const lp = snap.legacyPreview;
        body.append(
            el('p', { className: 'sb-pr-muted' }, `This browser contains a prior unscoped watchlist (${lp.items.length} item(s)). On a shared device it may belong to another user. Nothing is imported automatically.`),
            el('div', { className: 'sb-pr-legacy-preview' }, lp.items.join(', ') || lp.error || 'Malformed data')
        );
        const actions = el('div', { className: 'sb-pr-actions' });
        if (lp.status === 'AVAILABLE' && lp.items.length) {
            actions.append(el('button', {
                type: 'button',
                className: 'sb-pr-btn-primary',
                onClick: async () => {
                    try {
                        await Account.importLegacySelected(lp.items);
                        openDrawer('watchlist');
                    } catch (err) {
                        body.append(el('p', { role: 'alert' }, 'Import failed: ' + (err.code || err.message)));
                    }
                },
            }, `Import ${lp.items.length} selected companies`));
        } else if (lp.rawForExport) {
            actions.append(el('button', {
                type: 'button',
                className: 'sb-pr-btn-secondary',
                onClick: () => downloadJsonFile('stockerboard-legacy-raw.json', { raw: lp.rawForExport, error: lp.error }),
            }, 'Download raw copy'));
        }
        actions.append(el('button', {
            type: 'button',
            className: 'sb-pr-btn-secondary',
            onClick: () => {
                Account.skipLegacyImport();
                closeDrawer();
            },
        }, 'Skip'));
        body.append(actions);
    }

    function renderMigrationCard(body, snap, messageNode) {
        const sources = snap.importSources;
        if (!sources) return;
        const defs = [
            { key: 'uidBrowser', label: 'Retained account browser list', warn: 'Saved previously on this browser for your Google UID.' },
            { key: 'guest', label: 'Guest browser watchlist', warn: 'Up to 3 guest companies on this browser; verify they are yours.' },
            { key: 'legacy', label: 'Legacy unscoped browser list', warn: 'Shared-device warning: old unscoped list may belong to another browser user.' },
        ];
        const remaining = Math.max(0, 500 - snap.watchlist.length);
        const availableSources = defs.filter((d) => sources[d.key] && (sources[d.key].count > 0 || sources[d.key].error));
        if (!availableSources.length) return;

        const card = el('section', { className: 'sb-pr-card', 'aria-label': 'Browser watchlist sources' });
        card.append(
            el('h3', { className: 'sb-pr-card-title' }, 'Retained browser watchlists'),
            el('p', { className: 'sb-pr-muted' }, `Remaining cloud capacity: ${remaining} of 500 slots. Original browser copies remain untouched until you remove them.`)
        );

        if (snap.importProgress && (snap.importProgress.active || snap.importProgress.lastError)) {
            const p = snap.importProgress;
            card.append(
                el('div', { className: 'sb-pr-progress', role: 'status', 'aria-live': 'polite' },
                    p.lastError
                        ? `Import paused (${p.completed}/${p.total} imported): ${p.lastError}. Retry preserves completed items.`
                        : `Importing ${p.completed} of ${p.total} companies...`
                )
            );
        }

        for (const def of availableSources) {
            const src = sources[def.key];
            const sub = el('div', { className: 'sb-pr-card' });
            sub.append(
                el('strong', null, `${def.label} (${src.count})`),
                el('p', { className: 'sb-pr-muted' }, `${def.warn}${src.unresolvedCount ? ` Includes ${src.unresolvedCount} unresolved symbol(s).` : ''}`)
            );
            const row = el('div', { className: 'sb-pr-actions' });
            if (src.error && src.rawForExport) {
                row.append(
                    el('button', {
                        type: 'button',
                        className: 'sb-pr-btn-secondary',
                        onClick: () => downloadJsonFile(`stockerboard-${def.key}-backup.json`, { raw: src.rawForExport, error: src.error }),
                    }, 'Export unreadable copy'),
                    el('button', {
                        type: 'button',
                        className: 'sb-pr-btn-danger',
                        onClick: () => {
                            if (root.confirm('Discard unreadable local list?')) Account.clearRetainedBrowserSource(def.key);
                        },
                    }, 'Discard unreadable copy')
                );
            } else if (src.count > 0) {
                if (snap.storageChoice === 'CLOUD_SPARK' && snap.cloudStatus === 'ACTIVE') {
                    row.append(el('button', {
                        type: 'button',
                        className: 'sb-pr-btn-primary',
                        onClick: async () => {
                            const res = await Account.importToCloudFromSource(def.key);
                            if (!res.ok) {
                                messageNode.textContent = res.code === 'OVER_CAPACITY_CHOICE_REQUIRED'
                                    ? `Combined list (${res.count}) exceeds 500 limit. Export or clear items first (${res.remainingCapacity} slots left).`
                                    : `Import could not finish: ${res.code}`;
                            } else {
                                messageNode.textContent = `Imported ${res.importedCount} company entries into your cloud account.`;
                            }
                        },
                    }, `Import (${src.count}) to cloud`));
                }
                row.append(el('button', {
                    type: 'button',
                    className: 'sb-pr-btn-secondary',
                    onClick: () => {
                        if (root.confirm(`Remove this retained browser copy (${def.label})? Cloud list and local Decision Journal stay intact.`)) {
                            Account.clearRetainedBrowserSource(def.key);
                        }
                    },
                }, 'Remove browser copy'));
            }
            sub.append(row);
            card.append(sub);
        }
        body.append(card);
    }

    function renderSparkSettingsPanel(body, snap) {
        const message = el('p', { className: 'sb-pr-form-msg', role: 'status', 'aria-live': 'polite' },
            snap.lastError ? `${snap.syncMessage} (${snap.lastError})` : snap.syncMessage
        );

        if (!snap.user) {
            body.append(
                el('p', { className: 'sb-pr-muted' }, 'Signed out. Watchlist uses local guest storage (up to 3 companies). Sign in with Google for up to 500 saved companies.'),
                el('div', { className: 'sb-pr-actions' },
                    el('button', {
                        type: 'button',
                        className: 'sb-pr-btn-primary',
                        onClick: async () => {
                            try { await Account.signInWithGoogle(); }
                            catch (err) { message.textContent = err.code || 'Google sign-in could not be completed'; }
                        },
                    }, 'Sign in with Google')
                ),
                message
            );
            return;
        }

        // Suspended state
        if (snap.cloudStatus === 'SUSPENDED') {
            body.append(
                el('div', { className: 'sb-pr-card' },
                    el('h3', { className: 'sb-pr-card-title' }, 'Account saving restricted'),
                    el('p', { className: 'sb-pr-muted' }, 'Cloud watchlist additions and removals are restricted for this account. Your Google sign-in and local Decision Journal are separate. Contact community@stockerboard.com for help, or close the cloud watchlist below.'),
                    el('div', { className: 'sb-pr-actions' },
                        el('button', {
                            type: 'button',
                            className: 'sb-pr-btn-danger',
                            onClick: async () => {
                                if (!root.confirm('Close cloud watchlist permanently? Cloud watchlist entries will be emptied and your Google Firebase Auth user deleted after recent Google confirmation. Local Decision Journal on this device is untouched.')) return;
                                try {
                                    await Account.closeCloudAccount();
                                    closeDrawer();
                                } catch (err) {
                                    message.textContent = `Closure incomplete: ${err.code || err.message}`;
                                }
                            },
                        }, 'Close cloud account'),
                        el('button', { type: 'button', className: 'sb-pr-btn-secondary', onClick: () => Account.signOut() }, 'Sign out')
                    )
                ),
                message
            );
        } else if (snap.cloudStatus === 'CLOSED' || (snap.closureState && snap.closureState.step === 'CLOUD_CLOSED_AUTH_PENDING')) {
            body.append(
                el('div', { className: 'sb-pr-card' },
                    el('h3', { className: 'sb-pr-card-title' }, 'Deletion incomplete'),
                    el('p', { className: 'sb-pr-muted' }, 'Your cloud watchlist has been emptied and marked closed, but Firebase Authentication identity removal did not finish. Resume below after recent Google confirmation.'),
                    el('div', { className: 'sb-pr-actions' },
                        el('button', {
                            type: 'button',
                            className: 'sb-pr-btn-danger',
                            onClick: async () => {
                                try {
                                    await Account.closeCloudAccount();
                                    closeDrawer();
                                } catch (err) {
                                    message.textContent = `Resume failed: ${err.code || err.message}`;
                                }
                            },
                        }, 'Finish closing account'),
                        el('button', { type: 'button', className: 'sb-pr-btn-secondary', onClick: () => Account.signOut() }, 'Sign out')
                    )
                ),
                message
            );
        } else {
            // Identity & storage choice card
            const storageCard = el('section', { className: 'sb-pr-card', 'aria-label': 'Storage choice' });
            storageCard.append(
                el('h3', { className: 'sb-pr-card-title' }, 'Watchlist Storage'),
                el('p', { className: 'sb-pr-muted' },
                    snap.storageChoice === 'CLOUD_SPARK'
                        ? `Account watchlist: ${snap.syncMessage}. Private cloud notes are off; your local Decision Journal stays on this browser.`
                        : `Currently stored on this browser (${snap.watchlist.length} of 500 companies).`
                )
            );

            if (snap.storageChoice === 'OWNER_BROWSER' && (snap.cloudStatus === 'NOT_ENABLED' || snap.cloudStatus === 'ACTIVE' || snap.cloudStatus === 'WRITES_PAUSED')) {
                if (snap.cloudStatus === 'NOT_ENABLED') {
                    storageCard.append(
                        el('p', { className: 'sb-pr-muted' }, 'Notice (WL_SPARK_NOTICE_V1): Enabling account saving stores only your company watchlist reference keys (up to 500) in Google Cloud Firestore so your list follows your Google sign-in across devices. No notes, brokerage credentials, or financial values are uploaded. You can export, clear, or close your cloud list anytime.'),
                        (() => {
                            const lbl = el('label', { className: 'sb-pr-check-row' });
                            const chk = el('input', { type: 'checkbox', 'aria-label': 'Acknowledge cloud watchlist notice' });
                            chk.checked = _noticeChecked;
                            chk.addEventListener('change', () => {
                                _noticeChecked = chk.checked;
                                renderDrawer(Account.getSnapshot());
                            });
                            lbl.append(chk, el('span', null, 'I understand only my watchlist (up to 500 companies) syncs to Google Cloud Firestore.'));
                            return lbl;
                        })(),
                        el('button', {
                            type: 'button',
                            className: 'sb-pr-btn-primary',
                            disabled: _noticeChecked ? null : 'disabled',
                            onClick: async () => {
                                const res = await Account.enableCloudSync({ acknowledgedNotice: _noticeChecked });
                                if (!res.ok) message.textContent = `Could not enable account saving: ${res.code}`;
                            },
                        }, 'Enable account saving')
                    );
                } else {
                    storageCard.append(
                        el('button', {
                            type: 'button',
                            className: 'sb-pr-btn-primary',
                            onClick: () => Account.switchStorageChoice('CLOUD_SPARK'),
                        }, 'Use cloud watchlist')
                    );
                }
            } else if (snap.storageChoice === 'CLOUD_SPARK') {
                storageCard.append(
                    el('button', {
                        type: 'button', className: 'sb-pr-btn-primary',
                        onClick: () => Account.switchStorageChoice('CLOUD_SPARK'),
                    }, 'Refresh account watchlist'),
                    el('button', {
                        type: 'button',
                        className: 'sb-pr-btn-secondary',
                        onClick: () => Account.switchStorageChoice('OWNER_BROWSER'),
                    }, 'Switch to This browser only')
                );
            } else if (snap.cloudStatus === 'NOT_ENROLLED') {
                storageCard.append(el('p', { className: 'sb-pr-muted' }, 'Using UID-scoped browser storage (up to 500 companies).'));
            }
            body.append(storageCard);

            // Migration sources section
            renderMigrationCard(body, snap, message);

            // Export / Clear / Close card
            const actionsCard = el('section', { className: 'sb-pr-card', 'aria-label': 'Account actions' });
            actionsCard.append(el('h3', { className: 'sb-pr-card-title' }, 'Export, Clear & Close'));
            const actions = el('div', { className: 'sb-pr-actions' });
            actions.append(
                el('button', {
                    type: 'button',
                    className: 'sb-pr-btn-primary',
                    onClick: async () => {
                        try {
                            const data = await Account.exportAccountData();
                            downloadJsonFile(`stockerboard-watchlist-${new Date().toISOString().slice(0, 10)}.json`, data);
                            message.textContent = 'Watchlist export downloaded.';
                        } catch (err) {
                            message.textContent = err.message;
                        }
                    },
                }, 'Export watchlist JSON')
            );
            if (snap.storageChoice === 'CLOUD_SPARK') {
                actions.append(
                    el('button', {
                        type: 'button',
                        className: 'sb-pr-btn-danger',
                        onClick: async () => {
                            if (!root.confirm('Clear cloud watchlist? Saved cloud companies will be removed; your Google sign-in, retained browser copies, and local Decision Journal remain.')) return;
                            const res = await Account.clearCloudWatchlist();
                            message.textContent = res.ok ? 'Cloud watchlist cleared.' : `Clear failed: ${res.code}`;
                        },
                    }, 'Clear cloud watchlist'),
                    el('button', {
                        type: 'button',
                        className: 'sb-pr-btn-danger',
                        onClick: async () => {
                            if (!root.confirm('Close cloud account? Export any list you want to keep first. Your cloud watchlist will be emptied and marked closed, followed by Google Firebase identity deletion (requires recent Google confirmation). Browser copies on other devices and your local Decision Journal stay on each browser.')) return;
                            try {
                                await Account.closeCloudAccount();
                                closeDrawer();
                            } catch (err) {
                                message.textContent = `Closure incomplete: ${err.code || err.message}`;
                            }
                        },
                    }, 'Close cloud account')
                );
            } else {
                actions.append(
                    el('button', {
                        type: 'button',
                        className: 'sb-pr-btn-danger',
                        onClick: async () => {
                            if (!root.confirm('Clear this Google account\'s watchlist on this browser?')) return;
                            const res = await Account.replaceWatchlist([]);
                            if (!res.ok) message.textContent = res.code;
                        },
                    }, 'Clear this browser watchlist')
                );
            }
            actions.append(el('button', { type: 'button', className: 'sb-pr-btn-secondary', onClick: () => Account.signOut() }, 'Sign out'));
            actionsCard.append(actions);
            body.append(actionsCard, message);
        }

        // Redacted support diagnostic card (no tokens, email, or watchlist symbols)
        const supportCard = el('section', { className: 'sb-pr-card', 'aria-label': 'Support diagnostics' });
        supportCard.append(
            el('h3', { className: 'sb-pr-card-title' }, 'Support & Diagnostics'),
            el('p', { className: 'sb-pr-muted' }, 'Need help? Contact community@stockerboard.com. Download redacted diagnostics (contains status codes only — no email, tokens, or company lists).'),
            el('div', { className: 'sb-pr-actions' },
                el('button', {
                    type: 'button',
                    className: 'sb-pr-btn-secondary',
                    onClick: () => {
                        downloadJsonFile('stockerboard-redacted-diagnostics.json', Account.exportDiagnostics());
                        message.textContent = 'Redacted diagnostic file downloaded.';
                    },
                }, 'Download redacted diagnostics')
            )
        );
        body.append(supportCard);
    }

    function renderSettingsPanel(body, snap) {
        if (snap.mode === 'WATCHLIST_CLOUD_V1') {
            renderSparkSettingsPanel(body, snap);
            return;
        }
        if (snap.mode === 'AUTH_ONLY') {
            if (snap.user && snap.storageChoice === 'CLOUD_SPARK') {
                body.append(el('p', { role:'status', className:'sb-pr-muted' }, 'Your account watchlist is unavailable in this release. Retained browser copies have not replaced it. You may explicitly use a separate browser list while account saving is restored.'),
                    el('button', { type:'button', className:'sb-pr-btn-primary', onClick:()=>Account.switchStorageChoice('OWNER_BROWSER') }, 'Use retained browser watchlist'),
                    el('button', { type:'button', className:'sb-pr-btn-secondary', onClick:()=>Account.signOut() }, 'Sign out'));
                return;
            }
            body.append(el('p', { className: 'sb-pr-muted' }, 'Google sign-in identifies your browser watchlist. Watchlists stay on this device; cloud saving and private notes are off. Other people using this browser profile may access its stored data.'));
            const message = el('p', { role: 'status' }, snap.lastError ? snap.syncMessage + ' (' + snap.lastError + ')' : '');
            const actions = el('div', { className: 'sb-pr-actions' });
            if (!snap.user) {
                actions.append(el('button', {
                    type: 'button',
                    className: 'sb-pr-btn-primary',
                    onClick: async () => {
                        try { await Account.signInWithGoogle(); }
                        catch (err) { message.textContent = err.code || 'Google sign-in could not be completed'; }
                    },
                }, 'Sign in with Google'));
            } else {
                actions.append(el('button', {
                    type: 'button',
                    className: 'sb-pr-btn-primary',
                    onClick: async () => {
                        try {
                            const data = await Account.exportAccountData();
                            downloadJsonFile('stockerboard-browser-watchlist.json', data);
                        } catch (err) { message.textContent = err.message; }
                    },
                }, 'Export browser watchlist'));
                if (Storage.readGuestWatchlist().symbols.length) {
                    actions.append(el('button', {
                        type: 'button',
                        className: 'sb-pr-btn-secondary',
                        onClick: async () => {
                            const result = await Account.importGuestWatchlist();
                            if (!result.ok) message.textContent = result.code;
                        },
                    }, 'Copy guest watchlist into this list'));
                }
                actions.append(el('button', {
                    type: 'button',
                    className: 'sb-pr-btn-danger',
                    onClick: async () => {
                        if (!root.confirm('Clear this Google account\'s watchlist on this browser? Your guest list and Decision Journal remain.')) return;
                        const result = await Account.replaceWatchlist([]);
                        if (!result.ok) message.textContent = result.code;
                    },
                }, 'Clear this browser watchlist'));
                actions.append(el('button', { type: 'button', className: 'sb-pr-btn-secondary', onClick: () => Account.signOut() }, 'Sign out'));
            }
            body.append(actions, message);
            return;
        }
        if (!snap.user) {
            body.append(el('p', { className: 'sb-pr-muted' }, snap.mode === 'DISABLED'
                ? 'Account saving is temporarily unavailable. Public research and guest watchlists remain available.'
                : 'Signed out. Using local guest storage.'));
            if (snap.mode === 'EMULATOR') {
                const form = el('form', { className: 'sb-pr-note-form' });
                const email = el('input', { type: 'email', className: 'sb-pr-input', 'aria-label': 'Demo email', placeholder: 'Synthetic email', required: 'required' });
                const password = el('input', { type: 'password', className: 'sb-pr-input', 'aria-label': 'Demo password', placeholder: 'Synthetic password', required: 'required' });
                const message = el('p', { role: 'status' });
                form.append(email, password, el('button', { type: 'submit', className: 'sb-pr-btn-primary' }, 'Sign in to local demo'), message);
                form.addEventListener('submit', async (ev) => {
                    ev.preventDefault();
                    try { await Account.signInWithEmailPassword(email.value, password.value); }
                    catch (err) { message.textContent = err.code || 'Sign-in failed'; }
                });
                body.append(form);
            }
            return;
        }
        body.append(
            el('p', { className: 'sb-pr-muted' }, 'Cloud account data (watchlist & private notes) is separate from your local Decision Journal stored only on this browser.'),
            el('div', { className: 'sb-pr-actions' }, '')
        );
        const actions = body.lastChild;
        const msg = el('div', { className: 'sb-pr-form-msg', role: 'status' }, '');
        if (snap.lastError) msg.textContent = snap.syncMessage + ' (' + snap.lastError + ')';

        actions.append(
            el('button', {
                type: 'button',
                className: 'sb-pr-btn-primary',
                onClick: async () => {
                    try {
                        const data = await Account.exportAccountData();
                        downloadJsonFile(`stockerboard-account-export-${new Date().toISOString().slice(0, 10)}.json`, data);
                        msg.textContent = 'Account export downloaded.';
                    } catch (err) {
                        msg.textContent = `Export failed: ${err.message || err.code}`;
                    }
                },
            }, 'Export Account JSON'),
            el('button', {
                type: 'button',
                className: 'sb-pr-btn-danger',
                onClick: async () => {
                    if (!root.confirm('Clear cloud research data? Your watchlist and private notes will be removed from the cloud; your Firebase Auth identity and local Decision Journal on this device remain.')) return;
                    try {
                        const result = await Account.deleteAccount({ mode: 'CLEAR_CLOUD_DATA' });
                        if (result.code !== 'STALE_SESSION_DISCARDED') closeDrawer();
                    } catch (err) {
                        msg.textContent = 'Clear failed. Retry this action: ' + (err.code || err.message);
                    }
                },
            }, 'Clear cloud research data'),
            el('button', {
                type: 'button',
                className: 'sb-pr-btn-danger',
                onClick: async () => {
                    if (!root.confirm('Delete account permanently? All cloud research data AND your Auth identity will be removed. The local Decision Journal on this device is separate and untouched.')) return;
                    try {
                        const result = await Account.deleteAccount({ mode: 'DELETE_ACCOUNT' });
                        if (result.code !== 'STALE_SESSION_DISCARDED') closeDrawer();
                    } catch (err) {
                        msg.textContent = 'Delete failed. Retry this action: ' + (err.code || err.message);
                    }
                },
            }, 'Delete account')
        );
        if (String(snap.lastError || '').includes('CLEARED')) {
            actions.append(el('button', { type: 'button', className: 'sb-pr-btn-secondary', onClick: async () => { await Account.startFresh(); } }, 'Start fresh'));
        }
        actions.append(el('button', {
            type: 'button',
            className: 'sb-pr-btn-secondary',
            onClick: async () => {
                if (root.StockerboardPersonalUI.confirmDiscardDraft()) await Account.signOut();
            },
        }, 'Sign out'));
        body.append(msg);
    }

    function getCurrentCompanySymbol() {
        const main = document.querySelector('main[data-research-company]');
        if (main && main.getAttribute('data-symbol')) return main.getAttribute('data-symbol');
        const p = new URLSearchParams(root.location.search);
        return (p.get('symbol') || '').toUpperCase();
    }

    function syncCompanyButtons(snap) {
        const notes = document.getElementById('btnPrivateNotes');
        if (notes) notes.hidden = !snap.capabilities?.cloudNotes;
        const sym = getCurrentCompanySymbol();
        const btnWl = document.getElementById('btnWatchlist');
        if (btnWl && sym) {
            const watched = snap.watchlistSymbols.includes(sym);
            btnWl.textContent = watched ? '✓ Saved' : '+ Watchlist';
            btnWl.classList.toggle('active', watched);
            btnWl.classList.toggle('in-watchlist', watched);
            btnWl.setAttribute('aria-pressed', String(watched));
            btnWl.setAttribute('aria-label', watched ? 'Saved — remove from watchlist' : 'Watchlist — add company');
        }
    }

    function syncHeaderControls(snap) {
        const signinBtn = document.getElementById('gSigninBtn');
        const userChip = document.getElementById('userChip');
        const userName = document.getElementById('userName');
        const dropdownEmail = document.getElementById('dropdownEmail');
        const dropdownWatchCount = document.getElementById('dropdownWatchCount');
        const badge = document.getElementById('syncBadge');
        const notesMenu = document.getElementById('sbMenuNotesBtn');
        if (notesMenu) notesMenu.hidden = !snap.capabilities?.cloudNotes;
        const settingsMenu = document.getElementById('sbMenuSettingsBtn');
        if (settingsMenu) {
            settingsMenu.textContent = snap.mode === 'AUTH_ONLY' ? 'Browser watchlist settings' : 'Settings / Export / Delete';
        }
        const cloudDelete = document.querySelector('#userDropdown [onclick*="deleteUserCloudData"]');
        if (cloudDelete) cloudDelete.hidden = snap.mode === 'AUTH_ONLY';

        if (signinBtn) {
            // Identity availability is independent from Firestore/cloud-storage outages in WATCHLIST_CLOUD_V1 & AUTH_ONLY.
            const unavailable =
                snap.mode === 'DISABLED' ||
                snap.identityStatus === 'UNAVAILABLE' ||
                (!['AUTH_ONLY', 'WATCHLIST_CLOUD_V1'].includes(snap.mode) && snap.lifecycleState === 'UNAVAILABLE');
            const label = signinBtn.querySelector('span');
            if (label) label.textContent = unavailable ? 'Account unavailable' : 'Sign in';
            signinBtn.setAttribute('aria-label', unavailable ? 'Account sign-in temporarily unavailable' : 'Sign in');
            signinBtn.title = unavailable
                ? 'Account saving is temporarily unavailable. Guest watchlists still work.'
                : 'Sign in with Google';
        }

        if (snap.user) {
            if (signinBtn) signinBtn.style.display = 'none';
            if (userChip) userChip.style.display = 'inline-flex';
            if (userName) userName.textContent = (snap.user.displayName || snap.user.email || 'Account').split(' ')[0];
            if (dropdownEmail) dropdownEmail.textContent = snap.user.email || snap.user.uid;
        } else {
            if (signinBtn) signinBtn.style.display = 'inline-flex';
            if (userChip) userChip.style.display = 'none';
        }
        if (dropdownWatchCount) {
            dropdownWatchCount.textContent =
                snap.storageChoice === 'CLOUD_SPARK' && snap.cloudStatus === 'UNAVAILABLE'
                    ? 'Unavailable'
                    : snap.lifecycleState === 'ACCOUNT_LOADING'
                    ? 'Loading...'
                    : `${snap.watchlistSymbols.length} scrips`;
        }
        if (badge) {
            badge.className = `sync-badge sb-pr-status-${snap.syncStatus.toLowerCase()}`;
            badge.textContent =
                snap.mode === 'AUTH_ONLY' && snap.user && snap.storageChoice === 'OWNER_BROWSER'
                    ? 'This browser'
                    : escapeHtmlSafeStatus(snap.syncStatus, snap);
            badge.setAttribute('aria-label', snap.syncMessage || escapeHtmlSafeStatus(snap.syncStatus, snap));
        }

        let legacyPill = document.getElementById('sbLegacyImportTrigger');
        if (snap.user && snap.legacyPreview && !legacyPill) {
            const dropdown = document.getElementById('userDropdown');
            if (dropdown) {
                legacyPill = el('button', {
                    id: 'sbLegacyImportTrigger',
                    type: 'button',
                    className: 'dropdown-item sb-pr-legacy-btn',
                    onClick: () => openDrawer('legacy'),
                }, `Import browser watchlist (${snap.legacyPreview.items.length})`);
                dropdown.prepend(legacyPill);
            }
        } else if ((!snap.user || !snap.legacyPreview) && legacyPill) {
            legacyPill.remove();
        }
    }

    function mount() {
        if (_mounted || !Account || typeof document === 'undefined') return;
        _mounted = true;

        Account.subscribe((snap) => {
            const owner = snap.user ? snap.user.uid + ':' + snap.accountEpoch : null;
            if (owner !== _ownerKey) {
                _ownerKey = owner;
                _draft = { symbol: '', title: '', body: '' };
                _unsavedDraftText = '';
                _editingNote = null;
                _formMessage = '';
                _noticeChecked = false;
                clearWatchlistFeedback();
                clearWatchlistFeedback('sbDrawerWatchlistFeedback');
            }
            syncCompanyButtons(snap);
            syncHeaderControls(snap);
            if (_activePanel) renderDrawer(snap);
            if (typeof root.updateWatchlistUI === 'function') {
                try { root.updateWatchlistUI(); } catch (_) {}
            }
            if (typeof root.renderWatchlistTable === 'function') {
                try { root.renderWatchlistTable(); } catch (_) {}
            }
        });

        const btnWl = document.getElementById('btnWatchlist');
        if (btnWl) {
            btnWl.onclick = async () => {
                const sym = getCurrentCompanySymbol();
                if (!sym) return;
                const generation = Account.getSessionGeneration();
                const wasSaved = Account.getSnapshot().watchlistSymbols.includes(sym);
                const isCurrent = () => generation === Account.getSessionGeneration() && sym === getCurrentCompanySymbol();
                const change = async () => {
                    if (!isCurrent() || Account.getSnapshot().watchlistSymbols.includes(sym) !== wasSaved) return;
                    clearWatchlistFeedback();
                    const res = await Account.toggleWatchlistSymbol(sym);
                    if (isCurrent() && res && !res.ok) {
                        if (res.code === 'GUEST_LIMIT_REACHED') {
                            if (typeof root.openWatchlistLimitModal === 'function') root.openWatchlistLimitModal(sym);
                            else openDrawer('watchlist');
                        } else {
                            const host = btnWl.closest?.('.hero-action-buttons') || btnWl.parentElement;
                            renderWatchlistFailure(host, res, change);
                        }
                    }
                };
                return change();
            };
        }

        const actionBox = document.querySelector('.hero-action-buttons');
        if (actionBox && !document.getElementById('btnPrivateNotes')) {
            actionBox.append(el('button', {
                id: 'btnPrivateNotes',
                type: 'button',
                className: 'sb-pr-btn-secondary',
                onClick: () => openDrawer('notes'),
            }, 'Private Note'));
            document.getElementById('btnPrivateNotes').hidden = !Account.getSnapshot().capabilities?.cloudNotes;
        }

        if (!document.getElementById('sbPersonalAccountButton')) {
            const host = document.querySelector('.header-actions, .nav-actions, .header-controls, .header-right') || document.body;
            host.append(el('button', {
                id: 'sbPersonalAccountButton',
                type: 'button',
                className: 'sb-pr-btn-secondary',
                onClick: () => openDrawer('settings'),
            }, 'Research account'));
        }

        const dropdown = document.getElementById('userDropdown');
        if (dropdown && !document.getElementById('sbMenuNotesBtn')) {
            const signoutBtn = dropdown.querySelector('.dropdown-btn-signout');
            const makeItem = (id, label, panel) => el('button', {
                id,
                type: 'button',
                className: 'sb-pr-menu-btn',
                onClick: () => {
                    dropdown.classList.remove('active');
                    openDrawer(panel);
                },
            }, label);
            dropdown.insertBefore(makeItem('sbMenuWatchlistBtn', 'Watchlist', 'watchlist'), signoutBtn);
            dropdown.insertBefore(makeItem('sbMenuNotesBtn', 'Private notes', 'notes'), signoutBtn);
            dropdown.insertBefore(makeItem('sbMenuSettingsBtn', 'Settings / Export / Delete', 'settings'), signoutBtn);
        }
    }

    function clearWatchlistFeedback(feedbackId = 'sbWatchlistFeedback') {
        if (typeof document === 'undefined') return;
        document.getElementById(feedbackId)?.remove();
    }

    function renderWatchlistFailure(container, res, retryFn, feedbackId = 'sbWatchlistFeedback') {
        if (!container || typeof document === 'undefined') return;
        clearWatchlistFeedback(feedbackId);
        const detail = res?.message || res?.code || 'OFFLINE_OR_UNAVAILABLE';
        const retryBtn = el('button', {
            type: 'button',
            className: 'sb-pr-btn-secondary',
            onClick: retryFn,
        }, 'Retry');
        const box = el('div', {
            id: feedbackId,
            className: 'sb-pr-inline-feedback',
            role: 'alert',
        }, `Watchlist update failed (${detail}). Saved state unchanged. `);
        box.append(retryBtn);
        if (container.classList?.contains('hero-action-buttons') && typeof container.after === 'function') {
            container.after(box);
        } else {
            container.prepend(box);
        }
    }

    root.StockerboardPersonalUI = {
        mount,
        openDrawer,
        closeDrawer,
        hasUnsavedDraft: () => Boolean(_draft.title.trim() || _draft.body.trim()),
        confirmDiscardDraft: () => {
            if (!(_draft.title.trim() || _draft.body.trim())) return true;
            if (!root.confirm('You have an unsaved private draft. Cancel to save or copy it, or confirm to discard it and sign out.')) return false;
            _draft = { symbol: '', title: '', body: '' };
            _unsavedDraftText = '';
            _editingNote = null;
            return true;
        },
    };

    if (typeof document !== 'undefined') {
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
        else mount();
    }
})(typeof globalThis !== 'undefined' ? globalThis : this);
