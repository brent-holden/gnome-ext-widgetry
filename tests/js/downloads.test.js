// Downloads card (SABnzbd, qBittorrent): phase 9a review fixes.
//
// B1 (blocking): a blocked redirect on a secondary request (SABnzbd history,
//     the qBittorrent torrent list or its fallback) must not throw; the card
//     keeps the primary data and records the blocked list/history.
// B2 (blocking): a rejected qBittorrent sign-in is not repeated every poll
//     (qBittorrent bans the address after a few failures). A new password,
//     a manual refresh, or destroy() clears the latch.
// N1: stale data expires; N2: a SABnzbd queue of individually paused items
//     is Paused.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

import {newWidget, normalizeConfig} from '../../gnome-extension/lib/config.js';
import {
    downloadsCacheKey, downloadsModel, fingerprint, formatEta, formatSize, formatSpeed,
    parseQbtLogin, parseQbtTorrents, parseQbtTransfer, parseSabHistory, parseSabQueue,
    parseTimeLeft, qbittorrent, qbtState, qbtStatus, sabError, sabnzbd, sessionCookie,
    staleLimit,
} from '../../gnome-extension/lib/downloads.js';
import {BLOCKED, REDACTED, soupFetch} from '../../gnome-extension/lib/http.js';
import {Online} from '../../gnome-extension/lib/online.js';
import {assert, assertEqual, describe, it} from './harness.js';
import {sleep, withEnv} from './helpers.js';

const DIR = 'tests/fixtures/services/downloads';
const fixture = name => JSON.parse(new TextDecoder().decode(GLib.file_get_contents(`${DIR}/${name}`)[1]));
const responses = fixture('responses.json');
const configs = fixture('configs.json');
const encode = value => new TextEncoder().encode(
    typeof value === 'string' ? value : JSON.stringify(value));
const SAB_KEY = 'sab-test-key/+=';
const PASSWORD = 'qbt wrong&pass=1';

async function withoutHostOverrides(body) {
    await withEnv('WIDGETRY_WEATHER_OFFLINE', null, async () => {
        await withEnv('WIDGETRY_NO_HOST_ACCESS', null, body);
    });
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

// Routes by URL substring; a route is a fixture name, a function returning
// one (or a [status, body] pair), or BLOCKED.
function router(routes) {
    const calls = [];
    const fetch = (url, request = {}) => {
        calls.push({url, options: request});
        for (const [match, route] of routes) {
            if (!url.includes(match))
                continue;
            const value = typeof route === 'function' ? route(url, request) : route;
            if (value === BLOCKED)
                return Promise.resolve([BLOCKED, new Uint8Array()]);
            if (Array.isArray(value))
                return Promise.resolve(value);
            const entry = responses[value];
            const result = [entry.status, encode(entry.body)];
            return Promise.resolve(request.includeHeaders ? [...result, entry.headers ?? {}] : result);
        }
        return Promise.resolve([404, encode('Not Found')]);
    };
    return {fetch, calls};
}

function loadWidget(config) {
    const widget = newWidget('downloads');
    widget.id = `downloads-${config}`;
    widget.options = {...widget.options, ...configs[config]};
    return widget;
}

// Runs one poll to completion and returns its data.
async function poll(online, widget, done = data => data !== null) {
    online.refresh(widget);
    online.data(widget);
    assert(await waitFor(() => done(online.data(widget))), 'poll did not finish');
    return online.data(widget);
}

describe('downloads: blocked secondary requests (B1)', () => {
    it('keeps the SABnzbd queue when history is redirected to another host', async () => {
        await withoutHostOverrides(async () => {
            const {fetch} = router([['mode=queue', 'sab-queue-downloading'], ['mode=history', BLOCKED]]);
            const online = new Online(() => {}, {fetch, secret: () => SAB_KEY});
            const widget = loadWidget('sabnzbd-default');
            const data = await poll(online, widget);
            assertEqual(data.state, 'downloading');
            assertEqual(data.history_error, 'blocked');
            assertEqual(data.history, null);
            assertEqual(downloadsModel(widget.options, data).headline, '10.0 MiB/s');
            online.destroy();
        });
    });

    it('keeps qBittorrent speeds when the torrent list is redirected', async () => {
        await withoutHostOverrides(async () => {
            const {fetch} = router([['/transfer/info', 'qbt-transfer'], ['/torrents/info', BLOCKED]]);
            const online = new Online(() => {}, {fetch, secret: () => null});
            const widget = loadWidget('qbittorrent-bypass');
            const data = await poll(online, widget);
            assertEqual(data.down_speed, 5242880);
            assertEqual(data.partial, true);
            assertEqual(data.list_error, 'blocked');
            assert(downloadsModel(widget.options, data).rows.some(row => row.label === 'Torrent list'));
            online.destroy();
        });
    });

    it('survives a blocked fallback after a too-large list', async () => {
        await withoutHostOverrides(async () => {
            const big = [200, new Uint8Array(2 * 1024 * 1024)];
            const {fetch, calls} = router([
                ['/transfer/info', 'qbt-transfer'],
                ['filter=all', () => big],
                ['filter=downloading', BLOCKED],
            ]);
            const online = new Online(() => {}, {fetch, secret: () => null});
            const widget = loadWidget('qbittorrent-bypass');
            const data = await poll(online, widget);
            assertEqual(data.partial, true);
            assertEqual(data.list_error, 'too-large');
            assert(calls.some(call => call.url.includes('filter=downloading')));
            online.destroy();
        });
    });
});

describe('downloads: rejected qBittorrent sign-in (B2)', () => {
    it('signs in once with a rejected password, not every poll', async () => {
        await withoutHostOverrides(async () => {
            let password = PASSWORD;
            const {fetch, calls} = router([
                ['/auth/login', (_url, request) => (request.body.includes('password=right')
                    ? 'qbt-login-ok' : 'qbt-login-fails')],
                ['/transfer/info', (_url, request) => (request.headers.Cookie
                    ? 'qbt-transfer-idle' : 'qbt-forbidden')],
                ['/torrents/info', 'qbt-torrents-seeding'],
            ]);
            const online = new Online(() => {}, {fetch, secret: () => password});
            const widget = loadWidget('qbittorrent-login');
            const logins = () => calls.filter(call => call.url.includes('/auth/login')).length;

            // Five more scheduled polls (the throttle expires, but no manual
            // refresh): none of them signs in again.
            let data = await poll(online, widget);
            assertEqual(data.error, 'auth');
            assertEqual(logins(), 1);
            for (let round = 0; round < 5; round++) {
                const key = [...online._downloadSignIn.keys()][0];
                online._throttle.expire(key);
                online.data(widget);
                // eslint-disable-next-line no-await-in-loop
                await sleep(20);
            }
            assertEqual(logins(), 1, 'a rejected password was sent again');
            assertEqual(online.data(widget).error, 'auth');

            // A manual refresh allows exactly one more attempt.
            data = await poll(online, widget, value => logins() === 2 && value !== null);
            assertEqual(data.error, 'auth');
            assertEqual(logins(), 2);

            // A new password is a new cache key and signs in, without a
            // manual refresh.
            password = 'right';
            online.data(widget);
            assert(await waitFor(() => online.data(widget)?.state === 'seeding'));
            assertEqual(logins(), 3);
            assertEqual(online._downloadSignIn.size, 1, 'the old latch is keyed to the old password');
            assert(!JSON.stringify([...online._downloadSignIn.keys()]).includes(PASSWORD));

            online.destroy();
            assertEqual(online._downloadSignIn.size, 0);
            assertEqual(online._downloadSessions.size, 0);
        });
    });

    it('latches a ban the same way', async () => {
        await withoutHostOverrides(async () => {
            const {fetch, calls} = router([
                ['/auth/login', 'qbt-login-banned'],
                ['/transfer/info', 'qbt-forbidden'],
            ]);
            const online = new Online(() => {}, {fetch, secret: () => PASSWORD});
            const widget = loadWidget('qbittorrent-login');
            const data = await poll(online, widget);
            assertEqual(data.error, 'banned');
            const key = [...online._downloadSignIn.keys()][0];
            online._throttle.expire(key);
            online.data(widget);
            await sleep(20);
            assertEqual(calls.filter(call => call.url.includes('/auth/login')).length, 1);
            assertEqual(downloadsModel(widget.options, online.data(widget)).value, 'Sign-in blocked');
            online.destroy();
        });
    });
});

describe('downloads: stale expiry and paused items (N1, N2)', () => {
    it('drops last good data older than the stale limit', async () => {
        await withoutHostOverrides(async () => {
            let down = false;
            const {fetch} = router([
                ['mode=queue', () => (down ? [null, new Uint8Array()] : 'sab-queue-downloading')],
                ['mode=history', 'sab-history-empty'],
            ]);
            const online = new Online(() => {}, {fetch, secret: () => SAB_KEY});
            const widget = loadWidget('sabnzbd-default');
            await poll(online, widget);
            down = true;
            let data = await poll(online, widget, value => value?.stale === true);
            assertEqual(data.state, 'downloading');
            for (const value of online._downloadGood.values())
                value.updated_at -= staleLimit(widget.refresh) + 1;
            data = await poll(online, widget, value => value?.error === 'unreachable');
            assertEqual(data.error, 'unreachable');
            online.destroy();
        });
    });

    it('calls a running queue of individually paused items Paused', () => {
        const body = JSON.parse(JSON.stringify(responses['sab-queue-downloading'].body));
        body.queue.kbpersec = '0.00';
        for (const slot of body.queue.slots)
            slot.status = 'Paused';
        assertEqual(parseSabQueue(encode(body)).state, 'paused');
        assertEqual(parseSabQueue(encode(responses['sab-queue-idle'].body)).state, 'idle');
    });
});

// -- Phase 9a test phase: parsers, redaction, cache identity, cookies, http.js --

const body = name => encode(responses[name].body);
const SID = 'SID=placeholderSessionCookie0123456789';
const QBT_OPTIONS = {download_client: 'qbittorrent', url: 'http://127.0.0.1:8080'};
const SAB_OPTIONS = {download_client: 'sabnzbd', url: 'http://127.0.0.1:8080'};

describe('downloads: SABnzbd queue fixtures', () => {
    it('reads a downloading queue with per-item states and categories', () => {
        const status = parseSabQueue(body('sab-queue-downloading'));
        assertEqual(status.client, 'sabnzbd');
        assertEqual(status.state, 'downloading');
        assertEqual(status.down_speed, 10240 * 1024);
        assertEqual(status.remaining_bytes, 9728 * 1024 ** 2);
        assertEqual(status.eta, 900);
        assertEqual(status.total, 3);
        assertEqual(status.low_disk, false);
        assertEqual(status.items.map(item => item.state), ['downloading', 'queued', 'paused']);
        // SABnzbd's '*' (default) category is not shown.
        assertEqual(status.items.map(item => item.category), ['tv', 'movies', '']);
        // A paused item has no ETA.
        assertEqual(status.items[2].eta, null);
        assertEqual(status.counts.downloading, 1);
        assertEqual(status.counts.queued, 1);
        assertEqual(status.counts.paused, 1);
        const model = downloadsModel(SAB_OPTIONS, status);
        assertEqual(model.headline, '10.0 MiB/s');
        assertEqual(model.headlineGood, true);
        assert(model.headlineDetail.startsWith('3 in queue · 9.5 GiB left · 15m left'), model.headlineDetail);
    });

    it('maps paused, idle, disk-full, stalled, and multi-day queues', () => {
        const paused = parseSabQueue(body('sab-queue-paused'));
        assertEqual([paused.state, paused.down_speed, paused.eta], ['paused', 0, null]);
        assertEqual(paused.items[0].state, 'paused');

        const idle = parseSabQueue(body('sab-queue-idle'));
        assertEqual([idle.state, idle.total, idle.items.length], ['idle', 0, 0]);
        assertEqual(downloadsModel(SAB_OPTIONS, idle).empty, 'Queue is empty');

        const full = parseSabQueue(body('sab-queue-disk-full'));
        assertEqual([full.state, full.low_disk], ['disk-full', true]);
        const fullModel = downloadsModel(SAB_OPTIONS, full);
        assertEqual(fullModel.headline, 'Disk full');
        assertEqual(fullModel.headlineGood, false);
        const disk = fullModel.rows.find(row => row.label === 'Disk space');
        assertEqual([disk.value, disk.tone, disk.detail], ['430 MiB free', 'bad', 'SABnzbd paused the queue']);

        const stalled = parseSabQueue(body('sab-queue-stalled'));
        assertEqual([stalled.state, stalled.down_speed], ['stalled', 0]);
        assertEqual(downloadsModel(SAB_OPTIONS, stalled).headlineGood, false);

        const long = parseSabQueue(body('sab-queue-long'));
        assertEqual(long.state, 'downloading');
        assertEqual(long.eta, 3 * 86400 + 9 * 3600 + 20 * 60);
        assertEqual(long.low_disk, true);
        const longModel = downloadsModel(SAB_OPTIONS, long);
        assert(longModel.headlineDetail.includes('3d 9h left'), longModel.headlineDetail);
        const warning = longModel.rows.find(row => row.label === 'Disk space');
        assertEqual([warning.tone, warning.detail], ['warn', 'Running low']);
    });

    it('reads history failures and shows at most two as rows', () => {
        const history = parseSabHistory(body('sab-history'));
        assertEqual(history.failures, 2);
        assertEqual(history.items.map(item => item.state), ['completed', 'error', 'error']);
        assertEqual(history.items[0].message, '', 'a completed item carries no failure message');
        assert(history.items[2].message.includes('disk is full'));
        assertEqual(parseSabHistory(body('sab-history-empty')), {items: [], failures: 0});

        const queue = parseSabQueue(body('sab-queue-idle'));
        queue.history = history;
        queue.failures = history.failures;
        const model = downloadsModel(SAB_OPTIONS, queue);
        const failed = model.rows.filter(row => row.value === 'Failed');
        assertEqual(failed.map(row => row.label), ['Example.Broken.Release', 'Example.Unpack.Error']);
        assert(failed.every(row => row.tone === 'bad'));
        assertEqual(model.headlineGood, false);
        assert(model.headlineDetail.includes('2 failed'));
    });

    it('classifies key errors, HTML, and 404 replies', () => {
        assertEqual(parseSabQueue(body('sab-auth-incorrect')), {error: 'auth'});
        assertEqual(parseSabQueue(body('sab-auth-required-403')), {error: 'auth'});
        assertEqual(parseSabQueue(body('sab-auth-text')), {error: 'auth'});
        assertEqual(parseSabHistory(body('sab-auth-incorrect')), {error: 'auth'});
        assertEqual(parseSabQueue(body('sab-malformed')), null);
        assertEqual(parseSabQueue(body('sab-not-found')), null);
        assertEqual(sabError(encode({status: false, error: 'Something else broke'})), 'bad-reply');
        assertEqual(sabError(body('sab-queue-downloading')), null);
        assertEqual(parseSabQueue(encode({queue: {slots: 'nope'}})), null);
        assertEqual(parseSabHistory(encode({history: {slots: {}}})), null);
    });

    it('parses SABnzbd time left forms', () => {
        assertEqual(parseTimeLeft('0:12:34'), 754);
        assertEqual(parseTimeLeft('1:02:03:04'), 86400 + 2 * 3600 + 3 * 60 + 4);
        assertEqual(parseTimeLeft('12:34'), 754);
        assertEqual(parseTimeLeft(''), null);
        assertEqual(parseTimeLeft('unknown'), null);
        assertEqual(parseTimeLeft('1:2:3:4:5'), null);
        assertEqual(parseTimeLeft(null), null);
    });
});

describe('downloads: qBittorrent fixtures (v4 and v5 state names)', () => {
    it('maps every state family, including qBittorrent 5 stopped* names', () => {
        const expected = {
            downloading: 'downloading', forcedDL: 'downloading', metaDL: 'downloading',
            forcedMetaDL: 'downloading', stalledDL: 'stalled', queuedDL: 'queued',
            pausedDL: 'paused', stoppedDL: 'paused', checkingDL: 'checking', checkingUP: 'checking',
            checkingResumeData: 'checking', allocating: 'checking', moving: 'checking',
            uploading: 'seeding', forcedUP: 'seeding', stalledUP: 'seeding', queuedUP: 'seeding',
            pausedUP: 'completed', stoppedUP: 'completed', error: 'error', missingFiles: 'error',
            unknown: 'other', '': 'other',
        };
        for (const [name, state] of Object.entries(expected))
            assertEqual(qbtState(name), state, name);
        assertEqual(qbtState(null), 'other');
    });

    it('counts a mixed list and drops the infinite ETA', () => {
        const torrents = parseQbtTorrents(body('qbt-torrents-mixed'));
        assertEqual(torrents.total, 13);
        assertEqual(torrents.counts, {
            downloading: 2, stalled: 1, queued: 1, paused: 2, checking: 1,
            seeding: 2, completed: 2, error: 2, other: 0,
        });
        const byName = Object.fromEntries(torrents.items.map(item => [item.name, item]));
        assertEqual(byName['example-stopped-v5.mkv'].state, 'paused');
        assertEqual(byName['example-done-v5.iso'].state, 'completed');
        assertEqual(byName['example-distro-amd64.iso'].eta, 410);
        assertEqual(byName['example-dataset.tar'].eta, null, '8640000 s means unknown');
        // Remaining bytes only count torrents that still need data.
        const incomplete = responses['qbt-torrents-mixed'].body
            .filter(t => ['downloading', 'stalledDL', 'queuedDL', 'metaDL', 'checkingDL'].includes(t.state))
            .reduce((sum, t) => sum + t.amount_left, 0);
        assertEqual(torrents.remaining_bytes, incomplete);

        const status = qbtStatus(parseQbtTransfer(body('qbt-transfer')), torrents);
        assertEqual(status.state, 'downloading');
        assertEqual(status.eta, Math.round(incomplete / 5242880));
        const model = downloadsModel({...QBT_OPTIONS, count: 10}, status);
        assertEqual(model.headline, '5.0 MiB/s');
        // Completed torrents are not rows; errors are listed first.
        assert(!model.rows.some(row => row.label.startsWith('example-done')));
        assertEqual(model.rows[0].tone, 'bad');
        // Active downloading wins the headline; errors are surfaced in the
        // detail and as bad rows. Without throughput, errors win.
        assertEqual(status.state, 'downloading');
        assert(model.headlineDetail.includes('2 errored'));
        const idle = qbtStatus(parseQbtTransfer(body('qbt-transfer-idle')), torrents);
        assertEqual(idle.state, 'error');
        assertEqual(downloadsModel(QBT_OPTIONS, idle).headlineGood, false);
    });

    it('maps seeding, stalled, paused (v4 + v5), empty, and fallback lists', () => {
        const transfer = parseQbtTransfer(body('qbt-transfer-idle'));
        const state = name => qbtStatus(transfer, parseQbtTorrents(body(name))).state;
        assertEqual(state('qbt-torrents-seeding'), 'seeding');
        assertEqual(state('qbt-torrents-stalled'), 'stalled');
        assertEqual(responses['qbt-torrents-paused'].body.map(t => t.state), ['pausedDL', 'stoppedDL']);
        assertEqual(state('qbt-torrents-paused'), 'paused');
        assertEqual(state('qbt-torrents-empty'), 'idle');
        assertEqual(parseQbtTorrents(body('qbt-torrents-malformed')), null);

        const seeding = qbtStatus(parseQbtTransfer(body('qbt-transfer')), parseQbtTorrents(body('qbt-torrents-seeding')));
        assertEqual(downloadsModel(QBT_OPTIONS, seeding).empty, 'Nothing downloading');

        const part = qbtStatus(parseQbtTransfer(body('qbt-transfer')),
            parseQbtTorrents(body('qbt-torrents-downloading-only')), {partial: true});
        assertEqual([part.state, part.partial], ['downloading', true]);

        // No list at all: the speed alone decides.
        const noList = qbtStatus(parseQbtTransfer(body('qbt-transfer')), null);
        assertEqual([noList.state, noList.partial], ['downloading', true]);
    });

    it('reads transfer info and flags a disconnected client', () => {
        assertEqual(parseQbtTransfer(body('qbt-transfer')),
            {down_speed: 5242880, up_speed: 1048576, connection: 'connected'});
        const off = parseQbtTransfer(body('qbt-transfer-disconnected'));
        assertEqual(off.connection, 'disconnected');
        const model = downloadsModel(QBT_OPTIONS, qbtStatus(off, parseQbtTorrents(body('qbt-torrents-empty'))));
        assert(model.headlineDetail.includes('no connection'));
        assertEqual(model.headlineGood, false);
        assertEqual(parseQbtTransfer(encode('Forbidden')), null);
        assertEqual(parseQbtTransfer(encode({dl_info_speed: -1})), null);
    });
});

describe('downloads: formatting', () => {
    it('formats binary sizes and speeds', () => {
        assertEqual(formatSize(0), '0 B');
        assertEqual(formatSize(1023), '1023 B');
        assertEqual(formatSize(1024), '1.0 KiB');
        assertEqual(formatSize(1536), '1.5 KiB');
        assertEqual(formatSize(150 * 1024 ** 2), '150 MiB');
        assertEqual(formatSize(1024 ** 3), '1.0 GiB');
        assertEqual(formatSize(2.5 * 1024 ** 4), '2.5 TiB');
        assertEqual(formatSize(-1), '–');
        assertEqual(formatSize('nope'), '–');
        assertEqual(formatSpeed(5242880), '5.0 MiB/s');
        assertEqual(formatSpeed(0), '0 B/s');
        assertEqual(formatSpeed(NaN), '–');
        assertEqual(formatSpeed(-5), '–');
    });

    it('formats ETAs, with ∞ for unknown', () => {
        assertEqual(formatEta(0), '<1m');
        assertEqual(formatEta(59), '<1m');
        assertEqual(formatEta(60), '1m');
        assertEqual(formatEta(754), '12m');
        assertEqual(formatEta(2 * 3600 + 5 * 60), '2h 05m');
        assertEqual(formatEta(3 * 86400 + 4 * 3600 + 59), '3d 4h');
        assertEqual(formatEta(null), '∞');
        assertEqual(formatEta(undefined), '∞');
        assertEqual(formatEta(-1), '∞');
        assertEqual(formatEta(Infinity), '∞');
    });
});

describe('downloads: secret redaction and cache identity', () => {
    it('keeps the SABnzbd key out of every diagnostic', () => {
        for (const request of [sabnzbd.queueRequest('http://127.0.0.1:8080/', SAB_KEY),
            sabnzbd.historyRequest('http://127.0.0.1:8080/', SAB_KEY)]) {
            assert(request.url.includes(`apikey=${encodeURIComponent(SAB_KEY)}`), 'the key is on the wire');
            assert(!request.diagnostic.includes(SAB_KEY));
            assert(!request.diagnostic.includes(encodeURIComponent(SAB_KEY)));
            assert(request.diagnostic.includes(`apikey=${REDACTED}`), request.diagnostic);
            assertEqual(request.headers.Authorization, undefined);
        }
        // A URL base is kept.
        assert(sabnzbd.queueRequest('http://192.0.2.20:8080/sabnzbd/', SAB_KEY).url
            .startsWith('http://192.0.2.20:8080/sabnzbd/api?mode=queue'));
    });

    it('keeps the qBittorrent password out of the sign-in diagnostic', () => {
        const request = qbittorrent.loginRequest('http://192.0.2.21:8080', 'admin', PASSWORD);
        assertEqual(request.method, 'POST');
        assertEqual(request.contentType, 'application/x-www-form-urlencoded');
        assertEqual(request.body, `username=admin&password=${encodeURIComponent(PASSWORD)}`);
        assert(!request.url.includes('password'));
        assert(!request.diagnostic.includes(PASSWORD));
        assert(!request.diagnostic.includes(encodeURIComponent(PASSWORD)));
        assert(request.diagnostic.includes(REDACTED));
        // Status URLs carry no secret; the cookie is a header only.
        const transfer = qbittorrent.transferRequest('http://192.0.2.21:8080', SID);
        assertEqual(transfer.headers.Cookie, SID);
        assert(!transfer.url.includes('SID') && !transfer.diagnostic.includes('SID'));
        assertEqual(qbittorrent.transferRequest('http://192.0.2.21:8080', '').headers.Cookie, undefined);
        assertEqual(qbittorrent.torrentsRequest('http://192.0.2.21:8080', SID, 'downloading').url,
            'http://192.0.2.21:8080/api/v2/torrents/info?filter=downloading');
    });

    it('builds cache keys from fingerprints only', () => {
        const key = downloadsCacheKey('qbittorrent', 'http://192.0.2.21:8080', 'admin', PASSWORD);
        for (const raw of [PASSWORD, encodeURIComponent(PASSWORD), 'admin', '192.0.2.21', '8080'])
            assert(!key.includes(raw), `cache key leaks ${raw}`);
        assert(/^downloads:qbittorrent:[0-9a-f]{12}:[0-9a-f]{12}:[0-9a-f]{12}$/.test(key), key);
        assertEqual(fingerprint(''), '-');
        assertEqual(fingerprint(null), '-');

        const sab = downloadsCacheKey('sabnzbd', 'http://127.0.0.1:8080', '', SAB_KEY);
        assert(!sab.includes(SAB_KEY) && !sab.includes(encodeURIComponent(SAB_KEY)));
        // Identity changes with the secret, address, and (qBittorrent) user name.
        assert(key !== downloadsCacheKey('qbittorrent', 'http://192.0.2.21:8080', 'admin', 'other'));
        assert(key !== downloadsCacheKey('qbittorrent', 'http://192.0.2.22:8080', 'admin', PASSWORD));
        assert(key !== downloadsCacheKey('qbittorrent', 'http://192.0.2.21:8080', 'root', PASSWORD));
        assertEqual(sab, downloadsCacheKey('sabnzbd', 'http://127.0.0.1:8080', 'ignored', SAB_KEY));
        assertEqual(sab, downloadsCacheKey('sabnzbd', 'http://127.0.0.1:8080/', '', SAB_KEY));
        assert(sab !== downloadsCacheKey('qbittorrent', 'http://127.0.0.1:8080', '', SAB_KEY));
    });

    it('never puts the SABnzbd key in card data or cache keys', async () => {
        await withoutHostOverrides(async () => {
            const {fetch, calls} = router([['mode=queue', 'sab-queue-downloading'], ['mode=history', 'sab-history']]);
            const online = new Online(() => {}, {fetch, secret: () => SAB_KEY});
            const widget = loadWidget('sabnzbd-default');
            const data = await poll(online, widget);
            assertEqual(data.failures, 2);
            assertEqual(calls.length, 2);
            for (const call of calls) {
                assertEqual(call.options.allowedHosts, ['127.0.0.1:8080']);
                assert(call.url.includes(`apikey=${encodeURIComponent(SAB_KEY)}`));
            }
            const exposed = JSON.stringify([data, downloadsModel(widget.options, data),
                [...online._downloadGood.keys()], [...online._downloadGood.values()]]);
            assert(!exposed.includes(SAB_KEY) && !exposed.includes(encodeURIComponent(SAB_KEY)));
            assert(!exposed.includes('apikey'));
            online.destroy();
        });
    });

    it('asks for a SABnzbd key without sending anything', async () => {
        await withoutHostOverrides(async () => {
            const {fetch, calls} = router([]);
            const online = new Online(() => {}, {fetch, secret: () => null});
            const widget = loadWidget('sabnzbd-default');
            const data = await poll(online, widget);
            assertEqual(data.error, 'no-token');
            assertEqual(calls.length, 0);
            assertEqual(downloadsModel(widget.options, data).value, 'Add an API key');
            online.destroy();
        });
    });

    it('maps a rejected SABnzbd key to auth and drops last good data', async () => {
        await withoutHostOverrides(async () => {
            let reply = 'sab-queue-downloading';
            const {fetch} = router([['mode=queue', () => reply], ['mode=history', 'sab-history-empty']]);
            const online = new Online(() => {}, {fetch, secret: () => SAB_KEY});
            const widget = loadWidget('sabnzbd-default');
            await poll(online, widget);
            reply = 'sab-auth-required-403';
            const data = await poll(online, widget, value => value?.error === 'auth');
            assertEqual(data.stale, undefined);
            assertEqual(online._downloadGood.size, 0);
            assertEqual(downloadsModel(widget.options, data).value, 'Sign-in failed');
            online.destroy();
        });
    });
});

describe('downloads: qBittorrent session cookie', () => {
    it('reads the session cookie from one or several Set-Cookie headers', () => {
        assertEqual(sessionCookie(responses['qbt-login-ok'].headers), SID);
        assertEqual(sessionCookie({'set-cookie': `other=1; path=/, ${SID}; HttpOnly`}), SID);
        assertEqual(sessionCookie({'set-cookie': `lang=en; Expires=Wed, 21 Oct 2026 07:28:00 GMT, ${SID}; path=/`}), SID);
        assertEqual(sessionCookie({'Set-Cookie': 'QBT_SID_8080=abc123; path=/'}), 'QBT_SID_8080=abc123');
        assertEqual(sessionCookie({'set-cookie': 'token=xyz; path=/'}), 'token=xyz');
        assertEqual(sessionCookie({'set-cookie': 'SID=bad value; path=/'}), '');
        assertEqual(sessionCookie({'set-cookie': 'SID=a\r\nX-Evil: 1'}), '');
        assertEqual(sessionCookie({}), '');
        assertEqual(sessionCookie(null), '');
    });

    it('classifies sign-in replies', () => {
        const login = name => parseQbtLogin(responses[name].status, body(name), responses[name].headers ?? {});
        assertEqual(login('qbt-login-ok'), {cookie: SID});
        assertEqual(login('qbt-login-fails'), {error: 'auth'});
        assertEqual(login('qbt-login-unauthorized'), {error: 'auth'});
        assertEqual(login('qbt-login-banned'), {error: 'banned'});
        assertEqual(parseQbtLogin(null, new Uint8Array(), {}), {error: 'unreachable'});
        assertEqual(parseQbtLogin(404, encode('Not Found'), {}), {error: 'not-found'});
        assertEqual(parseQbtLogin(500, encode('oops'), {}), {error: 'bad-reply'});
        // "Ok." without a cookie cannot be used.
        assertEqual(parseQbtLogin(200, encode('Ok.'), {}), {error: 'bad-reply'});
    });

    it('signs in once, sends the cookie only to the pinned host, and never exposes it', async () => {
        await withoutHostOverrides(async () => {
            const {fetch, calls} = router([
                ['/auth/login', 'qbt-login-ok'],
                ['/transfer/info', (_url, request) => (request.headers.Cookie === SID
                    ? 'qbt-transfer' : 'qbt-forbidden')],
                ['/torrents/info', (_url, request) => (request.headers.Cookie === SID
                    ? 'qbt-torrents-mixed' : 'qbt-forbidden')],
            ]);
            const online = new Online(() => {}, {fetch, secret: () => PASSWORD});
            const widget = loadWidget('qbittorrent-login');
            const data = await poll(online, widget);
            assertEqual(data.state, 'downloading');
            assertEqual(data.total, 13);

            const login = calls.find(call => call.url.includes('/auth/login'));
            assertEqual(login.options.method, 'POST');
            assertEqual(login.options.contentType, 'application/x-www-form-urlencoded');
            assertEqual(login.options.includeHeaders, true);
            assert(login.options.body.includes(`password=${encodeURIComponent(PASSWORD)}`));
            for (const call of calls) {
                assertEqual(call.options.allowedHosts, ['192.0.2.21:8080']);
                assert(call.url.startsWith('http://192.0.2.21:8080/'));
            }
            // Status requests are GETs without a body or form content type.
            for (const call of calls.filter(c => !c.url.includes('/auth/login'))) {
                assertEqual([call.options.method, call.options.body, call.options.contentType],
                    ['GET', null, undefined]);
            }

            // Next poll reuses the in-memory cookie: no second sign-in.
            const key = [...online._downloadSessions.keys()][0];
            online._throttle.expire(key);
            const before = calls.length;
            online.data(widget);
            assert(await waitFor(() => calls.length >= before + 2));
            await sleep(20);
            assertEqual(calls.filter(call => call.url.includes('/auth/login')).length, 1);
            assertEqual(calls[before].options.headers.Cookie, SID);

            const exposed = JSON.stringify([online.data(widget), downloadsModel(widget.options, online.data(widget)),
                [...online._downloadGood.keys()], [...online._downloadGood.values()],
                [...online._downloadSessions.keys()]]);
            for (const raw of ['placeholderSessionCookie', PASSWORD, encodeURIComponent(PASSWORD), 'admin'])
                assert(!exposed.includes(raw), `exposed ${raw}`);
            assertEqual(online._downloadSessions.get(key), SID);

            online.destroy();
            assertEqual(online._downloadSessions.size, 0);
        });
    });

    it('does not send one server\'s cookie to another address', async () => {
        await withoutHostOverrides(async () => {
            const {fetch, calls} = router([
                ['/auth/login', 'qbt-login-ok'],
                ['/transfer/info', (_url, request) => (request.headers.Cookie ? 'qbt-transfer-idle' : 'qbt-forbidden')],
                ['/torrents/info', 'qbt-torrents-empty'],
            ]);
            const online = new Online(() => {}, {fetch, secret: () => PASSWORD});
            const first = loadWidget('qbittorrent-login');
            await poll(online, first);
            const second = loadWidget('qbittorrent-login');
            second.id = 'downloads-other-host';
            second.options = {...second.options, url: 'http://192.0.2.99:8080'};
            const before = calls.length;
            await poll(online, second);
            const otherCalls = calls.slice(before);
            assert(otherCalls[0].url.startsWith('http://192.0.2.99:8080/api/v2/transfer/info'));
            assertEqual(otherCalls[0].options.headers.Cookie, undefined);
            for (const call of otherCalls)
                assertEqual(call.options.allowedHosts, ['192.0.2.99:8080']);
            assertEqual(online._downloadSessions.size, 2);
            online.destroy();
        });
    });

    it('signs in again once when the session expires', async () => {
        await withoutHostOverrides(async () => {
            let valid = SID;
            const {fetch, calls} = router([
                ['/auth/login', () => {
                    valid = SID;
                    return 'qbt-login-ok';
                }],
                ['/transfer/info', (_url, request) => (request.headers.Cookie === valid
                    ? 'qbt-transfer-idle' : 'qbt-forbidden')],
                ['/torrents/info', 'qbt-torrents-seeding'],
            ]);
            const online = new Online(() => {}, {fetch, secret: () => PASSWORD});
            const widget = loadWidget('qbittorrent-login');
            await poll(online, widget);
            valid = 'SID=expired';
            const key = [...online._downloadSessions.keys()][0];
            online._throttle.expire(key);
            online.data(widget);
            assert(await waitFor(() => calls.filter(call => call.url.includes('/auth/login')).length === 2));
            assert(await waitFor(() => online.data(widget)?.state === 'seeding'));
            assertEqual(calls.filter(call => call.url.includes('/auth/login')).length, 2);
            online.destroy();
        });
    });

    it('skips sign-in when qBittorrent bypasses authentication', async () => {
        await withoutHostOverrides(async () => {
            const {fetch, calls} = router([
                ['/transfer/info', 'qbt-transfer'],
                ['/torrents/info', 'qbt-torrents-seeding'],
            ]);
            const online = new Online(() => {}, {fetch, secret: () => null});
            const widget = loadWidget('qbittorrent-bypass');
            const data = await poll(online, widget);
            assertEqual(data.state, 'seeding');
            assert(!calls.some(call => call.url.includes('/auth/login')));
            assert(calls.every(call => call.options.headers.Cookie === undefined));
            online.destroy();
        });
    });

    it('asks to sign in when bypass is off and no credentials are set', async () => {
        await withoutHostOverrides(async () => {
            const {fetch, calls} = router([['/transfer/info', 'qbt-forbidden']]);
            const online = new Online(() => {}, {fetch, secret: () => null});
            const widget = loadWidget('qbittorrent-bypass');
            const data = await poll(online, widget);
            assertEqual(data.error, 'no-token');
            assert(!calls.some(call => call.url.includes('/auth/login')));
            assertEqual(downloadsModel(widget.options, data).value, 'Sign in');
            online.destroy();
        });
    });
});

describe('downloads: config and model edges', () => {
    it('resets an unknown client and refuses an address with userinfo', () => {
        const widget = newWidget('downloads');
        widget.options.download_client = 'transmission';
        const config = normalizeConfig({schema_version: 1, widgets: [widget]});
        assertEqual(config.widgets[0].options.download_client, 'sabnzbd');
        assertEqual(downloadsModel(configs['invalid-userinfo'], null).value, 'Invalid address');
        assertEqual(downloadsModel({...SAB_OPTIONS, url: ''}, null).value, 'Add your server');
        assertEqual(downloadsModel(SAB_OPTIONS, null).empty, 'Connecting to SABnzbd…');
    });

    it('never touches the network while offline', async () => {
        // tests/headless.sh sets WIDGETRY_WEATHER_OFFLINE/WIDGETRY_NO_HOST_ACCESS.
        await withEnv('WIDGETRY_NO_HOST_ACCESS', '1', async () => {
            const {fetch, calls} = router([]);
            const online = new Online(() => {}, {fetch, secret: () => SAB_KEY});
            const widget = loadWidget('sabnzbd-default');
            assertEqual(online.data(widget).error, 'offline');
            await sleep(20);
            assertEqual(calls.length, 0);
            online.destroy();
        });
    });
});

// -- lib/http.js: request content type and Set-Cookie collection -------------

function loopbackWorks(port) {
    try {
        new Gio.SocketClient({timeout: 2}).connect_to_host('127.0.0.1', port, null).close(null);
        return true;
    } catch (_error) {
        print('# skipped: no loopback network here');
        return false;
    }
}

function echoServer() {
    const server = new Soup.Server({});
    const seen = [];
    server.add_handler('/echo', (_server, msg) => {
        const headers = msg.get_request_headers();
        const request = msg.get_request_body().flatten();
        seen.push({
            method: msg.get_method(),
            contentType: headers.get_one('Content-Type'),
            body: new TextDecoder().decode(request.get_data() ?? new Uint8Array()),
        });
        msg.set_status(200, null);
        msg.get_response_headers().append('Set-Cookie', 'lang=en; path=/');
        msg.get_response_headers().append('Set-Cookie', `${SID}; HttpOnly; path=/`);
        msg.set_response('text/plain', Soup.MemoryUse.COPY, encode('Ok.'));
    });
    server.listen_local(0, Soup.ServerListenOptions.IPV4_ONLY);
    const port = server.get_uris()[0].get_port();
    return {seen, port, base: `http://127.0.0.1:${port}`, stop: () => server.disconnect()};
}

describe('downloads: lib/http.js content type and Set-Cookie', () => {
    it('labels form bodies, keeps JSON as the default, and joins Set-Cookie', async () => {
        await withoutHostOverrides(async () => {
            const server = echoServer();
            if (!loopbackWorks(server.port)) {
                server.stop();
                return;
            }
            const session = new Soup.Session({timeout: 5});
            const host = `127.0.0.1:${server.port}`;
            try {
                // Default callers: JSON content type, two-element result.
                const plain = await soupFetch(session, `${server.base}/echo`,
                    {method: 'POST', body: '{"a":1}', allowedHosts: [host]});
                assertEqual(plain.length, 2);
                assertEqual(plain[0], 200);
                assertEqual(server.seen[0].contentType, 'application/json');
                assertEqual(server.seen[0].body, '{"a":1}');

                const unpinned = await soupFetch(session, `${server.base}/echo`, {method: 'POST', body: 'x'});
                assertEqual(unpinned.length, 2);
                assertEqual(server.seen[1].contentType, 'application/json');

                // The qBittorrent sign-in path: form body and response headers.
                const login = qbittorrent.loginRequest(server.base, 'admin', PASSWORD);
                const [status, bytes, headers] = await soupFetch(session, `${server.base}/echo`, {
                    method: 'POST', body: login.body, contentType: login.contentType,
                    allowedHosts: [host], includeHeaders: true,
                });
                assertEqual(status, 200);
                assertEqual(new TextDecoder().decode(bytes), 'Ok.');
                assertEqual(server.seen[2].contentType, 'application/x-www-form-urlencoded');
                assertEqual(server.seen[2].body, login.body);
                // Both cookies survive; the session cookie is found behind another.
                assert(headers['set-cookie'].includes('lang=en'), headers['set-cookie']);
                assert(headers['set-cookie'].includes(SID), headers['set-cookie']);
                assertEqual(parseQbtLogin(status, bytes, headers), {cookie: SID});
                assertEqual(headers['content-type'], 'text/plain');

                // A GET sends no body (and so no content type).
                await soupFetch(session, `${server.base}/echo`, {allowedHosts: [host]});
                assertEqual([server.seen[3].method, server.seen[3].contentType], ['GET', null]);
            } finally {
                session.abort();
                server.stop();
            }
        });
    });
});
