// Local important-date countdowns.
//
// Events are stored as validated JSON records (see records.js): a title, a
// real local date, an optional 24-hour time (midnight when omitted), optional
// yearly repeat, optional http(s) URL, and a per-event notification flag.
// Everything is computed on this computer; there is no network path.
//
// Documented calendar policy:
//   * one-shot events stay visible through their local day, then archive;
//   * yearly events repeat on the same month/day at the same local time;
//   * a yearly Feb 29 event happens only in leap years (it is skipped, not
//     moved to Feb 28 or Mar 1);
//   * remaining time is elapsed time, so a countdown across a DST change can
//     show a 23- or 25-hour "day"; the target instant itself is normalized by
//     the platform's local timezone rules.

import {
    addDays, compareDateKeys, dateKeyOf, formatDate, formatTime, localEpoch,
    parseDate, parseEventRecord, parseRecords, parseTime, recordErrors, todayKey,
    toSeconds, validDate,
} from './records.js';

const DAY = 86400;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const LONG_DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export {addDays, compareDateKeys, dateKeyOf, formatDate, formatTime, localEpoch,
    parseDate, parseEventRecord, parseRecords, parseTime, todayKey, toSeconds, validDate};

export function parseEvent(line) {
    return parseEventRecord(line);
}

export function parseEvents(lines) {
    return parseRecords(lines, parseEventRecord);
}

export function hasNotifyingEvents(lines) {
    return parseEvents(lines).some(event => event.notify === true);
}

// Stable identity for notification dedupe. The event's display text is part
// of the key; editing it is a new event, which is preferable to suppressing a
// reminder the user just changed.
export function eventKey(event) {
    return JSON.stringify([
        event.title, event.date, event.time, event.yearly === true,
        event.url || '', event.notify === true,
    ]);
}

export function eventDateParts(event) {
    return parseDate(event?.date);
}

// The occurrence in one calendar year, or null when it does not exist (Feb 29
// in a non-leap year) or when a one-shot event belongs to another year.
export function eventOccurrence(event, year) {
    const date = parseDate(event?.date);
    if (!date)
        return null;
    if (!event.yearly && date.year !== year)
        return null;
    if (!validDate(year, date.month, date.day))
        return null;
    const time = parseTime(event.time) ?? {hour: 0, minute: 0};
    return {
        event,
        year,
        month: date.month,
        day: date.day,
        date: dateKeyOf(year, date.month, date.day),
        time: formatTime(time),
        at: localEpoch(year, date.month, date.day, time.hour, time.minute),
    };
}

// The next visible occurrence. One-shot events remain visible on their local
// day and then archive (null). Yearly events skip years where their date does
// not exist, so Feb 29 finds the next leap year.
export function nextOccurrence(event, nowSeconds) {
    const now = toSeconds(nowSeconds);
    const today = todayKey(now);
    if (!event?.yearly) {
        const date = parseDate(event?.date);
        if (!date)
            return null;
        const key = formatDate(date);
        if (key < today.key)
            return null;
        const occurrence = eventOccurrence(event, date.year);
        if (!occurrence)
            return null;
        occurrence.isToday = key === today.key;
        occurrence.isPast = occurrence.at <= now;
        return occurrence;
    }
    for (let year = today.year; year <= today.year + 8; year++) {
        const occurrence = eventOccurrence(event, year);
        if (!occurrence || occurrence.date < today.key)
            continue;
        occurrence.isToday = occurrence.date === today.key;
        occurrence.isPast = occurrence.at <= now;
        return occurrence;
    }
    return null;
}

export function upcomingEvents(events, nowSeconds) {
    const now = toSeconds(nowSeconds);
    return (Array.isArray(events) ? events : [])
        .map(event => (typeof event === 'string' ? parseEventRecord(event) : event))
        .filter(Boolean)
        .map(event => nextOccurrence(event, now))
        .filter(Boolean)
        .sort((a, b) => a.at - b.at || a.event.title.localeCompare(b.event.title));
}

export function archivedEvents(events, nowSeconds) {
    const now = toSeconds(nowSeconds);
    return (Array.isArray(events) ? events : [])
        .map(event => (typeof event === 'string' ? parseEventRecord(event) : event))
        .filter(event => event && !event.yearly && nextOccurrence(event, now) === null);
}

export function countdownState(events, nowSeconds) {
    const parsed = (Array.isArray(events) ? events : [])
        .map(event => (typeof event === 'string' ? parseEventRecord(event) : event))
        .filter(Boolean);
    return {
        events: parsed,
        upcoming: upcomingEvents(parsed, nowSeconds),
        archived: archivedEvents(parsed, nowSeconds),
    };
}

export function remainingParts(seconds) {
    const total = Math.max(0, Math.floor(Math.abs(Number(seconds) || 0)));
    return {
        past: Number(seconds) < 0,
        days: Math.floor(total / DAY),
        hours: Math.floor(total % DAY / 3600),
        minutes: Math.floor(total % 3600 / 60),
    };
}

// Compact days/hours. A caller marks an occurrence that is still today so it
// keeps showing "Today" after its time instead of a negative countdown.
export function formatRemaining(seconds, {today = false} = {}) {
    if (today)
        return 'Today';
    if (seconds < 0)
        return 'Now';
    const {days, hours, minutes} = remainingParts(seconds);
    if (days > 0)
        return hours ? `${days} d ${hours} h` : `${days} d`;
    if (hours > 0)
        return `${hours} h`;
    return `${Math.max(1, minutes)} min`;
}

export const formatCountdown = formatRemaining;

function timeLabel(time, clockFormat) {
    const parsed = parseTime(time) ?? {hour: 0, minute: 0};
    if (clockFormat === '12h') {
        const suffix = parsed.hour < 12 ? 'AM' : 'PM';
        return `${parsed.hour % 12 || 12}:${String(parsed.minute).padStart(2, '0')} ${suffix}`;
    }
    return formatTime(parsed);
}

export function occurrenceLabel(occurrence, clockFormat = '24h') {
    if (!occurrence)
        return '';
    const weekday = LONG_DAYS[new Date(Date.UTC(
        occurrence.year, occurrence.month - 1, occurrence.day)).getUTCDay()];
    return `${weekday}, ${MONTHS[occurrence.month - 1]} ${occurrence.day}, ` +
        `${occurrence.year} · ${timeLabel(occurrence.time, clockFormat)}`;
}

export function countdownModel(options, now, clockFormat = '24h') {
    const moment = toSeconds(now);
    const raw = Array.isArray(options?.events) ? options.events : [];
    const events = parseEvents(raw);
    const invalid = recordErrors(options, 'events');
    const badCount = invalid.length || Math.max(0, raw.length - events.length);
    const warning = badCount ? {
        label: 'Check event lines',
        value: 'Invalid',
        detail: `${badCount} event line${badCount === 1 ? '' : 's'} could not be read`,
        tone: 'bad',
    } : null;
    if (!events.length) {
        return {
            layout: 'list', rows: warning ? [warning] : [],
            empty: badCount || raw.length ? 'Check the event lines in Widgetry'
                : 'Add an important date in Widgetry',
        };
    }
    const upcoming = upcomingEvents(events, moment);
    if (!upcoming.length) {
        return {
            layout: 'list', rows: warning ? [warning] : [],
            empty: 'No upcoming events',
        };
    }
    const rows = upcoming.map(occurrence => {
        const row = {
            label: occurrence.event.title,
            value: formatRemaining(occurrence.at - moment, {today: occurrence.isToday}),
            detail: occurrenceLabel(occurrence, clockFormat) +
                (occurrence.event.yearly ? ' · yearly' : ''),
        };
        if (occurrence.event.url)
            row.link = occurrence.event.url;
        return row;
    });
    if (warning)
        rows.unshift(warning);
    const next = upcoming[0];
    return {
        layout: 'list',
        headline: formatRemaining(next.at - moment, {today: next.isToday}),
        headlineDetail: `${next.event.title} · ${occurrenceLabel(next, clockFormat)}`,
        rows,
        empty: '',
    };
}

// Events whose notification time has arrived and whose local day is not over.
export function dueNotifications(events, nowSeconds) {
    const now = toSeconds(nowSeconds);
    const due = [];
    for (const event of Array.isArray(events) ? events : []) {
        if (!event?.notify)
            continue;
        const occurrence = nextOccurrence(event, now);
        if (!occurrence || !occurrence.isToday || occurrence.at > now)
            continue;
        due.push({
            key: `${eventKey(event)}:${occurrence.date}`,
            event,
            occurrence,
            title: event.title,
            body: `Today at ${timeLabel(occurrence.time, '24h')}` +
                (event.url ? ` · ${event.url}` : ''),
        });
    }
    return due;
}

// Observe one widget through the shared Notifier. The first sync is a
// baseline, so an event that already happened before the card started does
// not announce itself. The key includes the occurrence date, so a yearly
// event notifies once per year and a one-shot event once.
export function observeCountdown(notifier, widget, now = new Date()) {
    if (!notifier)
        return Promise.resolve([]);
    const moment = toSeconds(now);
    const events = parseEvents(widget?.options?.events ?? []);
    if (!events.some(event => event.notify))
        return Promise.resolve([]);
    const due = dueNotifications(events, moment);
    return notifier.sync(`countdown:${widget.id}`, due, {
        key: item => item.key,
        enabled: true,
        message: item => ({title: item.title, body: item.body}),
        at: moment,
    });
}

export const countdownNotificationItems = dueNotifications;
export const nextEvent = nextOccurrence;