// Unit selection for weather data.
//
// resolveUnits(units, fallback) is explicit: the caller passes the configured
// fallback, and the locale country can be injected for tests. The production
// default reads the locale environment, skipping C/POSIX and values with no
// region so they can use the configured fallback instead.

import GLib from 'gi://GLib';

export const FAHRENHEIT_REGIONS = ['US', 'LR', 'MM', 'BS', 'BZ', 'KY', 'PW', 'FM', 'MH'];

// Assigned ISO 3166-1 alpha-2 codes. A locale such as xx_YY has the right
// shape but no assigned territory; it must use the configured fallback
// rather than silently becoming Celsius.
const ASSIGNED_REGIONS = `AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF
BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG
CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC
EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL
GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN
IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA
LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN
MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP
NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO
RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV
SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG
UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW`;

function isAssignedRegion(country) {
    return ASSIGNED_REGIONS.split(/\s+/).includes(country);
}

// The first meaningful locale country, or '' when the environment has none.
// LC_ALL/LC_MEASUREMENT/LANG are scanned in priority order; C and POSIX are
// not regions, and neither is a bare language such as "en" or an unassigned
// territory such as YY.
export function localeCountry(getenv = GLib.getenv) {
    for (const variable of ['LC_ALL', 'LC_MEASUREMENT', 'LANG']) {
        const value = getenv(variable);
        if (!value)
            continue;
        const locale = value.split('.')[0].split('@')[0];
        if (!locale || locale === 'C' || locale === 'POSIX')
            continue;
        const country = locale.includes('_') ? locale.split('_').pop().toUpperCase() : '';
        if (isAssignedRegion(country))
            return country;
    }
    return '';
}

// The fallback to store for a new weather widget on this install: Fahrenheit
// where the locale identifies a Fahrenheit-using region, otherwise Celsius.
// Never an unexplained hard-coded Celsius for a US-configured install.
export function defaultUnitsFallback() {
    return FAHRENHEIT_REGIONS.includes(localeCountry()) ? 'fahrenheit' : 'celsius';
}

// Explicit: units may be 'auto', in which case a meaningful locale country
// decides and the configured fallback is used only when no such country
// exists. An omitted fallback is itself derived from the install locale, not
// an unexplained Celsius. Pass `country` to make the locale input explicit
// too (tests do); production uses the environment scan above.
export function resolveUnits(units, fallback = defaultUnitsFallback(), country = localeCountry()) {
    if (units === 'celsius' || units === 'fahrenheit')
        return units;
    const region = typeof country === 'string' ? country.toUpperCase() : '';
    if (isAssignedRegion(region))
        return FAHRENHEIT_REGIONS.includes(region) ? 'fahrenheit' : 'celsius';
    return fallback === 'fahrenheit' ? 'fahrenheit' : 'celsius';
}