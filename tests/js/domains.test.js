// Focused regression tests for the phase 5b review findings:
// notification baselines, date-only manual expiry, malformed RDAP payloads,
// invalid domain record lines, and the TLS certificate probe's state/security
// behavior against hermetic certificate fixtures and a local TLS server.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {normalizeConfig, recordErrors} from '../../gnome-extension/lib/config.js';
import {
    daysRemaining, domainsModel, expiryState, observeDomains, parseRdap, probeTls,
    rdapError, registrationInfo, tlsInfo,
} from '../../gnome-extension/lib/domains.js';
import {Notifier, memoryStore} from '../../gnome-extension/lib/notifier.js';
import {Online} from '../../gnome-extension/lib/online.js';
import {assert, assertEqual, describe, it} from './harness.js';
import {sleep, withEnv} from './helpers.js';

const NOW = Date.parse('2026-12-27T00:00:00Z') / 1000;
const DAY = 86400;
const encode = text => new TextEncoder().encode(text);

const HERE = GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]);
const ROOT = Gio.File.new_for_path(GLib.build_filenamev([HERE, '..', '..'])).get_path();
const DOMAIN_FIXTURES = GLib.build_filenamev([
    ROOT, 'tests', 'fixtures', 'services', 'domains',
]);
const CA_FILE = GLib.build_filenamev([DOMAIN_FIXTURES, 'ca.pem']);
const DOMAINS_MODULE = Gio.File.new_for_path(GLib.build_filenamev([
    ROOT, 'gnome-extension', 'lib', 'domains.js',
])).get_uri();
const FIXTURE_EXPIRY = {
    healthy: Date.parse('2027-03-01T00:00:00Z') / 1000,
    expiring: Date.parse('2027-01-05T00:00:00Z') / 1000,
    expired: Date.parse('2026-12-01T00:00:00Z') / 1000,
    wronghost: Date.parse('2027-03-01T00:00:00Z') / 1000,
};

// tests/headless.sh may run in a network namespace with loopback down. The
// local TLS server tests skip there; the pure fixture/threshold tests still
// run everywhere.
function loopbackAvailable() {
    let service = null;
    try {
        service = new Gio.SocketService();
        const port = service.add_any_inet_port(null);
        service.start();
        const connection = new Gio.SocketClient({timeout: 2})
            .connect_to_host('127.0.0.1', port, null);
        connection.close(null);
        return true;
    } catch (_error) {
        return false;
    } finally {
        try {
            service?.stop();
        } catch (_error) {
            // Already stopped.
        }
    }
}

// A hermetic TLS endpoint. It records connection attempts, completed
// handshakes, and any application bytes so tests can prove the probe makes a
// single verified connection and sends nothing after the handshake.
function localTlsServer(name) {
    const certificate = Gio.TlsCertificate.new_from_files(
        GLib.build_filenamev([DOMAIN_FIXTURES, `${name}.pem`]),
        GLib.build_filenamev([DOMAIN_FIXTURES, `${name}.key`]));
    const service = new Gio.SocketService();
    const state = {
        port: service.add_any_inet_port(null),
        connections: 0,
        handshakes: 0,
        bytes: 0,
        live: new Set(),
    };
    service.connect('incoming', (_service, connection) => {
        state.connections++;
        let tls;
        try {
            tls = Gio.TlsServerConnection.new(connection, certificate);
        } catch (_error) {
            return true;
        }
        state.live.add(tls);
        tls.handshake_async(GLib.PRIORITY_DEFAULT, null, (source, result) => {
            try {
                source.handshake_finish(result);
                state.handshakes++;
                const input = source.get_input_stream();
                input.read_bytes_async(4096, GLib.PRIORITY_DEFAULT, null,
                    (stream, readResult) => {
                        try {
                            state.bytes += stream.read_bytes_finish(readResult).get_size();
                        } catch (_error) {
                            // The probe closes immediately after the handshake.
                        }
                        state.live.delete(source);
                    });
            } catch (_error) {
                state.live.delete(source);
                try {
                    source.close(null);
                } catch (_closeError) {
                    // Already closed.
                }
            }
        });
        return true;
    });
    service.start();
    state.stop = () => {
        service.stop();
        for (const connection of state.live) {
            try {
                connection.close(null);
            } catch (_error) {
                // Already closed.
            }
        }
        state.live.clear();
    };
    return state;
}

function normalTlsConnect(port) {
    return new Promise(resolve => {
        const client = new Gio.SocketClient({tls: true, timeout: 3});
        client.connect_to_host_async('127.0.0.1', port, null, (source, result) => {
            try {
                const connection = source.connect_to_host_finish(result);
                connection.close(null);
                resolve({ok: true, error: ''});
            } catch (error) {
                resolve({ok: false, error: String(error?.message ?? error)});
            }
        });
    });
}

function withCaEnvironment(body) {
    return withEnv('WIDGETRY_TLS_CA_FILE', null, () =>
        withEnv('WIDGETRY_TEST_CA', null, () =>
            withEnv('SSL_CERT_FILE', CA_FILE, body)));
}

// tests/headless.sh exports both offline switches. Tests that exercise the
// normal Online fetch path must clear them explicitly, as online.test.js does.
function onlineEnv(body) {
    return withEnv('WIDGETRY_WEATHER_OFFLINE', null, () =>
        withEnv('WIDGETRY_NO_HOST_ACCESS', null, body));
}

function rdapPayload(expiresAt) {
    return JSON.stringify({
        objectClassName: 'domain',
        ldhName: 'example.com',
        events: [{
            eventAction: 'expiration',
            eventDate: new Date(expiresAt * 1000).toISOString(),
        }],
    });
}

function tlsResult(expiresAt, extra = {}) {
    return {
        connected: true,
        valid: true,
        validation_errors: 0,
        expires_at: expiresAt,
        issuer: 'Test CA',
        subject: 'CN=example.com',
        ...extra,
    };
}

function domainWidget(domains) {
    return {
        id: 'domains-1',
        type: 'domains',
        refresh: 3600,
        options: {
            domains,
            warn_days: 30,
            tls_warn_days: 14,
            notify: true,
        },
    };
}

describe('domains notification baseline (B1)', () => {
    it('does not baseline from cold-cache loading placeholders', async () => {
        await onlineEnv(async () => {
            const store = memoryStore();
            const sent = [];
            const notifier = new Notifier({
                notify: (title, body) => sent.push({title, body}),
                load: store.load,
                save: store.save,
                now: () => NOW,
            });
            const online = new Online(() => {}, {
                fetch: async () => [200, encode(rdapPayload(NOW + 10 * DAY))],
                tlsProbe: async () => tlsResult(NOW + 5 * DAY),
                onDomains: (widget, entries) =>
                    observeDomains(notifier, widget, entries, new Date(NOW * 1000)),
            });
            const widget = domainWidget(['{"host":"example.com"}']);

            const loading = online.data(widget);
            assertEqual(loading.domains[0].rdap, null);
            assertEqual(loading.domains[0].tls, null);
            await sleep(30);
            assertEqual(sent.length, 0, 'loading placeholders must not notify');
            assertEqual(Object.keys(store.state.scopes).length, 0,
                'loading placeholders must not create the notifier baseline');

            const loaded = online.data(widget);
            assert(loaded.domains[0].rdap, 'RDAP result arrived');
            assert(loaded.domains[0].tls, 'TLS result arrived');
            await sleep(30);
            assertEqual(sent.length, 0, 'the first real observation is the baseline');
            assertEqual(Object.keys(store.state.scopes).length, 1);

            // A domain added after the baseline is genuinely new and may notify.
            widget.options = {...widget.options, domains: ['{"host":"new.example"}']};
            online.data(widget);
            await sleep(30);
            online.data(widget);
            await sleep(30);
            assertEqual(sent.length, 2, 'new post-baseline expiry notifies once per check');
            online.destroy();
        });
    });

    it('does not baseline from failure-only startup results (R1)', async () => {
        await onlineEnv(async () => {
            const store = memoryStore();
            const sent = [];
            const notifier = new Notifier({
                notify: (title, body) => sent.push({title, body}),
                load: store.load,
                save: store.save,
                now: () => NOW,
            });
            const online = new Online(() => {}, {
                fetch: async () => [200, encode(rdapPayload(NOW + 10 * DAY))],
                tlsProbe: async () => tlsResult(NOW + 5 * DAY),
                onDomains: (widget, entries) =>
                    observeDomains(notifier, widget, entries, new Date(NOW * 1000)),
            });
            const widget = domainWidget(['{"host":"example.com"}']);

            await withEnv('WIDGETRY_WEATHER_OFFLINE', '1', async () => {
                const offline = online.data(widget);
                assertEqual(offline.domains[0].rdap.error, 'offline');
                assertEqual(offline.domains[0].tls.error, 'offline');
                await sleep(30);
                assertEqual(sent.length, 0, 'offline startup must not notify');
                assertEqual(Object.keys(store.state.scopes).length, 0,
                    'an error-only observation must not create the baseline scope');
            });

            // Recovery: the first real result is the baseline, so an already
            // expiring domain must still be silent.
            online.data(widget);
            await sleep(30);
            online.data(widget);
            await sleep(30);
            assertEqual(sent.length, 0, 'the first real result is the baseline');
            assertEqual(Object.keys(store.state.scopes).length, 1);
            online.destroy();
        });
    });

    it('does not baseline from error-only endpoint results', async () => {
        const store = memoryStore();
        const sent = [];
        const notifier = new Notifier({
            notify: (title, body) => sent.push({title, body}),
            load: store.load,
            save: store.save,
            now: () => NOW,
        });
        const widget = domainWidget(['{"host":"example.com"}']);
        await observeDomains(notifier, widget, [{
            host: 'example.com',
            port: 443,
            rdap: {error: 'unreachable'},
            tls: {error: 'timeout'},
        }], new Date(NOW * 1000));
        await sleep(10);
        assertEqual(sent.length, 0);
        assertEqual(Object.keys(store.state.scopes).length, 0);

        // A manual date is meaningful even while the network is down, so it
        // may establish the baseline (silently).
        const manual = domainWidget(['{"host":"example.com","expires":"2027-01-15"}']);
        await observeDomains(notifier, manual, [{
            host: 'example.com',
            port: 443,
            expires: '2027-01-15',
            rdap: {error: 'offline'},
            tls: {error: 'offline'},
        }], new Date(NOW * 1000));
        await sleep(10);
        assertEqual(sent.length, 0);
        assertEqual(Object.keys(store.state.scopes).length, 1);
    });

    it('does not baseline a TCP-connected TLS handshake failure (R1-residual)', async () => {
        const store = memoryStore();
        const sent = [];
        const notifier = new Notifier({
            notify: (title, body) => sent.push({title, body}),
            load: store.load,
            save: store.save,
            now: () => NOW,
        });
        const widget = domainWidget(['{"host":"example.com"}']);
        // Production shape from probeTls(): TCP connected, handshake failed,
        // no peer certificate and no expiry.
        await observeDomains(notifier, widget, [{
            host: 'example.com',
            port: 443,
            rdap: {error: 'unreachable'},
            tls: {
                connected: true,
                valid: false,
                validation_errors: 0,
                expires_at: null,
                error: 'timeout',
            },
        }], new Date(NOW * 1000));
        await sleep(10);
        assertEqual(sent.length, 0);
        assertEqual(Object.keys(store.state.scopes).length, 0,
            'a TCP-only failure must not create the baseline scope');

        // The first real result after recovery is the baseline, so an
        // already-expiring registration must stay silent.
        await observeDomains(notifier, widget, [{
            host: 'example.com',
            port: 443,
            rdap: {expires_at: NOW + 10 * DAY, error: null},
            tls: tlsResult(NOW + 5 * DAY),
        }], new Date(NOW * 1000));
        await sleep(10);
        assertEqual(sent.length, 0);
        assertEqual(Object.keys(store.state.scopes).length, 1);
    });
});

describe('domains manual date display (B2)', () => {
    it('keeps the entered calendar date instead of shifting through UTC', () => {
        const now = new Date('2026-12-27T12:00:00Z');
        const info = registrationInfo(
            {host: 'example.com', expires: '2027-01-15'},
            {error: 'not-found'}, now, 30);
        assertEqual(info.source, 'manual');
        assertEqual(info.expires_date, '2027-01-15');
        assertEqual(info.state, 'expiring');

        const model = domainsModel(
            {domains: ['{"host":"example.com","expires":"2027-01-15"}']},
            {domains: [{
                host: 'example.com',
                port: 443,
                rdap: {error: 'not-found'},
                tls: tlsResult(NOW + 40 * DAY),
            }]},
            now);
        const registration = model.rows.find(row => row.kind === 'registration');
        assert(registration.detail.includes('expires 2027-01-15'), registration.detail);
        assert(!registration.detail.includes('expires 2027-01-16'), registration.detail);
    });
});

describe('domains RDAP response classification (B3)', () => {
    it('treats structurally malformed successful responses as lookup failures', () => {
        for (const payload of ['{}', '[]', 'null', '"text"', '', new Uint8Array()])
            assertEqual(rdapError(200, payload), 'bad-reply', `payload: ${payload}`);
        assertEqual(rdapError(200, '{"objectClassName":"domain","events":[]}'),
            'no-expiry');
        assertEqual(rdapError(200, '{"ldhName":"example.com"}'), 'no-expiry');
        assertEqual(rdapError(200, '{"events":[]}'), 'bad-reply');
        assertEqual(rdapError(200, '{"events":[{"eventAction":"expiration"}]}'),
            'bad-reply');
        assertEqual(rdapError(200, 'not json'), 'bad-reply');

        assertEqual(registrationInfo({host: 'example.com'},
            {error: rdapError(200, '{}')}, NOW, 30).state, 'lookup-failed');
        assertEqual(registrationInfo({host: 'example.com'},
            {error: 'no-expiry'}, NOW, 30).state, 'unknown');
    });

    it('rejects non-domain RDAP object classes (R2)', () => {
        const nameserver = JSON.stringify({
            objectClassName: 'nameserver',
            ldhName: 'ns1.example.com',
            events: [{
                eventAction: 'expiration',
                eventDate: '2027-01-15T00:00:00Z',
            }],
        });
        assertEqual(parseRdap(nameserver), null);
        assertEqual(rdapError(200, nameserver), 'bad-reply');
        assertEqual(rdapError(200,
            '{"objectClassName":"entity","handle":"ABC"}'), 'bad-reply');
        assertEqual(rdapError(200, '{"handle":"ABC"}'), 'bad-reply');
        assertEqual(rdapError(200, '{"port43":"whois.example"}'), 'bad-reply');
        // objectClassName absent: domain-name fields remain a valid fallback.
        assertEqual(rdapError(200, '{"ldhName":"example.com"}'), 'no-expiry');
        assertEqual(parseRdap('{"objectClassName":"domain","ldhName":"example.com"}'),
            null); // valid domain object, but no expiration event
    });

    it('does not let an explicit TLS error look healthy', () => {
        const info = tlsInfo({}, {expires_at: NOW + 10 * DAY, error: 'timeout'}, NOW, 14);
        assertEqual(info.valid, false);
        assertEqual(info.state, 'lookup-failed');
        assertEqual(info.reason, 'connection timed out');
    });
});

describe('domains invalid record lines (B4)', () => {
    it('warns on the card while keeping valid domains', () => {
        const config = normalizeConfig({
            schema_version: 1,
            widgets: [{
                id: 'domains-1',
                type: 'domains',
                options: {
                    domains: ['{"host":"example.com"}', '{"host":"bad..example"}'],
                },
            }],
        });
        const options = config.widgets[0].options;
        assertEqual(recordErrors(options, 'domains'), ['{"host":"bad..example"}']);

        const model = domainsModel(options, {domains: [{
            host: 'example.com',
            port: 443,
            rdap: {expires_at: NOW + 40 * DAY},
            tls: tlsResult(NOW + 40 * DAY),
        }]}, new Date(NOW * 1000));
        assertEqual(model.rows[0].label, 'Check domain lines');
        assertEqual(model.rows[0].value, 'Invalid');
        assert(model.rows[0].detail.includes('1 domain line'));
        assert(model.rows.some(row => row.label === 'example.com'));
    });

    it('shows the warning instead of Add a domain when every line is invalid', () => {
        const config = normalizeConfig({
            schema_version: 1,
            widgets: [{
                id: 'domains-1',
                type: 'domains',
                options: {domains: ['{"host":"bad..example"}']},
            }],
        });
        const model = domainsModel(config.widgets[0].options, null, new Date(NOW * 1000));
        assertEqual(model.layout, 'list');
        assertEqual(model.rows[0].label, 'Check domain lines');
        assertEqual(model.empty, 'Check the domain lines in Widgetry');

        // Direct callers may not normalize first; the raw/parsed count catches
        // the invalid line too.
        const direct = domainsModel(
            {domains: ['{"host":"bad..example"}']}, null, new Date(NOW * 1000));
        assertEqual(direct.rows[0].label, 'Check domain lines');
        assertEqual(direct.empty, 'Check the domain lines in Widgetry');
    });
});

describe('domains TLS states and fixed-clock thresholds', () => {
    it('distinguishes expired, expiring, healthy, unknown, and lookup-failed', () => {
        const now = new Date(NOW * 1000);
        const expired = tlsInfo({}, tlsResult(NOW - 1, {
            valid: false, validation_errors: 8, error: 'certificate-invalid',
        }), now, 14);
        assertEqual(expired.state, 'expired');
        assertEqual(expired.validation, ['expired']);
        assertEqual(expired.valid, false);

        const expiring = tlsInfo({}, tlsResult(NOW + 5 * DAY), now, 14);
        assertEqual(expiring.state, 'expiring');
        assertEqual(expiring.days, 5);
        assertEqual(expiring.valid, true);

        const healthy = tlsInfo({}, tlsResult(NOW + 40 * DAY), now, 14);
        assertEqual(healthy.state, 'healthy');
        assertEqual(healthy.days, 40);

        const loading = tlsInfo({}, null, now, 14);
        assertEqual(loading.state, 'unknown');
        assertEqual(loading.loading, true);

        const empty = tlsInfo({}, {}, now, 14);
        assertEqual(empty.state, 'unknown');
        assertEqual(empty.loading, false);

        const timeout = tlsInfo({}, {error: 'timeout'}, now, 14);
        assertEqual(timeout.state, 'lookup-failed');
        assertEqual(timeout.reason, 'connection timed out');

        const badIdentity = tlsInfo({}, {
            connected: true, valid: false, validation_errors: 2,
            expires_at: NOW + 10 * DAY, error: 'certificate-invalid',
        }, now, 14);
        assertEqual(badIdentity.state, 'lookup-failed');
        assertEqual(badIdentity.reason, 'host name does not match the certificate');
    });

    it('applies warning thresholds at the fixed-clock boundary', () => {
        const now = new Date(NOW * 1000);
        assertEqual(expiryState(NOW + 14 * DAY, now, 14), 'expiring');
        assertEqual(expiryState(NOW + 14 * DAY + 1, now, 14), 'healthy');
        assertEqual(expiryState(NOW + 1, now, 14), 'expiring');
        assertEqual(expiryState(NOW, now, 14), 'expired');
        assertEqual(expiryState(NOW - 1, now, 14), 'expired');
        assertEqual(expiryState(null, now, 14), 'unknown');
        assertEqual(expiryState(undefined, now, 14), 'unknown');
        assertEqual(daysRemaining(NOW + 5 * DAY, now), 5);
        assert(daysRemaining(NOW - 1, now) <= 0);
    });

    it('renders each TLS state on the card model', () => {
        const now = new Date(NOW * 1000);
        const entries = [
            {host: 'expired.example', tls: tlsResult(NOW - DAY, {
                valid: false, validation_errors: 8, error: 'certificate-invalid',
            })},
            {host: 'expiring.example', tls: tlsResult(NOW + 5 * DAY)},
            {host: 'healthy.example', tls: tlsResult(NOW + 40 * DAY)},
            {host: 'unknown.example', tls: {}},
            {host: 'failed.example', tls: {error: 'timeout'}},
        ].map(entry => ({
            ...entry,
            port: 443,
            rdap: {error: 'not-found'},
        }));
        const model = domainsModel({
            domains: entries.map(entry => JSON.stringify({host: entry.host})),
        }, {domains: entries}, now);
        const tlsRows = model.rows.filter(row => row.kind === 'tls');
        assertEqual(tlsRows.map(row => row.state), [
            'expired', 'expiring', 'healthy', 'unknown', 'lookup-failed',
        ]);
        assertEqual(tlsRows.map(row => row.value), [
            'Expired', '5 days', '40 days', 'Unknown', 'Lookup failed',
        ]);
    });
});

describe('domains local TLS fixture probes', () => {
    it('reads healthy, expiring, and expired certificates from a local TLS server', async () => {
        if (!loopbackAvailable()) {
            print('# skipped: no loopback network for local TLS server');
            return;
        }
        const now = new Date(NOW * 1000);
        for (const [name, expectedState, expectedDays] of [
            ['healthy', 'healthy', 64],
            ['expiring', 'expiring', 9],
            ['expired', 'expired', -26],
        ]) {
            const server = localTlsServer(name);
            try {
                const result = await probeTls('127.0.0.1', server.port, {
                    caFile: CA_FILE, timeout: 5,
                });
                assertEqual(result.connected, true, name);
                assertEqual(result.subject, 'CN=localhost', name);
                assertEqual(result.issuer, 'CN=Widgetry Test CA', name);
                assert(/^[0-9a-f]{64}$/.test(result.fingerprint),
                    `${name}: fingerprint ${result.fingerprint}`);
                assertEqual(result.expires_at, FIXTURE_EXPIRY[name], name);
                assertEqual(result.valid, name !== 'expired', name);
                assertEqual(result.error,
                    name === 'expired' ? 'certificate-invalid' : null, name);
                const info = tlsInfo({}, result, now, 14);
                assertEqual(info.state, expectedState, name);
                assertEqual(info.days, expectedDays, name);
                if (name === 'expired')
                    assertEqual(info.validation, ['expired']);
                await sleep(30);
                assertEqual(server.connections, 1,
                    `${name}: one probe must make exactly one connection`);
                assertEqual(server.bytes, 0,
                    `${name}: the probe must not send application bytes`);
            } finally {
                server.stop();
            }
        }
    });

    it('records untrusted and wrong-host certificates as data without disabling verification', async () => {
        if (!loopbackAvailable()) {
            print('# skipped: no loopback network for local TLS server');
            return;
        }
        const now = new Date(NOW * 1000);
        const untrustedServer = localTlsServer('healthy');
        try {
            // No caFile: the normal system trust store must reject the
            // fixture CA, but the peer certificate and its error are data.
            const result = await probeTls('127.0.0.1', untrustedServer.port, {timeout: 5});
            assertEqual(result.connected, true);
            assertEqual(result.valid, false);
            assertEqual(result.error, 'certificate-invalid');
            assertEqual(result.validation, ['unknown-ca']);
            assertEqual(result.expires_at, FIXTURE_EXPIRY.healthy);
            assertEqual(result.subject, 'CN=localhost');
            const info = tlsInfo({}, result, now, 14);
            assertEqual(info.state, 'lookup-failed');
            assertEqual(info.reason, 'untrusted certificate issuer');

            // A normal verified connection must still reject the endpoint:
            // the probe may not have installed a global accept-anything policy.
            const normal = await normalTlsConnect(untrustedServer.port);
            assertEqual(normal.ok, false);
            assert(/certificate/i.test(normal.error), normal.error);
            await sleep(30);
            assertEqual(untrustedServer.connections, 2,
                'one probe plus one verification check; no fallback connection');
        } finally {
            untrustedServer.stop();
        }

        const wrongServer = localTlsServer('wronghost');
        try {
            const result = await probeTls('127.0.0.1', wrongServer.port, {
                caFile: CA_FILE, timeout: 5,
            });
            assertEqual(result.valid, false);
            assertEqual(result.error, 'certificate-invalid');
            assertEqual(result.validation, ['bad-identity']);
            assertEqual(result.expires_at, FIXTURE_EXPIRY.wronghost);
            const info = tlsInfo({}, result, now, 14);
            assertEqual(info.state, 'lookup-failed');
            assertEqual(info.reason, 'host name does not match the certificate');
            await sleep(30);
            assertEqual(wrongServer.connections, 1,
                'a rejected handshake must not trigger an insecure fallback');
            assertEqual(wrongServer.bytes, 0);
        } finally {
            wrongServer.stop();
        }
    });

    it('honors CA environment overrides only in test mode', async () => {
        if (!loopbackAvailable()) {
            print('# skipped: no loopback network for local TLS server');
            return;
        }
        const server = localTlsServer('healthy');
        try {
            await withEnv('WIDGETRY_TEST', null, () => withCaEnvironment(async () => {
                const result = await probeTls('127.0.0.1', server.port, {timeout: 5});
                assertEqual(result.valid, false);
                assertEqual(result.validation, ['unknown-ca']);
            }));
            await withEnv('WIDGETRY_TEST', '1', () => withCaEnvironment(async () => {
                const result = await probeTls('127.0.0.1', server.port, {timeout: 5});
                assertEqual(result.valid, true);
                assertEqual(result.error, null);
            }));
        } finally {
            server.stop();
        }
    });
});

describe('domains TLS probe security', () => {
    it('has no accept-anything handler or insecure fallback path', () => {
        const [ok, bytes] = GLib.file_get_contents(
            GLib.build_filenamev([ROOT, 'gnome-extension', 'lib', 'domains.js']));
        assert(ok, 'read domains.js');
        const source = new TextDecoder().decode(bytes);
        const code = source
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .replace(/^\s*\/\/.*$/gm, '');
        assert(!/accept-certificate/.test(code),
            'must not install an accept-certificate handler');
        assert(!/validation[_-]flags\s*=\s*0/.test(code),
            'must not clear TLS validation flags');
        assert(!/\btls\s*:\s*false|\btls\s*=\s*false/.test(code),
            'must not fall back to plaintext');
        assertEqual((code.match(/connect_to_host_async\(/g) ?? []).length, 1,
            'exactly one outbound connection attempt');
        assert(!/\b(write_all|write_bytes|write_async|writev)\s*\(/.test(code),
            'the probe must not send application bytes');
        assert(code.includes('Gio.TlsClientConnection.new'),
            'the probe uses the normal verified TLS client path');
    });
});

describe('domains manual date timezone handling', () => {
    it('renders the entered date in a behind-UTC timezone', () => {
        const gjs = GLib.find_program_in_path('gjs');
        assert(gjs, 'gjs is required for the timezone probe');
        // A fresh process is required: GJS caches the local timezone, so an
        // in-process TZ change does not exercise local-date behavior.
        const code = `
import('${DOMAINS_MODULE}').then(m => {
    const now = new Date(2026, 11, 27, 12, 0, 0);
    const info = m.registrationInfo(
        {host: 'example.com', expires: '2027-01-15'},
        {error: 'not-found'}, now, 30);
    const model = m.domainsModel(
        {domains: ['{"host":"example.com","expires":"2027-01-15"}']},
        {domains: [{
            host: 'example.com', port: 443,
            rdap: {error: 'not-found'}, tls: null,
        }]}, now);
    const row = model.rows.find(item => item.kind === 'registration');
    print(JSON.stringify({
        expires_date: info.expires_date,
        local_day: new Date(info.expires_at * 1000).getDate(),
        detail: row.detail,
    }));
}).catch(error => {
    printerr(String(error?.stack ?? error));
});
`;
        const launcher = new Gio.SubprocessLauncher({
            flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
        });
        launcher.set_cwd(ROOT);
        launcher.setenv('TZ', 'America/New_York', true);
        const process = launcher.spawnv([gjs, '-c', code]);
        const [, stdout, stderr] = process.communicate_utf8(null, null);
        assert(process.get_successful(), `timezone probe failed: ${stderr}`);
        const result = JSON.parse(stdout);
        assertEqual(result.expires_date, '2027-01-15');
        assertEqual(result.local_day, 15);
        assert(result.detail.includes('expires 2027-01-15'), result.detail);
        assert(!result.detail.includes('expires 2027-01-16'), result.detail);
    });
});