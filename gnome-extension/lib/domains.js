// Domain registration and TLS certificate expiry.
//
// Registration expiry comes from public RDAP (rdap.org redirects to the
// registry's own RDAP service). A validated manual date is the fallback for
// TLDs/registrars that do not publish an expiration event; no registrar
// account is used and no registrar page is scraped.
//
// TLS health is a direct, one-shot diagnostic connection to the configured
// host:port. It never sends an application request and never installs a
// global accept-anything policy: an invalid peer certificate is rejected by
// the normal verification path, while the peer certificate and its validation
// errors are recorded as data for the card. There is no insecure fallback
// connection. Normal service requests keep their existing verification.
//
// Network work lives in lib/online.js; this module is the pure parsing/state
// layer plus the bounded Gio TLS probe.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    formatDate, localEpoch, parseDate, parseDomainRecord, parseRecords, recordErrors,
    toSeconds,
} from './records.js';

export {parseDomainRecord, validateDomainRecord} from './records.js';

export const RDAP_BASE_URL = 'https://rdap.org/domain/';
export const RDAP_URL = RDAP_BASE_URL;
export const RDAP_LOOKUP_URL = RDAP_BASE_URL;
export const DOMAIN_CACHE_SECONDS = 24 * 60 * 60;
export const DOMAIN_RETRY_SECONDS = 5 * 60;
export const DEFAULT_TLS_PORT = 443;
export const DEFAULT_WARN_DAYS = 30;
export const DEFAULT_TLS_WARN_DAYS = 14;
export const DOMAIN_STATES = ['expired', 'expiring', 'healthy', 'unknown', 'lookup-failed'];

const DAY = 86400;
const EXPIRATION_ACTIONS = new Set([
    'expiration', 'expiry', 'expiration date', 'registration expiration',
    'registrar expiration', 'paid-through',
]);
const UNKNOWN_ERRORS = new Set(['not-found', 'no-expiry', 'unsupported']);
const TLS_FLAGS = [
    [1, 'unknown-ca'],
    [2, 'bad-identity'],
    [4, 'not-activated'],
    [8, 'expired'],
    [16, 'revoked'],
    [32, 'insecure'],
    [64, 'generic-error'],
];

function testEndpoint(name) {
    if (GLib.getenv('WIDGETRY_TEST') !== '1')
        return null;
    return GLib.getenv(name) || null;
}

// A private CA may be supplied explicitly for a self-hosted endpoint (or by
// the hermetic test suite). It replaces the trust anchors for this one probe
// only; verification, hostname checks and expiry checks stay enabled.
function testCaFile() {
    if (GLib.getenv('WIDGETRY_TEST') !== '1')
        return null;
    return GLib.getenv('WIDGETRY_TLS_CA_FILE') || GLib.getenv('WIDGETRY_TEST_CA') ||
        GLib.getenv('SSL_CERT_FILE') || null;
}

function cleanHost(host) {
    return String(host ?? '').trim().toLowerCase();
}

function timeValue(...values) {
    for (const value of values) {
        if (typeof value === 'number' && Number.isFinite(value))
            return value;
        if (typeof value === 'string' && value.trim()) {
            const parsed = timestamp(value);
            if (parsed !== null)
                return parsed;
        }
    }
    return null;
}

function entryRdap(entry) {
    return entry?.rdap ?? entry?.registration ?? entry?.domain ?? null;
}

function entryTls(entry) {
    return entry?.tls ?? entry?.certificate ?? null;
}

// Whether an observation contains a real result that can establish the
// notification baseline. Error-only observations (offline, timeout,
// unreachable, malformed) must not create the Notifier scope: otherwise the
// first later success would look like a newly appearing expiry. A definitive
// registry answer and a TLS peer certificate are real results, as is a
// configured manual date.
function hasBaselineResult(entries) {
    for (const entry of entries) {
        const record = entryRecord(entry);
        if (manualExpiry(record.expires) !== null)
            return true;
        const rdap = entryRdap(entry);
        if (rdap) {
            if (!rdap.error)
                return true;
            if (rdap.error === 'no-expiry' || rdap.error === 'not-found')
                return true;
        }
        const tls = entryTls(entry);
        if (tls) {
            // TCP connectivity alone is not a result: probeTls() sets
            // connected:true even when the handshake failed with no peer
            // certificate. A successful probe has no error/valid:true; a
            // certificate-bearing failure carries expires_at/validation data.
            if (!tls.error || tls.valid === true)
                return true;
            if (typeof tls.expires_at === 'number' ||
                    (Number(tls.validation_errors) || 0) > 0)
                return true;
        }
    }
    return false;
}

export function rdapUrl(host) {
    const base = testEndpoint('WIDGETRY_RDAP_URL') ?? RDAP_BASE_URL;
    const root = base.endsWith('/') ? base : `${base}/`;
    return `${root}${encodeURIComponent(cleanHost(host))}`;
}

export const domainRdapUrl = rdapUrl;

export function siteUrl(host, port = DEFAULT_TLS_PORT) {
    const name = cleanHost(host);
    const bracketed = name.includes(':') ? `[${name}]` : name;
    const number = Number(port);
    const suffix = Number.isInteger(number) && number > 0 && number !== 443
        ? `:${number}` : '';
    return `https://${bracketed}${suffix}/`;
}

export const domainSiteUrl = siteUrl;

function decodePayload(payload) {
    if (payload && typeof payload === 'object' && !(payload instanceof Uint8Array))
        return {value: payload};
    let text;
    try {
        text = typeof payload === 'string' ? payload : new TextDecoder().decode(payload ?? new Uint8Array());
    } catch (_error) {
        return {error: 'bad-reply'};
    }
    try {
        return {value: JSON.parse(text)};
    } catch (_error) {
        return {error: 'bad-reply'};
    }
}

// A structurally valid RDAP domain object is distinguishable from a captive
// portal/proxy payload such as `{}`, `[]`, `null`, or a JSON string. Only the
// former may mean "this domain has no expiration event"; the latter is a
// broken response and must be visible as a lookup failure.
function isRdapDomain(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return false;
    // When the object class is present it is authoritative. A nameserver or
    // entity answer to a domain query is not a domain record, even though it
    // may carry an ldhName/handle and an expiration event.
    if (value.objectClassName !== undefined)
        return value.objectClassName === 'domain';
    // Older/minimal responses may omit objectClassName; only the domain-name
    // fields are meaningful fallbacks. A generic handle/port43 is not proof.
    if (typeof value.ldhName === 'string' && value.ldhName)
        return true;
    if (typeof value.unicodeName === 'string' && value.unicodeName)
        return true;
    return false;
}

function timestamp(value) {
    if (typeof value !== 'string' || !value.trim())
        return null;
    const milliseconds = Date.parse(value);
    if (Number.isFinite(milliseconds))
        return Math.floor(milliseconds / 1000);
    try {
        const parsed = GLib.DateTime.new_from_iso8601(value, null);
        if (parsed)
            return parsed.to_unix();
    } catch (_error) {
        // Fall through.
    }
    return null;
}

function entityName(entity) {
    if (!entity || typeof entity !== 'object')
        return '';
    if (typeof entity.name === 'string' && entity.name.trim())
        return entity.name.trim();
    const card = Array.isArray(entity.vcardArray) ? entity.vcardArray[1] : null;
    if (Array.isArray(card)) {
        for (const field of card) {
            if (Array.isArray(field) && field[0] === 'fn' && typeof field[3] === 'string')
                return field[3].trim();
        }
    }
    return typeof entity.handle === 'string' ? entity.handle.trim() : '';
}

// Parse an RDAP domain response. Returns null when the payload is malformed,
// is an RDAP error object, or has no usable expiration event.
export function parseRdap(payload) {
    const decoded = decodePayload(payload);
    if (decoded.error || !decoded.value || typeof decoded.value !== 'object')
        return null;
    const value = decoded.value;
    if (value.errorCode !== undefined || !isRdapDomain(value))
        return null;
    const events = Array.isArray(value.events) ? value.events : [];
    let expiresAt = null;
    for (const event of events) {
        const action = String(event?.eventAction ?? '').trim().toLowerCase();
        if (!EXPIRATION_ACTIONS.has(action))
            continue;
        expiresAt = timestamp(event?.eventDate);
        if (expiresAt !== null)
            break;
    }
    if (expiresAt === null)
        return null;
    const entities = Array.isArray(value.entities) ? value.entities : [];
    const registrar = entities.find(entity =>
        Array.isArray(entity?.roles) && entity.roles.includes('registrar'));
    const nameservers = (Array.isArray(value.nameservers) ? value.nameservers : [])
        .map(server => String(server?.ldhName ?? server?.unicodeName ?? '').trim())
        .filter(Boolean)
        .slice(0, 16);
    return {
        expires_at: expiresAt,
        registrar: entityName(registrar),
        handle: typeof value.handle === 'string' ? value.handle : '',
        ldh_name: typeof value.ldhName === 'string' ? value.ldhName : '',
        status: (Array.isArray(value.status) ? value.status : [])
            .filter(item => typeof item === 'string').slice(0, 16),
        nameservers,
    };
}

export function rdapError(status, payload = null) {
    if (status === null || status === undefined || typeof status === 'symbol')
        return 'unreachable';
    if (status === 404)
        return 'not-found';
    if (status === 429)
        return 'rate-limited';
    if (status >= 500)
        return 'provider-error';
    if (status >= 200 && status < 300) {
        if (payload === null || payload === undefined || payload === '' ||
                (payload instanceof Uint8Array && payload.length === 0))
            return 'bad-reply';
        const decoded = decodePayload(payload);
        if (decoded.error)
            return 'bad-reply';
        const value = decoded.value;
        if (value?.errorCode !== undefined)
            return Number(value.errorCode) === 404 ? 'not-found' : 'bad-reply';
        return isRdapDomain(value) ? 'no-expiry' : 'bad-reply';
    }
    return 'bad-reply';
}

// A manual date means the end of that local day, matching how a renewal
// deadline is usually presented ("expires on 2027-01-15").
export function manualExpiry(value) {
    const date = parseDate(value);
    if (!date)
        return null;
    return localEpoch(date.year, date.month, date.day, 23, 59, 59);
}

export function daysRemaining(expiresAt, now = Date.now() / 1000) {
    if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt))
        return null;
    return Math.ceil((expiresAt - toSeconds(now)) / DAY);
}

export function expiryState(expiresAt, now = Date.now() / 1000, warnDays = DEFAULT_WARN_DAYS) {
    if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt))
        return 'unknown';
    const moment = toSeconds(now);
    if (expiresAt <= moment)
        return 'expired';
    const days = Number.isFinite(Number(warnDays)) ? Math.max(0, Number(warnDays)) : DEFAULT_WARN_DAYS;
    return expiresAt <= moment + days * DAY ? 'expiring' : 'healthy';
}

export function domainStateLabel(state) {
    switch (state) {
    case 'expired': return 'Expired';
    case 'expiring': return 'Expiring soon';
    case 'healthy': return 'Healthy';
    case 'lookup-failed': return 'Lookup failed';
    default: return 'Unknown';
    }
}

export function validationNames(errors) {
    const value = Number(errors) || 0;
    return TLS_FLAGS.filter(([bit]) => (value & bit) !== 0).map(([, name]) => name);
}

export function tlsValidationReason(errors) {
    const names = validationNames(errors);
    if (names.includes('expired'))
        return 'certificate expired';
    if (names.includes('not-activated'))
        return 'certificate is not yet valid';
    if (names.includes('revoked'))
        return 'certificate revoked';
    if (names.includes('bad-identity'))
        return 'host name does not match the certificate';
    if (names.includes('unknown-ca'))
        return 'untrusted certificate issuer';
    if (names.includes('insecure'))
        return 'insecure certificate';
    if (names.includes('generic-error'))
        return 'certificate validation failed';
    return '';
}

export function tlsErrorReason(error) {
    switch (error) {
    case 'timeout': return 'connection timed out';
    case 'unreachable': return 'host is unreachable';
    case 'no-certificate': return 'no peer certificate was presented';
    case 'tls': return 'TLS handshake failed';
    case 'invalid': return 'invalid TLS endpoint';
    case 'certificate-invalid': return 'certificate validation failed';
    case 'offline': return 'offline';
    default: return 'TLS check failed';
    }
}

export function registrationInfo(record, rdap, now = Date.now() / 1000, warnDays = DEFAULT_WARN_DAYS) {
    const moment = toSeconds(now);
    const manualText = record?.expires ?? record?.manual_expires ?? '';
    const manualDate = manualText ? parseDate(manualText) : null;
    const manual = manualDate
        ? localEpoch(manualDate.year, manualDate.month, manualDate.day, 23, 59, 59) : null;
    const rdapExpiry = timeValue(
        rdap?.expires_at, rdap?.expires, rdap?.expiry, rdap?.expiration);
    const expiresAt = rdapExpiry ?? manual;
    const source = rdapExpiry !== null ? 'rdap' : manual !== null ? 'manual' : null;
    // Keep the user's date-only value for display. Formatting the local
    // end-of-day instant in UTC shifts it to the next day in zones behind
    // UTC (for example America/New_York).
    const expiresDate = source === 'manual' && manualDate
        ? formatDate(manualDate) : rdapExpiry !== null ? dayText(rdapExpiry) : null;
    let state;
    let error = null;
    if (expiresAt !== null) {
        state = expiryState(expiresAt, moment, warnDays);
    } else if (rdap?.error) {
        error = rdap.error;
        state = UNKNOWN_ERRORS.has(error) ? 'unknown' : 'lookup-failed';
    } else {
        state = 'unknown';
    }
    return {
        state,
        expires_at: expiresAt,
        expires_date: expiresDate,
        days: daysRemaining(expiresAt, moment),
        source,
        error,
        rdap_error: rdap?.error ?? null,
        registrar: rdap?.registrar ?? '',
        rdap_url: rdap?.rdap_url ?? rdapUrl(record?.host ?? ''),
        loading: expiresAt === null && (rdap === null || rdap === undefined),
    };
}

export function tlsInfo(record, tls, now = Date.now() / 1000, warnDays = DEFAULT_TLS_WARN_DAYS) {
    const moment = toSeconds(now);
    if (tls === null || tls === undefined) {
        return {
            state: 'unknown', loading: true, expires_at: null, days: null,
            valid: false, validation_errors: 0, validation: [], issuer: '',
            subject: '', fingerprint: '', error: null, reason: '',
        };
    }
    const expiresAt = timeValue(
        tls.expires_at, tls.not_after, tls.notAfter, tls.expires, tls.expiration);
    const errors = Number(tls.validation_errors ?? tls.validationErrors ?? tls.errors) || 0;
    const validFlag = tls.valid ?? tls.verified;
    const valid = tls.connected !== false && !tls.error &&
        (validFlag === true ||
            (validFlag === undefined && errors === 0 && expiresAt !== null));
    let state;
    let reason = '';
    if (expiresAt !== null) {
        if (expiresAt <= moment) {
            state = 'expired';
        } else if (!valid || errors !== 0) {
            state = 'lookup-failed';
            reason = tlsValidationReason(errors) || tlsErrorReason(tls.error);
        } else {
            state = expiryState(expiresAt, moment, warnDays);
        }
    } else if (tls.error) {
        state = 'lookup-failed';
        reason = tlsErrorReason(tls.error);
    } else {
        state = 'unknown';
    }
    return {
        state,
        loading: false,
        expires_at: expiresAt,
        days: daysRemaining(expiresAt, moment),
        valid,
        validation_errors: errors,
        validation: validationNames(errors),
        issuer: tls.issuer ?? tls.peer?.issuer ?? '',
        subject: tls.subject ?? tls.peer?.subject ?? '',
        fingerprint: tls.fingerprint ?? tls.peer?.fingerprint ?? '',
        error: tls.error ?? null,
        reason,
        port: record?.port ?? DEFAULT_TLS_PORT,
    };
}

function pad2(value) {
    return String(value).padStart(2, '0');
}

function dayText(seconds) {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds))
        return '';
    const date = new Date(seconds * 1000);
    return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
}

function entryRecord(entry) {
    const record = entry?.record ?? entry ?? {};
    const host = cleanHost(record.host);
    return {
        host,
        port: Number.isInteger(record.port) ? record.port : DEFAULT_TLS_PORT,
        expires: typeof record.expires === 'string' ? record.expires
            : typeof record.manual_expires === 'string' ? record.manual_expires : '',
        name: typeof record.name === 'string' ? record.name : '',
    };
}

function findEntry(entries, record) {
    return entries.find(entry => {
        const candidate = entryRecord(entry);
        return candidate.host === record.host && candidate.port === record.port;
    }) ?? null;
}

function worstState(states) {
    for (const state of ['expired', 'lookup-failed', 'expiring', 'unknown', 'healthy']) {
        if (states.includes(state))
            return state;
    }
    return 'unknown';
}

function stateValue(info, loadingText) {
    if (info.loading)
        return loadingText;
    switch (info.state) {
    case 'expired': return 'Expired';
    case 'unknown': return 'Unknown';
    case 'lookup-failed': return 'Lookup failed';
    default: return info.days === null ? domainStateLabel(info.state) : `${info.days} days`;
    }
}

function registrationDetail(record, info) {
    if (info.loading)
        return 'Registration · checking RDAP…';
    if (info.state === 'unknown') {
        return `${record.host} · Registration · no RDAP expiration; add a manual date`;
    }
    if (info.state === 'lookup-failed') {
        const reason = info.error === 'rate-limited' ? 'RDAP rate limited'
            : info.error === 'provider-error' ? 'RDAP service unavailable'
                : info.error === 'unreachable' ? 'RDAP unreachable'
                    : 'RDAP lookup failed';
        return `${record.host} · Registration · ${reason}`;
    }
    const source = info.source === 'manual'
        ? `manual date${info.rdap_error ? ' (RDAP unavailable)' : ''}` : 'RDAP';
    const registrar = info.registrar ? ` · ${info.registrar}` : '';
    const shownDate = info.expires_date || dayText(info.expires_at);
    return `${record.host} · Registration · ${domainStateLabel(info.state).toLowerCase()} · ` +
        `expires ${shownDate} · ${source}${registrar}`;
}

function tlsDetail(record, info) {
    if (info.loading)
        return `${record.host}:${record.port} · TLS · checking certificate…`;
    if (info.state === 'unknown')
        return `${record.host}:${record.port} · TLS · no certificate data`;
    const identity = [info.issuer, info.subject].filter(Boolean).join(' · ') || 'unknown identity';
    if (info.state === 'lookup-failed') {
        return `${record.host}:${record.port} · TLS · ${info.reason || 'check failed'} · ${identity}`;
    }
    return `${record.host}:${record.port} · TLS · ${domainStateLabel(info.state).toLowerCase()} · ` +
        `${identity} · expires ${dayText(info.expires_at)}`;
}

function toneFor(state) {
    if (state === 'expired' || state === 'lookup-failed')
        return 'bad';
    if (state === 'healthy')
        return 'good';
    return undefined;
}

// The card model. `data` is the per-widget object produced by Online: one
// entry per configured record, each with independent RDAP and TLS results.
export function domainsModel(options = {}, data = null, now = new Date()) {
    const moment = toSeconds(now);
    const warnDays = options.warn_days ?? DEFAULT_WARN_DAYS;
    const tlsWarnDays = options.tls_warn_days ?? DEFAULT_TLS_WARN_DAYS;
    const configured = Array.isArray(options.domains) ? options.domains : [];
    let records = configured.map(item => {
        if (typeof item === 'string')
            return parseDomainRecord(item);
        if (item && typeof item === 'object') {
            const record = entryRecord(item);
            return record.host ? record : null;
        }
        return null;
    }).filter(Boolean);
    const entries = Array.isArray(data) ? data
        : Array.isArray(data?.domains) ? data.domains : null;
    if (!records.length && entries?.length) {
        records = entries.map(entry => {
            const record = entryRecord(entry);
            return record.host ? record : null;
        }).filter(Boolean);
    }
    const invalid = recordErrors(options, 'domains');
    // Direct callers may pass raw invalid lines without normalization, so
    // also compare the configured and parsed counts.
    const badCount = invalid.length || Math.max(0, configured.length - records.length);
    const warning = badCount ? {
        label: 'Check domain lines',
        value: 'Invalid',
        detail: `${badCount} domain line${badCount === 1 ? '' : 's'} could not be read`,
        tone: 'bad',
    } : null;
    if (!records.length) {
        if (badCount || configured.length) {
            return {
                layout: 'list', rows: warning ? [warning] : [],
                empty: 'Check the domain lines in Widgetry',
            };
        }
        return {
            layout: 'big', value: 'Add a domain',
            primary: 'Enter a domain in Widgetry to track registration and TLS expiry',
        };
    }
    if (data === null || data === undefined) {
        return {
            layout: 'list', rows: warning ? [warning] : [],
            empty: 'Checking domain and certificate expiry…',
            link: RDAP_LOOKUP_URL,
        };
    }
    const rows = [];
    const states = [];
    let firstSite = null;
    for (const record of records) {
        const entry = findEntry(entries ?? [], record) ?? {record};
        const registration = registrationInfo(record, entryRdap(entry), moment, warnDays);
        const tls = tlsInfo(record, entryTls(entry), moment, tlsWarnDays);
        firstSite ??= siteUrl(record.host, record.port);
        const label = record.name || record.host;
        const regRow = {
            kind: 'registration',
            state: registration.state,
            label,
            value: stateValue(registration, 'Checking…'),
            detail: registrationDetail(record, registration),
            link: registration.rdap_url || rdapUrl(record.host),
        };
        const tlsRow = {
            kind: 'tls',
            state: tls.state,
            label: record.name ? `${record.name} (TLS)` : `${record.host}:${record.port}`,
            value: stateValue(tls, 'Checking…'),
            detail: tlsDetail(record, tls),
            link: siteUrl(record.host, record.port),
        };
        const regTone = toneFor(registration.state);
        const tlsTone = toneFor(tls.state);
        if (regTone)
            regRow.tone = regTone;
        if (tlsTone)
            tlsRow.tone = tlsTone;
        rows.push(regRow, tlsRow);
        states.push(worstState([registration.state, tls.state]));
    }
    const count = state => states.filter(item => item === state).length;
    const summary = [
        count('expired') ? `${count('expired')} expired` : '',
        count('expiring') ? `${count('expiring')} expiring` : '',
        count('lookup-failed') ? `${count('lookup-failed')} lookup failed` : '',
        count('unknown') ? `${count('unknown')} unknown` : '',
        count('healthy') ? `${count('healthy')} healthy` : '',
    ].filter(Boolean).join(' · ');
    if (warning)
        rows.unshift(warning);
    return {
        layout: 'list',
        rows,
        empty: '',
        headline: String(records.length),
        headlineDetail: summary,
        headlineGood: states.every(state => state === 'healthy'),
        link: firstSite ?? RDAP_LOOKUP_URL,
    };
}

export const domainModel = domainsModel;

function notificationItems(entries, options, now) {
    const warnDays = options.warn_days ?? DEFAULT_WARN_DAYS;
    const tlsWarnDays = options.tls_warn_days ?? DEFAULT_TLS_WARN_DAYS;
    const items = [];
    for (const entry of entries) {
        const record = entryRecord(entry);
        if (!record.host)
            continue;
        const registration = registrationInfo(record, entryRdap(entry), now, warnDays);
        const tls = tlsInfo(record, entryTls(entry), now, tlsWarnDays);
        if (registration.state === 'expired' || registration.state === 'expiring') {
            const expired = registration.state === 'expired';
            items.push({
                key: `${record.host}|registration|${expired ? 'expired' : `warning|${warnDays}`}`,
                title: expired ? `${record.host} registration expired`
                    : `${record.host} registration expires soon`,
                body: `Registration ${expired ? 'expired' : `expires in ${registration.days} days`} ` +
                    `(${registration.expires_date || dayText(registration.expires_at)})` +
                    `${registration.registrar ? ` · ${registration.registrar}` : ''}`,
            });
        }
        if (tls.state === 'expired' || tls.state === 'expiring') {
            const expired = tls.state === 'expired';
            items.push({
                key: `${record.host}:${record.port}|tls|${expired ? 'expired' : `warning|${tlsWarnDays}`}`,
                title: expired ? `${record.host} TLS certificate expired`
                    : `${record.host} TLS certificate expires soon`,
                body: `TLS certificate ${expired ? 'expired' : `expires in ${tls.days} days`} ` +
                    `(${dayText(tls.expires_at)})${tls.issuer ? ` · ${tls.issuer}` : ''}`,
            });
        }
    }
    return items;
}

export function domainNotificationItems(entries, options = {}, now = new Date()) {
    const list = Array.isArray(entries) ? entries
        : Array.isArray(entries?.domains) ? entries.domains : [];
    return notificationItems(list, options, toSeconds(now));
}

// Apply one widget's opt-in to its per-domain registration/TLS states. The
// Notifier supplies the first-sync baseline and persistent dedupe; item keys
// are per host, per check, and per configured warning threshold.
export function observeDomains(notifier, widget, data, now = new Date()) {
    if (!notifier)
        return Promise.resolve([]);
    const entries = Array.isArray(data) ? data
        : Array.isArray(data?.domains) ? data.domains : [];
    const options = widget?.options ?? {};
    const moment = toSeconds(now);
    const items = notificationItems(entries, options, moment);
    // A failure-only observation has no meaningful baseline. Creating the
    // scope here would make the first recovered result look new and notify
    // for something that was already expiring at startup.
    if (!items.length && !hasBaselineResult(entries))
        return Promise.resolve([]);
    const scope = `domains:${widget?.id ?? 'widget'}`;
    return notifier.sync(scope, items, {
        key: item => item.key,
        enabled: options.notify === true,
        message: item => ({title: item.title, body: item.body}),
        at: moment,
    });
}

export const domainNotifications = observeDomains;

function certificateInfo(certificate) {
    if (!certificate)
        return {peer: null, subject: '', issuer: '', expires_at: null, not_before: null, fingerprint: ''};
    let subject = '';
    let issuer = '';
    let expiresAt = null;
    let notBefore = null;
    let pem = '';
    try {
        subject = String(certificate.subject_name ?? '');
    } catch (_error) {
        // Older GLib may not expose subject-name.
    }
    try {
        issuer = String(certificate.issuer_name ?? '');
    } catch (_error) {
        // Older GLib may not expose issuer-name.
    }
    try {
        expiresAt = certificate.not_valid_after?.to_unix() ?? null;
    } catch (_error) {
        expiresAt = null;
    }
    try {
        notBefore = certificate.not_valid_before?.to_unix() ?? null;
    } catch (_error) {
        notBefore = null;
    }
    try {
        pem = String(certificate.certificate_pem ?? '');
    } catch (_error) {
        pem = '';
    }
    let fingerprint = '';
    if (pem) {
        try {
            const body = /-----BEGIN CERTIFICATE-----([\s\S]+?)-----END CERTIFICATE-----/.exec(pem)?.[1];
            if (body) {
                const der = GLib.base64_decode(body.replace(/\s+/g, ''));
                fingerprint = GLib.compute_checksum_for_data(GLib.ChecksumType.SHA256, der);
            }
        } catch (_error) {
            fingerprint = '';
        }
    }
    const peer = {
        subject, issuer, expires_at: expiresAt, not_before: notBefore, fingerprint,
    };
    return {...peer, peer};
}

function probeGuard(parent, seconds) {
    const state = {
        cancellable: new Gio.Cancellable(),
        timedOut: false,
        source: 0,
        parent: parent ?? null,
        handler: 0,
    };
    if (state.parent) {
        if (state.parent.is_cancelled())
            state.cancellable.cancel();
        else
            state.handler = state.parent.connect('cancelled', () => state.cancellable.cancel());
    }
    if (seconds > 0) {
        state.source = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, Math.ceil(seconds), () => {
            state.timedOut = true;
            state.cancellable.cancel();
            state.source = 0;
            return GLib.SOURCE_REMOVE;
        });
    }
    state.done = () => {
        if (state.source) {
            GLib.source_remove(state.source);
            state.source = 0;
        }
        if (state.parent && state.handler) {
            try {
                state.parent.disconnect(state.handler);
            } catch (_error) {
                // The parent may already be gone.
            }
            state.handler = 0;
        }
    };
    return state;
}

function closeQuietly(stream) {
    try {
        stream?.close_async(GLib.PRIORITY_LOW, null, () => {});
    } catch (_error) {
        // Already closed.
    }
}

// One diagnostic TLS handshake. The peer certificate is returned even when
// verification fails; the invalid certificate is rejected (the accept handler
// returns false), so this connection never becomes an authenticated channel.
export function probeTls(host, port = DEFAULT_TLS_PORT, options = {}) {
    if (host && typeof host === 'object') {
        options = port && typeof port === 'object' ? port : options;
        port = host.port ?? DEFAULT_TLS_PORT;
        host = host.host;
    } else if (port && typeof port === 'object') {
        options = port;
        port = options.port ?? DEFAULT_TLS_PORT;
    }
    const target = cleanHost(host);
    const number = Number(port);
    const settings = options ?? {};
    const timeout = Number.isFinite(Number(settings.timeout))
        ? Math.max(1, Math.ceil(Number(settings.timeout))) : 10;
    if (!target || !Number.isInteger(number) || number < 1 || number > 65535) {
        return Promise.resolve({
            host: target, port: number, connected: false, valid: false,
            validation_errors: 0, validation: [], peer: null, subject: '', issuer: '',
            expires_at: null, not_before: null, fingerprint: '', error: 'invalid',
        });
    }
    const guard = probeGuard(settings.cancellable ?? null, timeout);
    return new Promise(resolve => {
        let settled = false;
        const finish = result => {
            if (settled)
                return;
            settled = true;
            guard.done();
            resolve({host: target, port: number, ...result});
        };
        let client;
        try {
            client = new Gio.SocketClient({timeout});
        } catch (_error) {
            finish({
                connected: false, valid: false, validation_errors: 0, validation: [],
                peer: null, subject: '', issuer: '', expires_at: null, not_before: null,
                fingerprint: '', error: 'invalid',
            });
            return;
        }
        try {
            client.connect_to_host_async(target, number, guard.cancellable, (source, result) => {
                let connection;
                try {
                    connection = source.connect_to_host_finish(result);
                } catch (error) {
                    const message = String(error?.message ?? error);
                    const timedOut = guard.timedOut || /timed?\s*out|timeout/i.test(message);
                    finish({
                        connected: false, valid: false, validation_errors: 0, validation: [],
                        peer: null, subject: '', issuer: '', expires_at: null, not_before: null,
                        fingerprint: '', error: timedOut ? 'timeout' : 'unreachable',
                    });
                    return;
                }
                let tls;
                try {
                    const identity = Gio.NetworkAddress.new(target, number);
                    tls = Gio.TlsClientConnection.new(connection, identity);
                    // The default uses the system trust store and normal
                    // hostname/expiry verification. Do not change the
                    // validation flags or install a global policy.
                    const caFile = settings.caFile ?? settings.ca_file ??
                        settings.trustFile ?? settings.ca ?? testCaFile();
                    if (caFile) {
                        try {
                            tls.database = Gio.TlsFileDatabase.new(caFile);
                        } catch (_error) {
                            // Keep the system trust store if the file is bad.
                        }
                    }
                } catch (_error) {
                    closeQuietly(connection);
                    finish({
                        connected: false, valid: false, validation_errors: 0, validation: [],
                        peer: null, subject: '', issuer: '', expires_at: null, not_before: null,
                        fingerprint: '', error: 'tls',
                    });
                    return;
                }
                // Verification stays on: an invalid peer makes handshake_finish()
                // fail. The peer certificate and its validation errors remain
                // available as properties of the failed connection, so no
                // accept-certificate handler (and no insecure acceptance) is
                // needed. This also avoids touching JS from a TLS worker.
                tls.handshake_async(GLib.PRIORITY_DEFAULT, guard.cancellable, (handshake, handshakeResult) => {
                    let handshakeError = null;
                    try {
                        handshake.handshake_finish(handshakeResult);
                    } catch (error) {
                        handshakeError = error;
                    }
                    let certificate = null;
                    try {
                        certificate = handshake.get_peer_certificate();
                    } catch (_error) {
                        certificate = null;
                    }
                    let validationErrors = 0;
                    try {
                        validationErrors = Number(handshake.peer_certificate_errors) || 0;
                    } catch (_error) {
                        validationErrors = 0;
                    }
                    const info = certificateInfo(certificate);
                    closeQuietly(tls);
                    const valid = !handshakeError && validationErrors === 0 && certificate !== null;
                    let error = null;
                    if (!valid) {
                        const message = String(handshakeError?.message ?? handshakeError ?? '');
                        if (guard.timedOut || /timed?\s*out|timeout/i.test(message))
                            error = 'timeout';
                        else if (certificate)
                            error = 'certificate-invalid';
                        else if (handshakeError)
                            error = 'tls';
                        else
                            error = 'no-certificate';
                    }
                    finish({
                        connected: true,
                        valid,
                        validation_errors: validationErrors,
                        validation: validationNames(validationErrors),
                        peer: info.peer,
                        subject: info.subject,
                        issuer: info.issuer,
                        expires_at: info.expires_at,
                        not_before: info.not_before,
                        fingerprint: info.fingerprint,
                        error,
                    });
                });
            });
        } catch (_error) {
            finish({
                connected: false, valid: false, validation_errors: 0, validation: [],
                peer: null, subject: '', issuer: '', expires_at: null, not_before: null,
                fingerprint: '', error: 'invalid',
            });
        }
    });
}

export const probeCertificate = probeTls;
export const probeTlsCertificate = probeTls;
export const tlsProbe = probeTls;
export const checkTls = probeTls;
export const parseRdapDomain = parseRdap;
export const parseRdapResponse = parseRdap;
export const parseDomainLine = parseDomainRecord;
export const domainExpiryState = expiryState;
export const buildDomainsModel = domainsModel;
export const domainCardModel = domainsModel;
export const DOMAINS_CACHE_SECONDS = DOMAIN_CACHE_SECONDS;

export function registrationState(...args) {
    return registrationInfo(...args).state;
}

export function tlsState(...args) {
    return tlsInfo(...args).state;
}

export function domainRecords(lines) {
    return parseRecords(lines, parseDomainRecord);
}