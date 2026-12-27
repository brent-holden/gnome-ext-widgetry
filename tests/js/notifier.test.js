// Focused phase-4a coverage: opt-in notification baselines, per-widget
// settings, dedupe, persistence, cooldown, and state privacy.
import GLib from 'gi://GLib';

import {observeAlerts, parseAlerts} from '../../gnome-extension/lib/alerts.js';
import {
    Notifier, memoryStore, normalizeState,
} from '../../gnome-extension/lib/notifier.js';
import {assert, assertEqual, describe, it} from './harness.js';

const NOW = Date.parse('2026-12-27T12:00:00Z') / 1000;
const POINT = {location: 'Example', latitude: 42.36, longitude: -71.06};

const read = name => {
    const [, bytes] = GLib.file_get_contents(`tests/fixtures/services/alerts/${name}`);
    return bytes;
};
const parseFixture = name => parseAlerts(read(name), NOW);

const widget = (id, notify, notify_severity) => ({
    id,
    options: {...POINT, notify, notify_severity},
});

function setup(overrides = {}) {
    const shown = [];
    const store = memoryStore();
    let clock = NOW;
    const notifier = new Notifier({
        notify: (title, body) => shown.push({title, body}),
        load: store.load,
        save: store.save,
        now: () => clock,
        ...overrides,
    });
    return {shown, store, notifier, at: value => { clock = value; }};
}

const freshSevere = {
    id: 'fresh-warning', identifier: 'fresh-warning',
    url: 'https://api.weather.gov/alerts/fresh-warning',
    event: 'Severe Thunderstorm Warning', area: 'Other County',
    severity: 'Severe', urgency: 'Immediate', certainty: 'Observed',
    headline: 'New severe warning', description: 'A new storm.',
    instruction: 'Move indoors.', messageType: 'Alert', status: 'Actual',
    sent: NOW, effective: NOW, onset: null, expires: NOW + 3600, ends: null,
    sender: 'NWS Example', references: [],
};

describe('Notifier baselines and dedupe', () => {
    it('baselines the first sync, then notifies only for new keys once', async () => {
        const {shown, store, notifier} = setup();
        const warning = parseFixture('warning.json')[0];
        const watch = parseFixture('watch.json')[0];
        const options = {
            key: alert => alert.id,
            enabled: true,
            message: alert => ({title: alert.event, body: alert.severity}),
        };
        assertEqual(await notifier.sync('scope', [warning], options), []);
        assertEqual(await notifier.sync('scope', [warning], options), []);
        assertEqual(shown, []);
        assertEqual(store.state.scopes.scope, NOW);

        assertEqual(await notifier.sync('scope', [warning, watch], options),
            ['urn:oid:2.49.0.1.840.0.example.watch']);
        assertEqual(shown.map(item => item.title), ['Winter Storm Watch']);
        assertEqual(await notifier.sync('scope', [warning, watch], options), []);
        assertEqual(shown.length, 1);
        notifier.destroy();
    });

    it('uses the item id for dedupe and persists notified state', async () => {
        const first = setup();
        const warning = parseFixture('warning.json')[0];
        const options = {
            key: alert => alert.id,
            enabled: true,
            message: alert => ({title: alert.event, body: 'body'}),
        };
        await first.notifier.sync('scope', [], options);
        await first.notifier.sync('scope', [warning], options);
        assertEqual(first.shown.length, 1);
        await first.notifier.flush();
        first.notifier.destroy();

        // A new Notifier over the same store must not announce it again.
        const secondShown = [];
        const second = new Notifier({
            notify: (title, body) => secondShown.push({title, body}),
            load: first.store.load,
            save: first.store.save,
            now: () => NOW,
        });
        assertEqual(await second.sync('scope', [warning], options), []);
        assertEqual(secondShown, []);
        second.destroy();
    });

    it('keeps opt-out scopes silent and does not replay them on opt-in', async () => {
        const {shown, notifier} = setup();
        const warning = parseFixture('warning.json')[0];
        const watch = parseFixture('watch.json')[0];
        const off = widget('alerts-off', false, 'severe');
        const on = widget('alerts-off', true, 'severe');

        await observeAlerts(notifier, off, [warning]);
        await observeAlerts(notifier, off, [warning, watch]);
        assertEqual(shown, []);

        // The watch was already seen while disabled, so enabling does not
        // produce a retroactive notification for it.
        await observeAlerts(notifier, on, [warning, watch]);
        assertEqual(shown, []);

        await observeAlerts(notifier, on, [warning, watch, freshSevere]);
        assertEqual(shown.map(item => item.title), ['Severe Thunderstorm Warning']);
        await observeAlerts(notifier, on, [warning, watch, freshSevere]);
        assertEqual(shown.length, 1);
        notifier.destroy();
    });

    it('gives every widget its own baseline and threshold at the same point', async () => {
        const {shown, store, notifier} = setup();
        const warning = parseFixture('warning.json')[0];
        const watch = parseFixture('watch.json')[0];
        const optedOut = widget('alerts-a', false, 'severe');
        const severe = widget('alerts-b', true, 'severe');
        const moderate = widget('alerts-c', true, 'moderate');

        for (const target of [optedOut, severe, moderate])
            await observeAlerts(notifier, target, [warning]);
        assertEqual(shown, [], 'all first syncs are silent baselines');
        assertEqual(Object.keys(store.state.scopes).length, 3);

        for (const target of [optedOut, severe, moderate])
            await observeAlerts(notifier, target, [warning, watch]);
        assertEqual(shown.map(item => item.title), ['Winter Storm Watch']);

        for (const target of [optedOut, severe, moderate])
            await observeAlerts(notifier, target, [warning, watch, freshSevere]);
        assertEqual(shown.map(item => item.title), [
            'Winter Storm Watch',
            'Severe Thunderstorm Warning',
            'Severe Thunderstorm Warning',
        ]);

        const count = shown.length;
        for (const target of [optedOut, severe, moderate])
            await observeAlerts(notifier, target, [warning, watch, freshSevere]);
        assertEqual(shown.length, count, 'no same-point duplicates');
        notifier.destroy();
    });

    it('notifies each opted-in widget independently even with identical settings', async () => {
        const {shown, store, notifier} = setup();
        const warning = parseFixture('warning.json')[0];
        const first = widget('alerts-a', true, 'severe');
        const second = widget('alerts-b', true, 'severe');

        await observeAlerts(notifier, first, [warning]);
        await observeAlerts(notifier, second, [warning]);
        assertEqual(shown, []);
        assertEqual(Object.keys(store.state.scopes).length, 2);

        await observeAlerts(notifier, first, [warning, freshSevere]);
        await observeAlerts(notifier, second, [warning, freshSevere]);
        // Both widgets opted in at the same threshold, so each must announce
        // the new alert. Regression: entries used to be global by alert key,
        // so the second widget's observation was swallowed by the first's.
        assertEqual(shown.map(item => item.title), [
            'Severe Thunderstorm Warning',
            'Severe Thunderstorm Warning',
        ]);
        notifier.destroy();
    });

    it('scopes baselines by widget and point, not by alert text', async () => {
        const {store, notifier} = setup();
        const warning = parseFixture('warning.json')[0];
        const sameIdOtherPoint = {
            id: 'alerts-a',
            options: {latitude: 40.7128, longitude: -74.006, notify: true, notify_severity: 'severe'},
        };
        await observeAlerts(notifier, widget('alerts-a', true, 'severe'), [warning]);
        await observeAlerts(notifier, sameIdOtherPoint, [warning]);
        assertEqual(Object.keys(store.state.scopes).length, 2);
        for (const scope of Object.keys(store.state.scopes)) {
            assert(scope.startsWith('alerts:alerts-a:'), scope);
            assertEqual(scope.includes('42.3600'), false);
            assertEqual(scope.includes('-71.0600'), false);
        }
        notifier.destroy();
    });

    it('stores only opaque hashes, never coordinates or alert text', async () => {
        const {store, notifier} = setup();
        const warning = parseFixture('warning.json')[0];
        await observeAlerts(notifier, widget('alerts-a', true, 'severe'), [warning]);
        await observeAlerts(notifier, widget('alerts-a', true, 'severe'),
            [warning, freshSevere]);
        await notifier.flush();
        const serialized = JSON.stringify(store.state);
        for (const forbidden of [
            'Tornado Warning', 'Severe Thunderstorm Warning', 'Example County',
            'Other County', 'TAKE COVER NOW', '42.3600', '-71.0600',
        ]) {
            assertEqual(serialized.includes(forbidden), false, forbidden);
        }
        for (const key of Object.keys(store.state.entries))
            assert(/^nws:[0-9a-f]{64}$/.test(key), key);
        notifier.destroy();
    });
});

describe('Notifier write elision', () => {
    it('saves only when sync actually changes state', async () => {
        const store = memoryStore();
        let saves = 0;
        let clock = NOW;
        const notifier = new Notifier({
            notify: () => {},
            load: store.load,
            save: state => { saves++; store.save(state); },
            now: () => clock,
        });
        const options = {key: item => item, enabled: false};
        await notifier.sync('scope', [], options);
        assertEqual(saves, 1, 'baseline is persisted');
        await notifier.sync('scope', [], options);
        assertEqual(saves, 1, 'empty poll does not write');
        clock += 10;
        await notifier.sync('scope', [], options);
        assertEqual(saves, 1, 'time alone does not write');
        await notifier.sync('scope', ['a'], options);
        assertEqual(saves, 2, 'a new item is persisted');
        await notifier.sync('scope', ['a'], options);
        assertEqual(saves, 2, 'an unchanged item does not write');
        clock += 86400;
        await notifier.sync('scope', ['a'], options);
        assertEqual(saves, 3, 'seen refresh is rate-limited, not per-poll');
        notifier.destroy();
    });
});

describe('Notifier cooldown and state handling', () => {
    it('applies the per-key cooldown and allows a later reminder', async () => {
        const {shown, notifier, at} = setup({cooldown: 100});
        assertEqual(await notifier.notify('key', 'Title', 'Body'), true);
        assertEqual(await notifier.notify('key', 'Title', 'Body'), false);
        at(NOW + 99);
        assertEqual(await notifier.notify('key', 'Title', 'Body'), false);
        at(NOW + 100);
        assertEqual(await notifier.notify('key', 'Title', 'Body'), true);
        assertEqual(shown.map(item => item.title), ['Title', 'Title']);
        notifier.destroy();
    });

    it('accepts a message object and keeps notification failures harmless', async () => {
        const store = memoryStore();
        const notifier = new Notifier({
            notify: () => { throw new Error('shell unavailable'); },
            load: store.load,
            save: store.save,
            now: () => NOW,
        });
        assertEqual(await notifier.notify({key: 'k', title: 'T', body: 'B'}), true);
        assertEqual(store.state.entries.k.notified, NOW);
        notifier.destroy();
        // Once destroyed the callback is suppressed, but state still records it.
        assertEqual(await notifier.notify('k2', 'T', 'B', {at: NOW + 10}), true);
        assertEqual(store.state.entries.k2.notified, NOW + 10);
    });

    it('normalizes legacy and malformed state safely', () => {
        const legacy = normalizeState({entries: {old: 12}, scopes: {scope: 10}});
        assertEqual(legacy.entries.old, {seen: 12, notified: 12});
        assertEqual(legacy.scopes.scope, 10);
        const malformed = normalizeState({
            entries: {bad: 'no', noSeen: {}, ok: {seen: 5, notified: null}},
            scopes: {bad: 'no', good: 7},
        });
        assertEqual(malformed.entries, {ok: {seen: 5, notified: null}});
        assertEqual(malformed.scopes, {good: 7});
        assertEqual(normalizeState(null), {version: 1, entries: {}, scopes: {}});
    });

    it('bounds persisted entries and scopes', async () => {
        const {store, notifier} = setup({maxEntries: 2});
        const alerts = Array.from({length: 5}, (_, index) => ({
            ...freshSevere,
            id: `alert-${index}`,
            event: `Event ${index}`,
            area: `Area ${index}`,
            effective: NOW + index,
        }));
        await observeAlerts(notifier, widget('alerts-a', false, 'severe'), alerts);
        assertEqual(Object.keys(store.state.entries).length <= 2, true);
        notifier.destroy();
    });
});