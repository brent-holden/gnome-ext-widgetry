// Small read-only Grafana client for the monitoring card.
//
// Health is available from /api/health on most installations. Alert rules and
// Alertmanager state are read from the modern Alertmanager-compatible
// endpoint where the token's permissions allow it; a 401/403 is reported as
// "auth" data and never breaks the Prometheus checks. The token is sent only
// in the Authorization header to the configured Grafana host.

import GLib from 'gi://GLib';

import {redactUrl} from './http.js';
import {serviceBase} from './prometheus.js';
import {hostOf} from './sources.js';

export const GRAFANA_SECRET_NAME = 'grafana_token';
export const MAX_GRAFANA_ALERTS = 50;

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

// Same rules as the Prometheus address: an explicit http(s) base, with no
// credentials, query, or fragment.
export function grafanaBase(url) {
    return serviceBase(url);
}

export function healthUrl(base) {
    const root = grafanaBase(base);
    return root ? `${root}/api/health` : '';
}

// Grafana 8+ exposes its Alertmanager-compatible API here. Legacy dashboard
// alerts are still recognized by parseAlerts when an older server answers.
export function alertsUrl(base) {
    const root = grafanaBase(base);
    return root
        ? `${root}/api/alertmanager/grafana/api/v2/alerts?active=true&silenced=false&inhibited=false`
        : '';
}

export function dashboardsUrl(base) {
    const root = grafanaBase(base);
    return root ? `${root}/dashboards` : '';
}

function request(url, token) {
    const headers = {Accept: 'application/json'};
    if (token)
        headers.Authorization = `Bearer ${token}`;
    return {
        url,
        method: 'GET',
        headers,
        body: null,
        diagnostic: redactUrl(url, token ? [token] : []),
    };
}

export function healthRequest(base, token = '') {
    return request(healthUrl(base), token);
}

export function alertsRequest(base, token = '') {
    return request(alertsUrl(base), token);
}

export function parseHealth(payload) {
    const data = decodedValue(payload);
    if (!data || typeof data !== 'object' || Array.isArray(data))
        return null;
    const message = clean(data.message ?? data.error, 300);
    if (data.error || data.message) {
        if (/unauthori[sz]ed|forbidden|permission|token|api key/i.test(message))
            return {error: 'auth', message};
    }
    if (typeof data.database !== 'string' && typeof data.version !== 'string')
        return null;
    return {
        version: clean(data.version, 40),
        database: clean(data.database, 40),
        commit: clean(data.commit, 80),
    };
}

function normalizeAlert(item) {
    const labels = item.labels && typeof item.labels === 'object' && !Array.isArray(item.labels)
        ? item.labels : {};
    const annotations = item.annotations && typeof item.annotations === 'object' &&
        !Array.isArray(item.annotations) ? item.annotations : {};
    const status = item.status && typeof item.status === 'object' && !Array.isArray(item.status)
        ? item.status : {};
    // Alertmanager v2: active / unprocessed / suppressed. Legacy dashboard
    // alerts: alerting / pending / ok / paused / no_data.
    let state = clean(status.state ?? item.state ?? item.newState, 30).toLowerCase();
    if (!state)
        state = 'active';
    const firing = state === 'active' || state === 'alerting' || state === 'firing';
    const pending = !firing && (state === 'pending' || state === 'unprocessed');
    const name = clean(labels.alertname ?? item.name ?? item.ruleName, 120) || 'Alert';
    return {
        name,
        state: firing ? 'firing' : pending ? 'pending' : state,
        severity: clean(labels.severity, 40),
        summary: clean(annotations.summary ?? annotations.description ?? item.message, 300),
        url: clean(item.url ?? item.generatorURL ?? item.DashboardURL, 500),
        activeAt: clean(item.startsAt ?? item.newStateDate ?? item.activeAt, 80),
        labels,
        firing,
        pending,
    };
}

// Accepts both the modern Alertmanager array and the legacy /api/alerts
// array. Returns null for an unrecognized payload, {error: 'auth'} for an
// auth-shaped message, and {error: 'bad-reply'} for any other error object.
export function parseAlerts(payload) {
    const data = decodedValue(payload);
    if (Array.isArray(data)) {
        const alerts = data.slice(0, MAX_GRAFANA_ALERTS)
            .filter(item => item && typeof item === 'object' && !Array.isArray(item))
            .map(normalizeAlert);
        return {
            alerts,
            firing: alerts.filter(alert => alert.firing).length,
            pending: alerts.filter(alert => alert.pending).length,
        };
    }
    if (data && typeof data === 'object') {
        const message = clean(data.message ?? data.error, 300);
        if (/unauthori[sz]ed|forbidden|permission|token|api key|invalid.*key/i.test(message))
            return {error: 'auth', message};
        if (Array.isArray(data.alerts))
            return parseAlerts(data.alerts);
        if (message)
            return {error: 'bad-reply', message};
        return null;
    }
    return null;
}

function checksum(value) {
    return GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, String(value), -1);
}

export function secretFingerprint(secret) {
    return secret ? checksum(secret).slice(0, 12) : '-';
}

export function grafanaCacheKey(kind, widgetId, base, token = '') {
    return `grafana:${kind}:${widgetId}:${checksum(grafanaBase(base)).slice(0, 12)}:` +
        secretFingerprint(token);
}

export function serverHost(base) {
    const root = grafanaBase(base);
    return root ? hostOf(root) : '';
}

export {redactUrl};