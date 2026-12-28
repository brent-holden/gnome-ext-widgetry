// Prometheus/Grafana monitoring card: phase 7 review regressions.
//
// B1: stale checks are never summarized as a green OK, and a last good value
//     is reused only for a bounded time.
// N1: authoritative failures keep the time of the last success.
// N2: the in-memory series store holds every check on a full desktop.
// N3: refused Prometheus/Grafana addresses show an explicit state.
//
// Broader parser/fixture coverage belongs to the phase 7 test pass.

import GLib from 'gi://GLib';

import {MAX_WIDGETS, newWidget} from '../../gnome-extension/lib/config.js';
import {Online} from '../../gnome-extension/lib/online.js';
import {
    MAX_CHECKS, STALE_MAX_AGE, prometheusModel, staleLimit,
} from '../../gnome-extension/lib/prometheus.js';
import {assert, assertEqual, describe, it} from './harness.js';
import {sleep, withEnv} from './helpers.js';

const fixture = name => GLib.file_get_contents(
    `tests/fixtures/services/prometheus/${name}`)[1];
const NOW = 1798329600;
const CHECK_A = '{"label":"A","query":"count(up == 0) or vector(0)","warn":1,"critical":3}';
const CHECK_B = '{"label":"B","query":"up","warn":1,"critical":0}';
const options = extra => ({
    url: 'http://prom.test:9091', checks: [CHECK_A, CHECK_B], show_alerts: false,
    grafana_url: '', grafana_dashboard: '', ...extra,
});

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

function promWidget(extra = {}) {
    const widget = newWidget('prometheus');
    widget.options = {...widget.options, ...options(extra)};
    return widget;
}

const okCheck = extra => ({
    state: 'ok', value: 0, series: 1, last_success: NOW - 60, history: [0, 0], ...extra,
});

describe('prometheus stale headline (B1)', () => {
    it('never reports a green OK when every check is stale', () => {
        const stale = okCheck({
            stale: true, last_error: 'unreachable', stale_until: NOW + 300,
        });
        const model = prometheusModel(options(), {checks: [stale, {...stale}]},
            new Date(NOW * 1000));
        assert(model.headline !== 'OK', `headline was ${model.headline}`);
        assertEqual(model.headline, 'Unreachable');
        assertEqual(model.headlineGood, false);
        assert(model.headlineDetail.includes('2 stale'), model.headlineDetail);
        assert(!/\bok\b/.test(model.headlineDetail), model.headlineDetail);
        // The rows keep the last value but say it is stale, in amber.
        assertEqual(model.rows[0].value, '0');
        assert(model.rows[0].detail.includes('stale (Unreachable)'));
        assertEqual(model.rows[0].tone, 'warn');
    });

    it('makes one stale check enough to drop headlineGood', () => {
        const model = prometheusModel(options(), {checks: [
            okCheck(), okCheck({stale: true, last_error: 'timeout', stale_until: NOW + 300}),
        ]}, new Date(NOW * 1000));
        assertEqual(model.headlineGood, false);
        assertEqual(model.headline, 'Timed out');
        assert(model.headlineDetail.includes('1 ok'));
        assert(model.headlineDetail.includes('1 stale'));
    });

    it('keeps a stale critical value critical', () => {
        const model = prometheusModel(options(), {checks: [
            okCheck({state: 'critical', value: 5, stale: true, last_error: 'unreachable',
                stale_until: NOW + 300}),
            okCheck(),
        ]}, new Date(NOW * 1000));
        assertEqual(model.headline, 'Critical');
        assertEqual(model.headlineGood, false);
    });

    it('reports fresh OK checks as a green OK', () => {
        const model = prometheusModel(options(), {checks: [okCheck(), okCheck()]},
            new Date(NOW * 1000));
        assertEqual(model.headline, 'OK');
        assertEqual(model.headlineGood, true);
    });

    it('drops the last good value once stale_until has passed', () => {
        const model = prometheusModel(options(), {checks: [
            okCheck({stale: true, last_error: 'unreachable', stale_until: NOW - 1}),
            okCheck(),
        ]}, new Date(NOW * 1000));
        assertEqual(model.rows[0].value, 'Unreachable');
        assertEqual(model.rows[0].state, 'unreachable');
        assertEqual(model.rows[0].tone, 'bad');
        assert(model.rows[0].detail.includes('last ok'), model.rows[0].detail);
        assertEqual(model.headline, 'Unreachable');
    });

    it('caps reuse at ten minutes or three refresh intervals', () => {
        assertEqual(STALE_MAX_AGE, 600);
        assertEqual(staleLimit(60), 600);
        assertEqual(staleLimit(300), 900);
        assertEqual(staleLimit(undefined), 600);
    });

    it('stops reusing a last good evaluation after the cap in online.js', () => {
        const online = new Online(() => {}, {fetch: () => Promise.resolve([null, null])});
        const at = GLib.get_real_time() / 1e6;
        online._checkGood.set('k', {state: 'ok', value: 1, last_success: at - 30});
        online._checkSuccess.set('k', at - 30);
        const fresh = online._staleCheck('k', 'unreachable', '', 600);
        assertEqual(fresh.stale, true);
        assertEqual(fresh.state, 'ok');
        assert(Math.abs(fresh.stale_until - (at - 30 + 600)) < 1);

        online._checkGood.set('k', {state: 'ok', value: 1, last_success: at - 700});
        online._checkSuccess.set('k', at - 700);
        const expired = online._staleCheck('k', 'unreachable', '', 600);
        assertEqual(expired.error, 'unreachable');
        assertEqual(expired.stale, undefined);
        assert(Math.abs(expired.last_success - (at - 700)) < 1);
        online.destroy();
    });

    it('turns a live outage into a non-OK stale headline end to end', async () => {
        await withoutHostOverrides(async () => {
            let down = false;
            const online = new Online(() => {}, {
                fetch: () => Promise.resolve(down
                    ? [null, null] : [200, fixture('query-vector-single.json')]),
                secret: () => null,
            });
            const widget = promWidget({checks: [CHECK_B]});
            online.data(widget);
            assert(await waitFor(() => online.data(widget)?.checks?.[0]?.state === 'ok'));
            let model = prometheusModel(widget.options, online.data(widget));
            assertEqual(model.headline, 'OK');
            down = true;
            online.refresh(widget);
            online.data(widget);
            assert(await waitFor(() => online.data(widget)?.checks?.[0]?.stale === true));
            model = prometheusModel(widget.options, online.data(widget));
            assertEqual(model.headline, 'Unreachable');
            assertEqual(model.headlineGood, false);
            assertEqual(online.data(widget).stale, true);
            online.destroy();
        });
    });
});

describe('prometheus last success (N1)', () => {
    it('keeps the last success time on auth and bad-query failures', async () => {
        await withoutHostOverrides(async () => {
            let reply = [200, fixture('query-vector-single.json')];
            const online = new Online(() => {}, {
                fetch: () => Promise.resolve(reply), secret: () => null,
            });
            const widget = promWidget({checks: [CHECK_B]});
            online.data(widget);
            assert(await waitFor(() => online.data(widget)?.checks?.[0]?.state === 'ok'));
            const success = online.data(widget).checks[0].last_success;
            assert(typeof success === 'number');

            for (const [next, code] of [
                [[401, fixture('query-unauthorized.json')], 'auth'],
                [[400, fixture('query-bad-promql.json')], 'bad-query'],
                // A later transient failure after an authoritative one must not
                // resurrect the old value, but still knows the last success.
                [[null, null], 'unreachable'],
            ]) {
                reply = next;
                online.refresh(widget);
                online.data(widget);
                assert(await waitFor(() => online.data(widget)?.checks?.[0]?.error === code),
                    `expected ${code}`);
                const check = online.data(widget).checks[0];
                assertEqual(check.last_success, success, `${code} last_success`);
                assertEqual(check.stale, undefined);
                const row = prometheusModel(widget.options, online.data(widget)).rows[0];
                assert(row.detail.includes('last ok'), row.detail);
                assert(!row.detail.includes('never succeeded'), row.detail);
            }
            online.destroy();
        });
    });
});

describe('prometheus series capacity (N2)', () => {
    it('keeps a two-sample history for every check on a full desktop', () => {
        const online = new Online(() => {}, {fetch: () => Promise.resolve([null, null])});
        const keys = [];
        for (let card = 0; card < MAX_WIDGETS; card++) {
            for (let check = 0; check < MAX_CHECKS; check++)
                keys.push(`prometheus:w${card}:${check}`);
        }
        // Round-robin polling, as the real throttle does.
        for (const round of [1, 2]) {
            for (const key of keys)
                online._series.push(key, round, round);
        }
        assert(keys.every(key => online._series.get(key).length === 2),
            'a series was evicted before its next sample');
        online.destroy();
        assertEqual(online._series.size, 0);
    });
});

describe('prometheus refused addresses (N3)', () => {
    for (const url of ['http://user:pw@prom.test:9091', 'http://prom.test:9091/?a=1',
        'http://prom.test:9091/#x']) {
        it(`shows Invalid address for ${url}`, () => {
            const model = prometheusModel(options({url}), null, new Date(NOW * 1000));
            assertEqual(model.value, 'Invalid address');
            assert(!JSON.stringify(model).includes('pw@'));
        });
    }

    it('still asks for an address when none is entered', () => {
        assertEqual(prometheusModel(options({url: ''}), null).value, 'Add Prometheus');
    });

    it('reports a refused Grafana address as a row and fetches nothing from it', async () => {
        await withoutHostOverrides(async () => {
            const urls = [];
            const online = new Online(() => {}, {
                fetch: url => {
                    urls.push(url);
                    return Promise.resolve([200, fixture('query-vector-single.json')]);
                },
                secret: () => 'token',
            });
            const widget = promWidget({
                checks: [CHECK_B], grafana_url: 'http://admin:pw@grafana.test:3000',
            });
            const data = online.data(widget);
            assertEqual(data.grafana, {invalid: true});
            const model = prometheusModel(widget.options, data);
            const row = model.rows.find(item => item.label === 'Grafana');
            assertEqual(row.value, 'Invalid address');
            assertEqual(row.tone, 'bad');
            assert(model.headlineDetail.includes('Grafana invalid address'));
            await sleep(20);
            assert(urls.every(url => !url.includes('grafana.test')), JSON.stringify(urls));
            online.destroy();
        });
    });
});
