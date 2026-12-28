// Prometheus instant queries, active alerts, and the Prometheus text
// exposition parser used by the monitoring card.
//
// Every request is built from the configured base URL and is pinned to that
// host by online.js. HTTP is used only when the user explicitly entered an
// http:// address; HTTPS keeps libsoup's normal certificate verification.
// Query text is hashed before it becomes part of a cache key.

import GLib from 'gi://GLib';

import {redactUrl} from './http.js';
import {RECORD_OPTIONS, parseCheckRecord, parseRecords, recordErrors} from './records.js';
import {sparklineText} from './series.js';
import {hostOf, isHttpUrl} from './sources.js';

export const DEFAULT_PROMETHEUS_URL = 'http://127.0.0.1:9091';
export const MAX_CHECKS = RECORD_OPTIONS.checks.max;
export const MAX_QUERY_LENGTH = 1000;
export const MAX_SERIES = 64;
export const MAX_ALERTS = 50;
export const PROMETHEUS_MIN_INTERVAL = 15;
export const ALERTS_MIN_INTERVAL = 30;
// How long a check's last good value may stand in for a transiently failing
// Prometheus: at least 10 minutes, or three refresh intervals.
export const STALE_MAX_AGE = 600;

export function staleLimit(refresh) {
    const seconds = Number(refresh);
    return Math.max(STALE_MAX_AGE, Number.isFinite(seconds) ? 3 * seconds : 0);
}

export const CHECK_STATES = {
    ok: 'OK',
    warning: 'Warning',
    critical: 'Critical',
    'no-data': 'No data',
    loading: 'Loading…',
    unreachable: 'Unreachable',
    offline: 'Offline',
    auth: 'Auth failed',
    'bad-query': 'Bad query',
    'bad-reply': 'Unexpected reply',
    'rate-limited': 'Rate limited',
    timeout: 'Timed out',
    blocked: 'Redirect blocked',
    stale: 'Stale',
    'invalid-address': 'Invalid address',
    'not-found': 'Not found',
};

const clean = (value, maximum = 300) => (typeof value === 'string' || typeof value === 'number'
    ? String(value).replace(/\s+/g, ' ').trim().slice(0, maximum) : '');

function decodedValue(payload) {
    let data = payload;
    try {
        if (typeof data === 'string')
            data = JSON.parse(data);
        else if (data instanceof Uint8Array)
            data = JSON.parse(new TextDecoder().decode(data));
    } catch (_error) {
        return undefined;
    }
    return data;
}

function finite(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function sampleNumber(value) {
    if (typeof value === 'number')
        return value;
    if (typeof value !== 'string' || !value.trim())
        return null;
    const text = value.trim();
    if (text === 'NaN')
        return NaN;
    if (text === '+Inf' || text === 'Inf' || text === '+Infinity')
        return Infinity;
    if (text === '-Inf' || text === '-Infinity')
        return -Infinity;
    const number = Number(text);
    return Number.isNaN(number) ? null : number;
}

function timestamp(value) {
    const number = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(number) ? number : null;
}

function cleanLabels(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return {};
    const labels = {};
    for (const [key, item] of Object.entries(value).slice(0, 32)) {
        if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key))
            continue;
        if (typeof item === 'string' || typeof item === 'number')
            labels[key] = clean(item, 512);
    }
    return labels;
}

// A base URL without a trailing slash, only for an explicitly configured
// http(s) address. A reverse-proxy path prefix is kept. Credentials, query
// strings, and fragments are refused so nothing secret can ride in a URL,
// cache key, or click target. Empty when the value cannot be used.
export function serviceBase(url) {
    const value = typeof url === 'string' ? url.trim().replace(/\/+$/, '') : '';
    if (!isHttpUrl(value) || /[?#]/.test(value))
        return '';
    const authority = /^https?:\/\/([^/]*)/.exec(value)?.[1] ?? '';
    if (!authority || authority.includes('@'))
        return '';
    return value;
}

export const prometheusBase = serviceBase;

export function queryUrl(base, query) {
    const root = prometheusBase(base);
    if (!root)
        return '';
    return `${root}/api/v1/query?query=${encodeURIComponent(query)}`;
}

export function alertsUrl(base) {
    const root = prometheusBase(base);
    return root ? `${root}/api/v1/alerts` : '';
}

// The Prometheus expression browser for one query.
export function graphUrl(base, query) {
    const root = prometheusBase(base);
    if (!root)
        return '';
    return `${root}/graph?g0.expr=${encodeURIComponent(query)}&g0.tab=1&g0.range_input=1h`;
}

export function queryRequest(base, query) {
    const url = queryUrl(base, query);
    return {
        url,
        method: 'GET',
        headers: {Accept: 'application/json'},
        body: null,
        diagnostic: redactUrl(url),
    };
}

export function alertsRequest(base) {
    const url = alertsUrl(base);
    return {
        url,
        method: 'GET',
        headers: {Accept: 'application/json'},
        body: null,
        diagnostic: redactUrl(url),
    };
}

// Parses the Prometheus HTTP API envelope. A successful query returns
// samples; a Prometheus error response returns {error, errorType, message}.
// Malformed/unrecognized payloads return null.
export function parseQuery(payload) {
    const data = decodedValue(payload);
    if (!data || typeof data !== 'object' || Array.isArray(data))
        return null;
    if (data.status === 'error') {
        const errorType = clean(data.errorType, 80);
        const message = clean(data.error, 300);
        const auth = /unauthori[sz]ed|forbidden|authentic/i.test(`${errorType} ${message}`);
        // timeout/canceled/unavailable are server conditions, not a bad
        // expression; online.js treats them as transient.
        let error = 'bad-query';
        if (auth)
            error = 'auth';
        else if (errorType === 'timeout' || errorType === 'canceled')
            error = 'timeout';
        else if (errorType === 'unavailable')
            error = 'unreachable';
        return {error, errorType, message};
    }
    if (data.status !== 'success' || !data.data || typeof data.data !== 'object')
        return null;
    const body = data.data;
    const resultType = clean(body.resultType, 20);
    const result = body.result;
    if (resultType === 'vector') {
        if (!Array.isArray(result))
            return null;
        const samples = [];
        for (const item of result.slice(0, MAX_SERIES)) {
            if (!item || typeof item !== 'object' || !Array.isArray(item.value))
                continue;
            samples.push({
                labels: cleanLabels(item.metric),
                value: sampleNumber(item.value[1]),
                timestamp: timestamp(item.value[0]),
            });
        }
        return {resultType, samples};
    }
    if (resultType === 'scalar' || resultType === 'string') {
        if (!Array.isArray(result))
            return null;
        return {
            resultType,
            samples: [{
                labels: {},
                value: resultType === 'scalar' ? sampleNumber(result[1]) : null,
                text: resultType === 'string' ? clean(result[1], 500) : undefined,
                timestamp: timestamp(result[0]),
            }],
        };
    }
    if (resultType === 'matrix') {
        if (!Array.isArray(result))
            return null;
        const samples = [];
        for (const item of result.slice(0, MAX_SERIES)) {
            if (!item || typeof item !== 'object' || !Array.isArray(item.values) ||
                !item.values.length)
                continue;
            const last = item.values[item.values.length - 1];
            if (!Array.isArray(last))
                continue;
            samples.push({
                labels: cleanLabels(item.metric),
                value: sampleNumber(last[1]),
                timestamp: timestamp(last[0]),
            });
        }
        return {resultType, samples};
    }
    return null;
}

// Parses /api/v1/alerts. Inactive alerts are retained as data but do not
// count as firing or pending.
export function parseAlerts(payload) {
    const data = decodedValue(payload);
    if (!data || typeof data !== 'object' || Array.isArray(data))
        return null;
    if (data.status === 'error') {
        const message = clean(data.error, 300);
        const auth = /unauthori[sz]ed|forbidden|authentic/i.test(message);
        return {error: auth ? 'auth' : 'bad-reply', message};
    }
    if (data.status !== 'success' || !data.data || typeof data.data !== 'object')
        return null;
    const list = data.data.alerts;
    if (!Array.isArray(list))
        return null;
    const alerts = [];
    for (const item of list.slice(0, MAX_ALERTS)) {
        if (!item || typeof item !== 'object' || Array.isArray(item))
            continue;
        const labels = cleanLabels(item.labels);
        const annotations = item.annotations && typeof item.annotations === 'object'
            ? item.annotations : {};
        const state = clean(item.state, 20).toLowerCase() || 'inactive';
        alerts.push({
            name: clean(labels.alertname, 120) || 'Alert',
            state,
            severity: clean(labels.severity, 40),
            summary: clean(annotations.summary ?? annotations.description, 300),
            value: clean(item.value, 120),
            activeAt: clean(item.activeAt, 80),
            labels,
        });
    }
    return {
        alerts,
        firing: alerts.filter(alert => alert.state === 'firing').length,
        pending: alerts.filter(alert => alert.state === 'pending').length,
    };
}

// -- Prometheus text exposition format -------------------------------------
//
// Enough of the format for local /metrics endpoints: HELP/TYPE metadata,
// counters/gauges (including NaN/Inf), optional timestamps, and quoted label
// values with escapes. Histograms and summaries stay as their raw _bucket,
// _sum, and _count samples; no aggregation is invented here.

function unescapeLabel(value) {
    return value.replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
}

function parseLabels(text) {
    const labels = {};
    const pattern = /([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*"((?:\\.|[^"\\])*)"/g;
    let match;
    while ((match = pattern.exec(text)) !== null)
        labels[match[1]] = unescapeLabel(match[2]);
    return labels;
}

function textSample(line) {
    let rest = line.trim();
    if (!rest || rest.startsWith('#'))
        return null;
    const nameMatch = /^([a-zA-Z_:][a-zA-Z0-9_:]*)/.exec(rest);
    if (!nameMatch)
        return null;
    const name = nameMatch[1];
    rest = rest.slice(name.length);
    let labels = {};
    if (rest.startsWith('{')) {
        let end = -1;
        let escaped = false;
        for (let index = 1; index < rest.length; index++) {
            const char = rest[index];
            if (escaped) {
                escaped = false;
            } else if (char === '\\') {
                escaped = true;
            } else if (char === '"') {
                // Skip to the closing quote; braces inside a label value are
                // not structural.
                for (index++; index < rest.length; index++) {
                    if (rest[index] === '\\') {
                        index++;
                    } else if (rest[index] === '"') {
                        break;
                    }
                }
            } else if (char === '}') {
                end = index;
                break;
            }
        }
        if (end === -1)
            return null;
        labels = parseLabels(rest.slice(1, end));
        rest = rest.slice(end + 1).trim();
    } else {
        rest = rest.trim();
    }
    const parts = rest.split(/\s+/).filter(Boolean);
    if (!parts.length)
        return null;
    const value = sampleNumber(parts[0]);
    if (value === null)
        return null;
    let time = null;
    if (parts.length > 1) {
        const milliseconds = Number(parts[1]);
        if (Number.isFinite(milliseconds))
            time = milliseconds / 1000;
    }
    return {name, labels, value, timestamp: time};
}

export function parseTextMetrics(payload) {
    const text = typeof payload === 'string'
        ? payload : new TextDecoder().decode(payload ?? new Uint8Array());
    const samples = [];
    const types = {};
    const help = {};
    for (const line of text.split(/\r?\n/)) {
        if (!line.trim())
            continue;
        if (line.startsWith('#')) {
            let match = /^#\s+HELP\s+([a-zA-Z_:][a-zA-Z0-9_:]*)\s+(.*)$/.exec(line);
            if (match) {
                help[match[1]] = match[2].replace(/\\n/g, '\n').replace(/\\\\/g, '\\');
                continue;
            }
            match = /^#\s+TYPE\s+([a-zA-Z_:][a-zA-Z0-9_:]*)\s+(\S+)\s*$/.exec(line);
            if (match)
                types[match[1]] = match[2].toLowerCase();
            continue;
        }
        const sample = textSample(line);
        if (sample)
            samples.push(sample);
    }
    return {samples, types, help};
}

// Short aliases for callers and tests.
export const parsePrometheusText = parseTextMetrics;
export const parseText = parseTextMetrics;

// Threshold direction is inferred from the pair: critical below warn means
// low values are bad (for example an "up" check with warn 1/critical 0);
// otherwise high values are bad. A single threshold is a high-value limit.
export function thresholdState(value, warn, critical) {
    if (typeof value !== 'number' || !Number.isFinite(value))
        return 'no-data';
    const hasWarn = typeof warn === 'number' && Number.isFinite(warn);
    const hasCritical = typeof critical === 'number' && Number.isFinite(critical);
    if (hasWarn && hasCritical && critical < warn) {
        if (value <= critical)
            return 'critical';
        if (value < warn)
            return 'warning';
        return 'ok';
    }
    if (hasCritical && value >= critical)
        return 'critical';
    if (hasWarn && value >= warn)
        return 'warning';
    return 'ok';
}

const SEVERITY = {ok: 0, 'no-data': 0, loading: 0, warning: 1, critical: 2};

// Evaluates every series in an instant vector. The worst state wins, and its
// value is the one shown; a vector with no numeric samples is no-data.
export function evaluateSamples(samples, record = {}) {
    const list = Array.isArray(samples) ? samples : [];
    if (!list.length)
        return {state: 'no-data', value: null, series: 0};
    // Among equally bad series, show the one furthest in the bad direction
    // (the lowest for a low-is-bad check, otherwise the highest).
    const lowBad = typeof record.warn === 'number' && typeof record.critical === 'number' &&
        record.critical < record.warn;
    let worst = null;
    let worstRank = -1;
    let numeric = 0;
    for (const sample of list) {
        if (typeof sample?.value !== 'number' || !Number.isFinite(sample.value))
            continue;
        numeric++;
        const state = thresholdState(sample.value, record.warn, record.critical);
        const rank = SEVERITY[state] ?? 0;
        const further = worst && rank === worstRank &&
            (lowBad ? sample.value < worst.sample.value : sample.value > worst.sample.value);
        if (rank > worstRank || further) {
            worst = {sample, state};
            worstRank = rank;
        }
    }
    if (!worst)
        return {state: 'no-data', value: null, series: list.length};
    return {
        state: worst.state,
        value: worst.sample.value,
        series: list.length,
        timestamp: worst.sample.timestamp ?? null,
        labels: worst.sample.labels ?? {},
        numeric,
    };
}

export function stateLabel(state) {
    return CHECK_STATES[state] ?? 'Error';
}

export function formatNumber(value) {
    if (typeof value !== 'number' || Number.isNaN(value))
        return '–';
    if (value === Infinity)
        return '∞';
    if (value === -Infinity)
        return '−∞';
    const absolute = Math.abs(value);
    const digits = absolute >= 100 ? 0 : absolute >= 10 ? 1 : 2;
    return value.toFixed(digits).replace(/\.0+$/, '').replace(/(\.\d*?)0+$/, '$1');
}

// A compact display value. Units are user-supplied suffixes; the common
// percent/byte/time spellings get sensible spacing and byte scaling.
export function formatValue(value, unit = '') {
    if (typeof value !== 'number' || Number.isNaN(value))
        return '–';
    const suffix = typeof unit === 'string' ? unit.trim() : '';
    if (suffix === 'bytes' || suffix === 'B') {
        const sign = value < 0 ? '-' : '';
        let scaled = Math.abs(value);
        const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
        let index = 0;
        while (scaled >= 1024 && index < units.length - 1) {
            scaled /= 1024;
            index++;
        }
        return `${sign}${formatNumber(scaled)} ${units[index]}`;
    }
    const number = formatNumber(value);
    if (!suffix)
        return number;
    if (suffix === '%')
        return `${number}%`;
    return `${number} ${suffix}`;
}

function checksum(value) {
    return GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, String(value), -1);
}

// Per-check cache identity: the raw PromQL stays out of keys, and changing a
// threshold creates a distinct entry so one check cannot poison another.
export function checkCacheKey(widgetId, base, record) {
    const identity = JSON.stringify([
        prometheusBase(base), record?.label ?? '', record?.query ?? '',
        record?.unit ?? '', record?.warn ?? null, record?.critical ?? null,
    ]);
    return `prometheus:${widgetId}:${checksum(identity).slice(0, 16)}`;
}

export function alertsCacheKey(widgetId, base) {
    return `prometheus:alerts:${widgetId}:${checksum(prometheusBase(base)).slice(0, 12)}`;
}

// Used by online.js to pin redirects to the configured server.
export function serverHost(base) {
    const root = prometheusBase(base);
    return root ? hostOf(root) : '';
}

// -- View model ------------------------------------------------------------

function agoText(seconds) {
    const value = Math.max(0, Math.floor(seconds));
    if (value < 90)
        return 'just now';
    if (value < 3600)
        return `${Math.floor(value / 60)} min ago`;
    if (value < 86400)
        return `${Math.floor(value / 3600)} h ago`;
    return `${Math.floor(value / 86400)} d ago`;
}

// Value colours: green OK, amber warning/no-data/stale, red critical and
// every failure. A loading row stays neutral. The state is always spelled
// out in the row text too, so colour is never the only signal.
function toneFor(state, stale = false) {
    if (state === 'loading')
        return undefined;
    if (state === 'ok')
        return stale ? 'warn' : 'good';
    if (state === 'warning' || state === 'no-data')
        return 'warn';
    return 'bad';
}

export const FAILURES = [
    'invalid-address', 'auth', 'unreachable', 'offline', 'timeout', 'bad-query', 'bad-reply', 'blocked',
    'rate-limited', 'not-found',
];

export function dashboardLink(value) {
    const url = typeof value === 'string' ? value.trim() : '';
    return isHttpUrl(url) ? url : '';
}

// A check's own link (for example its Grafana panel) wins; otherwise the
// Prometheus graph for that check's query. The card-wide Grafana dashboard
// is the headline/card click target, not every row's.
export function checkLink(base, query, link = '') {
    return dashboardLink(link) || graphUrl(base, query);
}

// A stale row (last good value reused while Prometheus is failing) is never
// OK for the card as a whole: its `state` is the failure, except that a
// previously critical value stays critical. Past `stale_until` the old value
// is dropped and only the failure is shown. Exported for the Plex server load
// card, which shows the same rows for its optional host metrics.
export function checkRow(check, record, base, nowSeconds) {
    const expired = check.stale && typeof check.stale_until === 'number' &&
        nowSeconds > check.stale_until;
    if (expired) {
        check = {
            error: check.last_error ?? 'unreachable', last_success: check.last_success ?? null,
            label: check.label, query: check.query, unit: check.unit, history: check.history,
        };
    }
    const state = check.error ?? check.state ?? 'no-data';
    const label = check.label ?? record.label ?? 'Check';
    const history = (Array.isArray(check.history) ? check.history : [])
        .filter(value => typeof value === 'number' && Number.isFinite(value));
    const parts = [stateLabel(state)];
    if (check.series > 1)
        parts.push(`${check.series} series`);
    if (check.stale)
        parts.push(`stale (${stateLabel(check.last_error)})`);
    if (state !== 'loading') {
        parts.push(check.last_success
            ? `last ok ${agoText(nowSeconds - check.last_success)}`
            : 'never succeeded');
    }
    const message = check.error && check.message ? clean(check.message, 160) : '';
    if (message)
        parts.push(message);
    let value;
    if (check.error || state === 'loading')
        value = stateLabel(state);
    else if (state === 'no-data' || typeof check.value !== 'number')
        value = 'No data';
    else
        value = formatValue(check.value, check.unit ?? record.unit);
    return {
        label,
        value,
        detail: parts.join(' · '),
        link: checkLink(base, record.query ?? check.query, record.link),
        state: check.stale && state !== 'critical' ? check.last_error ?? 'unreachable' : state,
        valueState: state,
        stale: Boolean(check.stale),
        tone: toneFor(state, check.stale),
        history,
        sparkline: sparklineText(history),
        lastSuccess: check.last_success ?? null,
        error: message,
    };
}

function alertsRow(alerts, base) {
    const link = `${base}/alerts`;
    if (alerts.loading) {
        return {label: 'Alerts', value: stateLabel('loading'), detail: 'Prometheus alerts',
            link, state: 'loading', tone: undefined, history: [], firing: 0};
    }
    if (alerts.error) {
        return {label: 'Alerts', value: stateLabel(alerts.error),
            detail: 'Prometheus alerts could not be read', link, state: alerts.error,
            tone: 'bad', history: [], firing: 0};
    }
    const firing = alerts.firing ?? 0;
    const pending = alerts.pending ?? 0;
    const names = (alerts.alerts ?? []).filter(alert => alert.state === 'firing')
        .map(alert => alert.name);
    const unique = [...new Set(names)].slice(0, 3);
    const parts = [];
    if (pending)
        parts.push(`${pending} pending`);
    if (unique.length)
        parts.push(unique.join(', '));
    return {
        label: 'Alerts',
        value: `${firing} firing`,
        detail: parts.join(' · ') || 'No active alerts',
        link,
        state: firing ? 'critical' : pending ? 'warning' : 'ok',
        tone: firing ? 'bad' : pending ? 'warn' : 'good',
        history: [],
        firing,
    };
}

function grafanaRow(grafana, dashboard, cardLink) {
    if (grafana.invalid) {
        return {
            label: 'Grafana',
            value: stateLabel('invalid-address'),
            detail: 'Remove any user name, password, query, or # part from the address',
            link: dashboard || cardLink,
            state: 'invalid-address',
            tone: 'bad',
            history: [],
            firing: 0,
        };
    }
    const health = grafana.health;
    let state = 'ok';
    if (!health || health.loading)
        state = 'loading';
    else if (health.error)
        state = health.error;
    else if (health.database && health.database !== 'ok')
        state = 'critical';
    const parts = [];
    if (health?.database)
        parts.push(`database ${health.database}`);
    const alerts = grafana.alerts;
    let firing = 0;
    if (alerts?.error) {
        parts.push(`alerts ${stateLabel(alerts.error)}`);
    } else if (typeof alerts?.firing === 'number') {
        firing = alerts.firing;
        parts.push(`${firing} firing`);
        if (alerts.pending)
            parts.push(`${alerts.pending} pending`);
    }
    if (state === 'ok' && firing)
        state = 'critical';
    let value;
    if (state === 'loading' || FAILURES.includes(state))
        value = stateLabel(state);
    else if (health.database && health.database !== 'ok')
        value = 'DB failing';
    else
        value = firing ? `${firing} firing` : health.version || 'OK';
    return {
        label: 'Grafana',
        value,
        detail: parts.join(' · ') || 'Health',
        link: dashboard || grafana.dashboards || grafana.base || cardLink,
        state,
        tone: toneFor(state, false),
        history: [],
        firing,
    };
}

// Builds the monitoring card. `data` is assembled by online.js: per-check
// results (each with its own history), optional Prometheus alerts, and
// optional Grafana health/alerts. A check's failure never removes another
// check's row.
export function prometheusModel(options, data, now = new Date()) {
    const base = prometheusBase(options?.url);
    const configured = parseRecords(options?.checks, parseCheckRecord).slice(0, MAX_CHECKS);
    // Normalized configs carry rejected lines in recordErrors; direct callers
    // (previews, tests) may pass raw lines, so count unparsable ones too.
    const lines = Array.isArray(options?.checks) ? options.checks : [];
    const invalid = recordErrors(options, 'checks').length ||
        lines.filter(line => parseCheckRecord(line) === null).length;
    const dashboard = dashboardLink(options?.grafana_dashboard);
    const cardLink = dashboard || (base ? `${base}/graph` : null);
    if (!base) {
        const entered = typeof options?.url === 'string' && options.url.trim() !== '';
        return entered ? {
            layout: 'big',
            value: stateLabel('invalid-address'),
            primary: 'Remove any user name, password, query, or # part from the ' +
                'Prometheus address',
        } : {
            layout: 'big',
            value: 'Add Prometheus',
            primary: 'Enter your Prometheus server address in Widgetry',
        };
    }
    if (!configured.length) {
        return {
            layout: 'big',
            value: 'No checks',
            primary: invalid
                ? `${invalid} check line${invalid === 1 ? ' is' : 's are'} invalid; fix them in Widgetry`
                : 'Add PromQL checks in Widgetry',
            link: cardLink,
        };
    }
    const nowSeconds = now.getTime() / 1000;
    // Before online.js has data (previews, first paint) every check loads.
    const checks = configured.map((record, index) => {
        const check = Array.isArray(data?.checks) ? data.checks[index] : null;
        return check && typeof check === 'object'
            ? check : {...record, state: 'loading', last_success: null, history: []};
    });
    const rows = checks.map((check, index) =>
        checkRow(check, configured[index], base, nowSeconds));
    const checkStates = rows.map(row => row.state);
    const staleCount = rows.filter(row => row.stale).length;

    let firing = 0;
    if (data?.alerts) {
        const row = alertsRow(data.alerts, base);
        firing += row.firing;
        rows.push(row);
    }
    let grafanaState = null;
    if (data?.grafana) {
        const row = grafanaRow(data.grafana, dashboard, cardLink);
        firing += row.firing;
        grafanaState = row.state;
        rows.push(row);
    }

    const failed = checkStates.find(state => FAILURES.includes(state));
    let overall = 'ok';
    if (checkStates.includes('critical'))
        overall = 'critical';
    else if (failed)
        overall = failed;
    else if (checkStates.includes('warning'))
        overall = 'warning';
    else if (checkStates.includes('loading'))
        overall = 'loading';
    else if (checkStates.every(state => state === 'no-data'))
        overall = 'no-data';
    const counts = [];
    for (const state of ['ok', 'warning', 'critical', 'no-data', ...FAILURES]) {
        const count = rows.slice(0, checks.length)
            .filter(row => !row.stale && row.state === state).length;
        if (count)
            counts.push(`${count} ${stateLabel(state).toLowerCase()}`);
    }
    if (staleCount)
        counts.push(`${staleCount} stale`);
    const detail = [counts.join(', ') ||
        `${checks.length} check${checks.length === 1 ? '' : 's'}`];
    if (firing)
        detail.push(`${firing} alert${firing === 1 ? '' : 's'} firing`);
    if (grafanaState && grafanaState !== 'ok' && grafanaState !== 'loading')
        detail.push(`Grafana ${stateLabel(grafanaState).toLowerCase()}`);
    if (invalid)
        detail.push(`${invalid} invalid line${invalid === 1 ? '' : 's'}`);
    return {
        layout: 'list',
        rows,
        empty: 'No checks',
        link: cardLink,
        headline: stateLabel(overall),
        headlineDetail: detail.join(' · '),
        headlineGood: overall === 'ok' && !firing && !staleCount,
        state: overall,
        firing,
    };
}

export {redactUrl};