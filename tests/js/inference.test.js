// AI inference card: phase 8b review fixes.
//
// R1 (blocking): a LiteLLM address is never probed as a backend. (a) A
//     backend address on the same origin as the LiteLLM address is refused
//     with no request; (b) one GET /health/liveliness precedes /health, and a
//     LiteLLM answer means /health is never called for that address.
// R2: a pre-outage scrape is not shown as current after recovery, and
//     sparklines restart instead of spanning the outage.
// R3: a crash-looping backend shows "Restarting", not "Ready (stale)".
// R4: the metrics-missing hint fits the detected backend.
// R5: multi-engine KV cache uses the fullest engine, not a sum.
//
// The phase 8b test pass adds parser, rate, state-machine, model, secret,
// LiteLLM-isolation, host-check, and headless coverage below.

import GLib from 'gi://GLib';

import {newWidget} from '../../gnome-extension/lib/config.js';
import {
    BLIP_SECONDS, FLAP_LIMIT, FLAP_WINDOW, backendIsLitellm, backendPhase, contextText,
    formatDuration, healthRequest, inferenceLinks, inferenceModel, litellmProbeRequest,
    litellmRequest, metricRates, metricsRequest, minutesText, modelsRequest, originOf,
    parseHealth, parseLitellm, parseMetrics, parseModels, probeVerdict, trackAvailability,
} from '../../gnome-extension/lib/inference.js';
import {Online} from '../../gnome-extension/lib/online.js';
import {plexLoadModel} from '../../gnome-extension/lib/plexload.js';
import {assert, assertEqual, describe, it} from './harness.js';
import {sleep, withEnv} from './helpers.js';

const DIR = 'tests/fixtures/services/inference';
const fixture = name => new TextDecoder().decode(GLib.file_get_contents(`${DIR}/${name}`)[1]);
const responses = JSON.parse(fixture('responses.json'));
const configs = JSON.parse(fixture('configs.json'));
const SECRET = 'sk-inference-test-secret';

const encode = value => new TextEncoder().encode(
    typeof value === 'string' ? value : JSON.stringify(value));
const reply = name => [responses[name].status, encode(responses[name].body)];
const text = name => [200, encode(fixture(name))];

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
    const widget = newWidget('inference');
    widget.id = `inference-${config}`;
    widget.options = {...widget.options, ...configs[config], ...extra};
    return widget;
}

// Routes by path; a route may be a reply, a function, or missing (404).
function router(routes) {
    const calls = [];
    const fetch = (url, request = {}) => {
        calls.push({url, options: request});
        const path = url.replace(/^https?:\/\/[^/]+/, '');
        const route = routes[path];
        const value = typeof route === 'function' ? route(url, request) : route;
        return Promise.resolve(value ?? [404, encode('{"detail":"Not Found"}')]);
    };
    return {fetch, calls};
}

const paths = calls => calls.map(call => call.url.replace(/^https?:\/\/[^/]+/, ''));

describe('inference fixtures', () => {
    it('lists every fixture file in the manifest, and nothing missing', () => {
        const manifest = JSON.parse(fixture('manifest.json'));
        const listed = Object.keys(manifest.files).sort();
        const present = [];
        const dir = GLib.Dir.open(DIR, 0);
        let name;
        while ((name = dir.read_name()) !== null) {
            if (name !== 'manifest.json')
                present.push(name);
        }
        assertEqual(present.sort(), listed);
    });
});

describe('inference LiteLLM guard (R1)', () => {
    it('recognises a backend address on the LiteLLM origin', () => {
        assert(backendIsLitellm(configs['backend-is-litellm']));
        assert(backendIsLitellm(configs['backend-is-litellm-path']));
        assert(!backendIsLitellm(configs['ai-deployment']));
        assert(!backendIsLitellm(configs['vllm-auto']));
        assertEqual(originOf('https://Host.example.test/x'), 'https://host.example.test:443');
        assertEqual(originOf('http://user:pass@host:4000'), '');
    });

    it('classifies the liveness probe answers', () => {
        assertEqual(probeVerdict(...reply('litellm-liveliness')), 'litellm');
        assertEqual(probeVerdict(...reply('vllm-liveliness-missing')), 'backend');
        assertEqual(probeVerdict(...reply('llamacpp-liveliness-unauthorized')), 'backend');
        assertEqual(probeVerdict(...reply('llamacpp-liveliness-loading')), 'backend');
        assertEqual(probeVerdict(null, new Uint8Array()), null);
    });

    it('(a) refuses to probe a backend address equal to the LiteLLM address', async () => {
        await withoutHostOverrides(async () => {
            const {fetch, calls} = router({
                '/health/readiness': reply('litellm-readiness'),
                '/health': reply('litellm-health-unauthorized'),
            });
            const online = new Online(() => {}, {fetch, secret: () => SECRET});
            const widget = loadWidget('backend-is-litellm');
            let data = online.data(widget);
            assert(await waitFor(() => online.data(widget)?.litellm?.state === 'ready'));
            data = online.data(widget);
            assertEqual(data.health.error, 'is-litellm');
            assertEqual(data.health.reason, 'configured');
            // Only LiteLLM's readiness probe: no /health, /v1/models, or /metrics.
            assertEqual(paths(calls), ['/health/readiness']);
            const model = inferenceModel(widget.options, data, new Date());
            assertEqual(model.headline, 'This is LiteLLM');
            assertEqual(model.rows[0].state, 'is-litellm');
            assert(model.rows[0].detail.includes('LiteLLM address'), model.rows[0].detail);
            assertEqual(model.headlineGood, false);
            online.destroy();
        });
    });

    it('(b) never calls /health on an address that answers like LiteLLM', async () => {
        await withoutHostOverrides(async () => {
            const {fetch, calls} = router({
                '/health/liveliness': reply('litellm-liveliness'),
                '/health': reply('litellm-health-unauthorized'),
            });
            const online = new Online(() => {}, {fetch, secret: () => SECRET});
            const widget = loadWidget('backend-points-at-litellm');
            online.data(widget);
            assert(await waitFor(() => online.data(widget)?.health?.error === 'is-litellm'));
            for (let round = 0; round < 3; round++) {
                await sleep(20);
                online.refresh(widget);
                online.data(widget);
                await sleep(20);
            }
            const data = online.data(widget);
            assertEqual(data.health.reason, 'probe');
            assert(paths(calls).every(path => path === '/health/liveliness'), JSON.stringify(paths(calls)));
            // The verdict is cached: one probe, not one per refresh.
            assertEqual(calls.length, 1);
            assert(calls.every(call => !call.options.headers?.Authorization));
            const model = inferenceModel(widget.options, data, new Date());
            assertEqual(model.headline, 'This is LiteLLM');
            assert(model.rows[0].detail.includes('answers like LiteLLM'), model.rows[0].detail);
            online.destroy();
        });
    });

    for (const [backend, probe, health, models] of [
        ['vLLM', 'vllm-liveliness-missing', 'vllm-health-ready', 'vllm-models'],
        ['llama-server', 'llamacpp-liveliness-unauthorized', 'llamacpp-health-ready', 'llamacpp-models'],
    ]) {
        it(`(b) probes once, then uses /health for ${backend}`, async () => {
            await withoutHostOverrides(async () => {
                const {fetch, calls} = router({
                    '/health/liveliness': reply(probe),
                    '/health': reply(health),
                    '/v1/models': reply(models),
                });
                const online = new Online(() => {}, {fetch, secret: () => SECRET});
                const widget = loadWidget('vllm-auto');
                online.data(widget);
                assert(await waitFor(() => online.data(widget)?.health?.state === 'ready'));
                assertEqual(paths(calls).slice(0, 3), ['/health/liveliness', '/health', '/v1/models']);
                await sleep(20);
                online.refresh(widget);
                online.data(widget);
                assert(await waitFor(() => paths(calls).filter(path => path === '/health').length === 2));
                // While the backend stays ready the probe is not repeated.
                assertEqual(paths(calls).filter(path => path === '/health/liveliness').length, 1);
                online.destroy();
            });
        });
    }

    it('(b) rechecks a stale "backend" verdict before /health, even while ready', async () => {
        await withoutHostOverrides(async () => {
            let proxy = false;
            const {fetch, calls} = router({
                '/health/liveliness': () => (proxy
                    ? reply('litellm-liveliness') : reply('vllm-liveliness-missing')),
                '/health': reply('vllm-health-ready'),
                '/v1/models': reply('vllm-models'),
            });
            const online = new Online(() => {}, {fetch, secret: () => SECRET});
            const widget = loadWidget('vllm-auto');
            online.data(widget);
            assert(await waitFor(() => online.data(widget)?.health?.state === 'ready'));
            // Age the cached verdict past its 10 minute freshness, then let a
            // LiteLLM proxy take over the address.
            for (const entry of online._inferenceProbe.values())
                entry.at -= 601;
            proxy = true;
            const before = calls.length;
            await sleep(20);
            online.refresh(widget);
            online.data(widget);
            assert(await waitFor(() => online.data(widget)?.health?.error === 'is-litellm'));
            // The probe came first and /health was never sent to the proxy.
            // (The same refresh also re-reads /metrics while the cached
            // health is still ready.)
            const after = paths(calls.slice(before)).filter(path => path !== '/metrics');
            assertEqual(after, ['/health/liveliness']);
            online.destroy();
        });
    });

    it('(b) sends no /health when the probe gets no answer, and treats it as starting', async () => {
        await withoutHostOverrides(async () => {
            const {fetch, calls} = router({'/health/liveliness': [null, new Uint8Array()]});
            const online = new Online(() => {}, {fetch, secret: () => SECRET});
            const widget = loadWidget('vllm-auto');
            online.data(widget);
            assert(await waitFor(() => online.data(widget)?.health?.error === 'unreachable'));
            assertEqual(paths(calls), ['/health/liveliness']);
            const model = inferenceModel(widget.options, online.data(widget), new Date());
            assertEqual(model.headline, 'Starting');
            online.destroy();
        });
    });
});

describe('inference recovery after an outage (R2)', () => {
    it('does not show a pre-outage scrape or history as current', async () => {
        await withoutHostOverrides(async () => {
            let up = true;
            let release = null;
            let hold = false;
            const {fetch} = router({
                '/health/liveliness': reply('vllm-liveliness-missing'),
                '/health': () => (up ? reply('vllm-health-ready') : [null, new Uint8Array()]),
                '/v1/models': reply('vllm-models'),
                '/metrics': () => (hold
                    ? new Promise(resolve => {
                        release = () => resolve(text('vllm-metrics-later.txt'));
                    })
                    : text('vllm-metrics.txt')),
            });
            const online = new Online(() => {}, {fetch, secret: () => SECRET});
            const widget = loadWidget('vllm-auto');
            online.data(widget);
            assert(await waitFor(() => typeof online.data(widget)?.metrics?.running === 'number'));
            assertEqual(online.data(widget).metrics.history.active, [1]);

            up = false;
            await sleep(20);
            online.refresh(widget);
            online.data(widget);
            assert(await waitFor(() => online.data(widget)?.health?.error === 'unreachable'));
            assertEqual(online.data(widget).metrics, null);

            up = true;
            hold = true;
            await sleep(20);
            online.refresh(widget);
            online.data(widget);
            assert(await waitFor(() => online.data(widget)?.health?.state === 'ready'));
            // The new scrape is in flight: the old one is not presented.
            const pending = online.data(widget).metrics;
            assertEqual(pending.loading, true, JSON.stringify(pending));
            assertEqual(pending.history.active, []);
            assert(await waitFor(() => release !== null));
            release();
            assert(await waitFor(() => typeof online.data(widget)?.metrics?.running === 'number'));
            const fresh = online.data(widget).metrics;
            assertEqual(fresh.history.active, [1]);
            // No rate spans the outage: this is the first sample after it.
            assertEqual(fresh.rates.generation_tps, null);
            online.destroy();
        });
    });
});

describe('inference crash loop (R3)', () => {
    it('shows Restarting after repeated drops, then Ready once stable', () => {
        let state = null;
        let at = 1000;
        for (let index = 0; index < FLAP_LIMIT; index++) {
            state = trackAvailability(state, {state: 'ready'}, at);
            at += 30;
            state = trackAvailability(state, {error: 'unreachable'}, at);
            at += 30;
        }
        state = trackAvailability(state, {state: 'ready'}, at);
        assertEqual(state.drops.length, FLAP_LIMIT);
        const health = {state: 'ready', ...state};
        assertEqual(backendPhase(health, at).phase, 'restarting');
        const model = inferenceModel(configs['vllm-auto'], {health}, new Date(at * 1000));
        assertEqual(model.headline, 'Restarting');
        assertEqual(model.headlineGood, false);
        // Ten quiet minutes later the drops have aged out.
        assertEqual(backendPhase(health, at + 601).phase, 'ready');
        // One outage is a single drop, not a loop.
        let single = trackAvailability(null, {state: 'ready'}, 0);
        for (let time = 30; time < 600; time += 30)
            single = trackAvailability(single, {error: 'unreachable'}, time);
        assertEqual(single.drops.length, 1);
    });
});

describe('inference metrics hints and KV cache (R4, R5)', () => {
    const health = detected => ({state: 'ready', detected, models: [], last_ready: 1, down_since: null});
    const metricsRow = (detected, error) => inferenceModel(configs['vllm-auto'],
        {health: health(detected), metrics: {error}}, new Date())
        .rows.find(row => row.label === 'Metrics');

    it('picks the missing-metrics hint from the backend', () => {
        assert(metricsRow('llamacpp', 'not-enabled').detail.includes('--metrics'));
        assert(!metricsRow('vllm', 'not-enabled').detail.includes('llama-server'));
        assert(metricsRow('vllm', 'unrecognized').detail.includes('no vLLM or llama.cpp series'));
        assert(!metricsRow(null, 'not-found').detail.includes('llama-server'));
    });

    it('shows the fullest engine instead of summing KV cache', () => {
        const page = [
            '# TYPE vllm:kv_cache_usage_perc gauge',
            'vllm:kv_cache_usage_perc{engine="0",model_name="m"} 0.7',
            'vllm:kv_cache_usage_perc{engine="1",model_name="m"} 0.6',
            'vllm:num_requests_running{engine="0",model_name="m"} 2',
            'vllm:num_requests_running{engine="1",model_name="m"} 1',
        ].join('\n');
        const parsed = parseMetrics(page);
        assertEqual(parsed.kv_cache, 0.7);
        assertEqual(parsed.running, 3);
    });
});

// -- Phase 8b test pass -------------------------------------------------------
//
// Parsers over every fixture shape, rates, the slow-start state machine,
// model states, secret placement and cache identity, LiteLLM isolation,
// host checks through the shared _hostChecks helper, and the headless path.

const OTHER_SECRET = 'sk-inference-other-secret';
const fp = value => GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, value, -1).slice(0, 12);
const body = name => encode(responses[name].body);
const close = (actual, expected, epsilon = 0.5) => Math.abs(actual - expected) <= epsilon;
const rowOf = (model, label) => model.rows.find(row => row.label === label);
const PROM_GPU = encode(new TextDecoder().decode(GLib.file_get_contents(
    'tests/fixtures/services/plexload/prometheus-gpu.json')[1]));

// Routes by "host:port/path" first, then by path; anything else is a 404.
function hostRouter(routes) {
    const calls = [];
    const fetch = (url, request = {}) => {
        calls.push({url, options: request});
        const match = /^https?:\/\/([^/]+)(\/[^?]*)?/.exec(url);
        const host = match?.[1] ?? '';
        const path = match?.[2] ?? '/';
        const route = routes[`${host}${path}`] ?? routes[`${host}*`] ?? routes[path];
        const value = typeof route === 'function' ? route(url, request) : route;
        return Promise.resolve(value ?? [404, encode('{"detail":"Not Found"}')]);
    };
    return {fetch, calls};
}

function allKeys(online, widget) {
    return [
        ...(online._keySets.get(widget.id) ?? []),
        ...online._series._series.keys(),
        ...online._inferenceState.keys(), ...online._inferenceSample.keys(),
        ...online._inferenceGood.keys(), ...online._inferenceProbe.keys(),
        ...online._inferenceOutage.keys(),
    ];
}

describe('inference parsers over the fixtures', () => {
    it('parses vLLM and llama-server /health shapes', () => {
        assertEqual(parseHealth(...reply('vllm-health-ready')), {state: 'ready', hint: 'vllm'});
        assertEqual(parseHealth(...reply('vllm-health-dead')).state, 'unhealthy');
        assertEqual(parseHealth(...reply('vllm-starting')), {error: 'unreachable'});
        assertEqual(parseHealth(...reply('llamacpp-health-ready')), {state: 'ready', hint: 'llamacpp'});
        const loading = parseHealth(...reply('llamacpp-health-loading'));
        assertEqual(loading.state, 'loading');
        assertEqual(loading.hint, 'llamacpp');
        assertEqual(loading.message, 'Loading model');
        assertEqual(parseHealth(200, encode('{"status":"weird"}')), {state: 'ready', hint: null});
        assertEqual(parseHealth(401, encode('')), {error: 'auth'});
        assertEqual(parseHealth(403, encode('')), {error: 'auth'});
        assertEqual(parseHealth(404, encode('')), {error: 'not-found'});
        assertEqual(parseHealth(429, encode('')), {error: 'rate-limited'});
        assertEqual(parseHealth(500, encode('')), {error: 'bad-reply'});
    });

    it('parses /v1/models identity and backend hints', () => {
        const vllm = parseModels(body('vllm-models'));
        assertEqual(vllm.hint, 'vllm');
        assertEqual(vllm.models, [{id: 'qwen4-35b-a3b', owned_by: 'vllm', context: 655360}]);
        const llama = parseModels(body('llamacpp-models'));
        assertEqual(llama.hint, 'llamacpp');
        assertEqual(llama.models[0].id, 'qwen4-35b-a3b');
        assertEqual(llama.models[0].context, null);
        assertEqual(parseModels(body('vllm-models-unauthorized')), null);
        assertEqual(parseModels(encode('<html>')), null);
        // Control characters are cleaned and the list is capped at 16.
        const many = {data: Array.from({length: 40}, (_, index) => ({id: `m\n${index}`}))};
        const parsed = parseModels(encode(many));
        assertEqual(parsed.models.length, 16);
        assertEqual(parsed.models[0].id, 'm 0');
        assertEqual(parsed.hint, null);
    });

    it('parses vLLM V1, legacy vLLM, and llama.cpp metrics', () => {
        const vllm = parseMetrics(fixture('vllm-metrics.txt'));
        assertEqual(vllm.backend, 'vllm');
        assertEqual(vllm.running, 1);
        assertEqual(vllm.waiting, 0);
        assertEqual(vllm.kv_cache, 0.42);
        assertEqual(vllm.prompt_tokens, 1.2e6);
        assertEqual(vllm.generation_tokens, 90000);
        assertEqual(vllm.requests, 42);
        assertEqual(vllm.latency_sum, 420);
        assertEqual(vllm.latency_count, 42);
        assertEqual(vllm.ttft_count, 42);
        assertEqual(vllm.decode_tps, null);
        const legacy = parseMetrics(fixture('vllm-metrics-legacy.txt'));
        assertEqual(legacy.backend, 'vllm');
        assertEqual(legacy.kv_cache, 0);
        assertEqual(legacy.requests, null);
        assertEqual(legacy.latency_count, null);
        const llama = parseMetrics(fixture('llamacpp-metrics.txt'));
        assertEqual(llama.backend, 'llamacpp');
        assertEqual(llama.running, 1);
        assertEqual(llama.waiting, 0);
        assertEqual(llama.generation_tokens, 8123);
        assertEqual(llama.decode_tps, 64.7);
        // llama-server reports no request counter, latency, or KV cache here.
        assertEqual(llama.requests, null);
        assertEqual(llama.latency_sum, null);
        assertEqual(llama.kv_cache, null);
    });

    it('returns null for missing or unrelated metrics', () => {
        assertEqual(parseMetrics(fixture('unrelated-metrics.txt')), null);
        assertEqual(parseMetrics(''), null);
        assertEqual(parseMetrics(encode('<!doctype html><title>x</title>')), null);
        assertEqual(parseMetrics(body('llamacpp-metrics-disabled')), null);
    });

    it('keeps KV cache per engine and clamps it to 0-1', () => {
        const legacy = parseMetrics([
            'vllm:gpu_cache_usage_perc{engine="0"} 0.2',
            'vllm:gpu_cache_usage_perc{engine="1"} 0.9',
        ].join('\n'));
        assertEqual(legacy.kv_cache, 0.9);
        // The current name wins over the legacy one when both appear.
        const both = parseMetrics([
            'vllm:kv_cache_usage_perc{engine="0"} 0.3',
            'vllm:gpu_cache_usage_perc{engine="0"} 0.8',
        ].join('\n'));
        assertEqual(both.kv_cache, 0.3);
        assertEqual(parseMetrics('vllm:kv_cache_usage_perc{engine="0"} 1.7').kv_cache, 1);
        assertEqual(parseMetrics('llamacpp:kv_cache_usage_ratio 0.25').kv_cache, 0.25);
    });

    it('parses LiteLLM readiness and liveliness shapes', () => {
        const ready = parseLitellm(...reply('litellm-readiness'));
        assertEqual(ready.state, 'ready');
        assertEqual(ready.version, '1.108.26');
        const unhealthy = parseLitellm(...reply('litellm-readiness-unhealthy'));
        assertEqual(unhealthy.state, 'unhealthy');
        assertEqual(unhealthy.message, 'Service Unhealthy (database not reachable)');
        assertEqual(parseLitellm(...reply('litellm-readiness-missing')), {error: 'not-found'});
        assertEqual(parseLitellm(...reply('litellm-liveliness'), '/health/liveliness').state, 'live');
        assertEqual(parseLitellm(...reply('litellm-unreachable')), {error: 'unreachable'});
        assertEqual(parseLitellm(...reply('litellm-html')), {error: 'bad-reply'});
        assertEqual(parseLitellm(...reply('litellm-html'), '/health/liveliness'), {error: 'bad-reply'});
        assertEqual(parseLitellm(...reply('litellm-health-unauthorized')), {error: 'auth'});
        assertEqual(parseLitellm(200, encode('{"db":"x"}')), {error: 'bad-reply'});
        // A backend's own 2xx /health is never a LiteLLM liveness answer.
        assertEqual(probeVerdict(...reply('llamacpp-health-ready')), 'backend');
        assertEqual(probeVerdict(...reply('litellm-html')), 'backend');
    });
});

describe('inference requests and the API key', () => {
    it('sends the key only as a Bearer header to /v1/models and /metrics', () => {
        const base = 'http://127.0.0.1:8000';
        for (const request of [healthRequest(base), litellmRequest(base),
            litellmRequest(base, '/health/liveliness'), litellmProbeRequest(base)]) {
            assertEqual(request.method, 'GET');
            assertEqual(request.body, null);
            assertEqual(request.headers.Authorization, undefined);
        }
        assertEqual(litellmProbeRequest(base).url, `${base}/health/liveliness`);
        for (const request of [modelsRequest(base, SECRET), metricsRequest(base, SECRET)]) {
            assertEqual(request.method, 'GET');
            assertEqual(request.body, null);
            assertEqual(request.headers.Authorization, `Bearer ${SECRET}`);
            assert(!request.url.includes(SECRET), request.url);
        }
        assertEqual(modelsRequest(base, '').headers.Authorization, undefined);
        assertEqual(metricsRequest(base, null).headers.Authorization, undefined);
        // A reverse-proxy prefix is kept; credentials, query, or fragment are refused.
        assertEqual(healthRequest('https://ai.example.test/vllm/').url,
            'https://ai.example.test/vllm/health');
        assertEqual(healthRequest('http://user:pass@127.0.0.1:8000'), null);
        assertEqual(modelsRequest('http://127.0.0.1:8000/?key=x', SECRET), null);
        assertEqual(metricsRequest('ftp://127.0.0.1', SECRET), null);
    });
});

describe('inference rates', () => {
    it('computes vLLM rates over a 30 s window', () => {
        const before = {...parseMetrics(fixture('vllm-metrics.txt')), at: 1000};
        const after = {...parseMetrics(fixture('vllm-metrics-later.txt')), at: 1030};
        const rates = metricRates(before, after);
        assertEqual(rates.window, 30);
        assertEqual(rates.generation_tps, 100);
        assertEqual(rates.prompt_tps, 100);
        assertEqual(rates.request_rate, 4);
        assertEqual(rates.latency, 10);
        assertEqual(rates.latency_window, true);
        assert(close(rates.ttft, 0.5, 1e-9), String(rates.ttft));
    });

    it('computes llama-server token rate with no request rate or latency', () => {
        const before = {...parseMetrics(fixture('llamacpp-metrics.txt')), at: 0};
        const after = {...parseMetrics(fixture('llamacpp-metrics-later.txt')), at: 30};
        const rates = metricRates(before, after);
        assertEqual(rates.generation_tps, 60);
        assertEqual(rates.prompt_tps, 0);
        assertEqual(rates.request_rate, null);
        assertEqual(rates.latency, null);
        assertEqual(rates.ttft, null);
    });

    it('uses lifetime latency without a window and skips resets and backend swaps', () => {
        const first = {...parseMetrics(fixture('vllm-metrics.txt')), at: 0};
        const lifetime = metricRates(null, first);
        assertEqual(lifetime.latency, 10);
        assertEqual(lifetime.latency_window, false);
        assertEqual(lifetime.generation_tps, null);
        // Counter went down: the backend restarted, so this window is skipped.
        const reset = metricRates({...parseMetrics(fixture('vllm-metrics-later.txt')), at: 0},
            {...first, at: 30});
        assertEqual(reset.generation_tps, null);
        assertEqual(reset.request_rate, null);
        assertEqual(reset.latency_window, false);
        const swap = metricRates({...parseMetrics(fixture('llamacpp-metrics.txt')), at: 0},
            {...first, at: 30});
        assertEqual(swap.window, null);
        assertEqual(swap.generation_tps, null);
        // Sub-second windows produce no rate.
        assertEqual(metricRates({...first, at: 0}, {...first, at: 0.5}).window, null);
        assertEqual(metricRates(first, null).latency, null);
    });
});

describe('inference slow start and crash loop', () => {
    const failing = (code, downSince, lastReady = null) => ({
        error: code, state: null, down_since: downSince, last_ready: lastReady, drops: [],
    });

    it('shows Starting through the grace period, then Down or Stalled', () => {
        const start = 10000;
        assertEqual(backendPhase(failing('unreachable', start), start + 60).phase, 'starting');
        assertEqual(backendPhase(failing('unreachable', start), start + 25 * 60).phase, 'starting');
        assertEqual(backendPhase(failing('unreachable', start), start + 25 * 60 + 1).phase, 'down');
        const loading = {state: 'loading', down_since: start, last_ready: null, drops: []};
        assertEqual(backendPhase(loading, start + 60).phase, 'starting');
        assertEqual(backendPhase(loading, start + 25 * 60 + 1).phase, 'stalled');
        // A custom grace (llamacpp-explicit uses 5 minutes).
        assertEqual(backendPhase(failing('timeout', start), start + 301, 5).phase, 'down');
        assertEqual(backendPhase(failing('timeout', start), start + 299, 5).phase, 'starting');
        // An unusable value falls back to the default.
        assertEqual(backendPhase(failing('timeout', start), start + 20 * 60, 'x').phase, 'starting');
    });

    it('keeps a ready backend as stale Ready for a short blip only', () => {
        const at = 5000;
        assertEqual(backendPhase(failing('unreachable', at, at - 30), at + BLIP_SECONDS - 1).phase, 'blip');
        assertEqual(backendPhase(failing('unreachable', at, at - 30), at + BLIP_SECONDS).phase, 'starting');
        const model = inferenceModel(configs['vllm-auto'],
            {health: {...failing('unreachable', at, at - 30), detected: 'vllm'}}, new Date((at + 10) * 1000));
        assertEqual(model.headline, 'Ready');
        assertEqual(model.headlineGood, false);
        assert(model.headlineDetail.includes('stale'), model.headlineDetail);
    });

    it('shows configuration failures at once and offline as offline', () => {
        for (const code of ['auth', 'not-found', 'blocked', 'invalid-address'])
            assertEqual(backendPhase(failing(code, 100), 100).phase, 'error');
        assertEqual(backendPhase(failing('offline', 100), 100).phase, 'offline');
        assertEqual(backendPhase(null, 0).phase, 'loading');
        assertEqual(backendPhase({loading: true}, 0).phase, 'loading');
        const model = inferenceModel(configs['vllm-auto'],
            {health: failing('not-found', 100)}, new Date(100000));
        assertEqual(rowOf(model, 'Backend').detail, 'No /health here; check the backend address');
        assertEqual(model.headlineGood, false);
    });

    it('keeps the outage start through later failures', () => {
        let state = trackAvailability(null, {state: 'ready'}, 0);
        state = trackAvailability(state, {error: 'unreachable'}, 30);
        for (let at = 60; at < 3000; at += 30)
            state = trackAvailability(state, {state: 'loading'}, at);
        assertEqual(state.down_since, 30);
        assertEqual(state.last_ready, 0);
        // A cold start (never ready) records no drop.
        let cold = null;
        for (let at = 0; at < 600; at += 30)
            cold = trackAvailability(cold, {error: 'unreachable'}, at);
        assertEqual(cold.drops, []);
        assertEqual(cold.down_since, 0);
        assertEqual(cold.last_ready, null);
    });

    it('ages crash-loop drops out after FLAP_WINDOW and caps them at 10', () => {
        let state = null;
        let at = 0;
        for (let index = 0; index < 15; index++) {
            state = trackAvailability(state, {state: 'ready'}, at++);
            state = trackAvailability(state, {error: 'unreachable'}, at++);
        }
        assertEqual(state.drops.length, 10);
        const down = {...state, error: 'unreachable', state: null};
        const phase = backendPhase(down, at);
        assertEqual(phase.phase, 'restarting');
        assertEqual(phase.drops, 10);
        const model = inferenceModel(configs['vllm-auto'], {health: down}, new Date(at * 1000));
        assertEqual(model.headline, 'Restarting');
        assert(rowOf(model, 'Backend').detail.includes('10 times'), rowOf(model, 'Backend').detail);
        // Two drops are not a loop.
        assertEqual(backendPhase({...down, drops: [at - 10, at - 5]}, at).phase !== 'restarting', true);
        // Once the drops age out the outage is an ordinary one (still in grace).
        assertEqual(backendPhase(down, at + FLAP_WINDOW + 30).phase, 'starting');
        assertEqual(backendPhase(down, at + 25 * 60 + 1).phase, 'down');
    });
});

describe('inference view model', () => {
    const NOW = new Date(2000000 * 1000);
    const nowSeconds = NOW.getTime() / 1000;
    const ready = (extra = {}) => ({
        state: 'ready', error: null, detected: 'vllm', last_ready: nowSeconds, down_since: null,
        drops: [], models: [{id: 'qwen4-35b-a3b', owned_by: 'vllm', context: 655360}], ...extra,
    });

    it('asks for an address and refuses an invalid one', () => {
        assertEqual(inferenceModel({url: ''}, null, NOW).value, 'Add your server');
        const invalid = inferenceModel({url: 'http://u:p@127.0.0.1:8000'}, null, NOW);
        assertEqual(invalid.value, 'Invalid address');
    });

    it('shows identity, vLLM metric rows, and KV cache as not total VRAM', () => {
        const before = {...parseMetrics(fixture('vllm-metrics.txt')), at: 0};
        const after = {...parseMetrics(fixture('vllm-metrics-later.txt')), at: 30};
        const metrics = {...after, rates: metricRates(before, after), history: {active: [1, 1], tokens: [100]}};
        const model = inferenceModel(configs['vllm-auto'], {health: ready(), metrics}, NOW);
        assertEqual(model.headline, 'Ready');
        assertEqual(model.headlineGood, true);
        assertEqual(model.state, 'ok');
        assertEqual(rowOf(model, 'vLLM').detail, 'qwen4-35b-a3b 655K ctx');
        assertEqual(rowOf(model, 'Requests').value, '1 active');
        assert(rowOf(model, 'Requests').detail.includes('4 req/min'), rowOf(model, 'Requests').detail);
        assertEqual(rowOf(model, 'Latency').value, formatDuration(10));
        assert(rowOf(model, 'Latency').detail.includes('first token 500 ms'), rowOf(model, 'Latency').detail);
        assertEqual(rowOf(model, 'Tokens').value, '100 tok/s');
        assertEqual(rowOf(model, 'KV cache').value, '42%');
        assert(rowOf(model, 'KV cache').detail.includes('not total VRAM'));
    });

    it('omits rows llama-server does not report', () => {
        const metrics = {...parseMetrics(fixture('llamacpp-metrics.txt')), rates: metricRates(null, null), history: {}};
        const model = inferenceModel(configs['llamacpp-explicit'],
            {health: ready({detected: 'llamacpp', models: []}), metrics}, NOW);
        assertEqual(model.rows[0].label, 'llama-server');
        assertEqual(model.rows[0].detail, 'Model name not reported');
        assertEqual(rowOf(model, 'Latency'), undefined);
        assertEqual(rowOf(model, 'KV cache'), undefined);
        assertEqual(rowOf(model, 'Tokens').value, '–');
        assert(rowOf(model, 'Tokens').detail.includes('decode avg 64.7 tok/s'), rowOf(model, 'Tokens').detail);
    });

    it('shows no metric rows while not ready, and a mismatch when found', () => {
        const metrics = {...parseMetrics(fixture('vllm-metrics.txt')), rates: {}, history: {}};
        const down = inferenceModel(configs['vllm-auto'], {
            health: {error: 'unreachable', detected: 'vllm', down_since: nowSeconds - 60,
                last_ready: null, drops: []}, metrics}, NOW);
        assertEqual(down.headline, 'Starting');
        assert(down.rows[0].detail.includes('vLLM can take 15–20 min'), down.rows[0].detail);
        assert(down.rows[0].detail.includes('last seen as vLLM'), down.rows[0].detail);
        assertEqual(down.rows.length, 1);
        const mismatch = inferenceModel(configs['llamacpp-explicit'],
            {health: ready({detected: 'vllm'})}, NOW);
        assert(mismatch.rows[0].detail.includes('found vLLM'), mismatch.rows[0].detail);
        const keyless = inferenceModel(configs['vllm-auto'],
            {health: ready({models: null, models_error: 'auth'})}, NOW);
        assertEqual(keyless.rows[0].detail, 'Model list needs the API key');
        const metricsAuth = inferenceModel(configs['vllm-auto'],
            {health: ready(), metrics: {error: 'auth'}}, NOW);
        assertEqual(rowOf(metricsAuth, 'Metrics').detail, 'Enter the backend API key in Widgetry');
    });

    it('marks a LiteLLM failure degraded without touching the backend row', () => {
        const options = configs['ai-deployment'];
        const good = inferenceModel(options,
            {health: ready(), litellm: parseLitellm(...reply('litellm-readiness'))}, NOW);
        assertEqual(good.headlineGood, true);
        assertEqual(rowOf(good, 'LiteLLM').detail, 'Ready · v1.108.26');
        assert(good.headlineDetail.includes('LiteLLM OK'), good.headlineDetail);
        const bad = inferenceModel(options,
            {health: ready(), litellm: parseLitellm(...reply('litellm-readiness-unhealthy'))}, NOW);
        assertEqual(bad.state, 'degraded');
        assertEqual(bad.headlineGood, false);
        assertEqual(bad.headline, 'Ready');
        assertEqual(rowOf(bad, 'vLLM').value, 'Ready');
        assertEqual(rowOf(bad, 'LiteLLM').value, 'Unhealthy');
        const refused = inferenceModel(configs['refused-litellm'],
            {health: ready(), litellm: {invalid: true}}, NOW);
        assertEqual(rowOf(refused, 'LiteLLM').state, 'invalid-address');
        assertEqual(rowOf(refused, 'LiteLLM').link, null);
    });

    it('links the card and rows to Open WebUI, Grafana, then LiteLLM', () => {
        assertEqual(inferenceLinks(configs['ai-deployment']).card, 'http://192.0.2.11:3000/');
        const gpu = inferenceLinks(configs['with-gpu-checks']);
        assertEqual(gpu.card, 'https://grafana.example.test/d/ai/inference');
        assertEqual(gpu.rows, 'https://grafana.example.test/d/ai/inference');
        assertEqual(gpu.litellm, 'http://127.0.0.1:4000/');
        assertEqual(inferenceLinks(configs['vllm-auto']).card, '');
    });

    it('formats durations, minutes, and context sizes', () => {
        assertEqual(formatDuration(0.5), '500 ms');
        assertEqual(formatDuration(-1), '–');
        assertEqual(minutesText(59), '59 s');
        assertEqual(minutesText(1500), '25 min');
        assertEqual(minutesText(3600), '1 h');
        assertEqual(minutesText(3720), '1 h 2 min');
        assertEqual(contextText(655360), '655K ctx');
        assertEqual(contextText(2000000), '2M ctx');
        assertEqual(contextText(512), '512 ctx');
        assertEqual(contextText(0), '');
    });
});

describe('inference online path', () => {
    it('reads vLLM health, models, and metrics; the key goes only in a header', async () => {
        await withoutHostOverrides(async () => {
            let later = false;
            const {fetch, calls} = router({
                '/health/liveliness': reply('vllm-liveliness-missing'),
                '/health': reply('vllm-health-ready'),
                '/v1/models': reply('vllm-models'),
                '/metrics': () => text(later ? 'vllm-metrics-later.txt' : 'vllm-metrics.txt'),
            });
            const online = new Online(() => {}, {fetch, secret: () => SECRET});
            const widget = loadWidget('vllm-auto');
            online.data(widget);
            assert(await waitFor(() => typeof online.data(widget)?.metrics?.running === 'number'));
            // Pretend the first scrape was 30 s ago, then scrape again.
            for (const sample of online._inferenceSample.values())
                sample.at -= 30;
            later = true;
            await sleep(20);
            online.refresh(widget);
            online.data(widget);
            assert(await waitFor(() => typeof online.data(widget)?.metrics?.rates?.generation_tps === 'number'));
            const data = online.data(widget);
            assert(close(data.metrics.rates.generation_tps, 100), String(data.metrics.rates.generation_tps));
            assert(close(data.metrics.rates.request_rate, 4, 0.1), String(data.metrics.rates.request_rate));
            assertEqual(data.metrics.rates.latency, 10);
            assertEqual(data.health.detected, 'vllm');
            assertEqual(data.health.models[0].context, 655360);

            for (const call of calls) {
                const path = call.url.replace(/^https?:\/\/[^/]+/, '');
                assertEqual(call.options.method, 'GET');
                assertEqual(call.options.body, null);
                assertEqual(call.options.allowedHosts, ['127.0.0.1:8000']);
                assert(!call.url.includes(SECRET), call.url);
                const auth = call.options.headers?.Authorization;
                if (path === '/v1/models' || path === '/metrics')
                    assertEqual(auth, `Bearer ${SECRET}`);
                else
                    assertEqual(auth, undefined, `${path} carried the key`);
            }
            assert(paths(calls).every(path => ['/health/liveliness', '/health', '/v1/models', '/metrics'].includes(path)),
                JSON.stringify(paths(calls)));
            const model = inferenceModel(widget.options, data, new Date());
            assert(!JSON.stringify(data).includes(SECRET));
            assert(!JSON.stringify(model).includes(SECRET));
            const keys = allKeys(online, widget);
            assert(keys.every(key => !key.includes(SECRET)), JSON.stringify(keys));
            assert(keys.some(key => key.includes(fp(SECRET))), JSON.stringify(keys));
            online.destroy();
        });
    });

    it('keys the cache by the key fingerprint, so a new key fetches again', async () => {
        await withoutHostOverrides(async () => {
            let secret = SECRET;
            const {fetch, calls} = router({
                '/health/liveliness': reply('vllm-liveliness-missing'),
                '/health': reply('vllm-health-ready'),
                '/v1/models': reply('vllm-models'),
                '/metrics': text('vllm-metrics.txt'),
            });
            const online = new Online(() => {}, {fetch, secret: () => secret});
            const widget = loadWidget('vllm-auto');
            online.data(widget);
            assert(await waitFor(() => typeof online.data(widget)?.metrics?.running === 'number'));
            secret = OTHER_SECRET;
            const before = calls.length;
            online.data(widget);
            assert(await waitFor(() => calls.slice(before).some(call =>
                call.options.headers?.Authorization === `Bearer ${OTHER_SECRET}`)));
            const keys = allKeys(online, widget);
            assert(keys.some(key => key.includes(fp(OTHER_SECRET))), JSON.stringify(keys));
            assert(keys.every(key => !key.includes(SECRET) && !key.includes(OTHER_SECRET)),
                JSON.stringify(keys));
            online.destroy();
        });
    });

    it('sends no Authorization at all without a stored key', async () => {
        await withoutHostOverrides(async () => {
            const {fetch, calls} = router({
                '/health/liveliness': reply('vllm-liveliness-missing'),
                '/health': reply('vllm-health-ready'),
                '/v1/models': reply('vllm-models-unauthorized'),
                '/metrics': [401, encode('{"error":"Unauthorized"}')],
            });
            const online = new Online(() => {}, {fetch, secret: () => null});
            const widget = loadWidget('vllm-auto');
            online.data(widget);
            assert(await waitFor(() => online.data(widget)?.metrics?.error === 'auth'));
            assert(calls.every(call => call.options.headers?.Authorization === undefined));
            const data = online.data(widget);
            assertEqual(data.health.models_error, 'auth');
            const model = inferenceModel(widget.options, data, new Date());
            assertEqual(model.rows[0].value, 'Ready');
            assertEqual(model.rows[0].detail, 'Model list needs the API key');
            assertEqual(rowOf(model, 'Metrics').detail, 'Enter the backend API key in Widgetry');
            assertEqual(rowOf(model, 'Metrics').tone, 'warn');
            online.destroy();
        });
    });

    it('degrades llama-server without --metrics to health only', async () => {
        await withoutHostOverrides(async () => {
            const {fetch} = router({
                '/health/liveliness': reply('llamacpp-liveliness-unauthorized'),
                '/health': reply('llamacpp-health-ready'),
                '/v1/models': reply('llamacpp-models'),
                '/metrics': reply('llamacpp-metrics-disabled'),
            });
            const online = new Online(() => {}, {fetch, secret: () => SECRET});
            const widget = loadWidget('vllm-auto');
            online.data(widget);
            assert(await waitFor(() => online.data(widget)?.metrics?.error === 'not-enabled'));
            const model = inferenceModel(widget.options, online.data(widget), new Date());
            assertEqual(model.rows[0].label, 'llama-server');
            assertEqual(model.headline, 'Ready');
            assertEqual(rowOf(model, 'Metrics').value, 'Not available');
            assert(rowOf(model, 'Metrics').detail.includes('--metrics'));
            online.destroy();
        });
    });

    it('treats an unrelated /metrics page as unrecognized', async () => {
        await withoutHostOverrides(async () => {
            const {fetch} = router({
                '/health/liveliness': reply('vllm-liveliness-missing'),
                '/health': reply('vllm-health-ready'),
                '/v1/models': reply('vllm-models'),
                '/metrics': text('unrelated-metrics.txt'),
            });
            const online = new Online(() => {}, {fetch, secret: () => null});
            const widget = loadWidget('vllm-auto');
            online.data(widget);
            assert(await waitFor(() => online.data(widget)?.metrics?.error === 'unrecognized'));
            const model = inferenceModel(widget.options, online.data(widget), new Date());
            assert(rowOf(model, 'Metrics').detail.includes('no vLLM or llama.cpp series'));
            online.destroy();
        });
    });

    it('shows a loading llama-server as Starting without reading models or metrics', async () => {
        await withoutHostOverrides(async () => {
            const {fetch, calls} = router({
                '/health/liveliness': reply('llamacpp-liveliness-loading'),
                '/health': reply('llamacpp-health-loading'),
            });
            const online = new Online(() => {}, {fetch, secret: () => SECRET});
            const widget = loadWidget('llamacpp-explicit');
            online.data(widget);
            assert(await waitFor(() => online.data(widget)?.health?.state === 'loading'));
            assertEqual(paths(calls), ['/health/liveliness', '/health']);
            const model = inferenceModel(widget.options, online.data(widget), new Date());
            assertEqual(model.headline, 'Starting');
            assert(model.rows[0].detail.startsWith('Loading model'), model.rows[0].detail);
            assert(model.rows[0].detail.includes('llama-server usually loads'), model.rows[0].detail);
            online.destroy();
        });
    });

    it('keeps the outage start across polls and turns Down after the grace', async () => {
        await withoutHostOverrides(async () => {
            const {fetch} = router({'/health/liveliness': [null, new Uint8Array()]});
            const online = new Online(() => {}, {fetch, secret: () => null});
            const widget = loadWidget('llamacpp-explicit');
            online.data(widget);
            assert(await waitFor(() => online.data(widget)?.health?.error === 'unreachable'));
            const since = online.data(widget).health.down_since;
            for (let round = 0; round < 3; round++) {
                await sleep(20);
                online.refresh(widget);
                online.data(widget);
            }
            await sleep(30);
            const data = online.data(widget);
            assertEqual(data.health.down_since, since);
            // llamacpp-explicit has a 5 minute grace.
            const at = since + 5 * 60 + 1;
            assertEqual(inferenceModel(widget.options, data, new Date((since + 120) * 1000)).headline, 'Starting');
            const model = inferenceModel(widget.options, data, new Date(at * 1000));
            assertEqual(model.headline, 'Down');
            assertEqual(model.headlineGood, false);
            online.destroy();
        });
    });

    it('detects a crash loop through repeated recoveries', async () => {
        await withoutHostOverrides(async () => {
            let up = true;
            const {fetch} = router({
                '/health/liveliness': () => (up ? reply('vllm-liveliness-missing') : [null, new Uint8Array()]),
                '/health': () => (up ? reply('vllm-health-ready') : [null, new Uint8Array()]),
                '/v1/models': reply('vllm-models'),
                '/metrics': text('vllm-metrics.txt'),
            });
            const online = new Online(() => {}, {fetch, secret: () => null});
            const widget = loadWidget('vllm-auto');
            online.data(widget);
            assert(await waitFor(() => online.data(widget)?.health?.state === 'ready'));
            for (let round = 0; round < FLAP_LIMIT; round++) {
                up = false;
                await sleep(20);
                online.refresh(widget);
                online.data(widget);
                assert(await waitFor(() => online.data(widget)?.health?.error === 'unreachable'));
                up = true;
                await sleep(20);
                online.refresh(widget);
                online.data(widget);
                assert(await waitFor(() => online.data(widget)?.health?.state === 'ready'));
            }
            const data = online.data(widget);
            assertEqual(data.health.drops.length, FLAP_LIMIT);
            const model = inferenceModel(widget.options, data, new Date());
            assertEqual(model.headline, 'Restarting');
            // Metric rows stay hidden while restarting.
            assertEqual(rowOf(model, 'Requests'), undefined);
            online.destroy();
        });
    });

    it('shows a failed first scrape after recovery instead of hiding it', async () => {
        await withoutHostOverrides(async () => {
            let up = true;
            let enabled = true;
            const {fetch} = router({
                '/health/liveliness': reply('vllm-liveliness-missing'),
                '/health': () => (up ? reply('vllm-health-ready') : reply('vllm-health-dead')),
                '/v1/models': reply('vllm-models'),
                '/metrics': () => (enabled ? text('vllm-metrics.txt') : [501, encode('')]),
            });
            const online = new Online(() => {}, {fetch, secret: () => null});
            const widget = loadWidget('vllm-auto');
            online.data(widget);
            assert(await waitFor(() => typeof online.data(widget)?.metrics?.running === 'number'));
            up = false;
            await sleep(20);
            online.refresh(widget);
            online.data(widget);
            assert(await waitFor(() => online.data(widget)?.health?.state === 'unhealthy'));
            assertEqual(online._inferenceGood.size, 0);
            assertEqual(online._inferenceSample.size, 0);
            up = true;
            enabled = false;
            await sleep(20);
            online.refresh(widget);
            online.data(widget);
            assert(await waitFor(() => online.data(widget)?.metrics?.error === 'not-enabled'),
                JSON.stringify(online.data(widget)?.metrics));
            assertEqual(online._inferenceOutage.size, 0);
            online.destroy();
        });
    });

    it('keeps a recent scrape as stale on a transient failure, not on auth', () => {
        const online = new Online(() => {}, {fetch: () => Promise.resolve([null, null])});
        const good = {...parseMetrics(fixture('vllm-metrics.txt')), updated_at: GLib.get_real_time() / 1e6};
        online._inferenceGood.set('k', good);
        const stale = online._staleMetrics('k', 'timeout');
        assertEqual(stale.stale, true);
        assertEqual(stale.running, 1);
        assertEqual(stale.last_error, 'timeout');
        assertEqual(online._staleMetrics('k', 'auth').error, 'auth');
        assert(!online._inferenceGood.has('k'));
        online._inferenceGood.set('old', {...good, updated_at: 0});
        assertEqual(online._staleMetrics('old', 'unreachable').error, 'unreachable');
        online.destroy();
    });

    it('re-probes an expired LiteLLM verdict and resumes /health when it is gone', async () => {
        await withoutHostOverrides(async () => {
            let proxy = true;
            const {fetch, calls} = router({
                '/health/liveliness': () => (proxy ? reply('litellm-liveliness') : reply('vllm-liveliness-missing')),
                '/health': () => (proxy ? reply('litellm-health-unauthorized') : reply('vllm-health-ready')),
                '/v1/models': reply('vllm-models'),
            });
            const online = new Online(() => {}, {fetch, secret: () => SECRET});
            const widget = loadWidget('backend-points-at-litellm');
            online.data(widget);
            assert(await waitFor(() => online.data(widget)?.health?.error === 'is-litellm'));
            for (const entry of online._inferenceProbe.values())
                entry.at -= 601;
            proxy = false;
            await sleep(20);
            online.refresh(widget);
            online.data(widget);
            assert(await waitFor(() => online.data(widget)?.health?.state === 'ready'));
            const sequence = paths(calls);
            assertEqual(sequence.slice(0, 3), ['/health/liveliness', '/health/liveliness', '/health']);
            online.destroy();
        });
    });
});


describe('inference LiteLLM row and host checks', () => {
    for (const [name, readiness, liveliness, state] of [
        ['healthy', reply('litellm-readiness'), null, 'ok'],
        ['unhealthy', reply('litellm-readiness-unhealthy'), null, 'unhealthy'],
        ['fallback to liveliness', reply('litellm-readiness-missing'), reply('litellm-liveliness'), 'ok'],
        ['unreachable', reply('litellm-unreachable'), null, 'unreachable'],
        ['HTML', reply('litellm-html'), null, 'bad-reply'],
    ]) {
        it(`keeps the backend row when LiteLLM is ${name}, and sends it no key`, async () => {
            await withoutHostOverrides(async () => {
                const {fetch, calls} = hostRouter({
                    '192.0.2.11:8000/health/liveliness': reply('vllm-liveliness-missing'),
                    '192.0.2.11:8000/health': reply('vllm-health-ready'),
                    '192.0.2.11:8000/v1/models': reply('vllm-models'),
                    '192.0.2.11:8000/metrics': text('vllm-metrics.txt'),
                    '192.0.2.10:4000/health/readiness': readiness,
                    '192.0.2.10:4000/health/liveliness': liveliness ?? [404, encode('')],
                    '192.0.2.10:4000/health': reply('litellm-health-unauthorized'),
                });
                const online = new Online(() => {}, {fetch, secret: () => SECRET});
                const widget = loadWidget('ai-deployment');
                online.data(widget);
                assert(await waitFor(() => {
                    const data = online.data(widget);
                    return data?.health?.state === 'ready' && data.litellm && !data.litellm.loading &&
                        typeof data.metrics?.running === 'number';
                }), JSON.stringify(online.data(widget)));
                const data = online.data(widget);
                const model = inferenceModel(widget.options, data, new Date());
                assertEqual(rowOf(model, 'vLLM').value, 'Ready');
                assertEqual(rowOf(model, 'Requests').value, '1 active');
                assertEqual(rowOf(model, 'LiteLLM').state, state);
                assertEqual(model.headlineGood, state === 'ok');
                const litellmCalls = calls.filter(call => call.url.includes('192.0.2.10:4000'));
                assert(litellmCalls.length >= 1);
                for (const call of litellmCalls) {
                    assertEqual(call.options.headers?.Authorization, undefined);
                    assertEqual(call.options.allowedHosts, ['192.0.2.10:4000']);
                    assert(!call.url.endsWith(':4000/health'), 'LiteLLM /health was called');
                }
                if (liveliness)
                    assertEqual(rowOf(model, 'LiteLLM').detail, 'Alive (no readiness endpoint)');
                online.destroy();
            });
        });
    }

    it('never fetches a refused LiteLLM address', async () => {
        await withoutHostOverrides(async () => {
            const {fetch, calls} = hostRouter({
                '127.0.0.1:8000/health/liveliness': reply('vllm-liveliness-missing'),
                '127.0.0.1:8000/health': reply('vllm-health-ready'),
                '127.0.0.1:8000/v1/models': reply('vllm-models'),
                '127.0.0.1:8000/metrics': text('vllm-metrics.txt'),
            });
            const online = new Online(() => {}, {fetch, secret: () => null});
            const widget = loadWidget('refused-litellm');
            online.data(widget);
            assert(await waitFor(() => typeof online.data(widget)?.metrics?.running === 'number'));
            assertEqual(online.data(widget).litellm, {invalid: true});
            assert(calls.every(call => call.url.startsWith('http://127.0.0.1:8000/')), JSON.stringify(paths(calls)));
            assert(!JSON.stringify(online.data(widget)).includes('pass@'));
            online.destroy();
        });
    });

    it('reads GPU host checks through the shared helper without the key', async () => {
        await withoutHostOverrides(async () => {
            const {fetch, calls} = hostRouter({
                '127.0.0.1:8000/health/liveliness': reply('vllm-liveliness-missing'),
                '127.0.0.1:8000/health': reply('vllm-health-ready'),
                '127.0.0.1:8000/v1/models': reply('vllm-models'),
                '127.0.0.1:8000/metrics': text('vllm-metrics.txt'),
                '127.0.0.1:4000/health/readiness': reply('litellm-readiness'),
                '127.0.0.1:9091*': [200, PROM_GPU],
            });
            const online = new Online(() => {}, {fetch, secret: () => SECRET});
            const widget = loadWidget('with-gpu-checks');
            online.data(widget);
            assert(await waitFor(() => {
                const data = online.data(widget);
                return data?.checks?.length === 1 && data.checks[0].state === 'ok' &&
                    typeof data.metrics?.running === 'number' && data.litellm?.state === 'ready';
            }), JSON.stringify(online.data(widget)));
            const data = online.data(widget);
            assertEqual(data.prometheus, {base: 'http://127.0.0.1:9091'});
            const model = inferenceModel(widget.options, data, new Date());
            assert(rowOf(model, 'GPU').value.startsWith('64'), rowOf(model, 'GPU').value);
            assertEqual(rowOf(model, 'GPU').link, 'https://grafana.example.test/d/ai/inference');
            assertEqual(model.headlineGood, true);
            const promCalls = calls.filter(call => call.url.includes(':9091'));
            assertEqual(promCalls.length, 1);
            for (const call of promCalls) {
                assert(!JSON.stringify(call).includes(SECRET), 'key sent to Prometheus');
                assertEqual(call.options.allowedHosts, ['127.0.0.1:9091']);
            }
            // The same helper, given the same options, serves Plex Server Load.
            const plexWidget = newWidget('plex_load');
            const sameChecks = online._hostChecks(plexWidget, widget.options);
            assertEqual(sameChecks.prometheus, {base: 'http://127.0.0.1:9091'});
            assertEqual(sameChecks.checks.length, 1);
            online.destroy();
        });
    });

    it('reports a refused Prometheus address without fetching it', async () => {
        await withoutHostOverrides(async () => {
            const {fetch, calls} = hostRouter({
                '127.0.0.1:8000/health/liveliness': reply('vllm-liveliness-missing'),
                '127.0.0.1:8000/health': reply('vllm-health-ready'),
                '127.0.0.1:8000/v1/models': reply('vllm-models'),
                '127.0.0.1:8000/metrics': text('vllm-metrics.txt'),
                '127.0.0.1:4000/health/readiness': reply('litellm-readiness'),
            });
            const online = new Online(() => {}, {fetch, secret: () => null});
            const widget = loadWidget('with-gpu-checks', {prometheus_url: 'http://u:p@127.0.0.1:9091'});
            online.data(widget);
            assert(await waitFor(() => typeof online.data(widget)?.metrics?.running === 'number'));
            assertEqual(online.data(widget).prometheus, {invalid: true});
            assertEqual(online.data(widget).checks, []);
            assert(calls.every(call => !call.url.includes(':9091')));
            online.destroy();
        });
    });

    it('shows the same host rows for Plex Server Load and AI inference', () => {
        const at = Date.now() / 1000;
        const options = configs['with-gpu-checks'];
        const checks = [{label: 'GPU', state: 'critical', value: 99, last_success: at, history: []}];
        const inference = inferenceModel(options, {
            health: {state: 'ready', detected: 'vllm', models: [], last_ready: at, down_since: null, drops: []},
            checks, prometheus: {base: 'http://127.0.0.1:9091'},
        }, new Date(at * 1000));
        const plex = plexLoadModel({media_provider: 'plex', url: 'http://127.0.0.1:32400', ...options}, {
            plex: {sessions: [], updated_at: at}, checks, prometheus: {base: 'http://127.0.0.1:9091'},
        }, new Date(at * 1000));
        const strip = row => ({label: row.label, value: row.value, state: row.state, link: row.link});
        assertEqual(strip(rowOf(inference, 'GPU')), strip(rowOf(plex, 'GPU')));
        assertEqual(inference.state, 'critical');
        assertEqual(plex.state, 'critical');
    });
});

describe('inference headless environment', () => {
    it('makes no request and never shows green offline', async () => {
        await withEnv('WIDGETRY_WEATHER_OFFLINE', '1', async () => {
            const {fetch, calls} = router({'/health': reply('vllm-health-ready')});
            const online = new Online(() => {}, {fetch, secret: () => SECRET});
            const widget = loadWidget('with-gpu-checks');
            const data = online.data(widget);
            await sleep(30);
            assertEqual(calls.length, 0);
            assertEqual(data.health.error, 'offline');
            const model = inferenceModel(widget.options, data, new Date());
            assertEqual(model.headlineGood, false);
            assertEqual(model.rows[0].state, 'offline');
            online.destroy();
        });
    });

    it('still refuses a LiteLLM backend address without any request', async () => {
        await withEnv('WIDGETRY_WEATHER_OFFLINE', '1', async () => {
            const {fetch, calls} = router({});
            const online = new Online(() => {}, {fetch, secret: () => SECRET});
            const widget = loadWidget('backend-is-litellm-path');
            const data = online.data(widget);
            await sleep(30);
            assertEqual(calls.length, 0);
            assertEqual(data.health.error, 'is-litellm');
            online.destroy();
        });
    });
});
