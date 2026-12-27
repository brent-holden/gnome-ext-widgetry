// Weather provider interface and the shipped implementations.
//
// A provider is a plain object:
//   { id, name,
//     forecastUrl(lat, lon, units), parseForecast(payload, units, fetchedAt),
//     pageUrl(lat, lon),
//     geocodingUrl(name, count), parseGeocoding(payload),
//     airQualityUrl(lat, lon), parseAirQuality(payload),
//     cloudsUrl(lat, lon), parseClouds(payload) }
//
// Geocoding, air quality, and cloud cover stay on Open-Meteo for every
// provider; only the forecast and the click target change. The air-quality
// and cloud parsers/builders are pure functions that already live in
// sources.js; importing them here (and never the other way around) keeps the
// module graph acyclic. weather.js re-exports the Open-Meteo names as
// compatibility wrappers for existing callers and tests.

import GLib from 'gi://GLib';

import {
    airQualityUrl,
    cloudsUrl,
    forecastUrl as yrNoPageUrl,
    parseAirQuality,
    parseClouds,
    windMapUrl,
} from './sources.js';

export const FORECAST_URL = 'https://api.open-meteo.com/v1/forecast';
export const GEOCODING_URL = 'https://geocoding-api.open-meteo.com/v1/search';
export const MET_FORECAST_URL = 'https://api.met.no/weatherapi/locationforecast/2.0/compact';

// Test-only endpoint overrides. They are honoured only when WIDGETRY_TEST=1
// so a normal session can never be redirected by a stray environment
// variable; the production defaults above are always used otherwise.
function testEndpoint(name) {
    if (GLib.getenv('WIDGETRY_TEST') !== '1')
        return null;
    return GLib.getenv(name) || null;
}

export function forecastUrl(latitude, longitude, units) {
    const base = testEndpoint('WIDGETRY_FORECAST_URL') ?? FORECAST_URL;
    const query = {
        latitude: latitude.toFixed(4),
        longitude: longitude.toFixed(4),
        current: 'temperature_2m,apparent_temperature,relative_humidity_2m,' +
            'weather_code,is_day,wind_speed_10m,wind_direction_10m,wind_gusts_10m',
        hourly: 'wind_speed_10m,wind_direction_10m,wind_gusts_10m',
        daily: 'weather_code,temperature_2m_max,temperature_2m_min',
        timezone: 'auto',
        forecast_days: '4',
        forecast_hours: '24',
        temperature_unit: units,
        wind_speed_unit: units === 'fahrenheit' ? 'mph' : 'kmh',
    };
    const encoded = Object.entries(query)
        .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
        .join('&');
    return `${base}?${encoded}`;
}

// Python's urllib.parse.urlencode: spaces become "+", and !'()* are escaped too.
function formEncode(value) {
    return encodeURIComponent(String(value))
        .replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
        .replace(/%20/g, '+');
}

export function geocodingUrl(name, count = 6) {
    const base = testEndpoint('WIDGETRY_GEOCODING_URL') ?? GEOCODING_URL;
    const query = {name, count: String(count), language: 'en', format: 'json'};
    return `${base}?${Object.entries(query).map(([key, value]) =>
        `${formEncode(key)}=${formEncode(value)}`).join('&')}`;
}

function number(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function parseForecast(payload, units, fetchedAt) {
    if (!payload || typeof payload !== 'object' || typeof payload.current !== 'object')
        throw new Error('unexpected response from the weather service');
    const current = payload.current;
    const temperature = number(current.temperature_2m);
    if (temperature === null)
        throw new Error('the weather service returned no temperature');
    const daily = payload.daily && typeof payload.daily === 'object' ? payload.daily : {};
    const days = [];
    const dates = Array.isArray(daily.time) ? daily.time : [];
    for (let index = 0; index < Math.min(4, dates.length); index++) {
        const code = daily.weather_code?.[index];
        const high = number(daily.temperature_2m_max?.[index]);
        const low = number(daily.temperature_2m_min?.[index]);
        if (code === undefined || high === null || low === null)
            break;
        days.push({date: String(dates[index]), code: Number(code), max: high, min: low});
    }
    const hourly = payload.hourly && typeof payload.hourly === 'object' ? payload.hourly : {};
    const windHourly = [];
    const times = Array.isArray(hourly.time) ? hourly.time : [];
    for (let index = 0; index < Math.min(24, times.length); index++) {
        const speed = number(hourly.wind_speed_10m?.[index]);
        const direction = number(hourly.wind_direction_10m?.[index]);
        if (speed === null || direction === null)
            break;
        const gusts = number(hourly.wind_gusts_10m?.[index]);
        windHourly.push({time: String(times[index]), speed, direction, gusts});
    }
    return {
        temperature,
        apparent: number(current.apparent_temperature),
        humidity: number(current.relative_humidity_2m),
        wind: number(current.wind_speed_10m),
        wind_direction: number(current.wind_direction_10m),
        wind_gusts: number(current.wind_gusts_10m),
        wind_hourly: windHourly,
        code: Number(current.weather_code) || 0,
        is_day: current.is_day !== 0,
        units,
        daily: days,
        fetched_at: fetchedAt,
    };
}

// Places from an Open-Meteo geocoding response (mirrors parse_geocoding).
export function parseGeocoding(payload) {
    const results = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload.results : null;
    const places = [];
    for (const item of Array.isArray(results) ? results : []) {
        if (!item || typeof item !== 'object')
            continue;
        const latitude = number(item.latitude);
        const longitude = number(item.longitude);
        if (latitude === null || longitude === null || typeof item.name !== 'string')
            continue;
        const region = [item.admin1, item.country].filter(part => typeof part === 'string' && part).join(', ');
        places.push({
            name: item.name, region, label: region ? `${item.name}, ${region}` : item.name, latitude, longitude,
        });
    }
    return places;
}

// -- MET Norway (api.met.no locationforecast 2.0) ---------------------------
//
// The compact product is Celsius and m/s, with UTC timestamps and symbol
// codes. There is no unit query parameter; the parser converts to the
// requested display units. MET's terms require an identifying User-Agent
// with a contact URL (see weather.js USER_AGENT) and at most 4 decimals.

export function metForecastUrl(latitude, longitude, _units) {
    const base = testEndpoint('WIDGETRY_MET_FORECAST_URL') ?? MET_FORECAST_URL;
    return `${base}?lat=${latitude.toFixed(4)}&lon=${longitude.toFixed(4)}`;
}

function metSymbolBase(symbol) {
    return String(symbol ?? '')
        .replace(/_(day|night|polartwilight)$/, '')
        .replace(/_/g, '');
}

// MET symbol_code -> the WMO-style code condition() already understands.
function metSymbolCode(symbol) {
    const base = metSymbolBase(symbol);
    if (!base)
        return 0;
    if (base.includes('thunder'))
        return 95;
    if (base.includes('snow')) {
        if (base.includes('showers'))
            return base.includes('heavy') ? 86 : 85;
        if (base.includes('heavy'))
            return 75;
        if (base.includes('light'))
            return 71;
        return 73;
    }
    if (base.includes('sleet'))
        return base.includes('heavy') ? 67 : 66;
    if (base.includes('rain')) {
        if (base.includes('showers')) {
            if (base.includes('heavy'))
                return 82;
            return base.includes('light') ? 80 : 81;
        }
        if (base.includes('heavy'))
            return 65;
        return base.includes('light') ? 61 : 63;
    }
    switch (base) {
    case 'clearsky': return 0;
    case 'fair': return 1;
    case 'partlycloudy': return 2;
    case 'cloudy': return 3;
    case 'fog': return 45;
    default: return 3;
    }
}

function metIsDay(symbol) {
    return !String(symbol ?? '').endsWith('_night');
}

function metTemperature(value, units) {
    return units === 'fahrenheit' ? value * 9 / 5 + 32 : value;
}

function metWind(value, units) {
    return units === 'fahrenheit' ? value * 2.2369362920544 : value * 3.6;
}

function metSymbol(entry, preferred) {
    const data = entry?.data;
    for (const key of preferred) {
        const symbol = data?.[key]?.summary?.symbol_code;
        if (typeof symbol === 'string' && symbol)
            return symbol;
    }
    return null;
}

// A representative daytime symbol for a UTC day's entries.
function metDaySymbol(entries) {
    let best = null;
    let distance = Infinity;
    for (const entry of entries) {
        const symbol = metSymbol(entry, ['next_6_hours', 'next_12_hours', 'next_1_hours']);
        if (!symbol)
            continue;
        const hour = Number(String(entry.time).slice(11, 13));
        const fromNoon = Number.isFinite(hour) ? Math.abs(hour - 12) : 24;
        if (fromNoon < distance) {
            best = symbol;
            distance = fromNoon;
        }
    }
    return best ?? metSymbol(entries[0], ['next_1_hours', 'next_6_hours', 'next_12_hours']);
}

function metEntrySeconds(entry) {
    const milliseconds = Date.parse(String(entry?.time ?? ''));
    return Number.isFinite(milliseconds) ? milliseconds / 1000 : null;
}

export function parseMetForecast(payload, units, fetchedAt) {
    const series = payload && typeof payload === 'object' ? payload.properties?.timeseries : null;
    if (!Array.isArray(series) || series.length === 0)
        throw new Error('unexpected response from the weather service');
    const now = Number(fetchedAt);
    // MET responses can start in an earlier hour (and are cached), so the
    // first entry is not necessarily "now". Use the latest entry at or before
    // fetchedAt for every current field; fall back to the first entry only
    // when the whole series is in the future.
    let currentIndex = 0;
    if (Number.isFinite(now)) {
        let latest = -Infinity;
        for (let index = 0; index < series.length; index++) {
            const at = metEntrySeconds(series[index]);
            if (at !== null && at <= now && at >= latest) {
                latest = at;
                currentIndex = index;
            }
        }
    }
    const currentEntry = series[currentIndex] ?? series[0];
    const current = currentEntry?.data?.instant?.details;
    const temperature = number(current?.air_temperature);
    if (temperature === null)
        throw new Error('the weather service returned no temperature');
    const currentSymbol = metSymbol(currentEntry, ['next_1_hours', 'next_6_hours', 'next_12_hours']);

    // A cached response can cross midnight; never present a past UTC date as
    // today's high/low or shift it into the forecast list.
    const today = Number.isFinite(now) ? new Date(now * 1000).toISOString().slice(0, 10) : null;
    const byDate = new Map();
    for (const entry of series) {
        const match = /^(\d{4}-\d{2}-\d{2})T/.exec(String(entry?.time ?? ''));
        const value = number(entry?.data?.instant?.details?.air_temperature);
        if (!match || value === null)
            continue;
        if (today !== null && match[1] < today)
            continue;
        if (!byDate.has(match[1]))
            byDate.set(match[1], []);
        byDate.get(match[1]).push({entry, value});
    }
    const daily = [];
    for (const [date, values] of [...byDate.entries()].slice(0, 4)) {
        const temperatures = values.map(item => item.value);
        const symbol = metDaySymbol(values.map(item => item.entry));
        daily.push({
            date,
            code: metSymbolCode(symbol),
            max: metTemperature(Math.max(...temperatures), units),
            min: metTemperature(Math.min(...temperatures), units),
        });
    }

    const windHourly = [];
    for (const entry of series.slice(currentIndex, currentIndex + 24)) {
        const details = entry?.data?.instant?.details;
        const speed = number(details?.wind_speed);
        const direction = number(details?.wind_from_direction);
        if (speed === null || direction === null)
            break;
        const gusts = number(details?.wind_speed_of_gust);
        windHourly.push({
            time: String(entry.time),
            speed: metWind(speed, units),
            direction,
            gusts: gusts === null ? null : metWind(gusts, units),
        });
    }

    const apparent = number(current?.apparent_temperature ?? current?.apparent_air_temperature);
    const humidity = number(current?.relative_humidity);
    const wind = number(current?.wind_speed);
    const direction = number(current?.wind_from_direction);
    const gusts = number(current?.wind_speed_of_gust);
    return {
        temperature: metTemperature(temperature, units),
        apparent: apparent === null ? null : metTemperature(apparent, units),
        humidity,
        wind: wind === null ? null : metWind(wind, units),
        wind_direction: direction,
        wind_gusts: gusts === null ? null : metWind(gusts, units),
        wind_hourly: windHourly,
        code: metSymbolCode(currentSymbol),
        is_day: metIsDay(currentSymbol),
        units,
        daily,
        fetched_at: fetchedAt,
    };
}

export const openMeteo = {
    id: 'open-meteo',
    name: 'Open-Meteo',
    forecastUrl,
    parseForecast,
    // Open-Meteo has no forecast page; Windy is a documented non-Norway
    // destination for the same coordinates.
    pageUrl: windMapUrl,
    geocodingUrl,
    parseGeocoding,
    airQualityUrl,
    parseAirQuality,
    cloudsUrl,
    parseClouds,
};

export const metNorway = {
    id: 'met-norway',
    name: 'MET Norway',
    forecastUrl: metForecastUrl,
    parseForecast: parseMetForecast,
    // yr.no is the MET Norway forecast page, used only for this provider.
    pageUrl: yrNoPageUrl,
    // MET's terms require honoring Expires and using If-Modified-Since.
    cachePolicy: {expires: true, ifModifiedSince: true},
    // Geocoding, air quality, and stargazing deliberately stay on Open-Meteo.
    geocodingUrl,
    parseGeocoding,
    airQualityUrl,
    parseAirQuality,
    cloudsUrl,
    parseClouds,
};

export const WEATHER_PROVIDERS = [openMeteo, metNorway];

// The provider for an option value, falling back to Open-Meteo for a missing
// or unknown id.
export function providerFor(id) {
    return WEATHER_PROVIDERS.find(provider => provider.id === id) ?? openMeteo;
}

// Cache keys keep their historical form for Open-Meteo; another provider gets
// an id suffix so two backends never share a cache entry. The rounded
// coordinates are the documented private-weather-cache exception.
export function providerCacheKey(latitude, longitude, units, provider = openMeteo) {
    provider ??= openMeteo;
    const base = `${latitude.toFixed(3)}_${longitude.toFixed(3)}_${units}`.replace(/-/g, 'm');
    const id = provider.id;
    return !id || id === openMeteo.id ? base : `${base}_${id}`;
}