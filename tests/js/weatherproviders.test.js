// Focused phase-3 coverage: MET Norway parsing/daily aggregation, provider
// URL and click builders, locale-aware units, cache identity, old configs,
// and per-widget provider selection.
import GLib from 'gi://GLib';

import {
    newWidget, normalizeConfig, validateConfig,
} from '../../gnome-extension/lib/config.js';
import {weatherModel} from '../../gnome-extension/lib/render.js';
import {
    WeatherService, cacheKey, defaultUnitsFallback, localeCountry, resolveUnits,
} from '../../gnome-extension/lib/weather.js';
import {
    MET_FORECAST_URL, WEATHER_PROVIDERS, metForecastUrl, metNorway, openMeteo,
    parseMetForecast, providerCacheKey, providerFor,
} from '../../gnome-extension/lib/weatherproviders.js';
import {assert, assertEqual, assertThrows, describe, it} from './harness.js';
import {withEnv} from './helpers.js';

const zoneExists = name => GLib.TimeZone.new_identifier(name) !== null;
const NOW = Date.parse('2026-12-27T12:00:00Z') / 1000;

function metEntry(time, temperature, {
    symbol = null, key = 'next_1_hours', humidity = null, wind = null,
    direction = null, gust = null, apparent = null,
} = {}) {
    const details = {air_temperature: temperature};
    if (humidity !== null)
        details.relative_humidity = humidity;
    if (wind !== null)
        details.wind_speed = wind;
    if (direction !== null)
        details.wind_from_direction = direction;
    if (gust !== null)
        details.wind_speed_of_gust = gust;
    if (apparent !== null)
        details.apparent_temperature = apparent;
    const data = {instant: {details}};
    if (symbol)
        data[key] = {summary: {symbol_code: symbol}};
    return {time, data};
}

function metPayload(entries) {
    return {properties: {timeseries: entries}};
}

function close(actual, expected, message = '') {
    assert(Math.abs(actual - expected) < 1e-9,
        `${message}: expected ${expected}, got ${actual}`);
}

function localeEnv(values) {
    return name => Object.hasOwn(values, name) ? values[name] : null;
}

async function withLocale({lcAll = null, measurement = null, lang = null}, body) {
    await withEnv('LC_ALL', lcAll, async () => {
        await withEnv('LC_MEASUREMENT', measurement, async () => {
            await withEnv('LANG', lang, body);
        });
    });
}

function weatherWidget(options = {}) {
    return {
        type: 'weather', refresh: 900,
        options: {latitude: 52.52, longitude: 13.405, units: 'celsius', ...options},
    };
}

describe('MET Norway forecast parsing', () => {
    it('uses the latest timeseries entry at or before fetchedAt for current fields', () => {
        const entries = [
            metEntry('2026-12-27T15:00:00Z', 1, {
                symbol: 'cloudy', humidity: 90, wind: 1, direction: 90,
            }),
            metEntry('2026-12-27T16:00:00Z', 2, {
                symbol: 'cloudy', humidity: 85, wind: 2, direction: 100,
            }),
            metEntry('2026-12-27T17:00:00Z', 3, {
                symbol: 'clearsky_day', humidity: 70, wind: 3, direction: 200,
                gust: 4, apparent: 2,
            }),
            metEntry('2026-12-27T18:00:00Z', 4, {
                symbol: 'clearsky_night', humidity: 65, wind: 4, direction: 210,
            }),
        ];
        const fetchedAt = Date.parse('2026-12-27T17:26:28Z') / 1000;
        const data = parseMetForecast(metPayload(entries), 'celsius', fetchedAt);
        assertEqual(data.temperature, 3);
        assertEqual(data.apparent, 2);
        assertEqual(data.humidity, 70);
        assertEqual(data.code, 0);
        assertEqual(data.is_day, true);
        assertEqual(data.wind, 10.8);
        assertEqual(data.wind_direction, 200);
        assertEqual(data.wind_gusts, 14.4);
        assertEqual(data.fetched_at, fetchedAt);
        assertEqual(data.wind_hourly.map(hour => hour.time), [
            '2026-12-27T17:00:00Z', '2026-12-27T18:00:00Z',
        ]);
        assertEqual(data.wind_hourly[0],
            {time: '2026-12-27T17:00:00Z', speed: 10.8, direction: 200, gusts: 14.4});

        // Exact timestamp boundary is inclusive; the following hour is not.
        assertEqual(parseMetForecast(metPayload(entries), 'celsius',
            Date.parse('2026-12-27T17:00:00Z') / 1000).temperature, 3);
        assertEqual(parseMetForecast(metPayload(entries), 'celsius',
            Date.parse('2026-12-27T16:59:59Z') / 1000).temperature, 2);
        // A wholly future series falls back to its first entry.
        assertEqual(parseMetForecast(metPayload(entries), 'celsius',
            Date.parse('2026-12-27T14:00:00Z') / 1000).temperature, 1);
    });

    it('maps MET symbol codes to the shared WMO conditions and day/night', () => {
        const cases = {
            clearsky_day: [0, true],
            clearsky_night: [0, false],
            clearsky_polartwilight: [0, true],
            fair_day: [1, true],
            partlycloudy_day: [2, true],
            cloudy: [3, true],
            fog: [45, true],
            lightrain_day: [61, true],
            rain: [63, true],
            heavyrain_night: [65, false],
            lightrainshowers_day: [80, true],
            rainshowers_day: [81, true],
            heavyrainshowers_day: [82, true],
            lightsnow: [71, true],
            snow: [73, true],
            heavysnow: [75, true],
            lightsnowshowers_day: [85, true],
            heavysnowshowers_day: [86, true],
            sleet: [66, true],
            heavysleet: [67, true],
            rainandthunder: [95, true],
            unknown_symbol: [3, true],
        };
        for (const [symbol, [code, isDay]] of Object.entries(cases)) {
            const data = parseMetForecast(metPayload([
                metEntry('2026-12-27T12:00:00Z', 5, {symbol}),
            ]), 'celsius', NOW);
            assertEqual(data.code, code, symbol);
            assertEqual(data.is_day, isDay, symbol);
        }
    });

    it('aggregates four UTC days, skips past dates, and picks a daytime symbol', () => {
        const entries = [
            metEntry('2026-12-26T23:00:00Z', -10, {symbol: 'snow_night', key: 'next_6_hours'}),
            metEntry('2026-12-27T00:00:00Z', 0, {symbol: 'clearsky_night', key: 'next_6_hours'}),
            metEntry('2026-12-27T06:00:00Z', 2, {symbol: 'lightrain_day', key: 'next_6_hours'}),
            metEntry('2026-12-27T12:00:00Z', 8, {symbol: 'partlycloudy_day', key: 'next_6_hours'}),
            metEntry('2026-12-27T18:00:00Z', 4, {symbol: 'heavyrain_night', key: 'next_6_hours'}),
            metEntry('2026-12-28T00:00:00Z', 1, {symbol: 'snow_night', key: 'next_6_hours'}),
            metEntry('2026-12-28T12:00:00Z', 6, {symbol: 'snow_day', key: 'next_6_hours'}),
            metEntry('2026-12-29T12:00:00Z', 5, {symbol: 'rain_day', key: 'next_6_hours'}),
            metEntry('2026-12-30T12:00:00Z', 7, {symbol: 'fog', key: 'next_6_hours'}),
            metEntry('2026-12-31T12:00:00Z', 9, {symbol: 'clearsky_day', key: 'next_6_hours'}),
        ];
        const data = parseMetForecast(metPayload(entries), 'celsius',
            Date.parse('2026-12-27T12:30:00Z') / 1000);
        assertEqual(data.daily.map(day => day.date), [
            '2026-12-27', '2026-12-28', '2026-12-29', '2026-12-30',
        ]);
        assertEqual(data.daily[0], {date: '2026-12-27', code: 2, max: 8, min: 0});
        assertEqual(data.daily[1], {date: '2026-12-28', code: 73, max: 6, min: 1});
        assertEqual(data.daily[2], {date: '2026-12-29', code: 63, max: 5, min: 5});
        assertEqual(data.daily[3], {date: '2026-12-30', code: 45, max: 7, min: 7});
    });

    it('converts temperature, apparent temperature, wind and gusts for display units', () => {
        const entries = [metEntry('2026-12-27T12:00:00Z', 10, {
            symbol: 'clearsky_day', humidity: 50, wind: 10, direction: 270,
            gust: 12, apparent: 8,
        })];
        const metric = parseMetForecast(metPayload(entries), 'celsius', NOW);
        assertEqual(metric.temperature, 10);
        assertEqual(metric.apparent, 8);
        assertEqual(metric.wind, 36);
        assertEqual(metric.wind_gusts, 43.2);
        assertEqual(metric.wind_hourly[0],
            {time: '2026-12-27T12:00:00Z', speed: 36, direction: 270, gusts: 43.2});

        const imperial = parseMetForecast(metPayload(entries), 'fahrenheit', NOW);
        assertEqual(imperial.temperature, 50);
        close(imperial.apparent, 46.4, 'apparent Fahrenheit');
        close(imperial.wind, 22.369362920544, 'wind mph');
        close(imperial.wind_gusts, 26.8432355046528, 'gust mph');
        close(imperial.wind_hourly[0].speed, 22.369362920544, 'hourly mph');
        close(imperial.wind_hourly[0].gusts, 26.8432355046528, 'hourly gust mph');
    });

    it('converts daily extrema to Fahrenheit', () => {
        const entries = [
            metEntry('2026-12-27T06:00:00Z', 0, {symbol: 'clearsky_night'}),
            metEntry('2026-12-27T15:00:00Z', 20, {symbol: 'clearsky_day'}),
        ];
        const data = parseMetForecast(metPayload(entries), 'fahrenheit',
            Date.parse('2026-12-27T12:00:00Z') / 1000);
        assertEqual(data.daily, [{date: '2026-12-27', code: 0, max: 68, min: 32}]);
        assertEqual(data.temperature, 32); // latest entry at/before noon is 06:00
    });

    it('rejects malformed payloads and missing temperatures', async () => {
        await assertThrows(() => parseMetForecast(null, 'celsius', NOW),
            /unexpected response from the weather service/);
        await assertThrows(() => parseMetForecast({properties: {timeseries: []}}, 'celsius', NOW),
            /unexpected response from the weather service/);
        await assertThrows(() => parseMetForecast(metPayload([
            {time: '2026-12-27T12:00:00Z', data: {instant: {details: {}}}},
        ]), 'celsius', NOW), /the weather service returned no temperature/);
    });
});

describe('weather provider builders and click targets', () => {
    it('builds the MET compact URL with four decimals and no unit parameter', () => {
        assertEqual(metForecastUrl(52.52, 13.405, 'celsius'),
            `${MET_FORECAST_URL}?lat=52.5200&lon=13.4050`);
        assertEqual(metForecastUrl(-13.405, 1.23456, 'fahrenheit'),
            `${MET_FORECAST_URL}?lat=-13.4050&lon=1.2346`);
        const url = metForecastUrl(52.52, 13.405, 'fahrenheit');
        assert(!url.includes('unit'), url);
        assert(!url.includes('temperature'), url);
    });

    it('honours the MET endpoint override only in test mode', async () => {
        const endpoint = 'http://127.0.0.1:9/met';
        await withEnv('WIDGETRY_MET_FORECAST_URL', endpoint, async () => {
            await withEnv('WIDGETRY_TEST', null, async () => {
                assert(metForecastUrl(1, 2, 'celsius').startsWith(MET_FORECAST_URL));
            });
            await withEnv('WIDGETRY_TEST', '1', async () => {
                assertEqual(metForecastUrl(1, 2, 'celsius'),
                    `${endpoint}?lat=1.0000&lon=2.0000`);
            });
        });
    });

    it('keeps provider ids, fallback and source ownership explicit', () => {
        assertEqual(WEATHER_PROVIDERS.map(provider => provider.id),
            ['open-meteo', 'met-norway']);
        assertEqual(providerFor('open-meteo'), openMeteo);
        assertEqual(providerFor('met-norway'), metNorway);
        assertEqual(providerFor('unknown'), openMeteo);
        assertEqual(providerFor(undefined), openMeteo);
        // Geocoding, air quality, and cloud cover stay on Open-Meteo.
        assertEqual(metNorway.geocodingUrl, openMeteo.geocodingUrl);
        assertEqual(metNorway.parseGeocoding, openMeteo.parseGeocoding);
        assertEqual(metNorway.airQualityUrl, openMeteo.airQualityUrl);
        assertEqual(metNorway.parseAirQuality, openMeteo.parseAirQuality);
        assertEqual(metNorway.cloudsUrl, openMeteo.cloudsUrl);
        assertEqual(metNorway.parseClouds, openMeteo.parseClouds);
    });

    it('uses Windy for Open-Meteo and yr.no only for MET Norway', () => {
        assertEqual(openMeteo.pageUrl(52.52, 13.405),
            'https://www.windy.com/?52.520,13.405,8');
        assertEqual(metNorway.pageUrl(52.52, 13.405),
            'https://www.yr.no/en/forecast/daily-table/52.520,13.405');

        const base = {location: 'Oslo', latitude: 59.91, longitude: 10.75,
            units: 'celsius', show_forecast: true};
        assertEqual(weatherModel({options: {...base, weather_provider: 'open-meteo'}},
            null, new Date()).link, 'https://www.windy.com/?59.910,10.750,8');
        assertEqual(weatherModel({options: {...base, weather_provider: 'met-norway'}},
            null, new Date()).link,
        'https://www.yr.no/en/forecast/daily-table/59.910,10.750');
        assertEqual(weatherModel({options: {...base, weather_provider: 'future'}},
            null, new Date()).link, 'https://www.windy.com/?59.910,10.750,8');
    });
});

describe('locale-aware units', () => {
    it('skips C, POSIX, regionless and unassigned locales', () => {
        assertEqual(localeCountry(localeEnv({LC_ALL: 'C'})), '');
        assertEqual(localeCountry(localeEnv({LC_ALL: 'POSIX'})), '');
        assertEqual(localeCountry(localeEnv({LANG: 'C.UTF-8'})), '');
        assertEqual(localeCountry(localeEnv({LANG: 'en'})), '');
        assertEqual(localeCountry(localeEnv({LANG: 'en_US.UTF-8'})), 'US');
        assertEqual(localeCountry(localeEnv({LC_ALL: 'C', LANG: 'de_DE.UTF-8'})), 'DE');
        assertEqual(localeCountry(localeEnv({LC_ALL: 'xx_YY.UTF-8'})), '');
        assertEqual(localeCountry(localeEnv({LC_ALL: 'en_ZZ', LANG: 'en_US.UTF-8'})), 'US');
        assertEqual(localeCountry(localeEnv({LC_ALL: 'en_UK.UTF-8', LC_MEASUREMENT: 'fr_FR'})), 'FR');
        assertEqual(localeCountry(localeEnv({LC_ALL: 'en_US.UTF-8@custom'})), 'US');
        assertEqual(localeCountry(localeEnv({LC_MEASUREMENT: 'es_ES.UTF-8'})), 'ES');
    });

    it('resolves explicit units first, then a meaningful region, then the fallback', () => {
        assertEqual(resolveUnits('celsius', 'fahrenheit', 'US'), 'celsius');
        assertEqual(resolveUnits('fahrenheit', 'celsius', 'DE'), 'fahrenheit');
        assertEqual(resolveUnits('auto', 'celsius', 'US'), 'fahrenheit');
        assertEqual(resolveUnits('auto', 'fahrenheit', 'DE'), 'celsius');
        assertEqual(resolveUnits('auto', 'fahrenheit', ''), 'fahrenheit');
        assertEqual(resolveUnits('auto', 'celsius', ''), 'celsius');
        assertEqual(resolveUnits('auto', 'fahrenheit', 'ZZ'), 'fahrenheit');
        assertEqual(resolveUnits('auto', 'kelvin', ''), 'celsius');
        assertEqual(resolveUnits(undefined, 'fahrenheit', 'US'), 'fahrenheit');
        for (const region of ['US', 'LR', 'MM', 'BS', 'BZ', 'KY', 'PW', 'FM', 'MH'])
            assertEqual(resolveUnits('auto', 'celsius', region), 'fahrenheit', region);
        for (const region of ['DE', 'GB', 'CA', 'JP', 'BR'])
            assertEqual(resolveUnits('auto', 'fahrenheit', region), 'celsius', region);
    });

    it('derives the omitted fallback from the install locale', async () => {
        await withLocale({lcAll: 'en_US.UTF-8'}, async () => {
            assertEqual(localeCountry(), 'US');
            assertEqual(defaultUnitsFallback(), 'fahrenheit');
            assertEqual(resolveUnits('auto'), 'fahrenheit');
        });
        await withLocale({lcAll: 'C'}, async () => {
            assertEqual(localeCountry(), '');
            assertEqual(defaultUnitsFallback(), 'celsius');
            assertEqual(resolveUnits('auto'), 'celsius');
        });
        await withLocale({lcAll: 'POSIX', lang: 'en_US.UTF-8'}, async () => {
            assertEqual(localeCountry(), 'US');
            assertEqual(resolveUnits('auto'), 'fahrenheit');
        });
        await withLocale({lcAll: 'C.UTF-8'}, async () => {
            assertEqual(localeCountry(), '');
            assertEqual(resolveUnits('auto', 'fahrenheit'), 'fahrenheit');
        });
    });
});

describe('weather cache identity', () => {
    it('keeps the exact legacy Open-Meteo key and adds provider/unit suffixes', () => {
        const base = '52.520_13.405_celsius';
        assertEqual(cacheKey(52.52, 13.405, 'celsius'), base);
        assertEqual(providerCacheKey(52.52, 13.405, 'celsius'), base);
        assertEqual(cacheKey(52.52, 13.405, 'celsius', openMeteo), base);
        assertEqual(cacheKey(52.52, 13.405, 'celsius', metNorway),
            `${base}_met-norway`);
        assertEqual(cacheKey(52.52, 13.405, 'fahrenheit'),
            '52.520_13.405_fahrenheit');
        assertEqual(cacheKey(52.52, 13.405, 'fahrenheit', metNorway),
            '52.520_13.405_fahrenheit_met-norway');
        assertEqual(cacheKey(-52.52, -13.405, 'celsius'),
            'm52.520_m13.405_celsius');
    });

    it('maps the legacy key to the exact rounded-coordinate filename', async () => {
        const root = GLib.dir_make_tmp('widgetry-cache-identity-XXXXXX');
        try {
            await withEnv('WIDGETRY_CACHE_DIR', root, async () => {
                const service = new WeatherService(() => {}, {quiet: true});
                try {
                    assertEqual(service._path(cacheKey(52.52, 13.405, 'celsius')),
                        `${root}/weather/52.520_13.405_celsius.json`);
                    assertEqual(service._path(cacheKey(52.52, 13.405, 'celsius', metNorway)),
                        `${root}/weather/52.520_13.405_celsius_met-norway.json`);
                } finally {
                    service.destroy();
                }
            });
        } finally {
            GLib.rmdir(root);
        }
    });

    it('uses MET Expires/Last-Modified metadata for cache scheduling', () => {
        const service = new WeatherService(() => {}, {quiet: true});
        try {
            const headers = {
                Expires: 'Sun, 27 Dec 2026 17:53:01 GMT',
                'Last-Modified': 'Sun, 27 Dec 2026 17:21:20 GMT',
            };
            const message = {
                get_response_headers: () => ({
                    get_one: name => Object.hasOwn(headers, name) ? headers[name] : null,
                }),
            };
            const metadata = service._responseCacheMetadata(metNorway, message);
            assertEqual(metadata, {
                expires_at: Date.parse(headers.Expires) / 1000,
                last_modified: headers['Last-Modified'],
            });
            assertEqual(service._responseCacheMetadata(openMeteo, message), null);
            assertEqual(service._notBefore(
                {fetched_at: 1000, __cache: metadata}, metNorway, 900),
            Math.max(1900, metadata.expires_at));
            assertEqual(service._notBefore({fetched_at: 1000}, metNorway, 900), 1900);
            assertEqual(service._notBefore(
                {fetched_at: 1000, __cache: metadata}, openMeteo, 900), 1900);
        } finally {
            service.destroy();
        }
    });
});

describe('weather config compatibility', () => {
    it('keeps old weather units and defaults to Open-Meteo without freezing a fallback', () => {
        const old = {
            schema_version: 1,
            appearance: {},
            widgets: [{
                id: 'weather-old', type: 'weather', title: 'Weather', x: 10, y: 10,
                options: {
                    location: 'Berlin', latitude: 52.52, longitude: 13.405,
                    units: 'fahrenheit', show_forecast: true,
                },
            }],
        };
        const normalized = normalizeConfig(old);
        const options = normalized.widgets[0].options;
        assertEqual(options.units, 'fahrenheit');
        assertEqual(options.weather_provider, 'open-meteo');
        assert(!Object.hasOwn(options, 'units_fallback'));
        assert(validateConfig(normalized, zoneExists).ok);
    });

    it('resets an unknown provider so the config remains writable', () => {
        const raw = {
            schema_version: 1,
            appearance: {},
            widgets: [{
                id: 'weather-future', type: 'weather', title: 'Weather', x: 10, y: 10,
                options: {
                    latitude: 1, longitude: 2, units: 'auto',
                    weather_provider: 'future-provider', units_fallback: 'kelvin',
                },
            }],
        };
        assert(!validateConfig(raw, zoneExists).ok);
        const normalized = normalizeConfig(raw);
        const options = normalized.widgets[0].options;
        assertEqual(options.weather_provider, 'open-meteo');
        assert(['celsius', 'fahrenheit'].includes(options.units_fallback));
        assert(validateConfig(normalized, zoneExists).ok);
    });

    it('derives a new weather widget fallback at creation time', async () => {
        await withLocale({lcAll: 'C'}, async () => {
            assertEqual(newWidget('weather').options.units_fallback, 'celsius');
        });
        await withLocale({lcAll: 'en_US.UTF-8'}, async () => {
            assertEqual(newWidget('weather').options.units_fallback, 'fahrenheit');
        });
    });
});

describe('per-widget weather provider selection', () => {
    it('routes each widget to its provider and falls back to Open-Meteo', () => {
        const service = new WeatherService(() => {}, {quiet: true});
        try {
            const widgets = [
                weatherWidget({weather_provider: 'open-meteo'}),
                weatherWidget({weather_provider: 'met-norway'}),
                weatherWidget({weather_provider: 'future-provider'}),
                weatherWidget(),
                weatherWidget({
                    weather_provider: 'met-norway', units: 'auto', units_fallback: 'fahrenheit',
                }),
            ];
            const loads = [];
            service._load = key => loads.push(key);
            for (const widget of widgets)
                assertEqual(service.get(widget), null);
            const base = '52.520_13.405_celsius';
            assertEqual(loads, [
                base,
                `${base}_met-norway`,
                base,
                base,
                '52.520_13.405_fahrenheit_met-norway',
            ]);

            for (const key of new Set(loads))
                service._loaded.add(key);
            const fetches = [];
            service._fetch = (key, latitude, longitude, units, provider) => {
                fetches.push({key, units, id: provider.id});
            };
            for (const widget of widgets)
                service.get(widget);
            assertEqual(fetches.map(fetch => fetch.key), [
                base,
                `${base}_met-norway`,
                base,
                base,
                '52.520_13.405_fahrenheit_met-norway',
            ]);
            assertEqual(fetches.map(fetch => fetch.id), [
                'open-meteo', 'met-norway', 'open-meteo', 'open-meteo', 'met-norway',
            ]);
            assertEqual(fetches.map(fetch => fetch.units), [
                'celsius', 'celsius', 'celsius', 'celsius', 'fahrenheit',
            ]);
        } finally {
            service.destroy();
        }
    });

    it('lets an injected constructor provider stand in for default Open-Meteo', () => {
        const fake = {
            id: 'fake',
            forecastUrl: (latitude, longitude, units) =>
                `https://fake.invalid/${latitude}/${longitude}/${units}`,
            parseForecast: (payload, units, fetchedAt) => ({units, fetched_at: fetchedAt}),
        };
        const service = new WeatherService(() => {}, {provider: fake, quiet: true});
        try {
            const keys = [];
            service._load = key => keys.push(key);
            service.get(weatherWidget({weather_provider: 'open-meteo'}));
            service.get(weatherWidget());
            service.get(weatherWidget({weather_provider: 'future-provider'}));
            assertEqual(keys, [
                '52.520_13.405_celsius_fake',
                '52.520_13.405_celsius_fake',
                '52.520_13.405_celsius',
            ]);
        } finally {
            service.destroy();
        }
    });

    it('serves MET cache until Expires, then revalidates', async () => {
        const service = new WeatherService(() => {}, {quiet: true});
        try {
            const widget = weatherWidget({weather_provider: 'met-norway'});
            const key = cacheKey(52.52, 13.405, 'celsius', metNorway);
            service._loaded.add(key);
            service._data.set(key, {
                temperature: 4, fetched_at: 1000,
                __cache: {expires_at: 5000, last_modified: 'Sun, 27 Dec 2026 17:21:20 GMT'},
            });
            let requests = 0;
            service._request = () => {
                requests++;
                return Promise.resolve({temperature: 6});
            };
            service._now = () => 4000;
            assertEqual((await service.current(widget)).temperature, 4);
            assertEqual(requests, 0);
            service._now = () => 5001;
            assertEqual((await service.current(widget)).temperature, 6);
            assertEqual(requests, 1);
        } finally {
            service.destroy();
        }
    });
});

