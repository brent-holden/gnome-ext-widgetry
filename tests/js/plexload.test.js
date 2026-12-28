// Plex server load card: phase 8a review regressions.
//
// B1: transcode and bandwidth limits are always higher-is-worse, even when
//     the user enters critical below warning; an idle server is never critical.
// N1: no Prometheus query is made when the Plex address is empty.
// N3: a bandwidth total summed from only some sessions is marked partial.
//
// The phase 8a test pass adds fixture, parser, formatting, model-state,
// history, failure-isolation, stale-expiry, and secret-handling coverage below.

import GLib from 'gi://GLib';

import {newWidget} from '../../gnome-extension/lib/config.js';
import {Online} from '../../gnome-extension/lib/online.js';
import {
    formatBandwidth, limitState, loadProvider, loadSummary, plexLoadModel,
} from '../../gnome-extension/lib/plexload.js';
import {STALE_MAX_AGE} from '../../gnome-extension/lib/prometheus.js';
import {
    parsePlexSessions, parseTautulliActivity,
} from '../../gnome-extension/lib/sessions.js';
import {assert, assertEqual, describe, it} from './harness.js';
import {sleep, withEnv} from './helpers.js';

const fixture = name => new TextDecoder().decode(GLib.file_get_contents(
    `tests/fixtures/services/plexload/${name}`)[1]);
const configs = JSON.parse(fixture('configs.json'));
const NOW = new Date(1798329600 * 1000);
const plexData = name => ({...parsePlexSessions(fixture(name)), updated_at: NOW.getTime() / 1000});

describe('plex_load limits are higher-is-worse (B1)', () => {
    it('limitState never treats a swapped pair as low-is-bad', () => {
        // warn 4, critical 2: swapped. Low values must stay OK.
        assertEqual(limitState(0, 4, 2), 'ok');
        assertEqual(limitState(1, 4, 2), 'ok');
        assertEqual(limitState(2, 4, 2), 'critical');
        assertEqual(limitState(5, 4, 2), 'critical');
        // Normal pair and off (0) limits.
        assertEqual(limitState(0, 2, 4), 'ok');
        assertEqual(limitState(2, 2, 4), 'warning');
        assertEqual(limitState(4, 2, 4), 'critical');
        assertEqual(limitState(100, 0, 0), 'ok');
        assertEqual(limitState(3, 0, 3), 'critical');
        assertEqual(limitState(3, 3, 0), 'warning');
        assertEqual(limitState(null, 2, 4), 'ok');
    });

    it('keeps an idle server OK with swapped transcode and bandwidth limits', () => {
        const options = {
            ...configs['plex-only'],
            transcode_warn: 4, transcode_critical: 2,
            bandwidth_warn: 50, bandwidth_critical: 10,
        };
        const model = plexLoadModel(options, {plex: plexData('plex-idle.json')}, NOW);
        assertEqual(model.state, 'ok');
        assertEqual(model.headlineGood, true);
        assert(model.rows.every(row => row.tone !== 'bad' && row.tone !== 'warn'),
            JSON.stringify(model.rows));
    });

    it('flags real load against a swapped pair as critical', () => {
        const options = {
            ...configs['plex-only'],
            transcode_warn: 4, transcode_critical: 2,
            bandwidth_warn: 50, bandwidth_critical: 10,
        };
        const model = plexLoadModel(options, {plex: plexData('plex-mixed.json')}, NOW);
        const transcoding = model.rows.find(row => row.label === 'Transcoding');
        const bandwidth = model.rows.find(row => row.label === 'Bandwidth');
        assertEqual(transcoding.state, 'critical');
        assertEqual(bandwidth.state, 'critical');
        assertEqual(model.state, 'critical');
    });
});

describe('plex_load partial bandwidth (N3)', () => {
    it('marks a sum over only some reporting sessions as partial', () => {
        const mixed = JSON.parse(fixture('plex-mixed.json'));
        delete mixed.MediaContainer.Metadata[1].Session.bandwidth;
        const data = {...parsePlexSessions(JSON.stringify(mixed)), updated_at: NOW.getTime() / 1000};
        const summary = loadSummary(data);
        assertEqual(summary.partial, true);
        assertEqual(summary.reporting, 3);
        assertEqual(summary.bandwidth, 26200);
        const model = plexLoadModel(configs['plex-only'], {plex: data}, NOW);
        const row = model.rows.find(item => item.label === 'Bandwidth');
        assert(row.value.startsWith('≥'), row.value);
        assert(row.detail.includes('partial: 3 of 4 streams reporting'), row.detail);
        assert(model.headlineDetail.includes('≥'), model.headlineDetail);
    });

    it('does not mark complete, idle, or Tautulli-total bandwidth as partial', () => {
        assertEqual(loadSummary(plexData('plex-mixed.json')).partial, false);
        assertEqual(loadSummary(plexData('plex-idle.json')).partial, false);
        assertEqual(loadSummary(plexData('plex-no-bandwidth.json')).partial, false);
        assertEqual(loadSummary({
            sessions: [{decision: 'direct-play', bandwidth: null}],
            totals: {bandwidth: 5000},
        }).partial, false);
    });
});

describe('plex_load without a Plex address (N1)', () => {
    it('makes no Prometheus request and returns no host checks', async () => {
        const urls = [];
        const online = new Online(() => {}, {
            fetch: url => {
                urls.push(url);
                return Promise.resolve([null, null]);
            },
            secret: () => 'token',
        });
        const widget = newWidget('plex_load');
        widget.options = {...configs['plex-prometheus'], url: ''};
        const data = online.data(widget);
        await sleep(30);
        online.data(widget);
        assertEqual(urls.length, 0, JSON.stringify(urls));
        assertEqual(data.checks.length, 0);
        assertEqual(data.prometheus, null);
        online.destroy();
    });
});

// -- Phase 8a test pass ------------------------------------------------------

const FIXTURE_DIR = 'tests/fixtures/services/plexload';
const tautulliData = name => ({
    ...parseTautulliActivity(fixture(name)), updated_at: NOW.getTime() / 1000,
});
const PROM = name => new TextDecoder().decode(GLib.file_get_contents(
    `${FIXTURE_DIR}/${name}`)[1]);
const PLEX_TOKEN = 'plex-tok-3f9a1c77e2';
const TAUTULLI_KEY = 'tautulli-key-8b2d44aa10';
const rowOf = (model, label) => model.rows.find(row => row.label === label);

async function withoutHostOverrides(body) {
    await withEnv('WIDGETRY_WEATHER_OFFLINE', null, async () => {
        await withEnv('WIDGETRY_NO_HOST_ACCESS', null, body);
    });
}

async function waitFor(predicate, timeout = 2000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        if (predicate())
            return true;
        await sleep(10);
    }
    return Boolean(predicate());
}

function loadWidget(config, extra = {}) {
    const widget = newWidget('plex_load');
    widget.options = {...widget.options, ...configs[config], ...extra};
    return widget;
}

// Routes by host: Plex/Tautulli on 32400/8181, Prometheus on 9091.
function router(replies) {
    const calls = [];
    const fetch = (url, request = {}) => {
        calls.push({url, options: request});
        const route = url.includes(':9091') ? 'prometheus' : 'plex';
        const reply = replies[route];
        return Promise.resolve(typeof reply === 'function' ? reply(url, request) : reply);
    };
    return {fetch, calls};
}

describe('plex_load fixtures', () => {
    it('lists every fixture file in the manifest, and nothing missing', () => {
        const manifest = JSON.parse(fixture('manifest.json'));
        const listed = Object.keys(manifest.files).sort();
        const dir = GLib.Dir.open(FIXTURE_DIR, 0);
        const present = [];
        for (let name = dir.read_name(); name !== null; name = dir.read_name()) {
            if (name !== 'manifest.json')
                present.push(name);
        }
        dir.close();
        assertEqual(present.sort(), listed);
        for (const name of present)
            JSON.parse(fixture(name));
    });

    it('contains no tokens, API keys, or credentials apart from the refused-address case', () => {
        const dir = GLib.Dir.open(FIXTURE_DIR, 0);
        for (let name = dir.read_name(); name !== null; name = dir.read_name()) {
            const text = fixture(name);
            assert(!/X-Plex-Token|apikey=|"token"\s*:|"api_key"\s*:/i.test(text), name);
            if (name !== 'configs.json')
                assert(!/:\/\/[^/\s"]*@/.test(text), name);
        }
        dir.close();
        // The only credential-bearing URL is the deliberately refused one.
        const withCredentials = Object.entries(configs)
            .filter(([, value]) => /:\/\/[^/\s"]*@/.test(JSON.stringify(value)))
            .map(([key]) => key);
        assertEqual(withCredentials, ['plex-prometheus-invalid']);
    });
});

describe('plex_load session fields', () => {
    it('parses Plex bandwidth, location, and hardware transcodes', () => {
        const {sessions} = parsePlexSessions(fixture('plex-mixed.json'));
        assertEqual(sessions.map(item => item.decision),
            ['direct-play', 'direct-stream', 'transcode', 'transcode']);
        assertEqual(sessions.map(item => item.bandwidth), [8200, 4100, 12000, 6000]);
        assertEqual(sessions.map(item => item.location), ['lan', 'lan', 'wan', 'wan']);
        // Requested-but-unused hardware is software transcoding.
        assertEqual(sessions.map(item => item.hardware), [false, false, true, false]);
    });

    it('reports missing bandwidth as unknown, not zero', () => {
        const {sessions} = parsePlexSessions(fixture('plex-no-bandwidth.json'));
        assertEqual(sessions.length, 1);
        assertEqual(sessions[0].bandwidth, null);
    });

    it('rejects negative bandwidth, unknown locations, and non-object transcode sessions', () => {
        const payload = JSON.stringify({MediaContainer: {size: 1, Metadata: [{
            sessionKey: '1', type: 'movie', title: 'X', Player: {state: 'playing'},
            Session: {bandwidth: -5, location: 'cellular'},
            Media: [{Part: [{decision: 'transcode'}]}],
            TranscodeSession: ['vaapi'],
        }]}});
        const [session] = parsePlexSessions(payload).sessions;
        assertEqual(session.bandwidth, null);
        assertEqual(session.location, '');
        assertEqual(session.hardware, false);
        const hwDecodeOnly = JSON.stringify({MediaContainer: {size: 1, Metadata: [{
            sessionKey: '2', type: 'movie', title: 'Y', Player: {state: 'playing'},
            Session: {bandwidth: '7000', location: 'WAN'},
            Media: [{Part: [{decision: 'transcode'}]}],
            TranscodeSession: {transcodeHwDecoding: 'nvdec'},
        }]}});
        const [decoded] = parsePlexSessions(hwDecodeOnly).sessions;
        assertEqual(decoded.bandwidth, 7000);
        assertEqual(decoded.location, 'wan');
        assertEqual(decoded.hardware, true);
    });

    it('parses Tautulli per-session fields and server-wide totals', () => {
        const parsed = parseTautulliActivity(fixture('tautulli-load.json'));
        assertEqual(parsed.stream_count, 3);
        assertEqual(parsed.totals, {
            streams: 3, direct_play: 1, direct_stream: 1, transcode: 1,
            bandwidth: 24300, lan_bandwidth: 12300, wan_bandwidth: 12000,
        });
        assertEqual(parsed.sessions.map(item => item.bandwidth), [8200, 4100, 12000]);
        assertEqual(parsed.sessions.map(item => item.location), ['lan', 'lan', 'wan']);
        assertEqual(parsed.sessions.map(item => item.hardware), [false, false, true]);
    });

    it('parses idle Tautulli totals as zeros and absent totals as null', () => {
        assertEqual(parseTautulliActivity(fixture('tautulli-idle.json')).totals, {
            streams: 0, direct_play: 0, direct_stream: 0, transcode: 0,
            bandwidth: 0, lan_bandwidth: 0, wan_bandwidth: 0,
        });
        const bare = parseTautulliActivity(JSON.stringify(
            {response: {result: 'success', data: {sessions: []}}}));
        assertEqual(bare.totals, {
            streams: null, direct_play: null, direct_stream: null, transcode: null,
            bandwidth: null, lan_bandwidth: null, wan_bandwidth: null,
        });
        assertEqual(bare.stream_count, 0);
    });

    it('treats a Tautulli bad key as an auth failure', () => {
        assertEqual(parseTautulliActivity(fixture('tautulli-bad-key.json')), {error: 'auth'});
    });
});

describe('plex_load formatBandwidth', () => {
    it('matches every vector in bandwidth-format.json', () => {
        for (const [kbps, expected] of JSON.parse(fixture('bandwidth-format.json')))
            assertEqual(formatBandwidth(kbps), expected, String(kbps));
    });

    it('shows a dash for non-numeric and non-finite input', () => {
        for (const value of [undefined, '1000', NaN, Infinity, -Infinity, {}])
            assertEqual(formatBandwidth(value), '–', String(value));
        assertEqual(formatBandwidth(1e12), '1000 Tbps');
    });
});

describe('plex_load summaries', () => {
    it('summarizes a direct-play/transcode mix', () => {
        const summary = loadSummary(plexData('plex-mixed.json'));
        assertEqual(summary, {
            streams: 4, directPlay: 1, directStream: 1, transcode: 2, unknown: 0,
            hardware: 1, bandwidth: 30300, partial: false, reporting: 4,
            lan: 12300, wan: 18000, playing: 3, paused: 1,
        });
    });

    it('summarizes direct-only, idle, and Tautulli totals', () => {
        const direct = loadSummary(plexData('plex-direct-only.json'));
        assertEqual([direct.streams, direct.directPlay, direct.transcode, direct.bandwidth],
            [2, 2, 0, 38500]);
        const idle = loadSummary(plexData('plex-idle.json'));
        assertEqual([idle.streams, idle.bandwidth, idle.lan, idle.wan], [0, 0, null, null]);
        const tautulli = loadSummary(tautulliData('tautulli-load.json'));
        assertEqual([tautulli.streams, tautulli.directPlay, tautulli.directStream,
            tautulli.transcode, tautulli.hardware, tautulli.bandwidth, tautulli.lan, tautulli.wan],
        [3, 1, 1, 1, 1, 24300, 12300, 12000]);
        const tautulliIdle = loadSummary(tautulliData('tautulli-idle.json'));
        assertEqual([tautulliIdle.streams, tautulliIdle.bandwidth], [0, 0]);
    });

    it('lets Tautulli totals count streams beyond the parsed sessions', () => {
        const summary = loadSummary({
            sessions: [{decision: 'transcode', hardware: true, bandwidth: 1000}],
            totals: {streams: 5, direct_play: 2, direct_stream: 1, transcode: 2, bandwidth: 9000},
        });
        assertEqual([summary.streams, summary.transcode, summary.hardware, summary.bandwidth,
            summary.unknown, summary.partial], [5, 2, 1, 9000, 0, false]);
    });

    it('falls back to Plex for providers that do not report bandwidth', () => {
        assertEqual(loadProvider('tautulli'), 'tautulli');
        assertEqual(loadProvider('jellyfin'), 'plex');
        assertEqual(loadProvider('emby'), 'plex');
        assertEqual(loadProvider(undefined), 'plex');
    });
});

describe('plex_load card states', () => {
    it('asks for a server address when none is set', () => {
        const model = plexLoadModel({...configs['plex-only'], url: ''}, null, NOW);
        assertEqual(model.layout, 'big');
        assertEqual(model.value, 'Add your server');
    });

    it('shows loading before the first reply, never a green headline', () => {
        const model = plexLoadModel(configs['plex-only'], {plex: null}, NOW);
        assertEqual(model.state, 'loading');
        assertEqual(model.headlineGood, false);
        assertEqual(model.rows.length, 1);
        assert(model.rows[0].detail.includes('Connecting to Plex'), model.rows[0].detail);
    });

    it('shows direct play and transcode as distinct rows', () => {
        const model = plexLoadModel(configs['plex-only'], {plex: plexData('plex-mixed.json')}, NOW);
        assertEqual(model.rows.map(row => row.label),
            ['Streams', 'Direct', 'Transcoding', 'Bandwidth']);
        assertEqual(rowOf(model, 'Streams').value, '4');
        assertEqual(rowOf(model, 'Direct').value, '2');
        assertEqual(rowOf(model, 'Direct').tone, 'good');
        assertEqual(rowOf(model, 'Direct').detail, '1 direct play · 1 direct stream');
        const transcoding = rowOf(model, 'Transcoding');
        assertEqual(transcoding.value, '2');
        // warn 2: the default thresholds flag two transcodes in words too.
        assertEqual(transcoding.state, 'warning');
        assertEqual(transcoding.tone, 'warn');
        assertEqual(transcoding.detail, '1 hardware · 1 software · warning');
        const bandwidth = rowOf(model, 'Bandwidth');
        assertEqual(bandwidth.value, '30.3 Mbps');
        assertEqual(bandwidth.detail, 'LAN 12.3 Mbps · WAN 18 Mbps');
        assertEqual(model.headline, '4');
        assertEqual(model.headlineDetail, '2 transcoding · 30.3 Mbps');
        assertEqual(model.state, 'warning');
        assertEqual(model.headlineGood, false);
        assertEqual(model.link, 'http://127.0.0.1:32400/web/index.html#!/activity');
    });

    it('shows an OK direct-only server and an idle server', () => {
        const direct = plexLoadModel(configs['plex-only'],
            {plex: plexData('plex-direct-only.json')}, NOW);
        assertEqual(rowOf(direct, 'Transcoding').detail, 'None');
        assertEqual(direct.state, 'ok');
        assertEqual(direct.headlineGood, true);
        const idle = plexLoadModel(configs['plex-only'], {plex: plexData('plex-idle.json')}, NOW);
        assertEqual(idle.rows.map(row => row.label), ['Streams', 'Bandwidth']);
        assertEqual(rowOf(idle, 'Streams').value, 'Idle');
        assertEqual(rowOf(idle, 'Bandwidth').value, '0 kbps');
        assertEqual(rowOf(idle, 'Bandwidth').detail, 'Idle');
        assertEqual(idle.headline, 'Idle');
        assertEqual(idle.headlineGood, true);
    });

    it('says bandwidth is not reported rather than zero', () => {
        const model = plexLoadModel(configs['plex-only'],
            {plex: plexData('plex-no-bandwidth.json')}, NOW);
        const row = rowOf(model, 'Bandwidth');
        assertEqual(row.value, '–');
        assertEqual(row.detail, 'Not reported by Plex');
    });

    it('applies Tautulli bandwidth thresholds in Mbps and links to Tautulli Home', () => {
        const model = plexLoadModel(configs['tautulli-only'],
            {plex: tautulliData('tautulli-load.json')}, NOW);
        const row = rowOf(model, 'Bandwidth');
        // 24.3 Mbps against warn 20 / critical 50.
        assertEqual(row.state, 'warning');
        assert(row.detail.endsWith('· warning'), row.detail);
        assertEqual(model.link, 'http://127.0.0.1:8181/home');
        assertEqual(row.link, 'http://127.0.0.1:8181/home');
    });

    it('shows auth and missing-token failures as non-green', () => {
        for (const [error, tone] of [['auth', 'bad'], ['no-token', 'warn'], ['unreachable', 'bad']]) {
            const model = plexLoadModel(configs['plex-only'], {plex: {error}}, NOW);
            assertEqual(model.rows.length, 1, error);
            assertEqual(model.rows[0].state, error);
            assertEqual(model.rows[0].tone, tone, error);
            assertEqual(model.state, error);
            assertEqual(model.headlineGood, false, error);
            assert(model.headlineDetail.startsWith('Plex '), model.headlineDetail);
        }
        const tautulli = plexLoadModel(configs['tautulli-only'], {plex: {error: 'no-token'}}, NOW);
        assert(tautulli.rows[0].value.includes('Tautulli API key'), tautulli.rows[0].value);
    });

    it('marks recent stale data and expires it after STALE_MAX_AGE', () => {
        const at = NOW.getTime() / 1000;
        const fresh = {...plexData('plex-mixed.json'), stale: true, last_error: 'unreachable',
            updated_at: at - 60};
        const model = plexLoadModel(configs['plex-only'], {plex: fresh}, NOW);
        assertEqual(rowOf(model, 'Streams').value, '4');
        assertEqual(rowOf(model, 'Streams').tone, 'warn');
        assert(rowOf(model, 'Streams').detail.includes('stale (Unreachable)'),
            rowOf(model, 'Streams').detail);
        assert(model.headlineDetail.includes('stale'), model.headlineDetail);
        assertEqual(model.headlineGood, false);

        const idleStale = {...plexData('plex-idle.json'), stale: true, last_error: 'offline',
            updated_at: at - 60};
        const idle = plexLoadModel(configs['plex-only'], {plex: idleStale}, NOW);
        assertEqual(idle.state, 'ok');
        assertEqual(idle.headlineGood, false);

        const expired = {...fresh, updated_at: at - STALE_MAX_AGE - 1};
        const old = plexLoadModel(configs['plex-only'], {plex: expired}, NOW);
        assertEqual(old.rows.length, 1);
        assertEqual(old.rows[0].state, 'unreachable');
        assertEqual(old.state, 'unreachable');
        assertEqual(old.headlineGood, false);
        // Exactly at the limit is still shown as stale data.
        const edge = plexLoadModel(configs['plex-only'],
            {plex: {...fresh, updated_at: at - STALE_MAX_AGE}}, NOW);
        assertEqual(rowOf(edge, 'Streams').value, '4');
    });

    it('reports a refused Prometheus address without hiding Plex rows or the secret', () => {
        const options = configs['plex-prometheus-invalid'];
        const model = plexLoadModel(options,
            {plex: plexData('plex-direct-only.json'), prometheus: {invalid: true}, checks: []}, NOW);
        const host = rowOf(model, 'Host');
        assertEqual(host.state, 'invalid-address');
        assertEqual(host.tone, 'bad');
        assertEqual(rowOf(model, 'Streams').value, '2');
        assertEqual(model.state, 'invalid-address');
        assertEqual(model.headlineGood, false);
        assert(!JSON.stringify(model).includes('secret'), JSON.stringify(model));
        assert(!JSON.stringify(model).includes('user:'), JSON.stringify(model));
    });

    it('asks for host checks when Prometheus has none, and counts invalid lines', () => {
        const none = plexLoadModel({...configs['plex-prometheus'], checks: []},
            {plex: plexData('plex-idle.json'), checks: []}, NOW);
        const host = rowOf(none, 'Host');
        assertEqual(host.value, 'No checks');
        assertEqual(host.link, 'http://127.0.0.1:3000/d/plex-host/plex-host');
        const noDashboard = plexLoadModel(
            {...configs['plex-prometheus'], checks: [], grafana_dashboard: ''},
            {plex: plexData('plex-idle.json'), checks: []}, NOW);
        assertEqual(rowOf(noDashboard, 'Host').link, 'http://127.0.0.1:9091/graph');
        const broken = plexLoadModel({...configs['plex-prometheus'], checks: ['not json']},
            {plex: plexData('plex-idle.json'), checks: []}, NOW);
        assert(rowOf(broken, 'Host').detail.includes('1 check line invalid'),
            rowOf(broken, 'Host').detail);
    });

    it('omits host rows entirely in a Plex-only configuration', () => {
        const model = plexLoadModel(configs['plex-only'],
            {plex: plexData('plex-direct-only.json'), checks: [], prometheus: null}, NOW);
        assert(model.rows.every(row => !['Host', 'CPU', 'Memory', 'GPU'].includes(row.label)));
    });

    it('links host rows to their own link, then Grafana, then the Prometheus graph', () => {
        const options = {...configs['plex-prometheus'], checks: [
            '{"label":"CPU","query":"up","link":"http://127.0.0.1:3000/d/cpu"}',
            '{"label":"Memory","query":"up"}',
        ]};
        const at = NOW.getTime() / 1000;
        const check = label => ({label, state: 'ok', value: 10, last_success: at, history: []});
        const model = plexLoadModel(options,
            {plex: plexData('plex-idle.json'), checks: [check('CPU'), check('Memory')]}, NOW);
        assertEqual(rowOf(model, 'CPU').link, 'http://127.0.0.1:3000/d/cpu');
        assertEqual(rowOf(model, 'Memory').link, 'http://127.0.0.1:3000/d/plex-host/plex-host');
        const graph = plexLoadModel({...options, grafana_dashboard: ''},
            {plex: plexData('plex-idle.json'), checks: [check('CPU'), check('Memory')]}, NOW);
        assert(rowOf(graph, 'Memory').link.startsWith('http://127.0.0.1:9091/graph'),
            rowOf(graph, 'Memory').link);
    });

    it('combines host severity with Plex severity, worst first', () => {
        const at = NOW.getTime() / 1000;
        const checks = [
            {label: 'CPU', state: 'ok', value: 37.5, last_success: at, history: []},
            {label: 'Memory', state: 'warning', value: 91.2, last_success: at, history: []},
            {label: 'GPU', state: 'critical', value: 99, last_success: at, history: []},
        ];
        const model = plexLoadModel(configs['plex-prometheus'],
            {plex: plexData('plex-idle.json'), checks}, NOW);
        assertEqual(model.state, 'critical');
        assert(model.headlineDetail.includes('host critical'), model.headlineDetail);
        const warning = plexLoadModel(configs['plex-prometheus'],
            {plex: plexData('plex-idle.json'), checks: checks.slice(0, 2)}, NOW);
        assertEqual(warning.state, 'warning');
        assertEqual(warning.headlineGood, false);
    });

    it('expires a stale host check past stale_until', () => {
        const at = NOW.getTime() / 1000;
        const stale = {label: 'CPU', state: 'ok', value: 37.5, stale: true,
            last_error: 'timeout', stale_until: at - 1, last_success: at - 700, history: []};
        const model = plexLoadModel({...configs['plex-prometheus'],
            checks: [configs['plex-prometheus'].checks[0]]},
        {plex: plexData('plex-idle.json'), checks: [stale]}, NOW);
        assertEqual(rowOf(model, 'CPU').state, 'timeout');
        assertEqual(model.state, 'timeout');
        assertEqual(model.headlineGood, false);
        const live = plexLoadModel({...configs['plex-prometheus'],
            checks: [configs['plex-prometheus'].checks[0]]},
        {plex: plexData('plex-idle.json'), checks: [{...stale, stale_until: at + 60}]}, NOW);
        assertEqual(rowOf(live, 'CPU').value.startsWith('37.5'), true, rowOf(live, 'CPU').value);
        assertEqual(live.headlineGood, false);
        assert(live.headlineDetail.includes('stale'), live.headlineDetail);
    });
});

describe('plex_load online path', () => {
    it('adds one history point per successful poll, not per rebuild', async () => {
        await withoutHostOverrides(async () => {
            const {fetch, calls} = router({plex: [200, fixture('plex-mixed.json')]});
            const online = new Online(() => {}, {fetch, secret: () => PLEX_TOKEN});
            const widget = loadWidget('plex-only');
            online.data(widget);
            assert(await waitFor(() => Array.isArray(online.data(widget)?.plex?.sessions)));
            for (let i = 0; i < 5; i++)
                online.data(widget);
            let data = online.data(widget);
            assertEqual(data.history.streams, [4]);
            assertEqual(data.history.transcodes, [2]);
            assertEqual(data.history.bandwidth, [30300]);
            const fetches = calls.length;
            assertEqual(fetches, 1);
            await sleep(20);
            online.refresh(widget);
            online.data(widget);
            assert(await waitFor(() => online.data(widget).history.streams.length === 2));
            for (let i = 0; i < 5; i++)
                online.data(widget);
            data = online.data(widget);
            assertEqual(data.history.streams, [4, 4]);
            assertEqual(data.history.bandwidth, [30300, 30300]);
            // Prometheus is never queried in a Plex-only configuration.
            assert(calls.every(call => !call.url.includes(':9091')), JSON.stringify(calls));
            online.destroy();
        });
    });

    it('skips unknown bandwidth in history and never adds stale polls', async () => {
        await withoutHostOverrides(async () => {
            let reply = [200, fixture('plex-no-bandwidth.json')];
            const {fetch} = router({plex: () => reply});
            const online = new Online(() => {}, {fetch, secret: () => PLEX_TOKEN});
            const widget = loadWidget('plex-only');
            online.data(widget);
            assert(await waitFor(() => online.data(widget).history.streams.length === 1));
            assertEqual(online.data(widget).history.bandwidth, []);
            reply = [null, null];
            online.refresh(widget);
            online.data(widget);
            assert(await waitFor(() => online.data(widget)?.plex?.stale === true));
            const data = online.data(widget);
            assertEqual(data.history.streams.length, 1);
            assertEqual(data.stale, true);
            const model = plexLoadModel(widget.options, data, new Date());
            assertEqual(model.headlineGood, false);
            assert(model.headlineDetail.includes('stale'), model.headlineDetail);
            online.destroy();
        });
    });

    it('keeps host checks when Plex fails', async () => {
        await withoutHostOverrides(async () => {
            const {fetch} = router({
                plex: [401, fixture('plex-unauthorized.json')],
                prometheus: [200, PROM('prometheus-cpu.json')],
            });
            const online = new Online(() => {}, {fetch, secret: () => PLEX_TOKEN});
            const widget = loadWidget('plex-prometheus');
            online.data(widget);
            assert(await waitFor(() => {
                const data = online.data(widget);
                return data?.plex?.error && data.checks.every(check => check.state === 'ok');
            }), JSON.stringify(online.data(widget)));
            const data = online.data(widget);
            assertEqual(data.plex.error, 'auth');
            assertEqual(data.checks.length, 3);
            const model = plexLoadModel(widget.options, data, new Date());
            assertEqual(model.rows[0].state, 'auth');
            assertEqual(rowOf(model, 'CPU').value.startsWith('37.5'), true, rowOf(model, 'CPU').value);
            assertEqual(model.state, 'auth');
            assertEqual(model.headlineGood, false);
            online.destroy();
        });
    });

    it('keeps Plex rows when Prometheus fails or times out', async () => {
        await withoutHostOverrides(async () => {
            const {fetch} = router({
                plex: [200, fixture('plex-direct-only.json')],
                prometheus: (_url, request) => (String(request.body ?? '').includes('gpu')
                    ? [503, PROM('prometheus-timeout.json')] : [null, null]),
            });
            const online = new Online(() => {}, {fetch, secret: () => PLEX_TOKEN});
            const widget = loadWidget('plex-prometheus');
            online.data(widget);
            assert(await waitFor(() => {
                const data = online.data(widget);
                return Array.isArray(data?.plex?.sessions) &&
                    data.checks.every(check => check.error);
            }), JSON.stringify(online.data(widget)));
            const data = online.data(widget);
            const model = plexLoadModel(widget.options, data, new Date());
            assertEqual(rowOf(model, 'Streams').value, '2');
            assertEqual(rowOf(model, 'Bandwidth').value, '38.5 Mbps');
            assert(['unreachable', 'timeout'].includes(rowOf(model, 'CPU').state),
                rowOf(model, 'CPU').state);
            assert(model.headlineDetail.startsWith('0 transcoding · 38.5 Mbps · host '),
                model.headlineDetail);
            assertEqual(model.headlineGood, false);
            online.destroy();
        });
    });

    it('never fetches a refused Prometheus address', async () => {
        await withoutHostOverrides(async () => {
            const {fetch, calls} = router({plex: [200, fixture('plex-idle.json')],
                prometheus: [200, PROM('prometheus-cpu.json')]});
            const online = new Online(() => {}, {fetch, secret: () => PLEX_TOKEN});
            const widget = loadWidget('plex-prometheus-invalid',
                {checks: [configs['plex-prometheus'].checks[0]]});
            online.data(widget);
            assert(await waitFor(() => Array.isArray(online.data(widget)?.plex?.sessions)));
            const data = online.data(widget);
            assertEqual(data.prometheus, {invalid: true});
            assertEqual(data.checks, []);
            assert(calls.every(call => !call.url.includes(':9091')), JSON.stringify(calls));
            assert(!JSON.stringify(data).includes('secret@'));
            online.destroy();
        });
    });

    it('sends the Plex token only as a header and keeps it out of data and keys', async () => {
        await withoutHostOverrides(async () => {
            const {fetch, calls} = router({plex: [200, fixture('plex-mixed.json')],
                prometheus: [200, PROM('prometheus-cpu.json')]});
            const online = new Online(() => {}, {fetch, secret: () => PLEX_TOKEN});
            const widget = loadWidget('plex-prometheus');
            online.data(widget);
            assert(await waitFor(() => {
                const data = online.data(widget);
                return Array.isArray(data?.plex?.sessions) &&
                    data.checks.every(check => check.state !== 'loading');
            }));
            const plexCall = calls.find(call => call.url.includes(':32400'));
            assertEqual(plexCall.options.headers['X-Plex-Token'], PLEX_TOKEN);
            assert(!plexCall.url.includes(PLEX_TOKEN), plexCall.url);
            for (const call of calls.filter(item => item.url.includes(':9091'))) {
                assert(!JSON.stringify(call).includes(PLEX_TOKEN), 'token sent to Prometheus');
                assertEqual(call.options.allowedHosts, ['127.0.0.1:9091']);
            }
            const data = online.data(widget);
            const model = plexLoadModel(widget.options, data, new Date());
            assert(!JSON.stringify(data).includes(PLEX_TOKEN));
            assert(!JSON.stringify(model).includes(PLEX_TOKEN));
            const seriesKeys = [...online._series._series.keys()];
            assert(seriesKeys.some(key => key.startsWith(`plex_load:${widget.id}:`)),
                JSON.stringify(seriesKeys));
            const keys = [...seriesKeys, ...online._keySets.get(widget.id)];
            assert(keys.every(key => !key.includes(PLEX_TOKEN)), JSON.stringify(keys));
            online.destroy();
        });
    });

    it('redacts the Tautulli API key from data, model, and cache keys', async () => {
        await withoutHostOverrides(async () => {
            const {fetch, calls} = router({plex: [200, fixture('tautulli-load.json')]});
            const online = new Online(() => {}, {fetch, secret: () => TAUTULLI_KEY});
            const widget = loadWidget('tautulli-only');
            online.data(widget);
            assert(await waitFor(() => Array.isArray(online.data(widget)?.plex?.sessions)));
            // Tautulli requires query auth; it is the only place the key appears.
            assertEqual(calls.length, 1);
            assert(calls[0].url.includes(`apikey=${TAUTULLI_KEY}`));
            const data = online.data(widget);
            const model = plexLoadModel(widget.options, data, new Date());
            assert(!JSON.stringify(data).includes(TAUTULLI_KEY));
            assert(!JSON.stringify(model).includes(TAUTULLI_KEY));
            assert([...online._keySets.get(widget.id)].every(key => !key.includes(TAUTULLI_KEY)));
            assertEqual(data.history.bandwidth, [24300]);
            assertEqual(rowOf(model, 'Bandwidth').value, '24.3 Mbps');
            online.destroy();
        });
    });

    it('reports a Tautulli bad key as auth and keeps the key out of the model', async () => {
        await withoutHostOverrides(async () => {
            const {fetch} = router({plex: [200, fixture('tautulli-bad-key.json')]});
            const online = new Online(() => {}, {fetch, secret: () => TAUTULLI_KEY});
            const widget = loadWidget('tautulli-only');
            online.data(widget);
            assert(await waitFor(() => online.data(widget)?.plex?.error === 'auth'));
            const model = plexLoadModel(widget.options, online.data(widget), new Date());
            assertEqual(model.state, 'auth');
            assert(!JSON.stringify(model).includes(TAUTULLI_KEY));
            online.destroy();
        });
    });

    it('asks for a token without fetching when none is stored', async () => {
        await withoutHostOverrides(async () => {
            const {fetch, calls} = router({plex: [200, fixture('plex-idle.json')]});
            const online = new Online(() => {}, {fetch, secret: () => null});
            const widget = loadWidget('plex-only');
            const data = online.data(widget);
            await sleep(30);
            assertEqual(data.plex.error, 'no-token');
            assertEqual(calls.length, 0);
            online.destroy();
        });
    });

    it('makes no request under the headless offline environment', async () => {
        await withEnv('WIDGETRY_WEATHER_OFFLINE', '1', async () => {
            const {fetch, calls} = router({plex: [200, fixture('plex-idle.json')],
                prometheus: [200, PROM('prometheus-cpu.json')]});
            const online = new Online(() => {}, {fetch, secret: () => PLEX_TOKEN});
            const widget = loadWidget('plex-prometheus');
            const data = online.data(widget);
            await sleep(30);
            assertEqual(calls.length, 0);
            assertEqual(data.plex.error, 'offline');
            const model = plexLoadModel(widget.options, data, new Date());
            assertEqual(model.headlineGood, false);
            online.destroy();
        });
    });
});
