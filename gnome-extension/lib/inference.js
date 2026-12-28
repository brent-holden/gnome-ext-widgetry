// AI inference server status: a vLLM or llama-server backend, an optional
// LiteLLM proxy, and optional host checks from Prometheus.
//
// Only read-only status endpoints are used: the backend's /health,
// /v1/models (model identity), and /metrics, and LiteLLM's public
// /health/readiness (or /health/liveliness). LiteLLM's /health is never
// called because it sends a real request to every configured model, and no
// completion is ever sent to make the card look alive. Request, latency,
// token, and KV-cache rows exist only when the backend's /metrics reports
// them; otherwise the card degrades to health and model identity.
//
// A LiteLLM address is never probed as a backend: LiteLLM's /health sends a
// real request to every model. The card refuses a backend address on the
// same origin as the configured LiteLLM address, and before the first
// /health on any address (and after every outage) it sends one GET
// /health/liveliness; a LiteLLM-shaped answer means /health is never called
// there. vLLM answers that path 404, llama-server 404/401/503.
//
// One backend URL is probed. vLLM and llama-server share port 8000 in the
// reference deployment and never run together, so the card reports the one
// backend it finds there (or the one configured) rather than assuming both.
//
// vLLM can take 15-20 minutes to load a large model, and it does not answer
// at all while it does. A backend that stops answering is therefore shown as
// "Starting" for a configurable grace period, measured from when the card
// first saw it fail, and only then as "Down". There are no notifications for
// this card, so a slow start cannot become a notification storm, and the
// state changes at most once per outage instead of flapping each poll.

import {hostRows} from './plexload.js';
import {
    FAILURES, dashboardLink, formatNumber, parseTextMetrics, serviceBase, stateLabel,
} from './prometheus.js';
import {sparklineText} from './series.js';

export const BACKENDS = ['auto', 'vllm', 'llamacpp'];
export const BACKEND_NAMES = {vllm: 'vLLM', llamacpp: 'llama-server'};
export const DEFAULT_INFERENCE_URL = 'http://127.0.0.1:8000';
export const DEFAULT_STARTUP_MINUTES = 25;
// Health and metrics are polled at most every 15 seconds; LiteLLM every 30.
export const HEALTH_MIN_INTERVAL = 15;
export const METRICS_MIN_INTERVAL = 15;
export const LITELLM_MIN_INTERVAL = 30;
// The model list rarely changes while a backend is up; re-read it at most
// every five minutes, and after every restart.
export const MODELS_MAX_AGE = 300;
// A backend that was ready and misses a poll or two keeps showing its last
// state (marked stale) for this long before it becomes "Starting".
export const BLIP_SECONDS = 75;
// Three or more ready-to-failed drops within ten minutes is a crash loop,
// shown as "Restarting" instead of an alternating Ready/stale.
export const FLAP_WINDOW = 600;
export const FLAP_LIMIT = 3;

const TRANSIENT = ['unreachable', 'timeout', 'unhealthy', 'rate-limited', 'bad-reply'];

const clean = (value, maximum = 120) => (typeof value === 'string' || typeof value === 'number'
    ? String(value).replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maximum)
    : '');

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

export function backendChoice(id) {
    return BACKENDS.includes(id) ? id : 'auto';
}

export function backendName(id) {
    return BACKEND_NAMES[id] ?? 'Backend';
}

// Same rules as the Prometheus address: an explicit http(s) URL without
// credentials, query, or fragment; a reverse-proxy path prefix is kept.
export const inferenceBase = serviceBase;

const bearer = token => (typeof token === 'string' && token
    ? {Authorization: `Bearer ${token}`} : {});

// The API key is never sent to /health: it is not needed there, and a
// backend URL mistakenly pointed at LiteLLM must not turn the health probe
// into an authenticated LiteLLM /health call (which queries every model).
export function healthRequest(base) {
    const root = inferenceBase(base);
    return root ? {
        url: `${root}/health`, method: 'GET', body: null,
        headers: {Accept: 'application/json, text/plain;q=0.9, */*;q=0.1'},
    } : null;
}

export function modelsRequest(base, token = '') {
    const root = inferenceBase(base);
    return root ? {
        url: `${root}/v1/models`, method: 'GET', body: null,
        headers: {Accept: 'application/json', ...bearer(token)},
    } : null;
}

export function metricsRequest(base, token = '') {
    const root = inferenceBase(base);
    return root ? {
        url: `${root}/metrics`, method: 'GET', body: null,
        headers: {Accept: 'text/plain; version=0.0.4, */*;q=0.1', ...bearer(token)},
    } : null;
}

// LiteLLM's readiness and liveness probes are public. No key is sent.
export function litellmRequest(base, path = '/health/readiness') {
    const root = inferenceBase(base);
    return root ? {
        url: `${root}${path}`, method: 'GET', body: null,
        headers: {Accept: 'application/json'},
    } : null;
}

// scheme://host:port, lower-cased, for comparing two configured addresses.
export function originOf(url) {
    const root = inferenceBase(url);
    const match = /^(https?):\/\/([^/]+)/i.exec(root);
    if (!match)
        return '';
    const scheme = match[1].toLowerCase();
    let host = match[2].toLowerCase();
    if (!/:\d+$/.test(host) || host.endsWith(']'))
        host = `${host}:${scheme === 'https' ? 443 : 80}`;
    return `${scheme}://${host}`;
}

// True when the backend address points at the configured LiteLLM proxy.
export function backendIsLitellm(options) {
    const backend = originOf(options?.url);
    return Boolean(backend) && backend === originOf(options?.litellm_url);
}

// The one safe probe sent before /health: LiteLLM's public liveness path.
export function litellmProbeRequest(base) {
    return litellmRequest(base, '/health/liveliness');
}

// Verdict of that probe: 'litellm' (never call /health here), 'backend'
// (any other answer), or null (no answer; probe again next time).
export function probeVerdict(status, payload) {
    if (status === null || status === undefined)
        return null;
    const parsed = parseLitellm(status, payload, '/health/liveliness');
    return parsed.state === 'live' ? 'litellm' : 'backend';
}

// LiteLLM serves its Swagger docs at the proxy root.
export function litellmDocsUrl(base) {
    const root = inferenceBase(base);
    return root ? `${root}/` : '';
}

// -- Backend health --------------------------------------------------------
//
// vLLM answers 200 with an empty body when ready (and 503 when its engine is
// dead); while loading it is not listening at all. llama-server answers
// {"status":"ok"} when ready and 503 {"error":{"message":"Loading model"}}
// while loading. Returns {state, hint, message} or {error}.
export function parseHealth(status, payload) {
    if (status === null || status === undefined)
        return {error: 'unreachable'};
    const text = decodeText(payload).trim();
    const json = decodeJson(payload);
    if (status >= 200 && status < 300) {
        if (!text)
            return {state: 'ready', hint: 'vllm'};
        if (json && typeof json === 'object' && json.status === 'ok')
            return {state: 'ready', hint: 'llamacpp'};
        return {state: 'ready', hint: null};
    }
    if (status === 503) {
        const message = clean(json?.error?.message ?? json?.message ?? '');
        if (/loading/i.test(message))
            return {state: 'loading', hint: 'llamacpp', message};
        return {state: 'unhealthy', hint: null, message};
    }
    if (status === 401 || status === 403)
        return {error: 'auth'};
    if (status === 404)
        return {error: 'not-found'};
    if (status === 429)
        return {error: 'rate-limited'};
    return {error: 'bad-reply'};
}

// /v1/models from either backend: OpenAI's list envelope. vLLM marks its
// entries owned_by "vllm" and adds max_model_len; llama-server uses
// "llamacpp" and a `meta` object. Returns {models, hint} or null.
export function parseModels(payload) {
    const json = decodeJson(payload);
    if (!json || typeof json !== 'object' || !Array.isArray(json.data))
        return null;
    const models = [];
    let hint = null;
    for (const item of json.data.slice(0, 16)) {
        if (!item || typeof item !== 'object')
            continue;
        const id = clean(item.id);
        if (!id)
            continue;
        const owner = clean(item.owned_by, 40).toLowerCase();
        if (!hint && owner === 'vllm')
            hint = 'vllm';
        else if (!hint && (owner === 'llamacpp' || owner === 'llama.cpp'))
            hint = 'llamacpp';
        const context = Number.isInteger(item.max_model_len) && item.max_model_len > 0
            ? item.max_model_len : null;
        models.push({id, owned_by: owner, context});
    }
    return {models, hint};
}

// -- Backend metrics -------------------------------------------------------

const VLLM = {
    running: ['vllm:num_requests_running'],
    waiting: ['vllm:num_requests_waiting'],
    // Renamed in newer vLLM releases; both are a 0-1 fraction.
    kv_cache: ['vllm:kv_cache_usage_perc', 'vllm:gpu_cache_usage_perc'],
    prompt_tokens: ['vllm:prompt_tokens_total'],
    generation_tokens: ['vllm:generation_tokens_total'],
    requests: ['vllm:request_success_total'],
    latency_sum: ['vllm:e2e_request_latency_seconds_sum'],
    latency_count: ['vllm:e2e_request_latency_seconds_count'],
    ttft_sum: ['vllm:time_to_first_token_seconds_sum'],
    ttft_count: ['vllm:time_to_first_token_seconds_count'],
};

const LLAMACPP = {
    running: ['llamacpp:requests_processing'],
    waiting: ['llamacpp:requests_deferred'],
    kv_cache: ['llamacpp:kv_cache_usage_ratio'],
    prompt_tokens: ['llamacpp:prompt_tokens_total'],
    generation_tokens: ['llamacpp:tokens_predicted_total'],
    // Average generation speed reported by llama-server itself.
    decode_tps: ['llamacpp:predicted_tokens_seconds'],
};

export const METRIC_NAMES = {vllm: VLLM, llamacpp: LLAMACPP};

// KV cache is a per-engine fraction: with several engines (data parallel)
// the fullest one is shown; summing would invent a false 100%.
function maxOf(samples, names) {
    for (const name of names) {
        let worst = null;
        for (const sample of samples) {
            if (sample.name === name && Number.isFinite(sample.value))
                worst = Math.max(worst ?? -Infinity, sample.value);
        }
        if (worst !== null)
            return worst;
    }
    return null;
}

function sumOf(samples, names) {
    for (const name of names) {
        let total = null;
        for (const sample of samples) {
            if (sample.name === name && Number.isFinite(sample.value))
                total = (total ?? 0) + sample.value;
        }
        if (total !== null)
            return total;
    }
    return null;
}

// Prometheus text from either backend. The backend is recognised from the
// metric prefix; anything else (an unrelated exporter, an HTML page) is null.
// Every field is null unless the backend actually reported it.
export function parseMetrics(payload) {
    const text = decodeText(payload);
    if (!text.trim())
        return null;
    const {samples} = parseTextMetrics(text);
    const vllm = samples.filter(sample => sample.name.startsWith('vllm:')).length;
    const llamacpp = samples.filter(sample => sample.name.startsWith('llamacpp:')).length;
    if (!vllm && !llamacpp)
        return null;
    const backend = vllm >= llamacpp ? 'vllm' : 'llamacpp';
    const names = METRIC_NAMES[backend];
    const result = {backend};
    for (const field of ['running', 'waiting', 'kv_cache', 'prompt_tokens', 'generation_tokens',
        'requests', 'latency_sum', 'latency_count', 'ttft_sum', 'ttft_count', 'decode_tps'])
        result[field] = names[field] ? (field === 'kv_cache' ? maxOf : sumOf)(samples, names[field]) : null;
    if (result.kv_cache !== null)
        result.kv_cache = Math.max(0, Math.min(1, result.kv_cache));
    return result;
}

function delta(previous, current, field) {
    const before = previous?.[field];
    const after = current?.[field];
    if (typeof before !== 'number' || typeof after !== 'number')
        return null;
    // A counter that went down means the backend restarted; skip the window.
    return after >= before ? after - before : null;
}

// Rates between two scrapes of the same backend (counters only move
// forward; a reset skips one window). Latency is the mean over the window
// when requests finished in it, else the lifetime mean, flagged as such.
export function metricRates(previous, current) {
    const rates = {
        window: null, request_rate: null, prompt_tps: null, generation_tps: null,
        latency: null, latency_window: false, ttft: null,
    };
    if (!current)
        return rates;
    const lifetime = (sum, count) => (typeof current[sum] === 'number' &&
        typeof current[count] === 'number' && current[count] > 0
        ? current[sum] / current[count] : null);
    rates.latency = lifetime('latency_sum', 'latency_count');
    rates.ttft = lifetime('ttft_sum', 'ttft_count');
    const window = typeof previous?.at === 'number' && typeof current.at === 'number'
        ? current.at - previous.at : 0;
    if (!previous || previous.backend !== current.backend || !(window >= 1))
        return rates;
    rates.window = window;
    const requests = delta(previous, current, 'requests');
    if (requests !== null)
        rates.request_rate = requests * 60 / window;
    const prompt = delta(previous, current, 'prompt_tokens');
    if (prompt !== null)
        rates.prompt_tps = prompt / window;
    const generated = delta(previous, current, 'generation_tokens');
    if (generated !== null)
        rates.generation_tps = generated / window;
    const count = delta(previous, current, 'latency_count');
    const sum = delta(previous, current, 'latency_sum');
    if (count && sum !== null) {
        rates.latency = sum / count;
        rates.latency_window = true;
    }
    const ttftCount = delta(previous, current, 'ttft_count');
    const ttftSum = delta(previous, current, 'ttft_sum');
    if (ttftCount && ttftSum !== null)
        rates.ttft = ttftSum / ttftCount;
    return rates;
}

// -- LiteLLM ---------------------------------------------------------------

// /health/readiness answers {"status": "healthy"|"connected", "db": ...,
// "litellm_version": ...}; 503 with a status/error when not ready.
// /health/liveliness answers the string "I'm alive!".
export function parseLitellm(status, payload, path = '/health/readiness') {
    if (status === null || status === undefined)
        return {error: 'unreachable'};
    if (status === 401 || status === 403)
        return {error: 'auth'};
    if (status === 404)
        return {error: 'not-found'};
    if (status === 429)
        return {error: 'rate-limited'};
    const json = decodeJson(payload);
    const text = decodeText(payload).trim();
    if (path === '/health/liveliness') {
        if (status >= 200 && status < 300 && /alive/i.test(typeof json === 'string' ? json : text))
            return {state: 'live', version: ''};
        return status >= 500 ? {state: 'unhealthy', message: ''} : {error: 'bad-reply'};
    }
    if (!json || typeof json !== 'object')
        return status >= 500 ? {state: 'unhealthy', message: ''} : {error: 'bad-reply'};
    const reported = clean(json.status, 40).toLowerCase();
    const version = clean(json.litellm_version, 40);
    const db = clean(json.db, 60);
    if (status >= 200 && status < 300 && ['healthy', 'connected', 'ok'].includes(reported))
        return {state: 'ready', version, db};
    if (status >= 200 && status < 300 && !reported)
        return {error: 'bad-reply'};
    return {
        state: 'unhealthy', version, db,
        // FastAPI wraps LiteLLM's 503 as {"detail": {"error": "..."}}.
        message: clean(json.error ?? json.detail?.error ?? json.detail ?? reported, 120),
    };
}

// -- Availability tracking -------------------------------------------------

// One step of the per-card availability record kept by online.js. A ready
// result clears the outage; any other result starts one (once) and keeps its
// original start time so the "Starting" grace period is not reset by every
// failed poll.
//
// `drops` keeps the times of recent ready-to-failed transitions (within
// FLAP_WINDOW) so a crash loop can be told apart from one outage.
export function trackAvailability(previous, result, at) {
    const before = previous && typeof previous === 'object' ? previous : {};
    const drops = (Array.isArray(before.drops) ? before.drops : [])
        .filter(time => typeof time === 'number' && at - time <= FLAP_WINDOW);
    if (result?.state === 'ready')
        return {last_ready: at, down_since: null, drops};
    const dropped = (before.down_since === null || before.down_since === undefined) &&
        typeof before.last_ready === 'number';
    return {
        last_ready: before.last_ready ?? null,
        down_since: before.down_since ?? at,
        drops: dropped ? [...drops, at].slice(-10) : drops,
    };
}

// The phase shown for the backend: ready, starting (within grace), stalled
// (explicitly loading past the grace period), down, or a configuration
// failure (auth, not-found, blocked, bad reply on a 2xx) shown at once.
export function backendPhase(health, nowSeconds, startupMinutes = DEFAULT_STARTUP_MINUTES) {
    if (!health || health.loading)
        return {phase: 'loading', elapsed: 0};
    if (health.error === 'is-litellm')
        return {phase: 'litellm', code: 'is-litellm', elapsed: 0};
    const drops = (Array.isArray(health.drops) ? health.drops : [])
        .filter(time => typeof time === 'number' && nowSeconds - time <= FLAP_WINDOW);
    if (drops.length >= FLAP_LIMIT)
        return {phase: 'restarting', code: health.error ?? health.state, elapsed: 0, drops: drops.length};
    if (health.state === 'ready')
        return {phase: 'ready', elapsed: 0};
    const code = health.state === 'loading' || health.state === 'unhealthy'
        ? health.state : health.error ?? 'unreachable';
    if (code === 'offline')
        return {phase: 'offline', elapsed: 0};
    if (!['loading', ...TRANSIENT].includes(code))
        return {phase: 'error', code, elapsed: 0};
    const since = typeof health.down_since === 'number' ? health.down_since : nowSeconds;
    const elapsed = Math.max(0, nowSeconds - since);
    const grace = Math.max(1, Number(startupMinutes) || DEFAULT_STARTUP_MINUTES) * 60;
    if (typeof health.last_ready === 'number' && elapsed < BLIP_SECONDS)
        return {phase: 'blip', code, elapsed};
    if (elapsed <= grace)
        return {phase: 'starting', code, elapsed};
    return {phase: code === 'loading' ? 'stalled' : 'down', code, elapsed};
}

// -- Formatting ------------------------------------------------------------

export function minutesText(seconds) {
    const value = Math.max(0, Math.floor(seconds));
    if (value < 60)
        return `${value} s`;
    if (value < 3600)
        return `${Math.floor(value / 60)} min`;
    const hours = Math.floor(value / 3600);
    const minutes = Math.floor(value % 3600 / 60);
    return minutes ? `${hours} h ${minutes} min` : `${hours} h`;
}

export function formatDuration(seconds) {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0)
        return '–';
    if (seconds < 1)
        return `${Math.round(seconds * 1000)} ms`;
    if (seconds < 120)
        return `${formatNumber(seconds)} s`;
    return minutesText(seconds);
}

export function formatRate(value, unit) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
        return '–';
    return `${formatNumber(value)} ${unit}`;
}

export function contextText(tokens) {
    if (!Number.isInteger(tokens) || tokens <= 0)
        return '';
    // Decimal, as model cards and the vLLM/llama.cpp docs write it.
    if (tokens >= 1000000)
        return `${formatNumber(tokens / 1000000)}M ctx`;
    if (tokens >= 1000)
        return `${Math.round(tokens / 1000)}K ctx`;
    return `${tokens} ctx`;
}

// -- View model ------------------------------------------------------------

const MESSAGES = {
    auth: 'The backend refused the request',
    'not-found': 'No /health here; check the backend address',
    blocked: 'A redirect to another host was refused',
    'bad-reply': 'The backend answered with something unexpected',
    'rate-limited': 'The backend is rate limiting requests',
    'invalid-address': 'Remove any user name, password, query, or # part',
};

function startupHint(backend) {
    if (backend === 'vllm')
        return 'vLLM can take 15–20 min to load';
    if (backend === 'llamacpp')
        return 'llama-server usually loads in about a minute';
    return 'large models can take many minutes to load';
}

function backendRow(options, data, detected, nowSeconds, link) {
    const health = data?.health ?? null;
    const name = backendName(detected);
    const startup = Math.max(1, Number(options?.startup_minutes) || DEFAULT_STARTUP_MINUTES);
    const {phase, code, elapsed, drops} = backendPhase(health, nowSeconds, startup);
    const configured = backendChoice(options?.backend);
    const found = health?.detected ?? null;
    const mismatch = configured !== 'auto' && found && found !== configured
        ? `found ${backendName(found)}` : '';
    const models = Array.isArray(health?.models) ? health.models : [];
    const model = models[0] ?? null;
    const identity = [
        model ? model.id : '',
        models.length > 1 ? `+${models.length - 1}` : '',
        contextText(model?.context),
    ].filter(Boolean).join(' ');
    const row = {label: name, link, history: []};
    // While the backend is not answering, its name is the one last seen
    // (auto-detect) or configured; say so instead of implying a live check.
    const lastSeen = configured === 'auto' && detected && code !== 'loading'
        ? ` · last seen as ${name}` : '';
    switch (phase) {
    case 'loading':
        return {...row, value: stateLabel('loading'), detail: 'Checking /health…',
            state: 'loading', phase};
    case 'ready': {
        let detail = identity;
        if (!detail && health.models_error === 'auth')
            detail = 'Model list needs the API key';
        else if (!detail)
            detail = 'Model name not reported';
        return {...row, value: 'Ready', detail: [detail, mismatch].filter(Boolean).join(' · '),
            state: 'ok', tone: 'good', phase, identity};
    }
    case 'blip':
        return {...row, value: 'Ready',
            detail: `stale (${stateLabel(code === 'unhealthy' ? 'unreachable' : code)}) · ` +
                `no answer for ${minutesText(elapsed)}`,
            state: 'ok', tone: 'warn', stale: true, phase};
    case 'starting': {
        const what = code === 'loading' ? 'Loading model' : 'Not answering yet';
        return {...row, value: 'Starting',
            detail: `${what} · ${minutesText(elapsed)} · ${startupHint(detected)}${lastSeen}`,
            state: 'starting', tone: 'warn', phase};
    }
    case 'stalled':
        return {...row, value: 'Stalled',
            detail: `Still loading after ${minutesText(elapsed)}`,
            state: 'down', tone: 'bad', phase};
    case 'down':
        return {...row, value: 'Down',
            detail: `No answer for ${minutesText(elapsed)}` +
                (health?.message ? ` · ${health.message}` : ''),
            state: 'down', tone: 'bad', phase};
    case 'litellm':
        return {...row, label: 'Backend', value: 'This is LiteLLM',
            detail: health?.reason === 'configured'
                ? 'Backend address is your LiteLLM address; enter the vLLM/llama-server address'
                : 'This address answers like LiteLLM; enter the vLLM/llama-server address',
            state: 'is-litellm', tone: 'bad', phase};
    case 'restarting':
        return {...row, value: 'Restarting',
            detail: `Went down ${drops} times in ${minutesText(FLAP_WINDOW)}; check its logs`,
            state: 'restarting', tone: 'bad', phase};
    case 'offline':
        return {...row, value: stateLabel('offline'), detail: 'This computer is offline',
            state: 'offline', tone: 'warn', phase};
    default:
        return {...row, value: stateLabel(code), detail: MESSAGES[code] ?? '',
            state: code, tone: 'bad', phase};
    }
}

function missingHint(error, detected) {
    if (error === 'unrecognized')
        return 'Health only; /metrics has no vLLM or llama.cpp series';
    if (detected === 'llamacpp')
        return 'Health only; start llama-server with --metrics';
    if (detected === 'vllm')
        return 'Health only; vLLM did not serve /metrics';
    return 'Health only; no /metrics at this address';
}

function metricRows(data, link, ready, detected) {
    if (!ready)
        return [];
    const metrics = data?.metrics ?? null;
    if (!metrics || metrics.loading)
        return [];
    if (metrics.error) {
        const auth = metrics.error === 'auth';
        const missing = ['not-found', 'not-enabled', 'unrecognized', 'bad-reply']
            .includes(metrics.error);
        return [{
            label: 'Metrics',
            value: auth ? stateLabel('auth') : missing ? 'Not available' : stateLabel(metrics.error),
            detail: auth ? 'Enter the backend API key in Widgetry'
                : missing ? missingHint(metrics.error, detected)
                    : 'Health only until /metrics answers',
            link, state: 'metrics-missing', tone: auth ? 'warn' : undefined, history: [],
        }];
    }
    const rows = [];
    const rates = metrics.rates ?? {};
    const history = metrics.history ?? {};
    const stale = metrics.stale ? ' · stale' : '';
    if (metrics.running !== null && metrics.running !== undefined) {
        const parts = [];
        if (typeof metrics.waiting === 'number')
            parts.push(`${formatNumber(metrics.waiting)} queued`);
        if (typeof rates.request_rate === 'number')
            parts.push(formatRate(rates.request_rate, 'req/min'));
        const active = Array.isArray(history.active) ? history.active : [];
        rows.push({
            label: 'Requests', value: `${formatNumber(metrics.running)} active`,
            detail: (parts.join(' · ') || 'Active now') + stale, link, state: 'ok',
            tone: metrics.waiting > 0 ? 'warn' : undefined,
            history: active, sparkline: sparklineText(active),
        });
    }
    if (typeof rates.latency === 'number') {
        const detail = [
            typeof rates.ttft === 'number' ? `first token ${formatDuration(rates.ttft)}` : '',
            rates.latency_window ? `last ${minutesText(rates.window)}` : 'average since start',
        ].filter(Boolean).join(' · ');
        rows.push({label: 'Latency', value: formatDuration(rates.latency),
            detail: detail + stale, link, state: 'ok', history: []});
    }
    if (typeof metrics.generation_tokens === 'number' || typeof metrics.decode_tps === 'number') {
        const tokens = Array.isArray(history.tokens) ? history.tokens : [];
        const parts = [
            typeof rates.prompt_tps === 'number' ? `prompt ${formatRate(rates.prompt_tps, 'tok/s')}` : '',
            typeof metrics.decode_tps === 'number' && metrics.decode_tps > 0
                ? `decode avg ${formatRate(metrics.decode_tps, 'tok/s')}` : '',
            typeof rates.window === 'number' ? `last ${minutesText(rates.window)}` : '',
        ].filter(Boolean);
        rows.push({
            label: 'Tokens',
            value: typeof rates.generation_tps === 'number'
                ? formatRate(rates.generation_tps, 'tok/s') : '–',
            detail: (parts.join(' · ') || 'Waiting for a second sample') + stale,
            link, state: 'ok', history: tokens, sparkline: sparklineText(tokens),
        });
    }
    if (typeof metrics.kv_cache === 'number') {
        const percent = metrics.kv_cache * 100;
        rows.push({
            label: 'KV cache', value: `${formatNumber(percent)}%`,
            detail: 'GPU KV cache in use (not total VRAM)' + stale, link, state: 'ok',
            tone: percent >= 95 ? 'warn' : undefined, history: [],
        });
    }
    return rows;
}

function litellmRow(options, data) {
    const entered = typeof options?.litellm_url === 'string' && options.litellm_url.trim() !== '';
    if (!entered)
        return null;
    const base = inferenceBase(options.litellm_url);
    const link = litellmDocsUrl(options.litellm_url) || null;
    if (!base || data?.litellm?.invalid) {
        return {label: 'LiteLLM', value: stateLabel('invalid-address'),
            detail: MESSAGES['invalid-address'], link: null, state: 'invalid-address',
            tone: 'bad', history: []};
    }
    const litellm = data?.litellm ?? null;
    if (!litellm || litellm.loading) {
        return {label: 'LiteLLM', value: stateLabel('loading'), detail: 'Checking readiness…',
            link, state: 'loading', history: []};
    }
    if (litellm.error) {
        return {label: 'LiteLLM', value: stateLabel(litellm.error),
            detail: litellm.error === 'not-found' ? 'No readiness endpoint at this address'
                : 'The proxy did not answer its readiness check',
            link, state: litellm.error, tone: litellm.error === 'offline' ? 'warn' : 'bad',
            history: []};
    }
    if (litellm.state === 'unhealthy') {
        return {label: 'LiteLLM', value: 'Unhealthy',
            detail: litellm.message || 'Readiness check failed', link,
            state: 'unhealthy', tone: 'bad', history: []};
    }
    const detail = [
        litellm.state === 'live' ? 'Alive (no readiness endpoint)' : 'Ready',
        litellm.version ? `v${litellm.version.replace(/^v/, '')}` : '',
    ].filter(Boolean).join(' · ');
    return {label: 'LiteLLM', value: 'OK', detail, link, state: 'ok', tone: 'good', history: []};
}

export function inferenceLinks(options) {
    const webui = serviceBase(options?.webui_url);
    const grafana = dashboardLink(options?.grafana_dashboard);
    const docs = litellmDocsUrl(options?.litellm_url);
    return {
        webui: webui ? `${webui}/` : '',
        grafana,
        litellm: docs,
        card: (webui ? `${webui}/` : '') || grafana || docs || '',
        rows: grafana || (webui ? `${webui}/` : '') || '',
    };
}

export function inferenceModel(options, data, now = new Date()) {
    const base = inferenceBase(options?.url);
    const configured = backendChoice(options?.backend);
    if (!base) {
        const entered = typeof options?.url === 'string' && options.url.trim() !== '';
        return {
            layout: 'big',
            value: entered ? 'Invalid address' : 'Add your server',
            primary: entered ? MESSAGES['invalid-address']
                : 'Enter your vLLM or llama-server address in Widgetry',
        };
    }
    const nowSeconds = now.getTime() / 1000;
    const links = inferenceLinks(options);
    const rowLink = links.rows || null;
    const detected = configured !== 'auto' ? configured
        : data?.health?.detected ?? data?.metrics?.backend ?? null;
    const backend = backendRow(options, data, detected, nowSeconds, rowLink);
    const ready = backend.phase === 'ready' || backend.phase === 'blip';
    const metrics = metricRows(data, rowLink, ready, detected);
    const litellm = litellmRow(options, data);
    const host = hostRows(options, data, nowSeconds);
    const rows = [backend, ...metrics, ...(litellm ? [litellm] : []), ...host.rows];

    const hostFailure = host.states.find(state => FAILURES.includes(state));
    const hostCritical = host.states.includes('critical');
    const hostWarning = host.states.includes('warning');
    const litellmBad = litellm && !['ok', 'loading'].includes(litellm.state);
    const stale = Boolean(backend.stale) || Boolean(data?.metrics?.stale) ||
        host.rows.some(row => row.stale);

    let state = backend.state;
    if (state === 'ok') {
        if (hostCritical)
            state = 'critical';
        else if (litellmBad)
            state = 'degraded';
        else if (hostFailure)
            state = hostFailure;
        else if (hostWarning)
            state = 'warning';
    }
    const detail = [];
    if (ready && backend.identity)
        detail.push(backend.identity);
    else if (!ready && backend.phase !== 'loading' && detected)
        detail.push(backendName(detected));
    if (litellm && litellm.state !== 'loading')
        detail.push(litellm.state === 'ok' ? 'LiteLLM OK' : `LiteLLM ${litellm.value.toLowerCase()}`);
    if (hostCritical)
        detail.push('host critical');
    else if (hostFailure)
        detail.push(`host ${stateLabel(hostFailure).toLowerCase()}`);
    else if (hostWarning)
        detail.push('host warning');
    if (stale)
        detail.push('stale');
    return {
        layout: 'list',
        rows,
        empty: 'No backend',
        link: links.card || null,
        headline: backend.value,
        headlineDetail: detail.join(' · '),
        headlineGood: state === 'ok' && !stale,
        state,
    };
}
