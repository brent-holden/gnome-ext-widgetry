// Download clients: SABnzbd (Usenet) and qBittorrent (torrents), read-only.
//
// A provider is a plain object, like weatherproviders.js and sessions.js:
//   { id, name, secretLabel, webUrl(base), ... request builders, parsers }
// Both normalize to one shape (see emptyStatus()) so the card, model, and
// renderer path are shared.
//
// SABnzbd's API requires `apikey` in the query string. The key is on the
// wire, but every request carries a `diagnostic` with it redacted, and the
// cache identity uses only a fingerprint. qBittorrent signs in with a POST
// form (user name + password) and answers with a session cookie; the cookie
// is kept only in memory (lib/online.js) and is never part of a cache key,
// result, or model. Only status endpoints are read: nothing is ever paused,
// resumed, added, or deleted.

import GLib from 'gi://GLib';

import {redactBody, redactUrl} from './http.js';
import {serviceBase} from './prometheus.js';
import {hostOf} from './sources.js';

export const DEFAULT_POLL = 15;
export const MIN_POLL = 5;
export const MAX_POLL = 300;
// Items kept from one reply; the card shows at most `count` (1-10) of them.
export const MAX_ITEMS = 50;
export const HISTORY_LIMIT = 10;
// soupFetch caps every reply at 2 MiB. A torrent list that reaches the cap
// was cut off and cannot be parsed, so the card falls back to the
// (normally much shorter) list of incomplete torrents.
export const MAX_REPLY = 2 * 1024 * 1024;
// SABnzbd pauses the queue itself when free space drops below its
// "Minimum free space" setting. Below this much free space a paused queue is
// shown as "Disk full", and a running one gets a low-space warning.
export const LOW_DISK_BYTES = 1024 ** 3;
// qBittorrent reports an unknown ETA as 8640000 s (100 days).
const QBT_INFINITE_ETA = 8640000;

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

export const CLIENTS = ['sabnzbd', 'qbittorrent'];

// Last good data is shown as stale for at most this long.
export function staleLimit(poll = DEFAULT_POLL) {
    return Math.max(600, 3 * pollInterval(poll));
}

export function pollInterval(refresh) {
    return Math.min(MAX_POLL, Math.max(MIN_POLL, Number(refresh) || DEFAULT_POLL));
}

const clean = (value, maximum = 200) => (typeof value === 'string' || typeof value === 'number'
    ? String(value).replace(/\s+/g, ' ').trim().slice(0, maximum) : '');

function decodeText(payload) {
    if (typeof payload === 'string')
        return payload;
    if (payload instanceof Uint8Array)
        return new TextDecoder().decode(payload);
    return '';
}

function decodeJson(payload) {
    if (payload && typeof payload === 'object' && !(payload instanceof Uint8Array))
        return payload;
    const text = decodeText(payload).trim();
    if (!text)
        return undefined;
    try {
        return JSON.parse(text);
    } catch (_error) {
        return undefined;
    }
}

const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function number(value) {
    if (typeof value === 'number' && Number.isFinite(value))
        return value;
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)))
        return Number(value);
    return null;
}

function nonNegative(value) {
    const parsed = number(value);
    return parsed === null || parsed < 0 ? null : parsed;
}

const clamp01 = value => Math.max(0, Math.min(1, value));

export function downloadBase(url) {
    return serviceBase(url);
}

export function clientFor(id) {
    return PROVIDERS[id] ?? sabnzbd;
}

// A short, non-reversible identity for cache keys. Raw secrets, user names,
// and addresses are never part of a key.
export function fingerprint(value) {
    return value
        ? GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, String(value), -1).slice(0, 12)
        : '-';
}

export function downloadsCacheKey(client, base, username, secret) {
    const id = clientFor(client).id;
    return `downloads:${id}:${fingerprint(downloadBase(base))}:` +
        `${fingerprint(id === 'qbittorrent' ? username : '')}:${fingerprint(secret)}`;
}

export function serverHost(base) {
    const root = downloadBase(base);
    return root ? hostOf(root) : '';
}

// -- Formatting --------------------------------------------------------------
// Sizes and speeds use binary units, like qBittorrent's own web UI (KiB,
// MiB, GiB). SABnzbd's "MB"/"GB" are binary too, so its numbers match.

export function formatSize(bytes) {
    let size = Number(bytes);
    if (!Number.isFinite(size) || size < 0)
        return '–';
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
    let index = 0;
    while (size >= 1024 && index < units.length - 1) {
        size /= 1024;
        index++;
    }
    if (index === 0)
        return `${Math.floor(size)} B`;
    return `${size >= 100 ? size.toFixed(0) : size.toFixed(1)} ${units[index]}`;
}

export function formatSpeed(bytesPerSecond) {
    const speed = Number(bytesPerSecond);
    if (!Number.isFinite(speed) || speed < 0)
        return '–';
    return `${formatSize(speed)}/s`;
}

// "<1m", "12m", "2h 05m", "3d 4h"; "∞" when unknown or infinite.
export function formatEta(seconds) {
    const value = Number(seconds);
    if (seconds === null || seconds === undefined || !Number.isFinite(value) || value < 0)
        return '∞';
    const total = Math.round(value);
    if (total < 60)
        return '<1m';
    const days = Math.floor(total / 86400);
    const hours = Math.floor((total % 86400) / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    if (days)
        return `${days}d ${hours}h`;
    if (hours)
        return `${hours}h ${String(minutes).padStart(2, '0')}m`;
    return `${minutes}m`;
}

// -- Shared shape --------------------------------------------------------------

function emptyCounts() {
    return {
        downloading: 0, stalled: 0, queued: 0, paused: 0, checking: 0,
        seeding: 0, completed: 0, error: 0, other: 0,
    };
}

export function emptyStatus(client) {
    return {
        client,
        state: 'idle',
        down_speed: 0,
        up_speed: null,
        remaining_bytes: 0,
        eta: null,
        total: 0,
        counts: emptyCounts(),
        free_bytes: null,
        connection: '',
        items: [],
        history: null,
        failures: 0,
        partial: false,
    };
}

// -- SABnzbd -------------------------------------------------------------------

// "0:12:34" (h:mm:ss) or "1:02:03:04" (d:hh:mm:ss); null when unknown.
export function parseTimeLeft(value) {
    const text = clean(value, 30);
    if (!/^\d+(?::\d{1,2}){1,3}$/.test(text))
        return null;
    const parts = text.split(':').map(Number);
    const [seconds, minutes = 0, hours = 0, days = 0] = parts.reverse();
    return days * 86400 + hours * 3600 + minutes * 60 + seconds;
}

const SAB_ITEM_STATES = {
    downloading: 'downloading', fetching: 'downloading', grabbing: 'downloading',
    queued: 'queued', propagating: 'queued',
    paused: 'paused',
    checking: 'checking', verifying: 'checking', repairing: 'checking',
    extracting: 'checking', moving: 'checking', running: 'checking', quickcheck: 'checking',
    completed: 'completed',
    failed: 'error',
};

function sabItemState(value) {
    return SAB_ITEM_STATES[clean(value, 30).toLowerCase()] ?? 'other';
}

// SABnzbd answers a bad or missing key with {"status": false, "error":
// "API Key Incorrect"} (HTTP 200, or 403 on some versions); without
// output=json it is plain text "error: API Key Incorrect".
export function sabError(payload) {
    const data = decodeJson(payload);
    let message = '';
    if (isObject(data) && (data.status === false || typeof data.error === 'string'))
        message = clean(data.error, 200);
    else if (data === undefined)
        message = /^error:\s*(.*)$/i.exec(decodeText(payload).trim())?.[1] ?? '';
    if (!message)
        return null;
    return /api\s*key|apikey|not\s+authori[sz]ed|login|authenticat/i.test(message) ? 'auth' : 'bad-reply';
}

export function parseSabQueue(payload) {
    const failure = sabError(payload);
    if (failure)
        return {error: failure};
    const data = decodeJson(payload);
    const queue = isObject(data) ? data.queue : null;
    if (!isObject(queue))
        return null;
    if (queue.slots !== undefined && !Array.isArray(queue.slots))
        return null;
    const status = emptyStatus('sabnzbd');
    const paused = queue.paused === true || queue.paused === 'True' ||
        clean(queue.status, 30).toLowerCase() === 'paused';
    const kbps = nonNegative(queue.kbpersec);
    status.down_speed = paused || kbps === null ? 0 : kbps * 1024;
    status.remaining_bytes = (nonNegative(queue.mbleft) ?? 0) * MIB;
    status.eta = paused ? null : parseTimeLeft(queue.timeleft);
    const disks = [queue.diskspace1, queue.diskspace2].map(nonNegative).filter(value => value !== null);
    status.free_bytes = disks.length ? Math.min(...disks) * GIB : null;
    const items = [];
    for (const [index, slot] of (queue.slots ?? []).slice(0, MAX_ITEMS).entries()) {
        if (!isObject(slot))
            continue;
        const size = nonNegative(slot.mb);
        const left = nonNegative(slot.mbleft);
        const percent = nonNegative(slot.percentage);
        const state = paused && sabItemState(slot.status) !== 'error' ? 'paused' : sabItemState(slot.status);
        items.push({
            id: clean(slot.nzo_id ?? index, 80),
            name: clean(slot.filename ?? slot.name) || 'Unnamed download',
            state,
            progress: percent !== null ? clamp01(percent / 100)
                : (size && left !== null ? clamp01(1 - left / size) : null),
            size_bytes: size === null ? null : size * MIB,
            remaining_bytes: left === null ? null : left * MIB,
            speed: null,
            eta: state === 'downloading' || state === 'queued' ? parseTimeLeft(slot.timeleft) : null,
            category: clean(slot.cat, 40) === '*' ? '' : clean(slot.cat, 40),
        });
    }
    status.items = items;
    for (const item of items)
        status.counts[item.state] = (status.counts[item.state] ?? 0) + 1;
    status.total = Math.max(items.length,
        Math.trunc(nonNegative(queue.noofslots_total) ?? nonNegative(queue.noofslots) ?? 0));
    const lowDisk = status.free_bytes !== null && status.free_bytes < LOW_DISK_BYTES;
    if (paused)
        status.state = lowDisk ? 'disk-full' : 'paused';
    else if (status.down_speed > 0)
        status.state = 'downloading';
    // Items marked Downloading with no throughput: the news server is not
    // delivering (connection limit, outage, or missing articles).
    else if (status.counts.downloading > 0)
        status.state = 'stalled';
    // Every listed item paused individually: nothing will download.
    else if (items.length && status.counts.paused === items.length && status.total <= items.length)
        status.state = 'paused';
    else if (status.total > 0)
        status.state = 'queued';
    else
        status.state = 'idle';
    status.low_disk = lowDisk;
    return status;
}

export function parseSabHistory(payload) {
    const failure = sabError(payload);
    if (failure)
        return {error: failure};
    const data = decodeJson(payload);
    const history = isObject(data) ? data.history : null;
    if (!isObject(history) || !Array.isArray(history.slots))
        return null;
    const items = [];
    for (const [index, slot] of history.slots.slice(0, HISTORY_LIMIT).entries()) {
        if (!isObject(slot))
            continue;
        const state = sabItemState(slot.status);
        items.push({
            id: clean(slot.nzo_id ?? index, 80),
            name: clean(slot.name ?? slot.nzb_name) || 'Unnamed download',
            state,
            failed: state === 'error',
            message: state === 'error' ? clean(slot.fail_message, 160) : '',
            size_bytes: nonNegative(slot.bytes),
            completed_at: nonNegative(slot.completed),
        });
    }
    return {items, failures: items.filter(item => item.failed).length};
}

export const sabnzbd = {
    id: 'sabnzbd',
    name: 'SABnzbd',
    secretLabel: 'API key',
    apiUrl(base, apiKey, mode, extra = '') {
        const root = downloadBase(base);
        return `${root}/api?mode=${mode}&output=json${extra}&apikey=${encodeURIComponent(apiKey ?? '')}`;
    },
    // The key must be in the query string; keep it out of every diagnostic.
    queueRequest(base, apiKey) {
        const url = sabnzbd.apiUrl(base, apiKey, 'queue', `&start=0&limit=${MAX_ITEMS}`);
        return {url, method: 'GET', headers: {Accept: 'application/json'}, body: null,
            diagnostic: redactUrl(url, [apiKey])};
    },
    historyRequest(base, apiKey) {
        const url = sabnzbd.apiUrl(base, apiKey, 'history', `&start=0&limit=${HISTORY_LIMIT}`);
        return {url, method: 'GET', headers: {Accept: 'application/json'}, body: null,
            diagnostic: redactUrl(url, [apiKey])};
    },
    parseQueue: parseSabQueue,
    parseHistory: parseSabHistory,
    webUrl(base) {
        const root = downloadBase(base);
        return root ? `${root}/` : '';
    },
};

// -- qBittorrent -----------------------------------------------------------------

// qBittorrent 5 renamed paused* to stopped*; both are accepted.
const QBT_STATES = {
    downloading: 'downloading', forcedDL: 'downloading', metaDL: 'downloading',
    forcedMetaDL: 'downloading',
    stalledDL: 'stalled',
    queuedDL: 'queued',
    pausedDL: 'paused', stoppedDL: 'paused',
    checkingDL: 'checking', checkingUP: 'checking', checkingResumeData: 'checking',
    allocating: 'checking', moving: 'checking',
    uploading: 'seeding', forcedUP: 'seeding', stalledUP: 'seeding', queuedUP: 'seeding',
    pausedUP: 'completed', stoppedUP: 'completed',
    error: 'error', missingFiles: 'error',
};

export function qbtState(value) {
    return QBT_STATES[clean(value, 40)] ?? 'other';
}

export function parseQbtTransfer(payload) {
    const data = decodeJson(payload);
    if (!isObject(data))
        return null;
    const down = nonNegative(data.dl_info_speed);
    if (down === null)
        return null;
    return {
        down_speed: down,
        up_speed: nonNegative(data.up_info_speed) ?? 0,
        connection: clean(data.connection_status, 30).toLowerCase(),
    };
}

export function parseQbtTorrents(payload) {
    const data = decodeJson(payload);
    if (!Array.isArray(data))
        return null;
    const counts = emptyCounts();
    const items = [];
    let remaining = 0;
    for (const [index, torrent] of data.entries()) {
        if (!isObject(torrent))
            continue;
        const state = qbtState(torrent.state);
        counts[state]++;
        const left = nonNegative(torrent.amount_left);
        if (left !== null && ['downloading', 'stalled', 'queued', 'checking'].includes(state))
            remaining += left;
        if (items.length >= MAX_ITEMS)
            continue;
        const eta = nonNegative(torrent.eta);
        const progress = nonNegative(torrent.progress);
        items.push({
            id: clean(torrent.hash ?? index, 80),
            name: clean(torrent.name) || 'Unnamed torrent',
            state,
            progress: progress === null ? null : clamp01(progress),
            size_bytes: nonNegative(torrent.size ?? torrent.total_size),
            remaining_bytes: left,
            speed: nonNegative(torrent.dlspeed),
            up_speed: nonNegative(torrent.upspeed),
            eta: eta === null || eta >= QBT_INFINITE_ETA ? null : eta,
            category: clean(torrent.category, 40),
        });
    }
    return {items, counts, total: data.length, remaining_bytes: remaining};
}

// Sign-in: "Ok." with a session cookie, "Fails." (HTTP 200) or 401 for a
// wrong user name/password, 403 while qBittorrent has banned this address
// after too many failures.
export function parseQbtLogin(status, payload, headers = {}) {
    if (status === 403)
        return {error: 'banned'};
    if (status === 401)
        return {error: 'auth'};
    if (status === null || status === undefined)
        return {error: 'unreachable'};
    if (status < 200 || status >= 300)
        return {error: status === 404 ? 'not-found' : 'bad-reply'};
    const text = decodeText(payload).trim();
    if (/^fails\.?$/i.test(text))
        return {error: 'auth'};
    const cookie = sessionCookie(headers);
    if (!cookie)
        return {error: /^ok\.?$/i.test(text) ? 'bad-reply' : 'auth'};
    return {cookie};
}

// The name=value of qBittorrent's session cookie from a Set-Cookie header.
// The default name is SID; newer versions may use another name, so any
// single token-shaped cookie is accepted.
export function sessionCookie(headers) {
    const raw = isObject(headers) ? headers['set-cookie'] ?? headers['Set-Cookie'] : '';
    if (typeof raw !== 'string' || !raw)
        return '';
    const pairs = raw.split(/,(?=\s*[A-Za-z0-9_-]+=)/)
        .map(part => part.split(';')[0].trim())
        .filter(pair => /^[A-Za-z0-9_-]{1,64}=[A-Za-z0-9+/=._~-]{1,512}$/.test(pair));
    return pairs.find(pair => /sid/i.test(pair.split('=')[0])) ?? pairs[0] ?? '';
}

const formBody = fields => Object.entries(fields)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value ?? '')}`)
    .join('&');

export const qbittorrent = {
    id: 'qbittorrent',
    name: 'qBittorrent',
    secretLabel: 'password',
    loginRequest(base, username, password) {
        const url = `${downloadBase(base)}/api/v2/auth/login`;
        const body = formBody({username: username ?? '', password: password ?? ''});
        return {
            url,
            method: 'POST',
            headers: {Accept: 'text/plain'},
            contentType: 'application/x-www-form-urlencoded',
            body,
            diagnostic: `POST ${url} ${redactBody(body, [password])}`,
        };
    },
    // The session cookie is a header; the URLs carry no secret.
    transferRequest(base, cookie) {
        const url = `${downloadBase(base)}/api/v2/transfer/info`;
        return {url, method: 'GET', headers: qbtHeaders(cookie), body: null, diagnostic: url};
    },
    torrentsRequest(base, cookie, filter = 'all') {
        const url = `${downloadBase(base)}/api/v2/torrents/info?filter=${filter}`;
        return {url, method: 'GET', headers: qbtHeaders(cookie), body: null, diagnostic: url};
    },
    parseTransfer: parseQbtTransfer,
    parseTorrents: parseQbtTorrents,
    parseLogin: parseQbtLogin,
    webUrl(base) {
        const root = downloadBase(base);
        return root ? `${root}/` : '';
    },
};

function qbtHeaders(cookie) {
    const headers = {Accept: 'application/json'};
    if (cookie)
        headers.Cookie = cookie;
    return headers;
}

export const PROVIDERS = {sabnzbd, qbittorrent};

// Combines transfer info and the torrent list into the shared shape.
// `torrents` may be null (list unavailable), or partial (only incomplete
// torrents because the full list was too large).
export function qbtStatus(transfer, torrents, {partial = false} = {}) {
    const status = emptyStatus('qbittorrent');
    status.down_speed = transfer.down_speed;
    status.up_speed = transfer.up_speed;
    status.connection = transfer.connection;
    status.partial = partial || !torrents;
    if (torrents) {
        status.counts = torrents.counts;
        status.total = torrents.total;
        status.remaining_bytes = torrents.remaining_bytes;
        status.items = torrents.items;
        const etas = torrents.items.filter(item => item.state === 'downloading' && item.eta !== null)
            .map(item => item.eta);
        status.eta = status.down_speed > 0 && status.remaining_bytes > 0
            ? Math.round(status.remaining_bytes / status.down_speed)
            : (etas.length ? Math.max(...etas) : null);
    }
    const counts = status.counts;
    const incomplete = counts.downloading + counts.stalled + counts.queued + counts.checking;
    if (counts.downloading > 0 && status.down_speed > 0)
        status.state = 'downloading';
    else if (counts.downloading + counts.stalled > 0)
        status.state = 'stalled';
    else if (counts.checking > 0)
        status.state = 'checking';
    else if (counts.queued > 0)
        status.state = 'queued';
    else if (counts.paused > 0 && !incomplete)
        status.state = 'paused';
    else if (counts.seeding > 0)
        status.state = 'seeding';
    else if (!torrents && status.down_speed > 0)
        status.state = 'downloading';
    else
        status.state = 'idle';
    if (counts.error > 0 && status.state !== 'downloading')
        status.state = 'error';
    return status;
}

// -- View model ------------------------------------------------------------------

const STATE_LABELS = {
    downloading: 'Downloading', stalled: 'Stalled', queued: 'Queued', paused: 'Paused',
    checking: 'Checking', seeding: 'Seeding', completed: 'Completed', error: 'Error',
    idle: 'Idle', 'disk-full': 'Disk full', other: 'Other',
};

export function stateLabel(state) {
    return STATE_LABELS[state] ?? 'Other';
}

const ITEM_TONES = {error: 'bad', stalled: 'warn', paused: 'warn', checking: '', queued: ''};

// Order rows by what needs attention or is moving first.
const ITEM_ORDER = ['error', 'downloading', 'stalled', 'checking', 'queued', 'paused',
    'seeding', 'completed', 'other'];

function itemRow(item, link) {
    const parts = [];
    // A torrent still fetching metadata reports size 0: no size yet.
    if (item.size_bytes) {
        if (item.remaining_bytes !== null && item.remaining_bytes !== undefined &&
                item.remaining_bytes > 0 && !['seeding', 'completed'].includes(item.state))
            parts.push(`${formatSize(item.remaining_bytes)} of ${formatSize(item.size_bytes)} left`);
        else
            parts.push(formatSize(item.size_bytes));
    }
    if (item.state === 'downloading' && item.speed)
        parts.push(formatSpeed(item.speed));
    if (item.state === 'seeding' && item.up_speed)
        parts.push(`↑ ${formatSpeed(item.up_speed)}`);
    if (item.state === 'downloading' || (item.state === 'queued' && item.eta !== null))
        parts.push(`${formatEta(item.eta)} left`);
    if (item.category)
        parts.push(item.category);
    let value = stateLabel(item.state);
    if (item.state === 'downloading' && item.progress !== null && item.progress !== undefined)
        value = `${Math.floor(item.progress * 100)}%`;
    const row = {label: item.name, value, detail: parts.join(' · '), link};
    const tone = ITEM_TONES[item.state];
    if (tone)
        row.tone = tone;
    if (item.progress !== null && item.progress !== undefined &&
            !['seeding', 'completed'].includes(item.state))
        row.fraction = item.progress;
    return row;
}

export function downloadsProblem(error, provider, link) {
    const secret = `${provider.name} ${provider.secretLabel}`;
    const messages = {
        'no-token': provider.id === 'qbittorrent'
            ? ['Sign in', 'Enter your qBittorrent user name and password in Widgetry']
            : [`Add an ${provider.secretLabel}`, `Enter your ${secret} in Widgetry`],
        'offline': ['Offline', `Reconnect to check ${provider.name}`],
        'auth': ['Sign-in failed', `${provider.name} did not accept the ${provider.id === 'qbittorrent'
            ? 'user name or password' : 'API key'}`],
        'banned': ['Sign-in blocked', 'qBittorrent banned this computer after failed sign-ins'],
        'unreachable': ['Offline', `Can't reach ${provider.name}`],
        'bad-reply': ['Unexpected reply', `${provider.name} sent something Widgetry can't read`],
        'rate-limited': ['Rate limited', `${provider.name} asked Widgetry to slow down`],
        'blocked': ['Redirect blocked', `${provider.name} redirected to another host`],
        'not-found': ['Not found', `No ${provider.name} API at this address`],
    };
    const [value, primary] = messages[error] ?? ['Error', `${provider.name} request failed`];
    const model = {layout: 'big', value, primary};
    if (link)
        model.link = link;
    return model;
}

function headlineDetail(data, provider) {
    const counts = data.counts ?? emptyCounts();
    const parts = [];
    if (provider.id === 'sabnzbd') {
        if (data.total)
            parts.push(`${data.total} in queue`);
        if (data.remaining_bytes > 0)
            parts.push(`${formatSize(data.remaining_bytes)} left`);
        if (data.state === 'downloading' && data.remaining_bytes > 0)
            parts.push(`${formatEta(data.eta)} left`);
    } else {
        // Queued and paused torrents are visible as rows; the headline keeps
        // to what is moving, stuck, or broken.
        for (const key of ['downloading', 'stalled', 'seeding', 'error']) {
            if (counts[key])
                parts.push(`${counts[key]} ${key === 'error' ? 'errored' : key}`);
        }
        if (data.state === 'downloading' && data.remaining_bytes > 0)
            parts.push(`${formatEta(data.eta)} left`);
        if (data.up_speed)
            parts.push(`↑ ${formatSpeed(data.up_speed)}`);
        if (data.connection === 'disconnected')
            parts.push('no connection');
    }
    if (data.failures)
        parts.push(`${data.failures} failed`);
    if (data.stale)
        parts.push('stale');
    return parts.join(' · ');
}

export function downloadsModel(options, data, _now = new Date()) {
    const provider = clientFor(options?.download_client);
    const base = downloadBase(options?.url);
    if (!base) {
        const entered = typeof options?.url === 'string' && options.url.trim() !== '';
        return {
            layout: 'big',
            value: entered ? 'Invalid address' : 'Add your server',
            primary: entered ? 'Use an http(s) address without a user name or query'
                : `Enter your ${provider.name} address in Widgetry`,
        };
    }
    const link = provider.webUrl(base);
    if (data === null || data === undefined)
        return {layout: 'list', rows: [], empty: `Connecting to ${provider.name}…`, link};
    if (data.error)
        return downloadsProblem(data.error, provider, link);
    const count = Math.max(1, Math.min(10, Math.trunc(Number(options?.count) || 5)));
    const items = (Array.isArray(data.items) ? data.items : [])
        .filter(item => provider.id === 'sabnzbd' || item.state !== 'completed')
        .slice()
        .sort((a, b) => ITEM_ORDER.indexOf(a.state) - ITEM_ORDER.indexOf(b.state));
    const rows = items.slice(0, count).map(item => itemRow(item, link));
    const failures = (data.history?.items ?? []).filter(item => item.failed);
    for (const failed of failures.slice(0, 2)) {
        rows.push({
            label: failed.name,
            value: 'Failed',
            detail: failed.message || 'Download failed',
            tone: 'bad',
            link,
        });
    }
    if (data.state === 'disk-full' || data.low_disk) {
        rows.push({
            label: 'Disk space',
            value: data.free_bytes !== null ? `${formatSize(data.free_bytes)} free` : 'Low',
            detail: data.state === 'disk-full' ? `${provider.name} paused the queue` : 'Running low',
            tone: data.state === 'disk-full' ? 'bad' : 'warn',
            link,
        });
    }
    if (data.partial) {
        rows.push({
            label: 'Torrent list',
            value: 'Partial',
            detail: data.list_error === 'too-large'
                ? 'Too many torrents; showing incomplete ones'
                : 'Could not read the torrent list',
            tone: 'warn',
            link,
        });
    }
    const downloading = data.state === 'downloading';
    const headline = downloading ? formatSpeed(data.down_speed) : stateLabel(data.state);
    const bad = ['error', 'disk-full'].includes(data.state) || failures.length > 0 ||
        data.connection === 'disconnected';
    return {
        layout: 'list',
        rows,
        empty: data.state === 'seeding' ? 'Nothing downloading' : 'Queue is empty',
        link,
        headline,
        headlineDetail: headlineDetail({...data, failures: failures.length}, provider),
        headlineGood: !bad && !data.stale && ['downloading', 'idle', 'seeding', 'queued'].includes(data.state),
        state: data.state,
    };
}
