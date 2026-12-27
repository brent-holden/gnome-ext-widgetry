// Focused phase-4a coverage: NWS alert parsing/normalization, cache headers,
// notification decisions, official link selection, and failure/empty states.
import GLib from 'gi://GLib';

import {
    ALERTS_MIN_INTERVAL, activeAlerts, alertDedupeKey, alertError, alertKey,
    alertMeetsSeverity, alertNotification, alertsUrl, parseAlerts, parseAlertTime,
    parseCacheHeaders, retryAfterSeconds,
} from '../../gnome-extension/lib/alerts.js';
import {liveModel} from '../../gnome-extension/lib/livecards.js';
import {Online} from '../../gnome-extension/lib/online.js';
import {assert, assertEqual, assertThrows, describe, it} from './harness.js';
import {sleep, withEnv} from './helpers.js';

const NOW = Date.parse('2026-12-27T12:00:00Z') / 1000;
const POINT = {location: 'Example', latitude: 42.36, longitude: -71.06};

const read = name => {
    const [, bytes] = GLib.file_get_contents(`tests/fixtures/services/alerts/${name}`);
    return bytes;
};
const json = name => JSON.parse(new TextDecoder().decode(read(name)));
const parseFixture = name => parseAlerts(read(name), NOW);
const alertOptions = (notify, notify_severity) => ({...POINT, notify, notify_severity});

// tests/headless.sh disables network and host access; the Online tests use a
// fake fetch, but offline() must be clear for _get to run.
function networked(body) {
    return async () => {
        const names = ['WIDGETRY_WEATHER_OFFLINE', 'WIDGETRY_NO_HOST_ACCESS'];
        const saved = names.map(name => GLib.getenv(name));
        names.forEach(name => GLib.unsetenv(name));
        try {
            await body();
        } finally {
            names.forEach((name, index) => {
                if (saved[index] !== null)
                    GLib.setenv(name, saved[index], true);
            });
        }
    };
}

function fakeFetch(replies) {
    const calls = [];
    const fetch = (url, options = {}) => {
        const method = options.method ?? 'GET';
        calls.push({
            url, method, headers: options.headers ?? {},
            includeHeaders: options.includeHeaders === true,
        });
        const queue = replies[`${method} ${url}`];
        if (!queue)
            return Promise.resolve([null, new Uint8Array(), {}]);
        return Promise.resolve(queue.length > 1 ? queue.shift() : queue[0]);
    };
    return {fetch, calls};
}

async function settle(online, widget) {
    online.data(widget);
    await sleep(20);
    return online.data(widget);
}

const feature = properties => ({type: 'Feature', geometry: null, properties});
const parseFeature = properties => parseAlerts({type: 'FeatureCollection', features: [feature(properties)]}, NOW)[0];

describe('NWS alert URL and time parsing', () => {
    it('requests a four-decimal point from the public NWS endpoint', () => {
        assertEqual(alertsUrl(42.36014, -71.05888),
            'https://api.weather.gov/alerts/active?point=42.3601,-71.0589');
        assertEqual(alertsUrl(42, -71),
            'https://api.weather.gov/alerts/active?point=42.0000,-71.0000');
    });

    it('rejects non-numeric coordinates', async () => {
        await assertThrows(() => alertsUrl('north', -71), /invalid alert coordinates/);
        await assertThrows(() => alertsUrl(42, undefined), /invalid alert coordinates/);
        await assertThrows(() => alertsUrl(NaN, Infinity), /invalid alert coordinates/);
    });

    it('honors the endpoint override only in the test environment', async () => {
        await withEnv('WIDGETRY_ALERTS_URL', 'https://alerts.example.test/active', async () => {
            await withEnv('WIDGETRY_TEST', null, async () => {
                assertEqual(alertsUrl(1, 2),
                    'https://api.weather.gov/alerts/active?point=1.0000,2.0000');
            });
            await withEnv('WIDGETRY_TEST', '1', async () => {
                assertEqual(alertsUrl(1, 2),
                    'https://alerts.example.test/active?point=1.0000,2.0000');
            });
        });
    });

    it('parses ISO timestamps, epoch seconds, and epoch milliseconds', () => {
        assertEqual(parseAlertTime('2026-12-27T10:05:00-05:00'),
            Date.parse('2026-12-27T10:05:00-05:00') / 1000);
        assertEqual(parseAlertTime(1798372800), 1798372800);
        assertEqual(parseAlertTime(1798372800000), 1798372800);
        assertEqual(parseAlertTime('not a time'), null);
        assertEqual(parseAlertTime(''), null);
        assertEqual(parseAlertTime(undefined), null);
    });
});

describe('NWS alert parsing', () => {
    it('parses a warning with severity, urgency, area, instruction, and times', () => {
        const alerts = parseFixture('warning.json');
        assertEqual(alerts.length, 1);
        const alert = alerts[0];
        assertEqual(alert.id, 'urn:oid:2.49.0.1.840.0.example.warning');
        assertEqual(alert.event, 'Tornado Warning');
        assertEqual(alert.severity, 'Severe');
        assertEqual(alert.urgency, 'Immediate');
        assertEqual(alert.certainty, 'Observed');
        assertEqual(alert.area, 'Example County; Example River');
        assertEqual(alert.instruction,
            'TAKE COVER NOW. Move to a basement or an interior room on the lowest floor of a sturdy building. Avoid windows.');
        assertEqual(alert.messageType, 'Alert');
        assertEqual(alert.effective, Date.parse('2026-12-27T10:05:00-05:00') / 1000);
        assertEqual(alert.expires, Date.parse('2099-12-27T18:00:00-05:00') / 1000);
        assertEqual(alert.ends, alert.expires);
        assertEqual(alert.sender, 'NWS Example Forecast Office');
        assertEqual(alert.url,
            'https://api.weather.gov/alerts/urn:oid:2.49.0.1.840.0.example.warning');
        assertEqual(alert.references, []);
    });

    it('parses a watch and an advisory', () => {
        const watch = parseFixture('watch.json');
        assertEqual(watch.length, 1);
        assertEqual([watch[0].event, watch[0].severity, watch[0].urgency],
            ['Winter Storm Watch', 'Moderate', 'Future']);
        assertEqual(watch[0].onset, Date.parse('2026-12-28T01:00:00-05:00') / 1000);

        const advisory = parseFixture('advisory.json');
        assertEqual(advisory.length, 1);
        assertEqual([advisory[0].event, advisory[0].severity, advisory[0].urgency],
            ['Wind Advisory', 'Minor', 'Expected']);
    });

    it('removes a warning referenced by a cancellation', () => {
        assertEqual(parseFixture('cancellation.json'), []);
    });

    it('removes alerts past expires or ends', () => {
        assertEqual(parseFixture('expiry.json'), []);
        const expiredByEnds = {
            id: 'ends', event: 'Flood Warning', severity: 'Severe', messageType: 'Alert',
            expires: null, ends: NOW - 1,
        };
        const activeByEnds = {...expiredByEnds, id: 'active', ends: NOW + 1};
        assertEqual(activeAlerts([expiredByEnds, activeByEnds], NOW).map(alertKey), ['active']);
    });

    it('treats an empty FeatureCollection as a successful empty result', () => {
        assertEqual(parseFixture('empty.json'), []);
        assertEqual(parseAlerts('{"type":"FeatureCollection","features":[]}', NOW), []);
    });

    it('returns null for malformed payloads rather than throwing', () => {
        assertEqual(parseAlerts('not json', NOW), null);
        assertEqual(parseAlerts('{}', NOW), null);
        assertEqual(parseAlerts({type: 'FeatureCollection'}, NOW), null);
        assertEqual(parseAlerts({features: 'nope'}, NOW), null);
        assertEqual(parseAlerts(new Uint8Array([0xff, 0xfe]), NOW), null);
    });

    it('skips malformed features and accepts raw GeoJSON features', () => {
        const payload = {
            type: 'FeatureCollection',
            features: [
                null,
                {},
                {properties: null},
                {properties: {event: 'No id'}},
                feature({
                    id: 'urn:ok', event: 'Frost Advisory', severity: 'Minor',
                    urgency: 'Expected', messageType: 'Alert',
                }),
            ],
        };
        const parsed = parseAlerts(payload, NOW);
        assertEqual(parsed.map(alert => alert.event), ['Frost Advisory']);
        assertEqual(parsed[0].id, 'urn:ok');
        assertEqual(parsed[0].url, 'https://alerts.weather.gov/');
        assertEqual(activeAlerts(payload.features, NOW).length, 1);
    });

    it('suppresses the older alert referenced by an update', () => {
        const original = {
            id: 'old', identifier: 'old', url: 'https://api.weather.gov/alerts/old',
            event: 'Severe Thunderstorm Warning', area: 'Example County',
            severity: 'Severe', messageType: 'Alert', status: 'Actual',
            sent: 100, effective: 100, expires: 10000, ends: null, references: [],
        };
        const update = {
            ...original, id: 'new', identifier: 'new',
            url: 'https://api.weather.gov/alerts/new', messageType: 'Update',
            sent: 200, references: ['old'],
        };
        assertEqual(activeAlerts([original, update], 500).map(alertKey), ['new']);
        // Raw GeoJSON reference objects and CAP reference strings are normalized
        // to the same ids.
        const raw = properties => ({type: 'Feature', properties});
        const rawOriginal = raw({
            id: 'old', event: 'Severe Thunderstorm Warning', severity: 'Severe',
            messageType: 'Alert', status: 'Actual', sent: '2026-12-27T10:00:00Z',
            effective: '2026-12-27T10:00:00Z', expires: '2099-01-01T00:00:00Z',
        });
        const rawUpdate = raw({
            id: 'new', event: 'Severe Thunderstorm Warning', severity: 'Severe',
            messageType: 'Update', status: 'Actual', sent: '2026-12-27T10:30:00Z',
            effective: '2026-12-27T10:00:00Z', expires: '2099-01-01T00:00:00Z',
            references: [{identifier: 'old'}],
        });
        assertEqual(activeAlerts([rawOriginal, rawUpdate], 500).map(alertKey), ['new']);
        const rawCap = raw({
            ...rawUpdate.properties,
            references: ['w-nws.webmaster@noaa.gov,old,2026-12-27T10:00:00-05:00'],
        });
        assertEqual(activeAlerts([rawOriginal, rawCap], 500).map(alertKey), ['new']);
    });

    it('collapses repeated ids to the newest copy', () => {
        const older = {
            id: 'same', identifier: 'same', url: 'https://api.weather.gov/alerts/same',
            event: 'Flood Watch', severity: 'Moderate', messageType: 'Alert',
            sent: 100, effective: 100, expires: 10000, headline: 'older',
        };
        const newer = {...older, sent: 200, headline: 'newer'};
        const active = activeAlerts([older, newer], 500);
        assertEqual(active.length, 1);
        assertEqual(active[0].headline, 'newer');
    });

    it('caps parsing to 200 features', () => {
        const features = Array.from({length: 250}, (_, index) => feature({
            id: `urn:${index}`, event: `Event ${index}`, severity: 'Minor', messageType: 'Alert',
        }));
        assertEqual(parseAlerts({features}, NOW).length, 200);
    });
});

describe('NWS notification decisions', () => {
    it('applies severity thresholds including unknown severities', () => {
        const warning = parseFixture('warning.json')[0];
        const watch = parseFixture('watch.json')[0];
        const advisory = parseFixture('advisory.json')[0];
        assertEqual(alertMeetsSeverity(warning, 'severe'), true);
        assertEqual(alertMeetsSeverity(warning, 'extreme'), false);
        assertEqual(alertMeetsSeverity(watch, 'moderate'), true);
        assertEqual(alertMeetsSeverity(watch, 'severe'), false);
        assertEqual(alertMeetsSeverity(advisory, 'moderate'), false);
        assertEqual(alertMeetsSeverity({...advisory, severity: 'Unknown'}, 'minor'), false);
        assertEqual(alertMeetsSeverity(advisory, 'bogus'), false);
    });

    it('uses distinct muted and notify keys with a stable dedupe identity', () => {
        const watch = parseFixture('watch.json')[0];
        const muted = alertNotification(watch, 'severe');
        assertEqual(muted.message, null);
        assertEqual(muted.key.endsWith(':muted'), true);
        const eligible = alertNotification(watch, 'moderate');
        assertEqual(eligible.key.endsWith(':notify'), true);
        assertEqual(eligible.message.title, 'Winter Storm Watch');
        assertEqual(eligible.message.body.startsWith('Moderate · Future · Example Mountains · '), true);

        const update = {...watch, id: 'updated-id', severity: 'Severe'};
        assertEqual(alertDedupeKey(update), alertDedupeKey(watch));
        assertEqual(alertNotification(update, 'moderate').key,
            alertNotification({...watch, severity: 'Severe'}, 'moderate').key);
        assertEqual(alertDedupeKey({id: 'one'}), 'alert:one');
        assertEqual(alertDedupeKey({event: 'Fog', area: 'Bay'}), 'alert:fog|bay');
    });

    it('builds a readable notification body and bounds long instructions', () => {
        const warning = parseFixture('warning.json')[0];
        const message = alertNotification(warning, 'severe').message;
        assertEqual(message.title, 'Tornado Warning');
        assertEqual(message.body.includes('Severe · Immediate · Example County; Example River'), true);
        assertEqual(message.body.includes('TAKE COVER NOW.'), true);

        const long = {
            ...warning,
            instruction: Array.from({length: 300}, () => 'x').join(''),
        };
        const body = alertNotification(long, 'severe').message.body;
        assertEqual([...body].length <= 240 + 'Severe · Immediate · Example County; Example River · '.length,
            true);
        assertEqual(body.endsWith('…'), true);
    });
});

describe('NWS cache headers', () => {
    it('matches the deterministic Cache-Control/Expires/Age scenarios', () => {
        const scenarios = json('cache-headers.json').scenarios;
        for (const [name, scenario] of Object.entries(scenarios)) {
            const cache = parseCacheHeaders(scenario.headers, scenario.now);
            if (scenario.expected_expires_at !== undefined) {
                assertEqual(cache.expiresAt, scenario.expected_expires_at, name);
                assertEqual(cache.expires_at, scenario.expected_expires_at, name);
                assertEqual(cache.ttl, scenario.expected_ttl, name);
            }
            if (scenario.expected_no_store !== undefined)
                assertEqual(cache.noStore, scenario.expected_no_store, name);
            if (scenario.expected_retry_after !== undefined) {
                assertEqual(retryAfterSeconds(scenario.headers, scenario.now),
                    scenario.expected_retry_after, name);
            }
        }
    });

    it('prefers max-age over Expires and subtracts Age', () => {
        const cache = parseCacheHeaders({
            'cache-control': 'public, max-age=1800',
            expires: 'Sat, 27 Dec 2026 13:00:00 GMT',
            age: '60',
            etag: 'W/"abc"',
            'last-modified': 'Sat, 27 Dec 2026 11:00:00 GMT',
        }, 1798372800);
        assertEqual(cache.expiresAt, 1798374540);
        assertEqual(cache.ttl, 1740);
        assertEqual(cache.etag, 'W/"abc"');
        assertEqual(cache.lastModified, 'Sat, 27 Dec 2026 11:00:00 GMT');
        assertEqual(cache.noStore, false);
        assertEqual(cache.noCache, false);
    });

    it('treats no-store/no-cache as immediately stale', () => {
        for (const control of ['no-store', 'no-cache', 'public, no-cache, max-age=600',
            'must-revalidate, max-age=600']) {
            const cache = parseCacheHeaders({'cache-control': control}, 1000);
            assertEqual(cache.expiresAt, 1000, control);
            assertEqual(cache.ttl, 0, control);
        }
        const noStore = parseCacheHeaders({'cache-control': 'no-store'}, 1000);
        assertEqual([noStore.noStore, noStore.no_store], [true, true]);
    });

    it('ignores invalid or missing freshness values', () => {
        const cache = parseCacheHeaders({
            'cache-control': 'max-age=abc', expires: 'not a date', age: 'old',
        }, 1000);
        assertEqual(cache.expiresAt, null);
        assertEqual(cache.ttl, null);
        assertEqual(parseCacheHeaders({}, 1000).expiresAt, null);
        assertEqual(parseCacheHeaders({'cache-control': 'max-age=60', age: 'bogus'}, 1000).ttl, 60);
    });

    it('reads headers through a Headers-like get method', () => {
        const headers = {
            get(name) {
                const values = {'cache-control': 'max-age=30', age: '10'};
                return values[String(name).toLowerCase()] ?? null;
            },
        };
        assertEqual(parseCacheHeaders(headers, 1000).ttl, 20);
    });

    it('parses Retry-After as delta seconds or an HTTP date', () => {
        assertEqual(retryAfterSeconds({'retry-after': '120'}, 1000), 120);
        assertEqual(retryAfterSeconds({'retry-after': 'Sat, 27 Dec 2026 12:02:00 GMT'},
            1798372800), 120);
        assertEqual(retryAfterSeconds({'retry-after': 'Sat, 27 Dec 2026 11:00:00 GMT'},
            1798372800), 0);
        assertEqual(retryAfterSeconds({}, 1000), null);
        assertEqual(retryAfterSeconds({'retry-after': 'soon'}, 1000), null);
    });
});

describe('NWS official link selection', () => {
    it('prefers the https @id, then feature id, then properties id', () => {
        const fromAtId = parseFeature({
            '@id': 'https://api.weather.gov/alerts/at-id',
            id: 'urn:at', event: 'A', severity: 'Severe',
        });
        assertEqual(fromAtId.url, 'https://api.weather.gov/alerts/at-id');

        const featureId = {
            type: 'Feature', id: 'https://api.weather.gov/alerts/feature-id',
            properties: {id: 'urn:feature', event: 'B', severity: 'Severe'},
        };
        assertEqual(parseAlerts({features: [featureId]}, NOW)[0].url,
            'https://api.weather.gov/alerts/feature-id');

        const propertiesId = parseFeature({
            id: 'https://api.weather.gov/alerts/properties-id', event: 'C', severity: 'Severe',
        });
        assertEqual(propertiesId.url, 'https://api.weather.gov/alerts/properties-id');
    });

    it('skips insecure candidates and falls back to the NWS alert page', () => {
        const fallback = parseFeature({
            '@id': 'http://api.weather.gov/alerts/insecure',
            id: 'urn:no-https', event: 'D', severity: 'Severe',
        });
        assertEqual(fallback.url, 'https://alerts.weather.gov/');
        const featureId = {
            type: 'Feature', id: 'https://api.weather.gov/alerts/feature-id',
            properties: {
                '@id': 'http://api.weather.gov/alerts/insecure',
                id: 'urn:feature', event: 'E', severity: 'Severe',
            },
        };
        assertEqual(parseAlerts({features: [featureId]}, NOW)[0].url,
            'https://api.weather.gov/alerts/feature-id');
    });
});

describe('NWS failure mapping and card states', () => {
    it('maps HTTP failures to safe codes without echoing response bodies', () => {
        const london = '{"detail":"Parameter \\"point\\" is invalid: out of bounds"}';
        assertEqual(alertError(null), 'unreachable');
        assertEqual(alertError(undefined), 'unreachable');
        assertEqual(alertError('200'), 'bad-reply');
        assertEqual(alertError(401), 'auth');
        assertEqual(alertError(403), 'auth');
        assertEqual(alertError(404), 'no-coverage');
        assertEqual(alertError(429), 'rate-limited');
        assertEqual(alertError(400, london), 'no-coverage');
        assertEqual(alertError(422, new TextEncoder().encode(london)), 'no-coverage');
        assertEqual(alertError(400, '{"detail":"bad filter"}'), 'bad-reply');
        assertEqual(alertError(400, 'not json'), 'bad-reply');
        assertEqual(alertError(500), 'provider-error');
        assertEqual(alertError(503), 'provider-error');
        assertEqual(alertError(418, london), 'bad-reply');
    });

    it('renders loading, pick-city, and no-alert states', () => {
        const options = alertOptions(false, 'severe');
        const missing = liveModel('alerts', {...options, latitude: null},
            new Date('2026-12-27T12:00:00Z'), null, '24h');
        assertEqual(missing.value, 'Pick a city');
        const loading = liveModel('alerts', options, new Date('2026-12-27T12:00:00Z'), null, '24h');
        assertEqual(loading, {layout: 'list', rows: [], empty: 'Checking National Weather Service alerts…'});
        const empty = liveModel('alerts', options, new Date('2026-12-27T12:00:00Z'),
            {alerts: [], updated_at: NOW}, '24h');
        assertEqual(empty.value, 'No active alerts');
        assertEqual(empty.primary,
            'No National Weather Service watches or warnings for this city');
        assertEqual(empty.link, 'https://www.weather.gov/');
    });

    it('renders distinct offline, outside-coverage, and provider-error states', () => {
        const now = new Date('2026-12-27T12:00:00Z');
        const options = alertOptions(false, 'severe');
        const offline = liveModel('alerts', options, now, {error: 'offline'}, '24h');
        assertEqual([offline.value, offline.primary],
            ['Offline', 'Reconnect to check the National Weather Service']);
        const outside = liveModel('alerts', options, now, {error: 'no-coverage'}, '24h');
        assertEqual([outside.value, outside.primary],
            ['Outside coverage', 'the National Weather Service covers the US and its territories']);
        assertEqual(outside.link, 'https://www.weather.gov/');
        const limited = liveModel('alerts', options, now, {error: 'rate-limited'}, '24h');
        assertEqual(limited.value, 'Rate limited');
        const failure = liveModel('alerts', options, now, {error: 'provider-error'}, '24h');
        assertEqual([failure.value, failure.primary],
            ['Service unavailable', 'the National Weather Service is having trouble']);
    });

    it('lists active alerts severity-first and keeps the card link on the first row', () => {
        const now = new Date('2026-12-27T12:00:00Z');
        const warning = parseFixture('warning.json')[0];
        const watch = parseFixture('watch.json')[0];
        const model = liveModel('alerts', alertOptions(false, 'severe'), now,
            {alerts: [watch, warning], updated_at: NOW}, '24h');
        assertEqual(model.layout, 'list');
        assertEqual(model.rows.map(row => row.label), ['Tornado Warning', 'Winter Storm Watch']);
        assertEqual(model.rows[0].value, 'Severe');
        assertEqual(model.rows[0].tone, 'bad');
        assertEqual(model.rows[1].tone, undefined);
        assertEqual(model.link, model.rows[0].link);
        assertEqual(model.link, warning.url);
        assertEqual(model.headline, '2');
        assertEqual(model.headlineDetail.startsWith('1 severe · checked '), true);
        assertEqual(model.headlineGood, false);
    });

    it('drops alerts that expire while the card is on screen', () => {
        const now = new Date('2026-12-27T12:00:00Z');
        const warning = {...parseFixture('warning.json')[0], expires: NOW - 1};
        const model = liveModel('alerts', alertOptions(false, 'severe'), now,
            {alerts: [warning], updated_at: NOW}, '24h');
        assertEqual(model.value, 'No active alerts');
    });
});

describe('NWS online fetch integration', () => {
    it('uses response cache headers and shares one fetch between same-point widgets', networked(async () => {
        const url = alertsUrl(POINT.latitude, POINT.longitude);
        const {fetch, calls} = fakeFetch({
            [`GET ${url}`]: [[200, read('warning.json'), {
                'cache-control': 'public, max-age=5, s-maxage=5',
                expires: 'Sun, 27 Dec 2026 18:00:19 GMT',
                etag: 'W/"test"',
            }]],
        });
        const online = new Online(() => {}, {fetch});
        const first = {id: 'alerts-a', type: 'alerts', refresh: 900, options: alertOptions(false, 'severe')};
        const second = {id: 'alerts-b', type: 'alerts', refresh: 900, options: alertOptions(true, 'moderate')};

        const data = await settle(online, first);
        assertEqual(data.alerts.length, 1);
        assertEqual(data.cache.ttl, 5);
        assertEqual(data.cache.interval, ALERTS_MIN_INTERVAL);
        assertEqual(data.cache.etag, 'W/"test"');
        assertEqual(calls.length, 1);
        assertEqual(calls[0].includeHeaders, true);
        assertEqual(calls[0].headers.Accept, 'application/geo+json');
        assertEqual(calls[0].headers['User-Agent'].startsWith('Widgetry/'), true);
        assertEqual(calls[0].headers['User-Agent'].includes('@'), false);

        const other = await settle(online, second);
        assertEqual(other.alerts.map(alert => alert.event), ['Tornado Warning']);
        assertEqual(calls.length, 1, 'the point must be fetched only once');

        // A manual refresh must not bypass the still-fresh NWS response cache.
        online.refresh(first);
        await settle(online, first);
        assertEqual(calls.length, 1);
        online.destroy();
    }));

    it('maps rate limits, out-of-coverage points, and malformed replies', networked(async () => {
        const url = alertsUrl(POINT.latitude, POINT.longitude);
        const limited = fakeFetch({
            [`GET ${url}`]: [[429, new TextEncoder().encode('slow down'), {'retry-after': '120'}]],
        });
        const online = new Online(() => {}, {fetch: limited.fetch});
        const widget = {id: 'alerts-a', type: 'alerts', refresh: 900, options: alertOptions(false, 'severe')};
        const limitedData = await settle(online, widget);
        assertEqual(limitedData.error, 'rate-limited');
        assertEqual(limitedData.cache.retry_after, 120);
        assertEqual(limitedData.cache.interval, ALERTS_MIN_INTERVAL);
        online.destroy();

        const outside = fakeFetch({
            [`GET ${url}`]: [[400, new TextEncoder().encode(
                '{"detail":"Parameter \\"point\\" is invalid: out of bounds"}')]],
        });
        const outsideOnline = new Online(() => {}, {fetch: outside.fetch});
        assertEqual((await settle(outsideOnline, widget)).error, 'no-coverage');
        outsideOnline.destroy();

        const malformed = fakeFetch({
            [`GET ${url}`]: [[200, new TextEncoder().encode('<html>not json</html>')]],
        });
        const malformedOnline = new Online(() => {}, {fetch: malformed.fetch});
        assertEqual((await settle(malformedOnline, widget)).error, 'bad-reply');
        malformedOnline.destroy();
    }));

    it('reports offline without making a request', async () => {
        await withEnv('WIDGETRY_WEATHER_OFFLINE', '1', async () => {
            const {fetch, calls} = fakeFetch({});
            const online = new Online(() => {}, {fetch});
            const widget = {id: 'alerts-a', type: 'alerts', refresh: 900, options: alertOptions(false, 'severe')};
            const data = online.data(widget);
            assertEqual(data.error, 'offline');
            assertEqual(data.cache.interval, ALERTS_MIN_INTERVAL);
            assertEqual(calls, []);
            online.destroy();
        });
    });

    it('returns null until a city is configured', () => {
        const {fetch, calls} = fakeFetch({});
        const online = new Online(() => {}, {fetch});
        const widget = {
            id: 'alerts-a', type: 'alerts', refresh: 900,
            options: {...alertOptions(false, 'severe'), latitude: null},
        };
        assertEqual(online.data(widget), null);
        assertEqual(calls, []);
        online.destroy();
    });
});