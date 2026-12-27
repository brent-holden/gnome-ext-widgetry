// lib/scene.js and lib/calendar-copy.js (PARITY_PLAN.md 5.4.3).
import Cairo from 'cairo';
import GdkPixbuf from 'gi://GdkPixbuf';
import GLib from 'gi://GLib';

import {CalendarCopy, parseCalendarCopy} from '../../gnome-extension/lib/calendar-copy.js';
import {mediaActionRects} from '../../gnome-extension/lib/cards.js';
import {defaultConfig, newWidget} from '../../gnome-extension/lib/config.js';
import {WIDGET_TYPES} from '../../gnome-extension/lib/optionspec.js';
import {
    drawCard, fontFor, History, measure, palette, paletteFor,
} from '../../gnome-extension/lib/render.js';
import {
    MIN_WIDGET_GAP, Scene, cardOrigin, clearMargins, gravitySnap, keepApart,
    keepApartGroup, marginsFor, nearestAnchor, nextOpenPosition, placeCard,
    stackPlacements, stackRects,
} from '../../gnome-extension/lib/scene.js';
import {
    StatsProvider, emptySnapshot, formatDuration, formatRate,
} from '../../gnome-extension/lib/stats.js';
import {assert, assertEqual, describe, it} from './harness.js';
import {settle, sleep} from './helpers.js';

const AREA = {x: 0, y: 32, width: 1920, height: 1048};

describe('placement (ported from test_render.py)', () => {
    it('round-trips margins for every corner', () => {
        for (const anchor of ['top-left', 'top-right', 'bottom-left', 'bottom-right']) {
            const widget = {anchor, x: 40, y: 60};
            const [x, y] = cardOrigin(widget, 250, 150, AREA);
            assertEqual(marginsFor(anchor, x, y, 250, 150, AREA), [40, 60], anchor);
        }
    });

    it('picks the nearest anchor from the card centre', () => {
        assertEqual(nearestAnchor(10, 40, 250, 150, AREA), 'top-left');
        assertEqual(nearestAnchor(1600, 40, 250, 150, AREA), 'top-right');
        assertEqual(nearestAnchor(10, 900, 250, 150, AREA), 'bottom-left');
        assertEqual(nearestAnchor(1600, 900, 250, 150, AREA), 'bottom-right');
    });

    it('clamps margins at zero and rounds like Python', () => {
        assertEqual(marginsFor('top-left', -5, 20, 250, 150, AREA), [0, 0]);
        assertEqual(marginsFor('top-left', 2.5, 35.5, 250, 150, AREA), [2, 4]);
    });

    it('places the actor with its shadow margin', () => {
        const place = placeCard({anchor: 'top-right', x: 36, y: 36, width: 250}, 150, AREA, 1);
        assertEqual([place.actorX, place.actorY, place.cardX, place.cardY], [1620, 54, 1634, 68]);
        assertEqual([place.width, place.height], [278, 178]);
    });

    it('stacks new cards vertically without overlap', () => {
        const first = {id: 'a', anchor: 'top-left', x: 32, y: 32, width: 250, monitor: 0, enabled: true};
        const second = {id: 'b', anchor: 'top-left', x: 32, y: 32, width: 250, monitor: 0, enabled: true};
        const entries = [{widget: first, model: {}, height: 100}];
        assertEqual(nextOpenPosition(second, 80, entries, AREA, 1), {x: 32, y: 144});
        entries.push({widget: {...second, y: 144}, model: {}, height: 80});
        const third = {id: 'c', anchor: 'top-left', x: 32, y: 32, width: 250, monitor: 0, enabled: true};
        assertEqual(nextOpenPosition(third, 60, entries, AREA, 1), {x: 32, y: 236});
    });
});

describe('minimum drag gap', () => {
    const obstacle = [100, 200, 250, 150];

    // The shell draws cards at their actor-rounded origin (placeCard()), while
    // prefs uses the raw layout origin. clearMargins() sees the drawn space.
    const drawnRectsFor = (cardW, cardH, scale) => (anchor, mx, my) => {
        const margin = 14 * scale;
        const [x, y] = cardOrigin({anchor, x: mx, y: my}, cardW, cardH, AREA);
        return [{
            x: Math.round(x - margin) + margin,
            y: Math.round(y - margin) + margin,
            width: cardW, height: cardH,
        }];
    };
    const rawRectsFor = (cardW, cardH) => (anchor, mx, my) => {
        const [x, y] = cardOrigin({anchor, x: mx, y: my}, cardW, cardH, AREA);
        return [{x, y, width: cardW, height: cardH}];
    };
    const horizontalGap = (rects, [ox, oy, ow, oh]) =>
        Math.max(ox - (rects[0].x + rects[0].width), rects[0].x - (ox + ow));

    it('is 4 monitor pixels', () => {
        assertEqual(MIN_WIDGET_GAP, 4);
    });

    // The WIP branch's keepApart() had a dead `area` argument:
    // (x, y, cardW, cardH, others, area, gap, bounds). The supported API is
    // (x, y, cardW, cardH, others, gap, bounds, start).
    it('takes gap, bounds, then the drag-start origin', () => {
        // 6th argument is the gap, not an unused area.
        assertEqual(keepApart(0, 200, 250, 150, [obstacle], 10), [-160, 200]);
        // 7th argument clips candidate generation to the work area.
        assertEqual(keepApart(0, 200, 250, 150, [obstacle], 4,
            {x: 0, y: 0, width: 1000, height: 1000}), [0, 46]);
        // 8th argument is the leader origin when the drag began.
        assertEqual(keepApart(351, 200, 250, 150, [obstacle], 4, null, [351, 200]),
            [351, 200]);
    });

    it('projects a straight-on drag to the nearest legal origin', () => {
        assertEqual(keepApart(0, 200, 250, 150, [obstacle]), [-154, 200]);
        assertEqual(keepApart(300, 200, 250, 150, [obstacle]), [354, 200]);
        assertEqual(keepApart(225, 50, 250, 150, [obstacle]), [225, 46]);
        assertEqual(keepApart(225, 350, 250, 150, [obstacle]), [225, 354]);
    });

    it('discards candidates inside another obstacle', () => {
        assertEqual(
            keepApart(300, 200, 250, 150, [obstacle, [400, 200, 100, 150]]),
            [300, 46]);
    });

    it('leaves an already clear drag point unchanged', () => {
        assertEqual(keepApart(0, 0, 250, 150, [obstacle]), [0, 0]);
    });

    it('allows exactly 4 px of clearance', () => {
        assertEqual(
            keepApart(309.5, 400, 187.5, 112.5, [[501, 400, 100, 100]]),
            [309.5, 400]);
    });

    it('keeps an already-too-close card at its exact start on zero delta', () => {
        const start = [351, 200]; // 1 px from the obstacle
        assertEqual(keepApart(start[0], start[1], 250, 150, [obstacle], 4, null, start),
            start);
        // Fractional origins (the shell's actor-rounded drawn origin) must be
        // just as stable; re-deriving margins must not move them.
        const fractional = [310.5, 400.25];
        assertEqual(
            keepApart(fractional[0], fractional[1], 187.5, 112.5,
                [[501, 400, 100, 100]], 4, null, fractional),
            fractional);
    });

    it('prevents an already-too-close card from moving closer', () => {
        const start = [351, 200]; // 1 px from the obstacle
        const result = keepApart(349, 200, 250, 150, [obstacle], 4, null, start);
        assertEqual(result, [354, 200]);
        assert(result[0] - (obstacle[0] + obstacle[2]) >= MIN_WIDGET_GAP,
            `closer drag ended at ${result}`);
    });

    it('allows an already-too-close card to move away or slide', () => {
        const start = [351, 200]; // 1 px from the obstacle
        // Still under 4 px, but farther away: allowed, not projected.
        assertEqual(keepApart(353, 200, 250, 150, [obstacle], 4, null, start),
            [353, 200]);
        // Lateral movement at the starting clearance is allowed too.
        assertEqual(keepApart(351, 210, 250, 150, [obstacle], 4, null, start),
            [351, 210]);
    });

    it('keeps the hard gap when the drag started clear', () => {
        assertEqual(keepApart(300, 200, 250, 150, [obstacle], 4, null, [0, 0]),
            [354, 200]);
    });

    it('constrains the whole moving stack, not just its leader', () => {
        const members = [
            {dx: 0, dy: 0, width: 250, height: 100},
            {dx: 0, dy: 112, width: 250, height: 80},
        ];
        // The leader alone could stay at y=196; the follower would then end at
        // y=308 and overlap the third card. The group stops at y=104, putting
        // the follower bottom at 296, exactly 4 px above the obstacle.
        assertEqual(keepApartGroup(0, 196, members, [[0, 300, 250, 100]]), [0, 104]);
    });

    it('keeps a too-close stack at its exact start on zero delta', () => {
        const members = [
            {dx: 0, dy: 0, width: 250, height: 100},
            {dx: 0, dy: 112, width: 250, height: 80},
        ];
        const others = [[0, 300, 250, 100]];
        assertEqual(keepApartGroup(0, 196, members, others, 4, null, [0, 196]),
            [0, 196]);
    });

    it('prevents a too-close stack moving closer but allows moving away', () => {
        const members = [
            {dx: 0, dy: 0, width: 250, height: 100},
            {dx: 0, dy: 112, width: 250, height: 80},
        ];
        const others = [[0, 300, 250, 100]];
        // Deeper inside the follower's forbidden rect: resolve to a legal
        // origin (the follower ends exactly 4 px above the obstacle).
        assertEqual(keepApartGroup(0, 198, members, others, 4, null, [0, 196]),
            [0, 104]);
        // Shallower: still too close, but allowed because it is no worse.
        assertEqual(keepApartGroup(0, 192, members, others, 4, null, [0, 196]),
            [0, 192]);
    });

    it('repairs fractional-scale rounding to a 4.5 px drawn gap', () => {
        const cardW = 250 * 0.75;
        const cardH = 150 * 0.75;
        const cases = [
            {
                anchor: 'top-left', target: [309.5, 400], obstacle: [501, 400, 100, 100],
                base: [310, 368], repaired: [309, 368], axis: 'x',
            },
            {
                anchor: 'top-right', target: [205, 400], obstacle: [100, 400, 101, 100],
                base: [1528, 368], repaired: [1527, 368], axis: 'x',
            },
            {
                anchor: 'bottom-left', target: [500, 504], obstacle: [501, 400, 100, 100],
                base: [500, 464], repaired: [500, 463], axis: 'y',
            },
            {
                anchor: 'bottom-right', target: [205.5, 504], obstacle: [100, 400, 101, 100],
                base: [1527, 464], repaired: [1527, 463], axis: 'y',
            },
        ];
        const rectsFor = (anchor, mx, my) => {
            const [x, y] = cardOrigin({anchor, x: mx, y: my}, cardW, cardH, AREA);
            return [{x, y, width: cardW, height: cardH}];
        };
        const axisGap = (x, y, [ox, oy, ow, oh], axis) => axis === 'x'
            ? Math.max(ox - (x + cardW), x - (ox + ow))
            : Math.max(oy - (y + cardH), y - (oy + oh));

        for (const {anchor, target, obstacle: other, base, repaired, axis} of cases) {
            const [tx, ty] = target;
            const baseMargins = marginsFor(anchor, tx, ty, cardW, cardH, AREA);
            assertEqual(baseMargins, base, `${anchor} base`);
            const [bx, by] = cardOrigin(
                {anchor, x: baseMargins[0], y: baseMargins[1]}, cardW, cardH, AREA);
            assertEqual(axisGap(bx, by, other, axis), 3.5, `${anchor} rounded gap`);

            const margins = clearMargins(
                anchor, tx, ty, cardW, cardH, AREA, rectsFor, [other]);
            assertEqual(margins, repaired, `${anchor} repaired`);
            const [x, y] = cardOrigin(
                {anchor, x: margins[0], y: margins[1]}, cardW, cardH, AREA);
            assertEqual(axisGap(x, y, other, axis), 4.5, `${anchor} repaired gap`);
        }
    });

    it('returns the exact start margins for a zero-delta fractional-scale drag', () => {
        const scale = 0.75;
        const cardW = 250 * scale;
        const cardH = 150 * scale;
        const rectsFor = drawnRectsFor(cardW, cardH, scale);
        const other = [501, 100, 100, 100];
        // Margins [309,100] draw at [309.5,132.5], exactly 4 px away.
        assertEqual(rectsFor('top-left', 309, 100)[0].x, 309.5);
        assertEqual(
            clearMargins('top-left', 309.5, 132.5, cardW, cardH, AREA,
                rectsFor, [other], MIN_WIDGET_GAP, [309, 100], 'top-left'),
            [309, 100]);
    });

    it('keeps an already-too-close fractional-scale drag in place on zero delta', () => {
        const scale = 0.75;
        const cardW = 250 * scale;
        const cardH = 150 * scale;
        const rectsFor = drawnRectsFor(cardW, cardH, scale);
        // The obstacle is drawn geometry too: a card at x=501 draws at 501.5.
        const other = [501.5, 100, 100, 100];
        // Margins [312,100] draw at [312.5,132.5], only 1.5 px away.
        assertEqual(horizontalGap(rectsFor('top-left', 312, 100), other), 1.5);
        assertEqual(
            clearMargins('top-left', 312.5, 132.5, cardW, cardH, AREA,
                rectsFor, [other], MIN_WIDGET_GAP, [312, 100], 'top-left'),
            [312, 100]);
    });

    it('resolves a closer fractional-scale drag to legal integer margins', () => {
        const scale = 0.75;
        const cardW = 250 * scale;
        const cardH = 150 * scale;
        const rectsFor = drawnRectsFor(cardW, cardH, scale);
        const other = [501.5, 100, 100, 100];
        const margins = clearMargins('top-left', 313.5, 132.5, cardW, cardH, AREA,
            rectsFor, [other], MIN_WIDGET_GAP, [312, 100], 'top-left');
        assertEqual(margins, [309, 100]);
        assertEqual(horizontalGap(rectsFor('top-left', margins[0], margins[1]), other),
            4.5);
    });

    it('allows an already-too-close fractional-scale drag to move away', () => {
        const scale = 0.75;
        const cardW = 250 * scale;
        const cardH = 150 * scale;
        const rectsFor = drawnRectsFor(cardW, cardH, scale);
        const other = [501.5, 100, 100, 100];
        // Drawn gap 3.5 px: still under 4 px, but farther than the 1.5 px start.
        const margins = clearMargins('top-left', 310.5, 132.5, cardW, cardH, AREA,
            rectsFor, [other], MIN_WIDGET_GAP, [312, 100], 'top-left');
        assertEqual(margins, [310, 100]);
        assertEqual(horizontalGap(rectsFor('top-left', margins[0], margins[1]), other),
            3.5);
    });

    it('does not force an away target to a legal gap after rounding', () => {
        const cardW = 250 * 0.75;
        const cardH = 150 * 0.75;
        const rectsFor = rawRectsFor(cardW, cardH);
        const other = [501, 100, 100, 100];
        // Raw start [312,100] is 1.5 px away. The continuous target 311.5 is
        // farther away but rounds back to the start margin. It must remain
        // start-relative, not be projected to the legal 4.5 px position.
        const margins = clearMargins('top-left', 311.5, 132, cardW, cardH, AREA,
            rectsFor, [other], MIN_WIDGET_GAP, [312, 100], 'top-left');
        assertEqual(margins, [312, 100]);
        assertEqual(horizontalGap(rectsFor('top-left', margins[0], margins[1]), other),
            1.5);
    });

    it('constrains every stack member on the integer path', () => {
        const cardW = 250;
        const cardH = 100;
        const members = [{id: 'a', height: 100}, {id: 'b', height: 80}];
        const rectsFor = (anchor, mx, my) => {
            const [x, y] = cardOrigin({anchor, x: mx, y: my}, cardW, cardH, AREA);
            return stackRects(anchor, x, y, cardW, cardH, members, 12)
                .map(rect => ({x: rect.x, y: rect.y, width: rect.width, height: rect.height}));
        };
        const others = [[100, 326, 250, 100]];
        const start = [100, 100]; // follower is 2 px above the obstacle
        // Zero delta stays exactly put.
        assertEqual(
            clearMargins('top-left', 100, 132, cardW, cardH, AREA,
                rectsFor, others, MIN_WIDGET_GAP, start, 'top-left'),
            [100, 100]);
        // Moving down is closer: the follower must end exactly 4 px away.
        assertEqual(
            clearMargins('top-left', 100, 134, cardW, cardH, AREA,
                rectsFor, others, MIN_WIDGET_GAP, start, 'top-left'),
            [100, 98]);
        // Moving up is allowed, even though it remains a start-relative move.
        assertEqual(
            clearMargins('top-left', 100, 128, cardW, cardH, AREA,
                rectsFor, others, MIN_WIDGET_GAP, start, 'top-left'),
            [100, 96]);
    });

    it('does not reuse the old anchor margins when a release re-anchors', () => {
        const rectsFor = rawRectsFor(250, 150);
        // No legal origin exists inside the work area, so the result comes
        // from the re-anchor fallback. Start margins [100,100] belong to
        // bottom-right; the start origin is [1570,830], which is [100,798]
        // when expressed from top-right.
        const others = [[0, 0, 1920, 1080]];
        assertEqual(
            clearMargins('top-right', 900, 400, 250, 150, AREA,
                rectsFor, others, MIN_WIDGET_GAP, [100, 100], 'bottom-right'),
            [100, 798]);
    });

    it('returns a clear integer base unchanged', () => {
        const cardW = 250 * 0.75;
        const cardH = 150 * 0.75;
        const rectsFor = (anchor, mx, my) => {
            const [x, y] = cardOrigin({anchor, x: mx, y: my}, cardW, cardH, AREA);
            return [{x, y, width: cardW, height: cardH}];
        };
        const base = marginsFor('top-left', 300, 400, cardW, cardH, AREA);
        assertEqual(base, [300, 368]);
        assertEqual(
            clearMargins('top-left', 300, 400, cardW, cardH, AREA, rectsFor,
                [[501, 400, 100, 100]]),
            base);
    });

    // Review finding 1: preservation must only rank standard-clear candidates.
    // The continuous target is exactly 4 px from both obstacles, but rounding
    // the base margins leaves 3.75 px to A. Candidate [1155,336] is legal
    // (4.75 px from A, 178.25 px vertically from B), so it must win even though
    // it does not preserve B's horizontal axis.
    it('returns a legal integer candidate when preservation is impossible', () => {
        const cardW = 187.5;
        const cardH = 135.75;
        const obstacles = [
            [513, 248.75, 59.75, 273.25],
            [768.25, 126.25, 325.75, 63.5],
        ];
        const target = [576.75, 367.75];
        const rectsFor = (anchor, mx, my) => {
            const [x, y] = cardOrigin({anchor, x: mx, y: my}, cardW, cardH, AREA);
            return [{x, y, width: cardW, height: cardH}];
        };
        assertEqual(
            marginsFor('top-right', target[0], target[1], cardW, cardH, AREA),
            [1156, 336]);
        const margins = clearMargins(
            'top-right', target[0], target[1], cardW, cardH, AREA, rectsFor, obstacles);
        assertEqual(margins, [1155, 336]);

        const [x, y] = cardOrigin(
            {anchor: 'top-right', x: margins[0], y: margins[1]}, cardW, cardH, AREA);
        assertEqual([x, y], [577.5, 368]);
        const clearance = ([ox, oy, ow, oh]) => [
            Math.max(ox - (x + cardW), x - (ox + ow)),
            Math.max(oy - (y + cardH), y - (oy + oh)),
        ];
        assertEqual(clearance(obstacles[0]), [4.75, -154]);
        assertEqual(clearance(obstacles[1]), [3.25, 178.25]);
    });
});

describe('stack geometry', () => {
    it('matches stackPlacements for every anchor', () => {
        for (const anchor of ['top-left', 'top-right', 'bottom-left', 'bottom-right']) {
            const leader = {
                id: 'a', stack: 's', anchor, x: 32, y: 40, width: 250, monitor: 0,
            };
            const entries = [
                {widget: leader, model: {}, height: 100},
                {widget: {...leader, id: 'b'}, model: {}, height: 80},
            ];
            const placements = stackPlacements(entries, () => AREA, 1);
            const [leaderX, leaderY] = cardOrigin(leader, 250, 100, AREA);
            const rects = stackRects(
                anchor, leaderX, leaderY, 250, 100,
                [{id: 'a', height: 100}, {id: 'b', height: 80}], 12);
            assertEqual(rects.map(rect => rect.id), ['a', 'b'], anchor);
            for (const rect of rects) {
                const placement = placements.get(rect.id);
                assertEqual(
                    {x: placement.x, y: placement.y, width: placement.width, height: placement.height},
                    {x: rect.x, y: rect.y, width: rect.width, height: rect.height},
                    `${anchor} ${rect.id}`);
            }
        }
    });

    it('flows members away from the anchor corner', () => {
        assertEqual(
            stackRects('top-left', 10, 20, 250, 100, [
                {id: 'a', height: 100}, {id: 'b', height: 80},
            ], 12),
            [
                {id: 'a', x: 10, y: 20, width: 250, height: 100},
                {id: 'b', x: 10, y: 132, width: 250, height: 80},
            ]);
        assertEqual(
            stackRects('bottom-right', 10, 500, 250, 100, [
                {id: 'a', height: 100}, {id: 'b', height: 80},
            ], 12),
            [
                {id: 'a', x: 10, y: 500, width: 250, height: 100},
                {id: 'b', x: 10, y: 408, width: 250, height: 80},
            ]);
    });
});

describe('alignment gravity', () => {
    it('snaps edges and centres', () => {
        let [x, y, guides] = gravitySnap(105, 400, 250, 150, [[100, 200, 250, 150]], AREA);
        assertEqual([x, y], [100, 400]);
        assert(guides.some(([axis, at]) => axis === 'x' && at === 100));
        assert(guides.every(([axis]) => axis === 'x'));

        [x, y, guides] = gravitySnap(140, 400, 100, 150, [[100, 200, 200, 150]], AREA);
        assertEqual([x, y], [150, 400]);
        assert(guides.some(([axis, at]) => axis === 'x' && at === 200));

        [x, y, guides] = gravitySnap(500, 106, 250, 100, [[100, 100, 250, 100]], AREA);
        assertEqual([x, y], [500, 100]);
        assert(guides.some(([axis, at]) => axis === 'y' && at === 100));
    });

    it('respects thresholds and screen edges', () => {
        assertEqual(gravitySnap(113, 400, 250, 150, [[100, 200, 250, 150]], AREA).slice(0, 2),
            [113, 400]);
        assertEqual(gravitySnap(500, 109, 250, 100, [[100, 100, 250, 100]], AREA)[1], 109);
        const [x, y, guides] = gravitySnap(195, 400, 300, 150, [[105, 200, 100, 150]],
            {x: 0, y: 32, width: 500, height: 1048});
        assertEqual([x, y], [195, 400]);
        assertEqual(guides, []);
        assertEqual(gravitySnap(10, 20, 250, 150, [], AREA), [10, 20, []]);
    });

    it('aligns both axes independently', () => {
        const others = [[100, 500, 250, 100], [700, 300, 250, 100]];
        const [x, y, guides] = gravitySnap(104, 304, 250, 100, others, AREA);
        assertEqual([x, y], [100, 300]);
        assert(guides.some(([axis, at]) => axis === 'x' && at === 100));
        assert(guides.some(([axis, at]) => axis === 'y' && at === 300));
    });
});

describe('per-widget appearance', () => {
    const appearance = {theme: 'dark', accent: 'blue', opacity: 0.9};

    it('inherits the global palette by default', () => {
        assertEqual(paletteFor({}, appearance, true),
            {...palette('dark', 'blue', 0.9, true), font: null});
    });

    it('uses accent and opacity overrides', () => {
        assertEqual(
            paletteFor({accent: 'yellow', opacity: 0.5}, appearance, true),
            {...palette('dark', 'yellow', 0.5, true), font: null},
        );
    });

    it('attaches the per-widget font', () => {
        assertEqual(paletteFor({font_family: 'Cantarell', font_scale: 1.25}, appearance, true).font,
            {family: 'Cantarell', scale: 1.25});
        assertEqual(paletteFor({font_scale: 1.5}, appearance, true).font,
            {family: null, scale: 1.5});
    });
});

function fakeStats() {
    const snapshot = emptySnapshot();
    return {
        samples: 0,
        snapshot,
        sample(needs, options) {
            this.samples++;
            this.lastNeeds = needs;
            this.lastOptions = options;
            return Promise.resolve(snapshot);
        },
        processes: () => [],
    };
}

// A monotonic clock for Scene's injected `monotonicMs`. Each read advances
// `stepMs`, so budget expiry depends on the test, not on runner speed.
function fakeMonotonic(stepMs) {
    let now = 0;
    return () => {
        const current = now;
        now += stepMs;
        return current;
    };
}

describe('stacks', () => {
    it('flows members below the leader from its corner', () => {
        const leader = {
            id: 'a', stack: 's', anchor: 'top-left', x: 32, y: 32,
            width: 250, monitor: 0,
        };
        const second = {...leader, id: 'b'};
        const entries = [
            {widget: leader, model: {}, height: 100},
            {widget: second, model: {}, height: 80},
        ];
        const placements = stackPlacements(entries, () => AREA, 1);
        assertEqual(placements.get('a'), {
            x: 32, y: 64, width: 250, height: 100, leaderId: 'a', monitor: 0,
        });
        assertEqual(placements.get('b'), {
            x: 32, y: 176, width: 250, height: 80, leaderId: 'a', monitor: 0,
        });
    });
});

describe('rotating stacks', () => {
    it('places the visible member in the leader slot', () => {
        const leader = {
            id: 'a', stack: 's', anchor: 'top-left', x: 32, y: 32,
            width: 250, monitor: 0,
        };
        const second = {...leader, id: 'b', x: 400, y: 400};
        const leaderEntry = {widget: leader, model: {}, height: 100};
        const placements = stackPlacements(
            [{widget: second, model: {}, height: 80}], () => AREA, 1, 12,
            new Map([['s', leaderEntry]]));
        assertEqual(placements.get('b'), {
            x: 32, y: 64, width: 250, height: 80, leaderId: 'a', monitor: 0,
        });
    });

    it('turns a member into the leader slot with the leader anchor and width', () => {
        const leader = {
            id: 'a', stack: 's', anchor: 'bottom-right', x: 16, y: 24,
            width: 200, monitor: 0,
        };
        const member = {
            ...leader, id: 'b', anchor: 'top-left', x: 400, y: 400, width: 320,
        };
        const placements = stackPlacements(
            [{widget: member, model: {}, height: 80}], () => AREA, 1, 12,
            new Map([['s', {widget: leader, model: {}, height: 100}]]));
        assertEqual(placements.get('b'), {
            x: AREA.x + AREA.width - 200 - 16,
            y: AREA.y + AREA.height - 80 - 24,
            width: 200, height: 80, leaderId: 'a', monitor: 0,
        });
    });
});

describe('Scene', () => {
    it('builds entries, samples only what is needed and updates within the budget', async () => {
        const stats = fakeStats();
        const updated = [];
        // A frozen injected clock keeps every due card inside the budget, so
        // the all-updated path does not depend on runner speed.
        const scene = new Scene({
            stats,
            onUpdate: entry => updated.push(entry.widget.type),
            budgetUs: 4000,
            monotonicMs: fakeMonotonic(0),
        });
        const config = defaultConfig();
        config.widgets.push({...config.widgets[0], id: 'off', enabled: false});
        const entries = scene.setConfig(config);
        assertEqual(entries.map(entry => entry.widget.id), ['starter-clock', 'starter-cpu', 'starter-memory']);
        scene.updateDue(0, true);
        assertEqual(updated, ['clock', 'cpu', 'memory']);
        assert(entries.every(entry => entry.model && entry.height > 0));
        scene.tick(1000);
        await settle();
        assertEqual([...stats.lastNeeds].sort(), ['cpu', 'memory']);
        assertEqual(scene.history.get('cpu').length, 1);
        scene.destroy();
    });

    it('stops at the update budget and finishes the rest on the next pass', () => {
        const stats = fakeStats();
        const updated = [];
        // Each clock read costs 2 ms, so a 4 ms budget updates exactly two of
        // the three starter cards; the third remains due for the next pass.
        const scene = new Scene({
            stats,
            onUpdate: entry => updated.push(entry.widget.type),
            budgetUs: 4000,
            monotonicMs: fakeMonotonic(2),
        });
        const entries = scene.setConfig(defaultConfig());
        scene.updateDue(0, true);
        assertEqual(updated, ['clock', 'cpu']);
        assertEqual(entries.map(entry => [entry.widget.id, entry.model !== null]), [
            ['starter-clock', true],
            ['starter-cpu', true],
            ['starter-memory', false],
        ]);
        scene.updateDue(0);
        assertEqual(updated, ['clock', 'cpu', 'memory']);
        assert(entries.every(entry => entry.model && entry.height > 0));
        scene.destroy();
    });

    it('builds a card with a per-widget font', () => {
        const scene = new Scene({stats: fakeStats()});
        const config = defaultConfig();
        config.widgets = [{
            id: 'font', type: 'note', title: 'Note', monitor: 0, anchor: 'top-left', x: 0, y: 0,
            width: 250, refresh: 3600, enabled: true,
            options: {text: 'A note that wraps over several lines at a larger size.', align: 'left'},
            font_family: 'Cantarell', font_scale: 1.5,
        }];
        const [entry] = scene.setConfig(config);
        scene.update(entry);
        assert(entry.model, 'the font card has no model');
        assert(entry.height > 0, 'the font card was not measured');
        const plain = {...config.widgets[0], id: 'plain'};
        delete plain.font_family;
        delete plain.font_scale;
        const plainScene = new Scene({stats: fakeStats()});
        const [plainEntry] = plainScene.setConfig({...config, widgets: [plain]});
        plainScene.update(plainEntry);
        assert(entry.height > plainEntry.height,
            `scaled font height ${entry.height} should exceed ${plainEntry.height}`);
        scene.destroy();
        plainScene.destroy();
    });

    it('does not leak a card font into the next card in the same scene', () => {
        const base = {
            id: 'font', type: 'note', title: 'Note', monitor: 0, anchor: 'top-left',
            x: 0, y: 0, width: 250, refresh: 3600, enabled: true,
            options: {text: 'A note that wraps over several lines at a larger size.', align: 'left'},
            font_family: 'Cantarell', font_scale: 2,
        };
        const plain = {...base, id: 'plain'};
        delete plain.font_family;
        delete plain.font_scale;

        const plainScene = new Scene({stats: fakeStats()});
        const [plainEntry] = plainScene.setConfig({...defaultConfig(), widgets: [plain]});
        plainScene.update(plainEntry);

        for (const widgets of [[base, plain], [plain, base]]) {
            const scene = new Scene({stats: fakeStats()});
            const entries = scene.setConfig({...defaultConfig(), widgets});
            for (const entry of entries)
                scene.update(entry);
            const plainResult = entries.find(entry => entry.widget.id === 'plain');
            assertEqual(plainResult.height, plainEntry.height,
                `plain card after ${entries[0].widget.id}`);
            scene.destroy();
        }
        plainScene.destroy();
    });

    it('skips repaints when a due card\'s model has not changed', () => {
        const updated = [];
        const scene = new Scene({stats: fakeStats(), onUpdate: entry => updated.push(entry.widget.id)});
        scene.setConfig(defaultConfig());
        scene.updateDue(0, true);
        updated.length = 0;
        // The clock is due at 1 s, but its model is unchanged within the same
        // second and the stats snapshot is the same: no redraw is needed.
        scene.updateDue(1500);
        assertEqual(updated, []);
        scene.destroy();
    });

    it('wires data sources and the calendar hint', () => {
        const calendar = {data: () => null, missingHint: 'Events appear after the desktop shows this calendar'};
        const scene = new Scene({stats: fakeStats(), calendar});
        const config = defaultConfig();
        config.widgets = [{
            id: 'cal', type: 'calendar', title: 'Calendar', monitor: 0, anchor: 'top-left', x: 0, y: 0,
            width: 250, refresh: 60, enabled: true, options: {show_month: false, days: 7, max_events: 4},
        }];
        const [entry] = scene.setConfig(config);
        scene.update(entry);
        assertEqual(entry.model.empty, calendar.missingHint);
        scene.destroy();
    });

    it('gives each network card its own interfaces and history', async () => {
        const stats = fakeStats();
        stats.snapshot.network = {
            received: 100, transmitted: 200,
            received_per_second: 100, transmitted_per_second: 200,
        };
        stats.snapshot.networkInterfaces = {
            eth0: {received: 10, transmitted: 20, received_per_second: 1, transmitted_per_second: 2},
            wg0: {received: 1000, transmitted: 2000, received_per_second: 10, transmitted_per_second: 20},
        };
        const scene = new Scene({stats});
        const widget = (id, interfaces) => ({
            id, type: 'network', title: id, monitor: 0, anchor: 'top-right',
            x: 0, y: 0, width: 250, refresh: 2, enabled: true,
            options: {show_bar: false, interfaces},
        });
        scene.setConfig({widgets: [
            widget('wired', ['eth0']), widget('vpn', ['wg0']), widget('auto', []),
        ]});
        scene.tick(1000);
        await settle();
        assertEqual(stats.lastOptions, {interfaces: ['eth0', 'wg0']});
        assertEqual(scene.history.get('net_down:eth0'), [1]);
        assertEqual(scene.history.get('net_up:wg0'), [20]);

        for (const id of ['wired', 'vpn', 'auto'])
            scene.update(scene.entry(id));
        const wired = scene.entry('wired').model;
        const vpn = scene.entry('vpn').model;
        const auto = scene.entry('auto').model;
        assertEqual([wired.value, wired.primary, wired.history, wired.historyUp],
            [formatRate(1), formatRate(2), [1], [2]]);
        assertEqual([vpn.value, vpn.primary, vpn.history, vpn.historyUp],
            [formatRate(10), formatRate(20), [10], [20]]);
        assertEqual([auto.value, auto.primary, auto.history, auto.historyUp],
            [formatRate(100), formatRate(200), [100], [200]]);
        scene.destroy();
    });

    it('sums overlapping interface selections independently per card', async () => {
        const stats = fakeStats();
        stats.snapshot.network = {
            received: 100, transmitted: 200,
            received_per_second: 100, transmitted_per_second: 200,
        };
        stats.snapshot.networkInterfaces = {
            eth0: {received: 10, transmitted: 20, received_per_second: 1, transmitted_per_second: 2},
            wg0: {received: 1000, transmitted: 2000, received_per_second: 10, transmitted_per_second: 20},
            wlan0: {received: 100, transmitted: 200, received_per_second: 5, transmitted_per_second: 6},
        };
        const scene = new Scene({stats});
        const widget = (id, interfaces) => ({
            id, type: 'network', title: id, monitor: 0, anchor: 'top-right',
            x: 0, y: 0, width: 250, refresh: 2, enabled: true,
            options: {show_bar: false, interfaces},
        });
        scene.setConfig({widgets: [
            widget('wired', ['eth0']),
            widget('vpn', ['wg0']),
            widget('both', ['eth0', 'wg0']),
            widget('auto', []),
        ]});
        scene.tick(1000);
        await settle();
        // One read serves every card, and only selected names are requested.
        assertEqual(stats.lastOptions, {interfaces: ['eth0', 'wg0']});
        for (const id of ['wired', 'vpn', 'both', 'auto'])
            scene.update(scene.entry(id));
        assertEqual(scene.entry('wired').model.value, formatRate(1));
        assertEqual(scene.entry('vpn').model.value, formatRate(10));
        assertEqual(scene.entry('both').model.value, formatRate(11));
        assertEqual(scene.entry('both').model.primary, formatRate(22));
        assertEqual(scene.entry('both').model.history, [11]);
        assertEqual(scene.entry('both').model.historyUp, [22]);
        // Empty selection keeps the physical aggregate and its own history.
        assertEqual(scene.entry('auto').model.value, formatRate(100));
        assertEqual(scene.entry('auto').model.history, [100]);
        assertEqual(scene.entry('auto').model.historyUp, [200]);
        scene.destroy();
    });

    it('stops and clears per-interface history when network is not needed', async () => {
        const stats = fakeStats();
        stats.snapshot.networkInterfaces = {
            eth0: {received: 1, transmitted: 1, received_per_second: 1, transmitted_per_second: 1},
        };
        const scene = new Scene({stats});
        const network = {
            id: 'n', type: 'network', title: 'N', monitor: 0, anchor: 'top-right',
            x: 0, y: 0, width: 250, refresh: 2, enabled: true,
            options: {show_bar: false, interfaces: ['eth0']},
        };
        const cpu = {
            id: 'c', type: 'cpu', title: 'C', monitor: 0, anchor: 'top-right',
            x: 0, y: 0, width: 250, refresh: 2, enabled: true, options: {show_bar: true},
        };
        scene.setConfig({widgets: [network, cpu]});
        scene.tick(1000);
        await settle();
        assertEqual(scene.history.get('net_down:eth0'), [1]);

        scene.setConfig({widgets: [cpu]});
        scene.tick(2000);
        await settle();
        scene.tick(3000);
        await settle();
        assertEqual(scene.history.get('net_down:eth0'), []);
        assertEqual(scene.history.get('net_up:eth0'), []);
        scene.destroy();
    });

    it('clears only the removed network card\'s interface history', async () => {
        const stats = fakeStats();
        stats.snapshot.networkInterfaces = {
            eth0: {received: 1, transmitted: 1, received_per_second: 1, transmitted_per_second: 1},
            wg0: {received: 2, transmitted: 2, received_per_second: 10, transmitted_per_second: 10},
        };
        const scene = new Scene({stats});
        const widget = (id, interfaces) => ({
            id, type: 'network', title: id, monitor: 0, anchor: 'top-right',
            x: 0, y: 0, width: 250, refresh: 2, enabled: true,
            options: {show_bar: false, interfaces},
        });
        const cpu = {
            id: 'c', type: 'cpu', title: 'C', monitor: 0, anchor: 'top-right',
            x: 0, y: 0, width: 250, refresh: 2, enabled: true, options: {show_bar: true},
        };
        scene.setConfig({widgets: [widget('wired', ['eth0']), widget('vpn', ['wg0']), cpu]});
        scene.tick(1000);
        await settle();
        assertEqual(scene.history.get('net_down:eth0'), [1]);
        assertEqual(scene.history.get('net_down:wg0'), [10]);

        // The provider returns only the remaining selection from now on.
        stats.snapshot.networkInterfaces = {
            eth0: {received: 1, transmitted: 1, received_per_second: 1, transmitted_per_second: 1},
        };
        // Removing one card clears its series but keeps the other card's.
        scene.setConfig({widgets: [widget('wired', ['eth0']), cpu]});
        scene.tick(2000);
        await settle();
        assertEqual(scene.history.get('net_down:eth0'), [1, 1]);
        assertEqual(scene.history.get('net_down:wg0'), []);
        assertEqual(scene.history.get('net_up:wg0'), []);

        scene.setConfig({widgets: [cpu]});
        scene.tick(3000);
        await settle();
        assertEqual(scene.history.get('net_down:eth0'), []);
        assertEqual(scene.history.get('net_up:eth0'), []);
        scene.destroy();
    });

    it('does not let an in-flight sample repopulate cleared history', async () => {
        const snapshot = emptySnapshot();
        snapshot.networkInterfaces = {
            eth0: {received: 1, transmitted: 1, received_per_second: 1, transmitted_per_second: 1},
        };
        let resolveSample = null;
        const stats = {
            snapshot,
            sample() {
                return new Promise(resolve => {
                    resolveSample = () => resolve(snapshot);
                });
            },
            processes: () => [],
        };
        const scene = new Scene({stats});
        const network = {
            id: 'n', type: 'network', title: 'N', monitor: 0, anchor: 'top-right',
            x: 0, y: 0, width: 250, refresh: 2, enabled: true,
            options: {show_bar: false, interfaces: ['eth0']},
        };
        const cpu = {
            id: 'c', type: 'cpu', title: 'C', monitor: 0, anchor: 'top-right',
            x: 0, y: 0, width: 250, refresh: 2, enabled: true, options: {show_bar: true},
        };
        scene.setConfig({widgets: [network, cpu]});
        scene.tick(1000); // starts a sample that has not resolved yet
        scene.setConfig({widgets: [cpu]}); // clears the interface history
        resolveSample();
        await settle();
        assertEqual(scene.history.get('net_down:eth0'), []);
        assertEqual(scene.history.get('net_up:eth0'), []);
        scene.destroy();
    });

    it('drops an in-flight sample after one of several network cards is removed', async () => {
        const snapshot = emptySnapshot();
        snapshot.networkInterfaces = {
            eth0: {received: 1, transmitted: 1, received_per_second: 1, transmitted_per_second: 1},
            wg0: {received: 2, transmitted: 2, received_per_second: 2, transmitted_per_second: 2},
        };
        let calls = 0;
        let resolveSample = null;
        const stats = {
            snapshot,
            sample(needs, options) {
                calls++;
                this.lastOptions = options;
                // Like StatsProvider, return exactly the requested names.
                const result = emptySnapshot();
                result.networkInterfaces = Object.create(null);
                for (const name of options?.interfaces ?? [])
                    result.networkInterfaces[name] = snapshot.networkInterfaces[name];
                if (calls === 1) {
                    return new Promise(resolve => {
                        resolveSample = () => resolve(result);
                    });
                }
                return Promise.resolve(result);
            },
            processes: () => [],
        };
        const scene = new Scene({stats});
        const widget = (id, interfaces) => ({
            id, type: 'network', title: id, monitor: 0, anchor: 'top-right',
            x: 0, y: 0, width: 250, refresh: 2, enabled: true,
            options: {show_bar: false, interfaces},
        });
        const cpu = {
            id: 'c', type: 'cpu', title: 'C', monitor: 0, anchor: 'top-right',
            x: 0, y: 0, width: 250, refresh: 2, enabled: true, options: {show_bar: true},
        };
        scene.setConfig({widgets: [widget('wired', ['eth0']), widget('vpn', ['wg0']), cpu]});
        scene.tick(1000); // starts a sample that has not resolved yet
        assert(resolveSample, 'the first sample did not start');
        scene.setConfig({widgets: [widget('wired', ['eth0']), cpu]});
        resolveSample();
        await settle();
        // The stale sample is discarded whole: neither card gets a point.
        assertEqual(scene.history.get('net_down:eth0'), []);
        assertEqual(scene.history.get('net_down:wg0'), []);

        scene.tick(2000);
        await settle();
        assertEqual(scene.history.get('net_down:eth0'), [1]);
        assertEqual(scene.history.get('net_down:wg0'), []);
        assertEqual(stats.lastOptions, {interfaces: ['eth0']});
        scene.destroy();
    });

    it('aligns summed interface history at the newest sample', () => {
        const scene = new Scene({stats: fakeStats()});
        for (const value of [1, 2, 3, 4, 5, 6])
            scene.history.push('net_down:eth0', value);
        scene.history.push('net_down:wg0', 60);
        assertEqual(scene._sumInterfaceHistory('net_down', ['eth0', 'wg0']),
            [1, 2, 3, 4, 5, 66]);
        scene.destroy();
    });

    it('keeps per-interface history chronological as interfaces appear and disappear', async () => {
        const netdev = ({eth0, wg0 = null}) => [
            'Inter-|   Receive                                                |  Transmit',
            ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
            `  eth0: ${eth0} 0 0 0 0 0 0 0 ${eth0 * 2} 0 0 0 0 0 0 0`,
            ...(wg0 === null ? [] : [
                `   wg0: ${wg0} 0 0 0 0 0 0 0 ${wg0 * 2} 0 0 0 0 0 0 0`,
            ]),
        ].join('\n');
        const files = {'/proc/net/dev': netdev({eth0: 1000})};
        const stats = new StatsProvider({
            read: async path => Object.hasOwn(files, path) ? files[path] : null,
            list: async () => [],
            exists: async () => false,
            readLink: async () => null,
        });
        const scene = new Scene({stats});
        scene.setConfig({widgets: [{
            id: 'n', type: 'network', title: 'N', monitor: 0, anchor: 'top-right',
            x: 0, y: 0, width: 250, refresh: 2, enabled: true,
            options: {show_bar: false, interfaces: ['eth0', 'wg0']},
        }]});
        const previousSample = () => {
            const at = GLib.get_monotonic_time() / 1e6 - 2;
            stats._last.interfaceCounters.time = at;
            stats._last.network.time = at;
        };

        scene.tick(1000);
        await settle();
        assertEqual(scene.history.get('net_down:eth0'), [0]);
        assertEqual(scene.history.get('net_down:wg0'), [0]); // absent: zero-filled

        // wg0 appears: its first sample has no previous counters, so it is a
        // zero at the current point, not a shift of an old value.
        files['/proc/net/dev'] = netdev({eth0: 3000, wg0: 5000});
        previousSample();
        scene.tick(2000);
        await settle();
        const appeared = scene.history.get('net_down:wg0');
        assertEqual(appeared.length, 2);
        assertEqual([appeared[0], appeared[1]], [0, 0]);

        files['/proc/net/dev'] = netdev({eth0: 6000, wg0: 9000});
        previousSample();
        scene.tick(3000);
        await settle();
        const present = scene.history.get('net_down:wg0');
        assertEqual(present.length, 3);
        assert(present[2] > 0);

        // wg0 disappears: it still gets a zero sample, keeping both series
        // the same length and the graph chronological.
        files['/proc/net/dev'] = netdev({eth0: 9000});
        previousSample();
        scene.tick(4000);
        await settle();
        const disappeared = scene.history.get('net_down:wg0');
        assertEqual(disappeared.length, 4);
        assertEqual(disappeared[3], 0);

        const eth0 = scene.history.get('net_down:eth0');
        const eth0Up = scene.history.get('net_up:eth0');
        const wg0Up = scene.history.get('net_up:wg0');
        assertEqual(eth0.length, 4);
        scene.update(scene.entry('n'));
        assertEqual(scene.entry('n').model.history,
            eth0.map((value, index) => value + disappeared[index]));
        assertEqual(scene.entry('n').model.historyUp,
            eth0Up.map((value, index) => value + wg0Up[index]));
        scene.destroy();
    });

    it('keeps an interface named __proto__ as data in cards and history', async () => {
        const stats = fakeStats();
        stats.snapshot.networkInterfaces = Object.create(null);
        stats.snapshot.networkInterfaces.eth0 = {
            received: 10, transmitted: 20, received_per_second: 1, transmitted_per_second: 2,
        };
        stats.snapshot.networkInterfaces.__proto__ = {
            received: 7, transmitted: 9, received_per_second: 3, transmitted_per_second: 4,
        };
        const scene = new Scene({stats});
        scene.setConfig({widgets: [{
            id: 'n', type: 'network', title: 'N', monitor: 0, anchor: 'top-right',
            x: 0, y: 0, width: 250, refresh: 2, enabled: true,
            options: {show_bar: false, interfaces: ['__proto__', 'eth0']},
        }]});
        scene.tick(1000);
        await settle();
        assertEqual(scene.history.get('net_down:__proto__'), [3]);
        assertEqual(scene.history.get('net_up:__proto__'), [4]);
        scene.update(scene.entry('n'));
        assertEqual(scene.entry('n').model.value, formatRate(4));
        assertEqual(scene.entry('n').model.primary, formatRate(6));
        assertEqual(scene.entry('n').model.history, [4]);
        assertEqual(scene.entry('n').model.historyUp, [6]);
        scene.destroy();
    });

    it('moves widgets without new entries', () => {
        const scene = new Scene({stats: fakeStats()});
        const config = defaultConfig();
        const [first] = scene.setConfig(config);
        const moved = JSON.parse(JSON.stringify(config));
        moved.widgets[0].x = 400;
        scene.moveWidgets(moved);
        assert(scene.entry('starter-clock') === first);
        assertEqual(first.widget.x, 400);
        scene.destroy();
    });
});

function previewSources() {
    const calls = [];
    const record = name => () => {
        calls.push(name);
        return null;
    };
    const stats = fakeStats();
    stats.processes = () => {
        calls.push('stats.processes');
        return [];
    };
    return {
        calls,
        stats,
        disks: {read: record('disks.read')},
        gpu: {read: record('gpu.read')},
        providers: {
            netperf: record('providers.netperf'),
            nowPlaying: record('providers.nowPlaying'),
            nvidia: record('providers.nvidia'),
            devices: record('providers.devices'),
            updates: record('providers.updates'),
            command: record('providers.command'),
        },
        online: {data: record('online.data')},
        weather: {get: record('weather.get')},
        calendar: {data: record('calendar.data'), missingHint: 'calendar hint'},
        art: record('art'),
        timers: {state: record('timers.state')},
        clipboard: {data: record('clipboard.data')},
        photos: {data: record('photos.data')},
        photoArt: record('photoArt'),
    };
}

// A deterministic, fully populated local stats snapshot. Preview must use
// these values instead of the scene's own (possibly empty/needs-filtered)
// snapshot, and must never sample to obtain them.
function previewSnapshot() {
    const snapshot = emptySnapshot();
    snapshot.cpu = {percent: 42, cores: 8, load: [1.5, 0.5, 0.25]};
    snapshot.memory = {
        total: 16 * 1024 ** 3, available: 4 * 1024 ** 3,
        used: 12 * 1024 ** 3, percent: 75,
    };
    snapshot.network = {
        received: 1000, transmitted: 2000,
        received_per_second: 1000, transmitted_per_second: 2000,
    };
    snapshot.networkInterfaces = {
        eth0: {received: 10, transmitted: 20, received_per_second: 1000, transmitted_per_second: 2000},
        wg0: {received: 1, transmitted: 2, received_per_second: 10, transmitted_per_second: 20},
        wlan0: {received: 100, transmitted: 200, received_per_second: 100, transmitted_per_second: 200},
    };
    snapshot.battery = {percent: 66, status: 'Discharging', charging: false, full: false};
    snapshot.temperature = {celsius: 55, sensor: 'cpu_thermal'};
    snapshot.uptime = 93784;
    snapshot.system = {hostname: 'preview-host', os: 'Preview OS', kernel: '6.8.0-test'};
    snapshot.cores = [10, 20, 30, 40];
    snapshot.disk_io = {read_per_second: 4096, write_per_second: 2048, busy: 12, disks: 2};
    return snapshot;
}

describe('Scene preview', () => {
    it('builds every type without touching live sources, timers or refresh callbacks', () => {
        const sources = previewSources();
        const scene = new Scene({
            ...sources,
            onUpdate: () => sources.calls.push('onUpdate'),
            timer: (name, body) => {
                sources.calls.push(`timer:${name}`);
                return body();
            },
        });
        for (const type of Object.keys(WIDGET_TYPES)) {
            const before = sources.calls.length;
            const {model, height} = scene.preview(newWidget(type));
            assert(model, `${type}: no model`);
            assert(Number.isFinite(height) && height > 0, `${type}: bad height ${height}`);
            assertEqual(sources.calls.slice(before), [], `${type} touched live sources`);
        }
        assertEqual(sources.stats.samples, 0, 'preview sampled statistics');
        assertEqual(scene.entries(), [], 'preview stored entries');
        scene.destroy();
    });

    it('ignores a coalesced/needs-filtered scene stats provider', () => {
        const stats = fakeStats();
        const scene = new Scene({stats});
        // A shared provider may resolve an overlapping sample with another
        // caller's needs; the preview must use the snapshot it was given.
        stats.sample = () => {
            stats.samples++;
            return Promise.resolve(emptySnapshot());
        };
        const snapshot = emptySnapshot();
        snapshot.memory = {total: 16, available: 4, used: 12, percent: 75};
        const {model} = scene.preview(newWidget('memory'), snapshot, 1);
        assertEqual(model.value, '75%');
        assertEqual(stats.samples, 0, 'Scene.preview called the scene stats provider');
        scene.destroy();
    });

    it('uses the supplied snapshot for real local values', () => {
        const stats = fakeStats();
        const scene = new Scene({stats});
        const snapshot = previewSnapshot();
        const history = new History();
        history.record(snapshot);
        const value = type => scene.preview(newWidget(type), snapshot, 1, history).model;

        const cpu = value('cpu');
        assertEqual([cpu.value, cpu.primary, cpu.secondary, cpu.history],
            ['42%', '8 cores', 'load 1.50', [0.42]]);
        const memory = value('memory');
        assertEqual([memory.value, memory.history], ['75%', [0.75]]);
        const uptime = value('uptime');
        assertEqual(uptime.value, formatDuration(93784));
        const system = value('system');
        assertEqual([system.value, system.primary, system.secondary],
            ['Preview OS', 'preview-host', 'Kernel 6.8.0-test']);
        const battery = value('battery');
        assertEqual([battery.value, battery.primary, battery.secondary],
            ['66%', 'Discharging', 'On battery']);
        const temperature = value('temperature');
        assertEqual([temperature.value, temperature.primary, temperature.secondary],
            ['55°', 'Normal', 'cpu_thermal']);
        const cores = value('cores');
        assertEqual([cores.value, cores.primary, cores.cores],
            ['25%', '4 cores · busiest 40%', [0.1, 0.2, 0.3, 0.4]]);
        const disk = value('disk_io');
        assertEqual([disk.value, disk.primary, disk.history, disk.historyUp],
            [formatRate(4096), formatRate(2048), [4096], [2048]]);
        const network = value('network');
        assertEqual([network.value, network.primary, network.history, network.historyUp],
            [formatRate(1000), formatRate(2000), [1000], [2000]]);
        const template = value('template');
        assert(template.value.includes('CPU 42%'),
            `template did not use the supplied snapshot: ${template.value}`);
        assertEqual(stats.samples, 0, 'preview sampled statistics');
        scene.destroy();
    });

    it('keeps per-interface rates and history in a network preview', () => {
        const stats = fakeStats();
        // The scene's own history/snapshot must not leak into the preview.
        stats.snapshot.networkInterfaces = {
            eth0: {received: 0, transmitted: 0, received_per_second: 999, transmitted_per_second: 999},
            wg0: {received: 0, transmitted: 0, received_per_second: 999, transmitted_per_second: 999},
        };
        const scene = new Scene({stats});
        scene.history.push('net_down:eth0', 999);
        const snapshot = emptySnapshot();
        snapshot.networkInterfaces = {
            eth0: {received: 10, transmitted: 20, received_per_second: 1000, transmitted_per_second: 2000},
            wg0: {received: 1, transmitted: 2, received_per_second: 10, transmitted_per_second: 20},
            wlan0: {received: 100, transmitted: 200, received_per_second: 100, transmitted_per_second: 200},
        };
        const history = new History();
        history.push('net_down:eth0', 1000);
        history.push('net_up:eth0', 2000);
        history.push('net_down:wg0', 10);
        history.push('net_up:wg0', 20);
        history.push('net_down:eth0', 1010);
        history.push('net_up:eth0', 2020);
        const widget = newWidget('network');
        widget.options.interfaces = ['eth0', 'wg0'];
        const {model} = scene.preview(widget, snapshot, 1, history);
        // Rates sum the selected interfaces only (wlan0 is excluded).
        assertEqual(model.value, formatRate(1010));
        assertEqual(model.primary, formatRate(2020));
        // wg0 has one sample, aligned at the newest end of eth0's two.
        assertEqual(model.history, [1000, 1020]);
        assertEqual(model.historyUp, [2000, 2040]);
        assertEqual(scene.history.get('net_down:eth0'), [999],
            'preview used or mutated the scene history');
        assertEqual(stats.samples, 0);
        scene.destroy();
    });

    it('uses the supplied preview history for graph series', () => {
        const stats = fakeStats();
        const scene = new Scene({stats});
        const snapshot = emptySnapshot();
        snapshot.cpu = {percent: 42, cores: 8, load: [0, 0, 0]};
        const history = new History();
        history.record(snapshot, new Set(['cpu']));
        const {model} = scene.preview(newWidget('cpu'), snapshot, 1, history);
        assertEqual(model.history, [0.42]);
        assertEqual(stats.samples, 0);
        scene.destroy();
    });

    it('gives calendar data only to the calendar card when explicitly enabled', () => {
        const sources = previewSources();
        const now = Date.now() / 1000;
        const marker = 'Preview-only event';
        sources.calendar.data = widget => {
            sources.calls.push(`calendar.data:${widget.type}`);
            return {
                hasCalendars: true,
                events: [{summary: marker, start: now + 3600, end: now + 7200}],
            };
        };
        const scene = new Scene({...sources, previewCalendar: true});
        for (const type of Object.keys(WIDGET_TYPES)) {
            const before = sources.calls.length;
            const {model} = scene.preview(newWidget(type));
            assert(model, `${type}: no model`);
            const calls = sources.calls.slice(before);
            if (type === 'calendar') {
                assertEqual(calls, ['calendar.data:calendar']);
                assert(model.rows.some(row => row.label === marker),
                    'the calendar preview did not use the calendar copy');
            } else {
                assertEqual(calls, [], `${type} touched live sources`);
                if (type === 'next_meeting') {
                    assertEqual(model.value, '–', 'next_meeting used calendar data');
                    assert(!JSON.stringify(model).includes(marker),
                        'next_meeting received the calendar event');
                }
            }
        }
        scene.destroy();
    });

    it('does not read a shell calendar unless previewCalendar is set', () => {
        const sources = previewSources();
        const scene = new Scene(sources);
        for (const type of Object.keys(WIDGET_TYPES)) {
            const before = sources.calls.length;
            const {model} = scene.preview(newWidget(type));
            assert(model, `${type}: no model`);
            assertEqual(sources.calls.slice(before), [], `${type} touched a live source`);
        }
        scene.destroy();
    });

    it('does not change existing scene entries or the previewed widget', () => {
        const sources = previewSources();
        const scene = new Scene({...sources, previewCalendar: true});
        scene.setConfig(defaultConfig());
        scene.updateDue(0, true);
        const snapshot = previewSnapshot();
        const history = new History();
        history.record(snapshot);
        const entriesState = () => scene.entries().map(entry => JSON.stringify({
            widget: entry.widget,
            model: entry.model,
            height: entry.height,
            lastUpdate: entry.lastUpdate,
            signature: entry.signature,
            artSurface: entry.artSurface === undefined ? null : 'surface',
        }));
        const before = entriesState();
        for (const type of Object.keys(WIDGET_TYPES)) {
            const widget = newWidget(type);
            const widgetBefore = JSON.stringify(widget);
            scene.preview(widget, snapshot, 1.5, history);
            assertEqual(JSON.stringify(widget), widgetBefore,
                `${type} preview mutated the input widget`);
        }
        assertEqual(entriesState(), before, 'preview mutated existing entries');
        assertEqual(sources.calls.filter(call => call !== 'calendar.data'), [],
            'preview touched non-calendar sources');
        scene.destroy();
    });

    it('measures and draws previews consistently at the output scale', () => {
        const scene = new Scene({stats: fakeStats()});
        const snapshot = previewSnapshot();
        const appearance = {theme: 'dark', accent: 'blue', opacity: 0.9};
        const check = (widget, outputScale, label) => {
            const {model, height} = scene.preview(widget, snapshot, outputScale);
            assert(model, `${label}: no model`);
            const font = {...(fontFor(widget) ?? {}), outputScale};
            assertEqual(height, measure(model, widget.width, font),
                `${label}: preview height differs from measure`);
            const colors = paletteFor(widget, appearance, true);
            const surface = new Cairo.ImageSurface(Cairo.Format.ARGB32, 900, 3000);
            const cr = new Cairo.Context(surface);
            cr.scale(outputScale, outputScale);
            const drawn = drawCard(cr, model, widget.width, colors);
            assert(Number.isFinite(drawn), `${label}: drawCard returned ${drawn}`);
            assertEqual(drawn, height, `${label}: measure/draw mismatch`);
        };
        for (const type of Object.keys(WIDGET_TYPES)) {
            const widget = newWidget(type);
            widget.font_scale = 1.25;
            check(widget, 1.5, `${type} output 1.5`);
        }
        // Exercise wrapping text across sizes and scales as well.
        for (const width of [180, 250, 340]) {
            for (const outputScale of [0.75, 1, 1.5, 2]) {
                const widget = newWidget('note');
                widget.width = width;
                widget.font_family = 'Cantarell';
                widget.font_scale = 1.5;
                widget.options.text = 'Linux memory marked as cache or buffers can usually ' +
                    'be reclaimed for applications without restarting anything.';
                check(widget, outputScale, `note width ${width} output ${outputScale}`);
            }
        }
        scene.destroy();
    });
});

describe('Now Playing controls', () => {
    it('paints the full 22px media button hit boxes', () => {
        const model = {
            layout: 'media', kind: 'now_playing', title: 'Now Playing',
            value: 'Midnight City', primary: 'M83', secondary: 'Spotify',
            status: 'Paused', fraction: null, elapsed: '', remaining: '',
            showArt: false, actions: ['previous', 'playpause', 'next'],
        };
        const surface = new Cairo.ImageSurface(Cairo.Format.ARGB32, 250, 160);
        const cr = new Cairo.Context(surface);
        drawCard(cr, model, 250, palette('dark', 'blue', 0.9));
        cr.$dispose();
        const path = `${GLib.get_tmp_dir()}/widgetry-media-${GLib.uuid_string_random()}.png`;
        surface.writeToPNG(path);
        const pixbuf = GdkPixbuf.Pixbuf.new_from_file(path);
        const pixels = pixbuf.get_pixels();
        const stride = pixbuf.get_rowstride();
        const channels = pixbuf.get_n_channels();
        const alpha = (x, y) => pixels[y * stride + x * channels + 3];
        for (const rect of mediaActionRects(250)) {
            assertEqual([rect.width, rect.height], [22, 22], rect.id);
            const x = Math.round(rect.x + rect.width / 2);
            // pill(..., 8) only covered y..y+16 of the 22px box; the fixed
            // rounded() fill reaches the bottom edge (y+17 is still button,
            // y+22 is the card background below it).
            const onButton = alpha(x, rect.y + 17);
            const below = alpha(x, rect.y + 22);
            assert(onButton > below + 5,
                `${rect.id}: button alpha ${onButton} at y+17, background ${below} at y+22`);
        }
        GLib.unlink(path);
    });
});

describe('calendar copy', () => {
    it('parses and sanitizes the published copy', () => {
        assertEqual(parseCalendarCopy('{"has_calendars": false, "events": [{"summary": "A", "start": 1, "end": 2}, "x", {"summary": "b"}]}'),
            {hasCalendars: false, events: [{summary: 'A', start: 1, end: 2}]});
        assertEqual(parseCalendarCopy('nope'), null);
        assertEqual(parseCalendarCopy(null), null);
    });

    it('reads the copy asynchronously and follows changes', async () => {
        const dir = `${GLib.get_tmp_dir()}/widgetry-calendar-${GLib.uuid_string_random()}`;
        GLib.mkdir_with_parents(dir, 0o700);
        const path = `${dir}/calendar.json`;
        let changes = 0;
        const copy = new CalendarCopy(() => changes++, path);
        await settle();
        assertEqual(copy.data(), null);
        GLib.file_set_contents(path, '{"has_calendars": true, "events": [{"summary": "Standup", "start": 10, "end": 20}]}');
        for (let wait = 0; wait < 30 && !copy.data(); wait++)
            await sleep(100);
        assertEqual(copy.data().events[0].summary, 'Standup');
        assert(changes >= 2);
        copy.destroy();
        GLib.unlink(path);
        GLib.rmdir(dir);
    });
});
