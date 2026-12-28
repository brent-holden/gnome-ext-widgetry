// The widget scene shared by the desktop (shell/desktop.js) and the
// preferences preview (prefs/canvas.js): where cards go, what data they
// show, and when they refresh. No GNOME Shell or GTK imports.

import GLib from 'gi://GLib';

import {dailyFact} from './facts.js';
import {History, SHADOW, fontFor, measure, viewModel, zoomFor} from './render.js';
import {LIVE_TYPES, photoPath} from './livecards.js';
import {effectiveRefresh} from './power.js';
import {SESSION_ART_TYPES} from './sessions.js';
import {needsFor, roundHalfEven} from './stats.js';

export const TICK_BUDGET_US = 4000;
const SAMPLE_MS = 1000;

// Alignment gravity: a dragged card snaps to another card's edges or centre.
// Vertical alignment (shared x) is easier to hit than horizontal (shared y).
export const GRAVITY_X = 12;
export const GRAVITY_Y = 8;

// The minimum distance between cards while one is being dragged. This is in
// monitor/output pixels, so it does not scale with appearance.scale.
export const MIN_WIDGET_GAP = 4;

// Rects are [x, y, width, height] in the same coordinate space. Accepts the
// {x, y, width, height} objects used by the drag code as well.
function rectParts(rect) {
    return Array.isArray(rect)
        ? rect
        : [rect.x, rect.y, rect.width, rect.height];
}

// How far inside the forbidden region a rect pair is: positive means closer
// than `gap`, zero is exactly `gap`, negative is clear. For one moving rect
// this is the depth of its origin in the obstacle's forbidden rectangle, so
// it also works for a stack member whose forbidden rect is offset from the
// leader's.
function violationDepth(ax, ay, aw, ah, bx, by, bw, bh, gap) {
    const dx = Math.max(bx - (ax + aw), ax - (bx + bw));
    const dy = Math.max(by - (ay + ah), ay - (by + bh));
    return Math.min(gap - dx, gap - dy);
}

function insideBounds(bounds, x, y) {
    if (!bounds)
        return true;
    if (Array.isArray(bounds))
        return x >= bounds[0] && y >= bounds[1] && x <= bounds[2] && y <= bounds[3];
    if ('minX' in bounds)
        return x >= bounds.minX && y >= bounds.minY && x <= bounds.maxX && y <= bounds.maxY;
    return x >= bounds.x && y >= bounds.y &&
        x <= bounds.x + bounds.width && y <= bounds.y + bounds.height;
}

// The nearest origin strictly outside every rect, or null when no candidate
// fits `bounds`. `rects` are forbidden rectangles in origin space; a point
// exactly on an edge is allowed.
function projectOut(x, y, rects, bounds) {
    const strictlyInside = (px, py, rect) =>
        rect.x0 < px && px < rect.x1 && rect.y0 < py && py < rect.y1;
    if (!rects.some(rect => strictlyInside(x, y, rect)))
        return [x, y];
    let best = null;
    let bestDistance = Infinity;
    const consider = (px, py) => {
        if (!insideBounds(bounds, px, py))
            return;
        if (rects.some(rect => strictlyInside(px, py, rect)))
            return;
        const distance = (px - x) ** 2 + (py - y) ** 2;
        // Strictly smaller only: ties keep the earliest candidate.
        if (distance < bestDistance) {
            bestDistance = distance;
            best = [px, py];
        }
    };
    for (const {x0, x1, y0, y1} of rects) {
        const clampedX = Math.min(Math.max(x, x0), x1);
        const clampedY = Math.min(Math.max(y, y0), y1);
        consider(x0, clampedY);
        consider(x1, clampedY);
        consider(clampedX, y0);
        consider(clampedX, y1);
        consider(x0, y0);
        consider(x1, y0);
        consider(x0, y1);
        consider(x1, y1);
    }
    return best;
}

// Keeps a dragged group at least `gap` from `others` ([x, y, w, h] rects).
// `members` are {dx, dy, width, height} offsets from the candidate leader
// origin. Candidate generation is geometric and only clipped when the caller
// supplies origin `bounds`.
//
// `start` is the leader origin when the drag began, or null. It defines the
// already-too-close behavior. A candidate that is no deeper inside any
// forbidden rect than the start was is returned unchanged: that covers a
// zero-delta drag (no teleport), moving away, and sliding along at the
// starting clearance. A candidate that moves closer is resolved to the
// nearest legal origin, so it cannot end up closer than it started. Groups
// that start clear keep the usual hard `gap` rule.
export function keepApartGroup(x, y, members, others, gap = MIN_WIDGET_GAP, bounds = null,
    start = null) {
    const forbidden = [];
    for (const member of members) {
        const dx = member.dx ?? 0;
        const dy = member.dy ?? 0;
        for (const other of others) {
            const [ox, oy, ow, oh] = rectParts(other);
            forbidden.push({
                x0: ox - gap - member.width - dx,
                x1: ox + ow + gap - dx,
                y0: oy - gap - member.height - dy,
                y1: oy + oh + gap - dy,
            });
        }
    }
    const strictlyInside = (px, py, rect) =>
        rect.x0 < px && px < rect.x1 && rect.y0 < py && py < rect.y1;
    const depthIn = (px, py, rect) => Math.min(
        px - rect.x0, rect.x1 - px, py - rect.y0, rect.y1 - py);
    const startDepths = forbidden.map(rect =>
        start && strictlyInside(start[0], start[1], rect)
            ? depthIn(start[0], start[1], rect)
            : 0);

    // "Closer" means deeper inside any one forbidden rect than at drag start.
    // A start-clear drag has depth 0 everywhere, so entering a rect at all is
    // closer and gets the normal minimal projection.
    let closer = false;
    for (let index = 0; index < forbidden.length; index++) {
        const rect = forbidden[index];
        if (strictlyInside(x, y, rect) && depthIn(x, y, rect) > startDepths[index]) {
            closer = true;
            break;
        }
    }
    if (!closer)
        return [x, y];

    // The start is always an allowed origin; use it rather than returning a
    // candidate that is still too close when no projection fits the bounds.
    return projectOut(x, y, forbidden, bounds) ?? (start ? [start[0], start[1]] : [x, y]);
}

// Single-card convenience wrapper. `start` has the same meaning as in
// keepApartGroup(); there is no separate area argument because candidate
// generation is geometric and clipping is controlled by `bounds`.
export function keepApart(x, y, cardW, cardH, others, gap = MIN_WIDGET_GAP, bounds = null,
    start = null) {
    return keepApartGroup(
        x, y, [{dx: 0, dy: 0, width: cardW, height: cardH}], others, gap, bounds, start);
}

// The rigid geometry of a stack: members flow away from the leader's anchor
// with `gap` pixels between them. `members` are {id, height} in stack order
// (scene entries with a widget are accepted too). Returns {id, x, y, width,
// height} rects in monitor pixels.
export function stackRects(anchor, leaderX, leaderY, leaderWidth, leaderHeight, members, gap = 12) {
    const rects = [];
    let offset = 0;
    for (const member of members) {
        const id = member.id ?? member.widget?.id;
        const height = member.height;
        const x = leaderX;
        const y = anchor.startsWith('bottom')
            ? leaderY + leaderHeight - height - offset
            : leaderY + offset;
        rects.push({id, x, y, width: leaderWidth, height});
        offset += height + gap;
    }
    return rects;
}

// Rounds a continuous drag origin to the integer margins that will actually
// be drawn, repairing the rounding when it would leave less than `gap`.
// `rectsFor(anchor, marginX, marginY)` returns the moving group's final rects;
// `others` are the obstacle rects.
//
// `startMargins` are the exact integer margins [marginX, marginY] when the
// drag began, or null; `startAnchor` is the anchor at that time (defaults to
// `anchor`). They give the integer path the same already-too-close semantics
// as keepApartGroup(): a candidate that is no deeper than the start is allowed
// (a zero-delta drag, moving away, or sliding at the starting clearance),
// while a candidate that moves closer is first resolved to a legal origin and
// then rounded. Exact margins matter: the shell's drawn origin is
// actor-rounded at fractional scale, so re-deriving margins from it would
// describe geometry the card never had.
//
// `violationDepth` is the hard clearance predicate. It has two forms: a
// start-clear drag may not be too close at all, and a drag that started too
// close may not be deeper than its starting clearance. The
// rounding-preservation rule is only a ranking preference among candidates
// that are already allowed: it keeps an axis that was at least `gap` in the
// continuous target from dropping below `gap` after rounding (a 4 px
// continuous gap must not become 3.5 px on the final geometry). If no allowed
// candidate preserves every such axis, the nearest allowed candidate wins;
// `base` (or the starting margins) is returned only when no allowed integer
// candidate exists at all. Returns [marginX, marginY].
export function clearMargins(anchor, x, y, cardW, cardH, area, rectsFor, others,
    gap = MIN_WIDGET_GAP, startMargins = null, startAnchor = null) {
    let base = marginsFor(anchor, x, y, cardW, cardH, area);
    const obstacleRects = others.map(rectParts);
    // The actual start geometry, in the same drawn space as `rectsFor`.
    // `startAnchor` keeps it correct when a release re-anchors the card.
    const startRects = startMargins
        ? rectsFor(startAnchor ?? anchor, startMargins[0], startMargins[1]).map(rectParts)
        : null;
    const startDepths = startRects
        ? startRects.map(([rx, ry, rw, rh]) => obstacleRects.map(([ox, oy, ow, oh]) =>
            violationDepth(rx, ry, rw, rh, ox, oy, ow, oh, gap)))
        : null;
    const startTooClose = startDepths?.some(row => row.some(depth => depth > 0)) ?? false;
    const startOrigin = startRects?.length ? [startRects[0][0], startRects[0][1]] : null;
    // A zero-delta drag returns the exact starting margins. Comparing the
    // continuous candidate to the drawn leader origin avoids the lossy
    // marginsFor() round trip through the shell's actor-rounded origin.
    if (startMargins && startOrigin && (startAnchor ?? anchor) === anchor &&
        Math.abs(x - startOrigin[0]) < 1e-9 && Math.abs(y - startOrigin[1]) < 1e-9)
        return [startMargins[0], startMargins[1]];
    // The continuous target's per-axis clearance. Rounding must not take an
    // axis that was already at least `gap` below `gap`: that is how a 4 px
    // continuous gap becomes 3.5 px on the final integer geometry.
    const targetMargins = [
        anchor.endsWith('right') ? area.x + area.width - cardW - x : x - area.x,
        anchor.startsWith('bottom') ? area.y + area.height - cardH - y : y - area.y,
    ];
    const targetRects = rectsFor(anchor, targetMargins[0], targetMargins[1]).map(rectParts);
    const preserve = targetRects
        .map(([rx, ry, rw, rh]) => obstacleRects.map(([ox, oy, ow, oh]) => ({
            x: Math.max(ox - (rx + rw), rx - (ox + ow)) >= gap,
            y: Math.max(oy - (ry + rh), ry - (oy + oh)) >= gap,
        })));
    // The usual hard rule, ignoring where the drag started.
    const standardClear = (mx, my) => {
        for (const [rx, ry, rw, rh] of rectsFor(anchor, mx, my).map(rectParts)) {
            for (const [ox, oy, ow, oh] of obstacleRects) {
                if (violationDepth(rx, ry, rw, rh, ox, oy, ow, oh, gap) > 0)
                    return false;
            }
        }
        return true;
    };
    // No deeper than the drag start was. For a start-clear drag this is the
    // same as standardClear; for a start that was already too close it allows
    // the starting clearance and anything farther away.
    const notCloser = (mx, my) => {
        const rects = rectsFor(anchor, mx, my).map(rectParts);
        for (let index = 0; index < rects.length; index++) {
            const [rx, ry, rw, rh] = rects[index];
            for (let other = 0; other < obstacleRects.length; other++) {
                const [ox, oy, ow, oh] = obstacleRects[other];
                const limit = startDepths
                    ? Math.max(0, startDepths[index]?.[other] ?? 0)
                    : 0;
                if (violationDepth(rx, ry, rw, rh, ox, oy, ow, oh, gap) > limit)
                    return false;
            }
        }
        return true;
    };
    // Whether the continuous target is closer than the drag start. Judge this
    // before rounding: an allowed away/sliding target must not become a
    // "closer" drag just because its integer margins round the wrong way.
    let targetCloser = false;
    for (let index = 0; index < targetRects.length && !targetCloser; index++) {
        const [rx, ry, rw, rh] = targetRects[index];
        for (let other = 0; other < obstacleRects.length; other++) {
            const [ox, oy, ow, oh] = obstacleRects[other];
            const limit = startDepths
                ? Math.max(0, startDepths[index]?.[other] ?? 0)
                : 0;
            if (violationDepth(rx, ry, rw, rh, ox, oy, ow, oh, gap) > limit) {
                targetCloser = true;
                break;
            }
        }
    }
    // Valid leader origins for this anchor: margins are non-negative and the
    // card stays inside the work area.
    const originBounds = {
        x: area.x, y: area.y,
        width: Math.max(0, area.width - cardW),
        height: Math.max(0, area.height - cardH),
    };
    // A continuous target that is closer than the start must be resolved to a
    // legal origin before rounding, just as keepApartGroup() does for the
    // live drag. This also makes direct callers of the integer path obey the
    // same semantics instead of relying on the continuous path.
    if (startMargins && targetCloser) {
        const members = targetRects.map(([rx, ry, rw, rh]) => ({
            dx: rx - x, dy: ry - y, width: rw, height: rh,
        }));
        // targetCloser already established that the start-relative rule is
        // violated, so resolve to the nearest legal origin. Passing no start
        // here keeps the projection independent of any release re-anchor;
        // bounds keep the result in the work area (and margins non-negative).
        const [px, py] = keepApartGroup(x, y, members, others, gap, originBounds);
        const projected = marginsFor(anchor, px, py, cardW, cardH, area);
        if (projected[0] !== base[0] || projected[1] !== base[1])
            base = projected;
    }
    // The soft rule: axes that were already at least `gap` in the continuous
    // target must stay at least `gap`. Only meaningful for allowed
    // candidates; it ranks them, it does not define clearance.
    const preserves = (mx, my) => {
        const rects = rectsFor(anchor, mx, my).map(rectParts);
        for (let index = 0; index < rects.length; index++) {
            const [rx, ry, rw, rh] = rects[index];
            for (let other = 0; other < obstacleRects.length; other++) {
                const keep = preserve[index]?.[other];
                if (!keep)
                    continue;
                const [ox, oy, ow, oh] = obstacleRects[other];
                const dx = Math.max(ox - (rx + rw), rx - (ox + ow));
                const dy = Math.max(oy - (ry + rh), ry - (oy + oh));
                if ((keep.x && dx < gap) || (keep.y && dy < gap))
                    return false;
            }
        }
        return true;
    };

    // A closer target must end legal, not merely no worse than the start.
    // Otherwise the start-relative rule is enough (it also covers a target
    // that was already too close and is moving away or sliding).
    const baseAccepted = targetCloser
        ? standardClear(base[0], base[1])
        : notCloser(base[0], base[1]);
    if (baseAccepted && preserves(base[0], base[1]))
        return base;
    // A pre-existing too-close drag that has not changed integer margins must
    // stay exactly where it started; the rounding repair must not move it.
    // A closer target is excluded: it must be resolved to a legal candidate.
    if (!targetCloser && startTooClose && startMargins &&
        base[0] === startMargins[0] && base[1] === startMargins[1])
        return base;

    // If the continuous target moved closer, only a legal integer candidate
    // will do; otherwise stay within the starting clearance while repairing
    // rounding (which also covers a target that was already too close).
    const accept = targetCloser ? standardClear : notCloser;
    // Best accepted candidate, and best accepted candidate that also
    // preserves the continuous target's axes. The latter wins when it exists;
    // otherwise the former does. `base` is already the nearest possible
    // integer candidate, so it seeds the accepted best.
    let best = baseAccepted ? base : null;
    let bestDistance = baseAccepted ? 0 : Infinity;
    let preferred = null;
    let preferredDistance = Infinity;
    for (let radius = 1; radius <= 2; radius++) {
        for (let dy = -radius; dy <= radius; dy++) {
            for (let dx = -radius; dx <= radius; dx++) {
                if (Math.max(Math.abs(dx), Math.abs(dy)) !== radius)
                    continue;
                const mx = base[0] + dx;
                const my = base[1] + dy;
                if (mx < 0 || my < 0 || !accept(mx, my))
                    continue;
                const [ox, oy] = cardOrigin({anchor, x: mx, y: my}, cardW, cardH, area);
                const distance = (ox - x) ** 2 + (oy - y) ** 2;
                if (distance < bestDistance) {
                    bestDistance = distance;
                    best = [mx, my];
                }
                if (distance < preferredDistance && preserves(mx, my)) {
                    preferredDistance = distance;
                    preferred = [mx, my];
                }
            }
        }
    }
    // A legal integer-margin candidate in the current anchor near `origin`.
    // Used when a release re-anchors: the old anchor's margins cannot be
    // reused, and the local search around the drop may be far from any legal
    // new-anchor position.
    const legalNear = origin => {
        if (!origin)
            return null;
        const originMargins = marginsFor(
            anchor, origin[0], origin[1], cardW, cardH, area);
        const rects = rectsFor(anchor, originMargins[0], originMargins[1]).map(rectParts);
        const members = rects.map(([rx, ry, rw, rh]) => ({
            dx: rx - origin[0], dy: ry - origin[1], width: rw, height: rh,
        }));
        const [px, py] = keepApartGroup(
            origin[0], origin[1], members, others, gap, originBounds);
        const projected = marginsFor(anchor, px, py, cardW, cardH, area);
        let legal = standardClear(projected[0], projected[1]) ? projected : null;
        let legalDistance = legal ? 0 : Infinity;
        for (let radius = 1; radius <= 2; radius++) {
            for (let dy = -radius; dy <= radius; dy++) {
                for (let dx = -radius; dx <= radius; dx++) {
                    if (Math.max(Math.abs(dx), Math.abs(dy)) !== radius)
                        continue;
                    const mx = projected[0] + dx;
                    const my = projected[1] + dy;
                    if (mx < 0 || my < 0 || !standardClear(mx, my))
                        continue;
                    const [ox, oy] = cardOrigin({anchor, x: mx, y: my}, cardW, cardH, area);
                    const distance = (ox - px) ** 2 + (oy - py) ** 2;
                    if (distance < legalDistance) {
                        legalDistance = distance;
                        legal = [mx, my];
                    }
                }
            }
        }
        return legal;
    };

    // A candidate in the current anchor that is no worse than the starting
    // clearance, for the rare re-anchor case where no legal position exists.
    const notCloserNear = origin => {
        if (!origin || !startDepths)
            return null;
        const originMargins = marginsFor(
            anchor, origin[0], origin[1], cardW, cardH, area);
        const rects = rectsFor(anchor, originMargins[0], originMargins[1]).map(rectParts);
        const members = rects.map(([rx, ry, rw, rh]) => ({
            dx: rx - origin[0], dy: ry - origin[1], width: rw, height: rh,
        }));
        // Inset each forbidden rect by the depth the drag started at: being
        // strictly inside one means "worse than the start".
        const forbidden = [];
        for (let index = 0; index < members.length; index++) {
            const member = members[index];
            for (let other = 0; other < obstacleRects.length; other++) {
                const [ox, oy, ow, oh] = obstacleRects[other];
                const limit = Math.max(0, startDepths[index]?.[other] ?? 0);
                const x0 = ox - gap - member.width - member.dx + limit;
                const x1 = ox + ow + gap - member.dx - limit;
                const y0 = oy - gap - member.height - member.dy + limit;
                const y1 = oy + oh + gap - member.dy - limit;
                if (x0 < x1 && y0 < y1)
                    forbidden.push({x0, x1, y0, y1});
            }
        }
        const projected = projectOut(origin[0], origin[1], forbidden, originBounds);
        if (!projected)
            return null;
        const margins = marginsFor(anchor, projected[0], projected[1], cardW, cardH, area);
        if (notCloser(margins[0], margins[1]))
            return margins;
        let bestMargins = null;
        let bestDistance = Infinity;
        for (let radius = 1; radius <= 2; radius++) {
            for (let dy = -radius; dy <= radius; dy++) {
                for (let dx = -radius; dx <= radius; dx++) {
                    if (Math.max(Math.abs(dx), Math.abs(dy)) !== radius)
                        continue;
                    const mx = margins[0] + dx;
                    const my = margins[1] + dy;
                    if (mx < 0 || my < 0 || !notCloser(mx, my))
                        continue;
                    const [ox, oy] = cardOrigin({anchor, x: mx, y: my}, cardW, cardH, area);
                    const distance = (ox - projected[0]) ** 2 + (oy - projected[1]) ** 2;
                    if (distance < bestDistance) {
                        bestDistance = distance;
                        bestMargins = [mx, my];
                    }
                }
            }
        }
        return bestMargins;
    };

    // The starting margins always carry the starting clearance, so they are
    // the safe last resort for a same-anchor too-close drag. After a release
    // re-anchors, they belong to the old coordinate system: prefer the start
    // origin converted to the new anchor when it is no worse, then a legal
    // new-anchor candidate, then any start-relative-safe candidate.
    let fallback = base;
    if (startMargins) {
        if ((startAnchor ?? anchor) === anchor) {
            fallback = startTooClose ? startMargins : base;
        } else {
            const converted = startOrigin
                ? marginsFor(anchor, startOrigin[0], startOrigin[1], cardW, cardH, area)
                : null;
            const safeConverted = converted && notCloser(converted[0], converted[1])
                ? converted
                : null;
            fallback = safeConverted ?? legalNear(startOrigin) ??
                notCloserNear(startOrigin) ?? base;
        }
    }
    return preferred ?? best ?? fallback;
}

// -- Placement (mirrors widgetry/canvas.py) ---------------------------------
// area = {x, y, width, height}. Card sizes are in the same (scaled) pixels.
export function cardOrigin(widget, cardWidth, cardHeight, area) {
    const x = widget.anchor.endsWith('right')
        ? area.x + area.width - cardWidth - widget.x
        : area.x + widget.x;
    const y = widget.anchor.startsWith('bottom')
        ? area.y + area.height - cardHeight - widget.y
        : area.y + widget.y;
    return [x, y];
}

// The inverse of cardOrigin for an anchor: whole, non-negative margins.
export function marginsFor(anchor, x, y, cardWidth, cardHeight, area) {
    const marginX = anchor.endsWith('right') ? area.x + area.width - cardWidth - x : x - area.x;
    const marginY = anchor.startsWith('bottom') ? area.y + area.height - cardHeight - y : y - area.y;
    // roundHalfEven: Python's round(), which canvas.py uses.
    return [Math.max(0, roundHalfEven(marginX)), Math.max(0, roundHalfEven(marginY))];
}

// Horizontal resize from an edge or corner handle. `dxMonitor` is the pointer
// delta in monitor pixels; `scale` is the appearance scale (logical card
// pixels -> monitor pixels). The dragged edge follows the pointer, the
// opposite edge stays fixed, and the result is clamped to [min, max] and the
// work area. Width is the unzoomed logical width; font zoom only changes the
// coordinate space the handle is drawn/hit-tested in, so it cancels when the
// new width is converted back. y, anchor and monitor are untouched.
export function resizeWidget(widget, handle, dxMonitor, area, scale, {min = 140, max = 640} = {}) {
    const width = Number(widget.width);
    const fallback = {width: widget.width, x: widget.x, size: null};
    let horizontal = null;
    if (typeof handle === 'string') {
        if (handle.includes('left'))
            horizontal = 'left';
        else if (handle.includes('right'))
            horizontal = 'right';
    }
    if (!horizontal || !Number.isFinite(width) || !(scale > 0) ||
        !Number.isFinite(dxMonitor) || !area)
        return fallback;

    const zoom = zoomFor(width, widget.font_scale ?? 1);
    const cardWidth = width * scale;
    const [originX] = cardOrigin(widget, cardWidth, 0, area);
    const rightEdge = originX + cardWidth;
    // Work in the zoomed card's logical space, where the handle is drawn.
    const logicalWidth = width / zoom;
    const logicalDx = dxMonitor / (scale * zoom);
    let next = (horizontal === 'right' ? logicalWidth + logicalDx : logicalWidth - logicalDx) * zoom;
    next = Math.max(min, Math.min(max, next));

    // The fixed edge must stay put, so the dragged edge cannot leave the area.
    const available = horizontal === 'right'
        ? (area.x + area.width - originX) / scale
        : (rightEdge - area.x) / scale;
    next = Math.min(next, Math.max(min, available));
    next = Math.round(Math.max(min, Math.min(max, next)));

    const nextCardWidth = next * scale;
    const nextOriginX = horizontal === 'right' ? originX : rightEdge - nextCardWidth;
    const [x] = marginsFor(widget.anchor, nextOriginX, 0, nextCardWidth, 0, area);
    return {width: next, x, size: null};
}

export function nearestAnchor(x, y, cardWidth, cardHeight, area) {
    const vertical = y + cardHeight / 2 > area.y + area.height / 2 ? 'bottom' : 'top';
    const horizontal = x + cardWidth / 2 > area.x + area.width / 2 ? 'right' : 'left';
    return `${vertical}-${horizontal}`;
}

// Snap a dragged card into alignment with nearby cards (mirrors canvas.py).
// `others` are [x, y, width, height] rects in the same coordinate space.
// Returns [x, y, guides] where guides are ['x', position] / ['y', position].
export function gravitySnap(x, y, cardW, cardH, others, area,
    thresholdX = GRAVITY_X, thresholdY = GRAVITY_Y) {
    const maxX = area.x + area.width - cardW;
    const maxY = area.y + area.height - cardH;
    const dragX = [x, x + cardW / 2, x + cardW];
    const dragY = [y, y + cardH / 2, y + cardH];
    const otherX = others.map(([ox, , ow]) => [ox, ox + ow / 2, ox + ow]);
    const otherY = others.map(([, oy, , oh]) => [oy, oy + oh / 2, oy + oh]);

    let bestDX = null;
    let bestDY = null;
    for (const lines of otherX) {
        for (const line of lines) {
            for (const dragged of dragX) {
                const delta = line - dragged;
                if (Math.abs(delta) <= thresholdX && area.x <= x + delta && x + delta <= maxX &&
                    (bestDX === null || Math.abs(delta) < Math.abs(bestDX)))
                    bestDX = delta;
            }
        }
    }
    for (const lines of otherY) {
        for (const line of lines) {
            for (const dragged of dragY) {
                const delta = line - dragged;
                if (Math.abs(delta) <= thresholdY && area.y <= y + delta && y + delta <= maxY &&
                    (bestDY === null || Math.abs(delta) < Math.abs(bestDY)))
                    bestDY = delta;
            }
        }
    }

    const snappedX = bestDX === null ? x : x + bestDX;
    const snappedY = bestDY === null ? y : y + bestDY;
    const guides = [];
    if (bestDX !== null) {
        const positions = new Set();
        for (const lines of otherX) {
            for (const line of lines) {
                for (const dragged of dragX) {
                    if (Math.abs(dragged + bestDX - line) < 0.01)
                        positions.add(line);
                }
            }
        }
        for (const position of [...positions].sort((a, b) => a - b))
            guides.push(['x', position]);
    }
    if (bestDY !== null) {
        const positions = new Set();
        for (const lines of otherY) {
            for (const line of lines) {
                for (const dragged of dragY) {
                    if (Math.abs(dragged + bestDY - line) < 0.01)
                        positions.add(line);
                }
            }
        }
        for (const position of [...positions].sort((a, b) => a - b))
            guides.push(['y', position]);
    }
    return [snappedX, snappedY, guides];
}

// Where a card's actor goes: the card (scaled) plus its shadow margin.
// Returns {actorX, actorY, cardX, cardY, width, height} in area coordinates.
export function placeCard(widget, height, area, scale) {
    const margin = SHADOW * scale;
    const cardWidth = widget.width * scale;
    const cardHeight = height * scale;
    const [x, y] = cardOrigin(widget, cardWidth, cardHeight, area);
    const actorX = Math.round(x - margin);
    const actorY = Math.round(y - margin);
    return {
        actorX, actorY, cardX: actorX + margin, cardY: actorY + margin,
        width: Math.ceil((widget.width + SHADOW * 2) * scale),
        height: Math.ceil((height + SHADOW * 2) * scale),
    };
}

// The first free margin position for a new card, stacking away from its
// anchor. `entries` are Scene entries (with measured heights); `height` is the
// new card's unscaled height. Returns {x, y} margins. Columns are only used
// when a corner's vertical lane is full.
export function nextOpenPosition(widget, height, entries, area, scale, gap = 12) {
    const cardW = widget.width * scale;
    const cardH = height * scale;
    const rects = [];
    for (const entry of entries) {
        if (!entry.model || entry.height <= 0 || entry.widget.id === widget.id)
            continue;
        if (entry.widget.monitor !== widget.monitor)
            continue;
        const width = entry.widget.width * scale;
        const entryH = entry.height * scale;
        const [x, y] = cardOrigin(entry.widget, width, entryH, area);
        rects.push({x, y, w: width, h: entryH});
    }
    const margin = 32;
    const maxX = Math.max(margin, area.width - cardW - margin);
    for (let xMargin = margin; xMargin <= maxX; xMargin += cardW + gap * 2) {
        let yMargin = margin;
        for (let attempt = 0; attempt < 100; attempt++) {
            if (yMargin + cardH > area.height - margin)
                break;
            const candidate = {...widget, x: xMargin, y: yMargin};
            const [x, y] = cardOrigin(candidate, cardW, cardH, area);
            const clash = rects.find(rect =>
                x < rect.x + rect.w + gap && x + cardW + gap > rect.x &&
                y < rect.y + rect.h + gap && y + cardH + gap > rect.y);
            if (!clash)
                return {x: Math.round(xMargin), y: Math.round(yMargin)};
            const clashMargin = widget.anchor.startsWith('bottom')
                ? area.y + area.height - (clash.y + clash.h)
                : clash.y - area.y;
            yMargin = clashMargin + clash.h + gap;
        }
    }
    return {x: margin, y: margin};
}

// Vertical flow groups. Members share the first member's corner, x and
// width, and stack away from that corner with `gap` pixels between cards.
// Returns Map(widget id -> {x, y, width, height, leaderId}) in monitor pixels.
export function stackPlacements(entries, areaFor, scale, gap = 12, leaders = null) {
    const groups = new Map();
    for (const entry of entries) {
        if (!entry.model || entry.height <= 0 || !entry.widget.stack)
            continue;
        if (!groups.has(entry.widget.stack))
            groups.set(entry.widget.stack, []);
        groups.get(entry.widget.stack).push(entry);
    }
    const placements = new Map();
    for (const members of groups.values()) {
        const leader = leaders?.get(members[0].widget.stack) ?? members[0];
        const area = areaFor(leader.widget.monitor);
        const anchor = leader.widget.anchor;
        const width = leader.widget.width * scale;
        const leaderHeight = leader.height * scale;
        const leaderX = anchor.endsWith('right')
            ? area.x + area.width - width - leader.widget.x
            : area.x + leader.widget.x;
        const leaderY = anchor.startsWith('bottom')
            ? area.y + area.height - leaderHeight - leader.widget.y
            : area.y + leader.widget.y;
        const rects = stackRects(
            anchor, leaderX, leaderY, width, leaderHeight,
            members.map(member => ({id: member.widget.id, height: member.height * scale})), gap);
        for (const rect of rects) {
            placements.set(rect.id, {
                x: rect.x, y: rect.y, width: rect.width, height: rect.height,
                leaderId: leader.widget.id,
                monitor: leader.widget.monitor,
            });
        }
    }
    return placements;
}

// -- Scene -------------------------------------------------------------------
// Sources (all optional except stats):
//   stats      StatsProvider          disks  DiskReader     gpu  GpuReader
//   providers  Providers              weather WeatherService
//   calendar   {data(widget)} (shell/calendar.js or lib/calendar-copy.js)
//   art        (path) => surface|null, for album art
// onUpdate(entry) runs after an entry's model and height changed.
// timer(name, body) wraps work for WIDGETRY_DEBUG_TIMING.
export class Scene {
    constructor({stats, disks = null, gpu = null, providers = null, online = null, weather = null, calendar = null,
        art = null, timers = null, clipboard = null, photos = null, photoArt = null,
        posterArt = null, trash = null,
        clockFormat = () => '24h', onUpdate = () => {}, timer = (_name, body) => body(),
        budgetUs = TICK_BUDGET_US, monotonicMs = () => GLib.get_monotonic_time() / 1000,
        onError = message => console.error(message), previewCalendar = false}) {
        this._stats = stats;
        this._disks = disks;
        this._gpu = gpu;
        this._providers = providers;
        this._online = online;
        this._weather = weather;
        this._calendar = calendar;
        this._art = art;
        this._timers = timers;
        this._clipboard = clipboard;
        this._photos = photos;
        this._photoArt = photoArt;
        this._posterArt = posterArt;
        this._trash = trash;
        this._clockFormat = clockFormat;
        this._onUpdate = onUpdate;
        this._timer = timer;
        this._budgetUs = budgetUs;
        this._monotonicMs = monotonicMs;
        this._onError = onError;
        // ShellCalendar.data() has side effects (it starts the event-source
        // watch and publishes the calendar copy), so only the prefs Scene,
        // which injects the already-running CalendarCopy reader, opts in.
        this._previewCalendar = previewCalendar === true;
        this.history = new History();
        this._entries = new Map();
        this._needs = new Set();
        this._networkInterfaces = [];
        this._freshNeeds = false;
        this._sampling = false;
        this._lastSample = -Infinity;
        this._generation = 0;
        this._destroyed = false;
        this._factor = 1;
        this._outputScale = 1;
    }

    // Slows refreshes and sampling by `factor` (lib/power.js); time-critical
    // cards keep their pace.
    setPace(factor) {
        this._factor = Math.max(1, factor);
    }

    get needs() {
        return this._needs;
    }

    entries() {
        return [...this._entries.values()];
    }

    entry(id) {
        return this._entries.get(id) ?? null;
    }

    // New entries for the enabled widgets ({widget, model, height,
    // lastUpdate}; owners may attach their own fields). Cards are updated
    // within the tick budget; the rest are due at the next tick.
    setConfig(config) {
        this._generation++;
        this._outputScale = config.appearance?.scale ?? 1;
        const enabled = config.widgets.filter(widget => widget.enabled);
        const needs = needsFor(enabled.map(widget => widget.type));
        if ([...needs].some(field => !this._needs.has(field)))
            this._freshNeeds = true;
        this._needs = needs;
        // One sample serves every network card, so ask for the union of the
        // interfaces the enabled network widgets selected. Each card later
        // sums its own selection from snapshot.networkInterfaces.
        const interfaces = new Set();
        for (const widget of enabled) {
            if (widget.type !== 'network')
                continue;
            for (const name of widget.options.interfaces ?? [])
                interfaces.add(name);
        }
        // A removed interface must not keep its old graph if it is selected
        // again later. Unchanged selections keep their history.
        for (const name of this._networkInterfaces) {
            if (!interfaces.has(name))
                this.history.clearInterface(name);
        }
        this._networkInterfaces = [...interfaces].sort();
        this._entries = new Map(enabled.map(widget =>
            [widget.id, {widget, model: null, height: 0, lastUpdate: -Infinity}]));
        return this.entries();
    }

    // Replaces the widget objects (an edit that only moved widgets).
    moveWidgets(config) {
        for (const widget of config.widgets) {
            const entry = this._entries.get(widget.id);
            if (entry)
                entry.widget = widget;
        }
    }

    // Updates due entries (or all, with force) until the budget runs out.
    // The deadline uses the same injected monotonic clock as the due check, so
    // tests can make budget exhaustion deterministic. With the default clock
    // this is exactly GLib.get_monotonic_time() in milliseconds.
    updateDue(nowMs = this._monotonicMs(), force = false) {
        const deadline = this._monotonicMs() + this._budgetUs / 1000;
        const due = this.entries()
            .filter(entry => force ||
                nowMs - entry.lastUpdate >= effectiveRefresh(entry.widget, this._factor) * 1000)
            .sort((a, b) => a.lastUpdate - b.lastUpdate);
        for (const entry of due) {
            this.update(entry);
            entry.lastUpdate = nowMs;
            if (this._monotonicMs() >= deadline)
                break;
        }
    }

    // Samples statistics once a second (only what enabled widgets need) and
    // updates due cards within the budget.
    tick(nowMs = this._monotonicMs()) {
        if (this._needs.size && !this._sampling && nowMs - this._lastSample >= SAMPLE_MS * this._factor) {
            this._sampling = true;
            this._lastSample = nowMs;
            const needs = this._needs;
            const generation = this._generation;
            this._stats.sample(needs, {interfaces: this._networkInterfaces}).then(snapshot => {
                if (this._destroyed)
                    return;
                // A config change while the read was in flight may have
                // cleared history or selected different interfaces. Do not
                // let the stale sample repopulate it; the next tick records
                // against the current configuration.
                if (generation === this._generation) {
                    this.history.record(snapshot, needs);
                    if (needs.has('network'))
                        this.history.recordInterfaces(snapshot.networkInterfaces);
                    if (this._freshNeeds) { // show the first real values at once
                        this._freshNeeds = false;
                        for (const entry of this._entries.values())
                            this.update(entry);
                    }
                }
            }).catch(error => {
                this._onError(`Widgetry: could not sample statistics: ${error}`);
            }).finally(() => {
                this._sampling = false;
            });
        }
        this.updateDue(nowMs);
    }

    refreshType(type) {
        if (this._destroyed)
            return;
        for (const entry of this._entries.values()) {
            if (entry.widget.type === type)
                this.update(entry);
        }
    }

    // Preview data is deliberately narrower than _dataFor: a gallery preview
    // must never spawn a command, touch the network/D-Bus, start a reader or
    // schedule a refresh. Only the already-running calendar copy is safe (and
    // only for the calendar card itself); every other type gets an empty
    // model. In particular next_meeting is a LIVE_TYPES member and must not
    // reach the calendar reader here. GPU stays empty too: GpuReader.read()
    // starts a sysfs query and Providers.nvidia() would spawn nvidia-smi.
    _previewData(widget) {
        if (widget.type === 'calendar' && this._previewCalendar)
            return this._calendar?.data(widget) ?? null;
        return null;
    }

    _dataFor(widget) {
        const refresh = () => this.refreshType(widget.type);
        if (widget.type === 'next_meeting')
            return this._calendar?.data(widget) ?? null;
        if (widget.type === 'pomodoro')
            return this._timers?.state(widget.id) ?? null;
        if (widget.type === 'clipboard')
            return this._clipboard?.data() ?? null;
        if (widget.type === 'photo')
            return this._photos?.data(widget) ?? null;
        if (widget.type === 'trash') {
            // A real calendar returns null while its file is loading; keep
            // that state visible instead of masking it with the prefs
            // sentinel. Only prefs (no calendar source) gets the sentinel.
            if (!this._trash)
                return {preview: true};
            return this._trash.data(widget);
        }
        if (widget.type === 'countdown')
            return null;
        if (LIVE_TYPES.has(widget.type))
            return this._online?.data(widget) ?? null;
        switch (widget.type) {
        case 'netperf':
            return this._providers?.netperf(widget);
        case 'now_playing':
            return this._providers?.nowPlaying(widget);
        case 'calendar':
            return this._calendar?.data(widget) ?? null;
        case 'processes':
            return this._stats.processes(widget.options, refresh);
        case 'gpu':
            return this._providers?.nvidia() ?? this._gpu?.read(widget.refresh, refresh) ?? null;
        case 'devices':
            return this._providers?.devices(widget);
        case 'updates':
            return this._providers?.updates(widget);
        case 'command':
            return this._providers?.command(widget) ?? null;
        default:
            return undefined;
        }
    }

    // A stable string for the model, ignoring the Cairo art surface (compared
    // separately). Returns null when the model cannot be serialized.
    _signature(model) {
        try {
            return JSON.stringify(model, (key, value) =>
                key === 'artSurface' ? undefined : value);
        } catch (_error) {
            return null;
        }
    }

    // Sums same-named per-interface series. Series can have different lengths
    // when an interface was selected later; missing samples count as zero.
    _sumInterfaceHistory(prefix, names, history = this.history) {
        const series = names.map(name => history.get(`${prefix}:${name}`));
        const length = Math.max(0, ...series.map(values => values.length));
        // Align the newest samples: an interface selected later has fewer
        // points, and its missing history belongs at the oldest end.
        const offsets = series.map(values => length - values.length);
        const sums = [];
        for (let index = 0; index < length; index++) {
            let sum = 0;
            series.forEach((values, seriesIndex) => {
                sum += values[index - offsets[seriesIndex]] ?? 0;
            });
            sums.push(sum);
        }
        return sums;
    }

    // Rebuilds one entry's model and height. Returns true when something the
    // renderer draws changed, so callers can skip a repaint.
    //
    // `preview` is the side-effect-free path used by the Settings gallery:
    // only stats snapshot/history, the daily fact and the calendar copy are
    // read. No provider/reader is called and no refresh callback is created.
    _build(entry, {preview = false, snapshot = null, outputScale = null, history = null} = {}) {
        const {widget} = entry;
        const options = widget.options;
        const stats = preview ? (snapshot ?? this._stats.snapshot) : this._stats.snapshot;
        const historyForBuild = preview ? (history ?? this.history) : this.history;
        const extras = {clockFormat: this._clockFormat()};
        if (preview) {
            if (widget.type === 'fact')
                extras.fact = dailyFact(options.category);
            extras.data = this._previewData(widget);
            extras.disk = null;
            extras.weather = null;
            extras.artSurface = null;
        } else {
            if (widget.type === 'disk')
                extras.disk = this._disks?.read(options.path, widget.refresh, () => this.refreshType('disk'));
            if (widget.type === 'fact')
                extras.fact = dailyFact(options.category);
            if (widget.type === 'weather' || widget.type === 'wind')
                extras.weather = this._weather?.get(widget) ?? null;
            extras.data = this._timer(`data:${widget.type}`, () => this._dataFor(widget));
            if (widget.type === 'now_playing' && this._art)
                extras.artSurface = this._art(extras.data?.artPath);
            if (widget.type === 'photo' && this._photoArt) {
                const path = photoPath(options, extras.data, GLib.get_real_time() / 1e6);
                extras.artSurface = path ? this._photoArt(path) : null;
            }
            if (widget.type === 'radar' && this._photoArt)
                extras.artSurface = extras.data?.path ? this._photoArt(extras.data.path) : null;
        }
        if (widget.type === 'network' && options.interfaces?.length) {
            const selected = [...new Set(options.interfaces)];
            const network = {received: 0, transmitted: 0,
                received_per_second: 0, transmitted_per_second: 0};
            for (const name of selected) {
                const counters = stats.networkInterfaces?.[name];
                if (!counters)
                    continue;
                for (const key of Object.keys(network))
                    network[key] += counters[key] ?? 0;
            }
            extras.network = network;
            extras.networkHistory = {
                down: this._sumInterfaceHistory('net_down', selected, historyForBuild),
                up: this._sumInterfaceHistory('net_up', selected, historyForBuild),
            };
        }
        try {
            const model = viewModel(widget, stats, historyForBuild, extras);
            if (!preview && SESSION_ART_TYPES.includes(widget.type) && this._posterArt) {
                for (const row of model.rows ?? []) {
                    if (row.artPath)
                        row.artSurface = this._posterArt(row.artPath);
                }
            }
            if (widget.type === 'calendar' && extras.data === null && this._calendar?.missingHint)
                model.empty = this._calendar.missingHint;
            const font = fontFor(widget);
            const targetScale = preview ? (outputScale ?? 1) : this._outputScale;
            const measureFont = targetScale === 1
                ? font : {...font, outputScale: targetScale};
            const height = measure(model, widget.width, measureFont);
            const signature = this._signature(model);
            const art = model.artSurface;
            // Nested row art (Plex posters) is excluded from the JSON
            // signature, so compare the surface identities separately. A
            // poster that finishes decoding must still trigger a repaint.
            const rowArt = (model.rows ?? []).map(row => row.artSurface ?? null);
            const previousRowArt = entry.rowArt ?? [];
            const sameRowArt = previousRowArt.length === rowArt.length &&
                rowArt.every((surface, index) => surface === previousRowArt[index]);
            const changed = entry.signature === undefined || entry.signature !== signature ||
                entry.height !== height || entry.artSurface !== art || !sameRowArt;
            entry.model = model;
            entry.height = height;
            entry.signature = signature;
            entry.artSurface = art;
            entry.rowArt = rowArt;
            return changed;
        } catch (error) {
            this._onError(`Widgetry: could not update ${widget.type}: ${error}`);
            return true;
        }
    }

    // A gallery preview: the model and height a widget would have, without
    // storing an entry or touching any live data source. Safe to call for
    // every type; see the _build preview allowlist. `snapshot` and `history`
    // come from the caller's isolated preview sampler (the dialog passes its
    // own StatsProvider/History); `outputScale` must match the scale the
    // caller will draw at (the dialog draws at 1).
    preview(widget, snapshot = null, outputScale = 1, history = null) {
        const entry = {widget, model: null, height: 0, lastUpdate: -Infinity};
        this._build(entry, {preview: true, snapshot, outputScale, history});
        return {model: entry.model, height: entry.height};
    }

    // The height a widget would have, without adding it to the scene.
    measure(widget) {
        const entry = {widget, model: null, height: 0, lastUpdate: -Infinity};
        this._build(entry);
        return entry.height;
    }

    // Rebuilds one entry's model and height, then calls onUpdate if it changed.
    update(entry) {
        if (this._destroyed)
            return;
        this._timer(`update:${entry.widget.type}`, () => {
            if (this._build(entry))
                this._onUpdate(entry);
        });
    }

    destroy() {
        this._destroyed = true;
        this._entries.clear();
        this._onUpdate = () => {};
    }
}
