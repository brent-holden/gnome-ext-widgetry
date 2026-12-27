// Shell-harness configuration coverage (tests/shell/*.json).
//
// coverage-manifest.json is the single source of truth: every config file and
// its exact type list, the coverage files whose union must equal config.js
// WIDGET_TYPES, the generated files written by make-coverage.js, and the
// allowed model layouts for every catalog type. The checks derive the target
// from the catalog, so adding a type cannot silently escape the harness.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {MAX_WIDGETS, WIDGET_DEFAULTS, WIDGET_TYPES, validateConfig} from '../../gnome-extension/lib/config.js';
import {assert, assertEqual, describe, it} from './harness.js';

const here = GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]);
const shellDir = `${here}/../shell`;
const read = name => JSON.parse(new TextDecoder().decode(
    GLib.file_get_contents(`${shellDir}/${name}`)[1]));
const typesOf = config => config.widgets.map(widget => widget.type);
const sorted = values => [...values].sort();

const manifest = read('coverage-manifest.json');
const main = read('config.json');
const extra = read('extra-config.json');
const contract = read('../fixtures/model_contract.json');
const coverage = manifest.coverage;
const generated = manifest.generated ?? [];
const zoneExists = name => GLib.TimeZone.new_identifier(name) !== null;

// Every config file in tests/shell, excluding the manifest itself.
const jsonFiles = [];
const dir = Gio.File.new_for_path(shellDir);
const enumerator = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
for (let info = enumerator.next_file(null); info; info = enumerator.next_file(null)) {
    const name = info.get_name();
    if (name.endsWith('.json') && name !== 'coverage-manifest.json')
        jsonFiles.push(name);
}

describe('shell coverage manifest', () => {
    it('lists every shell config file and its exact type list', () => {
        assertEqual(sorted(Object.keys(manifest.configs)), sorted(jsonFiles));
        for (const file of jsonFiles) {
            assert(Array.isArray(manifest.configs[file]), `${file}: no type list`);
            assertEqual(typesOf(read(file)), manifest.configs[file], `${file} type list`);
        }
    });

    it('names only existing configs as coverage and generated', () => {
        assert(Array.isArray(coverage) && coverage.length > 0, 'no coverage configs');
        for (const file of coverage)
            assert(Object.hasOwn(manifest.configs, file), `${file}: not in configs`);
        for (const file of generated) {
            assert(Object.hasOwn(manifest.configs, file), `${file}: not in configs`);
            assert(coverage.includes(file), `${file}: generated but not a coverage config`);
        }
    });

    it('defines a non-empty allowed layout list for every catalog type', () => {
        assertEqual(sorted(Object.keys(manifest.layouts)), sorted(WIDGET_TYPES));
        for (const type of WIDGET_TYPES) {
            const layouts = manifest.layouts[type];
            assert(Array.isArray(layouts) && layouts.length > 0, `${type}: no layouts`);
            assert(layouts.every(layout => typeof layout === 'string' && layout.length > 0),
                `${type}: empty layout entry`);
        }
    });

    it('covers the derived catalog with the coverage configs', () => {
        const covered = coverage.flatMap(file => manifest.configs[file]);
        assertEqual(new Set(covered), new Set(WIDGET_TYPES));
        for (const file of coverage) {
            const config = read(file);
            assert(config.widgets.length <= MAX_WIDGETS,
                `${file} has ${config.widgets.length} widgets`);
        }
    });

    it('uses unique ids within and across the coverage configs', () => {
        const ids = coverage.flatMap(file => read(file).widgets.map(widget => widget.id));
        assertEqual(new Set(ids).size, ids.length);
    });

    it('gives every generated type exactly one entry in its coverage file', () => {
        for (const file of generated) {
            const types = manifest.configs[file];
            assertEqual(types.length, new Set(types).size, `${file} repeats a type`);
            assertEqual(typesOf(read(file)), types, `${file} is stale`);
        }
    });

    it('writes deterministic generated configs from defaults and a fixed grid', () => {
        for (const file of generated) {
            const config = read(file);
            const types = manifest.configs[file];
            assertEqual(config.schema_version, 1, `${file} schema`);
            assertEqual(config.appearance, main.appearance, `${file} appearance`);
            assertEqual(config.widgets.map(widget => widget.id),
                types.map(type => `cov-${type}`), `${file} ids`);
            config.widgets.forEach((widget, index) => {
                const type = types[index];
                const defaults = WIDGET_DEFAULTS[type];
                assert(defaults, `${file}: unknown type ${type}`);
                assertEqual(widget.type, type, `${file}[${index}] type`);
                assertEqual(widget.title, defaults.title, `${file}[${index}] title`);
                assertEqual(widget.monitor, 0, `${file}[${index}] monitor`);
                assertEqual(widget.anchor, 'top-left', `${file}[${index}] anchor`);
                assertEqual(widget.x, 16 + index % 4 * 300, `${file}[${index}] x`);
                assertEqual(widget.y, 16 + Math.floor(index / 4) * 240,
                    `${file}[${index}] y`);
                assertEqual(widget.width, 250, `${file}[${index}] width`);
                assertEqual(widget.refresh, defaults.refresh, `${file}[${index}] refresh`);
                assertEqual(widget.enabled, true, `${file}[${index}] enabled`);
                assertEqual(widget.options, defaults.options, `${file}[${index}] options`);
            });
        }
    });

    it('uses renderer-known layout names in the expected-layout map', () => {
        const known = new Set(Object.keys(contract.layouts));
        for (const [type, layouts] of Object.entries(manifest.layouts)) {
            for (const layout of layouts)
                assert(known.has(layout), `${type}: unknown layout ${layout}`);
        }
    });

    it('validates every config strictly and within the widget cap', () => {
        for (const file of jsonFiles) {
            const config = read(file);
            assert(config.widgets.length <= MAX_WIDGETS,
                `${file} has ${config.widgets.length} widgets`);
            const ids = config.widgets.map(widget => widget.id);
            assertEqual(new Set(ids).size, ids.length, `${file} repeats an id`);
            const result = validateConfig(config, zoneExists);
            assert(result.ok, `${file}: ${result.error}`);
        }
    });

    it('keeps the legacy main/extra split at 39 distinct types', () => {
        assert(main.widgets.length <= MAX_WIDGETS, `main config has ${main.widgets.length} widgets`);
        assert(extra.widgets.length <= MAX_WIDGETS, `extra config has ${extra.widgets.length} widgets`);
        assertEqual([main.widgets.length, extra.widgets.length], [39, 3]);
        const mainTypes = new Set(typesOf(main));
        const extraTypes = new Set(typesOf(extra));
        assertEqual(mainTypes.size, 36);
        assertEqual(new Set([...mainTypes, ...extraTypes]).size, 39);
    });

    it('covers the nine legacy-only types in legacy-coverage.json', () => {
        const legacyOnly = ['air_quality', 'home_assistant', 'iss', 'packages', 'radar',
            'rss', 'sports', 'stargazing', 'uptime'];
        assertEqual(new Set(manifest.configs['legacy-coverage.json']), new Set(legacyOnly));
        const mainExtra = new Set([...typesOf(main), ...typesOf(extra)]);
        for (const type of legacyOnly)
            assert(!mainExtra.has(type), `${type} is already in main/extra`);
    });

    it('keeps the three supplemental types exactly once and out of main', () => {
        const expected = {
            'h-pihole': 'pihole',
            'h-server-status': 'server_status',
            'h-syncthing': 'syncthing',
        };
        assertEqual(
            Object.fromEntries(extra.widgets.map(widget => [widget.id, widget.type])),
            expected);
        const mainTypes = new Set(typesOf(main));
        for (const type of Object.values(expected))
            assert(!mainTypes.has(type), `${type} is still in the main config`);
    });

    it('defines a turnable three-member demo stack in the leader slot', () => {
        const members = main.widgets.filter(widget => widget.stack === 'demo');
        assertEqual(members.map(widget => widget.id), ['h-stack-a', 'h-stack-b', 'h-stack-c']);
        for (const member of members) {
            assertEqual(member.type, 'note');
            assertEqual(member.stack_rotate, 5);
            assert(member.enabled !== false, `${member.id} is disabled`);
            for (const key of ['monitor', 'anchor', 'x', 'y', 'width'])
                assertEqual(member[key], members[0][key], `${member.id} ${key}`);
        }
    });

    it('leaves exactly one non-stack note in the main config', () => {
        const notes = main.widgets.filter(widget => widget.type === 'note' && !widget.stack);
        assertEqual(notes.map(widget => widget.id), ['h-note']);
    });
});