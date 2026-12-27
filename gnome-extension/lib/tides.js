// NOAA CO-OPS tide predictions.
//
// A tide station is configured by its NOAA id. Prediction times are requested
// in local standard time (time_zone=lst) so they are unambiguous across DST
// transitions: the standard-time offset comes from NOAA station metadata
// (timezonecorr), and the matching lst_ldt response shows whether the station
// actually applies daylight time. observedst alone is not trusted: some
// stations (for example Pearl Harbor) report it true while lst and lst_ldt are
// identical year-round. High/low predictions use interval=hilo; the optional
// 24-hour curve uses interval=h. Successful predictions are cached for the
// day; transient failures retry after a short interval.
//
// No API key, account, or third-party proxy is used. The only request values
// are the station id, units, datum, and the fixed time window.

import GLib from 'gi://GLib';

import {formatFixed} from './stats.js';

export const NOAA_DATA_URL = 'https://api.tidesandcurrents.noaa.gov/api/prod/datagetter';
export const NOAA_STATIONS_URL = 'https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi/stations';
export const NOAA_STATION_PAGE = 'https://tidesandcurrents.noaa.gov/stationhome.html';
export const NOAA_LOOKUP_URL = 'https://tidesandcurrents.noaa.gov/map';
export const NOAA_API_DOCS = 'https://api.tidesandcurrents.noaa.gov/api/prod/';
export const TIDES_CACHE_SECONDS = 24 * 60 * 60;
export const TIDES_RETRY_SECONDS = 5 * 60;
export const TIDE_UNITS = ['english', 'metric'];
export const TIDE_DATUMS = ['MLLW', 'MSL', 'MTL', 'MHW', 'MLW', 'NAVD', 'STND'];
export const TIDE_STATION_PATTERN = /^[A-Za-z0-9]{1,16}$/;

const DAY = 24 * 60 * 60;
const HOUR = 60 * 60;
const SHORT_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const pad2 = value => String(value).padStart(2, '0');

// States/territories that do not observe daylight saving time. NOAA's
// observedst flag is not reliable for these (Pearl Harbor and Puerto Rico
// report true), so the metadata policy starts from geography and is then
// confirmed or corrected by the station's own lst/lst_ldt predictions.
const NO_DST_STATES = new Set(['HI', 'AZ', 'PR', 'VI', 'GU', 'MP', 'AS']);
const DAYLIGHT_ZONES = {
    PST: 'PDT', MST: 'MDT', CST: 'CDT', EST: 'EDT', AKST: 'AKDT',
    AST: 'ADT', NST: 'NDT', HST: 'HDT', HAST: 'HDT', ChST: 'ChDT', SST: 'SDT',
};

function metadataDstPolicy(station) {
    const state = clean(station?.state, 40).toUpperCase();
    if (NO_DST_STATES.has(state))
        return 'none';
    return station?.observedst === true ? 'us' : 'none';
}

// Settings metadata for the shared lookup-link row (see prefs/forms.js).
export const NOAA_STATION_LOOKUP = {
    label: 'NOAA Tides & Currents',
    lookupUrl: NOAA_LOOKUP_URL,
    docsUrl: NOAA_API_DOCS,
    docsLabel: 'API documentation',
    example: '9414290',
    hint: 'NOAA tide station IDs are usually seven digits. Use the station map to find one near your coast.',
    lookupNoun: 'station lookup',
};

// Test-only endpoint overrides, matching the other providers. A normal session
// can never be redirected by a stray environment variable.
function testEndpoint(name) {
    if (GLib.getenv('WIDGETRY_TEST') !== '1')
        return null;
    return GLib.getenv(name) || null;
}

function json(payload) {
    if (payload && typeof payload === 'object' && !(payload instanceof Uint8Array))
        return payload;
    try {
        if (typeof payload === 'string')
            return JSON.parse(payload);
        if (payload instanceof Uint8Array)
            return JSON.parse(new TextDecoder().decode(payload));
    } catch (_error) {
        return null;
    }
    return null;
}

function clean(value, maximum = 200) {
    if (typeof value !== 'string')
        return '';
    const text = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
    return [...text].length > maximum ? `${[...text].slice(0, maximum - 1).join('')}…` : text;
}

export function validStationId(value) {
    return typeof value === 'string' && TIDE_STATION_PATTERN.test(value);
}

export function stationMetadataUrl(station) {
    const base = testEndpoint('WIDGETRY_TIDES_STATION_URL') ?? NOAA_STATIONS_URL;
    return `${base}/${encodeURIComponent(station)}.json`;
}

export function stationPageUrl(station) {
    return `${NOAA_STATION_PAGE}?id=${encodeURIComponent(station)}`;
}

// "YYYYMMDD HH:MM" in UTC, the form the CO-OPS API expects.
export function apiDate(seconds) {
    const date = new Date(seconds * 1000);
    return `${date.getUTCFullYear()}${pad2(date.getUTCMonth() + 1)}${pad2(date.getUTCDate())} ` +
        `${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}`;
}

// A window that covers the station's local day and the next 24 hours no matter
// which US offset the station uses: yesterday through two days ahead in GMT.
export function predictionWindow(nowSeconds = Date.now() / 1000) {
    const today = Math.floor(nowSeconds / DAY) * DAY;
    return {begin: today - DAY, end: today + 3 * DAY - 60};
}

export function predictionsUrl(station, options = {}) {
    const base = testEndpoint('WIDGETRY_TIDES_URL') ?? NOAA_DATA_URL;
    const units = TIDE_UNITS.includes(options.units) ? options.units : 'english';
    const datum = TIDE_DATUMS.includes(options.datum) ? options.datum : 'MLLW';
    const interval = options.interval === 'h' ? 'h' : 'hilo';
    const timeZone = options.timeZone === 'lst_ldt' || options.timeZone === 'lst'
        ? options.timeZone : 'gmt';
    const query = {
        product: 'predictions',
        application: 'widgetry',
        format: 'json',
        station,
        datum,
        time_zone: timeZone,
        units,
        interval,
    };
    if (options.begin !== undefined && options.end !== undefined) {
        query.begin_date = apiDate(Number(options.begin));
        query.end_date = apiDate(Number(options.end));
    } else if (options.date) {
        query.date = String(options.date);
    } else {
        query.date = 'today';
    }
    const encoded = Object.entries(query)
        .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
        .join('&');
    return `${base}?${encoded}`;
}

// Parse a CO-OPS "YYYY-MM-DD HH:MM" timestamp. GMT is the default and is
// unambiguous; an explicit ISO offset is honored too.
export function parseTideTime(value, timeZone = 'gmt', station = null) {
    if (typeof value !== 'string')
        return null;
    const text = value.trim();
    if (!text)
        return null;
    if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) {
        const milliseconds = Date.parse(text);
        return Number.isFinite(milliseconds) ? milliseconds / 1000 : null;
    }
    const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(text);
    if (!match)
        return null;
    const [year, month, day, hour, minute, second] = match.slice(1).map(Number);
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59)
        return null;
    const milliseconds = Date.UTC(year, month - 1, day, hour, minute, second || 0);
    const date = new Date(milliseconds);
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 ||
        date.getUTCDate() !== day || date.getUTCHours() !== hour ||
        date.getUTCMinutes() !== minute)
        return null;
    if (timeZone === 'gmt')
        return milliseconds / 1000;
    if (!station)
        return null;
    const naive = milliseconds / 1000;
    if (timeZone === 'lst') {
        // Local standard time never includes daylight saving.
        return naive - standardOffsetSeconds(station);
    }
    if (timeZone !== 'lst_ldt')
        return null;
    // Local standard/daylight time: place it on the UTC timeline with the
    // station's offset at that instant. A second pass resolves the offset
    // change at a DST boundary; the repeated fall-back hour is inherently
    // ambiguous in a local-only timestamp.
    const first = naive - stationOffsetSeconds(station, naive);
    return naive - stationOffsetSeconds(station, first);
}

export function parsePredictions(payload, options = {}) {
    const data = json(payload);
    if (!data || typeof data !== 'object' || data.error || data.errorMsg)
        return null;
    if (!Array.isArray(data.predictions))
        return null;
    const timeZone = options.timeZone ?? 'gmt';
    const predictions = [];
    for (const item of data.predictions.slice(0, 1000)) {
        if (!item || typeof item !== 'object')
            continue;
        const at = parseTideTime(item.t, timeZone, options.station);
        const value = Number(item.v);
        if (at === null || !Number.isFinite(value))
            continue;
        const type = item.type === 'H' || item.type === 'L' ? item.type : null;
        predictions.push({time: String(item.t), at, value, type});
    }
    return predictions;
}

// A user-safe error code for a CO-OPS error body, or null when the payload is
// not an error. Response text never reaches the UI.
export function predictionError(payload) {
    const data = json(payload);
    if (!data || typeof data !== 'object')
        return null;
    const message = clean(data.error?.message ?? data.errorMsg ?? data.error?.errorMsg, 400);
    if (!message)
        return null;
    if (/no data|not.{0,20}offer|no.{0,10}prediction/i.test(message))
        return 'no-data';
    if (/station|invalid|not valid/i.test(message))
        return 'no-station';
    return 'bad-reply';
}

export function parseStation(payload) {
    const data = json(payload);
    const station = Array.isArray(data?.stations) ? data.stations[0] : null;
    if (!station || typeof station !== 'object')
        return null;
    const id = clean(station.id, 32);
    if (!id)
        return null;
    const offset = Number(station.timezonecorr);
    const timeZone = clean(station.timezone, 20);
    const dstPolicy = metadataDstPolicy(station);
    return {
        id,
        name: clean(station.name, 120) || `Station ${id}`,
        state: clean(station.state, 40),
        latitude: Number.isFinite(Number(station.lat)) ? Number(station.lat) : null,
        longitude: Number.isFinite(Number(station.lng)) ? Number(station.lng) : null,
        timeZone,
        daylightTimeZone: DAYLIGHT_ZONES[timeZone] ?? '',
        utcOffsetHours: Number.isFinite(offset) ? offset : null,
        // Effective policy, not the raw flag: Pearl Harbor reports
        // observedst=true but its lst and lst_ldt predictions are identical.
        observesDst: dstPolicy === 'us',
        reportedObservedst: station.observedst === true,
        dstPolicy,
        dstDeltaSeconds: 3600,
        // Without a standard offset the UTC timeline is used and the card
        // labels times UTC rather than guessing a zone.
        fallback: !Number.isFinite(offset),
    };
}

export function standardOffsetSeconds(station) {
    const hours = Number(station?.utcOffsetHours);
    return Number.isFinite(hours) ? Math.round(hours * 3600) : 0;
}

function nthSunday(year, month, nth) {
    const first = new Date(Date.UTC(year, month, 1));
    return 1 + (7 - first.getUTCDay()) % 7 + (nth - 1) * 7;
}

// US DST: second Sunday in March at 02:00 local standard time through the
// first Sunday in November at 02:00 local daylight time. The daylight offset
// is normally one hour but is taken from the station's own lst/lst_ldt data.
export function dstBounds(year, standardOffset, dstDelta = 3600) {
    const startDay = nthSunday(year, 2, 2);
    const endDay = nthSunday(year, 10, 1);
    return {
        start: Date.UTC(year, 2, startDay, 2, 0, 0) / 1000 - standardOffset,
        end: Date.UTC(year, 10, endDay, 2, 0, 0) / 1000 - (standardOffset + dstDelta),
    };
}

export function stationOffsetSeconds(station, atSeconds) {
    const standard = standardOffsetSeconds(station);
    const policy = station?.dstPolicy ?? (station?.observesDst ? 'us' : 'none');
    if (policy !== 'us')
        return standard;
    const delta = Number.isFinite(Number(station?.dstDeltaSeconds))
        ? Number(station.dstDeltaSeconds) : 3600;
    if (!delta)
        return standard;
    const year = new Date(atSeconds * 1000).getUTCFullYear();
    const {start, end} = dstBounds(year, standard, delta);
    return atSeconds >= start && atSeconds < end ? standard + delta : standard;
}

// Compare matching lst and lst_ldt high/low predictions. NOAA's local
// standard and local standard/daylight products differ only when the station
// actually applies daylight time, so this is authoritative even where the
// metadata's observedst flag is wrong.
export function detectDstPolicy(standardEvents, daylightEvents) {
    const key = event => `${event?.type ?? ''}:${Number(event?.value).toFixed(3)}`;
    const available = new Map();
    for (const event of Array.isArray(daylightEvents) ? daylightEvents : []) {
        if (!event || typeof event.time !== 'string')
            continue;
        const id = key(event);
        if (!available.has(id))
            available.set(id, []);
        available.get(id).push(event);
    }
    const deltas = [];
    for (const event of Array.isArray(standardEvents) ? standardEvents : []) {
        if (!event || typeof event.time !== 'string')
            continue;
        const match = available.get(key(event))?.shift();
        if (!match)
            continue;
        const standard = parseTideTime(event.time, 'gmt');
        const daylight = parseTideTime(match.time, 'gmt');
        if (standard !== null && daylight !== null)
            deltas.push(daylight - standard);
    }
    if (!deltas.length)
        return {known: false, observesDst: null, dstDeltaSeconds: null, matches: 0};
    const largest = deltas.reduce((best, delta) =>
        Math.abs(delta) > Math.abs(best) ? delta : best, 0);
    const observesDst = Math.abs(largest) >= 1800;
    return {
        known: true,
        observesDst,
        dstDeltaSeconds: observesDst ? largest : 0,
        matches: deltas.length,
    };
}

// The abbreviation for the offset actually in force. NOAA's `timezone` field
// is the standard abbreviation (PST), so a summer PDT display must not keep
// saying PST. Unknown abbreviations fall back to a numeric UTC offset.
export function stationZoneLabel(station, atSeconds = Date.now() / 1000) {
    if (station?.fallback)
        return 'UTC';
    const standard = standardOffsetSeconds(station);
    const offset = stationOffsetSeconds(station, atSeconds);
    if (offset === standard)
        return station?.timeZone || 'station time';
    const daylight = station?.daylightTimeZone || DAYLIGHT_ZONES[station?.timeZone];
    if (daylight)
        return daylight;
    const hours = offset / 3600;
    return `UTC${hours < 0 ? '−' : '+'}${Math.abs(hours)}`;
}

export function stationTime(atSeconds, station) {
    return atSeconds + stationOffsetSeconds(station, atSeconds);
}

// A station-local day/time label. The station offset is applied before using
// the UTC getters, so the host's own timezone cannot shift the result.
export function formatTideTime(atSeconds, station, nowSeconds = null, clockFormat = '24h') {
    if (!Number.isFinite(atSeconds))
        return '–';
    const twelve = clockFormat === true || clockFormat === '12h';
    const local = new Date(stationTime(atSeconds, station) * 1000);
    const hours = local.getUTCHours();
    const minutes = local.getUTCMinutes();
    const time = twelve
        ? `${hours % 12 || 12}:${pad2(minutes)} ${hours < 12 ? 'AM' : 'PM'}`
        : `${pad2(hours)}:${pad2(minutes)}`;
    if (nowSeconds === null || nowSeconds === undefined)
        return time;
    const nowLocal = new Date(stationTime(nowSeconds, station) * 1000);
    const day = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) / DAY;
    const today = Date.UTC(nowLocal.getUTCFullYear(), nowLocal.getUTCMonth(), nowLocal.getUTCDate()) / DAY;
    const label = day === today ? 'Today' : day === today + 1 ? 'Tomorrow' : SHORT_DAYS[local.getUTCDay()];
    return `${label} ${time}`;
}

export function formatTideHeight(value, units = 'english') {
    const number = Number(value);
    if (!Number.isFinite(number))
        return '–';
    const metric = units === 'metric';
    const digits = metric ? 2 : 1;
    const text = formatFixed(Math.abs(number), digits);
    return `${number < 0 ? '−' : ''}${text} ${metric ? 'm' : 'ft'}`;
}

export function nextTides(events, nowSeconds = Date.now() / 1000) {
    const sorted = (Array.isArray(events) ? events : [])
        .filter(event => event && Number.isFinite(event.at))
        .slice()
        .sort((a, b) => a.at - b.at);
    const upcoming = sorted.filter(event => event.at > nowSeconds);
    const nextHigh = upcoming.find(event => event.type === 'H') ?? null;
    const nextLow = upcoming.find(event => event.type === 'L') ?? null;
    let previous = null;
    for (let index = sorted.length - 1; index >= 0; index--) {
        if (sorted[index].at <= nowSeconds) {
            previous = sorted[index];
            break;
        }
    }
    let state = null;
    if (nextHigh && nextLow)
        state = nextHigh.at < nextLow.at ? 'rising' : 'falling';
    else if (nextHigh)
        state = 'rising';
    else if (nextLow)
        state = 'falling';
    else if (previous)
        state = previous.type === 'L' ? 'rising' : 'falling';
    return {nextHigh, nextLow, previous, state};
}

// The next `count` hourly predictions starting at the current hour.
export function tideCurve(hourly, nowSeconds = Date.now() / 1000, count = 24) {
    const start = Math.floor(nowSeconds / HOUR) * HOUR;
    const end = start + count * HOUR;
    return (Array.isArray(hourly) ? hourly : [])
        .filter(entry => entry && Number.isFinite(entry.at) && entry.at >= start && entry.at < end)
        .slice()
        .sort((a, b) => a.at - b.at)
        .slice(0, count);
}

// Cache identity: station, units, datum, and the UTC day. The station id is not
// a secret; no coordinates, credentials, or response text are part of the key.
export function tideCacheKey(station, units = 'english', datum = 'MLLW', day = null) {
    const date = day ?? new Date().toISOString().slice(0, 10);
    return `${station}:${units}:${datum}:${date}`;
}

// Compatibility aliases for callers that use provider-qualified names.
export const tidePredictionsUrl = predictionsUrl;
export const parseTides = parsePredictions;
export const parseNoaaPredictions = parsePredictions;
export const parseNoaaStation = parseStation;
export const nextHighLow = nextTides;