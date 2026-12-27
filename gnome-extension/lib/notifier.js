// Small opt-in notification helper with persistent dedupe.
//
// The display callback is injected (the Shell supplies Main.notify), so this
// module never imports GNOME Shell. State is a bounded JSON file under
// $XDG_STATE_HOME/widgetry; it contains only opaque keys and timestamps, never
// notification text. First sync for a scope is a baseline, which prevents a
// restart or a newly added widget from announcing everything already active.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {ensurePrivateDir, readTextAsync, writePrivateAsync} from './io.js';

const STATE_VERSION = 1;
const DEFAULT_MAX_ENTRIES = 256;
const MAX_SCOPES = 128;
const DEFAULT_COOLDOWN = 24 * 3600;
const DEFAULT_RETENTION = 30 * 86400;

export function notificationStatePath() {
    const override = GLib.getenv('WIDGETRY_STATE_DIR');
    const base = override || GLib.build_filenamev([GLib.get_user_state_dir(), 'widgetry']);
    return GLib.build_filenamev([base, 'notifications.json']);
}

function finite(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function boundedKey(value) {
    const text = String(value ?? '');
    if (text.length <= 180)
        return text;
    return GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, text, -1);
}

function normalizeState(raw) {
    const state = {version: STATE_VERSION, entries: {}, scopes: {}};
    if (!raw || typeof raw !== 'object')
        return state;
    if (raw.scopes && typeof raw.scopes === 'object' && !Array.isArray(raw.scopes)) {
        for (const [scope, at] of Object.entries(raw.scopes)) {
            const time = finite(at);
            if (scope && time !== null)
                state.scopes[String(scope).slice(0, 180)] = time;
        }
    }
    if (raw.entries && typeof raw.entries === 'object' && !Array.isArray(raw.entries)) {
        for (const [key, value] of Object.entries(raw.entries)) {
            if (!key)
                continue;
            // Version 0/test shorthand: {key: timestamp}.
            if (typeof value === 'number' && Number.isFinite(value)) {
                state.entries[String(key).slice(0, 180)] = {seen: value, notified: value};
                continue;
            }
            if (!value || typeof value !== 'object')
                continue;
            const seen = finite(value.seen);
            const notified = value.notified === null ? null : finite(value.notified);
            if (seen === null)
                continue;
            state.entries[String(key).slice(0, 180)] = {seen, notified};
        }
    }
    return state;
}

async function defaultLoad(path, cancellable) {
    try {
        return normalizeState(JSON.parse(await readTextAsync(path, cancellable) ?? 'null'));
    } catch (_error) {
        return normalizeState(null);
    }
}

async function defaultSave(path, state, cancellable) {
    try {
        await ensurePrivateDir(GLib.path_get_dirname(path), cancellable);
        await writePrivateAsync(path, `${JSON.stringify(state)}\n`, cancellable);
        return true;
    } catch (_error) {
        return false;
    }
}

// `notify(title, body)` is the only display side effect. `load`/`save` may be
// injected for tests; a save receives the complete state object.
export class Notifier {
    constructor(options = {}, extra = {}) {
        if (typeof options === 'function')
            options = {...extra, notify: options};
        else
            options = {...extra, ...options};
        const path = options.path ?? options.statePath ?? notificationStatePath();
        this._notify = options.notify ?? options.onNotify ?? (() => {});
        this._now = options.now ?? options.clock ?? (() => GLib.get_real_time() / 1e6);
        this._cooldown = options.cooldown ?? DEFAULT_COOLDOWN;
        this._retention = options.retention ?? DEFAULT_RETENTION;
        this._maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
        // Active entries are retained anyway; refreshing their `seen` time
        // only needs to happen often enough for the post-disappearance
        // retention window, not on every poll.
        this._seenRefresh = Math.max(60, Math.min(86400, this._retention / 2));
        this._path = path;
        this._cancellable = options.cancellable ?? new Gio.Cancellable();
        this._loadState = options.load ?? null;
        this._saveState = options.save ?? null;
        if (!this._loadState && options.read)
            this._loadState = () => options.read(path);
        if (!this._saveState && options.write) {
            this._saveState = state => options.write(path, `${JSON.stringify(state)}\n`);
        }
        this._state = null;
        this._loading = null;
        this._writing = Promise.resolve();
        this._destroyed = false;
    }

    async load() {
        if (this._state)
            return this._state;
        if (!this._loading) {
            this._loading = Promise.resolve()
                .then(() => this._loadState
                    ? this._loadState() : defaultLoad(this._path, this._cancellable))
                .then(raw => {
                    this._state = normalizeState(raw);
                    this._loading = null;
                    this._prune(this._now());
                    return this._state;
                }, () => {
                    this._state = normalizeState(null);
                    this._loading = null;
                    return this._state;
                });
        }
        return this._loading;
    }

    _prune(at, current = null) {
        let changed = false;
        const entries = this._state.entries;
        for (const [key, entry] of Object.entries(entries)) {
            if (current?.has(key))
                continue;
            if (at - entry.seen > this._retention) {
                delete entries[key];
                changed = true;
            }
        }
        const keys = Object.keys(entries);
        if (keys.length > this._maxEntries) {
            keys.sort((a, b) => (entries[b].seen ?? 0) - (entries[a].seen ?? 0));
            for (const key of keys.slice(this._maxEntries)) {
                delete entries[key];
                changed = true;
            }
        }
        const scopes = Object.keys(this._state.scopes);
        if (scopes.length > MAX_SCOPES) {
            scopes.sort((a, b) => this._state.scopes[b] - this._state.scopes[a]);
            for (const scope of scopes.slice(MAX_SCOPES)) {
                delete this._state.scopes[scope];
                changed = true;
            }
        }
        return changed;
    }

    // Entries are scoped: the same alert key in two widget/point scopes must not
    // suppress each other. Alert-shaped keys keep the `nws:<sha256>` form so
    // persisted state never reveals which widget or alert produced them.
    _entryKey(scope, itemKey) {
        const scopeText = String(scope ?? '');
        // Length-prefix instead of a NUL separator: GLib's -1 length stops at
        // NUL, which would make every key in one scope identical.
        const material = `${scopeText.length}:${scopeText}${itemKey}`;
        const digest = GLib.compute_checksum_for_string(
            GLib.ChecksumType.SHA256, material, -1);
        return `${itemKey.startsWith('nws:') ? 'nws' : 'entry'}:${digest}`;
    }

    _save() {
        const snapshot = JSON.stringify(this._state);
        this._writing = this._writing.then(async () => {
            if (this._saveState) {
                await this._saveState(JSON.parse(snapshot));
                return;
            }
            await defaultSave(this._path, JSON.parse(snapshot), this._cancellable);
        }).catch(() => false);
        return this._writing;
    }

    // Per-key cooldown notification. Returns true when the callback ran.
    async notify(key, title, body, {cooldown = this._cooldown, at = null} = {}) {
        if (key && typeof key === 'object') {
            const item = key;
            key = item.key;
            title = item.title;
            body = item.body;
            cooldown = item.cooldown ?? cooldown;
            at = item.at ?? at;
        }
        await this.load();
        const now = at ?? this._now();
        const id = boundedKey(key);
        const previous = this._state.entries[id];
        if (previous?.notified !== null && previous?.notified !== undefined &&
            now - previous.notified < cooldown)
            return false;
        this._state.entries[id] = {seen: now, notified: now};
        this._prune(now);
        await this._save();
        if (!this._destroyed) {
            try {
                this._notify(String(title ?? ''), String(body ?? ''));
            } catch (_error) {
                // A notification failure must not affect the desktop.
            }
        }
        return true;
    }

    async notifyOnce(key, title, body, options = {}) {
        return this.notify(key, title, body, options);
    }

    // Mark keys as already seen without displaying anything.
    async baseline(scope, items, key = item => item) {
        if (items === undefined) {
            items = scope;
            scope = 'default';
        }
        if (key && typeof key === 'object')
            key = key.key ?? (item => item);
        await this.load();
        const now = this._now();
        const id = boundedKey(scope);
        this._state.scopes[id] = now;
        for (const item of Array.isArray(items) ? items : []) {
            const itemKey = boundedKey(typeof key === 'function' ? key(item) : item?.[key]);
            const entryKey = this._entryKey(String(scope ?? ''), itemKey);
            if (!this._state.entries[entryKey])
                this._state.entries[entryKey] = {seen: now, notified: null};
        }
        this._prune(now);
        await this._save();
    }

    // Reconcile the currently active items for one scope. The first successful
    // call is a baseline; later calls notify only for newly appearing keys.
    // `message(item)` returns {title, body} or null; `key(item)` must be stable.
    async sync(scope, items, {
        key = item => item, enabled = true, message = null, at = null,
        baseline = false,
    } = {}) {
        await this.load();
        const now = at ?? this._now();
        const scopeKey = boundedKey(scope);
        const hadScope = this._state.scopes[scopeKey] !== undefined;
        const first = baseline || !hadScope;
        let changed = false;
        if (first) {
            if (!hadScope || this._state.scopes[scopeKey] !== now)
                changed = true;
            this._state.scopes[scopeKey] = now;
        }
        const list = Array.isArray(items) ? items : [];
        const current = new Set();
        const notified = [];
        for (const item of list) {
            const itemKey = boundedKey(typeof key === 'function' ? key(item) : item?.[key]);
            const entryKey = this._entryKey(String(scope ?? ''), itemKey);
            if (current.has(entryKey))
                continue;
            current.add(entryKey);
            const existing = this._state.entries[entryKey];
            if (existing) {
                if (now - existing.seen >= this._seenRefresh) {
                    existing.seen = now;
                    changed = true;
                }
                continue;
            }
            this._state.entries[entryKey] = {seen: now, notified: null};
            changed = true;
            if (first || !enabled)
                continue;
            const content = typeof message === 'function' ? message(item) : message;
            if (!content)
                continue;
            const rendered = typeof content === 'string' ? {title: '', body: content} : content;
            this._state.entries[entryKey].notified = now;
            notified.push({
                key: itemKey,
                title: String(rendered.title ?? ''),
                body: String(rendered.body ?? ''),
            });
        }
        // Retention starts when an item disappears; still-active entries stay.
        if (this._prune(now, current))
            changed = true;
        if (changed)
            await this._save();
        if (!this._destroyed) {
            for (const item of notified) {
                try {
                    this._notify(item.title, item.body);
                } catch (_error) {
                    // Keep the rest of the notifications independent.
                }
            }
        }
        return notified.map(item => item.key);
    }

    async flush() {
        await this._writing;
    }

    destroy() {
        this._destroyed = true;
        this._cancellable.cancel();
    }
}

export {normalizeState, Notifier as NotificationManager};
export default Notifier;

// Test helper: a memory-backed store pair with the same semantics as the file.
export function memoryStore(initial = null) {
    let state = normalizeState(initial);
    return {
        load: () => state,
        save: value => {
            state = normalizeState(value);
        },
        get state() {
            return state;
        },
    };
}