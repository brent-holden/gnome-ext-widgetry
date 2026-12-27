// National Weather Service active alerts (api.weather.gov).
//
// Pure URL, payload, freshness, and notification-threshold helpers. The
// network work lives in lib/online.js. NWS needs no API key, but it does
// require an identifying User-Agent (supplied by the caller); coordinates are
// sent only to the NWS point endpoint.
//
// Coverage is the United States and its territories. MeteoAlarm was evaluated:
// its legacy country Atom feeds need region mapping, and its MeteoGate EDR API
// uses a different keyed GeoJSON provider contract. Both are follow-up work,
// not coverage claimed by this widget.

import GLib from 'gi://GLib';

export const NWS_ALERTS_URL = 'https://api.weather.gov/alerts/active';
export const ALERTS_URL = NWS_ALERTS_URL;
export const ALERTS_MIN_INTERVAL = 15 * 60;
export const SEVERITY_RANK = {
    unknown: 0, minor: 1, moderate: 2, severe: 3, extreme: 4,
};
export const URGENCY_RANK = {
    unknown: 0, past: 1, future: 2, expected: 3, immediate: 4,
};

// Test-only endpoint override, matching the weather providers: a normal
// session can never be redirected by a stray environment variable.
function testEndpoint() {
    if (GLib.getenv('WIDGETRY_TEST') !== '1')
        return null;
    return GLib.getenv('WIDGETRY_ALERTS_URL') || null;
}

function clean(value, maximum = 1000) {
    if (typeof value !== 'string')
        return '';
    // Keep line breaks for readable instructions, drop other controls.
    const text = value.replace(/\r\n?/g, '\n')
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim();
    return [...text].length > maximum ? `${[...text].slice(0, maximum - 1).join('')}…` : text;
}

// Unix seconds for an ISO/RFC 3339 timestamp, or null.
export function parseAlertTime(value) {
    if (typeof value === 'number' && Number.isFinite(value))
        return value > 1e12 ? value / 1000 : value;
    if (typeof value !== 'string' || !value.trim())
        return null;
    const milliseconds = Date.parse(value);
    return Number.isFinite(milliseconds) ? milliseconds / 1000 : null;
}

export function alertsUrl(latitude, longitude) {
    const base = testEndpoint() ?? NWS_ALERTS_URL;
    const lat = Number(latitude);
    const lon = Number(longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon))
        throw new Error('invalid alert coordinates');
    // NWS asks for a point with at most four decimal places.
    return `${base}?point=${lat.toFixed(4)},${lon.toFixed(4)}`;
}

function headerValue(headers, name) {
    if (!headers)
        return null;
    if (typeof headers.get === 'function') {
        try {
            return headers.get(name) ?? headers.get(name.toLowerCase()) ?? null;
        } catch (_error) {
            return null;
        }
    }
    const lower = name.toLowerCase();
    for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() === lower)
            return Array.isArray(value) ? value[0] : value;
    }
    return null;
}

function httpSeconds(value) {
    const milliseconds = Date.parse(String(value ?? ''));
    return Number.isFinite(milliseconds) ? milliseconds / 1000 : null;
}

// Freshness from Cache-Control/Expires. max-age takes precedence over
// Expires, and Age reduces the remaining life. Invalid values are ignored.
export function parseCacheHeaders(headers, now = Date.now() / 1000) {
    const control = String(headerValue(headers, 'cache-control') ?? '');
    const lower = control.toLowerCase();
    const noStore = /(?:^|,)\s*no-store\s*(?:,|$)/.test(lower);
    const noCache = /(?:^|,)\s*(?:no-cache|must-revalidate)\s*(?:,|$)/.test(lower);
    const maxAge = /(?:^|,)\s*max-age\s*=\s*"?(\d+)"?/.exec(lower);
    const age = Number(headerValue(headers, 'age'));
    let expiresAt = null;
    if (maxAge) {
        const remaining = Math.max(0, Number(maxAge[1]) - (Number.isFinite(age) ? Math.max(0, age) : 0));
        expiresAt = now + remaining;
    } else {
        expiresAt = httpSeconds(headerValue(headers, 'expires'));
    }
    if (noStore || noCache)
        expiresAt = now;
    return {
        expiresAt,
        expires_at: expiresAt,
        ttl: expiresAt === null ? null : Math.max(0, expiresAt - now),
        noStore,
        no_store: noStore,
        noCache,
        no_cache: noCache,
        lastModified: headerValue(headers, 'last-modified') ?? null,
        last_modified: headerValue(headers, 'last-modified') ?? null,
        etag: headerValue(headers, 'etag') ?? null,
    };
}

// Alias used by callers that only need the freshness decision.
export function cacheExpiry(headers, now = Date.now() / 1000) {
    return parseCacheHeaders(headers, now).expiresAt;
}

export function retryAfterSeconds(headers, now = Date.now() / 1000) {
    const value = headerValue(headers, 'retry-after');
    if (value === null)
        return null;
    const text = String(value).trim();
    if (/^\d+$/.test(text))
        return Number(text);
    const at = httpSeconds(text);
    return at === null ? null : Math.max(0, at - now);
}

function referenceIds(properties) {
    const ids = new Set();
    const add = value => {
        const text = clean(value, 500);
        if (text)
            ids.add(text);
    };
    for (const reference of Array.isArray(properties?.references) ? properties.references : []) {
        if (typeof reference === 'string') {
            add(reference);
            // CAP XML spells references as whitespace-separated
            // sender,identifier,sent triples; accept that shape too.
            const referenceParts = /[\s,]+/;
            for (const token of reference.split(referenceParts))
                add(token);
        } else if (reference && typeof reference === 'object') {
            add(reference.identifier);
            add(reference['@id']);
            add(reference.id);
        }
    }
    return [...ids];
}

function officialUrl(properties, feature) {
    for (const candidate of [properties?.['@id'], feature?.id, properties?.id]) {
        if (typeof candidate === 'string' && /^https:\/\/[^\s]+$/i.test(candidate))
            return candidate.slice(0, 1000);
    }
    return null;
}

function normalizeAlert(feature) {
    if (!feature || typeof feature !== 'object')
        return null;
    const properties = feature.properties;
    if (!properties || typeof properties !== 'object')
        return null;
    const id = clean(properties.id ?? properties.identifier ?? feature.id ?? properties['@id'], 500);
    const official = officialUrl(properties, feature);
    if (!id && !official)
        return null;
    const url = official ?? 'https://alerts.weather.gov/';
    const expires = parseAlertTime(properties.expires);
    const ends = parseAlertTime(properties.ends);
    const effective = parseAlertTime(properties.effective) ?? parseAlertTime(properties.onset);
    return {
        id: id || url,
        identifier: clean(properties.identifier ?? properties.id, 500),
        url,
        event: clean(properties.event, 160) || 'Weather alert',
        severity: clean(properties.severity, 40) || 'Unknown',
        urgency: clean(properties.urgency, 40) || 'Unknown',
        certainty: clean(properties.certainty, 40) || 'Unknown',
        headline: clean(properties.headline, 400),
        description: clean(properties.description, 4000),
        instruction: clean(properties.instruction, 4000),
        area: clean(properties.areaDesc, 1000),
        status: clean(properties.status, 40),
        messageType: clean(properties.messageType ?? properties.msgType, 40),
        sent: parseAlertTime(properties.sent),
        effective,
        onset: parseAlertTime(properties.onset),
        expires,
        ends,
        sender: clean(properties.senderName ?? properties.sender, 160),
        references: referenceIds(properties),
    };
}

function idsFor(alert) {
    return new Set([alert.id, alert.identifier, alert.url].filter(Boolean));
}

export function alertKey(alert) {
    return String(alert?.id ?? alert?.identifier ?? alert?.url ?? '');
}

// Stable across a warning -> update -> cancellation sequence when the event
// and start time are unchanged. Falls back to the alert id for one-off items.
export function alertDedupeKey(alert) {
    const event = String(alert?.event ?? '').trim().toLowerCase();
    const area = String(alert?.area ?? '').trim().toLowerCase();
    const start = alert?.effective ?? alert?.onset ?? alert?.sent;
    if (event && start !== null && start !== undefined)
        return `alert:${event}|${area}|${start}`;
    const id = alertKey(alert);
    if (id)
        return `alert:${id}`;
    return event || area ? `alert:${event}|${area}` : '';
}

export function alertMeetsSeverity(alert, minimum = 'severe') {
    const wanted = SEVERITY_RANK[String(minimum).toLowerCase()] ?? SEVERITY_RANK.severe;
    return (SEVERITY_RANK[String(alert?.severity ?? 'unknown').toLowerCase()] ?? 0) >= wanted;
}

function notificationText(value) {
    return String(value ?? '').replace(/\s+/g, ' ').trim();
}

// The key and display text for one alert at a widget's threshold. Keeping this
// beside the parser lets tests exercise the exact production notification
// decision without importing GNOME Shell.
export function alertNotification(alert, minimum = 'severe') {
    const eligible = alertMeetsSeverity(alert, minimum);
    const stable = alertDedupeKey(alert);
    if (!eligible)
        return {key: `${stable}:muted`, message: null};
    const area = notificationText(alert?.area);
    const instruction = notificationText(alert?.instruction);
    return {
        key: `${stable}:notify`,
        message: {
            title: notificationText(alert?.event) || 'Weather alert',
            body: [
                [alert?.severity, alert?.urgency].filter(Boolean).join(' · '),
                area,
                instruction.length > 240
                    ? `${[...instruction].slice(0, 239).join('')}…` : instruction,
            ].filter(Boolean).join(' · '),
        },
    };
}

// Apply one widget's opt-in/threshold/baseline to a shared alert list. The
// caller supplies the Notifier; this function only decides scope, keys, and
// messages. No coordinates or alert text are persisted by the Notifier.
export function observeAlerts(notifier, widget, alerts) {
    if (!notifier)
        return Promise.resolve([]);
    const {latitude, longitude} = widget?.options ?? {};
    if (typeof latitude !== 'number' || typeof longitude !== 'number')
        return Promise.resolve([]);
    const point = `${latitude.toFixed(4)},${longitude.toFixed(4)}`;
    const pointKey = GLib.compute_checksum_for_string(
        GLib.ChecksumType.SHA256, point, -1).slice(0, 24);
    const threshold = widget.options.notify_severity;
    const scope = `alerts:${widget.id}:${pointKey}`;
    return notifier.sync(scope, alerts, {
        key: alert => {
            const notification = alertNotification(alert, threshold);
            const digest = GLib.compute_checksum_for_string(
                GLib.ChecksumType.SHA256, notification.key, -1);
            return `nws:${digest}`;
        },
        enabled: widget.options.notify === true,
        message: alert => alertNotification(alert, threshold).message,
    });
}

// Expired/cancelled alerts disappear. Updates that reference an older alert
// replace it, and repeated copies of one id are collapsed.
export function activeAlerts(alerts, now = Date.now() / 1000) {
    const entries = (Array.isArray(alerts) ? alerts : []).map(alert => {
        if (alert?.properties)
            return normalizeAlert(alert);
        if (!alert || typeof alert !== 'object')
            return null;
        // Also accept the normalized shape with ISO strings, which makes the
        // helper convenient for callers that build fixtures by hand.
        const copy = {...alert};
        for (const key of ['sent', 'effective', 'onset', 'expires', 'ends']) {
            if (typeof copy[key] === 'string')
                copy[key] = parseAlertTime(copy[key]);
        }
        return copy;
    }).filter(Boolean);
    const cancelled = new Set();
    for (const alert of entries) {
        const type = String(alert.messageType).toLowerCase();
        const status = String(alert.status).toLowerCase();
        if (type === 'cancel' || status === 'cancel') {
            for (const id of idsFor(alert))
                cancelled.add(id);
            for (const id of alert.references ?? [])
                cancelled.add(id);
        }
    }
    const replaced = new Set();
    for (const alert of entries) {
        const type = String(alert.messageType).toLowerCase();
        const status = String(alert.status).toLowerCase();
        if (type === 'cancel' || type === 'error' || type === 'ack' || status === 'cancel')
            continue;
        const own = idsFor(alert);
        for (const reference of alert.references ?? []) {
            if (!own.has(reference))
                replaced.add(reference);
        }
    }
    const seen = new Map();
    for (const alert of entries) {
        const type = String(alert.messageType).toLowerCase();
        const status = String(alert.status).toLowerCase();
        if (type === 'cancel' || type === 'error' || type === 'ack' || status === 'cancel')
            continue;
        const ids = idsFor(alert);
        if ([...ids].some(id => cancelled.has(id) || replaced.has(id)))
            continue;
        if (alert.expires !== null && alert.expires <= now)
            continue;
        if (alert.ends !== null && alert.ends <= now)
            continue;
        const key = alertKey(alert);
        if (!key)
            continue;
        const previous = seen.get(key);
        if (!previous || (alert.sent ?? alert.effective ?? 0) >=
            (previous.sent ?? previous.effective ?? 0))
            seen.set(key, alert);
    }
    return [...seen.values()];
}

export function parseAlerts(payload, now = Date.now() / 1000) {
    let data = payload;
    try {
        if (typeof data === 'string')
            data = JSON.parse(data);
        else if (data instanceof Uint8Array)
            data = JSON.parse(new TextDecoder().decode(data));
    } catch (_error) {
        return null;
    }
    if (!data || typeof data !== 'object' || !Array.isArray(data.features))
        return null;
    const alerts = [];
    for (const feature of data.features.slice(0, 200))
        alerts.push(normalizeAlert(feature));
    return activeAlerts(alerts.filter(Boolean), now);
}

// A user-safe error code for the alert card; response bodies never reach UI.
export function alertError(status, payload = null) {
    if (status === null || status === undefined)
        return 'unreachable';
    if (typeof status !== 'number')
        return 'bad-reply';
    if (status === 401 || status === 403)
        return 'auth';
    if (status === 404)
        return 'no-coverage';
    if (status === 429)
        return 'rate-limited';
    if (status === 400 || status === 422) {
        let detail = '';
        try {
            const parsed = typeof payload === 'string' || payload instanceof Uint8Array
                ? JSON.parse(typeof payload === 'string' ? payload : new TextDecoder().decode(payload))
                : payload;
            detail = String(parsed?.detail ?? parsed?.title ?? '');
        } catch (_error) {
            // A non-JSON error is still a provider error.
        }
        if (/point|coverage|territory|outside|bounds|latitude|longitude/i.test(detail))
            return 'no-coverage';
        return 'bad-reply';
    }
    if (status >= 500)
        return 'provider-error';
    return 'bad-reply';
}

// Compatibility aliases for callers that use singular/provider-qualified names.
export const alertUrl = alertsUrl;
export const parseNwsAlerts = parseAlerts;
export const cachePolicy = parseCacheHeaders;

export const nws = {
    id: 'nws',
    name: 'National Weather Service',
    alertsUrl,
    parseAlerts,
    cachePolicy: {headers: true},
};

export const ALERTS_PROVIDER = nws;