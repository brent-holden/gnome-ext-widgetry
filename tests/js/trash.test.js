// Fixed-clock local recurrence coverage: RRULE bounds and filters,
// UTC/local dates, RECURRENCE-ID overrides, malformed records, notification
// polling, cache freshness, and the ICS loading state.
import GLib from 'gi://GLib';

import {
    MAX_BY_VALUES, MAX_EVENT_DATES, MAX_ICS_BYTES, MAX_RRULE_INTERVAL,
    TrashCalendar, applyExceptions, expandICS, expandRules, nextCollections,
    parseICS, parseRRule, trashModel, trashNotifications, trashOccurrences,
} from '../../gnome-extension/lib/trash.js';
import {normalizeConfig} from '../../gnome-extension/lib/config.js';
import {Notifier, memoryStore} from '../../gnome-extension/lib/notifier.js';
import {Scene} from '../../gnome-extension/lib/scene.js';
import {assert, assertEqual, describe, it} from './harness.js';

const NOW = new Date(2026, 11, 27, 12, 0, 0);
const NOW_S = NOW.getTime() / 1000;

function vevent(lines) {
    return ['BEGIN:VCALENDAR', 'BEGIN:VEVENT', ...lines, 'END:VEVENT', 'END:VCALENDAR']
        .join('\r\n');
}

function dates(events, from = '2026-01-01', to = '2026-12-31') {
    return expandICS(events, from, to).map(item => item.date);
}

function sleep(ms) {
    return new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    }));
}

describe('trash RRULE bounds and filters', () => {
    it('bounds a huge monthly interval instead of hanging expansion', () => {
        const rule = parseRRule('FREQ=MONTHLY;INTERVAL=999999999999999999999;BYMONTHDAY=1');
        assertEqual(rule.invalid, true);
        assert(rule.interval <= MAX_RRULE_INTERVAL);
        const events = parseICS(vevent([
            'UID:huge', 'SUMMARY:Huge', 'DTSTART;VALUE=DATE:20260101',
            'RRULE:FREQ=MONTHLY;INTERVAL=999999999999999999999;BYMONTHDAY=1',
        ]));
        assertEqual(dates(events), ['2026-01-01']);
    });

    it('does not throw for a huge weekly interval', () => {
        const events = parseICS(vevent([
            'UID:weekly-huge', 'SUMMARY:Huge', 'DTSTART;VALUE=DATE:20260105',
            'RRULE:FREQ=WEEKLY;INTERVAL=999999999;BYDAY=MO',
        ]));
        assertEqual(dates(events), ['2026-01-05']);
    });

    it('applies BYMONTH to monthly rules', () => {
        const events = parseICS(vevent([
            'UID:monthly', 'SUMMARY:Seasonal', 'DTSTART;VALUE=DATE:20260101',
            'RRULE:FREQ=MONTHLY;BYMONTH=1,7;BYMONTHDAY=1',
        ]));
        assertEqual(dates(events), ['2026-01-01', '2026-07-01']);
    });

    it('applies BYMONTH to weekly rules', () => {
        const events = parseICS(vevent([
            'UID:weekly', 'SUMMARY:June', 'DTSTART;VALUE=DATE:20260601',
            'RRULE:FREQ=WEEKLY;BYMONTH=6;BYDAY=MO',
        ]));
        assertEqual(dates(events), [
            '2026-06-01', '2026-06-08', '2026-06-15', '2026-06-22', '2026-06-29',
        ]);
    });

    it('intersects BYMONTHDAY and BYDAY in yearly rules', () => {
        const events = parseICS(vevent([
            'UID:mixed', 'SUMMARY:Tuesday', 'DTSTART;VALUE=DATE:20261103',
            'RRULE:FREQ=YEARLY;BYMONTH=11;BYMONTHDAY=2,3,4,5,6,7,8;BYDAY=TU',
        ]));
        assertEqual(dates(events, '2026-01-01', '2028-12-31'), [
            '2026-11-03', '2027-11-02', '2028-11-07',
        ]);
    });

    it('applies BYMONTHDAY and BYDAY together in monthly rules', () => {
        const events = parseICS(vevent([
            'UID:monthly-mixed', 'SUMMARY:Tuesday', 'DTSTART;VALUE=DATE:20261103',
            'RRULE:FREQ=MONTHLY;BYMONTHDAY=2,3,4,5,6,7,8;BYDAY=TU',
        ]));
        assertEqual(dates(events, '2026-11-01', '2027-01-31'), [
            '2026-11-03', '2026-12-08', '2027-01-05',
        ]);
    });
});

describe('trash rule recurrence', () => {
    it('expands weekly rules on the selected weekdays and time', () => {
        const occurrences = expandRules(
            ['{"types":["trash"],"weekly":["mon","thu"],"time":"06:30"}'],
            '2026-12-28', '2027-01-03');
        assertEqual(occurrences.map(item => [item.date, item.time, item.types, item.source]), [
            ['2026-12-28', '06:30', ['trash'], 'rule'],
            ['2026-12-31', '06:30', ['trash'], 'rule'],
        ]);
    });

    it('anchors biweekly rules every 14 days from the anchor date', () => {
        const rules = ['{"types":["recycling"],"biweekly":"2026-01-05"}'];
        assertEqual(expandRules(rules, '2026-01-01', '2026-02-15').map(item => item.date), [
            '2026-01-05', '2026-01-19', '2026-02-02',
        ]);
        assertEqual(expandRules(rules, '2026-01-06', '2026-02-03').map(item => item.date), [
            '2026-01-19', '2026-02-02',
        ]);
        assertEqual(expandRules(rules, '2025-12-01', '2026-01-04'), []);
    });

    it('expands monthly rules and skips days missing from shorter months', () => {
        assertEqual(expandRules(['{"types":["yard"],"monthly":[1,15]}'],
            '2026-01-01', '2026-02-28').map(item => item.date), [
            '2026-01-01', '2026-01-15', '2026-02-01', '2026-02-15',
        ]);
        assertEqual(expandRules(['{"types":["trash"],"monthly":[31]}'],
            '2026-01-01', '2026-04-30').map(item => item.date), [
            '2026-01-31', '2026-03-31',
        ]);
    });

    it('applies skip, replacement, and make-up exceptions', () => {
        const options = {
            rules: ['{"types":["trash"],"weekly":["mon"]}'],
            exceptions: [
                '{"date":"2026-12-28","skip":true}',
                '{"date":"2027-01-04","types":["recycling"],"note":"One day late"}',
                '{"date":"2026-12-29","types":["yard"],"note":"Make-up"}',
            ],
        };
        const occurrences = trashOccurrences(
            options, [], new Date(2026, 11, 21, 8), 10, 20);
        const byDate = new Map(occurrences.map(item => [item.date, item]));
        assertEqual([...byDate.keys()].sort(),
            ['2026-12-21', '2026-12-29', '2027-01-04']);
        assertEqual(byDate.get('2027-01-04').types, ['recycling']);
        assertEqual(byDate.get('2027-01-04').note, 'One day late');
        assertEqual(byDate.get('2026-12-29').types, ['yard']);
        assertEqual(byDate.get('2026-12-29').source, 'exception');
        assertEqual(byDate.has('2026-12-28'), false);
    });

    it('merges a rule and a calendar collection on the same day', () => {
        const events = parseICS(vevent([
            'UID:recycling', 'SUMMARY:Recycling', 'DTSTART;VALUE=DATE:20261228',
        ]));
        const occurrences = trashOccurrences({
            rules: ['{"types":["trash"],"weekly":["mon"]}'], exceptions: [],
        }, events, new Date(2026, 11, 27, 12), 5);
        const sameDay = occurrences.filter(item => item.date === '2026-12-28');
        assertEqual(sameDay.length, 1);
        assertEqual(sameDay[0].types.slice().sort(), ['Recycling', 'trash']);
        assertEqual(sameDay[0].source, 'mixed');
    });
});

describe('trash ICS dates', () => {
    it('uses the viewer local date and time for a UTC event', () => {
        const events = parseICS(vevent([
            'UID:utc', 'SUMMARY:Trash', 'DTSTART:20260105T230000Z',
            'RRULE:FREQ=WEEKLY',
        ]));
        const [first] = expandICS(events, '2026-01-01', '2026-01-10');
        const local = GLib.DateTime.new_from_unix_local(first.at);
        const pad = value => String(value).padStart(2, '0');
        assertEqual(first.date,
            `${local.get_year()}-${pad(local.get_month())}-${pad(local.get_day_of_month())}`);
        assertEqual(first.time, `${pad(local.get_hour())}:${pad(local.get_minute())}`);
        assertEqual(first.sourceDate, '2026-01-05');
        assertEqual(first.allDay, false);
        // The range is a local-date range, so the occurrence is found even
        // when its source date is the previous UTC day.
        const exact = expandICS(events, first.date, first.date);
        assertEqual(exact.length, 1);
        assertEqual(exact[0].date, first.date);
    });

    it('matches exception dates against the local collection date', () => {
        const events = parseICS(vevent([
            'UID:utc-exception', 'SUMMARY:Trash', 'DTSTART:20260105T230000Z',
            'RRULE:FREQ=WEEKLY',
        ]));
        const local = GLib.DateTime.new_from_unix_local(
            expandICS(events, '2026-01-01', '2026-01-10')[0].at);
        const pad = value => String(value).padStart(2, '0');
        const localKey = `${local.get_year()}-${pad(local.get_month())}-${pad(local.get_day_of_month())}`;
        const occurrences = trashOccurrences({
            rules: [], exceptions: [JSON.stringify({date: localKey, skip: true})],
        }, events, NOW_S, 3);
        assertEqual(occurrences.some(item => item.date === localKey), false);
    });

    it('replaces a moved RECURRENCE-ID instance instead of duplicating it', () => {
        const events = parseICS([
            'BEGIN:VCALENDAR',
            'BEGIN:VEVENT', 'UID:holiday', 'SUMMARY:Trash',
            'DTSTART;VALUE=DATE:20260101', 'RRULE:FREQ=YEARLY', 'END:VEVENT',
            'BEGIN:VEVENT', 'UID:holiday', 'SUMMARY:Trash (moved)',
            'RECURRENCE-ID;VALUE=DATE:20260101', 'DTSTART;VALUE=DATE:20260102',
            'END:VEVENT',
            'END:VCALENDAR',
        ].join('\r\n'));
        assertEqual(dates(events), ['2026-01-02']);
    });

    it('removes a cancelled RECURRENCE-ID instance', () => {
        const events = parseICS([
            'BEGIN:VCALENDAR',
            'BEGIN:VEVENT', 'UID:cancel', 'SUMMARY:Trash',
            'DTSTART;VALUE=DATE:20260101', 'RRULE:FREQ=YEARLY', 'END:VEVENT',
            'BEGIN:VEVENT', 'UID:cancel', 'RECURRENCE-ID;VALUE=DATE:20260101',
            'STATUS:CANCELLED', 'END:VEVENT',
            'END:VCALENDAR',
        ].join('\r\n'));
        assertEqual(dates(events), []);
    });

    it('drops every instance when the master series is cancelled', () => {
        const events = parseICS([
            'BEGIN:VCALENDAR',
            'BEGIN:VEVENT', 'UID:series', 'SUMMARY:Trash',
            'DTSTART;VALUE=DATE:20260101', 'RRULE:FREQ=YEARLY',
            'STATUS:CANCELLED', 'END:VEVENT',
            'BEGIN:VEVENT', 'UID:series', 'SUMMARY:Moved',
            'RECURRENCE-ID;VALUE=DATE:20260101', 'DTSTART;VALUE=DATE:20260102',
            'END:VEVENT',
            'END:VCALENDAR',
        ].join('\r\n'));
        assertEqual(events, []);
    });

    it('keeps escaped commas in CATEGORIES together', () => {
        const events = parseICS(vevent([
            'UID:cat', 'SUMMARY:Collection', 'DTSTART;VALUE=DATE:20260105',
            'CATEGORIES:Trash\\, Recycling',
        ]));
        assertEqual(events[0].types, ['Trash, Recycling']);
    });
});

describe('trash models, notifications, and cache', () => {
    it('warns about malformed rules and exceptions in partial schedules', () => {
        const options = normalizeConfig({
            schema_version: 1,
            widgets: [{
                id: 't', type: 'trash',
                options: {
                    rules: ['{"types":["trash"],"weekly":["mon"]}', 'bad'],
                    exceptions: ['{"date":"2026-12-25","skip":true}', 'bad'],
                    ics_file: '', notify: false, notify_when: 'evening',
                },
            }],
        }).widgets[0].options;
        const model = trashModel(options, null, NOW);
        assert(model.rows.some(row => row.label === 'Check schedule rules'));
        assert(model.rows.some(row => row.label === 'Check exception dates'));
        assert(model.headline.length > 0, 'valid collections still render');

        const onlyBad = normalizeConfig({
            schema_version: 1,
            widgets: [{
                id: 't2', type: 'trash',
                options: {
                    rules: ['bad'], exceptions: [], ics_file: '',
                    notify: false, notify_when: 'evening',
                },
            }],
        }).widgets[0].options;
        assertEqual(trashModel(onlyBad, null, NOW).empty,
            'Check the schedule rules in Widgetry');
        const direct = trashModel({rules: ['bad'], exceptions: ['bad']}, null, NOW);
        assert(direct.rows.some(row => row.label === 'Check schedule rules'));
        assert(direct.rows.some(row => row.label === 'Check exception dates'));
        assertEqual(direct.empty, 'Check the schedule rules in Widgetry');
    });

    it('shows empty states for empty and misconfigured schedules', () => {
        assertEqual(trashModel({rules: [], exceptions: []}, null, NOW).empty,
            'Add collection days in Widgetry');
        assertEqual(trashModel({rules: [], exceptions: ['bad']}, null, NOW).empty,
            'Check the exception lines in Widgetry');
        assertEqual(trashModel({
            rules: [], exceptions: [], ics_file: '/tmp/calendar.ics',
        }, {events: []}, NOW).empty, 'No collections in the calendar file');
    });

    it('shows rule times and the ICS loading state', () => {
        const timed = trashModel({
            rules: ['{"types":["trash"],"weekly":["mon"],"time":"18:30"}'],
            exceptions: [],
        }, null, NOW);
        assert(timed.headlineDetail.includes('18:30'), timed.headlineDetail);
        assertEqual(trashModel({
            rules: [], exceptions: [], ics_file: '/tmp/calendar.ics',
        }, null, NOW).empty, 'Reading collection calendar…');
    });

    it('preserves real loading state through Scene and uses the sentinel only in prefs', () => {
        const stats = {snapshot: {}, sample: () => Promise.resolve({})};
        const prefs = new Scene({stats});
        assertEqual(prefs._dataFor({type: 'trash', options: {}}), {preview: true});
        const shell = new Scene({stats, trash: {data: () => null}});
        assertEqual(shell._dataFor({type: 'trash', options: {}}), null);
    });

    it('does no notification work while trash notifications are off', async () => {
        let calls = 0;
        const fake = {sync: () => { calls++; return Promise.resolve([]); }};
        const {observeTrash} = await import('../../gnome-extension/lib/trash.js');
        assertEqual(await observeTrash(fake, {
            id: 't', options: {rules: [], exceptions: [], notify: false},
        }, []), []);
        assertEqual(calls, 0);
        assertEqual(trashNotifications([], {notify: false}, NOW_S), []);
    });

    it('baselines and deduplicates collection notifications', async () => {
        const store = memoryStore();
        const shown = [];
        let saves = 0;
        let clock = new Date(2026, 11, 27, 8, 0).getTime() / 1000;
        const notifier = new Notifier({
            notify: (title, body) => shown.push({title, body}),
            load: store.load,
            save: state => { saves++; store.save(state); },
            now: () => clock,
        });
        const widget = {
            id: 't',
            options: {
                rules: ['{"types":["trash"],"weekly":["mon"]}'],
                exceptions: [], notify: true, notify_when: 'morning',
            },
        };
        const {observeTrash} = await import('../../gnome-extension/lib/trash.js');
        const baseline = trashOccurrences(widget.options, [], clock, 16, 3);
        await observeTrash(notifier, widget, baseline, new Date(clock * 1000));
        assertEqual(shown.length, 0);
        const baselineSaves = saves;
        clock = new Date(2026, 11, 28, 8, 0).getTime() / 1000;
        const due = trashOccurrences(widget.options, [], clock, 16, 3);
        await observeTrash(notifier, widget, due, new Date(clock * 1000));
        assertEqual(shown.length, 1);
        await observeTrash(notifier, widget, due, new Date(clock * 1000 + 60000));
        assertEqual(shown.length, 1, 'same occurrence is not announced twice');
        assert(saves >= baselineSaves);
        notifier.destroy();
    });

    it('refreshes updated_at on an unchanged ICS check without rereading', async () => {
        const dir = GLib.dir_make_tmp('widgetry-trash-test-XXXXXX');
        const file = `${dir}/calendar.ics`;
        GLib.file_set_contents(file, vevent([
            'UID:cache', 'SUMMARY:Trash', 'DTSTART;VALUE=DATE:20260105',
        ]));
        let clock = 0;
        let wall = 100;
        let usec = 2;
        let fileReads = 0;
        let failReads = false;
        const calendar = new TrashCalendar(() => {}, {
            cacheDir: `${dir}/cache`,
            now: () => clock,
            wallClock: () => wall,
            info: async () => ({
                get_size: () => 10,
                get_attribute_uint64: name => name === 'time::modified' ? 1 : usec,
            }),
            read: async path => {
                if (path === file) {
                    fileReads++;
                    if (failReads)
                        return null;
                }
                try {
                    const [ok, bytes] = GLib.file_get_contents(path);
                    return ok ? new TextDecoder().decode(bytes) : null;
                } catch (_error) {
                    return null;
                }
            },
        });
        const widget = {id: 't', options: {ics_file: file}};
        let data = calendar.data(widget);
        for (let i = 0; i < 100 && data === null; i++) {
            await sleep(10);
            data = calendar.data(widget);
        }
        assertEqual(data.updated_at, 100);
        assertEqual(fileReads, 1);
        clock = 301;
        wall = 200;
        data = calendar.data(widget);
        for (let i = 0; i < 100 && data.updated_at === 100; i++) {
            await sleep(10);
            data = calendar.data(widget);
        }
        assertEqual(data.updated_at, 200, 'successful unchanged check refreshes freshness');
        assertEqual(fileReads, 1, 'unchanged file is not reparsed');
        // A same-size replacement within one mtime second is caught by the
        // microsecond component of the signature.
        usec = 3;
        clock = 602;
        wall = 300;
        data = calendar.data(widget);
        for (let i = 0; i < 100 && data.updated_at === 200; i++) {
            await sleep(10);
            data = calendar.data(widget);
        }
        assertEqual(data.updated_at, 300);
        assertEqual(fileReads, 2, 'microsecond mtime change reloads the file');
        // A transient read failure is retried even when the file signature
        // is unchanged, rather than being treated as a fresh empty calendar.
        failReads = true;
        usec = 4;
        clock = 903;
        data = calendar.data(widget);
        for (let i = 0; i < 100 && !data?.error; i++) {
            await sleep(10);
            data = calendar.data(widget);
        }
        assertEqual(data.error, 'no-file');
        failReads = false;
        clock = 1204;
        wall = 400;
        data = calendar.data(widget);
        for (let i = 0; i < 100 && (data === null || data.error); i++) {
            await sleep(10);
            data = calendar.data(widget);
        }
        assertEqual(data.error, undefined);
        assertEqual(data.updated_at, 400);
        assertEqual(fileReads, 4, 'error state is retried');
        calendar.destroy();
    });

    it('limits notification expansion to a short horizon', () => {
        const options = {
            rules: ['{"types":["trash"],"weekly":["mon"]}'], exceptions: [],
        };
        const near = nextCollections(options, [], NOW_S, 16, 3);
        assert(near.every(item => item.date <= '2026-12-30'));
        const far = nextCollections(options, [], NOW_S, 16);
        assert(far.some(item => item.date > '2026-12-30'));
    });
});

describe('trash RRULE edge cases', () => {
    it('supports negative BYMONTHDAY as the last day of the month', () => {
        const events = parseICS(vevent([
            'UID:last-day', 'SUMMARY:Last day', 'DTSTART;VALUE=DATE:20260131',
            'RRULE:FREQ=MONTHLY;BYMONTHDAY=-1',
        ]));
        assertEqual(dates(events, '2026-01-01', '2026-06-30'), [
            '2026-01-31', '2026-02-28', '2026-03-31',
            '2026-04-30', '2026-05-31', '2026-06-30',
        ]);
    });

    it('supports negative BYMONTHDAY with BYSETPOS', () => {
        const events = parseICS(vevent([
            'UID:last-weekday', 'SUMMARY:Last weekday', 'DTSTART;VALUE=DATE:20260130',
            'RRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1',
        ]));
        assertEqual(dates(events, '2026-01-01', '2026-03-31'), [
            '2026-01-30', '2026-02-27', '2026-03-31',
        ]);
    });

    it('uses WKST for Sunday-first biweekly rules', () => {
        const events = parseICS(vevent([
            'UID:wkst', 'SUMMARY:Biweekly', 'DTSTART;VALUE=DATE:20260104',
            'RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=SU,MO;WKST=SU',
        ]));
        assertEqual(dates(events, '2026-01-01', '2026-02-28'), [
            '2026-01-04', '2026-01-05', '2026-01-18', '2026-01-19',
            '2026-02-01', '2026-02-02', '2026-02-15', '2026-02-16',
        ]);
    });

    it('applies BYSETPOS to the last Friday of each month', () => {
        const events = parseICS(vevent([
            'UID:last-friday', 'SUMMARY:Last Friday', 'DTSTART;VALUE=DATE:20260130',
            'RRULE:FREQ=MONTHLY;BYDAY=FR;BYSETPOS=-1',
        ]));
        assertEqual(dates(events, '2026-01-01', '2026-06-30'), [
            '2026-01-30', '2026-02-27', '2026-03-27',
            '2026-04-24', '2026-05-29', '2026-06-26',
        ]);
    });

    it('applies weekly BYSETPOS before clipping the requested range', () => {
        const events = parseICS(vevent([
            'UID:weekly-setpos', 'SUMMARY:Last weekday', 'DTSTART;VALUE=DATE:20260105',
            'RRULE:FREQ=WEEKLY;BYDAY=MO,FR;BYSETPOS=-1',
        ]));
        assertEqual(dates(events, '2026-01-01', '2026-01-09'), ['2026-01-09']);
        assertEqual(dates(events, '2026-01-01', '2026-01-08'), []);
    });

    it('uses an RDATE date-time instead of the DTSTART clock', () => {
        const events = parseICS(vevent([
            'UID:rdate-time', 'SUMMARY:RDATE', 'DTSTART:20260101T090000Z',
            'RDATE:20260105T230000Z',
        ]));
        const occurrences = expandICS(events, '2026-01-01', '2026-01-10');
        const rdate = occurrences.find(item => item.sourceDate === '2026-01-05');
        assert(rdate, 'RDATE occurrence exists');
        assertEqual(rdate.at, Date.UTC(2026, 0, 5, 23, 0) / 1000);
        const local = GLib.DateTime.new_from_unix_local(rdate.at);
        const pad = value => String(value).padStart(2, '0');
        assertEqual(rdate.date,
            `${local.get_year()}-${pad(local.get_month())}-${pad(local.get_day_of_month())}`);
        assertEqual(rdate.time, `${pad(local.get_hour())}:${pad(local.get_minute())}`);
        assert(rdate.time !== '09:00' || local.get_hour() === 9,
            'RDATE keeps its own clock, not DTSTART 09:00');
    });

    it('matches an EXDATE against the RDATE instant', () => {
        const events = parseICS(vevent([
            'UID:rdate-exdate', 'SUMMARY:RDATE', 'DTSTART:20260101T090000Z',
            'RDATE:20260105T230000Z', 'EXDATE:20260105T230000Z',
        ]));
        const occurrences = expandICS(events, '2026-01-01', '2026-01-10');
        assertEqual(occurrences.some(item => item.sourceDate === '2026-01-05'), false);
        assertEqual(occurrences.some(item => item.sourceDate === '2026-01-01'), true);
    });

    it('rejects an oversized BYDAY list before expanding it', () => {
        const huge = `FREQ=YEARLY;BYDAY=${Array(50000).fill('MO').join(',')}`;
        const started = GLib.get_monotonic_time();
        const rule = parseRRule(huge);
        const elapsedMs = (GLib.get_monotonic_time() - started) / 1000;
        assertEqual(rule.invalid, true);
        assertEqual(rule.byday, []);
        assert(elapsedMs < 1000, `parsing took ${elapsedMs} ms`);

        const events = parseICS(vevent([
            'UID:huge-byday', 'SUMMARY:Huge', 'DTSTART;VALUE=DATE:20260101',
            `RRULE:${huge}`,
        ]));
        assertEqual(events[0].rrule.invalid, true);
        assertEqual(dates(events), ['2026-01-01'], 'falls back to explicit DTSTART');

        const noStart = parseICS(vevent([
            'UID:huge-no-start', 'SUMMARY:Huge', `RRULE:${huge}`,
        ]));
        assertEqual(noStart.length, 1, 'invalid rule is retained without DTSTART');
        assertEqual(noStart[0].rrule.invalid, true);
        const model = trashModel(
            {rules: [], exceptions: [], ics_file: '/tmp/calendar.ics'},
            {events: noStart}, NOW);
        assert(model.rows.some(row => row.label === 'Check calendar rules'));
        assertEqual(model.empty, 'Check the calendar rules in Widgetry');
    });

    it('rejects BYxxx lists over the value cap', () => {
        const many = `FREQ=MONTHLY;BYDAY=${Array(MAX_BY_VALUES + 1).fill('MO').join(',')}`;
        const rule = parseRRule(many);
        assertEqual(rule.invalid, true);
        assertEqual(rule.byday, []);
        const events = parseICS(vevent([
            'UID:many-byday', 'SUMMARY:Many', 'DTSTART;VALUE=DATE:20260101',
            `RRULE:${many}`,
        ]));
        assertEqual(events[0].rrule.invalid, true);
        const model = trashModel({rules: [], exceptions: []}, {events}, NOW);
        assert(model.rows.some(row => row.label === 'Check calendar rules'));
    });

    it('marks unsupported and structurally invalid rules for the warning path', () => {
        const invalid = [
            'FREQ=DAILY;INTERVAL=7',
            'FREQ=WEEKLY;BYMONTHDAY=1',
            'FREQ=MONTHLY;BYSETPOS=-1',
            'FREQ=MONTHLY;COUNT=2;UNTIL=20261231',
            'FREQ=MONTHLY;UNTIL=not-a-date',
            'FREQ=WEEKLY;BYDAY=2MO',
        ];
        for (const text of invalid)
            assertEqual(parseRRule(text).invalid, true, text);
        assertEqual(parseRRule('FREQ=WEEKLY;BYDAY=MO;BYSETPOS=1').invalid, false);
        assertEqual(parseRRule('FREQ=MONTHLY;BYMONTH=1;BYSETPOS=1').invalid, false);

        const events = parseICS(vevent([
            'UID:daily', 'SUMMARY:Daily', 'DTSTART;VALUE=DATE:20260101',
            'RRULE:FREQ=DAILY;INTERVAL=7',
        ]));
        assertEqual(events[0].rrule.invalid, true);
        assertEqual(dates(events), ['2026-01-01'], 'falls back to explicit DTSTART');
        const model = trashModel(
            {rules: [], exceptions: [], ics_file: '/tmp/calendar.ics'},
            {events}, NOW);
        assert(model.rows.some(row => row.label === 'Check calendar rules'));
        assertEqual(model.empty, 'Check the calendar rules in Widgetry');
    });
});

describe('trash calendar bounds and dedupe', () => {
    const pad = value => String(value).padStart(2, '0');
    const dateList = (count, startDay) => {
        const dates = [];
        for (let index = 0; index < count; index++) {
            const date = new Date(Date.UTC(2026, 0, startDay + index));
            dates.push(`${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}`);
        }
        return dates.join(',');
    };

    it('keeps distinct same-day VEVENTs and unions their types', () => {
        const events = parseICS([
            'BEGIN:VCALENDAR',
            'BEGIN:VEVENT', 'UID:trash', 'SUMMARY:Trash',
            'DTSTART;VALUE=DATE:20260105', 'END:VEVENT',
            'BEGIN:VEVENT', 'UID:recycling', 'SUMMARY:Recycling',
            'DTSTART;VALUE=DATE:20260105', 'END:VEVENT',
            'END:VCALENDAR',
        ].join('\r\n'));
        const expanded = expandICS(events, '2026-01-01', '2026-01-10');
        assertEqual(expanded.map(item => item.uid).sort(), ['recycling', 'trash']);
        const occurrences = trashOccurrences(
            {rules: [], exceptions: []}, events, Date.UTC(2026, 0, 1) / 1000, 5);
        assertEqual(occurrences.length, 1);
        assertEqual(occurrences[0].types.slice().sort(), ['Recycling', 'Trash']);
    });

    it('keeps distinct same-instant timed VEVENTs', () => {
        const events = parseICS([
            'BEGIN:VCALENDAR',
            'BEGIN:VEVENT', 'UID:trash', 'SUMMARY:Trash',
            'DTSTART:20260105T090000Z', 'END:VEVENT',
            'BEGIN:VEVENT', 'UID:recycling', 'SUMMARY:Recycling',
            'DTSTART:20260105T090000Z', 'END:VEVENT',
            'END:VCALENDAR',
        ].join('\r\n'));
        const occurrences = trashOccurrences(
            {rules: [], exceptions: []}, events, Date.UTC(2026, 0, 1) / 1000, 5);
        assertEqual(occurrences.length, 1);
        assertEqual(occurrences[0].types.slice().sort(), ['Recycling', 'Trash']);
    });

    it('indexes EXDATEs instead of scanning them per RDATE', () => {
        const dates = dateList(MAX_EVENT_DATES, 2);
        const events = parseICS(vevent([
            'UID:indexed', 'SUMMARY:Indexed', 'DTSTART;VALUE=DATE:20260101',
            `RDATE;VALUE=DATE:${dates}`, `EXDATE;VALUE=DATE:${dates}`,
        ]));
        const started = GLib.get_monotonic_time();
        const occurrences = expandICS(events, '2026-01-01', '2028-12-31');
        const elapsedMs = (GLib.get_monotonic_time() - started) / 1000;
        assertEqual(occurrences.map(item => item.date), ['2026-01-01']);
        assert(elapsedMs < 1000, `indexed expansion took ${elapsedMs} ms`);
    });

    it('rejects oversized RDATE/EXDATE lists with a warning', () => {
        const dates = dateList(MAX_EVENT_DATES + 100, 2);
        const started = GLib.get_monotonic_time();
        const events = parseICS(vevent([
            'UID:too-many', 'SUMMARY:Too many', 'DTSTART;VALUE=DATE:20260101',
            `RDATE;VALUE=DATE:${dates}`, `EXDATE;VALUE=DATE:${dates}`,
        ]));
        const elapsedMs = (GLib.get_monotonic_time() - started) / 1000;
        assertEqual(events[0].tooManyDates, true);
        assertEqual(expandICS(events, '2026-01-01', '2028-12-31'), []);
        assert(elapsedMs < 1000, `oversized parse took ${elapsedMs} ms`);
        const model = trashModel(
            {rules: [], exceptions: [], ics_file: '/tmp/calendar.ics'},
            {events}, NOW);
        assert(model.rows.some(row => row.label === 'Check calendar rules'));
    });

    it('rejects an oversized ICS file before reading it', async () => {
        const dir = GLib.dir_make_tmp('widgetry-big-ics-XXXXXX');
        const file = `${dir}/huge.ics`;
        GLib.file_set_contents(file, 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n');
        let reads = 0;
        const calendar = new TrashCalendar(() => {}, {
            cacheDir: `${dir}/cache`,
            info: async () => ({
                get_size: () => MAX_ICS_BYTES + 1,
                get_attribute_uint64: () => 1,
            }),
            read: async () => { reads++; return null; },
            readPrefix: async () => { reads++; return null; },
        });
        const widget = {id: 't', options: {ics_file: file}};
        let data = calendar.data(widget);
        for (let i = 0; i < 100 && data === null; i++) {
            await sleep(10);
            data = calendar.data(widget);
        }
        assertEqual(data.error, 'too-large');
        assertEqual(reads, 0, 'oversized file is never read');
        assertEqual(trashModel({rules: [], exceptions: [], ics_file: file}, data, NOW).empty,
            'Calendar file is too large · check Widgetry');
        calendar.destroy();
    });

    it('uses the bounded reader for normal ICS files', async () => {
        const dir = GLib.dir_make_tmp('widgetry-prefix-ics-XXXXXX');
        const file = `${dir}/calendar.ics`;
        const text = vevent([
            'UID:prefix', 'SUMMARY:Trash', 'DTSTART;VALUE=DATE:20260105',
        ]);
        GLib.file_set_contents(file, text);
        let prefixCalls = 0;
        const calendar = new TrashCalendar(() => {}, {
            cacheDir: `${dir}/cache`,
            readPrefix: async (path, maxBytes) => {
                prefixCalls++;
                assertEqual(maxBytes, MAX_ICS_BYTES);
                const [ok, bytes] = GLib.file_get_contents(path);
                return {
                    text: ok ? new TextDecoder().decode(bytes) : '',
                    truncated: false,
                };
            },
        });
        const widget = {id: 't', options: {ics_file: file}};
        let data = calendar.data(widget);
        for (let i = 0; i < 100 && data === null; i++) {
            await sleep(10);
            data = calendar.data(widget);
        }
        assertEqual(prefixCalls, 1);
        assertEqual(data.events.length, 1);
        assertEqual(data.events[0].uid, 'prefix');
        calendar.destroy();
    });

    it('reuses the on-disk ICS cache across calendar instances', async () => {
        const dir = GLib.dir_make_tmp('widgetry-ics-cache-XXXXXX');
        const file = `${dir}/calendar.ics`;
        GLib.file_set_contents(file, vevent([
            'UID:persist', 'SUMMARY:Trash', 'DTSTART;VALUE=DATE:20260105',
        ]));
        const widget = {id: 't', options: {ics_file: file}};
        const read = async path => {
            try {
                const [ok, bytes] = GLib.file_get_contents(path);
                return ok ? new TextDecoder().decode(bytes) : null;
            } catch (_error) {
                return null;
            }
        };
        let fileReads = 0;
        const first = new TrashCalendar(() => {}, {
            cacheDir: `${dir}/cache`,
            read,
            readPrefix: async path => {
                fileReads++;
                return {text: await read(path), truncated: false};
            },
        });
        let data = first.data(widget);
        for (let i = 0; i < 100 && data === null; i++) {
            await sleep(10);
            data = first.data(widget);
        }
        assertEqual(data.events.length, 1);
        assertEqual(fileReads, 1);
        first.destroy();

        let cacheReads = 0;
        const second = new TrashCalendar(() => {}, {
            cacheDir: `${dir}/cache`,
            read: async path => {
                cacheReads++;
                return read(path);
            },
            readPrefix: async path => {
                fileReads++;
                return {text: await read(path), truncated: false};
            },
        });
        data = second.data(widget);
        for (let i = 0; i < 100 && data === null; i++) {
            await sleep(10);
            data = second.data(widget);
        }
        assertEqual(data.events[0].uid, 'persist');
        assertEqual(cacheReads, 1, 'the cache file is read');
        assertEqual(fileReads, 1, 'the unchanged ICS file is not read again');
        second.destroy();
    });
});

describe('local recurrence privacy', () => {
    it('introduces no network access in the local schedule modules', () => {
        const here = GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]);
        const root = GLib.build_filenamev([here, '..', '..']);
        for (const name of ['records.js', 'countdown.js', 'trash.js']) {
            const [ok, bytes] = GLib.file_get_contents(
                `${root}/gnome-extension/lib/${name}`);
            assert(ok, name);
            const source = new TextDecoder().decode(bytes);
            for (const pattern of [
                /gi:\/\/Soup/, /\bSoup\./, /\bSocketClient\b/, /\bXMLHttpRequest\b/,
                /\bfetch\s*\(/, /\bGio\.Network/,
            ]) {
                assertEqual(pattern.test(source), false,
                    `${name} must not reference ${pattern}`);
            }
        }
    });
});