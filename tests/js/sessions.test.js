// Plex/Tautulli now-playing providers, shared model, poster cache, and the
// phase 6a review regressions (B1-B4).

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {cardModel} from '../../gnome-extension/lib/cards.js';
import {newWidget} from '../../gnome-extension/lib/config.js';
import {redactBody, redactText, redactUrl} from '../../gnome-extension/lib/http.js';
import {liveModel} from '../../gnome-extension/lib/livecards.js';
import {Online} from '../../gnome-extension/lib/online.js';
import {Scene} from '../../gnome-extension/lib/scene.js';
import {
    MAX_POSTER_BYTES, MAX_SESSIONS, POSTER_CACHE_FILES, plex, pollInterval,
    posterCacheName, posterDirectory, posterPath, providerFor,
    parsePlexSessions, parseTautulliActivity, prunePosterCache,
    sessionCacheKey, sessionsModel, tautulli,
} from '../../gnome-extension/lib/sessions.js';
import {assert, assertEqual, describe, it} from './harness.js';
import {sleep, withEnv} from './helpers.js';

const fixture = name => GLib.file_get_contents(
    `tests/fixtures/services/sessions/${name}`)[1];
const parsedFixture = name => parsePlexSessions(fixture(name));
const options = extra => ({
    media_provider: 'plex', url: 'http://plex.test:32400',
    show_users: true, show_art: false, ...extra,
});

function tempDir(prefix = 'widgetry-sessions-') {
    return GLib.dir_make_tmp(`${prefix}XXXXXX`);
}

function removeTree(path) {
    try {
        const dir = GLib.Dir.open(path, 0);
        for (let name = dir.read_name(); name !== null; name = dir.read_name()) {
            const child = GLib.build_filenamev([path, name]);
            try {
                GLib.unlink(child);
            } catch (_error) {
                // Already gone.
            }
        }
        dir.close();
        GLib.rmdir(path);
    } catch (_error) {
        // Nothing to clean.
    }
}

// Replies by URL; the handler may inspect the call count.
function fakeFetch(handler) {
    const calls = [];
    const fetch = (url, request = {}) => {
        calls.push({url, options: request});
        return Promise.resolve(handler(url, request, calls.length));
    };
    return {fetch, calls};
}

function onlineWith(fetch, secret = () => 'secret') {
    return new Online(() => {}, {fetch, secret});
}

function sessionWidget(extra = {}) {
    const widget = newWidget('plex');
    widget.options = {...widget.options, show_art: false, ...extra};
    return widget;
}

async function waitFor(predicate, timeout = 2000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        if (predicate())
            return true;
        await sleep(10);
    }
    return Boolean(predicate());
}

function cacheFile(directory, name, size, modified) {
    const path = GLib.build_filenamev([directory, name]);
    GLib.file_set_contents(path, 'x'.repeat(size));
    Gio.File.new_for_path(path).set_attribute_uint64(
        'time::modified', modified, Gio.FileQueryInfoFlags.NONE, null);
    return path;
}

function directoryEntries(path) {
    const names = [];
    const dir = GLib.Dir.open(path, 0);
    for (let name = dir.read_name(); name !== null; name = dir.read_name())
        names.push(name);
    dir.close();
    return names.sort();
}

async function withoutHostOverrides(body) {
    await withEnv('WIDGETRY_WEATHER_OFFLINE', null, async () => {
        await withEnv('WIDGETRY_NO_HOST_ACCESS', null, body);
    });
}

describe('session providers', () => {
    it('uses the Plex X-Plex-Token header and a secret-free URL', () => {
        const request = plex.request('http://plex.test:32400/', 'token');
        assertEqual(request.url, 'http://plex.test:32400/status/sessions');
        assertEqual(request.headers['X-Plex-Token'], 'token');
        assert(!request.url.includes('token'));
        assertEqual(plex.activityUrl('http://plex.test:32400/'),
            'http://plex.test:32400/web/index.html#!/activity');
    });

    it('puts the Tautulli key on the wire but redacts the diagnostic', () => {
        const request = tautulli.request('http://tautulli.test:8181', 'api-key');
        assert(request.url.includes('apikey=api-key'));
        assert(request.url.includes('cmd=activity'));
        assert(!request.diagnostic.includes('api-key'));
        assert(request.diagnostic.includes('REDACTED'));
        assertEqual(tautulli.activityUrl('http://tautulli.test:8181/'),
            'http://tautulli.test:8181/home');
    });

    it('asks Plex for a small transcoded poster and Tautulli for its image proxy', () => {
        const thumb = '/library/metadata/1/thumb/2';
        const plexPoster = plex.posterRequest('http://plex.test:32400', 'token', thumb);
        assert(plexPoster.url.startsWith('http://plex.test:32400/photo/:/transcode?'));
        assert(plexPoster.url.includes('width=96'));
        assert(plexPoster.url.includes(encodeURIComponent(thumb)));
        assert(!plexPoster.url.includes('token'));
        assertEqual(plexPoster.headers['X-Plex-Token'], 'token');
        const tautulliPoster = tautulli.posterRequest(
            'http://tautulli.test:8181', 'api-key', thumb);
        assert(tautulliPoster.url.includes('apikey=api-key'));
        assert(tautulliPoster.url.includes('cmd=pms_image_proxy'));
    });

    it('falls back to Plex for an unknown provider', () => {
        assertEqual(providerFor('tautulli'), tautulli);
        assertEqual(providerFor('jellyfin'), plex);
        assertEqual(providerFor(undefined), plex);
    });

    it('normalizes activity links and rejects unusable server addresses', () => {
        assertEqual(plex.activityUrl('http://plex.test:32400///'),
            'http://plex.test:32400/web/index.html#!/activity');
        assertEqual(tautulli.activityUrl('https://tautulli.test/base/'),
            'https://tautulli.test/base/home');
        assertEqual(sessionsModel(options({url: 'ftp://plex.test'}), null).value,
            'Add your server');
        assertEqual(sessionsModel(options({url: '  '}), null).value,
            'Add your server');
    });
});

describe('session parsers and model', () => {
    it('parses movie, episode, and music labels', () => {
        const movie = parsedFixture('plex-movie.json').sessions[0];
        assertEqual([movie.type, movie.title, movie.year, movie.user, movie.player],
            ['movie', 'Sintel', 2010, 'alice', 'Living Room']);
        assertEqual([movie.state, movie.progress, movie.decision],
            ['playing', 0.25, 'direct-play']);
        const episode = parsedFixture('plex-episode.json').sessions[0];
        assertEqual([episode.series, episode.season, episode.episode, episode.state],
            ['Example Show', 1, 2, 'paused']);
        assertEqual(episode.decision, 'direct-stream');
        const track = parsedFixture('plex-music.json').sessions[0];
        assertEqual([track.artist, track.album, track.title],
            ['M83', "Hurry Up, We're Dreaming", 'Midnight City']);
    });

    it('parses multiple sessions, transcodes, empty, and malformed replies', () => {
        assertEqual(parsedFixture('plex-multiple.json').sessions.length, 3);
        assertEqual(parsedFixture('plex-transcode.json').sessions[0].decision, 'transcode');
        assertEqual(parsedFixture('plex-empty.json').sessions, []);
        assertEqual(parsedFixture('plex-malformed.json'), null);
        const tautulliData = parseTautulliActivity(fixture('tautulli-activity.json'));
        assertEqual(tautulliData.sessions.length, 3);
        assertEqual(tautulliData.sessions.map(session => session.decision),
            ['direct-play', 'direct-stream', 'transcode']);
        assertEqual(parseTautulliActivity(fixture('tautulli-empty.json')).sessions, []);
        assertEqual(parseTautulliActivity(fixture('tautulli-error.json')), {error: 'auth'});
        assertEqual(parseTautulliActivity(fixture('tautulli-malformed.json')), null);
    });

    it('parses Tautulli users, players, paused state, music, and stream count', () => {
        const data = parseTautulliActivity(fixture('tautulli-activity.json'));
        assertEqual(data.stream_count, 3);
        const [movie, episode, track] = data.sessions;
        assertEqual([movie.user, movie.player, movie.state, movie.progress],
            ['alice', 'Living Room', 'playing', 0.25]);
        assertEqual([episode.series, episode.season, episode.episode, episode.state],
            ['Example Show', 1, 2, 'paused']);
        assertEqual([track.artist, track.album, track.title, track.decision],
            ['M83', "Hurry Up, We're Dreaming", 'Midnight City', 'transcode']);
        const model = sessionsModel(options({media_provider: 'tautulli'}), data);
        assertEqual(model.headline, '3');
        assertEqual(model.headlineDetail, '2 playing · 1 paused');
        assertEqual(model.rows.map(row => row.label), [
            'Sintel (2010)',
            'Example Show · S01E02 · The Beginning',
            "M83 · Midnight City · Hurry Up, We're Dreaming",
        ]);
        assertEqual(model.rows[1].value, 'Paused');
        assertEqual(model.rows[1].detail, 'bob · Bedroom · Direct stream');
    });

    it('skips malformed entries and bounds large session replies', () => {
        const plexPayload = {MediaContainer: {Metadata: [
            {type: 'movie', title: 'One'}, null, 7, [], 'bad',
            {type: 'movie', title: 'Two'},
        ]}};
        assertEqual(parsePlexSessions(plexPayload).sessions.map(session => session.title),
            ['One', 'Two']);
        const many = Array.from({length: MAX_SESSIONS + 10},
            (_unused, index) => ({type: 'movie', title: `Title ${index}`}));
        assertEqual(parsePlexSessions({MediaContainer: {Metadata: many}}).sessions.length,
            MAX_SESSIONS);
        const tautulliPayload = {response: {result: 'success', data: {sessions: [
            {media_type: 'movie', title: 'One'}, null, 7, [], 'bad',
            {media_type: 'track', title: 'Two'},
        ]}}};
        const parsed = parseTautulliActivity(tautulliPayload);
        assertEqual(parsed.sessions.map(session => session.title), ['One', 'Two']);
        assertEqual(parsed.stream_count, 2);
        const manyTautulli = Array.from({length: MAX_SESSIONS + 10},
            (_unused, index) => ({media_type: 'movie', title: `Title ${index}`}));
        assertEqual(parseTautulliActivity(
            {response: {result: 'success', data: {sessions: manyTautulli}}}).sessions.length,
        MAX_SESSIONS);
    });

    it('builds distinct empty and error states', () => {
        const empty = sessionsModel(options(), {sessions: []});
        assertEqual(empty.value, 'Nobody is watching');
        assertEqual(empty.empty, 'Nobody is watching');
        const auth = sessionsModel(options(), {error: 'auth'});
        const unreachable = sessionsModel(options(), {error: 'unreachable'});
        const noToken = sessionsModel(options(), {error: 'no-token'});
        assertEqual(auth.value, 'Sign-in failed');
        assertEqual(unreachable.value, 'Offline');
        assertEqual(noToken.value, 'Add a Plex token');
        assertEqual(new Set([empty.value, auth.value, unreachable.value, noToken.value]).size, 4);
    });

    it('hides user names when show_users is off', () => {
        const data = parsedFixture('plex-multiple.json');
        const shown = sessionsModel(options({show_users: true}), data);
        const hidden = sessionsModel(options({show_users: false}), data);
        assert(JSON.stringify(shown).includes('alice'));
        assert(!JSON.stringify(hidden).includes('alice'));
        assert(!JSON.stringify(hidden).includes('bob'));
        assert(!JSON.stringify(hidden).includes('carol'));
    });

    it('applies poster visibility per widget without mutating the data', () => {
        const data = {sessions: [{
            type: 'movie', title: 'Sintel', year: 2010, state: 'playing',
            user: 'alice', player: 'TV', decision: 'direct-play', progress: 0.5,
            thumb: '/library/metadata/1/thumb/2', art_path: '/tmp/poster.img',
        }]};
        const withArt = sessionsModel(options({show_art: true}), data);
        assertEqual(withArt.rows[0].poster, true);
        assertEqual(withArt.rows[0].artPath, '/tmp/poster.img');
        const withoutArt = sessionsModel(options({show_art: false}), data);
        assertEqual(withoutArt.rows[0].poster, false);
        assertEqual(withoutArt.rows[0].artPath, undefined);
        assertEqual(data.sessions[0].art_path, '/tmp/poster.img');
    });

    it('labels rows and counts buffering separately from paused', () => {
        const data = {sessions: [
            {type: 'movie', title: 'Sintel', year: 2010, state: 'playing',
                user: 'alice', player: 'TV', decision: 'direct-play', progress: 0.5},
            {type: 'episode', title: 'Pilot', series: 'Show', season: 1, episode: 1,
                state: 'paused', user: 'bob', player: 'Phone', decision: 'transcode'},
            {type: 'track', title: 'Song', artist: 'Artist', album: 'Album',
                state: 'buffering', user: 'carol', player: 'Speaker', decision: 'direct-stream'},
        ]};
        const model = sessionsModel(options(), data);
        assertEqual(model.headline, '3');
        assertEqual(model.headlineDetail, '1 playing · 1 paused · 1 buffering');
        assertEqual(model.rows.map(row => row.label), [
            'Sintel (2010)', 'Show · S01E01 · Pilot', 'Artist · Song · Album',
        ]);
        assertEqual(model.rows[1].value, 'Paused');
        assertEqual(model.rows[2].value, 'Buffering');
        assertEqual(model.rows[2].detail, 'carol · Speaker · Direct stream');
    });

    it('routes through liveModel and keeps stale sessions distinct', () => {
        const now = new Date('2026-12-27T00:00:00Z');
        const data = {...parsedFixture('plex-movie.json'), updated_at: 1};
        const model = liveModel('plex', options(), now, data, '24h');
        assertEqual(model.rows[0].label, 'Sintel (2010)');
        const stale = cardModel(sessionWidget(), {}, {get: () => []}, now, data, '24h');
        assertEqual(stale.stale, true);
        assertEqual(stale.value, undefined);
        assertEqual(stale.rows.length, 1);
    });
});

describe('cache identity, redaction, and polling', () => {
    it('keeps Tautulli secrets and URLs out of cache identity', () => {
        const key = sessionCacheKey('tautulli', 'http://tautulli.test:8181/', 'api-key');
        assert(key.startsWith('sessions:tautulli:'));
        assert(!key.includes('api-key'));
        assert(!key.includes('http'));
        assert(!key.includes('tautulli.test'));
        assertEqual(key, sessionCacheKey('tautulli', 'http://tautulli.test:8181', 'api-key'),
            'trailing slash changed the identity');
        assert(key !== sessionCacheKey('tautulli', 'http://tautulli.test:8181', 'other'));
        assert(key !== sessionCacheKey('tautulli', 'http://other.test:8181', 'api-key'));
        assert(key !== sessionCacheKey('plex', 'http://tautulli.test:8181', 'api-key'));
        const name = posterCacheName('plex', 'http://plex.test:32400', '/thumb');
        assert(/^[0-9a-f]{64}\.img$/.test(name));
        assert(!name.includes('token'));
        assert(posterPath('plex', 'http://plex.test:32400', '/thumb').startsWith(posterDirectory()));
    });

    it('names poster files deterministically without server or user data', () => {
        const args = ['plex', 'http://plex.test:32400', '/library/metadata/1/thumb/2'];
        const name = posterCacheName(...args);
        assertEqual(name, posterCacheName(...args));
        assert(name !== posterCacheName('tautulli', args[1], args[2]));
        assert(name !== posterCacheName('plex', args[1], '/other'));
        assert(name !== posterCacheName('plex', 'http://other.test:32400', args[2]));
        const path = posterPath(...args);
        assert(path.startsWith(`${posterDirectory()}/`));
        assert(!path.includes('plex.test'));
        assert(!path.includes('library'));
        assert(!path.includes('alice'));
    });

    it('prunes the poster cache by oldest file, count, and bytes', () => {
        const countDir = tempDir();
        const byteDir = tempDir();
        try {
            for (let index = 0; index < 8; index++)
                cacheFile(countDir, `poster-${index}.img`, 100, 1000 + index);
            assertEqual(prunePosterCache(countDir, {maxFiles: 3, maxBytes: 1024 * 1024}), 5);
            assertEqual(directoryEntries(countDir),
                ['poster-5.img', 'poster-6.img', 'poster-7.img']);

            for (let index = 0; index < 6; index++)
                cacheFile(byteDir, `bytes-${index}.img`, 100, 2000 + index);
            assertEqual(prunePosterCache(byteDir, {maxFiles: 100, maxBytes: 250}), 4);
            assertEqual(directoryEntries(byteDir), ['bytes-4.img', 'bytes-5.img']);
            assertEqual(prunePosterCache(byteDir, {maxFiles: 100, maxBytes: 200}), 0,
                'an exactly-full cache should not be pruned');
        } finally {
            removeTree(countDir);
            removeTree(byteDir);
        }
    });

    it('redacts query, JSON, form, and X-Plex-Token diagnostics', () => {
        assertEqual(redactUrl('http://t:8181/api/v2?apikey=secret&cmd=activity'),
            'http://t:8181/api/v2?apikey=REDACTED&cmd=activity');
        assertEqual(redactUrl('http://p:32400/photo/:/transcode?X-Plex-Token=secret&width=96'),
            'http://p:32400/photo/:/transcode?X-Plex-Token=REDACTED&width=96');
        assertEqual(redactBody('{"apikey":"secret"}'), '{"apikey":"REDACTED"}');
        assertEqual(redactBody('apikey=secret&cmd=activity'), 'apikey=REDACTED&cmd=activity');
        assertEqual(redactBody('apikey=secret', ['secret']), 'apikey=REDACTED');
    });

    it('redacts literal, URL-encoded, and form-encoded secrets', () => {
        const secret = 'a b&c';
        assertEqual(redactText(`value=${encodeURIComponent(secret)}`, [secret]),
            'value=REDACTED');
        assertEqual(redactText('value=a+b%26c', [secret]), 'value=REDACTED');
        assertEqual(redactText('X-Plex-Token: secret\nAccept: application/json', ['secret']),
            'X-Plex-Token: REDACTED\nAccept: application/json');
        const request = tautulli.request('http://tautulli.test:8181', secret);
        assert(request.url.includes('apikey=a%20b%26c'));
        assert(!request.diagnostic.includes(secret));
        assert(!request.diagnostic.includes('a%20b%26c'));
        assert(request.diagnostic.includes('apikey=REDACTED'));
        const plexRequest = plex.request('http://plex.test:32400', secret);
        assertEqual(plexRequest.headers['X-Plex-Token'], secret);
        assert(!plexRequest.url.includes(secret));
        assert(!plexRequest.diagnostic.includes(secret));
    });

    it('clamps the effective poll interval to 5-60 seconds', () => {
        assertEqual(pollInterval(10), 10);
        assertEqual(pollInterval(0.25), 5);
        assertEqual(pollInterval(1), 5);
        assertEqual(pollInterval(120), 60);
        assertEqual(pollInterval(0), 10);
        assertEqual(pollInterval(undefined), 10);
        assertEqual(pollInterval('garbage'), 10);
    });

    it('applies the clamped poll interval to the fetch cache', async () => {
        await withoutHostOverrides(async () => {
            const calls = [];
            const online = new Online(() => {}, {
                fetch: () => Promise.resolve([200, fixture('plex-movie.json')]),
                secret: () => 'token',
            });
            online._get = (key, widget, _producer, minimum) => {
                calls.push({key, refresh: widget.refresh, minimum});
                return null;
            };
            for (const [refresh, expected] of [[0.25, 5], [120, 60], [undefined, 10], [15, 15]]) {
                const widget = sessionWidget();
                widget.refresh = refresh;
                online.data(widget);
                const call = calls[calls.length - 1];
                assertEqual(call.refresh, expected);
                assertEqual(call.minimum, expected);
                assert(call.key.endsWith(`:${widget.id}`));
                assert(!call.key.includes('token'));
            }
            online.destroy();
        });
    });

    it('binds the secret to the provider and server address', () => {
        let binding = null;
        const online = new Online(() => {}, {
            fetch: () => Promise.resolve([null, new Uint8Array()]),
            secret: (id, name, bound) => {
                binding = bound;
                return 'secret';
            },
        });
        online._get = () => null;
        online.data(sessionWidget({media_provider: 'tautulli', url: 'http://t:8181'}));
        assertEqual(binding, 'tautulli|http://t:8181');
        online.destroy();
    });
});

describe('B1: poster surfaces trigger a repaint', () => {
    it('reports a change when a row poster finishes loading', () => {
        const parsed = parsedFixture('plex-movie.json');
        const session = {...parsed.sessions[0], art_path: '/tmp/poster.img'};
        const widget = sessionWidget({show_art: true});
        const data = {sessions: [session], updated_at: 1};
        let poster = null;
        let updates = 0;
        const scene = new Scene({
            stats: {snapshot: {}},
            online: {data: () => data},
            posterArt: () => poster,
            onUpdate: () => updates++,
        });
        scene.setConfig({appearance: {}, widgets: [widget]});
        const entry = scene.entry(widget.id);
        scene.update(entry);
        assertEqual(updates, 1);
        scene.update(entry);
        assertEqual(updates, 1, 'unchanged model repainted');
        poster = {surface: true};
        scene.update(entry);
        assertEqual(updates, 2, 'loaded poster did not trigger a repaint');
        scene.destroy();
    });
});

describe('B2: truncated posters are not cached', () => {
    it('rejects a body at the 2 MiB cap and accepts a complete image', async () => {
        const dir = tempDir();
        try {
            await withEnv('XDG_CACHE_HOME', dir, async () => {
                const session = {thumb: '/library/metadata/1/thumb/1', title: 'Movie'};
                let size = MAX_POSTER_BYTES;
                const {fetch} = fakeFetch(url => (url.includes('/photo/:/transcode')
                    ? [200, new Uint8Array(size)] : [null, new Uint8Array()]));
                const online = onlineWith(fetch);
                let result = await online._sessionPosters(
                    plex, 'http://plex.test:32400', 'token', [session]);
                assertEqual(result[0].art_path, undefined);
                const path = posterPath('plex', 'http://plex.test:32400', session.thumb);
                assert(!GLib.file_test(path, GLib.FileTest.IS_REGULAR),
                    'truncated poster was cached');
                size = 4;
                result = await online._sessionPosters(
                    plex, 'http://plex.test:32400', 'token', [session]);
                assertEqual(result[0].art_path, path);
                assert(GLib.file_test(path, GLib.FileTest.IS_REGULAR));
                online.destroy();
            });
        } finally {
            removeTree(dir);
        }
    });
});

describe('B3: poster memory and files stay bounded and consistent', () => {
    it('re-fetches a poster whose file was deleted', async () => {
        const dir = tempDir();
        try {
            await withEnv('XDG_CACHE_HOME', dir, async () => {
                const session = {thumb: '/library/metadata/1/thumb/1', title: 'Movie'};
                let calls = 0;
                const {fetch} = fakeFetch(url => {
                    if (!url.includes('/photo/:/transcode'))
                        return [null, new Uint8Array()];
                    calls++;
                    return [200, new Uint8Array([1, 2, 3])];
                });
                const online = onlineWith(fetch);
                let result = await online._sessionPosters(
                    plex, 'http://plex.test:32400', 'token', [session]);
                const path = result[0].art_path;
                assert(path && GLib.file_test(path, GLib.FileTest.IS_REGULAR));
                GLib.unlink(path);
                result = await online._sessionPosters(
                    plex, 'http://plex.test:32400', 'token', [session]);
                assertEqual(calls, 2);
                assert(GLib.file_test(result[0].art_path, GLib.FileTest.IS_REGULAR));
                online.destroy();
            });
        } finally {
            removeTree(dir);
        }
    });

    it('bounds the in-memory map and drops entries for missing files', () => {
        const online = onlineWith(fakeFetch(() => [null, new Uint8Array()]).fetch);
        for (let index = 0; index < 60; index++)
            online._rememberPoster(`key-${index}`, `/tmp/missing-${index}`);
        assertEqual(online._posterPaths.size, POSTER_CACHE_FILES);
        assertEqual(online._forgetMissingPosters(), POSTER_CACHE_FILES);
        assertEqual(online._posterPaths.size, 0);
        online.destroy();
    });

    it('downloads in the background and attaches the poster on the next rebuild', async () => {
        const dir = tempDir();
        try {
            // The aggregate gate exports WIDGETRY_WEATHER_OFFLINE and
            // WIDGETRY_NO_HOST_ACCESS; this test needs the online path.
            await withoutHostOverrides(async () => {
                await withEnv('XDG_CACHE_HOME', dir, async () => {
                    let updates = 0;
                    const {fetch} = fakeFetch(url => {
                        if (url.endsWith('/status/sessions'))
                            return [200, fixture('plex-movie.json')];
                        if (url.includes('/photo/:/transcode'))
                            return [200, new Uint8Array([1, 2, 3])];
                        return [null, new Uint8Array()];
                    });
                    const online = new Online(() => updates++, {fetch, secret: () => 'token'});
                    const widget = sessionWidget({show_art: true});
                    online.data(widget);
                    assert(await waitFor(() => online.data(widget)?.sessions?.length === 1),
                        'sessions never arrived');
                    assert(await waitFor(() => online._posterPaths.size === 1),
                        'poster was not downloaded');
                    const data = online.data(widget);
                    assertEqual(data.sessions.length, 1);
                    assert(data.sessions[0].art_path);
                    assert(GLib.file_test(data.sessions[0].art_path, GLib.FileTest.IS_REGULAR));
                    assert(updates >= 1);
                    // The same cached sessions rendered with art off expose no path.
                    const withoutArt = sessionWidget({show_art: false});
                    withoutArt.id = widget.id;
                    assertEqual(online.data(withoutArt).sessions[0].art_path, undefined);
                    online.destroy();
                });
            });
        } finally {
            removeTree(dir);
        }
    });
});

describe('B4: transient failures keep the last good sessions', () => {
    it('shows stale sessions on a poll failure and auth immediately', async () => {
        await withEnv('WIDGETRY_WEATHER_OFFLINE', null, async () => {
            await withEnv('WIDGETRY_NO_HOST_ACCESS', null, async () => {
                let mode = 'ok';
                const {fetch} = fakeFetch(url => {
                    if (!url.endsWith('/status/sessions'))
                        return [null, new Uint8Array()];
                    if (mode === 'ok')
                        return [200, fixture('plex-movie.json')];
                    if (mode === 'down')
                        return [null, new Uint8Array()];
                    return [401, new Uint8Array()];
                });
                const online = onlineWith(fetch);
                const widget = sessionWidget();
                online.data(widget);
                await sleep(20);
                const first = online.data(widget);
                assertEqual(first.sessions.length, 1);
                mode = 'down';
                online.refresh(widget);
                online.data(widget);
                await sleep(20);
                const stale = online.data(widget);
                assertEqual(stale.sessions.length, 1);
                assertEqual(stale.stale, true);
                assertEqual(stale.last_error, 'unreachable');
                assertEqual(stale.error, undefined);
                const model = cardModel(widget, {}, {get: () => []},
                    new Date(), stale, '24h');
                assertEqual(model.stale, true);
                assertEqual(model.rows.length, 1);
                mode = 'auth';
                online.refresh(widget);
                online.data(widget);
                await sleep(20);
                const auth = online.data(widget);
                assertEqual(auth.error, 'auth');
                assertEqual(auth.sessions, undefined);
                // Auth cleared the last good list, so a later transient
                // failure cannot resurrect it.
                mode = 'down';
                online.refresh(widget);
                online.data(widget);
                await sleep(20);
                const afterAuth = online.data(widget);
                assertEqual(afterAuth.error, 'unreachable');
                assertEqual(afterAuth.sessions, undefined);
                online.destroy();
            });
        });
    });
});

describe('per-widget settings and secret isolation', () => {
    it('uses each widget provider, secret binding, and display options', async () => {
        await withoutHostOverrides(async () => {
            const bindings = [];
            const {fetch} = fakeFetch(url => {
                if (url.includes('plex.test'))
                    return [200, fixture('plex-multiple.json')];
                if (url.includes('tautulli.test'))
                    return [200, fixture('tautulli-activity.json')];
                return [null, new Uint8Array()];
            });
            const online = new Online(() => {}, {
                fetch,
                secret: (id, name, bound) => {
                    bindings.push([id, name, bound]);
                    if (bound === 'plex|http://plex.test:32400')
                        return 'plex-secret';
                    if (bound === 'tautulli|http://tautulli.test:8181')
                        return 'tautulli-secret';
                    return '';
                },
            });
            const plexWidget = sessionWidget({
                media_provider: 'plex', url: 'http://plex.test:32400',
                show_users: true, show_art: false,
            });
            const tautulliWidget = sessionWidget({
                media_provider: 'tautulli', url: 'http://tautulli.test:8181',
                show_users: false, show_art: false,
            });
            online.data(plexWidget);
            online.data(tautulliWidget);
            assert(await waitFor(() => online._sessionGood.size === 2),
                'both widget fetches did not complete');
            const plexData = online.data(plexWidget);
            const tautulliData = online.data(tautulliWidget);
            assertEqual(plexData.provider, 'plex');
            assertEqual(tautulliData.provider, 'tautulli');
            assertEqual(plexData.sessions[0].title, 'Sintel');
            assertEqual(tautulliData.sessions[0].title, 'Sintel');
            assert(bindings.some(([id, name, bound]) => id === plexWidget.id &&
                name === 'token' && bound === 'plex|http://plex.test:32400'));
            assert(bindings.some(([id, name, bound]) => id === tautulliWidget.id &&
                name === 'token' && bound === 'tautulli|http://tautulli.test:8181'));
            const plexKey = online._keys.get(plexWidget.id);
            const tautulliKey = online._keys.get(tautulliWidget.id);
            assert(plexKey.startsWith('sessions:plex:'));
            assert(tautulliKey.startsWith('sessions:tautulli:'));
            assert(plexKey !== tautulliKey);
            assert(plexKey.endsWith(`:${plexWidget.id}`));
            assert(tautulliKey.endsWith(`:${tautulliWidget.id}`));
            assert(!plexKey.includes('plex-secret'));
            assert(!tautulliKey.includes('tautulli-secret'));
            // Display settings are per widget, and model building must not
            // mutate the cached session objects.
            const shown = sessionsModel(plexWidget.options, plexData);
            const hidden = sessionsModel(tautulliWidget.options, tautulliData);
            assert(JSON.stringify(shown).includes('alice'));
            assert(!JSON.stringify(hidden).includes('alice'));
            assert(!JSON.stringify(hidden).includes('bob'));
            // The live card path uses the same per-widget options.
            const now = new Date('2026-12-27T00:00:00Z');
            const shownCard = liveModel('plex', plexWidget.options, now, plexData, '24h');
            const hiddenCard = liveModel('plex', tautulliWidget.options, now, tautulliData, '24h');
            assert(JSON.stringify(shownCard).includes('alice'));
            assert(!JSON.stringify(hiddenCard).includes('alice'));
            assert(!JSON.stringify(hiddenCard).includes('bob'));
            assertEqual(tautulliData.sessions[0].user, 'alice');
            online.destroy();
        });
    });
});