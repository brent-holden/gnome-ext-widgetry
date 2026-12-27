// Local collection schedules.
//
// Rules are validated JSON records (see records.js):
//   {"types":["trash"],"weekly":["mon","thu"]}
//   {"types":["recycling"],"biweekly":"2026-01-05"}
//   {"types":["yard"],"monthly":[1,15]}
// with an optional "time" (HH:MM, default 07:00). Exceptions skip a date or
// replace its types:
//   {"date":"2026-12-25","skip":true}
//   {"date":"2026-12-26","types":["recycling"],"note":"One day late"}
//
// A municipal calendar can also be imported from a local ICS file. Only
// VEVENT dates and yearly/monthly/weekly RRULEs are expanded; nothing is
// fetched. Parsed events are cached under $XDG_CACHE_HOME/widgetry/trash in
// a private directory with a hashed filename, keyed by the file's size and
// mtime, so the schedule never leaves the machine.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import {
    ensurePrivateDir, queryInfoAsync, readTextAsync, readTextPrefixAsync,
    writePrivateAsync,
} from './io.js';
import {
    WEEKDAYS, addDays, compareDateKeys, dateKeyOf, daysBetween, daysInMonth,
    formatDate, formatTime, localEpoch, parseDate, parseRecords, parseTime,
    parseTrashExceptionRecord, parseTrashRuleRecord, recordErrors, todayKey,
    toSeconds, validDate, weekdayOf,
} from './records.js';

const RELOAD_SECONDS = 300;
const ICS_CACHE_VERSION = 3;
const MAX_ICS_CHARS = 2 * 1024 * 1024;
const MAX_ICS_EVENTS = 500;
const MAX_OCCURRENCES = 5000;
// Municipal rules use small intervals. A huge one must not turn expansion
// into a main-loop hang, so anything above this is treated as malformed.
export const MAX_RRULE_INTERVAL = 100;
// A rule with thousands of BYxxx values can otherwise materialize a huge
// intermediate expansion before the occurrence cap. Valid municipal rules
// need only a handful; anything beyond these bounds is rejected.
export const MAX_BY_VALUES = 64;
export const MAX_BY_VALUE_CHARS = 2048;
export const MAX_RRULE_CHARS = 4096;
export const MAX_EVENT_DATES = 1024;
export const MAX_ICS_BYTES = 2 * 1024 * 1024;
const WEEKDAY_NAMES = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const SHORT_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const EVENING_HOUR = 18;
const MORNING_HOUR = 7;

export {
    WEEKDAYS, addDays, compareDateKeys, dateKeyOf, daysBetween, daysInMonth,
    formatDate, formatTime, localEpoch, parseDate, parseTime, todayKey,
    toSeconds, validDate, weekdayOf,
};

export function parseRule(line) {
    return parseTrashRuleRecord(line);
}

export function parseRules(lines) {
    return parseRecords(lines, parseTrashRuleRecord);
}

export function parseException(line) {
    return parseTrashExceptionRecord(line);
}

export function parseExceptions(lines) {
    return parseRecords(lines, parseTrashExceptionRecord);
}

function clean(value, maximum = 200) {
    if (typeof value !== 'string')
        return '';
    const text = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    return [...text].length > maximum ? `${[...text].slice(0, maximum - 1).join('')}…` : text;
}

function occurrence(date, types, time, source, extra = {}) {
    const parsed = parseDate(date);
    const clock = parseTime(time) ?? {hour: 0, minute: 0};
    return {
        date,
        year: parsed.year,
        month: parsed.month,
        day: parsed.day,
        at: localEpoch(parsed.year, parsed.month, parsed.day, clock.hour, clock.minute),
        time: formatTime(clock),
        allDay: false,
        types: [...types],
        source,
        ...extra,
    };
}

// -- Rule expansion -------------------------------------------------------

function ruleOccurrences(rule, fromKey, toKey) {
    const result = [];
    const time = rule.time || '07:00';
    if (rule.weekly) {
        const wanted = new Set(rule.weekly.map(day => WEEKDAYS.indexOf(day)));
        for (let key = fromKey; key && key <= toKey; key = addDays(key, 1)) {
            if (wanted.has(weekdayOf(key)))
                result.push(occurrence(key, rule.types, time, 'rule'));
        }
    } else if (rule.biweekly) {
        let key = rule.biweekly > fromKey ? rule.biweekly : fromKey;
        const offset = ((daysBetween(rule.biweekly, key) % 14) + 14) % 14;
        if (offset)
            key = addDays(key, 14 - offset);
        for (; key && key <= toKey; key = addDays(key, 14))
            result.push(occurrence(key, rule.types, time, 'rule'));
    } else if (rule.monthly) {
        const start = parseDate(fromKey);
        const end = parseDate(toKey);
        let year = start.year;
        let month = start.month;
        while (year < end.year || (year === end.year && month <= end.month)) {
            for (const day of rule.monthly) {
                if (!validDate(year, month, day))
                    continue; // 31st in a 30-day month is skipped
                const key = dateKeyOf(year, month, day);
                if (key >= fromKey && key <= toKey)
                    result.push(occurrence(key, rule.types, time, 'rule'));
            }
            month++;
            if (month > 12) {
                month = 1;
                year++;
            }
        }
    }
    return result;
}

export function expandRules(rules, fromKey, toKey) {
    const result = [];
    for (const rule of Array.isArray(rules) ? rules : []) {
        const parsed = typeof rule === 'string' ? parseTrashRuleRecord(rule) : rule;
        if (parsed)
            result.push(...ruleOccurrences(parsed, fromKey, toKey));
    }
    return result;
}

// -- ICS parsing ----------------------------------------------------------

function unfold(text) {
    return text.replace(/\r\n[ \t]/g, '').replace(/\n[ \t]/g, '').replace(/\r/g, '\n');
}

function unescapeIcs(value) {
    return String(value ?? '').replace(/\\([\\;,nN])/g, (_match, char) =>
        char === 'n' || char === 'N' ? '\n' : char);
}

// Split a property value on unescaped delimiters only, so "Trash\, Recycling"
// stays one category until unescapeIcs() restores the comma.
function splitUnescaped(value, delimiter = ',') {
    const parts = [];
    let current = '';
    let escaped = false;
    for (const char of String(value ?? '')) {
        if (escaped) {
            current += char;
            escaped = false;
        } else if (char === '\\') {
            current += char;
            escaped = true;
        } else if (char === delimiter) {
            parts.push(current);
            current = '';
        } else {
            current += char;
        }
    }
    parts.push(current);
    return parts;
}

// Same split, but stop as soon as the limit is exceeded so a multi-megabyte
// RDATE/EXDATE value cannot materialize hundreds of thousands of strings.
function splitUnescapedLimited(value, limit) {
    const parts = [];
    let current = '';
    let escaped = false;
    for (const char of String(value ?? '')) {
        if (escaped) {
            current += char;
            escaped = false;
        } else if (char === '\\') {
            current += char;
            escaped = true;
        } else if (char === ',') {
            parts.push(current);
            current = '';
            if (parts.length > limit)
                return {parts: parts.slice(0, limit), tooMany: true};
        } else {
            current += char;
        }
    }
    parts.push(current);
    return {parts, tooMany: false};
}

function contentLine(line) {
    let quoted = false;
    let colon = -1;
    for (let index = 0; index < line.length; index++) {
        const char = line[index];
        if (char === '"')
            quoted = !quoted;
        else if (char === ':' && !quoted) {
            colon = index;
            break;
        }
    }
    if (colon < 0)
        return null;
    const parts = line.slice(0, colon).split(';');
    const name = parts.shift().toUpperCase();
    const params = {};
    for (const part of parts) {
        const equals = part.indexOf('=');
        if (equals > 0) {
            const key = part.slice(0, equals).toUpperCase();
            params[key] = part.slice(equals + 1).replace(/^"|"$/g, '');
        }
    }
    return {name, params, value: line.slice(colon + 1)};
}

export function parseIcsDate(value, params = {}) {
    const text = String(value ?? '').trim();
    const dateOnly = params.VALUE?.toUpperCase() === 'DATE' || /^\d{8}$/.test(text);
    let match;
    if (dateOnly) {
        match = /^(\d{4})(\d{2})(\d{2})$/.exec(text);
        if (!match)
            return null;
        const [year, month, day] = match.slice(1).map(Number);
        if (!validDate(year, month, day))
            return null;
        return {
            year, month, day, hour: 0, minute: 0, second: 0,
            allDay: true, utc: false, tzid: '', key: dateKeyOf(year, month, day),
        };
    }
    match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z)?$/i.exec(text);
    if (!match)
        return null;
    const [year, month, day, hour, minute, second] = match.slice(1, 7)
        .map(part => Number(part ?? 0));
    if (!validDate(year, month, day) || hour > 23 || minute > 59 || second > 59)
        return null;
    return {
        year, month, day, hour, minute, second,
        allDay: false,
        utc: Boolean(match[7]),
        tzid: params.TZID ?? '',
        key: dateKeyOf(year, month, day),
    };
}

function parseWeekday(value) {
    const index = WEEKDAY_NAMES.indexOf(String(value).toUpperCase());
    return index < 0 ? null : index;
}

function parseByDay(value) {
    const match = /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/i.exec(value);
    if (!match)
        return null;
    const ordinal = match[1] ? Number(match[1]) : 0;
    if ((match[1] && ordinal === 0) || Math.abs(ordinal) > 53)
        return null;
    return {
        weekday: parseWeekday(match[2]),
        ordinal,
    };
}

// Parse a comma-separated BYxxx list with strict bounds. The character check
// happens before split(), so a multi-megabyte list is rejected in O(1) extra
// memory rather than being materialized into hundreds of thousands of items.
function parseByList(text, parser, {dedupe = null} = {}) {
    if (text.length > MAX_BY_VALUE_CHARS)
        return {invalid: true, values: []};
    const parts = text.split(',');
    if (parts.length > MAX_BY_VALUES)
        return {invalid: true, values: []};
    const values = [];
    for (const part of parts) {
        const value = parser(part);
        if (value === null)
            return {invalid: true, values: []};
        values.push(value);
    }
    if (dedupe) {
        const seen = new Set();
        const unique = [];
        for (const value of values) {
            const key = dedupe(value);
            if (seen.has(key))
                continue;
            seen.add(key);
            unique.push(value);
        }
        return {invalid: false, values: unique};
    }
    return {invalid: false, values};
}

export function parseRRule(value) {
    const rule = {
        freq: '', interval: 1, bymonth: [], bymonthday: [], byday: [], bysetpos: [],
        wkst: 1, until: null, count: null, invalid: false,
    };
    const text = String(value ?? '');
    if (text.length > MAX_RRULE_CHARS)
        return {...rule, invalid: true};
    let hasByPart = false;
    for (const part of text.split(';')) {
        const equals = part.indexOf('=');
        if (equals < 0)
            continue;
        const key = part.slice(0, equals).toUpperCase();
        const item = part.slice(equals + 1).toUpperCase();
        if (key === 'FREQ')
            rule.freq = item;
        else if (key === 'INTERVAL') {
            const interval = Number(item);
            if (!Number.isInteger(interval) || interval < 1 || interval > MAX_RRULE_INTERVAL) {
                rule.interval = 1;
                rule.invalid = true;
            } else {
                rule.interval = interval;
            }
        }
        else if (key === 'COUNT') {
            const count = Number(item);
            if (!Number.isInteger(count) || count < 1)
                rule.invalid = true;
            else
                rule.count = count;
        }
        else if (key === 'BYMONTH') {
            hasByPart = true;
            const parsed = parseByList(item, part => {
                const month = Number(part);
                return Number.isInteger(month) && month >= 1 && month <= 12 ? month : null;
            }, {dedupe: month => month});
            rule.bymonth = parsed.values;
            if (parsed.invalid)
                rule.invalid = true;
        }
        else if (key === 'BYMONTHDAY') {
            hasByPart = true;
            const parsed = parseByList(item, part => {
                const day = Number(part);
                return Number.isInteger(day) && day !== 0 && day >= -31 && day <= 31
                    ? day : null;
            }, {dedupe: day => day});
            rule.bymonthday = parsed.values;
            if (parsed.invalid)
                rule.invalid = true;
        }
        else if (key === 'BYDAY') {
            hasByPart = true;
            const parsed = parseByList(item, parseByDay, {
                dedupe: spec => `${spec.ordinal}:${spec.weekday}`,
            });
            rule.byday = parsed.values;
            if (parsed.invalid)
                rule.invalid = true;
        }
        else if (key === 'BYSETPOS') {
            const parsed = parseByList(item, part => {
                const position = Number(part);
                return Number.isInteger(position) && position !== 0 &&
                    position >= -366 && position <= 366 ? position : null;
            }, {dedupe: position => position});
            rule.bysetpos = parsed.values;
            if (parsed.invalid)
                rule.invalid = true;
        }
        else if (key === 'WKST') {
            const weekday = parseWeekday(item);
            if (weekday === null)
                rule.invalid = true;
            else
                rule.wkst = weekday;
        }
        else if (key === 'UNTIL') {
            const until = parseIcsDate(item, {});
            if (!until)
                rule.invalid = true;
            else
                rule.until = until;
        }
        else if (key.startsWith('BY')) {
            // BYWEEKNO, BYYEARDAY, BYHOUR, etc. are not implemented; do not
            // silently expand a different schedule.
            hasByPart = true;
            rule.invalid = true;
        }
    }
    if (!['YEARLY', 'MONTHLY', 'WEEKLY'].includes(rule.freq))
        rule.invalid = true;
    // RFC 5545 structural restrictions.
    if (rule.freq === 'WEEKLY' && rule.bymonthday.length)
        rule.invalid = true;
    if (rule.freq === 'WEEKLY' && rule.byday.some(spec => spec.ordinal))
        rule.invalid = true;
    if (rule.bysetpos.length && !hasByPart)
        rule.invalid = true;
    if (rule.count !== null && rule.until !== null)
        rule.invalid = true;
    return rule;
}

function buildEvent(properties) {
    const get = name => properties.find(property => property.name === name);
    const all = name => properties.filter(property => property.name === name);
    const cancelled = clean(get('STATUS')?.value, 20).toUpperCase() === 'CANCELLED';
    const startProperty = get('DTSTART');
    const start = startProperty ? parseIcsDate(startProperty.value, startProperty.params) : null;
    const recurrenceProperty = get('RECURRENCE-ID');
    const recurrenceId = recurrenceProperty
        ? parseIcsDate(recurrenceProperty.value, recurrenceProperty.params) : null;
    const ruleProperty = get('RRULE');
    const rrule = ruleProperty ? parseRRule(ruleProperty.value) : null;
    // A cancelled VEVENT may carry only UID/RECURRENCE-ID (an override) or
    // just UID (a cancelled series). Keep an invalid rule even without
    // DTSTART so the card can report it instead of silently dropping it.
    if (!start && !cancelled && !rrule?.invalid)
        return null;
    const summary = clean(unescapeIcs(get('SUMMARY')?.value), 120) || 'Collection';
    const uid = clean(unescapeIcs(get('UID')?.value), 200) ||
        `${summary}:${start?.key ?? recurrenceId?.key ?? 'event'}`;
    const categories = [];
    for (const property of all('CATEGORIES')) {
        const {parts} = splitUnescapedLimited(property.value, 32);
        for (const item of parts) {
            const text = clean(unescapeIcs(item), 32);
            if (text && !categories.includes(text))
                categories.push(text);
        }
    }
    const types = (categories.length ? categories : [summary]).slice(0, 4);
    let tooManyDates = false;
    const exdates = [];
    for (const property of all('EXDATE')) {
        const split = splitUnescapedLimited(property.value, MAX_EVENT_DATES);
        if (split.tooMany) {
            tooManyDates = true;
            break;
        }
        for (const item of split.parts) {
            const parsed = parseIcsDate(item, property.params);
            if (parsed) {
                exdates.push(parsed);
                if (exdates.length > MAX_EVENT_DATES) {
                    tooManyDates = true;
                    break;
                }
            }
        }
        if (tooManyDates)
            break;
    }
    const rdates = [];
    if (!tooManyDates) {
        for (const property of all('RDATE')) {
            const split = splitUnescapedLimited(property.value, MAX_EVENT_DATES);
            if (split.tooMany) {
                tooManyDates = true;
                break;
            }
            for (const item of split.parts) {
                // A PERIOD value is start/end; the collection is the start.
                const parsed = parseIcsDate(item.split('/')[0], property.params);
                if (parsed) {
                    rdates.push(parsed);
                    if (rdates.length > MAX_EVENT_DATES) {
                        tooManyDates = true;
                        break;
                    }
                }
            }
            if (tooManyDates)
                break;
        }
    }
    if (tooManyDates) {
        exdates.length = 0;
        rdates.length = 0;
    }
    return {
        uid, summary, types, start, rrule, exdates, rdates, recurrenceId,
        cancelled, tooManyDates,
    };
}

// A RECURRENCE-ID VEVENT replaces (or cancels) one instance of the master
// with the same UID. Group them here so expansion never shows both dates.
function groupEvents(events) {
    const byUid = new Map();
    for (const event of events) {
        if (!byUid.has(event.uid))
            byUid.set(event.uid, []);
        byUid.get(event.uid).push(event);
    }
    const result = [];
    for (const list of byUid.values()) {
        const master = list.find(event => !event.recurrenceId);
        const overrides = list.filter(event => event.recurrenceId);
        if (master?.cancelled)
            continue; // the whole series is cancelled
        if (master) {
            master.overrides = overrides;
            result.push(master);
        } else {
            // No master in this file: keep active overrides as standalone
            // events rather than silently losing a moved collection.
            for (const override of overrides) {
                if (!override.cancelled)
                    result.push(override);
            }
        }
    }
    return result;
}

// Parse VEVENT definitions (not expanded occurrences). Returns [] for text
// with no usable events; callers that need a hard error check the file first.
export function parseICS(text) {
    if (typeof text !== 'string' || !text.trim())
        return [];
    const lines = unfold(text.slice(0, MAX_ICS_CHARS)).split('\n');
    const events = [];
    let current = null;
    for (const raw of lines) {
        const line = raw.trim();
        if (!line)
            continue;
        const upper = line.toUpperCase();
        if (upper === 'BEGIN:VEVENT') {
            current = [];
            continue;
        }
        if (upper === 'END:VEVENT') {
            if (current) {
                const event = buildEvent(current);
                if (event)
                    events.push(event);
            }
            current = null;
            if (events.length >= MAX_ICS_EVENTS)
                break;
            continue;
        }
        if (!current)
            continue;
        const property = contentLine(line);
        if (property)
            current.push(property);
    }
    return groupEvents(events);
}

export const parseIcs = parseICS;

function zonedEpoch(parts, year = parts.year, month = parts.month, day = parts.day) {
    if (parts.allDay)
        return localEpoch(year, month, day);
    if (parts.utc)
        return Date.UTC(year, month - 1, day, parts.hour, parts.minute, parts.second) / 1000;
    if (parts.tzid) {
        const zone = GLib.TimeZone.new_identifier(parts.tzid);
        if (zone) {
            const date = GLib.DateTime.new(
                zone, year, month, day, parts.hour, parts.minute, parts.second);
            if (date)
                return date.to_unix();
        }
        // An unknown TZID is treated as UTC rather than silently using the
        // machine's zone, which could move a collection to the wrong day.
        return Date.UTC(year, month - 1, day, parts.hour, parts.minute, parts.second) / 1000;
    }
    return localEpoch(year, month, day, parts.hour, parts.minute, parts.second);
}

function nthWeekday(year, month, weekday, ordinal) {
    if (!ordinal)
        return [];
    const first = weekdayOf(dateKeyOf(year, month, 1));
    const lastDay = daysInMonth(year, month);
    if (ordinal > 0) {
        const day = 1 + ((weekday - first + 7) % 7) + (ordinal - 1) * 7;
        return day <= lastDay ? [dateKeyOf(year, month, day)] : [];
    }
    const last = weekdayOf(dateKeyOf(year, month, lastDay));
    const day = lastDay - ((last - weekday + 7) % 7) + (ordinal + 1) * 7;
    return day >= 1 ? [dateKeyOf(year, month, day)] : [];
}

function weekdaysOfMonth(year, month, weekday) {
    const result = [];
    const lastDay = daysInMonth(year, month);
    for (let day = 1; day <= lastDay; day++) {
        const key = dateKeyOf(year, month, day);
        if (weekdayOf(key) === weekday)
            result.push(key);
    }
    return result;
}

function weekdaysOfYear(year, weekday) {
    const result = [];
    for (let month = 1; month <= 12; month++)
        result.push(...weekdaysOfMonth(year, month, weekday));
    return result;
}

function nthWeekdayOfYear(year, weekday, ordinal) {
    if (ordinal > 0) {
        const first = weekdayOf(dateKeyOf(year, 1, 1));
        const dayOfYear = 1 + ((weekday - first + 7) % 7) + (ordinal - 1) * 7;
        const date = new Date(Date.UTC(year, 0, dayOfYear));
        if (date.getUTCFullYear() !== year)
            return [];
        return [dateKeyOf(year, date.getUTCMonth() + 1, date.getUTCDate())];
    }
    const last = weekdayOf(dateKeyOf(year, 12, 31));
    const day = 31 - ((last - weekday + 7) % 7) + (ordinal + 1) * 7;
    return day >= 1 ? [dateKeyOf(year, 12, day)] : [];
}

function bydayMatches(key, specs) {
    const date = parseDate(key);
    if (!date)
        return false;
    const weekday = weekdayOf(key);
    return specs.some(spec => {
        if (spec.weekday !== weekday)
            return false;
        if (!spec.ordinal)
            return true;
        return nthWeekday(date.year, date.month, spec.weekday, spec.ordinal).includes(key);
    });
}

function monthDayKey(year, month, day) {
    if (day > 0)
        return validDate(year, month, day) ? dateKeyOf(year, month, day) : null;
    if (day < 0) {
        const resolved = daysInMonth(year, month) + day + 1;
        return resolved >= 1 ? dateKeyOf(year, month, resolved) : null;
    }
    return null;
}

// BYSETPOS selects positions from the rule's full period set (year for
// YEARLY, month for MONTHLY, week for WEEKLY), after the other BYxxx filters
// and before the caller clips to DTSTART or the requested range.
function applyBySetPos(dates, positions) {
    const sorted = [...new Set(dates)].sort();
    if (!positions.length)
        return sorted;
    const selected = [];
    for (const position of positions) {
        const index = position > 0 ? position - 1 : sorted.length + position;
        if (index >= 0 && index < sorted.length)
            selected.push(sorted[index]);
    }
    return [...new Set(selected)].sort();
}

function yearlyDates(event, year) {
    const {rrule, start} = event;
    // With no month/day filter, a numeric BYDAY is the nth weekday of the
    // year (RFC 5545), not the nth weekday of the DTSTART month.
    if (!rrule.bymonth.length && !rrule.bymonthday.length && rrule.byday.length) {
        const dates = [];
        for (const spec of rrule.byday) {
            dates.push(...(spec.ordinal
                ? nthWeekdayOfYear(year, spec.weekday, spec.ordinal)
                : weekdaysOfYear(year, spec.weekday)));
        }
        return applyBySetPos(dates, rrule.bysetpos);
    }
    const months = rrule.bymonth.length
        ? rrule.bymonth : rrule.bymonthday.length ? [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]
            : [start.month];
    const dates = [];
    for (const month of months) {
        if (rrule.bymonthday.length) {
            for (const day of rrule.bymonthday) {
                const key = monthDayKey(year, month, day);
                if (!key)
                    continue;
                // BYMONTHDAY and BYDAY are intersecting filters: November
                // 2-8 plus Tuesday means only the Tuesday in that range.
                if (rrule.byday.length && !bydayMatches(key, rrule.byday))
                    continue;
                dates.push(key);
            }
        } else if (rrule.byday.length) {
            for (const spec of rrule.byday) {
                dates.push(...(spec.ordinal
                    ? nthWeekday(year, month, spec.weekday, spec.ordinal)
                    : weekdaysOfMonth(year, month, spec.weekday)));
            }
        } else if (validDate(year, month, start.day)) {
            dates.push(dateKeyOf(year, month, start.day));
        }
    }
    return applyBySetPos(dates, rrule.bysetpos);
}

function monthlyDates(event, year, month) {
    const {rrule, start} = event;
    if (rrule.bymonth.length && !rrule.bymonth.includes(month))
        return [];
    if (rrule.bymonthday.length) {
        const dates = rrule.bymonthday
            .map(day => monthDayKey(year, month, day))
            .filter(Boolean)
            .filter(key => !rrule.byday.length || bydayMatches(key, rrule.byday));
        return applyBySetPos(dates, rrule.bysetpos);
    }
    if (rrule.byday.length) {
        const dates = [];
        for (const spec of rrule.byday) {
            dates.push(...(spec.ordinal
                ? nthWeekday(year, month, spec.weekday, spec.ordinal)
                : weekdaysOfMonth(year, month, spec.weekday)));
        }
        return applyBySetPos(dates, rrule.bysetpos);
    }
    const dates = validDate(year, month, start.day)
        ? [dateKeyOf(year, month, start.day)] : [];
    return applyBySetPos(dates, rrule.bysetpos);
}

function withinUntil(rule, key, at) {
    if (!rule.until)
        return true;
    if (rule.until.allDay)
        return key <= rule.until.key;
    return at <= zonedEpoch(rule.until);
}

function expandIcsEvent(event, fromKey, toKey) {
    const dates = new Set();
    const start = event.start;
    const startKey = start.key;
    const rule = event.rrule;
    const add = key => {
        if (key < fromKey || key > toKey)
            return;
        const parts = parseDate(key);
        if (!parts)
            return;
        if (rule?.bymonth?.length && !rule.bymonth.includes(parts.month))
            return;
        const at = zonedEpoch(start, parts.year, parts.month, parts.day);
        if (!withinUntil(rule ?? {}, key, at))
            return;
        dates.add(key);
    };
    if (!rule || rule.invalid || !['YEARLY', 'MONTHLY', 'WEEKLY'].includes(rule.freq)) {
        // Keep the one date the file states explicitly; do not guess a
        // recurrence from a malformed or unsupported rule.
        if (startKey >= fromKey && startKey <= toKey)
            dates.add(startKey);
        return [...dates].sort();
    }
    if (rule.freq === 'YEARLY') {
        const endYear = parseDate(toKey).year;
        let emitted = 0;
        for (let year = start.year; year <= endYear; year += rule.interval) {
            for (const key of yearlyDates(event, year)) {
                if (key < startKey)
                    continue;
                if (rule.count !== null && emitted >= rule.count)
                    return [...dates].sort();
                emitted++;
                add(key);
            }
            if (rule.count !== null && emitted >= rule.count)
                break;
        }
    } else if (rule.freq === 'MONTHLY') {
        const end = parseDate(toKey);
        const endIndex = end.year * 12 + end.month - 1;
        let emitted = 0;
        for (let index = start.year * 12 + start.month - 1;
            index <= endIndex; index += rule.interval) {
            const year = Math.floor(index / 12);
            const month = index % 12 + 1;
            for (const key of monthlyDates(event, year, month)) {
                if (key < startKey)
                    continue;
                if (rule.count !== null && emitted >= rule.count)
                    return [...dates].sort();
                emitted++;
                add(key);
            }
        }
    } else { // WEEKLY
        const wkst = rule.wkst ?? 1;
        const startOffset = (weekdayOf(startKey) - wkst + 7) % 7;
        let week = addDays(startKey, -startOffset);
        const wanted = rule.byday.length
            ? rule.byday.map(spec => (spec.weekday - wkst + 7) % 7)
            : [startOffset];
        const offsets = [...new Set(wanted)].sort((a, b) => a - b);
        let emitted = 0;
        const end = parseDate(toKey);
        while (week && week <= toKey) {
            const weekDate = parseDate(week);
            if (!weekDate || weekDate.year > end.year + 1)
                break;
            // Build the whole week's set before BYSETPOS, then clip to the
            // requested range. This keeps "last Friday" correct even when
            // the range ends earlier in the week.
            let weekKeys = [];
            for (const offset of offsets) {
                const key = addDays(week, offset);
                if (rule.bymonth.length) {
                    const parts = parseDate(key);
                    if (!parts || !rule.bymonth.includes(parts.month))
                        continue;
                }
                weekKeys.push(key);
            }
            weekKeys = applyBySetPos(weekKeys, rule.bysetpos);
            for (const key of weekKeys) {
                if (key < startKey || key > toKey)
                    continue;
                if (rule.count !== null && emitted >= rule.count)
                    return [...dates].sort();
                emitted++;
                add(key);
            }
            week = addDays(week, 7 * rule.interval);
        }
    }
    return [...dates].sort();
}

function indexExdates(event) {
    const allDay = new Set();
    const instants = new Set();
    for (const exdate of event.exdates ?? []) {
        if (exdate.allDay)
            allDay.add(exdate.key);
        else
            instants.add(Math.round(zonedEpoch(exdate)));
    }
    return {allDay, instants};
}

// O(1) exclusion: the per-event index is built once, not scanned per
// occurrence (the old RDATE x EXDATE cross product).
function excluded(index, dateKey, at) {
    return index.allDay.has(dateKey) || index.instants.has(Math.round(at));
}

function localDateParts(at) {
    if (Number.isFinite(at)) {
        const date = GLib.DateTime.new_from_unix_local(Math.floor(at));
        if (date) {
            const year = date.get_year();
            const month = date.get_month();
            const day = date.get_day_of_month();
            return {
                year, month, day,
                key: dateKeyOf(year, month, day),
                time: formatTime({hour: date.get_hour(), minute: date.get_minute()}),
            };
        }
    }
    const fallback = new Date(at * 1000);
    const year = fallback.getFullYear();
    const month = fallback.getMonth() + 1;
    const day = fallback.getDate();
    return {
        year, month, day,
        key: dateKeyOf(year, month, day),
        time: formatTime({hour: fallback.getHours(), minute: fallback.getMinutes()}),
    };
}

function recurrenceMatches(recurrenceId, sourceKey, at, masterStart) {
    if (!recurrenceId)
        return false;
    if (recurrenceId.allDay || masterStart.allDay)
        return recurrenceId.key === sourceKey;
    return Math.abs(zonedEpoch(recurrenceId) - at) < 1;
}

// A timed VEVENT belongs to the viewer's local collection day, which can be
// the day before/after the source date (for example 23:00 UTC in Berlin).
// `timeParts` is the DTSTART/RDATE/override value that supplies the clock
// and zone; the date key may come from the recurrence expansion.
function icsOccurrence(event, sourceKey, at, timeParts = event.start) {
    const types = [...(event.types ?? [event.summary ?? 'Collection'])];
    if (timeParts.allDay) {
        const parts = parseDate(sourceKey);
        return {
            date: sourceKey,
            year: parts.year,
            month: parts.month,
            day: parts.day,
            at,
            time: '',
            allDay: true,
            types,
            summary: event.summary,
            uid: event.uid,
            source: 'ics',
            sourceDate: sourceKey,
        };
    }
    const local = localDateParts(at);
    return {
        date: local.key,
        year: local.year,
        month: local.month,
        day: local.day,
        at,
        time: local.time,
        allDay: false,
        types,
        summary: event.summary,
        uid: event.uid,
        source: 'ics',
        sourceDate: sourceKey,
    };
}

export function expandICS(events, fromKey, toKey) {
    const result = [];
    for (const event of Array.isArray(events) ? events : []) {
        if (!event?.start || event.cancelled || event.tooManyDates)
            continue;
        // Dedupe within one VEVENT (RRULE vs its RDATEs/overrides), not across
        // different VEVENTs: a Trash VEVENT and a Recycling VEVENT on the same
        // day are two collections, and mergeByDate() unions their types.
        const seen = new Set();
        const push = occurrence => {
            const id = occurrence.allDay ? `D:${occurrence.date}` : `T:${occurrence.at}`;
            if (seen.has(id))
                return;
            seen.add(id);
            result.push(occurrence);
        };
        const overrides = Array.isArray(event.overrides) ? event.overrides : [];
        const exclusions = indexExdates(event);
        // A timed event's source date can be one day away from the viewer's
        // local collection date (23:00 UTC is 00:00 the next day in Berlin).
        // Expand a one-day margin, then filter on the local date below.
        const sourceFrom = addDays(fromKey, -1) ?? fromKey;
        const sourceTo = addDays(toKey, 1) ?? toKey;
        for (const key of expandIcsEvent(event, sourceFrom, sourceTo)) {
            const parts = parseDate(key);
            if (!parts)
                continue;
            const at = zonedEpoch(event.start, parts.year, parts.month, parts.day);
            if (excluded(exclusions, key, at))
                continue;
            // A RECURRENCE-ID override replaces this instance; a cancelled
            // override removes it. Either way the original must not appear.
            const replaced = overrides.some(override =>
                (override.cancelled || override.start) &&
                recurrenceMatches(override.recurrenceId, key, at, event.start));
            if (replaced)
                continue;
            const occurrence = icsOccurrence(event, key, at, event.start);
            if (occurrence.date < fromKey || occurrence.date > toKey)
                continue;
            push(occurrence);
            if (result.length >= MAX_OCCURRENCES)
                return result;
        }
        // RDATEs carry their own date, time, and zone; they are independent
        // of DTSTART's clock and of the RRULE expansion above.
        for (const rdate of event.rdates ?? []) {
            const at = zonedEpoch(rdate);
            if (excluded(exclusions, rdate.key, at))
                continue;
            const replaced = overrides.some(override =>
                (override.cancelled || override.start) &&
                recurrenceMatches(override.recurrenceId, rdate.key, at, event.start));
            if (replaced)
                continue;
            const occurrence = icsOccurrence(event, rdate.key, at, rdate);
            if (occurrence.date < fromKey || occurrence.date > toKey)
                continue;
            push(occurrence);
            if (result.length >= MAX_OCCURRENCES)
                return result;
        }
        for (const override of overrides) {
            if (override.cancelled || !override.start)
                continue;
            const at = zonedEpoch(override.start);
            const occurrence = icsOccurrence(
                override, override.start.key, at, override.start);
            if (occurrence.date < fromKey || occurrence.date > toKey)
                continue;
            push(occurrence);
            if (result.length >= MAX_OCCURRENCES)
                return result;
        }
    }
    return result;
}

// -- Exceptions, merging, and the next collections ------------------------

function exceptionMap(exceptions) {
    const map = new Map();
    for (const exception of Array.isArray(exceptions) ? exceptions : []) {
        const parsed = typeof exception === 'string'
            ? parseTrashExceptionRecord(exception) : exception;
        if (parsed)
            map.set(parsed.date, parsed);
    }
    return map;
}

function mergeByDate(occurrences) {
    const merged = new Map();
    for (const item of occurrences) {
        const existing = merged.get(item.date);
        if (!existing) {
            merged.set(item.date, {...item, types: [...item.types]});
            continue;
        }
        existing.types = [...new Set([...existing.types, ...item.types])];
        existing.at = Math.min(existing.at, item.at);
        existing.allDay = existing.allDay !== false && item.allDay !== false;
        if (existing.source !== item.source)
            existing.source = 'mixed';
        if (!existing.note && item.note)
            existing.note = item.note;
        if (!existing.time && item.time)
            existing.time = item.time;
    }
    return [...merged.values()];
}

export function applyExceptions(occurrences, exceptions) {
    const map = exceptionMap(exceptions);
    const byDate = new Map();
    for (const item of occurrences) {
        if (!byDate.has(item.date))
            byDate.set(item.date, []);
        byDate.get(item.date).push(item);
    }
    const result = [];
    for (const [date, items] of byDate) {
        const exception = map.get(date);
        if (exception?.skip)
            continue;
        if (exception?.types) {
            const first = items[0];
            result.push({
                ...first,
                types: [...exception.types],
                note: exception.note || first.note || '',
                source: items.some(item => item.source === 'ics') ? 'mixed' : 'rule',
            });
            continue;
        }
        for (const item of items)
            result.push(exception?.note ? {...item, note: exception.note} : item);
    }
    // An exception can also add a make-up collection on a day with no rule.
    for (const [date, exception] of map) {
        if (exception.skip || !exception.types || byDate.has(date))
            continue;
        result.push(occurrence(date, exception.types, '07:00', 'exception', {
            note: exception.note || '',
        }));
    }
    return mergeByDate(result);
}

// The next `count` collections from rules and parsed ICS events. `now` may be
// a Date or Unix seconds. Rule expansion covers a year; yearly ICS events get
// an eight-year horizon so a Feb 29 calendar still finds its next leap day.
export function trashOccurrences(options, icsEvents, now, count = 8, horizonDays = null) {
    const moment = toSeconds(now);
    const today = todayKey(moment);
    const rules = parseRules(options?.rules ?? []);
    const exceptions = parseExceptions(options?.exceptions ?? []);
    const bounded = horizonDays !== null && horizonDays !== undefined;
    const ruleEnd = addDays(today.key, bounded ? horizonDays : 370);
    const icsEnd = bounded ? ruleEnd : dateKeyOf(today.year + 8, 12, 31);
    const occurrences = [
        ...expandRules(rules, today.key, ruleEnd),
        ...expandICS(icsEvents ?? [], today.key, icsEnd),
    ];
    const result = applyExceptions(occurrences, exceptions)
        .filter(item => item.date >= today.key)
        .sort((a, b) => compareDateKeys(a.date, b.date) || a.at - b.at ||
            a.types.join(',').localeCompare(b.types.join(',')));
    return result.slice(0, Math.max(0, count));
}

export const nextCollections = trashOccurrences;

export function whenLabel(dateKey, nowSeconds) {
    const today = todayKey(toSeconds(nowSeconds));
    if (dateKey === today.key)
        return 'Today';
    if (dateKey === addDays(today.key, 1))
        return 'Tomorrow';
    const date = parseDate(dateKey);
    if (!date)
        return dateKey;
    const delta = daysBetween(today.key, dateKey);
    if (delta > 1 && delta < 7)
        return SHORT_DAYS[weekdayOf(dateKey)];
    const base = `${MONTHS[date.month - 1]} ${date.day}`;
    return date.year === today.year ? base : `${base}, ${date.year}`;
}

function sourceLabel(item) {
    const source = item.source === 'ics' ? 'Calendar'
        : item.source === 'mixed' ? 'Schedule + calendar'
            : item.source === 'exception' ? 'Exception' : 'Schedule';
    return item.note ? `${source} · ${item.note}` : source;
}

export function trashModel(options, data, now, _clockFormat = '24h') {
    const moment = toSeconds(now);
    const rawRules = Array.isArray(options?.rules) ? options.rules : [];
    const rawExceptions = Array.isArray(options?.exceptions) ? options.exceptions : [];
    const rules = parseRules(rawRules);
    const exceptions = parseExceptions(rawExceptions);
    const invalidRules = recordErrors(options, 'rules');
    const invalidExceptions = recordErrors(options, 'exceptions');
    // Direct callers may pass raw invalid arrays without normalization, so
    // also compare the raw and parsed lengths.
    const badRules = invalidRules.length || Math.max(0, rawRules.length - rules.length);
    const badExceptions = invalidExceptions.length ||
        Math.max(0, rawExceptions.length - exceptions.length);
    const hasFile = typeof options?.ics_file === 'string' && options.ics_file.trim() !== '';
    const preview = data?.preview === true;
    const calendarEvents = Array.isArray(data?.events) ? data.events : [];
    const invalidCalendarRules = calendarEvents
        .filter(event => event?.rrule?.invalid || event?.tooManyDates).length;
    const warnings = [];
    if (invalidCalendarRules) {
        warnings.push({
            label: 'Check calendar rules',
            value: 'Invalid',
            detail: `${invalidCalendarRules} calendar rule${invalidCalendarRules === 1 ? '' : 's'} ` +
                'could not be expanded',
            tone: 'bad',
        });
    }
    if (badRules) {
        warnings.push({
            label: 'Check schedule rules',
            value: 'Invalid',
            detail: `${badRules} rule line${badRules === 1 ? '' : 's'} could not be read`,
            tone: 'bad',
        });
    }
    if (badExceptions) {
        warnings.push({
            label: 'Check exception dates',
            value: 'Invalid',
            detail: `${badExceptions} exception line${badExceptions === 1 ? '' : 's'} could not be read`,
            tone: 'bad',
        });
    }
    if (!rules.length && !hasFile) {
        let empty = 'Add collection days in Widgetry';
        if (badRules || rawRules.length)
            empty = 'Check the schedule rules in Widgetry';
        else if (badExceptions)
            empty = 'Check the exception lines in Widgetry';
        return {layout: 'list', rows: warnings, empty};
    }
    if (!rules.length && hasFile && data === null && !preview) {
        return {
            layout: 'list', rows: warnings,
            empty: 'Reading collection calendar…',
        };
    }
    if (data?.error && !rules.length) {
        const empty = badRules ? 'Check the schedule rules in Widgetry'
            : data.error === 'no-file' ? 'Calendar file not found · check Widgetry'
                : data.error === 'too-large' ? 'Calendar file is too large · check Widgetry'
                    : 'Could not read the calendar · check Widgetry';
        return {layout: 'list', rows: warnings, empty};
    }
    const occurrences = trashOccurrences(options, calendarEvents, moment, 8);
    if (!occurrences.length) {
        let empty = 'No upcoming collections';
        if (badRules && !rules.length)
            empty = 'Check the schedule rules in Widgetry';
        else if (invalidCalendarRules)
            empty = 'Check the calendar rules in Widgetry';
        else if (hasFile && !rules.length && !calendarEvents.length && data && !preview)
            empty = 'No collections in the calendar file';
        if (data?.error)
            empty += ' · calendar unavailable';
        return {layout: 'list', rows: warnings, empty};
    }
    const [next, ...rest] = occurrences;
    const showTime = item => item.allDay === false && item.time;
    const rows = [...warnings, ...rest.map(item => ({
        label: whenLabel(item.date, moment),
        value: item.types.join(' + '),
        detail: [showTime(item) ? item.time : '', sourceLabel(item)]
            .filter(Boolean).join(' · '),
    }))];
    const suffix = [];
    if (hasFile && data === null)
        suffix.push('reading calendar…');
    if (data?.error)
        suffix.push('calendar unavailable');
    return {
        layout: 'list',
        headline: whenLabel(next.date, moment),
        headlineDetail: [
            `${showTime(next) ? `${next.time} · ` : ''}${next.types.join(' + ')} · ${sourceLabel(next)}`,
            ...suffix,
        ].filter(Boolean).join(' · '),
        rows,
        empty: '',
    };
}

// -- Notifications --------------------------------------------------------

export function trashNotifications(occurrences, options, nowSeconds) {
    if (options?.notify !== true)
        return [];
    const when = options.notify_when || 'evening';
    const now = toSeconds(nowSeconds);
    const today = todayKey(now);
    const items = [];
    for (const item of Array.isArray(occurrences) ? occurrences : []) {
        if (item.date < today.key)
            continue;
        const triggers = [];
        if (when === 'evening' || when === 'both') {
            const day = parseDate(addDays(item.date, -1));
            const from = localEpoch(day.year, day.month, day.day, EVENING_HOUR);
            const until = localEpoch(day.year, day.month, day.day, 23, 59, 59);
            if (now >= from && now <= until)
                triggers.push('evening');
        }
        if (when === 'morning' || when === 'both') {
            const day = parseDate(item.date);
            const from = localEpoch(day.year, day.month, day.day, MORNING_HOUR);
            const until = localEpoch(day.year, day.month, day.day, 23, 59, 59);
            if (now >= from && now <= until)
                triggers.push('morning');
        }
        for (const trigger of triggers) {
            const label = trigger === 'evening' ? 'Tomorrow' : 'Today';
            items.push({
                key: `${item.date}:${item.types.join('+')}:${trigger}`,
                occurrence: item,
                trigger,
                title: item.types.join(' + '),
                body: `${label} · ${item.types.join(' + ')}` +
                    (item.note ? ` · ${item.note}` : ''),
            });
        }
    }
    return items;
}

export function observeTrash(notifier, widget, occurrences, now = new Date()) {
    if (!notifier)
        return Promise.resolve([]);
    if (occurrences instanceof Date || typeof occurrences === 'number') {
        now = occurrences;
        occurrences = null;
    }
    const moment = toSeconds(now);
    const enabled = widget?.options?.notify === true;
    if (!enabled)
        return Promise.resolve([]);
    const items = occurrences
        ? trashNotifications(occurrences, widget?.options ?? {}, moment)
        : trashNotifications(
            trashOccurrences(widget?.options ?? {}, [], moment, 16, 3),
            widget?.options ?? {}, moment);
    return notifier.sync(`trash:${widget.id}`, items, {
        key: item => item.key,
        enabled,
        message: item => ({title: item.title, body: item.body}),
        at: moment,
    });
}

// -- Local ICS cache ------------------------------------------------------

export function trashCacheDir() {
    return GLib.build_filenamev([GLib.get_user_cache_dir(), 'widgetry', 'trash']);
}

function cacheName(path) {
    return `${GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, path, -1)}.json`;
}

// Reads the configured ICS file asynchronously and caches the parsed VEVENT
// definitions. A change in size/mtime reloads it; a private on-disk cache
// avoids reparsing on the next login. No network API is involved.
export class TrashCalendar {
    constructor(onChange = () => {}, options = {}) {
        this._onChange = onChange;
        this._read = options.read ?? readTextAsync;
        this._readPrefix = options.readPrefix ?? (options.read
            ? async (path, max, cancellable) => {
                const text = await this._read(path, cancellable);
                if (text === null)
                    return null;
                return {text: text.slice(0, max), truncated: text.length > max};
            }
            : readTextPrefixAsync);
        this._info = options.info ?? queryInfoAsync;
        this._cacheDir = options.cacheDir ?? trashCacheDir();
        this._now = options.now ?? (() => GLib.get_monotonic_time() / 1e6);
        // Tests may inject one clock; production keeps the wall clock for
        // freshness and the monotonic clock for reload scheduling.
        this._wallClock = options.wallClock ?? options.now ??
            (() => GLib.get_real_time() / 1e6);
        this._cancellable = new Gio.Cancellable();
        this._entries = new Map(); // path -> state
    }

    data(widget) {
        const path = typeof widget?.options?.ics_file === 'string'
            ? widget.options.ics_file.trim() : '';
        if (!path)
            return null;
        let entry = this._entries.get(path);
        if (!entry) {
            entry = {
                loading: false, loaded: false, checkedAt: -Infinity,
                events: [], error: null, signature: null, updatedAt: null,
            };
            this._entries.set(path, entry);
        }
        const now = this._now();
        if (!entry.loading && now - entry.checkedAt >= RELOAD_SECONDS)
            this._load(path, entry);
        if (entry.error)
            return {error: entry.error};
        if (!entry.loaded)
            return null;
        return {events: entry.events, file: path, updated_at: entry.updatedAt};
    }

    async _cachePath(path) {
        return GLib.build_filenamev([this._cacheDir, cacheName(path)]);
    }

    async _readCache(path) {
        try {
            const text = await this._read(await this._cachePath(path), this._cancellable);
            if (!text)
                return null;
            const parsed = JSON.parse(text);
            if (parsed?.version !== ICS_CACHE_VERSION || parsed.path !== path)
                return null;
            return parsed;
        } catch (_error) {
            return null;
        }
    }

    async _writeCache(path, signature, events) {
        try {
            await ensurePrivateDir(this._cacheDir, this._cancellable);
            const payload = {
                version: ICS_CACHE_VERSION, path, signature, events,
            };
            await writePrivateAsync(
                await this._cachePath(path), `${JSON.stringify(payload)}\n`, this._cancellable);
        } catch (_error) {
            // A cache is an optimization; failure must not break the card.
        }
    }

    async _load(path, entry) {
        entry.loading = true;
        entry.checkedAt = this._now();
        try {
            const info = await this._info(
                path, 'standard::size,time::modified,time::modified-usec',
                Gio.FileQueryInfoFlags.NONE, this._cancellable);
            if (!info) {
                entry.error = 'no-file';
                entry.loaded = true;
                return;
            }
            const attr = name => {
                try {
                    if (typeof info.get_attribute_type === 'function' &&
                        info.get_attribute_type(name) === Gio.FileAttributeType.UINT32)
                        return info.get_attribute_uint32(name);
                    return info.get_attribute_uint64(name);
                } catch (_error) {
                    return 0;
                }
            };
            let size = 0;
            try {
                size = info.get_size();
            } catch (_error) {
                size = 0;
            }
            const signature = `${size}:${attr('time::modified')}:` +
                `${attr('time::modified-usec')}`;
            if (size > MAX_ICS_BYTES) {
                // The file is already known to be too large; do not read it
                // into memory just to apply the parser cap afterwards.
                entry.signature = signature;
                entry.error = 'too-large';
                entry.loaded = true;
                return;
            }
            if (entry.loaded && entry.signature === signature && !entry.error) {
                // A successful check is also a successful refresh: the data
                // is still current even though the file did not change. An
                // earlier read error still gets retried even if the file's
                // signature did not change.
                entry.updatedAt = this._wallClock();
                return;
            }
            let events = null;
            if (entry.signature !== signature) {
                const cached = await this._readCache(path);
                if (cached && cached.signature === signature && Array.isArray(cached.events))
                    events = cached.events;
            }
            if (!events) {
                const raw = await this._readPrefix(
                    path, MAX_ICS_BYTES, this._cancellable);
                if (raw === null) {
                    entry.error = 'no-file';
                    entry.loaded = true;
                    return;
                }
                // Injected readers may return a plain string; production
                // returns {text, truncated}.
                const result = typeof raw === 'string'
                    ? {text: raw, truncated: false} : raw;
                if (result.truncated || [...result.text].length > MAX_ICS_CHARS) {
                    entry.signature = signature;
                    entry.error = 'too-large';
                    entry.loaded = true;
                    return;
                }
                events = parseICS(result.text);
                await this._writeCache(path, signature, events);
            }
            entry.events = events;
            entry.signature = signature;
            entry.error = null;
            entry.updatedAt = this._wallClock();
        } catch (_error) {
            entry.error = 'read-error';
        } finally {
            entry.loaded = true;
            entry.loading = false;
            if (!this._cancellable.is_cancelled())
                this._onChange?.();
        }
    }

    destroy() {
        this._cancellable.cancel();
        this._entries.clear();
        this._onChange = null;
    }
}

export const parseTrashSchedule = parseICS;
export const nextTrashCollections = trashOccurrences;