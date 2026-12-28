// Plex server load: streams, direct play vs transcode, and bandwidth from the
// Plex or Tautulli session APIs (lib/sessions.js), plus optional host
// CPU/RAM/GPU checks from Prometheus (lib/prometheus.js).
//
// Plex does not expose host utilization, so host rows exist only when the user
// configures a Prometheus address and PromQL checks. The Plex rows and the
// host rows are independent: a Prometheus failure never hides the Plex
// numbers, and a Plex failure never hides the host checks. Short histories
// come from online.js's in-memory SeriesStore and are never persisted.

import {
    FAILURES, MAX_CHECKS, STALE_MAX_AGE, checkRow, dashboardLink, prometheusBase, stateLabel,
} from './prometheus.js';
import {parseCheckRecord, parseRecords, recordErrors} from './records.js';
import {sparklineText} from './series.js';
import {providerFor, serverBase, sessionProblem} from './sessions.js';

// The editor offers only these sources; a hand-edited Jellyfin/Emby value
// falls back to Plex because neither reports stream bandwidth.
export const LOAD_PROVIDERS = ['plex', 'tautulli'];
export const MAX_LOAD_CHECKS = MAX_CHECKS;

export function loadProvider(id) {
    return LOAD_PROVIDERS.includes(id) ? id : 'plex';
}

const count = value => (Number.isInteger(value) && value >= 0 ? value : null);
const finite = value => (typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value : null);

function sumOf(sessions, pick) {
    let total = null;
    for (const session of sessions) {
        const value = finite(pick(session));
        if (value !== null)
            total = (total ?? 0) + value;
    }
    return total;
}

// Normalized load numbers from one sessions result. Tautulli's server-wide
// totals win when present (they count every stream, not only the parsed
// ones); otherwise everything is derived from the session list. Bandwidth is
// kilobits per second, or null when no session reports it. An idle server
// has 0 bandwidth, not "unknown".
export function loadSummary(data) {
    const sessions = Array.isArray(data?.sessions) ? data.sessions : [];
    const totals = data?.totals && typeof data.totals === 'object' ? data.totals : {};
    const decided = decision => sessions.filter(session => session?.decision === decision).length;
    let streams = sessions.length;
    if (count(totals.streams) !== null && totals.streams > streams)
        streams = totals.streams;
    let directPlay = decided('direct-play');
    let directStream = decided('direct-stream');
    let transcode = decided('transcode');
    if (count(totals.direct_play) !== null && count(totals.direct_stream) !== null &&
            count(totals.transcode) !== null) {
        directPlay = totals.direct_play;
        directStream = totals.direct_stream;
        transcode = totals.transcode;
        streams = Math.max(streams, directPlay + directStream + transcode);
    }
    const unknown = Math.max(0, streams - directPlay - directStream - transcode);
    const hardware = Math.min(transcode, sessions.filter(session =>
        session?.decision === 'transcode' && session.hardware === true).length);
    const serverTotal = finite(totals.bandwidth);
    let bandwidth = serverTotal ?? sumOf(sessions, session => session?.bandwidth);
    // Summed from sessions: if only some report bandwidth (or more streams
    // exist than were parsed), the sum is a lower bound and is marked partial.
    const reporting = sessions.filter(session => finite(session?.bandwidth) !== null).length;
    let partial = serverTotal === null && bandwidth !== null && reporting < streams;
    let lan = finite(totals.lan_bandwidth) ??
        sumOf(sessions.filter(session => session?.location === 'lan'), session => session.bandwidth);
    let wan = finite(totals.wan_bandwidth) ??
        sumOf(sessions.filter(session => session?.location === 'wan'), session => session.bandwidth);
    if (streams === 0) {
        bandwidth ??= 0;
        partial = false;
        lan = null;
        wan = null;
    }
    return {
        streams,
        directPlay,
        directStream,
        transcode,
        unknown,
        hardware,
        bandwidth,
        partial,
        reporting,
        lan,
        wan,
        playing: sessions.filter(session => session?.state === 'playing').length,
        paused: sessions.filter(session => session?.state === 'paused').length,
    };
}

function scaled(value, units) {
    let index = 0;
    let amount = value;
    for (;;) {
        const digits = amount >= 100 || index === 0 ? 0 : 1;
        const text = amount.toFixed(digits);
        if (Number(text) < 1000 || index === units.length - 1)
            return `${text.replace(/\.0$/, '')} ${units[index]}`;
        amount /= 1000;
        index++;
    }
}

// Network bandwidth in decimal (SI) bits per second, from Plex's kbps.
export function formatBandwidth(kbps) {
    if (typeof kbps !== 'number' || !Number.isFinite(kbps) || kbps < 0)
        return '–';
    return scaled(kbps, ['kbps', 'Mbps', 'Gbps', 'Tbps']);
}

// Plex load limits are always higher-is-worse: unlike a Prometheus check, a
// critical limit below the warning limit never means "low is bad" (that would
// make an idle server critical). A 0 limit is off. Returns ok/warning/critical.
export function limitState(value, warn, critical) {
    if (typeof value !== 'number' || !Number.isFinite(value))
        return 'ok';
    const on = limit => typeof limit === 'number' && Number.isFinite(limit) && limit > 0;
    if (on(critical) && value >= critical)
        return 'critical';
    if (on(warn) && value >= warn)
        return 'warning';
    return 'ok';
}

const TONES = {ok: undefined, warning: 'warn', critical: 'bad'};
const SEVERITY = {ok: 0, warning: 1, critical: 2};

function history(values) {
    return (Array.isArray(values) ? values : [])
        .filter(value => typeof value === 'number' && Number.isFinite(value));
}

function plural(value, word) {
    return `${value} ${word}${value === 1 ? '' : 's'}`;
}

// The Plex half of the card: rows plus a summary for the headline.
function plexRows(options, plex, histories, provider, link, nowSeconds) {
    if (plex === null || plex === undefined) {
        return {
            rows: [{label: 'Streams', value: stateLabel('loading'),
                detail: `Connecting to ${provider.name}…`, link, state: 'loading', history: []}],
            state: 'loading',
        };
    }
    let data = plex;
    // _staleSessions keeps the last good list without a time limit; past the
    // shared stale window the failure itself is shown instead.
    if (data.stale && typeof data.updated_at === 'number' &&
            nowSeconds - data.updated_at > STALE_MAX_AGE)
        data = {error: data.last_error ?? 'unreachable'};
    if (data.error) {
        const problem = sessionProblem(data.error, provider, link);
        return {
            rows: [{
                label: provider.name,
                value: problem.value,
                detail: problem.primary,
                link,
                state: data.error,
                tone: data.error === 'no-token' ? 'warn' : 'bad',
                history: [],
            }],
            state: data.error,
            headline: problem.value,
        };
    }
    const summary = loadSummary(data);
    const staleNote = data.stale
        ? `stale (${stateLabel(data.last_error ?? 'unreachable')})` : '';
    const withStale = text => [text, staleNote].filter(Boolean).join(' · ');
    const streamHistory = history(histories?.streams);
    const transcodeHistory = history(histories?.transcodes);
    const bandwidthHistory = history(histories?.bandwidth);
    const transcodeState = limitState(summary.transcode,
        options?.transcode_warn, options?.transcode_critical);
    const mbps = summary.bandwidth === null ? null : summary.bandwidth / 1000;
    const bandwidthState = mbps === null ? 'ok'
        : limitState(mbps, options?.bandwidth_warn, options?.bandwidth_critical);
    const rows = [];
    if (summary.streams === 0) {
        rows.push({
            label: 'Streams', value: 'Idle', detail: withStale('Nobody is watching'), link,
            state: 'ok', tone: data.stale ? 'warn' : undefined,
            history: streamHistory, sparkline: sparklineText(streamHistory),
        });
    } else {
        const states = [
            summary.playing ? `${summary.playing} playing` : '',
            summary.paused ? `${summary.paused} paused` : '',
            summary.unknown ? `${summary.unknown} unknown` : '',
        ].filter(Boolean).join(' · ');
        rows.push({
            label: 'Streams', value: String(summary.streams),
            detail: withStale(states || plural(summary.streams, 'stream')), link,
            state: 'ok', tone: data.stale ? 'warn' : undefined,
            history: streamHistory, sparkline: sparklineText(streamHistory),
        });
        // Direct play/stream and transcode are separate rows: direct is
        // green, transcoding is neutral until a threshold makes it amber or
        // red. The words differ too, so colour is never the only signal.
        const direct = summary.directPlay + summary.directStream;
        rows.push({
            label: 'Direct', value: String(direct),
            detail: `${summary.directPlay} direct play · ${summary.directStream} direct stream`,
            link, state: 'ok', tone: direct ? 'good' : undefined, history: [],
        });
        const software = summary.transcode - summary.hardware;
        const kinds = summary.transcode
            ? [summary.hardware ? `${summary.hardware} hardware` : '',
                software ? `${software} software` : ''].filter(Boolean).join(' · ')
            : 'None';
        rows.push({
            label: 'Transcoding', value: String(summary.transcode),
            detail: transcodeState === 'ok' ? kinds
                : `${kinds} · ${stateLabel(transcodeState).toLowerCase()}`,
            link, state: transcodeState, tone: TONES[transcodeState],
            history: transcodeHistory, sparkline: sparklineText(transcodeHistory),
        });
    }
    const split = [
        summary.lan !== null ? `LAN ${formatBandwidth(summary.lan)}` : '',
        summary.wan !== null ? `WAN ${formatBandwidth(summary.wan)}` : '',
    ].filter(Boolean).join(' · ');
    let bandwidthDetail;
    if (summary.bandwidth === null)
        bandwidthDetail = `Not reported by ${provider.name}`;
    else if (summary.streams === 0)
        bandwidthDetail = 'Idle';
    else
        bandwidthDetail = split || 'Total reported';
    if (summary.partial) {
        bandwidthDetail = `partial: ${summary.reporting} of ${plural(summary.streams, 'stream')} ` +
            `reporting${split ? ` · ${split}` : ''}`;
    }
    if (bandwidthState !== 'ok')
        bandwidthDetail += ` · ${stateLabel(bandwidthState).toLowerCase()}`;
    rows.push({
        label: 'Bandwidth',
        value: summary.partial
            ? `≥ ${formatBandwidth(summary.bandwidth)}` : formatBandwidth(summary.bandwidth),
        detail: withStale(bandwidthDetail), link,
        state: bandwidthState, tone: TONES[bandwidthState],
        history: bandwidthHistory, sparkline: sparklineText(bandwidthHistory),
    });
    const worst = SEVERITY[transcodeState] >= SEVERITY[bandwidthState]
        ? transcodeState : bandwidthState;
    return {
        rows,
        state: worst,
        summary,
        stale: Boolean(data.stale),
        headline: summary.streams ? String(summary.streams) : 'Idle',
    };
}

function hostMessageRow(value, detail, link, state, tone) {
    return {label: 'Host', value, detail, link, state, tone, history: []};
}

// The optional Prometheus half: nothing when unconfigured. Also used by the
// AI inference card for its optional GPU/host checks.
export function hostRows(options, data, nowSeconds) {
    const entered = typeof options?.prometheus_url === 'string' &&
        options.prometheus_url.trim() !== '';
    const base = prometheusBase(options?.prometheus_url);
    const dashboard = dashboardLink(options?.grafana_dashboard);
    if (!entered)
        return {rows: [], states: []};
    if (!base || data?.prometheus?.invalid) {
        return {
            rows: [hostMessageRow(stateLabel('invalid-address'),
                'Remove any user name, password, query, or # part from the Prometheus address',
                dashboard || null, 'invalid-address', 'bad')],
            states: ['invalid-address'],
        };
    }
    const configured = parseRecords(options?.checks, parseCheckRecord).slice(0, MAX_LOAD_CHECKS);
    const lines = Array.isArray(options?.checks) ? options.checks : [];
    const invalid = recordErrors(options, 'checks').length ||
        lines.filter(line => parseCheckRecord(line) === null).length;
    if (!configured.length) {
        return {
            rows: [hostMessageRow('No checks', invalid
                ? `${plural(invalid, 'check line')} invalid; fix them in Widgetry`
                : 'Add CPU, memory, or GPU PromQL checks in Widgetry',
            dashboard || `${base}/graph`, 'no-data', 'warn')],
            states: ['no-data'],
        };
    }
    const rows = configured.map((record, index) => {
        const result = Array.isArray(data?.checks) ? data.checks[index] : null;
        const check = result && typeof result === 'object'
            ? result : {...record, state: 'loading', last_success: null, history: []};
        // A check's own link wins, then the card's Grafana dashboard, then
        // the Prometheus graph for the query.
        return checkRow(check, {...record, link: record.link || dashboard}, base, nowSeconds);
    });
    return {rows, states: rows.map(row => row.state), invalid};
}

export function plexLoadModel(options, data, now = new Date()) {
    const provider = providerFor(loadProvider(options?.media_provider));
    const base = serverBase(options?.url);
    if (!base) {
        return {
            layout: 'big',
            value: 'Add your server',
            primary: `Enter your ${provider.name} address in Widgetry`,
        };
    }
    const link = data?.plex?.link || provider.activityUrl(base);
    const nowSeconds = now.getTime() / 1000;
    const plex = plexRows(options, data?.plex ?? null, data?.history, provider, link, nowSeconds);
    const host = hostRows(options, data, nowSeconds);
    const rows = [...plex.rows, ...host.rows];

    const hostFailure = host.states.find(state => FAILURES.includes(state));
    const hostCritical = host.states.includes('critical');
    const hostWarning = host.states.includes('warning');
    const hostStale = host.rows.filter(row => row.stale).length;
    const plexFailed = plex.state !== 'loading' && !(plex.state in SEVERITY);

    const detail = [];
    if (plex.summary) {
        const {summary} = plex;
        if (summary.streams)
            detail.push(`${summary.transcode} transcoding`);
        detail.push(summary.partial
            ? `≥ ${formatBandwidth(summary.bandwidth)}` : formatBandwidth(summary.bandwidth));
    } else if (plexFailed) {
        detail.push(`${provider.name} ${stateLabel(plex.state).toLowerCase()}`);
    }
    if (hostCritical)
        detail.push('host critical');
    else if (hostFailure)
        detail.push(`host ${stateLabel(hostFailure).toLowerCase()}`);
    else if (hostWarning)
        detail.push('host warning');
    if (plex.stale || hostStale)
        detail.push('stale');
    if (host.invalid)
        detail.push(`${plural(host.invalid, 'invalid line')}`);

    let state = plex.state;
    if (!plexFailed && state !== 'loading') {
        if (hostCritical || state === 'critical')
            state = 'critical';
        else if (hostFailure)
            state = hostFailure;
        else if (hostWarning || state === 'warning')
            state = 'warning';
    }
    return {
        layout: 'list',
        rows,
        empty: 'Nobody is watching',
        link,
        headline: plex.headline ?? stateLabel('loading'),
        headlineDetail: detail.join(' · '),
        headlineGood: state === 'ok' && !plex.stale && !hostStale,
        state,
    };
}
