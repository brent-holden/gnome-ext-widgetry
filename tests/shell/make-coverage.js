// Deterministic generator for the shell harness's coverage configs.
//
//   gjs -m tests/shell/make-coverage.js <coverage-manifest.json> <output-dir>
//   gjs -m tests/shell/make-coverage.js <coverage-manifest.json> --check <dir>
//
// Every generated file listed in the manifest gets one widget per listed type,
// with the catalog defaults, a stable id, and a cell in a fixed grid. The grid
// keeps cards inside the headless 1280x800 work area and stops coverage
// screenshots from being a pile of widgets at the default x/y. --check fails
// when a committed generated file is stale.

import GLib from 'gi://GLib';
import System from 'system';

import {WIDGET_DEFAULTS} from '../../gnome-extension/lib/config.js';

const COLUMNS = 4;
const CELL_WIDTH = 300;
const CELL_HEIGHT = 240;
const MARGIN = 16;
const CARD_WIDTH = 250;

function readText(path) {
    const [ok, bytes] = GLib.file_get_contents(path);
    if (!ok)
        throw new Error(`could not read ${path}`);
    return new TextDecoder().decode(bytes);
}

function copy(value) {
    return JSON.parse(JSON.stringify(value));
}

// The generated config for one manifest entry. `types` is the manifest's
// exact list, so a type repeated there gets a repeated (but uniquely id'd)
// widget.
export function coverageConfig(manifest, appearance, file) {
    const types = manifest.configs[file];
    if (!Array.isArray(types))
        throw new Error(`${file} is not listed in the manifest configs`);
    const used = new Map();
    const widgets = types.map((type, index) => {
        const defaults = WIDGET_DEFAULTS[type];
        if (!defaults)
            throw new Error(`${file}: unknown widget type ${type}`);
        const seen = used.get(type) ?? 0;
        used.set(type, seen + 1);
        return {
            id: seen === 0 ? `cov-${type}` : `cov-${type}-${seen + 1}`,
            type,
            title: defaults.title,
            monitor: 0,
            anchor: 'top-left',
            x: MARGIN + index % COLUMNS * CELL_WIDTH,
            y: MARGIN + Math.floor(index / COLUMNS) * CELL_HEIGHT,
            width: CARD_WIDTH,
            refresh: defaults.refresh,
            enabled: true,
            options: copy(defaults.options),
        };
    });
    return {
        schema_version: 1,
        appearance: copy(appearance),
        widgets,
    };
}

const args = [...ARGV];
const checkAt = args.indexOf('--check');
const check = checkAt !== -1;
if (check)
    args.splice(checkAt, 1);
const [manifestPath, directory] = args;
if (!manifestPath || !directory) {
    printerr('usage: make-coverage.js <coverage-manifest.json> [--check] <dir>');
    System.exit(2);
}

try {
    const manifest = JSON.parse(readText(manifestPath));
    const base = GLib.path_get_dirname(manifestPath);
    const main = JSON.parse(readText(GLib.build_filenamev([base, 'config.json'])));
    const generated = manifest.generated ?? [];
    let failed = false;
    for (const file of generated) {
        const text = `${JSON.stringify(coverageConfig(manifest, main.appearance, file), null, 1)}\n`;
        const path = GLib.build_filenamev([directory, file]);
        if (check) {
            let current = null;
            try {
                current = readText(path);
            } catch (_error) {
                // reported below
            }
            if (current !== text) {
                printerr(`${file}: stale; regenerate with tests/shell/make-coverage.js`);
                failed = true;
            }
        } else {
            GLib.mkdir_with_parents(directory, 0o755);
            GLib.file_set_contents(path, text);
            print(file);
        }
    }
    if (check && !failed)
        print('coverage configs up to date');
    System.exit(failed ? 1 : 0);
} catch (error) {
    printerr(`make-coverage: ${error}\n${error.stack}`);
    System.exit(1);
}