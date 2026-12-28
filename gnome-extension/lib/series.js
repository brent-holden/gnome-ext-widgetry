// Bounded in-memory sample series for monitoring cards.
//
// A check's history is deliberately short and local: it is never written to
// disk, it survives only while the extension is enabled, and it is cleared on
// destroy(). The store also bounds the number of distinct series so editing a
// card's queries cannot grow it without limit. No GNOME imports live here so
// the helper stays pure and testable.

export const SERIES_LIMIT = 40;
export const SERIES_KEYS = 64;

// Appends one finite value to a plain array and returns it. Non-numeric
// samples are ignored rather than breaking the line.
export function appendSample(values, value, limit = SERIES_LIMIT) {
    const series = Array.isArray(values) ? values : [];
    if (typeof value !== 'number' || !Number.isFinite(value))
        return series;
    series.push(value);
    const maximum = Math.max(1, Math.trunc(limit) || SERIES_LIMIT);
    if (series.length > maximum)
        series.splice(0, series.length - maximum);
    return series;
}

export class SeriesStore {
    constructor({limit = SERIES_LIMIT, maxKeys = SERIES_KEYS} = {}) {
        this._limit = Math.max(1, Math.trunc(limit) || SERIES_LIMIT);
        this._maxKeys = Math.max(1, Math.trunc(maxKeys) || SERIES_KEYS);
        this._series = new Map();
    }

    get limit() {
        return this._limit;
    }

    get size() {
        return this._series.size;
    }

    // Values only, oldest first. Callers get a copy so a model cannot mutate
    // the stored history.
    get(key) {
        const points = this._series.get(key);
        return points ? points.map(point => point.value) : [];
    }

    points(key) {
        const points = this._series.get(key);
        return points ? points.map(point => ({...point})) : [];
    }

    has(key) {
        return this._series.has(key);
    }

    push(key, value, at = Date.now() / 1000) {
        if (typeof value !== 'number' || !Number.isFinite(value))
            return this.get(key);
        let points = this._series.get(key);
        if (!points) {
            points = [];
            this._series.set(key, points);
        } else {
            // Refresh insertion order so the oldest series is evicted first.
            this._series.delete(key);
            this._series.set(key, points);
        }
        points.push({t: Number.isFinite(at) ? at : Date.now() / 1000, value});
        if (points.length > this._limit)
            points.splice(0, points.length - this._limit);
        while (this._series.size > this._maxKeys) {
            const oldest = this._series.keys().next().value;
            this._series.delete(oldest);
        }
        return this.get(key);
    }

    delete(key) {
        this._series.delete(key);
    }

    clear() {
        this._series.clear();
    }
}

// A compact text sparkline for accessible row labels and tests. The visual
// list renderer draws the same values as a Cairo sparkline; this is the
// non-graphical equivalent.
const BLOCKS = '▁▂▃▄▅▆▇█';

export function sparklineText(values, width = 16) {
    const samples = (Array.isArray(values) ? values : [])
        .filter(value => typeof value === 'number' && Number.isFinite(value));
    if (!samples.length)
        return '';
    const recent = samples.slice(-Math.max(1, width));
    const low = Math.min(...recent);
    const high = Math.max(...recent);
    if (high === low)
        return BLOCKS[Math.floor((BLOCKS.length - 1) / 2)].repeat(recent.length);
    return [...recent].map(value => {
        const fraction = (value - low) / (high - low);
        const index = Math.max(0, Math.min(BLOCKS.length - 1,
            Math.round(fraction * (BLOCKS.length - 1))));
        return BLOCKS[index];
    }).join('');
}