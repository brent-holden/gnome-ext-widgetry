// Focused NOAA tides coverage: DST-transition zone labels, the lst/lst_ldt
// distinction, and the Pearl Harbor observedst regression.
import GLib from 'gi://GLib';

import {
    TIDES_CACHE_SECONDS, TIDES_RETRY_SECONDS, apiDate, detectDstPolicy,
    formatTideHeight, formatTideTime, nextTides, parsePredictions, parseStation,
    parseTideTime, predictionError, predictionsUrl, predictionWindow,
    stationMetadataUrl, stationOffsetSeconds, stationPageUrl, stationZoneLabel,
    tideCacheKey, tideCurve, validStationId,
} from '../../gnome-extension/lib/tides.js';
import {liveModel} from '../../gnome-extension/lib/livecards.js';
import {Online} from '../../gnome-extension/lib/online.js';
import {assert, assertEqual, describe, it} from './harness.js';
import {sleep, withEnv} from './helpers.js';

const read = name => GLib.file_get_contents(`tests/fixtures/services/tides/${name}`)[1];
const station = parseStation(read('station.json'));
const options = {station: '9414290', tide_units: 'english', datum: 'MLLW', show_curve: true};

function transitionModel(iso, standardName, daylightName) {
    const standard = parsePredictions(read(standardName), {timeZone: 'lst', station});
    const daylight = parsePredictions(read(daylightName));
    const detection = detectDstPolicy(standard, daylight);
    const effective = {
        ...station,
        dstPolicy: detection.observesDst ? 'us' : 'none',
        dstDeltaSeconds: detection.dstDeltaSeconds,
        observesDst: detection.observesDst,
    };
    const now = new Date(iso);
    const data = {
        station: effective, events: standard, hourly: [], units: 'english',
        datum: 'MLLW', updated_at: now.getTime() / 1000,
    };
    return {
        model: liveModel('tides', options, now, data, '24h'),
        standard, detection, effective,
    };
}

describe('tides DST transition labels', () => {
    it('labels the spring high PST and the following low PDT', () => {
        const {model, detection} = transitionModel(
            '2026-03-08T08:30:00Z', 'spring-dst-lst.json', 'spring-dst-lst-ldt.json');
        assertEqual(detection.known, true);
        assertEqual(detection.observesDst, true);
        assertEqual(detection.dstDeltaSeconds, 3600);
        assertEqual(model.secondary,
            'High Today 01:57 PST · Low Today 09:39 0.6 ft PDT · MLLW');
    });

    it('labels both fall times PST even though the current time is PDT', () => {
        const {model, detection} = transitionModel(
            '2026-11-01T07:30:00Z', 'fall-dst-lst.json', 'fall-dst-lst-ldt.json');
        assertEqual(detection.known, true);
        assertEqual(detection.observesDst, true);
        assertEqual(model.secondary,
            'High Today 05:40 · Low Today 10:24 3.2 ft · MLLW · PST');
    });

    it('derives each event zone from its own instant', () => {
        const {standard, effective} = transitionModel(
            '2026-03-08T08:30:00Z', 'spring-dst-lst.json', 'spring-dst-lst-ldt.json');
        const high = standard.find(event => event.type === 'H' && event.time === '2026-03-08 01:57');
        const low = standard.find(event => event.type === 'L' && event.time === '2026-03-08 08:39');
        assertEqual(stationZoneLabel(effective, high.at), 'PST');
        assertEqual(stationZoneLabel(effective, low.at), 'PDT');
        assertEqual(formatTideTime(low.at, effective, Date.parse('2026-03-08T08:30:00Z') / 1000, '24h'),
            'Today 09:39');
    });
});

describe('tides standard/daylight parsing', () => {
    it('treats lst as standard time and lst_ldt as daylight time', () => {
        const summer = parseStation(read('station.json'));
        assertEqual(parseTideTime('2026-07-01 12:00', 'lst', summer),
            Date.UTC(2026, 6, 1, 20, 0) / 1000);
        assertEqual(parseTideTime('2026-07-01 12:00', 'lst_ldt', summer),
            Date.UTC(2026, 6, 1, 19, 0) / 1000);
        assertEqual(stationOffsetSeconds(summer, Date.UTC(2026, 6, 1, 12, 0) / 1000),
            -7 * 3600);
    });

    it('does not infer DST for Pearl Harbor despite observedst=true', () => {
        const harbor = parseStation(read('station-pearl-harbor.json'));
        assertEqual(harbor.reportedObservedst, true);
        assertEqual(harbor.observesDst, false);
        assertEqual(harbor.dstPolicy, 'none');
        const standard = parsePredictions(read('pearl-harbor-lst.json'), {
            timeZone: 'lst', station: harbor,
        });
        const daylight = parsePredictions(read('pearl-harbor-lst-ldt.json'));
        const detection = detectDstPolicy(standard, daylight);
        assertEqual(detection.known, true);
        assertEqual(detection.observesDst, false);
        assertEqual(detection.dstDeltaSeconds, 0);
        assertEqual(stationOffsetSeconds(harbor, Date.UTC(2026, 6, 1, 12, 0) / 1000),
            -10 * 3600);
        assertEqual(stationZoneLabel(harbor, Date.UTC(2026, 6, 1, 12, 0) / 1000), 'HAST');
        assertEqual(parseTideTime('2026-07-01 12:00', 'lst_ldt', harbor),
            Date.UTC(2026, 6, 1, 22, 0) / 1000);
    });
});

describe('tides request construction', () => {
    it('validates station ids before they reach a URL', () => {
        assertEqual(validStationId('9414290'), true);
        assertEqual(validStationId('A1'), true);
        for (const bad of ['', 'has space', 'a'.repeat(17), '../x', 'x/y', null, 9414290])
            assertEqual(validStationId(bad), false);
    });

    it('builds station metadata and page links', () => {
        assertEqual(stationMetadataUrl('9414290'),
            'https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi/stations/9414290.json');
        assertEqual(stationPageUrl('9414290'),
            'https://tidesandcurrents.noaa.gov/stationhome.html?id=9414290');
    });

    it('formats API dates and a window covering the station day', () => {
        assertEqual(apiDate(Date.UTC(2026, 0, 2, 3, 4) / 1000), '20260102 03:04');
        const now = Date.UTC(2026, 11, 27, 15, 0) / 1000;
        const window = predictionWindow(now);
        assertEqual(window.begin, Date.UTC(2026, 11, 26, 0, 0) / 1000);
        assertEqual(window.end, Date.UTC(2026, 11, 29, 23, 59) / 1000);
    });

    it('builds prediction URLs with validated units, datum, interval, and zone', () => {
        const params = url => Object.fromEntries(url.split('?')[1].split('&')
            .map(part => part.split('=').map(decodeURIComponent)));
        const full = params(predictionsUrl('9414290', {
            units: 'metric', datum: 'NAVD', interval: 'h', timeZone: 'lst_ldt',
            begin: Date.UTC(2026, 11, 26) / 1000, end: Date.UTC(2026, 11, 29, 23, 59) / 1000,
        }));
        assertEqual(full, {
            product: 'predictions', application: 'widgetry', format: 'json',
            station: '9414290', datum: 'NAVD', time_zone: 'lst_ldt', units: 'metric',
            interval: 'h', begin_date: '20261226 00:00', end_date: '20261229 23:59',
        });
        const fallback = params(predictionsUrl('9414290', {
            units: 'furlongs', datum: 'XXX', interval: 'daily', timeZone: 'local',
        }));
        assertEqual(fallback.units, 'english');
        assertEqual(fallback.datum, 'MLLW');
        assertEqual(fallback.interval, 'hilo');
        assertEqual(fallback.time_zone, 'gmt');
        assertEqual(fallback.date, 'today');
    });
});

describe('tides invalid and missing stations', () => {
    it('maps CO-OPS error bodies to user-safe codes', () => {
        assertEqual(predictionError(read('invalid-station.json')), 'no-station');
        assertEqual(predictionError(read('no-data.json')), 'no-data');
        assertEqual(predictionError('{"error":{"message":"something else"}}'), 'bad-reply');
        assertEqual(predictionError('{"predictions":[]}'), null);
        assertEqual(predictionError('not json'), null);
    });

    it('rejects unusable station and prediction payloads', () => {
        assertEqual(parseStation(read('invalid-station.json')), null);
        assertEqual(parseStation('{}'), null);
        assertEqual(parsePredictions(read('invalid-station.json')), null);
        assertEqual(parsePredictions(read('no-data.json')), null);
        assertEqual(parsePredictions(read('empty.json')), []);
        assertEqual(parsePredictions('garbage'), null);
    });

    it('rejects impossible timestamps and unknown zone modes', () => {
        assertEqual(parseTideTime('2026-02-30 12:00', 'gmt'), null);
        assertEqual(parseTideTime('2026-13-01 12:00', 'gmt'), null);
        assertEqual(parseTideTime('not a time', 'gmt'), null);
        assertEqual(parseTideTime('', 'gmt'), null);
        assertEqual(parseTideTime(null, 'gmt'), null);
        const summer = parseStation(read('station.json'));
        assertEqual(parseTideTime('2026-07-01 12:00', 'bogus', summer), null);
        assertEqual(parseTideTime('2026-07-01 12:00', 'lst', null), null);
        assertEqual(parseTideTime('2026-07-01T12:00:00Z'),
            Date.UTC(2026, 6, 1, 12, 0) / 1000);
    });

    it('renders explicit states for missing, unknown, and data-less stations', () => {
        const base = {station: '9414290', tide_units: 'english', datum: 'MLLW', show_curve: true};
        const now = new Date('2026-12-27T09:00:00Z');
        const choose = liveModel('tides', {...base, station: ''}, now, null, '24h');
        assertEqual(choose.value, 'Choose a station');
        const loading = liveModel('tides', base, now, null, '24h');
        assertEqual(loading.empty, 'Loading NOAA tide predictions…');
        const unknown = liveModel('tides', base, now, {error: 'no-station'}, '24h');
        assertEqual([unknown.layout, unknown.value], ['big', 'Unknown station']);
        assertEqual(unknown.primary, 'NOAA does not know station 9414290');
        const noData = liveModel('tides', base, now, {error: 'no-data'}, '24h');
        assertEqual([noData.layout, noData.value], ['big', 'No predictions']);
    });
});

describe('tides units and datum', () => {
    it('formats feet and meters with the selected precision', () => {
        assertEqual(formatTideHeight(1.6, 'english'), '1.6 ft');
        assertEqual(formatTideHeight(1.6, 'metric'), '1.60 m');
        assertEqual(formatTideHeight(-0.416, 'metric'), '−0.42 m');
        assertEqual(formatTideHeight(Number.NaN), '–');
    });

    it('parses metric predictions and labels the card in meters', () => {
        const events = parsePredictions(read('predictions-metric.json'));
        assert(events.length > 0, 'metric fixture has predictions');
        const data = {
            station: parseStation(read('station.json')), events, hourly: [],
            units: 'metric', datum: 'MLLW',
        };
        const model = liveModel('tides',
            {station: '9414290', tide_units: 'metric', datum: 'MLLW'},
            new Date('2026-12-27T09:00:00Z'), data, '24h');
        assertEqual(model.value, '1.60 m');
        assertEqual(model.primary, 'Rising');
        assert(model.secondary.includes('0.80 m'), model.secondary);
        assert(model.secondary.includes('MLLW'), model.secondary);
    });
});

describe('tides next high/low', () => {
    const station = parseStation(read('station.json'));
    const events = parsePredictions(read('spring-dst-lst.json'), {timeZone: 'lst', station});

    it('selects the next high and low and reports rising water', () => {
        const next = nextTides(events, Date.parse('2026-03-08T08:30:00Z') / 1000);
        assertEqual(next.previous.time, '2026-03-07 19:29');
        assertEqual(next.nextHigh.time, '2026-03-08 01:57');
        assertEqual(next.nextLow.time, '2026-03-08 08:39');
        assertEqual(next.state, 'rising');
    });

    it('reports falling water when the low comes first', () => {
        const next = nextTides(events, Date.parse('2026-03-08T12:00:00Z') / 1000);
        assertEqual(next.nextLow.time, '2026-03-08 08:39');
        assertEqual(next.nextHigh.time, '2026-03-08 15:29');
        assertEqual(next.state, 'falling');
    });

    it('uses the previous event when no predictions remain', () => {
        const next = nextTides(events, Date.parse('2026-03-12T00:00:00Z') / 1000);
        assertEqual(next.nextHigh, null);
        assertEqual(next.nextLow, null);
        assertEqual(next.previous.time, '2026-03-10 22:08');
        assertEqual(next.state, 'rising');
    });

    it('sorts input and ignores malformed entries', () => {
        const messy = [
            {at: 30, value: 1, type: 'L', time: 'b'},
            null,
            {at: 10, value: 2, type: 'H', time: 'a'},
            {at: Number.NaN, value: 3, type: 'H', time: 'bad'},
            {at: 20, value: 4, type: 'H', time: 'c'},
        ];
        const next = nextTides(messy, 0);
        assertEqual(next.nextHigh.at, 10);
        assertEqual(next.nextLow.at, 30);
        assertEqual(next.state, 'rising');
    });
});

describe('tides 24-hour curve', () => {
    const station = parseStation(read('station.json'));
    const hourly = parsePredictions(read('hourly-spring-lst.json'), {timeZone: 'lst', station});
    const now = Date.parse('2026-03-08T08:30:00Z') / 1000;

    it('selects the next 24 hourly predictions from the current hour', () => {
        const curve = tideCurve(hourly, now, 24);
        assertEqual(curve.length, 24);
        assertEqual(curve[0].at, Date.parse('2026-03-08T08:00:00Z') / 1000);
        assertEqual(curve[0].value, 4.749);
        assertEqual(curve[23].at, Date.parse('2026-03-09T07:00:00Z') / 1000);
        assertEqual(curve.every((entry, index) => index === 0 || curve[index - 1].at < entry.at), true);
    });

    it('reuses the latency sparkline with normalized heights', () => {
        const events = parsePredictions(read('spring-dst-lst.json'), {timeZone: 'lst', station});
        const data = {station, events, hourly, units: 'english', datum: 'MLLW'};
        const model = liveModel('tides',
            {station: '9414290', tide_units: 'english', datum: 'MLLW', show_curve: true},
            new Date(now * 1000), data, '24h');
        assertEqual(model.layout, 'latency');
        assertEqual(model.showGraph, true);
        assertEqual(model.history.length, 24);
        assertEqual(Math.min(...model.history), 0);
        assertEqual(Math.max(...model.history), 100);
    });

    it('omits the curve when disabled or too short', () => {
        const events = parsePredictions(read('spring-dst-lst.json'), {timeZone: 'lst', station});
        const base = {station, events, units: 'english', datum: 'MLLW'};
        const off = liveModel('tides', {station: '9414290', show_curve: false},
            new Date(now * 1000), {...base, hourly}, '24h');
        assertEqual(off.showGraph, false);
        const short = liveModel('tides', {station: '9414290', show_curve: true},
            new Date(now * 1000), {...base, hourly: hourly.slice(0, 1)}, '24h');
        assertEqual(short.history, []);
        assertEqual(short.showGraph, false);
    });
});

// Online tests use a fake fetch; lift the headless suite's offline switches.
async function onlineEnv(body) {
    await withEnv('WIDGETRY_WEATHER_OFFLINE', null, async () => {
        await withEnv('WIDGETRY_NO_HOST_ACCESS', null, body);
    });
}

// Routes by query rather than exact URL so the daily window cannot flake.
function tideFetch() {
    const calls = [];
    const state = {failStandard: false};
    const fetch = (url, _options = {}) => {
        calls.push(url);
        if (url.includes('/mdapi/'))
            return Promise.resolve([200, read('station.json')]);
        const query = Object.fromEntries(url.split('?')[1].split('&')
            .map(part => part.split('=').map(decodeURIComponent)));
        if (query.interval === 'h')
            return Promise.resolve([200, read('hourly-spring-lst.json')]);
        if (query.time_zone === 'lst_ldt')
            return Promise.resolve([200, read('spring-dst-lst-ldt.json')]);
        if (state.failStandard)
            return Promise.resolve([503, new Uint8Array()]);
        return Promise.resolve([200, read('spring-dst-lst.json')]);
    };
    return {fetch, calls, state};
}

async function tideSettle(online, widget) {
    online.data(widget);
    await sleep(30);
    return online.data(widget);
}

const tideWidget = {
    id: 'tides-test', type: 'tides', refresh: 300,
    options: {station: '9414290', tide_units: 'english', datum: 'MLLW', show_curve: true},
};

describe('tides daily cache and retry', () => {
    it('uses a day-long success cache and a short failure retry', () => {
        assertEqual(TIDES_CACHE_SECONDS, 24 * 60 * 60);
        assertEqual(TIDES_RETRY_SECONDS, 5 * 60);
        assertEqual(tideCacheKey('9414290', 'english', 'MLLW', '2026-12-27'),
            '9414290:english:MLLW:2026-12-27');
        assert(tideCacheKey('9414290', 'metric', 'MLLW', '2026-12-27') !==
            tideCacheKey('9414290', 'english', 'MLLW', '2026-12-27'));
        assert(tideCacheKey('9414290', 'english', 'NAVD', '2026-12-27') !==
            tideCacheKey('9414290', 'english', 'MLLW', '2026-12-27'));
        assert(tideCacheKey('1612401', 'english', 'MLLW', '2026-12-27') !==
            tideCacheKey('9414290', 'english', 'MLLW', '2026-12-27'));
    });

    it('fetches metadata and predictions once per day', async () => {
        await onlineEnv(async () => {
            const {fetch, calls} = tideFetch();
            const online = new Online(() => {}, {fetch});
            const first = await tideSettle(online, tideWidget);
            assertEqual(first.error, undefined);
            assertEqual(first.station.id, '9414290');
            assert(first.events.length > 0, 'events loaded');
            assert(first.hourly.length > 0, 'hourly loaded');
            assertEqual(calls.length, 4);
            assertEqual(calls.filter(url => url.includes('/mdapi/')).length, 1);
            const second = await tideSettle(online, tideWidget);
            assertEqual(second.updated_at, first.updated_at);
            assertEqual(calls.length, 4);
            online.destroy();
        });
    });

    it('keys the daily cache by station, units, and datum', async () => {
        await onlineEnv(async () => {
            const {fetch, calls} = tideFetch();
            const online = new Online(() => {}, {fetch});
            await tideSettle(online, {...tideWidget, id: 'tides-english'});
            assertEqual(calls.length, 4);
            await tideSettle(online, {
                ...tideWidget, id: 'tides-metric',
                options: {...tideWidget.options, tide_units: 'metric'},
            });
            // Station metadata is shared; metric predictions are a new entry.
            assertEqual(calls.length, 7);
            await tideSettle(online, {
                ...tideWidget, id: 'tides-datum',
                options: {...tideWidget.options, datum: 'NAVD'},
            });
            assertEqual(calls.length, 10);
            online.destroy();
        });
    });

    it('retries a transient failure after the gate, then caches success', async () => {
        await onlineEnv(async () => {
            const {fetch, calls, state} = tideFetch();
            state.failStandard = true;
            const online = new Online(() => {}, {fetch});
            const failed = await tideSettle(online, tideWidget);
            assertEqual(failed.error, 'provider-error');
            await sleep(30);
            const afterFailure = calls.length;
            // Automatic refreshes inside the five-minute gate do not refetch.
            await tideSettle(online, tideWidget);
            assertEqual(calls.length, afterFailure);
            // Open the gate the way the clock would, then recover.
            const key = online._keys.get(tideWidget.id);
            online._tideRetry.set(key, GLib.get_real_time() / 1e6 - 1);
            state.failStandard = false;
            const recovered = await tideSettle(online, tideWidget);
            assertEqual(recovered.error, undefined);
            assert(recovered.events.length > 0, 'recovered events');
            assert(calls.length > afterFailure, 'retry fetched again');
            const afterSuccess = calls.length;
            await tideSettle(online, tideWidget);
            assertEqual(calls.length, afterSuccess);
            online.destroy();
        });
    });

    it('lets a manual refresh bypass the retry gate and daily cache', async () => {
        await onlineEnv(async () => {
            const {fetch, calls, state} = tideFetch();
            state.failStandard = true;
            const online = new Online(() => {}, {fetch});
            await tideSettle(online, tideWidget);
            await sleep(30);
            const afterFailure = calls.length;
            online.refresh(tideWidget);
            state.failStandard = false;
            const recovered = await tideSettle(online, tideWidget);
            assertEqual(recovered.error, undefined);
            assert(calls.length > afterFailure, 'manual refresh retried');
            const afterSuccess = calls.length;
            await tideSettle(online, tideWidget);
            assertEqual(calls.length, afterSuccess);
            online.refresh(tideWidget);
            await tideSettle(online, tideWidget);
            assert(calls.length > afterSuccess, 'manual refresh refetched');
            online.destroy();
        });
    });
});