// Fixed-clock countdown coverage: leap years, archiving, DST elapsed time,
// malformed-record warnings, and notification dedupe.
import GLib from 'gi://GLib';

import {normalizeConfig} from '../../gnome-extension/lib/config.js';
import {
    archivedEvents, countdownModel, countdownState, eventOccurrence,
    formatRemaining, hasNotifyingEvents, nextOccurrence, observeCountdown,
    parseEventRecord,
} from '../../gnome-extension/lib/countdown.js';
import {Notifier, memoryStore} from '../../gnome-extension/lib/notifier.js';
import {assert, assertEqual, describe, it} from './harness.js';

const NOW = new Date(2026, 11, 27, 12, 0, 0);
const NOW_S = NOW.getTime() / 1000;

function localDateKey(date) {
    const pad = value => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function firstDstTransition() {
    for (let day = 0; day < 364; day++) {
        const before = new Date(2026, 0, 1 + day, 9, 0, 0);
        const after = new Date(2026, 0, 2 + day, 9, 0, 0);
        if (before.getTimezoneOffset() !== after.getTimezoneOffset())
            return {before, after};
    }
    return null;
}

describe('countdown date math', () => {
    it('skips yearly Feb 29 in non-leap years', () => {
        const event = parseEventRecord(
            '{"title":"Leap","date":"2024-02-29","time":"09:00","yearly":true}');
        assertEqual(eventOccurrence(event, 2024).date, '2024-02-29');
        assertEqual(eventOccurrence(event, 2025), null);
        assertEqual(eventOccurrence(event, 2028).date, '2028-02-29');
        const next = nextOccurrence(event, new Date(2026, 0, 1).getTime() / 1000);
        assertEqual([next.year, next.month, next.day], [2028, 2, 29]);
        const onLeapDay = nextOccurrence(event, new Date(2028, 1, 29, 8).getTime() / 1000);
        assertEqual([onLeapDay.date, onLeapDay.isToday], ['2028-02-29', true]);
        const after = nextOccurrence(event, new Date(2028, 2, 1).getTime() / 1000);
        assertEqual([after.year, after.month, after.day], [2032, 2, 29]);
    });

    it('keeps a one-shot event through its day and archives it after midnight', () => {
        const event = parseEventRecord(
            '{"title":"Once","date":"2026-12-25","time":"09:00"}');
        const today = nextOccurrence(event, new Date(2026, 11, 25, 23, 0).getTime() / 1000);
        assertEqual(today.isToday, true);
        assertEqual(nextOccurrence(event, new Date(2026, 11, 26, 0, 1).getTime() / 1000), null);
    });

    it('uses elapsed hours across a local DST transition', () => {
        const transition = firstDstTransition();
        if (!transition) {
            // UTC and other zones without DST still exercise the 24-hour path.
            const event = parseEventRecord(
                '{"title":"Day","date":"2026-06-02","time":"09:00"}');
            const occurrence = nextOccurrence(event, new Date(2026, 5, 1, 9).getTime() / 1000);
            assertEqual(Math.round((occurrence.at - new Date(2026, 5, 1, 9).getTime() / 1000) / 3600),
                24);
            return;
        }
        const {before, after} = transition;
        const event = parseEventRecord(JSON.stringify({
            title: 'DST', date: localDateKey(after), time: '09:00',
        }));
        const occurrence = nextOccurrence(event, before.getTime() / 1000);
        const expected = 24 - (before.getTimezoneOffset() - after.getTimezoneOffset()) / 60;
        assertEqual(Math.round((occurrence.at - before.getTime() / 1000) / 3600), expected);
        assertEqual(formatRemaining(23 * 3600), '23 h');
        assertEqual(formatRemaining(25 * 3600), '1 d 1 h');
    });
});

describe('countdown models and notifications', () => {
    it('warns about malformed event lines instead of hiding them', () => {
        const config = {
            schema_version: 1,
            widgets: [{
                id: 'c', type: 'countdown',
                options: {events: ['{"title":"Ok","date":"2026-12-31"}', 'bad']},
            }],
        };
        const options = normalizeConfig(config).widgets[0].options;
        const model = countdownModel(options, NOW, '24h');
        assert(model.rows.some(row => row.label === 'Check event lines'),
            'partial schedule shows a warning row');
        assert(model.rows.some(row => row.label === 'Ok'), 'valid event remains');

        const onlyBad = normalizeConfig({
            schema_version: 1,
            widgets: [{
                id: 'c2', type: 'countdown', options: {events: ['bad']},
            }],
        }).widgets[0].options;
        assertEqual(countdownModel(onlyBad, NOW, '24h').empty,
            'Check the event lines in Widgetry');
        const direct = countdownModel({events: ['bad']}, NOW, '24h');
        assert(direct.rows.some(row => row.label === 'Check event lines'));
        assertEqual(direct.empty, 'Check the event lines in Widgetry');
    });

    it('archives one-shot events after their local day and keeps yearly events', () => {
        const events = [
            '{"title":"Past","date":"2026-12-25","time":"09:00"}',
            '{"title":"Future","date":"2026-12-31","time":"09:00"}',
            '{"title":"Yearly","date":"2020-07-04","time":"10:00","yearly":true}',
        ];
        const state = countdownState(events, NOW_S);
        assertEqual(state.archived.map(event => event.title), ['Past']);
        assertEqual(state.upcoming.map(item => item.event.title), ['Future', 'Yearly']);
        assertEqual(archivedEvents(events.slice(1), NOW_S), []);
        assertEqual(countdownModel({events: [events[0]]}, NOW, '24h').empty,
            'No upcoming events');
        assertEqual(countdownModel({events: []}, NOW, '24h').empty,
            'Add an important date in Widgetry');
    });

    it('does no work for events without the notify flag', async () => {
        const store = memoryStore();
        let saves = 0;
        const notifier = new Notifier({
            notify: () => {}, load: store.load,
            save: state => { saves++; store.save(state); }, now: () => NOW_S,
        });
        const widget = {
            id: 'c',
            options: {events: ['{"title":"Silent","date":"2026-12-31","time":"09:00"}']},
        };
        assertEqual(hasNotifyingEvents(widget.options.events), false);
        assertEqual(await observeCountdown(notifier, widget, NOW), []);
        assertEqual(saves, 0);
        notifier.destroy();
    });

    it('baselines, then notifies once per event occurrence', async () => {
        const store = memoryStore();
        const shown = [];
        let saves = 0;
        let clock = new Date(2026, 11, 31, 8, 0).getTime() / 1000;
        const notifier = new Notifier({
            notify: (title, body) => shown.push({title, body}),
            load: store.load,
            save: state => { saves++; store.save(state); },
            now: () => clock,
        });
        const widget = {
            id: 'c',
            options: {
                events: ['{"title":"New Year","date":"2026-12-31","time":"09:00","notify":true}'],
            },
        };
        assertEqual(hasNotifyingEvents(widget.options.events), true);
        await observeCountdown(notifier, widget, new Date(2026, 11, 31, 8, 0));
        assertEqual(shown.length, 0, 'first sync is a baseline');
        const baselineSaves = saves;
        clock = new Date(2026, 11, 31, 9, 30).getTime() / 1000;
        await observeCountdown(notifier, widget, new Date(2026, 11, 31, 9, 30));
        assertEqual(shown.map(item => item.title), ['New Year']);
        const notifiedSaves = saves;
        await observeCountdown(notifier, widget, new Date(2026, 11, 31, 10, 0));
        assertEqual(shown.length, 1, 'no duplicate notification');
        assert(saves >= baselineSaves && saves >= notifiedSaves);
        notifier.destroy();
    });

    it('dedupes yearly notifications per occurrence date', async () => {
        const store = memoryStore();
        const shown = [];
        let clock = new Date(2026, 11, 31, 8, 0).getTime() / 1000;
        const notifier = new Notifier({
            notify: (title, body) => shown.push({title, body}),
            load: store.load, save: store.save, now: () => clock,
        });
        const widget = {
            id: 'c',
            options: {
                events: ['{"title":"Annual","date":"2026-12-31","time":"09:00",' +
                    '"yearly":true,"notify":true}'],
            },
        };
        await observeCountdown(notifier, widget, new Date(2026, 11, 31, 8, 0));
        clock = new Date(2026, 11, 31, 9, 30).getTime() / 1000;
        await observeCountdown(notifier, widget, new Date(2026, 11, 31, 9, 30));
        assertEqual(shown.map(item => item.title), ['Annual']);
        clock = new Date(2027, 11, 31, 9, 30).getTime() / 1000;
        await observeCountdown(notifier, widget, new Date(2027, 11, 31, 9, 30));
        assertEqual(shown.length, 2, 'next year is a new occurrence key');
        await observeCountdown(notifier, widget, new Date(2027, 11, 31, 10, 0));
        assertEqual(shown.length, 2, 'the same occurrence is not repeated');
        notifier.destroy();
    });
});