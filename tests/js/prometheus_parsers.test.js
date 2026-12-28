// Prometheus/Grafana monitoring card: phase 7 parser, URL, threshold,
// token-handling, text-format, and per-check isolation coverage.
//
// The review regressions (B1, N1-N3) live in prometheus.test.js; this file
// drives every fixture in tests/fixtures/services/prometheus/ through the
// parsers and the view model.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {newWidget} from '../../gnome-extension/lib/config.js';
import {
    alertsUrl as grafanaAlertsUrl, alertsRequest as grafanaAlertsRequest, dashboardsUrl,
    grafanaBase, grafanaCacheKey, healthRequest, healthUrl, parseAlerts as parseGrafanaAlerts,
    parseHealth, secretFingerprint, serverHost as grafanaHost,
} from '../../gnome-extension/lib/grafana.js';
import {Online} from '../../gnome-extension/lib/online.js';
import {
    alertsCacheKey, alertsRequest, alertsUrl, checkCacheKey, checkLink, evaluateSamples,
    formatNumber, formatValue, graphUrl, parseAlerts, parseQuery, parseTextMetrics,
    prometheusModel, queryRequest, queryUrl, serverHost, thresholdState,
} from '../../gnome-extension/lib/prometheus.js';
import {SeriesStore, appendSample, sparklineText} from '../../gnome-extension/lib/series.js';
import {assert, assertEqual, describe, it} from './harness.js';
import {sleep, withEnv} from './helpers.js';

const DIR = 'tests/fixtures/services/prometheus';
const fixture = name => new TextDecoder().decode(GLib.file_get_contents(`${DIR}/${name}`)[1]);
const NOW = 1798329600;
const TOKEN = 'glsa_SeCrEt+Token/Value=42';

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

const check = (label, query, extra = {}) => JSON.stringify({label, query, ...extra});

function promWidget(options) {
    const widget = newWidget('prometheus');
    widget.options = {
        ...widget.options, url: 'http://prom.test:9091', show_alerts: false,
        grafana_url: '', grafana_dashboard: '', ...options,
    };
    return widget;
}

describe('prometheus fixtures inventory', () => {
    it('documents all 21 fixtures in the manifest', () => {
        const enumerator = Gio.File.new_for_path(DIR).enumerate_children(
            'standard::name', Gio.FileQueryInfoFlags.NONE, null);
        const names = [];
        let info;
        while ((info = enumerator.next_file(null)) !== null)
            names.push(info.get_name());
        enumerator.close(null);
        // 21 fixtures plus manifest.json itself.
        assertEqual(names.length, 22);
        const manifest = JSON.parse(fixture('manifest.json'));
        assertEqual(manifest.family, 'prometheus');
        assertEqual(manifest.provenance.kind, 'synthetic');
        assertEqual(Object.keys(manifest.files).length, 21);
        assertEqual(Object.keys(manifest.files).sort(),
            names.filter(name => name !== 'manifest.json').sort());
    });
});

describe('prometheus query parser fixtures', () => {
    it('parses query-vector.json and picks the down target as critical', () => {
        const parsed = parseQuery(fixture('query-vector.json'));
        assertEqual(parsed.resultType, 'vector');
        assertEqual(parsed.samples.map(sample => sample.value), [1, 0, 1]);
        assertEqual(parsed.samples[1].timestamp, NOW);
        assertEqual(parsed.samples[1].labels.instance, 'node-b:9882');
        assertEqual(parsed.samples[1].labels.__name__, 'up');
        const result = evaluateSamples(parsed.samples, {warn: 1, critical: 0});
        assertEqual(result.state, 'critical');
        assertEqual(result.value, 0);
        assertEqual(result.series, 3);
        assertEqual(result.labels.instance, 'node-b:9882');
    });

    it('parses query-vector-single.json with empty labels', () => {
        const parsed = parseQuery(fixture('query-vector-single.json'));
        assertEqual(parsed.samples, [{labels: {}, value: 2, timestamp: NOW}]);
        assertEqual(evaluateSamples(parsed.samples, {warn: 1, critical: 3}).state, 'warning');
    });

    it('parses query-scalar.json', () => {
        const parsed = parseQuery(fixture('query-scalar.json'));
        assertEqual(parsed.resultType, 'scalar');
        assertEqual(parsed.samples[0].value, 42.5);
        assertEqual(parsed.samples[0].timestamp, NOW);
        assertEqual(evaluateSamples(parsed.samples, {warn: 50}).state, 'ok');
    });

    it('treats query-empty.json as no-data, not an error', () => {
        const parsed = parseQuery(fixture('query-empty.json'));
        assertEqual(parsed, {resultType: 'vector', samples: []});
        assertEqual(evaluateSamples(parsed.samples, {warn: 1}),
            {state: 'no-data', value: null, series: 0});
    });

    it('keeps NaN/+Inf/-Inf from query-special-values.json but evaluates no-data', () => {
        const parsed = parseQuery(fixture('query-special-values.json'));
        const values = parsed.samples.map(sample => sample.value);
        assert(Number.isNaN(values[0]));
        assertEqual(values.slice(1), [Infinity, -Infinity]);
        const result = evaluateSamples(parsed.samples, {warn: 1, critical: 2});
        assertEqual(result.state, 'no-data');
        assertEqual(result.series, 3);
    });

    it('maps the error envelopes to bad-query, timeout, and auth', () => {
        const cases = {
            'query-bad-promql.json': ['bad-query', 'bad_data', /parse error/],
            'query-execution-error.json': ['bad-query', 'execution', /too many samples/],
            'query-timeout.json': ['timeout', 'timeout', /timed out/],
            'query-unauthorized.json': ['auth', 'unauthorized', /Unauthorized/],
        };
        for (const [name, [error, errorType, message]] of Object.entries(cases)) {
            const parsed = parseQuery(fixture(name));
            assertEqual(parsed.error, error, name);
            assertEqual(parsed.errorType, errorType, name);
            assert(message.test(parsed.message), `${name}: ${parsed.message}`);
        }
        assertEqual(parseQuery('{"status":"error","errorType":"unavailable","error":"x"}').error,
            'unreachable');
        assertEqual(parseQuery('{"status":"error","errorType":"canceled","error":"x"}').error,
            'timeout');
    });

    it('rejects query-malformed.json and other unrecognized payloads as null', () => {
        assertEqual(parseQuery(fixture('query-malformed.json')), null);
        for (const payload of ['not json', '[]', 'null', '{"status":"success"}',
            '{"status":"success","data":{"resultType":"histogram","result":[]}}',
            '{"status":"success","data":{"resultType":"scalar","result":"x"}}']) {
            assertEqual(parseQuery(payload), null, payload);
        }
    });

    it('uses the last value of each query-matrix.json series', () => {
        const parsed = parseQuery(fixture('query-matrix.json'));
        assertEqual(parsed.resultType, 'matrix');
        assertEqual(parsed.samples, [{labels: {job: 'prometheus'}, value: 5, timestamp: NOW}]);
    });

    it('accepts a Uint8Array body and bounds series and label keys', () => {
        const bytes = new TextEncoder().encode(fixture('query-vector-single.json'));
        assertEqual(parseQuery(bytes).samples[0].value, 2);
        const result = Array.from({length: 100}, (_, index) => ({
            metric: {'bad-key': 'x', ok_key: `v${index}`}, value: [NOW, String(index)],
        }));
        const parsed = parseQuery(JSON.stringify({
            status: 'success', data: {resultType: 'vector', result},
        }));
        assertEqual(parsed.samples.length, 64);
        assertEqual(parsed.samples[0].labels, {ok_key: 'v0'});
    });
});

describe('prometheus alerts parser fixtures', () => {
    it('counts alerts-firing.json firing and pending, ignoring inactive', () => {
        const parsed = parseAlerts(fixture('alerts-firing.json'));
        assertEqual(parsed.alerts.length, 4);
        assertEqual(parsed.firing, 2);
        assertEqual(parsed.pending, 1);
        assertEqual(parsed.alerts[0].name, 'TargetDown');
        assertEqual(parsed.alerts[0].severity, 'critical');
        assertEqual(parsed.alerts[2].summary, 'fileflows-health exited non-zero');
        assertEqual(parsed.alerts[3].state, 'inactive');
        const model = prometheusModel({
            url: 'http://prom.test:9091', checks: [check('Up', 'up')],
        }, {checks: [{state: 'ok', value: 1, last_success: NOW}], alerts: parsed},
        new Date(NOW * 1000));
        const row = model.rows.find(item => item.label === 'Alerts');
        assertEqual(row.value, '2 firing');
        assertEqual(row.detail, '1 pending · TargetDown');
        assertEqual(row.tone, 'bad');
        assertEqual(row.link, 'http://prom.test:9091/alerts');
        assertEqual(model.headlineGood, false);
        assert(model.headlineDetail.includes('2 alerts firing'), model.headlineDetail);
    });

    it('parses alerts-empty.json as no active alerts', () => {
        const parsed = parseAlerts(fixture('alerts-empty.json'));
        assertEqual(parsed, {alerts: [], firing: 0, pending: 0});
        const model = prometheusModel({
            url: 'http://prom.test:9091', checks: [check('Up', 'up')],
        }, {checks: [{state: 'ok', value: 1, last_success: NOW}], alerts: parsed},
        new Date(NOW * 1000));
        const row = model.rows.find(item => item.label === 'Alerts');
        assertEqual(row.detail, 'No active alerts');
        assertEqual(row.tone, 'good');
        assertEqual(model.headlineGood, true);
    });

    it('maps alerts-error.json to bad-reply and an auth message to auth', () => {
        assertEqual(parseAlerts(fixture('alerts-error.json')),
            {error: 'bad-reply', message: 'rule manager not ready'});
        assertEqual(parseAlerts('{"status":"error","error":"forbidden"}').error, 'auth');
        assertEqual(parseAlerts('{"status":"success","data":{}}'), null);
        assertEqual(parseAlerts('garbage'), null);
    });
});

describe('prometheus URL building', () => {
    it('encodes the PromQL query and keeps a reverse-proxy prefix', () => {
        const query = 'sum(rate(x{job="a b",path=~"/x&y#z"}[5m])) + 1';
        assertEqual(queryUrl('http://prom.test:9091/', query),
            `http://prom.test:9091/api/v1/query?query=${encodeURIComponent(query)}`);
        const url = queryUrl('https://mon.example/prometheus//', 'up');
        assertEqual(url, 'https://mon.example/prometheus/api/v1/query?query=up');
        assert(!queryUrl('http://h', 'a&b=c#d').includes('&b='));
        assertEqual(alertsUrl(' http://h:9090 '), 'http://h:9090/api/v1/alerts');
        assertEqual(graphUrl('http://h:9090', 'up == 0'),
            'http://h:9090/graph?g0.expr=up%20%3D%3D%200&g0.tab=1&g0.range_input=1h');
        assertEqual(serverHost('http://prom.test:9091/x'), 'prom.test:9091');
        assertEqual(serverHost('http://user:pw@prom.test'), '');
    });

    it('refuses credentials, query strings, fragments, and non-http schemes', () => {
        for (const base of ['', '   ', null, 42, 'prom.test:9091', 'ftp://prom.test',
            'http://user:pw@prom.test', 'http://prom.test/?token=x', 'http://prom.test/#x',
            'http://@prom.test', 'http://']) {
            assertEqual(queryUrl(base, 'up'), '', String(base));
            assertEqual(alertsUrl(base), '', String(base));
            assertEqual(graphUrl(base, 'up'), '', String(base));
        }
    });

    it('builds header-free GET requests with a diagnostic URL', () => {
        const request = queryRequest('http://prom.test:9091', 'up');
        assertEqual(request.method, 'GET');
        assertEqual(request.headers, {Accept: 'application/json'});
        assertEqual(request.body, null);
        assertEqual(request.diagnostic, request.url);
        assertEqual(alertsRequest('http://prom.test:9091').url,
            'http://prom.test:9091/api/v1/alerts');
    });

    it('prefers a check link and falls back to the graph page', () => {
        assertEqual(checkLink('http://h', 'up', 'https://grafana.test/d/x'),
            'https://grafana.test/d/x');
        assertEqual(checkLink('http://h', 'up', 'javascript:alert(1)'),
            'http://h/graph?g0.expr=up&g0.tab=1&g0.range_input=1h');
    });

    it('hashes the query out of cache keys and separates thresholds and widgets', () => {
        const record = {label: 'Down', query: 'count(up{job="secret-job"} == 0)', warn: 1,
            critical: 3, unit: ''};
        const key = checkCacheKey('w1', 'http://prom.test:9091', record);
        assert(/^prometheus:w1:[0-9a-f]{16}$/.test(key), key);
        assert(!key.includes('secret-job'));
        assertEqual(checkCacheKey('w1', 'http://prom.test:9091/', {...record}), key);
        assert(checkCacheKey('w1', 'http://prom.test:9091', {...record, warn: 2}) !== key);
        assert(checkCacheKey('w1', 'http://prom.test:9091', {...record, critical: 4}) !== key);
        assert(checkCacheKey('w2', 'http://prom.test:9091', record) !== key);
        assert(checkCacheKey('w1', 'http://other:9091', record) !== key);
        assert(alertsCacheKey('w1', 'http://a') !== alertsCacheKey('w1', 'http://b'));
    });
});

describe('prometheus thresholds', () => {
    it('treats high values as bad by default', () => {
        const states = [0, 4.9, 5, 9.99, 10, 99].map(value => thresholdState(value, 5, 10));
        assertEqual(states, ['ok', 'ok', 'warning', 'warning', 'critical', 'critical']);
    });

    it('treats low values as bad when critical is below warn', () => {
        const states = [2, 1, 0.5, 0, -1].map(value => thresholdState(value, 1, 0));
        assertEqual(states, ['ok', 'ok', 'warning', 'critical', 'critical']);
    });

    it('supports a single threshold or none', () => {
        assertEqual(thresholdState(5, 5, null), 'warning');
        assertEqual(thresholdState(4, 5, null), 'ok');
        assertEqual(thresholdState(5, null, 5), 'critical');
        assertEqual(thresholdState(-100, null, 5), 'ok');
        assertEqual(thresholdState(1e9, null, null), 'ok');
        assertEqual(thresholdState(3, 3, 3), 'critical');
    });

    it('reports non-finite values as no-data', () => {
        for (const value of [NaN, Infinity, -Infinity, null, undefined, '1'])
            assertEqual(thresholdState(value, 1, 2), 'no-data', String(value));
    });

    it('shows the furthest series in the bad direction among equals', () => {
        const samples = values => values.map(value => ({value, labels: {v: String(value)}}));
        assertEqual(evaluateSamples(samples([12, 30, 11]), {warn: 5, critical: 10}).value, 30);
        assertEqual(evaluateSamples(samples([0.5, 0.2, 0.9]), {warn: 1, critical: 0}).value, 0.2);
        assertEqual(evaluateSamples(samples([1, 7, 3]), {warn: 5, critical: 10}).state,
            'warning');
        const mixed = evaluateSamples([{value: NaN}, {value: 2}], {warn: 5});
        assertEqual(mixed.numeric, 1);
        assertEqual(mixed.series, 2);
        assertEqual(mixed.value, 2);
    });
});

describe('prometheus value formatting and series', () => {
    it('formats numbers, units, bytes, and infinities', () => {
        assertEqual(formatNumber(1234.5), '1235');
        assertEqual(formatNumber(12.34), '12.3');
        assertEqual(formatNumber(1.5), '1.5');
        assertEqual(formatNumber(2), '2');
        assertEqual(formatNumber(Infinity), '∞');
        assertEqual(formatNumber(NaN), '–');
        assertEqual(formatValue(42.5, '%'), '42.5%');
        assertEqual(formatValue(3, 'req/s'), '3 req/s');
        assertEqual(formatValue(1536, 'bytes'), '1.5 KiB');
        assertEqual(formatValue(-2 * 1024 ** 3, 'B'), '-2 GiB');
        assertEqual(formatValue(undefined, '%'), '–');
    });

    it('bounds history and ignores non-finite samples', () => {
        const store = new SeriesStore({limit: 3, maxKeys: 2});
        for (const value of [1, NaN, 2, Infinity, 3, 4])
            store.push('a', value, 1);
        assertEqual(store.get('a'), [2, 3, 4]);
        store.push('b', 1);
        store.push('a', 5);
        store.push('c', 1);
        assert(!store.has('b'), 'least recently pushed key should be evicted');
        assert(store.has('a') && store.has('c'));
        const copy = store.get('a');
        copy.push(99);
        assertEqual(store.get('a'), [3, 4, 5]);
        assertEqual(appendSample([1], 'x'), [1]);
        assertEqual(appendSample([1, 2], 3, 2), [2, 3]);
        assertEqual(sparklineText([]), '');
        assertEqual(sparklineText([0, 7]), '▁█');
        assertEqual(sparklineText([2, 2]).length, 2);
    });
});

describe('prometheus text exposition parser (metrics.txt)', () => {
    const parsed = parseTextMetrics(fixture('metrics.txt'));
    const byName = name => parsed.samples.filter(sample => sample.name === name);

    it('reads every valid sample and skips the malformed line', () => {
        assertEqual(parsed.samples.length, 9);
        assert(!parsed.samples.some(sample => sample.name === 'malformed'));
    });

    it('reads HELP and TYPE metadata, including colon metric names', () => {
        assertEqual(parsed.types['vllm:num_requests_running'], 'gauge');
        assertEqual(parsed.types.http_requests_total, 'counter');
        assertEqual(parsed.types.request_seconds, 'histogram');
        assertEqual(parsed.help['llamacpp:requests_processing'],
            'Number of requests processing.');
        assertEqual(byName('vllm:num_requests_running'),
            [{name: 'vllm:num_requests_running', labels: {model_name: 'qwen'}, value: 2,
                timestamp: null}]);
        assertEqual(byName('llamacpp:requests_processing')[0].value, 1);
    });

    it('unescapes label values with braces and converts ms timestamps', () => {
        const [get, post] = byName('http_requests_total');
        assertEqual(get.labels, {method: 'GET', path: '/a{b}', note: 'say "hi"\nnext'});
        assertEqual(get.value, 1027);
        assertEqual(get.timestamp, NOW);
        assertEqual(post.value, Infinity);
        assert(Number.isNaN(byName('process_start_time_seconds')[0].value));
    });

    it('keeps histogram samples raw', () => {
        assertEqual(byName('request_seconds_bucket').map(sample => sample.labels.le),
            ['0.5', '+Inf']);
        assertEqual(byName('request_seconds_sum')[0].value, 1.25);
        assertEqual(byName('request_seconds_count')[0].value, 4);
    });

    it('accepts bytes, CRLF, and empty input', () => {
        const bytes = new TextEncoder().encode('# TYPE a gauge\r\na 1\r\nb{x="1"} -Inf\r\n');
        const result = parseTextMetrics(bytes);
        assertEqual(result.samples.map(sample => sample.value), [1, -Infinity]);
        assertEqual(result.types.a, 'gauge');
        assertEqual(parseTextMetrics('').samples, []);
        assertEqual(parseTextMetrics(null).samples, []);
        assertEqual(parseTextMetrics('a{x="unterminated} 1').samples, []);
    });
});

describe('grafana client', () => {
    it('builds health, alerts, and dashboard URLs from a clean base only', () => {
        assertEqual(healthUrl('https://grafana.test:3000/'), 'https://grafana.test:3000/api/health');
        assertEqual(grafanaAlertsUrl('https://grafana.test/g'),
            'https://grafana.test/g/api/alertmanager/grafana/api/v2/alerts' +
            '?active=true&silenced=false&inhibited=false');
        assertEqual(dashboardsUrl('http://g:3000'), 'http://g:3000/dashboards');
        assertEqual(grafanaHost('http://g.test:3000'), 'g.test:3000');
        assertEqual(grafanaHost('http://admin:pw@g.test'), '');
        for (const base of ['http://admin:pw@g', 'http://g/?auth_token=x', 'http://g/#x', 'g:3000']) {
            assertEqual(grafanaBase(base), '', base);
            assertEqual(healthUrl(base), '', base);
            assertEqual(grafanaAlertsUrl(base), '', base);
        }
    });

    it('sends the token only in the Authorization header', () => {
        for (const build of [healthRequest, grafanaAlertsRequest]) {
            const request = build('https://grafana.test', TOKEN);
            assertEqual(request.headers.Authorization, `Bearer ${TOKEN}`);
            assertEqual(request.headers.Accept, 'application/json');
            assertEqual(request.body, null);
            for (const text of [request.url, request.diagnostic]) {
                assert(!text.includes(TOKEN), text);
                assert(!text.includes(encodeURIComponent(TOKEN)), text);
            }
            const anonymous = build('https://grafana.test');
            assertEqual(anonymous.headers, {Accept: 'application/json'});
        }
    });

    it('keeps the token out of cache keys, using only a fingerprint', () => {
        const key = grafanaCacheKey('health', 'w1', 'https://grafana.test', TOKEN);
        assert(!key.includes(TOKEN) && !key.includes('SeCrEt'), key);
        assert(key.endsWith(`:${secretFingerprint(TOKEN)}`), key);
        assertEqual(secretFingerprint(''), '-');
        assert(grafanaCacheKey('health', 'w1', 'https://grafana.test', 'other') !== key);
        assert(grafanaCacheKey('alerts', 'w1', 'https://grafana.test', TOKEN) !== key);
    });

    it('parses grafana-health.json and grafana-health-failing.json', () => {
        assertEqual(parseHealth(fixture('grafana-health.json')),
            {version: '11.4.0', database: 'ok', commit: '0123abcd'});
        assertEqual(parseHealth(fixture('grafana-health-failing.json')).database, 'failing');
        assertEqual(parseHealth('[]'), null);
        assertEqual(parseHealth('{"foo":1}'), null);
        assertEqual(parseHealth('nope'), null);
    });

    it('maps grafana-unauthorized.json and grafana-permission.json to auth', () => {
        assertEqual(parseHealth(fixture('grafana-unauthorized.json')).error, 'auth');
        assertEqual(parseGrafanaAlerts(fixture('grafana-unauthorized.json')).error, 'auth');
        const permission = parseGrafanaAlerts(fixture('grafana-permission.json'));
        assertEqual(permission.error, 'auth');
        assert(permission.message.includes('alert.instances:read'));
        assertEqual(parseGrafanaAlerts('{"message":"boom"}'), {error: 'bad-reply', message: 'boom'});
        assertEqual(parseGrafanaAlerts('{}'), null);
        assertEqual(parseGrafanaAlerts('"x"'), null);
    });

    it('parses grafana-alerts.json (Alertmanager v2 states)', () => {
        const parsed = parseGrafanaAlerts(fixture('grafana-alerts.json'));
        assertEqual(parsed.firing, 1);
        assertEqual(parsed.pending, 1);
        assertEqual(parsed.alerts.map(alert => alert.state), ['firing', 'pending', 'suppressed']);
        assertEqual(parsed.alerts[0].name, 'Nomad job failed');
        assertEqual(parsed.alerts[0].summary, 'fileflows-health failed');
        assertEqual(parsed.alerts[0].url, 'http://grafana.test:3000/alerting/grafana/abc/view');
        assertEqual(parsed.alerts[0].activeAt, '2026-12-26T23:30:00Z');
    });

    it('parses grafana-alerts-legacy.json (dashboard alerts)', () => {
        const parsed = parseGrafanaAlerts(fixture('grafana-alerts-legacy.json'));
        assertEqual(parsed.firing, 1);
        assertEqual(parsed.pending, 0);
        assertEqual(parsed.alerts.map(alert => [alert.name, alert.state]),
            [['CPU high', 'firing'], ['Disk', 'ok']]);
        assertEqual(parseGrafanaAlerts(JSON.stringify({alerts: [{state: 'pending'}]})).pending, 1);
    });

    it('renders Grafana health and alerts as one row', () => {
        const options = {url: 'http://prom.test:9091', checks: [check('Up', 'up')],
            grafana_dashboard: 'https://grafana.test/d/home'};
        const checks = [{state: 'ok', value: 1, last_success: NOW}];
        const at = new Date(NOW * 1000);
        let model = prometheusModel(options, {checks, grafana: {
            base: 'https://grafana.test', health: parseHealth(fixture('grafana-health-failing.json')),
            alerts: null,
        }}, at);
        let row = model.rows.find(item => item.label === 'Grafana');
        assertEqual(row.value, 'DB failing');
        assertEqual(row.state, 'critical');
        assertEqual(row.link, 'https://grafana.test/d/home');
        assert(model.headlineDetail.includes('Grafana critical'), model.headlineDetail);

        model = prometheusModel(options, {checks, grafana: {
            base: 'https://grafana.test', health: parseHealth(fixture('grafana-health.json')),
            alerts: parseGrafanaAlerts(fixture('grafana-alerts.json')),
        }}, at);
        row = model.rows.find(item => item.label === 'Grafana');
        assertEqual(row.value, '1 firing');
        assertEqual(row.detail, 'database ok · 1 firing · 1 pending');
        assertEqual(model.firing, 1);
        assertEqual(model.headlineGood, false);

        model = prometheusModel(options, {checks, grafana: {
            base: 'https://grafana.test', health: parseHealth(fixture('grafana-health.json')),
            alerts: {error: 'auth'},
        }}, at);
        row = model.rows.find(item => item.label === 'Grafana');
        assertEqual(row.value, '11.4.0');
        assert(row.detail.includes('alerts Auth failed'), row.detail);
        assertEqual(model.rows[0].value, '1');
    });
});

describe('prometheus online integration', () => {
    it('isolates each check: one failure never changes another row', async () => {
        await withoutHostOverrides(async () => {
            const replies = {
                up: [200, fixture('query-vector.json')],
                'count(up == 0) or vector(0)': [200, fixture('query-vector-single.json')],
                'bad(': [400, fixture('query-bad-promql.json')],
                slow: [503, fixture('query-timeout.json')],
                heavy: [422, fixture('query-execution-error.json')],
                locked: [401, fixture('query-unauthorized.json')],
                missing: [200, fixture('query-empty.json')],
                weird: [200, fixture('query-malformed.json')],
                gone: [null, null],
                scalar: [200, fixture('query-scalar.json')],
                range: [200, fixture('query-matrix.json')],
                special: [200, fixture('query-special-values.json')],
            };
            const urls = [];
            const online = new Online(() => {}, {
                fetch: url => {
                    urls.push(url);
                    if (url.endsWith('/api/v1/alerts'))
                        return Promise.resolve([200, fixture('alerts-firing.json')]);
                    const query = decodeURIComponent(url.split('?query=')[1]);
                    return Promise.resolve(replies[query] ?? [404, '']);
                },
                secret: () => null,
            });
            const widget = promWidget({
                show_alerts: true,
                checks: [
                    check('Up', 'up', {warn: 1, critical: 0}),
                    check('Down', 'count(up == 0) or vector(0)', {warn: 1, critical: 3}),
                    check('Bad', 'bad('),
                    check('Slow', 'slow'),
                    check('Heavy', 'heavy'),
                    check('Locked', 'locked'),
                    check('Missing', 'missing'),
                    check('Weird', 'weird'),
                    check('Gone', 'gone'),
                    check('Scalar', 'scalar', {unit: '%'}),
                    check('Range', 'range'),
                    check('Special', 'special'),
                ],
            });
            online.data(widget);
            assert(await waitFor(() => {
                const data = online.data(widget);
                return data?.checks?.every(item => item.state !== 'loading') &&
                    !data.alerts?.loading;
            }), 'checks did not settle');
            const data = online.data(widget);
            assertEqual(data.checks.length, 12);
            const states = data.checks.map(item => item.error ?? item.state);
            assertEqual(states, ['critical', 'warning', 'bad-query', 'timeout', 'bad-query',
                'auth', 'no-data', 'bad-reply', 'unreachable', 'ok', 'ok', 'no-data']);
            assertEqual(data.alerts.firing, 2);
            const model = prometheusModel(widget.options, data, new Date());
            assertEqual(model.rows.length, 13);
            assertEqual(model.rows.map(row => row.value).slice(0, 12), [
                '0', '2', 'Bad query', 'Timed out', 'Bad query', 'Auth failed', 'No data',
                'Unexpected reply', 'Unreachable', '42.5%', '5', 'No data']);
            assert(model.rows[2].detail.includes('parse error'), model.rows[2].detail);
            assertEqual(model.headline, 'Critical');
            assertEqual(model.headlineGood, false);
            // Every request went to the configured host, with the query encoded.
            assert(urls.every(url => url.startsWith('http://prom.test:9091/api/v1/')),
                JSON.stringify(urls));
            assert(urls.includes(`http://prom.test:9091/api/v1/query?query=${
                encodeURIComponent('count(up == 0) or vector(0)')}`));
            online.destroy();
        });
    });

    it('sends the Grafana token only as a header to the Grafana host', async () => {
        await withoutHostOverrides(async () => {
            const calls = [];
            const secrets = [];
            const online = new Online(() => {}, {
                fetch: (url, options = {}) => {
                    calls.push({url, options});
                    if (url.includes('/api/health'))
                        return Promise.resolve([200, fixture('grafana-health.json')]);
                    if (url.includes('/api/alertmanager/'))
                        return Promise.resolve([200, fixture('grafana-alerts.json')]);
                    if (url.endsWith('/api/v1/alerts'))
                        return Promise.resolve([200, fixture('alerts-empty.json')]);
                    return Promise.resolve([200, fixture('query-vector-single.json')]);
                },
                secret: (...args) => {
                    secrets.push(args);
                    return TOKEN;
                },
            });
            const widget = promWidget({
                show_alerts: true, checks: [check('Down', 'vector(2)', {warn: 1, critical: 3})],
                grafana_url: 'https://grafana.test:3000',
            });
            online.data(widget);
            assert(await waitFor(() => {
                const grafana = online.data(widget)?.grafana;
                return grafana?.health?.version && typeof grafana?.alerts?.firing === 'number';
            }), 'grafana did not settle');
            assertEqual(secrets[0].slice(1), ['grafana_token', 'https://grafana.test:3000']);
            const grafanaCalls = calls.filter(call => call.url.startsWith('https://grafana.test'));
            assertEqual(grafanaCalls.length, 2);
            for (const call of grafanaCalls) {
                assertEqual(call.options.headers.Authorization, `Bearer ${TOKEN}`);
                assertEqual(call.options.allowedHosts, ['grafana.test:3000']);
            }
            for (const call of calls.filter(item => !item.url.startsWith('https://grafana.test'))) {
                assertEqual(call.options.headers.Authorization, undefined, call.url);
                assertEqual(call.options.allowedHosts, ['prom.test:9091']);
            }
            for (const call of calls) {
                assert(!call.url.includes(TOKEN) && !call.url.includes(encodeURIComponent(TOKEN)),
                    call.url);
            }
            const data = online.data(widget);
            const serialized = JSON.stringify(data) +
                JSON.stringify(prometheusModel(widget.options, data));
            assert(!serialized.includes(TOKEN) && !serialized.includes('SeCrEt'), serialized);
            assert(![...online._keySets.values()].some(set =>
                [...set].some(key => key.includes(TOKEN))), 'token leaked into a cache key');
            online.destroy();
        });
    });

    it('reads only Grafana health without a token', async () => {
        await withoutHostOverrides(async () => {
            const calls = [];
            const online = new Online(() => {}, {
                fetch: (url, options = {}) => {
                    calls.push({url, options});
                    if (url.includes('/api/health'))
                        return Promise.resolve([503, fixture('grafana-health-failing.json')]);
                    if (url.endsWith('/api/v1/alerts'))
                        return Promise.resolve([200, fixture('alerts-empty.json')]);
                    return Promise.resolve([200, fixture('query-vector-single.json')]);
                },
                secret: () => null,
            });
            const widget = promWidget({
                show_alerts: true, checks: [check('Down', 'vector(2)')],
                grafana_url: 'http://grafana.test:3000',
            });
            online.data(widget);
            assert(await waitFor(() => online.data(widget)?.grafana?.health?.database));
            await sleep(20);
            assert(!calls.some(call => call.url.includes('/api/alertmanager/')),
                'alerts fetched without a token');
            const health = calls.find(call => call.url.includes('/api/health'));
            assertEqual(health.options.headers.Authorization, undefined);
            const data = online.data(widget);
            assertEqual(data.grafana.alerts, null);
            const row = prometheusModel(widget.options, data).rows
                .find(item => item.label === 'Grafana');
            assertEqual(row.value, 'DB failing');
            online.destroy();
        });
    });

    it('reports Grafana auth failures without touching the checks', async () => {
        await withoutHostOverrides(async () => {
            const online = new Online(() => {}, {
                fetch: url => {
                    if (url.includes('/api/health'))
                        return Promise.resolve([401, fixture('grafana-unauthorized.json')]);
                    if (url.includes('/api/alertmanager/'))
                        return Promise.resolve([403, fixture('grafana-permission.json')]);
                    return Promise.resolve([200, fixture('query-vector-single.json')]);
                },
                secret: () => TOKEN,
            });
            const widget = promWidget({
                show_alerts: true, checks: [check('Down', 'vector(2)', {warn: 5})],
                grafana_url: 'https://grafana.test',
            });
            widget.options.show_alerts = true;
            online.data(widget);
            assert(await waitFor(() => {
                const data = online.data(widget);
                return data?.grafana?.health?.error && data?.grafana?.alerts?.error &&
                    data.checks[0].state === 'ok';
            }), 'did not settle');
            const data = online.data(widget);
            assertEqual(data.grafana.health.error, 'auth');
            assertEqual(data.grafana.alerts.error, 'auth');
            const model = prometheusModel(widget.options, data);
            assertEqual(model.rows[0].value, '2');
            assertEqual(model.rows[0].tone, 'good');
            const row = model.rows.find(item => item.label === 'Grafana');
            assertEqual(row.value, 'Auth failed');
            assertEqual(row.tone, 'bad');
            assert(!JSON.stringify(model).includes(TOKEN));
            online.destroy();
        });
    });

    it('stays offline under the headless environment without fetching', async () => {
        await withEnv('WIDGETRY_NO_HOST_ACCESS', '1', async () => {
            const urls = [];
            const online = new Online(() => {}, {
                fetch: url => {
                    urls.push(url);
                    return Promise.resolve([200, '{}']);
                },
                secret: () => TOKEN,
            });
            const widget = promWidget({checks: [check('Up', 'up')],
                grafana_url: 'https://grafana.test'});
            const data = online.data(widget);
            await sleep(20);
            assertEqual(urls, []);
            assertEqual(data.checks[0].error, 'offline');
            assertEqual(data.grafana.health.error, 'offline');
            online.destroy();
        });
    });
});
