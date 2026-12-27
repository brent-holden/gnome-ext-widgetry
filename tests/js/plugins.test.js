import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

import {
    approve, isApproved, pluginApprovalId, revoke,
} from '../../gnome-extension/lib/approvals.js';
import {liveModel} from '../../gnome-extension/lib/livecards.js';
import {BLOCKED, Online} from '../../gnome-extension/lib/online.js';
import {
    formatArgv, grantsPath, installPlugin, installPluginFile, installPluginFileSync,
    installPluginText, installPluginTextSync, listInstalledPluginsSync, listPluginsSync,
    loadPlugin, manifestPath, MAX_MANIFEST, readPluginManifest, removePlugin,
    removePluginSync, reviewLines, reviewPlugin, reviewPluginSync, revokePlugin,
    revokePluginSync, validateManifest,
} from '../../gnome-extension/lib/plugins.js';
import {assert, assertEqual, describe, it} from './harness.js';
import {sleep} from './helpers.js';

const PROJECT = GLib.path_get_dirname(GLib.path_get_dirname(GLib.path_get_dirname(
    GLib.filename_from_uri(import.meta.url)[0])));

function read(path) {
    return new TextDecoder().decode(GLib.file_get_contents(path)[1]);
}

// Installs the example plugin into a private data and state folder. GLib
// reads XDG_DATA_HOME once per process, so every test shares one sandbox.
function sandbox(id) {
    const root = GLib.dir_make_tmp('widgetry-plugins-XXXXXX');
    const manifest = read(`${PROJECT}/plugins/${id}/manifest.json`);
    GLib.mkdir_with_parents(`${root}/data/widgetry/plugins/${id}`, 0o700);
    GLib.mkdir_with_parents(`${root}/state/widgetry`, 0o700);
    GLib.file_set_contents(`${root}/data/widgetry/plugins/${id}/manifest.json`, manifest);
    const sha256 = GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256,
        read(`${PROJECT}/plugins/${id}/manifest.json`), -1);
    GLib.file_set_contents(`${root}/state/widgetry/plugins.json`,
        JSON.stringify({version: 1, plugins: {[id]: {sha256}}}));
    return root;
}

// Adds a reviewed plugin to an existing sandbox (the GLib user-data dir is
// process-wide, so the loopback plugin lives in the shared first sandbox).
function installManifest(root, id, manifest) {
    const text = JSON.stringify(manifest);
    GLib.mkdir_with_parents(`${root}/data/widgetry/plugins/${id}`, 0o700);
    GLib.mkdir_with_parents(`${root}/state/widgetry`, 0o700);
    GLib.file_set_contents(`${root}/data/widgetry/plugins/${id}/manifest.json`, text);
    const sha256 = GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, text, -1);
    let state = {version: 1, plugins: {}};
    try {
        state = JSON.parse(read(`${root}/state/widgetry/plugins.json`));
    } catch (_error) {
        // First plugin in this sandbox.
    }
    state.plugins[id] = {sha256};
    GLib.file_set_contents(`${root}/state/widgetry/plugins.json`, JSON.stringify(state));
}

function redirectServer() {
    const server = new Soup.Server({});
    const hits = [];
    const bytes = text => new TextEncoder().encode(text);
    server.add_handler('/ok', (_server, msg) => {
        hits.push('/ok');
        msg.set_status(200, null);
        msg.set_response('application/json', Soup.MemoryUse.COPY, bytes('{"hits":[]}'));
    });
    server.add_handler('/redirect', (_server, msg, _path, query) => {
        hits.push('/redirect');
        msg.set_status(302, null);
        msg.get_response_headers().append('Location', query?.to ?? '/ok');
    });
    server.listen_local(0, Soup.ServerListenOptions.IPV4_ONLY);
    return {
        hits,
        port: server.get_uris()[0].get_port(),
        base: `http://127.0.0.1:${server.get_uris()[0].get_port()}`,
        stop: () => server.disconnect(),
    };
}

// tests/headless.sh runs in a network namespace where even loopback is down.
function loopbackWorks(port) {
    try {
        new Gio.SocketClient({timeout: 2}).connect_to_host('127.0.0.1', port, null).close(null);
        return true;
    } catch (_error) {
        print('# skipped: no loopback network here');
        return false;
    }
}

let ROOT = null;
const shared = () => (ROOT ??= sandbox('hacker-news'));

async function withDirs(root, body) {
    const names = ['XDG_DATA_HOME', 'XDG_STATE_HOME', 'WIDGETRY_WEATHER_OFFLINE', 'WIDGETRY_NO_HOST_ACCESS'];
    const saved = names.map(name => [name, GLib.getenv(name)]);
    GLib.setenv('XDG_DATA_HOME', `${root}/data`, true);
    GLib.setenv('XDG_STATE_HOME', `${root}/state`, true);
    GLib.unsetenv('WIDGETRY_WEATHER_OFFLINE');
    GLib.unsetenv('WIDGETRY_NO_HOST_ACCESS');
    try {
        await body();
    } finally {
        for (const [name, value] of saved) {
            if (value === null)
                GLib.unsetenv(name);
            else
                GLib.setenv(name, value, true);
        }
    }
}

// Runs an install in a child process so a regression that opens a FIFO (and
// would block forever) fails the test instead of hanging the suite.
function installChild(root, mode, id) {
    const moduleUri = Gio.File.new_for_path(`${PROJECT}/gnome-extension/lib/plugins.js`).get_uri();
    const script = GLib.build_filenamev([root, `install-${mode}-${id}.js`]);
    const source = `
import GLib from 'gi://GLib';
import System from 'system';
const [root, mode, id] = ARGV;
GLib.setenv('XDG_DATA_HOME', root + '/data', true);
GLib.setenv('XDG_STATE_HOME', root + '/state', true);
const plugins = await import(${JSON.stringify(moduleUri)});
const manifest = {
    api: 1, id, name: 'Destination Test', description: '', version: '1.0.0',
    author: '', homepage: '', icon: 'application-x-addon-symbolic', refresh: 600,
    permissions: {hosts: ['example.com'], files: []}, settings: [],
    source: {type: 'http-json', url: 'https://example.com/'},
    view: {layout: 'big', value: 'x'},
};
let code = null;
try {
    if (mode === 'sync')
        plugins.installPluginTextSync(JSON.stringify(manifest), {replace: true});
    else
        await plugins.installPluginText(JSON.stringify(manifest), {replace: true});
} catch (error) {
    code = error.code;
}
if (code === 'unsafe-path')
    System.exit(0);
print(code === null ? 'UNEXPECTED_SUCCESS' : 'WRONG_ERROR ' + code);
System.exit(code === null ? 2 : 3);
`;
    GLib.file_set_contents(script, source);
    const gjs = GLib.getenv('GJS') || 'gjs';
    const command = ['timeout', '10', gjs, '-m', script, root, mode, id]
        .map(part => GLib.shell_quote(part)).join(' ');
    const [ok, stdout, stderr, waitStatus] = GLib.spawn_command_line_sync(command);
    const output = new TextDecoder().decode(stdout);
    let exited = false;
    try {
        exited = GLib.spawn_check_exit_status(waitStatus);
    } catch (_error) {
        // Non-zero exit (including timeout's 124): reported below.
    }
    assert(ok && exited, `${mode} install child failed: ${output}${new TextDecoder().decode(stderr)}`);
    assertEqual(output.trim(), '');
}

function destinationSandbox(id, kind) {
    const root = GLib.dir_make_tmp('widgetry-destination-XXXXXX');
    const directory = `${root}/data/widgetry/plugins/${id}`;
    GLib.mkdir_with_parents(directory, 0o700);
    GLib.mkdir_with_parents(`${root}/state/widgetry`, 0o700);
    const manifest = `${directory}/manifest.json`;
    if (kind === 'fifo') {
        const [ok] = GLib.spawn_command_line_sync(`mkfifo ${GLib.shell_quote(manifest)}`);
        assert(ok, 'mkfifo failed');
    } else {
        GLib.mkdir_with_parents(manifest, 0o700);
    }
    return {root, manifest};
}

function commandManifest() {
    const argv = ['my-script', '--json'];
    return {
        api: 2,
        id: 'command-demo',
        name: 'Command Demo',
        description: '',
        version: '1.0.0',
        author: '',
        homepage: '',
        icon: 'application-x-addon-symbolic',
        refresh: 600,
        permissions: {hosts: [], files: [], commands: [argv]},
        settings: [],
        source: {type: 'command', argv, format: 'json'},
        view: {layout: 'big', value: '{data.value}'},
    };
}

function throwsPlugin(fn) {
    try {
        fn();
    } catch (error) {
        return error.message;
    }
    return null;
}

function errorCode(fn) {
    try {
        fn();
    } catch (error) {
        return error.code ?? null;
    }
    return null;
}

async function asyncErrorCode(fn) {
    try {
        await fn();
    } catch (error) {
        return error.code ?? null;
    }
    return null;
}

function emptySandbox() {
    const root = GLib.dir_make_tmp('widgetry-install-XXXXXX');
    GLib.mkdir_with_parents(`${root}/data/widgetry/plugins`, 0o700);
    GLib.mkdir_with_parents(`${root}/state/widgetry`, 0o700);
    return root;
}

function readGrants() {
    try {
        return JSON.parse(read(grantsPath()));
    } catch (_error) {
        return null;
    }
}

function writeBytes(path, bytes) {
    Gio.File.new_for_path(path).replace_contents(
        bytes, null, false, Gio.FileCreateFlags.NONE, null);
}

function testManifest(id, extra = {}) {
    return {
        api: 1,
        id,
        name: 'Test Plugin',
        description: 'A test plugin',
        version: '1.0.0',
        author: 'Test',
        homepage: '',
        icon: 'application-x-addon-symbolic',
        refresh: 600,
        permissions: {hosts: ['example.com'], files: []},
        settings: [],
        source: {type: 'http-json', url: 'https://example.com/data'},
        view: {layout: 'big', value: '{data.value}'},
        ...extra,
    };
}

function testCommandManifest(id, argv) {
    return {
        api: 2,
        id,
        name: 'Command Test',
        description: '',
        version: '1.0.0',
        author: 'Test',
        homepage: '',
        icon: 'application-x-addon-symbolic',
        refresh: 600,
        permissions: {hosts: [], files: [], commands: [argv]},
        settings: [],
        source: {type: 'command', argv, format: 'json'},
        view: {layout: 'big', value: '{data.value}'},
    };
}

function sha256(text) {
    return GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, text, -1);
}

async function until(predicate) {
    for (let i = 0; i < 100 && !predicate(); i++)
        await sleep(10);
}

describe('plugin API 2', () => {
    it('accepts a declared command and rejects API 1 command permissions', () => {
        const manifest = validateManifest(commandManifest());
        assertEqual(manifest.permissions.commands, [['my-script', '--json']]);
        assertEqual(manifest.source, {type: 'command', argv: ['my-script', '--json'], format: 'json'});
        assertEqual(formatArgv(['tool', '--opt value']), '["tool","--opt value"]');
        assertEqual(formatArgv(['a\u2028b']), '["a\\u2028b"]');
        const api1 = commandManifest();
        api1.api = 1;
        assertEqual(throwsPlugin(() => validateManifest(api1)),
            'permissions may only list hosts and files');
        const api1Empty = commandManifest();
        api1Empty.api = 1;
        api1Empty.permissions = {hosts: [], files: [], commands: []};
        assertEqual(throwsPlugin(() => validateManifest(api1Empty)),
            'permissions may only list hosts and files');
        const api1Source = commandManifest();
        api1Source.api = 1;
        api1Source.permissions = {hosts: [], files: []};
        api1Source.source = {type: 'command', argv: ['my-script', '--json'], format: 'json'};
        assertEqual(throwsPlugin(() => validateManifest(api1Source)),
            'source.type must be http-json or file');
        const api2Empty = commandManifest();
        api2Empty.permissions = {hosts: ['example.com'], files: [], commands: []};
        api2Empty.source = {type: 'http-json', url: 'https://example.com/data'};
        assertEqual(validateManifest(api2Empty).permissions.commands, []);
    });

    it('rejects undeclared or malformed command argv', () => {
        const notListed = commandManifest();
        notListed.permissions.commands = [['other']];
        assertEqual(throwsPlugin(() => validateManifest(notListed)),
            'source.argv must be one of permissions.commands');
        const tooMany = commandManifest();
        tooMany.permissions.commands = [['my-script', '--json'], ['a'], ['b'], ['c'], ['d']];
        assertEqual(throwsPlugin(() => validateManifest(tooMany)),
            'permissions.commands must be up to 4 argument lists');
        const empty = commandManifest();
        empty.permissions.commands = [[]];
        assertEqual(throwsPlugin(() => validateManifest(empty)),
            'each command must be 1-16 arguments');
        const tooManyArgs = commandManifest();
        tooManyArgs.permissions.commands = [Array.from({length: 17}, (_unused, i) => `a${i}`)];
        assertEqual(throwsPlugin(() => validateManifest(tooManyArgs)),
            'each command must be 1-16 arguments');
        const emptyArg = commandManifest();
        emptyArg.permissions.commands = [['x', '']];
        assertEqual(throwsPlugin(() => validateManifest(emptyArg)),
            'command arguments must be 1-512 printable characters');
        const notAList = commandManifest();
        notAList.permissions.commands = 'my-script';
        assertEqual(throwsPlugin(() => validateManifest(notAList)),
            'permissions.commands must be up to 4 argument lists');
        const unknownType = commandManifest();
        unknownType.source = {type: 'carrier-pigeon'};
        assertEqual(throwsPlugin(() => validateManifest(unknownType)),
            'source.type must be http-json, file or command');
        for (const char of ['\u00ad', '\u061c', '\u180e', '\u200b', '\u202e', '\ufeff', '\ud800']) {
            const bad = commandManifest();
            bad.permissions.commands = [['x', `a${char}b`]];
            bad.source.argv = ['x', `a${char}b`];
            assertEqual(throwsPlugin(() => validateManifest(bad)),
                'command arguments must be 1-512 printable characters');
        }
    });

    it('runs an approved command source and never spawns before approval', async () => {
        const root = sandbox('hacker-news');
        const manifest = commandManifest();
        const argv = manifest.source.argv;
        await withDirs(root, async () => {
            installManifest(root, 'command-demo', manifest);
            const calls = [];
            const online = new Online(() => {}, {
                command: (received, timeout) => {
                    calls.push([received, timeout]);
                    return Promise.resolve([0, '{"value":42}']);
                },
            });
            const widget = {
                id: 'command-widget', type: 'plugin', refresh: 600,
                options: {plugin: 'command-demo', settings: {}},
            };
            online.data(widget);
            for (let i = 0; i < 50 && !online.data(widget); i++)
                await sleep(10);
            assertEqual(online.data(widget).error, 'command-not-approved');
            assertEqual(calls, []);
            const problem = liveModel('plugin', widget.options, new Date(),
                online.data(widget), '24h');
            assertEqual([problem.value, problem.primary],
                ['Command not approved', 'Its command is not approved']);

            assert(approve(pluginApprovalId('command-demo'), argv));
            online.refresh(widget);
            online.data(widget);
            for (let i = 0; i < 50 && !online.data(widget)?.manifest; i++)
                await sleep(10);
            const data = online.data(widget);
            assertEqual(data.json, {value: 42});
            assertEqual(calls, [[argv, 15]]);
            // Cached reads do not spawn; an explicit refresh runs once more.
            for (let i = 0; i < 3; i++)
                assertEqual(online.data(widget).json, {value: 42});
            assertEqual(calls, [[argv, 15]]);
            online.refresh(widget);
            online.data(widget);
            for (let i = 0; i < 50 && calls.length < 2; i++)
                await sleep(10);
            assertEqual(calls, [[argv, 15], [argv, 15]]);
            online.destroy();
            revoke(pluginApprovalId('command-demo'));
        });
    });

    it('keeps approval across same-argv updates and requires it for a changed argv', async () => {
        const root = sandbox('hacker-news');
        const manifest = commandManifest();
        const argv = manifest.source.argv;
        await withDirs(root, async () => {
            installManifest(root, 'command-demo', manifest);
            const calls = [];
            const online = new Online(() => {}, {
                command: (received, timeout) => {
                    calls.push([received, timeout]);
                    return Promise.resolve([0, '{"value":42}']);
                },
            });
            const widget = {
                id: 'command-update', type: 'plugin', refresh: 600,
                options: {plugin: 'command-demo', settings: {}},
            };
            assert(approve(pluginApprovalId('command-demo'), argv));
            online.data(widget);
            await until(() => online.data(widget)?.json);
            assertEqual(calls, [[argv, 15]]);

            // A metadata-only update keeps the exact-argv grant.
            const updated = commandManifest();
            updated.name = 'Command Demo 2';
            updated.version = '1.1.0';
            installManifest(root, 'command-demo', updated);
            online.refresh(widget);
            online.data(widget);
            await until(() => calls.length === 2);
            assertEqual(calls, [[argv, 15], [argv, 15]]);

            // A different argv is a different capability: no spawn until
            // it is approved on its own.
            const changed = commandManifest();
            changed.permissions.commands = [argv, ['other', '--flag']];
            changed.source = {type: 'command', argv: ['other', '--flag'], format: 'json'};
            installManifest(root, 'command-demo', changed);
            online.refresh(widget);
            online.data(widget);
            await until(() => online.data(widget)?.error === 'command-not-approved');
            assertEqual(calls.length, 2);
            assert(approve(pluginApprovalId('command-demo'), ['other', '--flag']));
            online.refresh(widget);
            online.data(widget);
            await until(() => calls.length === 3);
            assertEqual(calls[2], [['other', '--flag'], 15]);
            online.destroy();
            revoke(pluginApprovalId('command-demo'));
        });
    });
});

describe('plugin install destinations', () => {
    for (const mode of ['sync', 'async']) {
        it(`rejects a FIFO manifest destination (${mode})`, () => {
            const id = `fifo-${mode}`;
            const {root, manifest} = destinationSandbox(id, 'fifo');
            installChild(root, mode, id);
            const type = Gio.File.new_for_path(manifest).query_file_type(
                Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
            assertEqual(type, Gio.FileType.SPECIAL);
        });

        it(`rejects a directory in place of the manifest (${mode})`, () => {
            const id = `directory-${mode}`;
            const {root, manifest} = destinationSandbox(id, 'directory');
            installChild(root, mode, id);
            const type = Gio.File.new_for_path(manifest).query_file_type(
                Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
            assertEqual(type, Gio.FileType.DIRECTORY);
        });
    }
});

describe('plugins on the desktop', () => {
    it('loads only plugins whose review still matches', async () => {
        const root = shared();
        await withDirs(root, async () => {
            const {manifest, error} = await loadPlugin('hacker-news');
            assertEqual([manifest?.name, error], ['Hacker News', null]);
            assertEqual(listPluginsSync().map(item => item.id), ['hacker-news']);
            assertEqual((await loadPlugin('missing')).error, 'no-plugin');
            assertEqual((await loadPlugin('../etc')).error, 'no-plugin');
            // Edited after its review: ignored until reviewed again.
            const path = `${root}/data/widgetry/plugins/hacker-news/manifest.json`;
            GLib.file_set_contents(path, read(path).replace('"refresh": 900', '"refresh": 60'));
            assertEqual((await loadPlugin('hacker-news')).error, 'not-approved');
            assertEqual(listPluginsSync(), []);
        });
    });

    it('fetches the declared address and builds the card data', async () => {
        const root = shared();
        GLib.file_set_contents(`${root}/data/widgetry/plugins/hacker-news/manifest.json`,
            read(`${PROJECT}/plugins/hacker-news/manifest.json`));
        await withDirs(root, async () => {
            const calls = [];
            const options = [];
            const fetch = (url, opts = {}) => {
                calls.push(url);
                options.push(opts);
                // Real soupFetch returns bytes; the runtime must decode before JSON.parse.
                return Promise.resolve([200, new TextEncoder().encode(
                    JSON.stringify({hits: [{title: 'A', points: 1, objectID: '7'}]}))]);
            };
            const online = new Online(() => {}, {fetch});
            const widget = {id: 'p', type: 'plugin', refresh: 600, options: {plugin: 'hacker-news', settings: {}}};
            online.data(widget);
            for (let i = 0; i < 50 && !online.data(widget); i++)
                await sleep(10);
            const data = online.data(widget);
            assertEqual(calls, ['https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=10']);
            assertEqual(options[0].allowedHosts, ['hn.algolia.com']);
            assertEqual([data.manifest.id, data.json.hits[0].title], ['hacker-news', 'A']);
            online.destroy();
        });
    });

    it('maps a refused redirect to a clean blocked failure', async () => {
        const root = sandbox('hacker-news');
        await withDirs(root, async () => {
            const online = new Online(() => {}, {
                fetch: () => Promise.resolve([BLOCKED, new Uint8Array()]),
            });
            const widget = {id: 'p', type: 'plugin', refresh: 600, options: {plugin: 'hacker-news', settings: {}}};
            online.data(widget);
            for (let i = 0; i < 50 && !online.data(widget); i++)
                await sleep(10);
            assertEqual(online.data(widget).error, 'blocked');
            online.destroy();
        });
    });

    it('follows same-host plugin redirects and refuses a host escape', async () => {
        const root = shared();
        const server = redirectServer();
        if (!loopbackWorks(server.port)) {
            server.stop();
            return;
        }
        try {
            const host = `127.0.0.1:${server.port}`;
            const manifest = JSON.parse(read(`${PROJECT}/plugins/hacker-news/manifest.json`));
            manifest.id = 'loopback';
            manifest.name = 'Loopback';
            manifest.permissions = {hosts: [host]};
            await withDirs(root, async () => {
                // Same-host hop: the real soupFetch bytes must reach the card.
                manifest.source = {type: 'http-json', url: `${server.base}/redirect?to=/ok`};
                installManifest(root, 'loopback', manifest);
                const online = new Online(() => {});
                const widget = {
                    id: 'loop-ok', type: 'plugin', refresh: 600,
                    options: {plugin: 'loopback', settings: {}},
                };
                online.data(widget);
                for (let i = 0; i < 100 && !online.data(widget); i++)
                    await sleep(10);
                const data = online.data(widget);
                assertEqual(data.manifest.id, 'loopback');
                assertEqual(data.json, {hits: []});
                assertEqual(server.hits, ['/redirect', '/ok']);
                online.destroy();

                // Cross-host hop: refused before the target is requested.
                server.hits.length = 0;
                manifest.source = {
                    type: 'http-json',
                    url: `${server.base}/redirect?to=${encodeURIComponent(`http://localhost:${server.port}/ok`)}`,
                };
                installManifest(root, 'loopback', manifest);
                const blockedOnline = new Online(() => {});
                const blockedWidget = {
                    id: 'loop-blocked', type: 'plugin', refresh: 600,
                    options: {plugin: 'loopback', settings: {}},
                };
                blockedOnline.data(blockedWidget);
                for (let i = 0; i < 100 && !blockedOnline.data(blockedWidget); i++)
                    await sleep(10);
                const blocked = blockedOnline.data(blockedWidget);
                assertEqual(blocked.error, 'blocked');
                assertEqual(server.hits, ['/redirect']);  // the target was never requested
                const model = liveModel('plugin', blockedWidget.options, new Date(), blocked, '24h');
                assertEqual([model.value, model.primary],
                    ['Redirect blocked', 'The plugin tried to leave its declared hosts']);
                blockedOnline.destroy();
            });
        } finally {
            server.stop();
        }
    });
});

describe('plugin install and review', () => {
    it('installs the exact manifest bytes and grants them (sync)', async () => {
        const root = emptySandbox();
        const text = JSON.stringify(testManifest('sync-install'));
        await withDirs(root, async () => {
            const result = installPluginTextSync(text);
            const digest = sha256(text);
            assertEqual([result.id, result.replaced, result.sha256],
                ['sync-install', false, digest]);
            assertEqual(read(manifestPath('sync-install')), text);
            const stored = readGrants();
            assertEqual(stored.version, 1);
            assertEqual(stored.plugins['sync-install'].sha256, digest);
            assertEqual(listPluginsSync().map(item => item.id), ['sync-install']);
            const status = listInstalledPluginsSync()
                .find(item => item.id === 'sync-install');
            assertEqual([status.reviewed, status.error, status.changed, status.sha256],
                [true, null, false, digest]);
            const loaded = await loadPlugin('sync-install');
            assertEqual([loaded.manifest?.name, loaded.error], ['Test Plugin', null]);
        });
    });

    it('installs from text and from a file through the async API', async () => {
        const root = emptySandbox();
        await withDirs(root, async () => {
            const textResult = await installPlugin(JSON.stringify(testManifest('async-text')));
            assertEqual([textResult.id, textResult.replaced], ['async-text', false]);

            const path = `${root}/candidate.json`;
            const fileText = JSON.stringify(testManifest('async-file'));
            GLib.file_set_contents(path, fileText);
            const fileResult = await installPlugin(path);
            assertEqual([fileResult.id, fileResult.replaced], ['async-file', false]);
            const inspection = await readPluginManifest(path);
            assertEqual([inspection.manifest.id, inspection.sha256],
                ['async-file', fileResult.sha256]);
            const direct = await installPluginFile(path, {replace: true});
            assertEqual([direct.id, direct.replaced], ['async-file', true]);
            assertEqual(listPluginsSync().map(item => item.id).sort(),
                ['async-file', 'async-text']);
        });
    });

    it('rejects malformed, invalid, and oversized manifests without writing anything', async () => {
        const root = emptySandbox();
        await withDirs(root, async () => {
            const cases = [
                ['{', 'malformed'],
                [JSON.stringify({...testManifest('bad-id'), id: 'Bad Id'}), 'invalid-manifest'],
                [JSON.stringify({...testManifest('future'), api: 99}), 'invalid-manifest'],
                [JSON.stringify({
                    ...testManifest('bad-source'),
                    source: {type: 'command', argv: ['x']},
                }), 'invalid-manifest'],
                [JSON.stringify({
                    ...testManifest('big'),
                    description: 'x'.repeat(MAX_MANIFEST),
                }), 'too-large'],
            ];
            for (const [text, code] of cases)
                assertEqual(errorCode(() => installPluginTextSync(text)), code);

            const encoded = new TextEncoder().encode(JSON.stringify(testManifest('bom')));
            writeBytes(`${root}/bom.json`, new Uint8Array([0xEF, 0xBB, 0xBF, ...encoded]));
            assertEqual(errorCode(() => installPluginFileSync(`${root}/bom.json`)), 'malformed');
            writeBytes(`${root}/invalid-utf8.json`, new Uint8Array([0xFF, 0xFE, 0x00, 0x01]));
            assertEqual(errorCode(() => installPluginFileSync(`${root}/invalid-utf8.json`)),
                'malformed');

            assertEqual(listInstalledPluginsSync(), []);
            assertEqual(listPluginsSync(), []);
            assertEqual(readGrants(), null);
        });
    });

    it('refuses duplicate ids unless replace is explicit', async () => {
        const root = emptySandbox();
        await withDirs(root, async () => {
            const original = JSON.stringify(testManifest('duplicate-demo', {name: 'Original'}));
            const first = installPluginTextSync(original);
            const replacement = JSON.stringify(testManifest('duplicate-demo', {name: 'Replacement'}));
            assertEqual(errorCode(() => installPluginTextSync(replacement)), 'duplicate-id');
            assertEqual(await asyncErrorCode(() => installPluginText(replacement)),
                'duplicate-id');
            assertEqual(read(manifestPath('duplicate-demo')), original);
            assertEqual(readGrants().plugins['duplicate-demo'].sha256, first.sha256);

            const replaced = await installPluginText(replacement, {replace: true});
            assertEqual([replaced.replaced, replaced.sha256], [true, sha256(replacement)]);
            assertEqual(read(manifestPath('duplicate-demo')), replacement);
            assertEqual(listPluginsSync().map(item => item.name), ['Replacement']);
        });
    });

    it('disables a changed manifest until it is reviewed again', async () => {
        const root = emptySandbox();
        await withDirs(root, async () => {
            const original = JSON.stringify(testManifest('review-demo', {name: 'Before'}));
            const first = installPluginTextSync(original);
            const changed = JSON.stringify(testManifest('review-demo', {
                name: 'After', refresh: 60,
            }));
            GLib.file_set_contents(manifestPath('review-demo'), changed);
            const changedDigest = sha256(changed);

            let status = listInstalledPluginsSync().find(item => item.id === 'review-demo');
            assertEqual([status.reviewed, status.changed, status.error, status.sha256],
                [false, true, 'not-approved', changedDigest]);
            assertEqual(listPluginsSync(), []);
            assertEqual((await loadPlugin('review-demo')).error, 'not-approved');

            // The review is bound to the bytes that were shown to the user.
            assertEqual(errorCode(() => reviewPluginSync('review-demo', first.sha256)),
                'hash-changed');
            assertEqual(readGrants().plugins['review-demo'].sha256, first.sha256);
            const reviewed = reviewPluginSync('review-demo');
            assertEqual([reviewed.sha256, reviewed.manifest.name], [changedDigest, 'After']);
            status = listInstalledPluginsSync().find(item => item.id === 'review-demo');
            assertEqual([status.reviewed, status.changed, status.error],
                [true, false, null]);
            assertEqual((await loadPlugin('review-demo')).manifest.name, 'After');

            const third = JSON.stringify(testManifest('review-demo', {name: 'Third'}));
            GLib.file_set_contents(manifestPath('review-demo'), third);
            assertEqual(await asyncErrorCode(() => reviewPlugin('review-demo', changedDigest)),
                'hash-changed');
            const asyncReviewed = await reviewPlugin('review-demo');
            assertEqual(asyncReviewed.manifest.name, 'Third');
        });
    });

    it('refuses to review missing, wrong-id, and malformed manifests', async () => {
        const root = emptySandbox();
        await withDirs(root, async () => {
            assertEqual(errorCode(() => reviewPluginSync('absent')), 'no-plugin');
            assertEqual(await asyncErrorCode(() => reviewPlugin('absent')), 'no-plugin');
            assertEqual(errorCode(() => reviewPluginSync('../etc')), 'invalid-id');

            const wrongDir = `${root}/data/widgetry/plugins/wrong-id`;
            GLib.mkdir_with_parents(wrongDir, 0o700);
            GLib.file_set_contents(`${wrongDir}/manifest.json`,
                JSON.stringify(testManifest('other-id')));
            assertEqual(errorCode(() => reviewPluginSync('wrong-id')), 'bad-reply');

            const brokenDir = `${root}/data/widgetry/plugins/broken`;
            GLib.mkdir_with_parents(brokenDir, 0o700);
            GLib.file_set_contents(`${brokenDir}/manifest.json`, '{');
            assertEqual(errorCode(() => reviewPluginSync('broken')), 'malformed');
            assertEqual(readGrants(), null);
        });
    });

    it('revokes and removes grants and command approvals', async () => {
        const root = emptySandbox();
        await withDirs(root, async () => {
            installPluginTextSync(JSON.stringify(testManifest('keep-me')));
            const argv = ['revoke-tool', '--json'];
            installPluginTextSync(JSON.stringify(testCommandManifest('revoke-demo', argv)));
            const approvalId = pluginApprovalId('revoke-demo');
            assert(approve(approvalId, argv));
            assert(isApproved(approvalId, argv));

            assertEqual(revokePluginSync('revoke-demo'), true);
            assertEqual(revokePluginSync('revoke-demo'), false);
            assertEqual(Object.keys(readGrants().plugins), ['keep-me']);
            assert(!isApproved(approvalId, argv));
            assert(GLib.file_test(manifestPath('revoke-demo'), GLib.FileTest.EXISTS),
                'revoke removed the manifest');
            assertEqual((await loadPlugin('revoke-demo')).error, 'not-approved');

            reviewPluginSync('revoke-demo');
            assert(approve(approvalId, argv));
            assertEqual(await removePlugin('revoke-demo'), true);
            assert(!GLib.file_test(manifestPath('revoke-demo'), GLib.FileTest.EXISTS),
                'remove left the manifest behind');
            assert(!isApproved(approvalId, argv));
            assertEqual(Object.keys(readGrants().plugins), ['keep-me']);
            assertEqual(await removePlugin('revoke-demo'), false);
            assertEqual(listPluginsSync().map(item => item.id), ['keep-me']);

            await installPluginText(JSON.stringify(testManifest('async-revoke')));
            assertEqual(await revokePlugin('async-revoke'), true);
            assertEqual(Object.keys(readGrants().plugins), ['keep-me']);
        });
    });

    it('preserves manual grants and unknown fields when installing and revoking', async () => {
        const root = emptySandbox();
        const manualEntry = {sha256: 'a'.repeat(64), note: 'manual'};
        GLib.mkdir_with_parents(`${root}/state/widgetry`, 0o700);
        GLib.file_set_contents(`${root}/state/widgetry/plugins.json`, JSON.stringify({
            version: 1,
            plugins: {
                manual: manualEntry,
                'merge-demo': {sha256: 'b'.repeat(64), custom: 42},
            },
            future: {keep: true},
        }));
        await withDirs(root, async () => {
            const result = installPluginTextSync(JSON.stringify(testManifest('merge-demo')));
            const stored = readGrants();
            assertEqual(stored.future, {keep: true});
            assertEqual(stored.plugins.manual, manualEntry);
            assertEqual(stored.plugins['merge-demo'].custom, 42);
            assertEqual(stored.plugins['merge-demo'].sha256, result.sha256);

            installPluginTextSync(JSON.stringify(testManifest('second')));
            assertEqual(Object.keys(readGrants().plugins).sort(),
                ['manual', 'merge-demo', 'second']);
            revokePluginSync('merge-demo');
            const after = readGrants();
            assertEqual(after.future, {keep: true});
            assertEqual(after.plugins.manual, manualEntry);
            assertEqual(Object.keys(after.plugins).sort(), ['manual', 'second']);
        });
    });

    it('keeps command execution blocked until the exact argv is approved', async () => {
        const root = emptySandbox();
        const id = 'command-install-demo';
        const argv = ['install-tool', '--json'];
        const approvalId = pluginApprovalId(id);
        revoke(approvalId);
        await withDirs(root, async () => {
            installPluginTextSync(JSON.stringify(testCommandManifest(id, argv)));
            assert(!isApproved(approvalId, argv), 'install approved the command');
            const calls = [];
            const online = new Online(() => {}, {
                command: (received, timeout) => {
                    calls.push([received, timeout]);
                    return Promise.resolve([0, '{"value":42}']);
                },
            });
            const widget = {
                id: 'command-install-widget', type: 'plugin', refresh: 600,
                options: {plugin: id, settings: {}},
            };
            online.data(widget);
            await until(() => online.data(widget)?.error === 'command-not-approved');
            assertEqual(calls, []);

            assert(approve(approvalId, argv));
            online.refresh(widget);
            online.data(widget);
            await until(() => online.data(widget)?.json);
            assertEqual(calls, [[argv, 15]]);

            // Re-reviewing a changed command must not approve the new argv.
            const changedArgv = ['install-tool', '--json', '--extra'];
            GLib.file_set_contents(manifestPath(id),
                JSON.stringify(testCommandManifest(id, changedArgv)));
            const reviewed = reviewPluginSync(id);
            assertEqual(reviewed.manifest.source.argv, changedArgv);
            assert(!isApproved(approvalId, changedArgv));
            online.refresh(widget);
            online.data(widget);
            await until(() => online.data(widget)?.error === 'command-not-approved');
            assertEqual(calls, [[argv, 15]]);

            assert(approve(approvalId, changedArgv));
            online.refresh(widget);
            online.data(widget);
            await until(() => calls.length === 2);
            assertEqual(calls[1], [changedArgv, 15]);
            online.destroy();
            revoke(approvalId);
        });
    });

    it('summarizes source, hosts, files and commands for review', () => {
        const fileManifest = validateManifest(testManifest('review-lines', {
            permissions: {hosts: ['example.com'], files: ['/tmp/data']},
            source: {type: 'file', path: '/tmp/data', format: 'json'},
        }));
        const lines = reviewLines(fileManifest).join('\n');
        assert(lines.includes('Reads: /tmp/data (json)'));
        assert(lines.includes('May contact: example.com'));
        assert(lines.includes('May read: /tmp/data'));
        assert(lines.includes('It cannot run commands.'));

        const command = validateManifest(testCommandManifest('review-lines-command', ['tool', '--json']));
        const commandLines = reviewLines(command).join('\n');
        assert(commandLines.includes('Runs: ["tool","--json"]'));
        assert(commandLines.includes('May run: ["tool","--json"]'));
        assert(commandLines.includes('Runs on this computer with your user permissions.'));

        const nonCommand = validateManifest({
            ...testManifest('review-lines-noncommand'),
            api: 2,
            permissions: {hosts: ['example.com'], files: [], commands: [['tool']]},
        });
        const nonCommandLines = reviewLines(nonCommand).join('\n');
        assert(nonCommandLines.includes('Declares commands it cannot run: ["tool"]'));
        assert(nonCommandLines.includes('It cannot run commands.'));
    });
});
