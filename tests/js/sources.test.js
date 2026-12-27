// Frozen from the Python parity test (tests/test_sources.py, retired with
// the Python reference). tests/fixtures/sources_expected.json holds the call
// list and the JS output it produced; regenerate it only by re-running the
// same calls against lib/sources.js, never by hand.

import GLib from 'gi://GLib';

import * as sources from '../../gnome-extension/lib/sources.js';
import {assert, assertEqual, describe, it} from './harness.js';

const here = GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]);
const fixtures = `${here}/../fixtures`;
const read = path => new TextDecoder().decode(GLib.file_get_contents(path)[1]);
const expected = JSON.parse(read(`${fixtures}/sources_expected.json`));

// Same argument assembly as tests/source_parse.js used for the capture.
function run(call) {
    const args = [...call.args];
    if (call.fn === 'parseSyncthingConnections')
        args.unshift(read(`${fixtures}/sources/syncthing-connections.json`));
    else if (call.file)
        args.push(read(`${fixtures}/sources/${call.file}`));
    const value = sources[call.fn](...args);
    // The capture went through JSON.stringify, which drops undefined keys and
    // turns a top-level undefined into null.
    return JSON.parse(JSON.stringify(value === undefined ? null : value));
}

describe('sources (frozen from Python parity)', () => {
    it('keeps the whole frozen call list', () => {
        assertEqual(expected.calls.length, 93);
        assertEqual(expected.results.length, expected.calls.length);
    });

    expected.calls.forEach((call, index) => {
        const input = call.file ?? JSON.stringify(call.args);
        it(`${call.fn} ${input}`, () => {
            assert(typeof sources[call.fn] === 'function', `missing export ${call.fn}`);
            assertEqual(run(call), expected.results[index]);
        });
    });
});

describe('transit provider metadata', () => {
    const ids = ['mbta', 'tfl', 'transitous'];

    it('describes every operator with a label, lookup page, docs, example, and hint', () => {
        assertEqual(Object.keys(sources.TRANSIT_PROVIDERS).sort(), [...ids].sort());
        for (const id of ids) {
            const provider = sources.TRANSIT_PROVIDERS[id];
            assert(provider.label.length > 0, `${id} has no label`);
            assert(/^https:\/\//.test(provider.lookupUrl), `${id} lookup is not https`);
            assert(/^https:\/\//.test(provider.docsUrl), `${id} docs are not https`);
            assert(provider.docsLabel.length > 0, `${id} has no docs label`);
            assert(provider.example.length > 0, `${id} has no example`);
            assert(provider.hint.length > 0, `${id} has no hint`);
            assertEqual(sources.TRANSIT[id], provider.label, `${id} label is not exported in TRANSIT`);
        }
    });

    it('selects metadata for the configured operator and null for an ordinary unknown id', () => {
        for (const id of ids)
            assertEqual(sources.transitProvider(id), sources.TRANSIT_PROVIDERS[id], id);
        assertEqual(sources.transitProvider('unknown'), null);
        assertEqual(sources.transitProvider(''), null);
        assertEqual(sources.transitProvider(null), null);
    });

    it('points each operator at its own stop lookup page', () => {
        assertEqual(sources.transitProvider('mbta').lookupUrl, 'https://www.mbta.com/stops');
        assertEqual(sources.transitProvider('tfl').lookupUrl, 'https://api.tfl.gov.uk/');
        assertEqual(sources.transitProvider('transitous').lookupUrl, 'https://transitous.org/');
    });
});
