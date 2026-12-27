// Frozen from the Python parity test (tests/test_gallery.py, retired with
// the Python reference). tests/fixtures/gallery_expected.json holds the
// queries, signal sets, app sets and the JS output they produced.
//
// The fixture only knows the legacy catalog, so the frozen assertions compare
// LEGACY_CATEGORIES/LEGACY_KEYWORDS and search results filtered to the
// fixture's type set. The post-oracle surface (EXTRA_* and the combined
// CATEGORIES/KEYWORDS) is tested separately against config.js/optionspec.js.

import GLib from 'gi://GLib';

import * as gallery from '../../gnome-extension/lib/gallery.js';
import {WIDGET_TYPES} from '../../gnome-extension/lib/optionspec.js';
import {assert, assertEqual, describe, it} from './harness.js';

const here = GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]);
const read = path => new TextDecoder().decode(GLib.file_get_contents(path)[1]);
const fixture = JSON.parse(read(`${here}/../fixtures/gallery_expected.json`));
const expected = fixture.expected;
const legacyTypes = new Set(expected.categories.flatMap(([, , types]) => types));
const legacySearch = query => gallery.search(query).filter(type => legacyTypes.has(type));

describe('gallery (frozen from Python parity)', () => {
    it('keeps legacy categories, keywords, rules and app ids', () => {
        assertEqual(gallery.LEGACY_CATEGORIES, expected.categories);
        assertEqual(gallery.LEGACY_KEYWORDS, expected.keywords);
        assertEqual(gallery.RULES, expected.rules);
        assertEqual([gallery.CALENDAR_APPS, gallery.MEDIA_APPS, gallery.PHOTO_SUFFIXES], expected.apps);
        assertEqual(gallery.MAX_SUGGESTIONS, expected.max);
    });

    it('searches every frozen query within the legacy type set', () => {
        assertEqual(fixture.queries.map(legacySearch), expected.search);
    });

    it('suggests for every frozen signal set', () => {
        assertEqual(fixture.signalSets.map(([signals, existing]) => gallery.suggest(signals, existing)),
            expected.suggest);
    });

    it('derives signals for every frozen app set', () => {
        assertEqual(fixture.appSets.map(([apps, facts]) => [...gallery.signalsFrom(apps, facts)].sort()),
            expected.signals);
    });
});

describe('gallery (combined post-oracle catalog)', () => {
    it('composes CATEGORIES and KEYWORDS from legacy and extra entries', () => {
        assertEqual(gallery.CATEGORIES,
            gallery.mergeCategories(gallery.LEGACY_CATEGORIES, gallery.EXTRA_CATEGORIES));
        assertEqual(gallery.KEYWORDS, {...gallery.LEGACY_KEYWORDS, ...gallery.EXTRA_KEYWORDS});
        const ids = gallery.CATEGORIES.map(([id]) => id);
        assertEqual(new Set(ids).size, ids.length, 'duplicate category ids');
        for (const [id, label, types] of gallery.CATEGORIES) {
            assert(typeof id === 'string' && id.length > 0, 'empty category id');
            assert(typeof label === 'string' && label.length > 0, `${id}: empty label`);
            assert(Array.isArray(types), `${id}: types is not a list`);
        }
    });

    it('merges extra entries by id without mutating either input', () => {
        const base = [['one', 'One', ['clock']], ['two', 'Two', ['cpu']]];
        const extra = [
            ['two', 'Ignored label', ['memory', 'cpu']],
            ['three', 'Three', ['note']],
            ['three', 'Also ignored', ['fact', 'note']],
        ];
        const baseBefore = JSON.parse(JSON.stringify(base));
        const extraBefore = JSON.parse(JSON.stringify(extra));
        const merged = gallery.mergeCategories(base, extra);
        assertEqual(merged, [
            ['one', 'One', ['clock']],
            // Existing ids append new types once; the base label wins.
            ['two', 'Two', ['cpu', 'memory']],
            // A new id adds one group and later entries append to it.
            ['three', 'Three', ['note', 'fact']],
        ]);
        assertEqual(base, baseBefore, 'mergeCategories mutated its base');
        assertEqual(extra, extraBefore, 'mergeCategories mutated its extra');
        const copy = gallery.mergeCategories(base, []);
        assertEqual(copy, base);
        assert(copy !== base && copy[0] !== base[0] && copy[0][2] !== base[0][2],
            'mergeCategories did not copy the base entries');
    });

    it('places every catalog type exactly once with a category label', () => {
        const catalog = Object.keys(WIDGET_TYPES);
        const placed = gallery.CATEGORIES.flatMap(([, , types]) => types);
        assertEqual(placed.length, new Set(placed).size, 'a type appears in two categories');
        assertEqual(new Set(placed), new Set(catalog));
        for (const type of catalog) {
            const category = gallery.CATEGORIES.find(([id]) => id === gallery.categoryOf(type));
            assert(category, `${type}: categoryOf() names an unknown category`);
            assert(category[1].length > 0, `${type}: no category label`);
            assert(gallery.matches(type, ''), `${type}: empty query does not match`);
        }
    });

    it('resolves category labels from the combined source when searching', () => {
        // matches() looks up the label through CATEGORIES, so this fails if the
        // combined source and the label lookup ever diverge.
        for (const [, label, types] of gallery.CATEGORIES)
            assertEqual(gallery.search(label), types, `category search: ${label}`);
    });

    it('returns every catalog type exactly once from empty search', () => {
        const all = gallery.search('');
        assertEqual(all.length, Object.keys(WIDGET_TYPES).length);
        assertEqual(new Set(all), new Set(Object.keys(WIDGET_TYPES)));
    });

    it('keeps extra types out of the legacy exports', () => {
        const extraTypes = gallery.EXTRA_CATEGORIES.flatMap(([, , types]) => types);
        assertEqual(extraTypes.length, new Set(extraTypes).size,
            'a type appears twice in EXTRA_CATEGORIES');
        for (const type of extraTypes)
            assert(!legacyTypes.has(type), `${type} is in both the legacy and extra catalogs`);
    });
});
