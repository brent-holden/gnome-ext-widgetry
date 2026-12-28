// Plex, Tautulli, Jellyfin, and Emby now-playing providers, their shared
// session model, and the bounded poster cache.
//
// A provider is a plain object, like weatherproviders.js:
//   { id, name, secretName,
//     sessionsUrl(base, secret), headers(secret), request(base, secret),
//     parse(payload), activityUrl(base), posterRequest(base, secret, thumb) }
//
// Plex authenticates with the X-Plex-Token header, and Jellyfin/Emby use the
// X-Emby-Token header, so those tokens never appear in the request URL.
// Tautulli's API requires apikey in the query string: the key is on the wire,
// but request.diagnostic redacts it and the cache identity uses only a
// fingerprint. All four providers normalize to the same session shape so the
// card, model, and renderer path are shared.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {redactBody, redactUrl} from './http.js';
import {hostOf, isHttpUrl} from './sources.js';

export const DEFAULT_POLL = 10;
export const MIN_POLL = 5;
export const MAX_POLL = 60;
export const MAX_SESSIONS = 50;
export const MAX_POSTERS = 12;
// soupFetch caps every reply at exactly 2 MiB. A body at the cap may be a
// truncated image, so poster downloads must be strictly smaller.
export const MAX_POSTER_BYTES = 2 * 1024 * 1024;
export const POSTER_CACHE_FILES = 40;
export const POSTER_CACHE_BYTES = 32 * 1024 * 1024;
// Widget types whose rows can carry provider poster art. Both use the shared
// sessions model/renderer path; the desktop and prefs refresh these types
// when a poster finishes decoding.
export const SESSION_ART_TYPES = ['plex', 'jellyfin'];

// The effective poll interval for the generic per-widget refresh field.
export function pollInterval(refresh) {
    return Math.min(MAX_POLL, Math.max(MIN_POLL, Number(refresh) || DEFAULT_POLL));
}

const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
const clean = (value, maximum = 300) => (typeof value === 'string' || typeof value === 'number'
    ? String(value).replace(/\s+/g, ' ').trim().slice(0, maximum) : '');

function decodedValue(payload) {
    let data = payload;
    try {
        if (typeof data === 'string')
            data = JSON.parse(data);
        else if (data instanceof Uint8Array)
            data = JSON.parse(new TextDecoder().decode(data));
    } catch (_error) {
        return undefined;
    }
    return data;
}

function decoded(payload) {
    const data = decodedValue(payload);
    return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
}

function number(value) {
    if (typeof value === 'number' && Number.isFinite(value))
        return value;
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)))
        return Number(value);
    return null;
}

function integer(value) {
    const parsed = number(value);
    return parsed === null ? null : Math.trunc(parsed);
}

function milliseconds(value) {
    const parsed = number(value);
    return parsed === null ? null : Math.max(0, Math.round(parsed / 1000));
}

// Jellyfin and Emby report RunTimeTicks/PositionTicks in 100 ns units.
function ticks(value) {
    const parsed = number(value);
    return parsed === null ? null : Math.max(0, Math.round(parsed / 10000000));
}

function encoded(value) {
    try {
        return encodeURIComponent(value);
    } catch (_error) {
        // A lone surrogate cannot be sent in a URL; treat it as no value.
        return '';
    }
}

function percentFraction(value) {
    const parsed = number(value);
    return parsed === null ? null : clamp(parsed / 100, 0, 1);
}

function progressOf(position, duration, fallbackFraction) {
    if (position !== null && duration !== null && duration > 0)
        return clamp(position / duration, 0, 1);
    if (fallbackFraction === null || fallbackFraction === undefined)
        return null;
    return clamp(fallbackFraction, 0, 1);
}

// Plex and Tautulli report stream bandwidth in kilobits per second.
function kbps(value) {
    const parsed = number(value);
    return parsed === null || parsed < 0 ? null : parsed;
}

function locationOf(value) {
    const location = clean(value, 10).toLowerCase();
    return location === 'lan' || location === 'wan' ? location : '';
}

function flag(value) {
    return value === true || value === 1 || value === '1';
}

function stateOf(value) {
    const state = clean(value, 20).toLowerCase();
    if (state === 'play')
        return 'playing';
    if (state === 'pause')
        return 'paused';
    return state || 'playing';
}

// A base URL without a trailing slash, only for http(s). Empty when the
// configured address cannot be used.
export function serverBase(url) {
    const value = typeof url === 'string' ? url.trim().replace(/\/+$/, '') : '';
    return isHttpUrl(value) ? value : '';
}

// Poster paths are server-relative. A protocol-relative or whitespace-bearing
// value is not a poster path; it would let a response redirect the request.
function posterPathOf(thumb) {
    const value = clean(thumb, 500);
    if (!value.startsWith('/') || value.startsWith('//') || /[\s\x00-\x1f\x7f]/.test(value))
        return '';
    return value;
}

// -- Plex -----------------------------------------------------------------

function plexDecision(item) {
    const decisions = [];
    const transcode = item.TranscodeSession;
    if (transcode && typeof transcode === 'object') {
        for (const key of ['transcodeDecision', 'videoDecision', 'audioDecision'])
            decisions.push(clean(transcode[key], 40).toLowerCase());
    }
    const media = Array.isArray(item.Media) ? item.Media[0] : null;
    const part = media && Array.isArray(media.Part) ? media.Part[0] : null;
    decisions.push(clean(part?.decision, 40).toLowerCase());
    if (decisions.some(decision => decision.includes('transcode')))
        return 'transcode';
    if (decisions.some(decision => decision === 'directstream' ||
        decision === 'direct stream' || decision === 'copy'))
        return 'direct-stream';
    if (decisions.some(decision => decision === 'directplay' || decision === 'direct play'))
        return 'direct-play';
    return 'unknown';
}

// Hardware transcoding: Plex names the decoder/encoder it used, or reports a
// full hardware pipeline. A requested-but-unused accelerator does not count.
function plexHardware(item) {
    const transcode = item.TranscodeSession;
    if (!transcode || typeof transcode !== 'object' || Array.isArray(transcode))
        return false;
    return transcode.transcodeHwFullPipeline === true ||
        Boolean(clean(transcode.transcodeHwDecoding, 40)) ||
        Boolean(clean(transcode.transcodeHwEncoding, 40));
}

function plexSession(item, index) {
    const type = clean(item.type, 20).toLowerCase() || 'unknown';
    const session = {
        id: clean(item.sessionKey ?? item.Session?.id ?? item.ratingKey ?? index, 80),
        type,
        title: clean(item.title) || 'Unknown title',
        year: integer(item.year),
        series: clean(item.grandparentTitle),
        season: integer(item.parentIndex),
        episode: integer(item.index),
        artist: type === 'track' ? clean(item.grandparentTitle) : '',
        album: type === 'track' ? clean(item.parentTitle) : '',
        user: clean(item.User?.title ?? item.user),
        player: clean(item.Player?.title ?? item.Player?.product ?? item.player),
        state: stateOf(item.Player?.state ?? item.state),
        duration: milliseconds(item.duration),
        position: milliseconds(item.viewOffset),
        decision: plexDecision(item),
        thumb: posterPathOf(item.thumb),
        bandwidth: kbps(item.Session?.bandwidth),
        location: locationOf(item.Session?.location),
        hardware: plexHardware(item),
    };
    session.progress = progressOf(session.position, session.duration, percentFraction(item.progress));
    return session;
}

// Plex /status/sessions JSON (Accept: application/json). Returns null for a
// payload that is not a MediaContainer; an empty Metadata list is a valid
// "nobody is watching" response.
export function parsePlexSessions(payload) {
    const data = decoded(payload);
    const container = data?.MediaContainer;
    if (!container || typeof container !== 'object' || Array.isArray(container))
        return null;
    if (container.Metadata !== undefined && !Array.isArray(container.Metadata))
        return null;
    const sessions = [];
    const items = Array.isArray(container.Metadata) ? container.Metadata : [];
    for (const [index, item] of items.slice(0, MAX_SESSIONS).entries()) {
        if (!item || typeof item !== 'object' || Array.isArray(item))
            continue;
        sessions.push(plexSession(item, index));
    }
    return {sessions};
}

// -- Tautulli --------------------------------------------------------------

function tautulliDecision(item) {
    const decisions = [
        clean(item.transcode_decision, 40).toLowerCase(),
        clean(item.video_decision, 40).toLowerCase(),
        clean(item.audio_decision, 40).toLowerCase(),
        clean(item.stream_video_decision, 40).toLowerCase(),
        clean(item.stream_audio_decision, 40).toLowerCase(),
    ].filter(Boolean);
    if (decisions.some(decision => decision.includes('transcode')))
        return 'transcode';
    if (decisions.some(decision => decision === 'copy' ||
        decision === 'directstream' || decision.includes('direct stream')))
        return 'direct-stream';
    if (decisions.some(decision => decision === 'directplay' ||
        decision.includes('direct play')))
        return 'direct-play';
    return 'unknown';
}

function tautulliSession(item, index) {
    const type = clean(item.media_type, 20).toLowerCase() || 'unknown';
    const session = {
        id: clean(item.session_id ?? item.session_key ?? index, 80),
        type,
        title: clean(item.title) || 'Unknown title',
        year: integer(item.year),
        series: clean(item.grandparent_title),
        season: integer(item.parent_media_index),
        episode: integer(item.media_index),
        artist: type === 'track' ? clean(item.grandparent_title) : '',
        album: type === 'track' ? clean(item.parent_title) : '',
        user: clean(item.friendly_name) || clean(item.user),
        player: clean(item.player) || clean(item.product) || clean(item.platform),
        state: stateOf(item.state),
        duration: milliseconds(item.duration),
        position: milliseconds(item.view_offset),
        decision: tautulliDecision(item),
        thumb: posterPathOf(item.thumb),
        bandwidth: kbps(item.bandwidth),
        location: locationOf(item.location),
        hardware: flag(item.transcode_hw_decoding) || flag(item.transcode_hw_encoding) ||
            flag(item.transcode_hw_full_pipeline),
    };
    session.progress = progressOf(
        session.position, session.duration, percentFraction(item.progress_percent));
    return session;
}

// Tautulli's API can answer HTTP 200 with result "error" (for example an
// invalid apikey), so that is parsed as data rather than treated as success.
export function parseTautulliActivity(payload) {
    const data = decoded(payload);
    const response = data?.response;
    if (!response || typeof response !== 'object' || Array.isArray(response))
        return null;
    if (response.result !== 'success') {
        const message = clean(response.message, 200);
        const auth = /api[\s_-]?key|unauthori[sz]ed|invalid.*key|authentication/i.test(message);
        return {error: auth ? 'auth' : 'bad-reply'};
    }
    const body = response.data;
    if (!body || typeof body !== 'object' || Array.isArray(body))
        return null;
    if (body.sessions !== undefined && !Array.isArray(body.sessions))
        return null;
    const sessions = [];
    const items = Array.isArray(body.sessions) ? body.sessions : [];
    for (const [index, item] of items.slice(0, MAX_SESSIONS).entries()) {
        if (!item || typeof item !== 'object' || Array.isArray(item))
            continue;
        sessions.push(tautulliSession(item, index));
    }
    // Tautulli's own server-wide totals. They count every stream, not only
    // the MAX_SESSIONS parsed here; null when a field is absent.
    const totals = {
        streams: integer(body.stream_count),
        direct_play: integer(body.stream_count_direct_play),
        direct_stream: integer(body.stream_count_direct_stream),
        transcode: integer(body.stream_count_transcode),
        bandwidth: kbps(body.total_bandwidth),
        lan_bandwidth: kbps(body.lan_bandwidth),
        wan_bandwidth: kbps(body.wan_bandwidth),
    };
    return {sessions, stream_count: totals.streams ?? sessions.length, totals};
}

// -- Jellyfin / Emby --------------------------------------------------------
//
// Both servers expose /Sessions with the same shape: an array of session
// objects containing UserName, Client/DeviceName, PlayState and
// NowPlayingItem. Playback positions and runtimes are 100 ns ticks.

function mediaType(value) {
    const type = clean(value, 30).toLowerCase();
    if (type === 'audio' || type === 'audiobook')
        return 'track';
    if (type === 'tvchannel' || type === 'livetv')
        return 'live';
    return type || 'unknown';
}

function mediaDecision(item) {
    const method = clean(item.PlayState?.PlayMethod, 40).toLowerCase();
    if (method === 'transcode')
        return 'transcode';
    if (method === 'directstream')
        return 'direct-stream';
    if (method === 'directplay')
        return 'direct-play';
    // TranscodingInfo is only present while the server is transcoding.
    if (item.TranscodingInfo && typeof item.TranscodingInfo === 'object' &&
        !Array.isArray(item.TranscodingInfo))
        return 'transcode';
    return 'unknown';
}

function mediaThumb(item) {
    const id = clean(item.Id, 120);
    const tag = clean(item.ImageTags?.Primary, 120);
    if (id && tag) {
        return posterPathOf(`/Items/${encoded(id)}/Images/Primary` +
            `?maxWidth=96&maxHeight=96&tag=${encoded(tag)}`);
    }
    // Music often has no track image; fall back to the album cover.
    const albumId = clean(item.AlbumId, 120);
    const albumTag = clean(item.AlbumPrimaryImageTag, 120);
    if (albumId && albumTag) {
        return posterPathOf(`/Items/${encoded(albumId)}/Images/Primary` +
            `?maxWidth=96&maxHeight=96&tag=${encoded(albumTag)}`);
    }
    return '';
}

function mediaSession(item, index) {
    const now = item.NowPlayingItem && typeof item.NowPlayingItem === 'object' &&
        !Array.isArray(item.NowPlayingItem) ? item.NowPlayingItem : {};
    const play = item.PlayState && typeof item.PlayState === 'object' &&
        !Array.isArray(item.PlayState) ? item.PlayState : {};
    const type = mediaType(now.Type);
    const artists = Array.isArray(now.Artists) ? now.Artists : [];
    const artist = clean(artists[0]) || clean(now.AlbumArtist);
    const session = {
        id: clean(item.Id ?? item.DeviceId ?? index, 80),
        type,
        title: clean(now.Name) || 'Unknown title',
        year: integer(now.ProductionYear),
        series: type === 'episode' ? clean(now.SeriesName) : '',
        season: type === 'episode' ? integer(now.ParentIndexNumber) : null,
        episode: type === 'episode' ? integer(now.IndexNumber) : null,
        artist: type === 'track' ? artist : '',
        album: type === 'track' ? clean(now.Album) : '',
        user: clean(item.UserName),
        player: clean(item.DeviceName) || clean(item.Client),
        state: play.IsPaused === true ? 'paused' : 'playing',
        duration: ticks(now.RunTimeTicks),
        position: ticks(play.PositionTicks),
        decision: mediaDecision(item),
        thumb: mediaThumb(now),
    };
    // Use the raw ticks for the fraction; rounding the display seconds first
    // would turn 60.75/243 into 61/243.
    session.progress = progressOf(
        number(play.PositionTicks), number(now.RunTimeTicks), null);
    return session;
}

// Jellyfin/Emby list connected clients even when nothing is playing. Those
// entries have no NowPlayingItem (or only a NowViewingItem), so they must not
// become "Unknown title" playing rows or suppress the empty state.
function hasNowPlaying(item) {
    const now = item.NowPlayingItem;
    if (!now || typeof now !== 'object' || Array.isArray(now))
        return false;
    return Boolean(clean(now.Id, 120) || clean(now.Name) || clean(now.Type, 30));
}

// A normal reply is an array. Some reverse proxies answer HTTP 200 with an
// error object instead, so recognize the auth-shaped ones rather than calling
// them an unexpected reply; everything else malformed is a bad reply.
export function parseMediaSessions(payload) {
    const data = decodedValue(payload);
    if (Array.isArray(data)) {
        const sessions = [];
        for (const [index, item] of data.slice(0, MAX_SESSIONS).entries()) {
            if (!item || typeof item !== 'object' || Array.isArray(item))
                continue;
            if (!hasNowPlaying(item))
                continue;
            sessions.push(mediaSession(item, index));
        }
        return {sessions};
    }
    if (data && typeof data === 'object') {
        const status = Number(data.status ?? data.Status ?? data.statusCode);
        const message = [
            data.error, data.message, data.Message, data.ErrorCode,
            data.errorCode, data.title, data.detail, data.Detail,
        ].filter(value => typeof value === 'string' || typeof value === 'number')
            .join(' ');
        if (status === 401 || status === 403 ||
            /unauthori|forbidden|invalid.*(?:token|key)|api[\s_-]?key|access[\s_-]?token|authentic/i
                .test(message))
            return {error: 'auth'};
    }
    return null;
}

export const parseJellyfinSessions = parseMediaSessions;
export const parseEmbySessions = parseMediaSessions;

// -- Provider objects ------------------------------------------------------

export const plex = {
    id: 'plex',
    name: 'Plex',
    secretName: 'token',
    sessionsUrl(base) {
        return `${serverBase(base)}/status/sessions`;
    },
    headers(token) {
        return {Accept: 'application/json', 'X-Plex-Token': token};
    },
    request(base, token) {
        const url = plex.sessionsUrl(base);
        return {
            url,
            method: 'GET',
            headers: plex.headers(token),
            body: null,
            // The token is a header, not a URL; keep it out of diagnostics too.
            diagnostic: redactUrl(url, [token]),
        };
    },
    parse: parsePlexSessions,
    activityUrl(base) {
        return `${serverBase(base)}/web/index.html#!/activity`;
    },
    posterRequest(base, token, thumb) {
        const root = serverBase(base);
        const path = posterPathOf(thumb);
        if (!root || !path)
            return null;
        // Ask Plex's transcoder for a small image instead of the original
        // multi-megabyte artwork. The token stays in the header.
        return {
            url: `${root}/photo/:/transcode?width=96&height=96&minSize=1&url=${encodeURIComponent(path)}`,
            headers: plex.headers(token),
        };
    },
};

export const tautulli = {
    id: 'tautulli',
    name: 'Tautulli',
    secretName: 'api_key',
    sessionsUrl(base, apiKey) {
        return `${serverBase(base)}/api/v2?apikey=${encodeURIComponent(apiKey)}&cmd=activity`;
    },
    headers() {
        return {Accept: 'application/json'};
    },
    request(base, apiKey) {
        const url = tautulli.sessionsUrl(base, apiKey);
        return {
            url,
            method: 'GET',
            headers: tautulli.headers(),
            body: null,
            // Tautulli requires the key in the query string. It is on the
            // wire, but never in diagnostics or cache identity.
            diagnostic: redactUrl(url, [apiKey]),
        };
    },
    parse: parseTautulliActivity,
    activityUrl(base) {
        // Tautulli shows current activity on its Home page.
        return `${serverBase(base)}/home`;
    },
    posterRequest(base, apiKey, thumb) {
        const root = serverBase(base);
        const path = posterPathOf(thumb);
        if (!root || !path)
            return null;
        return {
            url: `${root}/api/v2?apikey=${encodeURIComponent(apiKey)}` +
                `&cmd=pms_image_proxy&img=${encodeURIComponent(path)}&width=96&height=96`,
            headers: {Accept: 'image/*'},
        };
    },
};

function mediaHeaders(token) {
    return {Accept: 'application/json', 'X-Emby-Token': token};
}

function mediaPosterRequest(base, token, thumb) {
    const root = serverBase(base);
    const path = posterPathOf(thumb);
    if (!root || !path)
        return null;
    return {
        url: `${root}${path}`,
        headers: {Accept: 'image/*', 'X-Emby-Token': token},
    };
}

export const jellyfin = {
    id: 'jellyfin',
    name: 'Jellyfin',
    secretName: 'api_key',
    sessionsUrl(base) {
        return `${serverBase(base)}/Sessions`;
    },
    headers: mediaHeaders,
    request(base, token) {
        const url = jellyfin.sessionsUrl(base);
        return {
            url,
            method: 'GET',
            headers: jellyfin.headers(token),
            body: null,
            // The token is a header, not a URL; keep it out of diagnostics too.
            diagnostic: redactUrl(url, [token]),
        };
    },
    parse: parseJellyfinSessions,
    activityUrl(base) {
        return `${serverBase(base)}/web/index.html#!/home`;
    },
    posterRequest: mediaPosterRequest,
};

export const emby = {
    id: 'emby',
    name: 'Emby',
    secretName: 'api_key',
    sessionsUrl(base) {
        return `${serverBase(base)}/Sessions`;
    },
    headers: mediaHeaders,
    request(base, token) {
        const url = emby.sessionsUrl(base);
        return {
            url,
            method: 'GET',
            headers: emby.headers(token),
            body: null,
            // The token is a header, not a URL; keep it out of diagnostics too.
            diagnostic: redactUrl(url, [token]),
        };
    },
    parse: parseEmbySessions,
    activityUrl(base) {
        return `${serverBase(base)}/web/index.html#!/home.html`;
    },
    posterRequest: mediaPosterRequest,
};

export const SESSION_PROVIDERS = [plex, tautulli, jellyfin, emby];

export function providerFor(id) {
    return SESSION_PROVIDERS.find(provider => provider.id === id) ?? plex;
}

// A short, non-reversible identity for cache keys. The raw secret is never
// part of a key.
export function secretFingerprint(secret) {
    return secret
        ? GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, String(secret), -1).slice(0, 12)
        : '-';
}

export function sessionCacheKey(provider, base, secret) {
    const id = typeof provider === 'string' ? provider : provider?.id ?? 'plex';
    return `sessions:${id}:${secretFingerprint(serverBase(base))}:${secretFingerprint(secret)}`;
}

// -- Poster cache ----------------------------------------------------------
//
// Posters live in $XDG_CACHE_HOME/widgetry/posters (private, like the weather
// cache). The filename is a SHA-256 of provider/server/thumbnail, so neither a
// token nor a user name can appear in a path. The cache is bounded by file
// count and total bytes; the oldest entries are removed first.

export function posterDirectory() {
    return GLib.build_filenamev([
        GLib.getenv('XDG_CACHE_HOME') || GLib.get_user_cache_dir(), 'widgetry', 'posters',
    ]);
}

export function posterCacheKey(provider, base, thumb) {
    const id = typeof provider === 'string' ? provider : provider?.id ?? 'plex';
    return `${id}|${serverBase(base)}|${posterPathOf(thumb)}`;
}

export function posterCacheName(provider, base, thumb) {
    const digest = GLib.compute_checksum_for_string(
        GLib.ChecksumType.SHA256, posterCacheKey(provider, base, thumb), -1);
    return `${digest}.img`;
}

export function posterPath(provider, base, thumb) {
    return GLib.build_filenamev([posterDirectory(), posterCacheName(provider, base, thumb)]);
}

export function prunePosterCache(directory = posterDirectory(), {
    maxFiles = POSTER_CACHE_FILES, maxBytes = POSTER_CACHE_BYTES,
} = {}) {
    let names;
    try {
        const dir = GLib.Dir.open(directory, 0);
        names = [];
        for (let name = dir.read_name(); name !== null; name = dir.read_name())
            names.push(name);
        dir.close();
    } catch (_error) {
        return 0;
    }
    const entries = [];
    for (const name of names) {
        const path = GLib.build_filenamev([directory, name]);
        try {
            const info = Gio.File.new_for_path(path).query_info(
                'standard::type,standard::size,time::modified', Gio.FileQueryInfoFlags.NONE, null);
            if (info.get_file_type() !== Gio.FileType.REGULAR)
                continue;
            entries.push({
                path,
                size: info.get_size(),
                modified: info.get_modification_date_time()?.to_unix() ?? 0,
            });
        } catch (_error) {
            // Removed or unreadable while pruning.
        }
    }
    entries.sort((a, b) => a.modified - b.modified || a.path.localeCompare(b.path));
    let count = entries.length;
    let bytes = entries.reduce((sum, entry) => sum + entry.size, 0);
    let removed = 0;
    for (const entry of entries) {
        if (count <= maxFiles && bytes <= maxBytes)
            break;
        try {
            GLib.unlink(entry.path);
            removed++;
            count--;
            bytes -= entry.size;
        } catch (_error) {
            // A cache file we cannot remove is left for the next pass.
        }
    }
    return removed;
}

export function writePoster(path, bytes, cancellable = null) {
    GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o700);
    return new Promise(resolve => {
        Gio.File.new_for_path(path).replace_contents_bytes_async(new GLib.Bytes(bytes), null, false,
            Gio.FileCreateFlags.REPLACE_DESTINATION, cancellable, (file, result) => {
                let ok = false;
                try {
                    file.replace_contents_finish(result);
                    ok = true;
                } catch (_error) {
                    // A cache miss next time, nothing worse.
                }
                resolve(ok);
            });
    });
}

// -- Shared model ----------------------------------------------------------

const STATE_LABELS = {playing: 'Playing', paused: 'Paused', buffering: 'Buffering'};
const DECISION_LABELS = {
    'direct-play': 'Direct play',
    'direct-stream': 'Direct stream',
    transcode: 'Transcode',
};

export function sessionStateLabel(session) {
    const state = session?.state ?? 'playing';
    if (STATE_LABELS[state])
        return STATE_LABELS[state];
    const text = clean(state, 30);
    return text ? text.charAt(0).toUpperCase() + text.slice(1) : 'Playing';
}

export function decisionLabel(decision) {
    return DECISION_LABELS[decision] ?? '';
}

// Movie, episode, and music labels. Episodes keep the series and SxxEyy
// identity; tracks keep artist and album.
export function sessionTitle(session) {
    const title = session?.title || 'Unknown title';
    if (session?.type === 'episode') {
        const season = session.season !== null && session.season !== undefined
            ? String(session.season).padStart(2, '0') : '';
        const episode = session.episode !== null && session.episode !== undefined
            ? String(session.episode).padStart(2, '0') : '';
        const code = season && episode ? `S${season}E${episode}` : '';
        return [session.series, code, title].filter(Boolean).join(' · ');
    }
    if (session?.type === 'track')
        return [session.artist, title, session.album].filter(Boolean).join(' · ');
    if (session?.type === 'movie' && session.year)
        return `${title} (${session.year})`;
    return title;
}

// The big-layout failure model; the server load card reuses its wording.
export function sessionProblem(error, provider, link) {
    const secret = `${provider.name} ${provider.secretName === 'api_key' ? 'API key' : 'token'}`;
    const messages = {
        'no-token': [`Add a ${secret}`, `Enter your ${secret} in Widgetry`],
        'offline': ['Offline', `Reconnect to check ${provider.name}`],
        'auth': ['Sign-in failed', `${provider.name} did not accept the ${secret}`],
        'unreachable': ['Offline', `Can't reach ${provider.name}`],
        'bad-reply': ['Unexpected reply', `${provider.name} sent something Widgetry can't read`],
        'rate-limited': ['Rate limited', `${provider.name} asked Widgetry to slow down`],
        'blocked': ['Redirect blocked', `${provider.name} redirected to another host`],
        'not-found': ['Not found', `${provider.name} doesn't know that`],
    };
    const [value, primary] = messages[error] ?? ['Error', `${provider.name} request failed`];
    const model = {layout: 'big', value, primary};
    if (link)
        model.link = link;
    return model;
}

export function sessionsModel(options, data, _now = new Date()) {
    const provider = providerFor(options?.media_provider);
    const base = serverBase(options?.url);
    const link = base ? provider.activityUrl(base) : null;
    if (!base) {
        return {
            layout: 'big',
            value: 'Add your server',
            primary: `Enter your ${provider.name} address in Widgetry`,
        };
    }
    if (data === null || data === undefined)
        return {layout: 'list', rows: [], empty: `Connecting to ${provider.name}…`, link};
    if (data.error)
        return sessionProblem(data.error, provider, link);
    const sessions = Array.isArray(data.sessions) ? data.sessions : [];
    if (!sessions.length) {
        return {
            layout: 'big',
            value: 'Nobody is watching',
            primary: `No active sessions on ${provider.name}`,
            empty: 'Nobody is watching',
            link,
        };
    }
    const showUsers = options?.show_users !== false;
    const showArt = options?.show_art !== false;
    const rows = sessions.slice(0, 20).map(session => {
        const parts = [];
        if (showUsers && session.user)
            parts.push(session.user);
        if (session.player)
            parts.push(session.player);
        const decision = decisionLabel(session.decision);
        if (decision)
            parts.push(decision);
        const row = {
            label: sessionTitle(session),
            value: sessionStateLabel(session),
            detail: parts.join(' · '),
            link,
            poster: Boolean(showArt && session.thumb),
        };
        if (session.progress !== null && session.progress !== undefined)
            row.fraction = session.progress;
        if (row.poster && session.art_path)
            row.artPath = session.art_path;
        return row;
    });
    const playing = sessions.filter(session => session.state === 'playing').length;
    const paused = sessions.filter(session => session.state === 'paused').length;
    const buffering = sessions.filter(session => session.state === 'buffering').length;
    const other = sessions.length - playing - paused - buffering;
    const detail = [
        playing ? `${playing} playing` : '',
        paused ? `${paused} paused` : '',
        buffering ? `${buffering} buffering` : '',
        other > 0 ? `${other} other` : '',
    ].filter(Boolean).join(' · ');
    return {
        layout: 'list',
        rows,
        empty: 'Nobody is watching',
        link,
        headline: String(sessions.length),
        headlineDetail: detail,
        headlineGood: true,
    };
}

// The model path is shared with phase 6b; callers may use either name.
export const plexModel = sessionsModel;

// Used by online.js to pin redirects to the configured server.
export function serverHost(base) {
    const root = serverBase(base);
    return root ? hostOf(root) : '';
}

// Short aliases for callers and tests.
export const PROVIDERS = SESSION_PROVIDERS;
export const parsePlex = parsePlexSessions;
export const parseTautulli = parseTautulliActivity;
export const parseJellyfin = parseJellyfinSessions;
export const parseEmby = parseEmbySessions;
export const buildSessionsModel = sessionsModel;

// Redaction is exported here too so diagnostics and tests have one import.
export {redactBody, redactUrl};