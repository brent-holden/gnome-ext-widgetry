// Test driver for tests/shell/run.sh. Runs inside a private, headless GNOME
// Shell only: it rewrites the (temporary) Widgetry configuration, disables
// and re-enables Widgetry, writes $HELPER_OUT/result.json and then ends the
// Shell.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const UUID = 'widgetry@brent-holden.github.io';
const ACTIVE = 1; // ExtensionState.ACTIVE (ENABLED before GNOME 45)
const EXPECTED_MONITORS = Math.max(1,
    Number.parseInt(GLib.getenv('HELPER_MONITORS') ?? '1', 10) || 1);
const TIMING_WINDOW_MS = 10000;

const out = GLib.getenv('HELPER_OUT');
// The coverage manifest is the source of truth for which configs to load and
// which model layouts each type may produce. run.sh exports its path after
// copying the manifest and generated configs into the work directory.
const manifestPath = GLib.getenv('HELPER_MANIFEST');
const manifestDir = manifestPath ? GLib.path_get_dirname(manifestPath) : null;
let manifest = null;
let manifestError = null;
if (!manifestPath) {
    manifestError = 'HELPER_MANIFEST is unset';
} else {
    try {
        const [, bytes] = GLib.file_get_contents(manifestPath);
        manifest = JSON.parse(new TextDecoder().decode(bytes));
    } catch (error) {
        manifestError = `${error}`;
    }
}
// Expected layouts per widget type. Some depend on the host's hardware
// (battery, thermal zones, GPU) or on how far loading has got. A type with no
// entry is a test failure, not a Shell-side TypeError.
const EXPECTED_LAYOUTS = manifest?.layouts ?? {};
const configPath = GLib.build_filenamev([GLib.get_user_config_dir(), 'widgetry', 'config.json']);
const CONFIGURATOR_PATH = '/io/github/brent_holden/Widgetry/Configurator';
const CONFIGURATOR_INTERFACE = 'io.github.brent_holden.Widgetry.Configurator';
const CONFIGURATOR_PREFS_NAME = 'io.github.brent_holden.Widgetry.Configurator';
const PLACE_XML = `
    <method name="PlaceWidget">
      <arg type="s" name="widget_id" direction="in"/>
      <arg type="i" name="monitor" direction="in"/>
      <arg type="s" name="anchor" direction="in"/>
      <arg type="i" name="x" direction="in"/>
      <arg type="i" name="y" direction="in"/>
      <arg type="b" name="saved" direction="out"/>
    </method>`;
const RESIZE_XML = `
    <method name="ResizeWidget">
      <arg type="s" name="widget_id" direction="in"/>
      <arg type="i" name="width" direction="in"/>
      <arg type="i" name="x" direction="in"/>
      <arg type="i" name="y" direction="in"/>
      <arg type="b" name="saved" direction="out"/>
    </method>`;
const CONFIGURATOR_XML = `<node>
  <interface name="${CONFIGURATOR_INTERFACE}">${PLACE_XML}${RESIZE_XML}
  </interface>
</node>`;
const PLACE_ONLY_XML = `<node>
  <interface name="${CONFIGURATOR_INTERFACE}">${PLACE_XML}
  </interface>
</node>`;
const failures = [];
const steps = [];
let configStamp = null;

function log(message) {
    console.log(`HELPER ${message}`);
}

function check(condition, message) {
    if (!condition) {
        failures.push(message);
        log(`FAIL ${message}`);
    }
    return condition;
}

function sleep(ms) {
    return new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    }));
}

async function until(predicate, timeoutMs, stepMs = 100) {
    for (let waited = 0; waited <= timeoutMs; waited += stepMs) {
        if (predicate())
            return true;
        await sleep(stepMs);
    }
    return predicate();
}

function writeFile(path, text) {
    GLib.file_set_contents(path, text);
}

function readConfig() {
    const [, bytes] = GLib.file_get_contents(configPath);
    return JSON.parse(new TextDecoder().decode(bytes));
}

function desktop() {
    return Main.extensionManager.lookup(UUID)?.stateObj?._desktop ?? null;
}

function entries() {
    return [...(desktop()?._actors?.values() ?? [])];
}

function badStrings(value, path = 'model') {
    if (typeof value === 'string')
        return /undefined|NaN|\[object/.test(value) ? [`${path}=${JSON.stringify(value)}`] : [];
    if (value instanceof Set)
        return badStrings([...value], path);
    if (Array.isArray(value))
        return value.flatMap((item, index) => badStrings(item, `${path}[${index}]`));
    if (value && typeof value === 'object' && !(value.constructor?.name ?? '').startsWith('Cairo')) {
        return Object.entries(value).filter(([key]) => key !== 'artSurface')
            .flatMap(([key, item]) => badStrings(item, `${path}.${key}`));
    }
    return [];
}

function screenshot(path) {
    return new Promise(resolve => {
        const file = Gio.File.new_for_path(path);
        const stream = file.replace(null, false, Gio.FileCreateFlags.NONE, null);
        new Shell.Screenshot().screenshot(false, stream, (shooter, result) => {
            try {
                shooter.screenshot_finish(result);
                stream.close(null);
                resolve(true);
            } catch (error) {
                log(`screenshot failed: ${error}`);
                resolve(false);
            }
        });
    });
}

function once(object, signal) {
    return new Promise(resolve => {
        const id = object.connect(signal, () => {
            object.disconnect(id);
            resolve();
        });
    });
}

async function waitForStartup() {
    if (Main.layoutManager._startingUp)
        await once(Main.layoutManager, 'startup-complete');
    log('startup-complete');
    if (Main.overview.visible) {
        const hidden = once(Main.overview, 'hidden');
        Main.overview.hide();
        await hidden;
    }
    log('overview hidden');
}

// Waits (up to 5 s) for cards still showing a loading state.
function settled() {
    return until(() => entries().every(entry =>
        !/Checking|waiting|Reading/.test(`${entry.model?.value} ${entry.model?.primary}`)), 5000);
}

// Stands in for the open Settings window: the extension sees its name and
// sends drops here. Writes the file the way the real Settings does.
class FakeConfigurator {
    constructor({resize = true} = {}) {
        this._impl = Gio.DBusExportedObject.wrapJSObject(
            resize ? CONFIGURATOR_XML : PLACE_ONLY_XML, this);
        this._impl.export(Gio.DBus.session, CONFIGURATOR_PATH);
        this._owner = Gio.bus_own_name_on_connection(
            Gio.DBus.session, CONFIGURATOR_PREFS_NAME, Gio.BusNameOwnerFlags.NONE, null, null);
    }

    PlaceWidget(id, monitor, anchor, x, y) {
        const config = readConfig();
        const widget = config?.widgets?.find(item => item.id === id);
        if (!widget)
            return false;
        Object.assign(widget, {monitor, anchor, x, y});
        writeFile(configPath, JSON.stringify(config));
        return true;
    }

    ResizeWidget(id, width, x, y) {
        const config = readConfig();
        const widget = config?.widgets?.find(item => item.id === id);
        if (!widget)
            return false;
        Object.assign(widget, {width, x, y, size: null});
        writeFile(configPath, JSON.stringify(config));
        return true;
    }

    destroy() {
        if (this._owner) {
            Gio.bus_unown_name(this._owner);
            this._owner = 0;
        }
        this._impl.unexport();
    }
}

function monitorIndex(widget) {
    const count = Main.layoutManager.monitors?.length ?? 0;
    const requested = Math.max(0, Math.trunc(Number(widget.monitor) || 0));
    return Math.min(requested, Math.max(0, count - 1));
}

function sameMonitor(a, b) {
    return a && b && a.x === b.x && a.y === b.y &&
        a.width === b.width && a.height === b.height;
}

function checkEntry(entry, stage, context) {
    const {background, monitors, scale, placements} = context;
    const {actor, widget, model} = entry;
    const name = `${stage} ${widget.id} (${widget.type})`;
    if (!check(model, `${name}: no model`))
        return;
    const layouts = EXPECTED_LAYOUTS[widget.type];
    if (Array.isArray(layouts) && layouts.length > 0)
        check(layouts.includes(model.layout), `${name}: layout ${model.layout}`);
    else
        check(false, `${name}: no expected layouts in the coverage manifest`);
    check(typeof model.title === 'string' && model.title.length > 0, `${name}: empty title`);
    for (const bad of badStrings(model))
        check(false, `${name}: ${bad}`);
    check(actor.get_parent() === background, `${name}: not in the background group`);
    const [width, height] = actor.get_size();
    check(width > 0 && height > 0, `${name}: size ${width}x${height}`);

    // A visible rotating stack member is positioned with its leader's
    // monitor and width (scene.stackPlacements), not its own config fields.
    const stacked = placements?.get(widget.id) ?? null;
    const index = stacked
        ? Math.min(Math.max(0, Math.trunc(Number(stacked.monitor) || 0)),
            Math.max(0, monitors.length - 1))
        : monitorIndex(widget);
    const monitor = monitors[index];
    if (!check(Boolean(monitor), `${name}: no monitor ${index}`))
        return;
    check(sameMonitor(entry.monitor, monitor),
        `${name}: assigned to monitor ${entry.monitor?.index}, expected ${index}`);
    const cardX = monitor.x + entry.cardX;
    const cardY = monitor.y + entry.cardY;
    const cardWidth = stacked ? stacked.width : widget.width * scale;
    const cardHeight = stacked ? stacked.height : entry.height * scale;
    // The actor also contains the shadow margin, which is intentionally
    // allowed to hang past a monitor edge (for example a bottom-right
    // x=0,y=0 card). Check the visible card body instead of the full actor.
    check(cardX >= monitor.x - 1 && cardY >= monitor.y - 1 &&
        cardX + cardWidth <= monitor.x + monitor.width + 1 &&
        cardY + cardHeight <= monitor.y + monitor.height + 1,
    `${name}: card body ${cardWidth}x${cardHeight}+${cardX}+${cardY} is outside ` +
        `monitor ${index} (${monitor.x},${monitor.y} ${monitor.width}x${monitor.height})`);
    const area = Main.layoutManager.getWorkAreaForMonitor(index);
    check(cardX >= area.x - 1 && cardY >= area.y - 1 &&
        cardX + cardWidth <= area.x + area.width + 1 &&
        cardY + cardHeight <= area.y + area.height + 1,
    `${name}: card ${cardWidth}x${cardHeight}+${cardX}+${cardY} is outside ` +
        `monitor ${index}'s work area (${area.x},${area.y} ${area.width}x${area.height})`);
}

function checkEntries(stage) {
    const context = {
        background: Main.layoutManager._backgroundGroup,
        monitors: Main.layoutManager.monitors || [],
        scale: desktop()?._config?.appearance?.scale ?? 1,
        placements: desktop()?._stackPlacements ?? null,
    };
    for (const entry of entries())
        checkEntry(entry, stage, context);
}

async function run() {
    check(manifest !== null, `coverage manifest: ${manifestError ?? 'not loaded'}`);
    await waitForStartup();
    const monitors = Main.layoutManager.monitors || [];
    const monitorInfo = monitors.map((monitor, index) => {
        const area = Main.layoutManager.getWorkAreaForMonitor(index);
        return {
            index, x: monitor.x, y: monitor.y, width: monitor.width, height: monitor.height,
            workArea: {x: area.x, y: area.y, width: area.width, height: area.height},
        };
    });
    log(`monitors ${JSON.stringify(monitorInfo)}`);
    check(monitors.length === EXPECTED_MONITORS,
        `expected ${EXPECTED_MONITORS} Meta monitor(s), have ${monitors.length}`);
    const extension = Main.extensionManager.lookup(UUID);
    check(extension?.state === ACTIVE, `Widgetry state is ${extension?.state}, error ${extension?.error}`);
    const config = readConfig();
    const enabled = config.widgets.filter(widget => widget.enabled !== false);

    // Models for every widget; data-dependent ones (disk, weather) settle.
    check(await until(() => entries().length === enabled.length && entries().every(entry => entry.model), 10000),
        `expected ${enabled.length} widgets with models, have ${entries().length}`);
    await settled();
    checkEntries('initial');
    check(entries().filter(entry => entry.widget.stack === 'demo' && entry.actor.visible).length === 1,
        'initially the rotating stack did not show exactly one member');
    steps.push('models');

    // Steady state for the timing table (run.sh reads the log between marks).
    log('timing-start');
    await sleep(TIMING_WINDOW_MS);
    log('timing-end');
    checkEntries('steady');

    check(await screenshot(GLib.build_filenamev([out, 'desktop.png'])), 'screenshot');
    steps.push('screenshot');

    // Reposition without rebuild: move one widget, keep its actor.
    const target = entries().find(entry => entry.widget.id === 'h-note');
    target.actor._probe = 1;
    const [beforeX] = target.actor.get_position();
    const moved = readConfig();
    moved.widgets.find(widget => widget.id === 'h-note').x += 40;
    writeFile(configPath, JSON.stringify(moved));
    await sleep(1000);
    const after = entries().find(entry => entry.widget.id === 'h-note');
    check(after?.actor === target.actor && after.actor._probe === 1, 'the moved widget was rebuilt');
    check(after && after.actor.get_position()[0] - beforeX === 40, // offsets are not scaled
        `moved widget x ${after?.actor.get_position()[0]} (was ${beforeX}, expected +40)`);
    check(entries().length === enabled.length, 'reposition changed the widget count');
    steps.push('reposition');

    // A new widget means a rebuild with one more actor.
    const added = readConfig();
    added.widgets.push({id: 'h-added', type: 'clock', title: 'Added', anchor: 'bottom-right', x: 24, y: 24});
    writeFile(configPath, JSON.stringify(added));
    check(await until(() => entries().length === enabled.length + 1, 3000),
        `after adding: ${entries().length} widgets, expected ${enabled.length + 1}`);
    check(!entries().some(entry => entry.actor._probe), 'adding a widget did not rebuild');
    steps.push('add');
    configStamp = fileStamp(configPath); // the helper's last write

    // disable() removes every actor and the Desktop object.
    const actors = entries().map(entry => entry.actor);
    Main.extensionManager.disableExtension(UUID);
    await sleep(1000);
    const background = Main.layoutManager._backgroundGroup;
    check(actors.every(actor => actor.get_parent() !== background), 'actors left in the background group');
    check(!background.get_children().some(child => child instanceof St.DrawingArea),
        'drawing areas left in the background group');
    check(!Main.extensionManager.lookup(UUID)?.stateObj?._desktop, 'Desktop object survived disable()');
    steps.push('disable');

    Main.extensionManager.enableExtension(UUID);
    check(await until(() => entries().length === enabled.length + 1 && entries().every(entry => entry.model), 5000),
        `after re-enabling: ${entries().length} widgets`);
    await settled();
    checkEntries('re-enabled');
    steps.push('re-enable');

    await desktopDrag();
    configStamp = fileStamp(configPath); // the fake configurator's drop

    await repaintBatching();

    await desktopResizeRollback();
    configStamp = fileStamp(configPath); // the refused resize wrote nothing

    await stackResize();
    configStamp = fileStamp(configPath); // the stack resize

    await stackTurning();
    await coveragePasses();
    await overviewVisibility();
    await dualMonitorPlacement();
    await minDistanceCoverage();
    configStamp = fileStamp(configPath); // the helper's last write

    if (GLib.getenv('HELPER_PREFS') === '1')
        await preferences();
    check(sameFile(configStamp, fileStamp(configPath)),
        'config.json changed after the helper\'s last write (the extension or prefs wrote it)');
    steps.push('config-unchanged');
}

// Bytes, inode and mtime of a file (Minor 7: nothing but the helper writes
// the configuration during the run).
function fileStamp(path) {
    const file = Gio.File.new_for_path(path);
    const info = file.query_info('unix::inode,time::modified,time::modified-usec,standard::size',
        Gio.FileQueryInfoFlags.NONE, null);
    const [, bytes] = file.load_contents(null);
    return {
        inode: info.get_attribute_uint64('unix::inode'),
        mtime: `${info.get_attribute_uint64('time::modified')}.${info.get_attribute_uint32('time::modified-usec')}`,
        text: new TextDecoder().decode(bytes),
    };
}

function sameFile(a, b) {
    return a && b && a.inode === b.inode && a.mtime === b.mtime && a.text === b.text;
}

function prefsWindows() {
    return global.get_window_actors().map(actor => actor.meta_window)
        .filter(window => window.get_wm_class() === 'org.gnome.Shell.Extensions' ||
            window.get_gtk_application_id?.() === 'org.gnome.Shell.Extensions');
}

// Opens Widgetry's Settings through GNOME Shell (the private session bus
// activates the real prefs host), checks its window, and closes it.
async function preferences() {
    Main.extensionManager.openExtensionPrefs(UUID, '', {});
    const opened = await until(() => prefsWindows().some(window => window.get_frame_rect().width >= 1000), 20000);
    const widths = prefsWindows().map(window => window.get_frame_rect().width);
    check(opened, `no Settings window at least 1000 px wide (windows: ${JSON.stringify(widths)})`);
    log(`prefs windows ${JSON.stringify(widths)}`);
    const loaded = () => {
        try {
            return JSON.parse(new TextDecoder().decode(GLib.file_get_contents(`${out}/prefs-probe.json`)[1])).loaded;
        } catch (_error) {
            return false;
        }
    };
    check(await until(loaded, 10000), 'Settings did not finish loading (no loaded probe)');
    for (const window of prefsWindows())
        window.delete(global.get_current_time());
    check(await until(() => prefsWindows().length === 0, 5000), 'the Settings window did not close');
    await sleep(2500); // the host exits 2 s after its last window closes
    steps.push('prefs');
}

async function desktopDrag() {
    const fake = new FakeConfigurator();
    try {
        check(await until(() => desktop()?._editMode === true, 3000),
            'the configurator name did not enable desktop dragging');
        const target = entries().find(entry => entry.widget.id === 'h-note');
        check(target?.actor.reactive === true, 'desktop widgets are not reactive in edit mode');

        const shell = desktop();
        check(shell._beginDrag(target, 100, 100), 'could not start a desktop drag');
        shell._moveDrag(10000, 10000);
        shell._finishDrag(10000, 10000);

        // h-added now sits in the bottom-right corner, so the move stops 4 px
        // above it instead of landing at (0,0).
        const landed = await until(() => {
            const widget = readConfig()?.widgets?.find(item => item.id === 'h-note');
            return widget?.anchor === 'bottom-right' && widget.x === 0 && widget.y === 124;
        }, 3000);
        check(landed, 'the desktop drop did not reach the configurator');
        await sleep(300);
        const after = entries().find(entry => entry.widget.id === 'h-note');
        check(after?.widget.anchor === 'bottom-right' && after.widget.x === 0 && after.widget.y === 124,
            'the desktop actor did not follow the saved drop');
        steps.push('desktop-drag');
        // Resize handles: the right edge follows the pointer and the
        // configurator saves width/x/y with size back to Custom.
        const cpu = entries().find(entry => entry.widget.id === 'h-cpu');
        const scale = shell._config.appearance.scale;
        const beforeResize = {
            width: cpu.widget.width, x: cpu.widget.x, y: cpu.widget.y, size: cpu.widget.size,
        };
        const heightBefore = cpu.height;
        const rightX = cpu.monitor.x + cpu.cardX + cpu.widget.width * scale;
        const rightY = cpu.monitor.y + cpu.cardY + cpu.height * scale / 2;
        check(shell._resizeHandleAt(cpu, rightX, rightY) === 'right',
            'the right resize handle was not hit');
        check(shell._isResizeLeader(cpu), 'a non-stacked card is not a resize leader');
        check(shell._beginResize(cpu, 'right', 500, 300), 'could not start a desktop resize');
        const expected = beforeResize.width + Math.round(75 / scale);
        shell._moveResize(575, 300);
        // The gauge has a fixed height, so Scene.update() reports no change;
        // the actor allocation must still follow the new width during the drag.
        const expectedActorWidth = Math.ceil((expected + 28) * scale);
        check(cpu.height === heightBefore, 'the fixed-height card measured height changed');
        check(cpu.actor.width === expectedActorWidth,
            `actor width ${cpu.actor.width} did not follow the resize (expected ${expectedActorWidth})`);
        check(cpu.actor.height === Math.ceil((heightBefore + 28) * scale),
            'the fixed-height card actor changed height during the resize');
        shell._finishResize(575, 300);
        check(await until(() => {
            const widget = readConfig()?.widgets?.find(item => item.id === 'h-cpu');
            return widget?.width === expected && !widget.size &&
                widget.x === beforeResize.x && widget.y === beforeResize.y;
        }, 3000), `the desktop resize did not reach the configurator (expected width ${expected})`);
        await sleep(300);
        const resized = entries().find(entry => entry.widget.id === 'h-cpu');
        check(resized?.widget.width === expected && !resized?.widget.size,
            'the desktop actor did not follow the saved resize');

        // A vertical-only handle drag is not a resize: no write, no size change.
        const verticalStamp = fileStamp(configPath);
        const sizeBefore = resized.widget.size;
        resized.widget.size = 'medium';
        check(shell._beginResize(resized, 'right', 500, 300), 'could not start vertical drag');
        shell._moveResize(500, 400);
        check(shell._drag?.moved === false, 'a vertical-only drag became a resize');
        check(resized.widget.width === expected, 'a vertical-only drag changed the width');
        shell._finishResize(500, 400);
        await sleep(300);
        check(sameFile(verticalStamp, fileStamp(configPath)),
            'a vertical-only handle drag rewrote the config');
        check(resized.widget.size === 'medium', 'a vertical-only drag cleared the size');
        resized.widget.size = sizeBefore;

        // Dragging out and back restores the starting geometry and size and
        // does not send a resize.
        const zeroStamp = fileStamp(configPath);
        const zeroSize = resized.widget.size;
        resized.widget.size = 'large';
        check(shell._beginResize(resized, 'right', 500, 300), 'could not start zero-net drag');
        shell._moveResize(575, 300);
        check(resized.widget.width !== expected, 'the zero-net drag did not move out');
        shell._moveResize(500, 300);
        check(resized.widget.width === expected && resized.widget.size === 'large',
            'the zero-net drag did not restore width/size');
        shell._finishResize(500, 300);
        await sleep(300);
        check(sameFile(zeroStamp, fileStamp(configPath)),
            'a zero-net handle drag rewrote the config');
        resized.widget.size = zeroSize;
        steps.push('desktop-resize');
    } finally {
        fake.destroy();
    }
    check(await until(() => desktop()?._editMode === false, 3000),
        'closing the configurator did not leave edit mode');
    // Outside edit mode only cards with links or buttons take clicks.
    check(entries().every(entry => entry.actor.reactive === desktop()._interactive(entry)),
        'desktop widgets stayed reactive after the configurator closed');
    check(entries().some(entry => entry.actor.reactive === false),
        'cards without links or buttons took clicks');
    // Screen readers get a name for every card; the keyboard reaches clickable ones.
    check(entries().every(entry => !entry.model || entry.actor.accessible_name),
        'a card had no accessible name');
    const before = new Map(entries().map(entry => [entry, entry.actor.accessible_name]));
    check(desktop()._moveFocus(1, true), 'no card took keyboard focus');
    const focused = entries().find(entry => entry.actor.has_key_focus());
    check(focused && desktop()._focusedTarget(focused), 'the focused card had no focused target');
    const name = focused?.actor.accessible_name ?? '';
    check(name.length > before.get(focused).length && name.endsWith(before.get(focused)),
        'the focused card named no control');
    global.stage.set_key_focus(null);
    check(desktop()._focus === null, 'focus stayed on a card after leaving it');
}

// St.DrawingArea.queue_repaint() redraws synchronously. A whole-layout
// refresh must be spread over idle callbacks, or opening the editor blocks
// the Shell's main loop until every card has been redrawn.
async function repaintBatching() {
    const shell = desktop();
    const actors = entries().map(entry => entry.actor);
    const original = actors.map(actor => actor.queue_repaint);
    const seen = new Set();
    try {
        for (const actor of actors) {
            actor.queue_repaint = () => {
                seen.add(actor);
            };
        }
        shell._repaintAll();
        check(seen.size === 0,
            `repaintAll synchronously repainted ${seen.size} cards`);
        check(await until(() => seen.size === actors.length, 2000),
            `repaintAll repainted ${seen.size}/${actors.length} cards`);

        const entry = entries()[0];
        seen.clear();
        shell._entryUpdated(entry);
        check(!seen.has(entry.actor),
            'a model update synchronously repainted its card');
        check(await until(() => seen.has(entry.actor), 2000),
            'a model update did not schedule its repaint');
    } finally {
        actors.forEach((actor, index) => {
            actor.queue_repaint = original[index];
        });
    }
    steps.push('repaint-batching');
}

// A configurator that only knows PlaceWidget must refuse the resize and the
// actor must roll back every field it touched (review M5).
async function desktopResizeRollback() {
    const fake = new FakeConfigurator({resize: false});
    try {
        check(await until(() => desktop()?._editMode === true, 3000),
            'the PlaceWidget-only configurator did not enable edit mode');
        const shell = desktop();
        const cpu = entries().find(entry => entry.widget.id === 'h-cpu');
        const before = {
            width: cpu.widget.width, x: cpu.widget.x, y: cpu.widget.y, size: cpu.widget.size,
        };
        const actorBefore = {width: cpu.actor.width, height: cpu.actor.height};
        const diskBefore = readConfig().widgets.find(widget => widget.id === 'h-cpu');
        check(shell._beginResize(cpu, 'left', 500, 300), 'could not start the rollback resize');
        shell._moveResize(425, 300);
        check(cpu.widget.width !== before.width, 'the resize did not change the actor');
        shell._finishResize(425, 300);
        check(await until(() => {
            const entry = entries().find(item => item.widget.id === 'h-cpu');
            return entry?.widget.width === before.width && entry.widget.x === before.x &&
                entry.widget.y === before.y && entry.widget.size === before.size;
        }, 3000), 'the refused resize did not restore width/x/y/size');
        const diskAfter = readConfig().widgets.find(widget => widget.id === 'h-cpu');
        check(JSON.stringify(diskAfter) === JSON.stringify(diskBefore),
            'the refused resize changed the config on disk');
        const rolledBack = entries().find(item => item.widget.id === 'h-cpu');
        check(rolledBack?.actor.width === actorBefore.width &&
            rolledBack?.actor.height === actorBefore.height,
        'the refused resize did not restore the actor allocation');
        steps.push('desktop-resize-rollback');
    } finally {
        fake.destroy();
    }
    check(await until(() => desktop()?._editMode === false, 3000),
        'closing the PlaceWidget-only configurator did not leave edit mode');
    const shell = desktop();
    const entry = entries().find(item => item.widget.id === 'h-cpu');
    const event = {get_button: () => 1, get_coords: () => [0, 0]};
    check(shell._onWidgetButtonPress(entry, null, event) === false,
        'a card started a drag outside edit mode');
}

// Stack members share the leader's geometry, so handles belong to the
// leader and a resize started on a member resizes the leader. Saving the
// width must not collapse the stack layout.
async function stackResize() {
    const fake = new FakeConfigurator();
    try {
        check(await until(() => desktop()?._editMode === true, 3000),
            'the configurator did not enable edit mode for the stack resize');
        const shell = desktop();
        const leader = entries().find(entry => entry.widget.id === 'h-stack-a');
        const member = entries().find(entry => entry.widget.id === 'h-stack-b');
        const scale = shell._config.appearance.scale;
        check(shell._isResizeLeader(leader), 'the stack leader is not a resize leader');
        check(!shell._isResizeLeader(member), 'a non-leader stack member is a resize leader');
        const memberRightX = member.monitor.x + member.cardX + member.widget.width * scale;
        const memberRightY = member.monitor.y + member.cardY + member.height * scale / 2;
        check(shell._resizeHandleAt(member, memberRightX, memberRightY) === null,
            'a non-leader stack member exposed a resize handle');
        const leaderRightX = leader.monitor.x + leader.cardX + leader.widget.width * scale;
        const leaderRightY = leader.monitor.y + leader.cardY + leader.height * scale / 2;
        check(shell._resizeHandleAt(leader, leaderRightX, leaderRightY) === 'right',
            'the stack leader did not expose its resize handle');
        const beforeLeader = {
            width: leader.widget.width, x: leader.widget.x, size: leader.widget.size,
        };
        const beforeMember = {width: member.widget.width, x: member.widget.x};
        check(shell._beginResize(member, 'left', 500, 300), 'could not start a stack resize');
        check(shell._drag?.entry.widget.id === 'h-stack-a',
            'a member resize did not map to the stack leader');
        shell._moveResize(425, 300);
        shell._finishResize(425, 300);
        const expectedWidth = beforeLeader.width + Math.round(75 / scale);
        check(await until(() => {
            const widget = readConfig()?.widgets?.find(item => item.id === 'h-stack-a');
            return widget?.width === expectedWidth && !widget.size;
        }, 3000), 'the stack leader resize did not reach the configurator');
        await sleep(500);
        const afterLeader = entries().find(entry => entry.widget.id === 'h-stack-a');
        const afterMember = entries().find(entry => entry.widget.id === 'h-stack-b');
        check(afterLeader?.widget.width === expectedWidth,
            'the stack leader actor did not follow the resize');
        check(afterMember?.widget.width === beforeMember.width &&
            afterMember.widget.x === beforeMember.x,
        'a non-leader stack member was resized');
        check(await until(() => desktop()._stackPlacements.size === 3, 3000),
            'the stack layout collapsed after the resize was saved');
        const placements = desktop()._stackPlacements;
        const leadPlace = placements.get('h-stack-a');
        const memberPlace = placements.get('h-stack-b');
        check(leadPlace && memberPlace, 'the resize lost stack placements');
        check(memberPlace.x === leadPlace.x && memberPlace.width === leadPlace.width,
            'the member is not laid out at the leader x/width');
        check(memberPlace.y > leadPlace.y, 'the member is not stacked below the leader');
        const actor = entries().find(entry => entry.widget.id === 'h-stack-b').actor;
        const [ax, ay] = actor.get_position();
        check(Math.abs(ax - Math.round(memberPlace.x - 14 * scale)) <= 1 &&
            Math.abs(ay - Math.round(memberPlace.y - 14 * scale)) <= 1,
        `the member actor at ${ax},${ay} does not match its stack placement`);
        const [aw, ah] = actor.get_size();
        check(aw === Math.ceil(memberPlace.width + 28 * scale) &&
            ah === Math.ceil(memberPlace.height + 28 * scale),
        `the member actor size ${aw}x${ah} does not match its stack placement`);
        const leaderActor = afterLeader.actor;
        const [lw, lh] = leaderActor.get_size();
        check(lw === Math.ceil(leadPlace.width + 28 * scale) &&
            lh === Math.ceil(leadPlace.height + 28 * scale),
        `the leader actor size ${lw}x${lh} does not match its stack placement`);
        steps.push('stack-resize');
    } finally {
        fake.destroy();
    }
    check(await until(() => desktop()?._editMode === false, 3000),
        'closing the configurator after the stack resize did not leave edit mode');
}

function visibleStack() {
    return entries().filter(entry => entry.widget.stack === 'demo' && entry.actor.visible);
}

function scrollEvent(direction, delta) {
    const event = {get_scroll_direction: () => direction};
    if (delta)
        event.get_scroll_delta = () => delta;
    return event;
}

function clickAt(entry, localX, localY, state = 0) {
    const scale = desktop()._config.appearance.scale;
    return {
        get_button: () => 1,
        get_coords: () => [entry.monitor.x + entry.cardX + localX * scale,
            entry.monitor.y + entry.cardY + localY * scale],
        get_state: () => state,
    };
}

// Focuses the synthetic stack target (the last target) of a visible member.
function focusStackTarget(shell, entry) {
    const targets = shell._targets(entry);
    shell._focus = {id: entry.widget.id, index: targets.length - 1};
    entry.actor.grab_key_focus();
    return entry;
}

async function stackTurning() {
    const shell = desktop();
    const members = entries().filter(entry => entry.widget.stack === 'demo');
    check(members.length === 3, `expected 3 demo stack members, have ${members.length}`);
    check(members.every(entry => shell._turnable(entry)), 'a demo stack member is not turnable');
    check(visibleStack().length === 1, 'a rotating stack did not show exactly one member');

    // The shared rotation can be turned from any member, visible or not.
    const before = visibleStack()[0]?.widget.id;
    check(shell.cycleStack('h-stack-b', 1), 'cycleStack refused a stack member');
    const after = visibleStack()[0]?.widget.id;
    check(after && after !== before, `cycleStack did not change the visible member (${before} -> ${after})`);
    check(shell._stackHidden.size === 2 && !shell._stackHidden.has(after),
        'cycleStack did not hide exactly the other two members');
    // The visible non-leader is laid out at the leader's width/monitor, so
    // check it against the stack placement, not its own config fields. Auto
    // rotation may have moved the index, so turn until a non-leader shows.
    let turned = visibleStack()[0];
    for (let i = 0; i < 3 && turned?.widget.id === 'h-stack-a'; i++) {
        check(shell.cycleStack('h-stack-b', 1), 'cycleStack refused to reach a non-leader');
        turned = visibleStack()[0];
    }
    check(turned && turned.widget.id !== 'h-stack-a',
        'the rotated stack did not show a non-leader');
    if (turned) {
        checkEntry(turned, 'stack-turned', {
            background: Main.layoutManager._backgroundGroup,
            monitors: Main.layoutManager.monitors || [],
            scale: shell._config.appearance.scale,
            placements: shell._stackPlacements,
        });
    }
    steps.push('stack-cycle');

    // Turnable cards take clicks, and expose a whole-card stack target.
    const entry = visibleStack()[0];
    check(entry.actor.reactive === true, 'the turnable card is not reactive');
    check(shell._interactive(entry) === true, '_interactive is false for a turnable card');
    const targets = shell._targets(entry);
    const stack = targets[targets.length - 1];
    check(stack?.action?.kind === 'stack', 'the stack target is not last in the target list');
    check(stack && Number.isFinite(stack.x) && Number.isFinite(stack.y) &&
        Number.isFinite(stack.width) && Number.isFinite(stack.height) &&
        stack.x === 0 && stack.y === 0 &&
        stack.width === entry.widget.width && stack.height === entry.height,
    `stack target geometry is not the whole card: ${JSON.stringify(stack)}`);

    // A click that hits no action turns; Shift+click turns back.
    const scale = shell._config.appearance.scale;
    const click = (state = 0) => {
        const current = visibleStack()[0];
        return {
            get_button: () => 1,
            get_coords: () => [current.monitor.x + current.cardX + 10 * scale,
                current.monitor.y + current.cardY + 10 * scale],
            get_state: () => state,
        };
    };
    const beforeClick = visibleStack()[0]?.widget.id;
    check(shell._onWidgetButtonRelease(visibleStack()[0], null, click()) === true,
        'a click on an empty stack area was not handled');
    check(visibleStack()[0]?.widget.id !== beforeClick, 'the click did not turn the stack');
    check(shell._onWidgetButtonRelease(visibleStack()[0], null, click(Clutter.ModifierType.SHIFT_MASK)) === true,
        'Shift+click on an empty stack area was not handled');
    check(visibleStack()[0]?.widget.id === beforeClick, 'Shift+click did not turn the stack back');

    // Discrete and smooth scrolling turn the stack; smooth without the delta
    // API is ignored rather than guessed at.
    const beforeUp = visibleStack()[0]?.widget.id;
    check(shell._onWidgetScroll(visibleStack()[0], null,
        scrollEvent(Clutter.ScrollDirection.UP)) === Clutter.EVENT_STOP,
    'scroll up was not handled');
    check(visibleStack()[0]?.widget.id !== beforeUp, 'scroll up did not turn the stack');
    const beforeDown = visibleStack()[0]?.widget.id;
    check(shell._onWidgetScroll(visibleStack()[0], null,
        scrollEvent(Clutter.ScrollDirection.DOWN)) === Clutter.EVENT_STOP,
    'scroll down was not handled');
    check(visibleStack()[0]?.widget.id !== beforeDown, 'scroll down did not turn the stack');
    const beforeSmooth = visibleStack()[0]?.widget.id;
    check(shell._onWidgetScroll(visibleStack()[0], null,
        scrollEvent(Clutter.ScrollDirection.SMOOTH, [0, 1])) === Clutter.EVENT_STOP,
    'smooth scroll was not handled');
    check(visibleStack()[0]?.widget.id !== beforeSmooth, 'smooth scroll did not turn the stack');
    const beforeIgnored = visibleStack()[0]?.widget.id;
    check(shell._onWidgetScroll(visibleStack()[0], null,
        scrollEvent(Clutter.ScrollDirection.SMOOTH)) === Clutter.EVENT_PROPAGATE,
    'smooth scroll without get_scroll_delta was not ignored');
    check(visibleStack()[0]?.widget.id === beforeIgnored,
        'ignored smooth scroll still turned the stack');

    // Focus follows a turn from click and scroll, not just PageUp/PageDown.
    const clickEntry = focusStackTarget(shell, visibleStack()[0]);
    const beforeFocusClick = visibleStack()[0]?.widget.id;
    check(shell._onWidgetButtonRelease(clickEntry, null, click()) === true,
        'a focused stack card did not handle a click');
    const afterFocusClick = visibleStack()[0]?.widget.id;
    check(afterFocusClick !== beforeFocusClick, 'a focused click did not turn the stack');
    check(shell._focus?.id === afterFocusClick,
        `click did not move focus to the newly visible member (${shell._focus?.id} vs ${afterFocusClick})`);
    check(shell._focusedTarget(visibleStack()[0])?.action?.kind === 'stack',
        'click did not leave focus on the stack target');
    global.stage.set_key_focus(null);
    check(shell._focus === null, 'focus did not clear after the click test');

    const scrollEntry = focusStackTarget(shell, visibleStack()[0]);
    const beforeFocusScroll = visibleStack()[0]?.widget.id;
    check(shell._onWidgetScroll(scrollEntry, null,
        scrollEvent(Clutter.ScrollDirection.DOWN)) === Clutter.EVENT_STOP,
    'a focused stack card did not handle scroll');
    const afterFocusScroll = visibleStack()[0]?.widget.id;
    check(afterFocusScroll !== beforeFocusScroll, 'a focused scroll did not turn the stack');
    check(shell._focus?.id === afterFocusScroll,
        `scroll did not move focus to the newly visible member (${shell._focus?.id} vs ${afterFocusScroll})`);
    check(shell._focusedTarget(visibleStack()[0])?.action?.kind === 'stack',
        'scroll did not leave focus on the stack target');
    global.stage.set_key_focus(null);
    check(shell._focus === null, 'focus did not clear after the scroll test');

    // A turnable card can still have real action targets. The action wins: a
    // click on it must not turn the stack; a click outside every action turns.
    const real = visibleStack()[0];
    const synthetic = {
        widget: {...real.widget},
        model: {
            layout: 'list',
            title: 'Synthetic',
            empty: '',
            rows: [{label: 'Action row', link: 'https://example.org/stack-action'}],
        },
        height: real.height,
        monitor: real.monitor,
        cardX: real.cardX,
        cardY: real.cardY,
        actor: real.actor,
    };
    const targetKinds = shell._targets(synthetic).map(target => target.action.kind);
    check(JSON.stringify(targetKinds) === JSON.stringify(['link', 'stack']),
        `real action targets must come before the stack target: ${JSON.stringify(targetKinds)}`);
    const actionTarget = shell._targets(synthetic).find(target => target.action.kind === 'link');
    check(Boolean(actionTarget), 'the synthetic action target is missing');
    const activated = [];
    const originalActivate = shell._activate;
    shell._activate = (_entry, action) => activated.push(action);
    try {
        const beforeAction = visibleStack()[0]?.widget.id;
        const rotationBefore = shell._stackRotation.get('demo')?.index;
        check(shell._onWidgetButtonRelease(synthetic, null,
            clickAt(synthetic, actionTarget.x + actionTarget.width / 2,
                actionTarget.y + actionTarget.height / 2)) === true,
        'a click on the action target was not handled');
        check(activated.length === 1 && activated[0].kind === 'link' &&
            activated[0].uri === 'https://example.org/stack-action',
        `the action was not activated: ${JSON.stringify(activated)}`);
        check(visibleStack()[0]?.widget.id === beforeAction &&
            shell._stackRotation.get('demo')?.index === rotationBefore,
        'clicking an action target turned the stack');

        // The stack target is whole-card, so ignore it when looking for a
        // point that hits no real action.
        const rects = shell._targets(synthetic).filter(target => target.action.kind !== 'stack');
        const inside = (target, x, y) => x >= target.x && x <= target.x + target.width &&
            y >= target.y && y <= target.y + target.height;
        let outside = null;
        for (let y = 0; y <= synthetic.height && !outside; y += 4) {
            for (let x = 0; x <= synthetic.widget.width && !outside; x += 4) {
                if (!rects.some(target => inside(target, x, y)))
                    outside = {x, y};
            }
        }
        check(outside !== null, 'no non-action point found on the synthetic card');
        if (outside) {
            const beforeTurn = visibleStack()[0]?.widget.id;
            check(shell._onWidgetButtonRelease(synthetic, null,
                clickAt(synthetic, outside.x, outside.y)) === true,
            'a click outside action targets was not handled');
            check(visibleStack()[0]?.widget.id !== beforeTurn,
                'a click outside action targets did not turn the stack');
        }
    } finally {
        shell._activate = originalActivate;
    }
    steps.push('stack-input');

    // The synthetic target has finite focus-ring geometry (review M4), and
    // PageUp/PageDown move focus to the member that becomes visible.
    const focusedEntry = visibleStack()[0];
    const focusedTargets = shell._targets(focusedEntry);
    shell._focus = {id: focusedEntry.widget.id, index: focusedTargets.length - 1};
    focusedEntry.actor.grab_key_focus();
    const focused = shell._focusedTarget(focusedEntry);
    check(focused && Number.isFinite(focused.x) && Number.isFinite(focused.y) &&
        Number.isFinite(focused.width) && Number.isFinite(focused.height),
    'the focused stack target has no finite geometry');
    focusedEntry.actor.queue_repaint();
    await sleep(300);
    const beforePage = visibleStack()[0]?.widget.id;
    check(shell._onWidgetKey(focusedEntry,
        {get_key_symbol: () => Clutter.KEY_Page_Down}) === Clutter.EVENT_STOP,
    'PageDown was not handled for a turnable card');
    check(visibleStack()[0]?.widget.id !== beforePage, 'PageDown did not turn the stack');
    check(shell._focus?.id === visibleStack()[0]?.widget.id,
        'PageDown did not move focus to the newly visible member');
    const afterPageDown = visibleStack()[0]?.widget.id;
    check(shell._onWidgetKey(visibleStack()[0],
        {get_key_symbol: () => Clutter.KEY_Page_Up}) === Clutter.EVENT_STOP,
    'PageUp was not handled for a turnable card');
    check(visibleStack()[0]?.widget.id !== afterPageDown, 'PageUp did not turn the stack');
    global.stage.set_key_focus(null);
    check(shell._focus === null, 'stack focus did not clear');
    steps.push('stack-keyboard');

    // Reduced motion stops auto-rotation but not manual turning, including
    // the click, scroll and keyboard paths (not just cycleStack directly).
    const settings = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    settings.set_boolean('enable-animations', false);
    try {
        const settledIndex = shell._stackRotation.get('demo')?.index ?? 0;
        await sleep(6000);
        check((shell._stackRotation.get('demo')?.index ?? 0) === settledIndex,
            'the stack kept auto-rotating with animations disabled');
        const beforeManual = visibleStack()[0]?.widget.id;
        check(shell.cycleStack('h-stack-b', 1), 'cycleStack refused with animations disabled');
        check(visibleStack()[0]?.widget.id !== beforeManual,
            'manual turning stopped with animations disabled');

        const beforeScroll = visibleStack()[0]?.widget.id;
        check(shell._onWidgetScroll(visibleStack()[0], null,
            scrollEvent(Clutter.ScrollDirection.DOWN)) === Clutter.EVENT_STOP,
        'scroll was not handled with animations disabled');
        check(visibleStack()[0]?.widget.id !== beforeScroll,
            'scroll turning stopped with animations disabled');

        const beforeClick = visibleStack()[0]?.widget.id;
        check(shell._onWidgetButtonRelease(visibleStack()[0], null, click()) === true,
            'click was not handled with animations disabled');
        check(visibleStack()[0]?.widget.id !== beforeClick,
            'click turning stopped with animations disabled');

        const beforeKey = visibleStack()[0]?.widget.id;
        check(shell._onWidgetKey(visibleStack()[0],
            {get_key_symbol: () => Clutter.KEY_Page_Down}) === Clutter.EVENT_STOP,
        'PageDown was not handled with animations disabled');
        check(visibleStack()[0]?.widget.id !== beforeKey,
            'keyboard turning stopped with animations disabled');
    } finally {
        settings.reset('enable-animations');
    }
    steps.push('stack-reduced-motion');
}

// Load every config the manifest lists as coverage. The main config is
// already checked at startup; this pass proves the supplemental and generated
// files (legacy-coverage.json today, per-family files later) load every listed
// type, and that the manifest's type lists and expected layouts are complete.
async function coveragePasses() {
    if (!check(manifest !== null, `coverage manifest: ${manifestError ?? 'missing'}`))
        return;
    const original = readConfig();
    const originalEnabled = original.widgets.filter(widget => widget.enabled !== false);
    try {
        for (const file of manifest.coverage ?? []) {
            const expectedTypes = manifest.configs?.[file];
            if (!check(Array.isArray(expectedTypes), `${file}: no type list in the manifest`))
                continue;
            let config;
            try {
                const path = GLib.build_filenamev([manifestDir, file]);
                const [, bytes] = GLib.file_get_contents(path);
                config = JSON.parse(new TextDecoder().decode(bytes));
            } catch (error) {
                check(false, `${file}: could not read config: ${error}`);
                continue;
            }
            const types = config.widgets.map(widget => widget.type);
            check(JSON.stringify(types) === JSON.stringify(expectedTypes),
                `${file}: type list ${JSON.stringify(types)} does not match the manifest`);
            for (const type of new Set(types)) {
                const layouts = EXPECTED_LAYOUTS[type];
                check(Array.isArray(layouts) && layouts.length > 0,
                    `${file}: no expected layouts for ${type}`);
            }
            const ids = config.widgets.map(widget => widget.id);
            check(new Set(ids).size === ids.length, `${file}: duplicate widget ids`);

            writeFile(configPath, JSON.stringify(config));
            const enabled = config.widgets.filter(widget => widget.enabled !== false);
            // Derive the expected ids/types from the config file. Waiting on
            // the ids (not just the count) keeps two same-sized coverage
            // configs from validating the previous config's cards.
            const expectedIds = enabled.map(widget => widget.id).sort();
            const loaded = await until(() => {
                const current = entries();
                const ids = current.map(entry => entry.widget.id).sort();
                return JSON.stringify(ids) === JSON.stringify(expectedIds) &&
                    current.every(entry => entry.model);
            }, 10000);
            check(loaded,
                `${file}: ${entries().length}/${enabled.length} widgets with models`);
            if (!loaded)
                continue;
            // Prove the running desktop matches the config file.
            const actualIds = entries().map(entry => entry.widget.id).sort();
            check(JSON.stringify(actualIds) === JSON.stringify(expectedIds),
                `${file}: loaded ids ${JSON.stringify(actualIds)}`);
            const typeById = new Map(config.widgets.map(widget => [widget.id, widget.type]));
            check(entries().every(entry => typeById.get(entry.widget.id) === entry.widget.type),
                `${file}: an entry's type differs from the config`);
            await settled();
            checkEntries(`coverage ${file}`);
        }
    } finally {
        writeFile(configPath, JSON.stringify(original));
        const originalIds = originalEnabled.map(widget => widget.id).sort();
        check(await until(() => {
            const current = entries();
            const ids = current.map(entry => entry.widget.id).sort();
            return JSON.stringify(ids) === JSON.stringify(originalIds) &&
                current.every(entry => entry.model);
        }, 10000),
        'the main config did not return after the coverage passes');
        await settled();
    }
    // The drag test leaves h-note at the bottom-right corner, where its shadow
    // margin intentionally extends past the monitor, so check the restored
    // identity/models here rather than the initial-layout bounds.
    const restoredIds = entries().map(entry => entry.widget.id).sort();
    const originalIds = original.widgets.map(widget => widget.id).sort();
    check(JSON.stringify(restoredIds) === JSON.stringify(originalIds),
        'the restored config ids differ from the main config');
    check(entries().every(entry => entry.model), 'a restored widget has no model');
    check(entries().filter(entry => entry.widget.stack === 'demo' && entry.actor.visible).length === 1,
        'the rotating stack did not return after the coverage passes');
    check(entries().some(entry => entry.widget.id === 'h-stack-a') &&
        entries().some(entry => entry.widget.id === 'h-stack-b') &&
        entries().some(entry => entry.widget.id === 'h-stack-c'),
    'the demo stack members did not return after the coverage passes');
    steps.push('coverage');
}

// The Shell hides desktop actors for the overview and shows them again on
// the way out; the extension also forces a refresh when that happens.
async function overviewVisibility(label = 'overview', expectedMonitors = null) {
    const shell = desktop();
    if (!check(Boolean(shell), `${label}: no desktop`))
        return;
    const actors = entries().map(entry => entry.actor);
    if (!check(actors.length > 0, `${label}: no widget actors`))
        return;
    const byMonitor = new Map();
    for (const entry of entries()) {
        const index = entry.monitor?.index ?? -1;
        if (!byMonitor.has(index))
            byMonitor.set(index, []);
        byMonitor.get(index).push(entry.actor);
    }
    log(`${label}: actors on monitors ${JSON.stringify([...byMonitor.keys()].sort())}`);
    if (expectedMonitors) {
        for (const index of expectedMonitors)
            check(byMonitor.has(index), `${label}: no widget actor on monitor ${index}`);
    }
    const scene = shell._scene;
    const original = scene.updateDue;
    const forced = [];
    scene.updateDue = function (nowMs, force) {
        if (force === true)
            forced.push(nowMs);
        return original.call(this, nowMs, force);
    };
    try {
        Main.overview.show();
        check(await until(() => Main.overview.visible, 5000), `${label}: overview did not show`);
        for (const [index, monitorActors] of byMonitor) {
            check(await until(() => monitorActors.every(actor => !actor.visible), 5000),
                `${label}: widget actors on monitor ${index} stayed visible in the overview`);
        }
        forced.length = 0;
        Main.overview.hide();
        check(await until(() => !Main.overview.visible, 5000), `${label}: overview did not hide`);
        const restored = () => entries()
            .filter(entry => !shell._stackHidden.has(entry.widget.id))
            .every(entry => entry.actor.visible);
        check(await until(restored, 5000),
            `${label}: widget actors did not return after the overview`);
        check(await until(() => forced.length > 0, 2000),
            `${label}: updateDue did not run after the overview was hidden`);
        steps.push(label);
    } finally {
        if (Main.overview.visible)
            Main.overview.hide();
        scene.updateDue = original;
    }
}

// Places widgets on both virtual monitors, checks their work areas, then
// moves one to the other monitor through the config and checks that the same
// actor follows it. Only meaningful with WIDGETRY_HARNESS_MONITORS=2.
async function dualMonitorPlacement() {
    if (EXPECTED_MONITORS !== 2)
        return;
    const path = GLib.getenv('HELPER_DUAL_CONFIG');
    if (!check(Boolean(path), 'dual-monitor: no config path'))
        return;
    const original = readConfig();
    try {
        const [, bytes] = GLib.file_get_contents(path);
        const dual = JSON.parse(new TextDecoder().decode(bytes));
        writeFile(configPath, JSON.stringify(dual));
        const loaded = await until(() => entries().length === dual.widgets.length &&
            entries().every(entry => entry.model && entry.monitor), 10000);
        check(loaded, `dual-monitor: config did not load (${entries().length} widgets)`);
        if (!loaded)
            return;
        await settled();
        checkEntries('dual-monitor');

        const monitors = Main.layoutManager.monitors || [];
        const scale = desktop()?._config?.appearance?.scale ?? 1;
        const byId = id => entries().find(entry => entry.widget.id === id);
        // Derive positions from the actual Meta monitor geometry. Mutter may
        // arrange the virtual monitors side by side, stacked, or in reverse
        // order, so never assume monitor 1 is to the right of monitor 0.
        const centerOnMonitor = (entry, index) => {
            const monitor = monitors[index];
            if (!monitor || !entry?.actor)
                return false;
            const [ax, ay] = entry.actor.get_position();
            const [aw, ah] = entry.actor.get_size();
            const cx = ax + aw / 2;
            const cy = ay + ah / 2;
            return cx >= monitor.x && cx < monitor.x + monitor.width &&
                cy >= monitor.y && cy < monitor.y + monitor.height;
        };
        const expectedCard = (entry, index) => {
            const area = Main.layoutManager.getWorkAreaForMonitor(index);
            const widget = entry.widget;
            const cardWidth = widget.width * scale;
            const cardHeight = entry.height * scale;
            return {
                x: widget.anchor.endsWith('right')
                    ? area.x + area.width - cardWidth - widget.x : area.x + widget.x,
                y: widget.anchor.startsWith('bottom')
                    ? area.y + area.height - cardHeight - widget.y : area.y + widget.y,
            };
        };
        const checkPlacement = (entry, index, label) => {
            if (!check(Boolean(entry), `${label}: missing`))
                return;
            const expected = expectedCard(entry, index);
            const actualX = monitors[index].x + entry.cardX;
            const actualY = monitors[index].y + entry.cardY;
            check(Math.abs(actualX - expected.x) <= 1 && Math.abs(actualY - expected.y) <= 1,
                `${label}: card at ${actualX},${actualY}, expected ${expected.x},${expected.y} ` +
                `on monitor ${index}`);
            check(centerOnMonitor(entry, index),
                `${label}: actor centre is not on monitor ${index}`);
        };

        const note0 = byId('d-note-0');
        const note1 = byId('d-note-1');
        const clock1 = byId('d-clock-1');
        check(note0?.monitor?.index === 0,
            `d-note-0 is on monitor ${note0?.monitor?.index}, expected 0`);
        check(note1?.monitor?.index === 1,
            `d-note-1 is on monitor ${note1?.monitor?.index}, expected 1`);
        check(clock1?.monitor?.index === 1,
            `d-clock-1 is on monitor ${clock1?.monitor?.index}, expected 1`);
        checkPlacement(note0, 0, 'd-note-0');
        checkPlacement(note1, 1, 'd-note-1');
        checkPlacement(clock1, 1, 'd-clock-1');

        // Run the overview checks while the dual config is loaded so the
        // monitor 1 actors are covered too.
        await overviewVisibility('overview-dual', [0, 1]);

        // A config-only monitor change is a reposition, not a rebuild.
        const actor = clock1.actor;
        const startedOnMonitor1 = centerOnMonitor(clock1, 1);
        const moved = readConfig();
        const widget = moved.widgets.find(item => item.id === 'd-clock-1');
        Object.assign(widget, {monitor: 0, anchor: 'top-right', x: 24, y: 24});
        writeFile(configPath, JSON.stringify(moved));
        const movedOk = await until(() => {
            const entry = byId('d-clock-1');
            return entry?.monitor?.index === 0 && entry.actor === actor &&
                centerOnMonitor(entry, 0);
        }, 5000);
        check(movedOk, 'the widget did not move to monitor 0 through the config');
        check(byId('d-clock-1')?.actor === actor,
            'moving a widget between monitors rebuilt its actor');
        check(startedOnMonitor1,
            'the moved widget did not start on monitor 1');
        check(entries().length === dual.widgets.length,
            'moving a widget between monitors changed the widget count');
        checkPlacement(byId('d-clock-1'), 0, 'd-clock-1 moved');
        checkEntries('dual-monitor-moved');
        steps.push('dual-monitor');
    } finally {
        writeFile(configPath, JSON.stringify(original));
        await until(() => entries().length === original.widgets.length &&
            entries().every(entry => entry.model), 10000);
        await settled();
    }
}

// -- Minimum drag distance -------------------------------------------------
// The moving card's drawn rect: actor position plus the shadow margin, with
// the card body size (stack members use the leader's width and their own
// laid-out height). This is the geometry the 4 px rule must hold on.
function drawnRect(entry) {
    const shell = desktop();
    const scale = shell._config.appearance.scale;
    const margin = 14 * scale;
    const stacked = shell._stackPlacements.get(entry.widget.id);
    const [ax, ay] = entry.actor.get_position();
    return {
        x: ax + margin,
        y: ay + margin,
        width: stacked ? stacked.width : entry.widget.width * scale,
        height: stacked ? stacked.height : entry.height * scale,
    };
}

function clearance(a, b) {
    const dx = Math.max(b.x - (a.x + a.width), a.x - (b.x + b.width));
    const dy = Math.max(b.y - (a.y + a.height), a.y - (b.y + b.height));
    return {dx, dy, clear: dx >= 4 || dy >= 4};
}

async function loadMinDistanceFixture(path) {
    const [, bytes] = GLib.file_get_contents(path);
    const config = JSON.parse(new TextDecoder().decode(bytes));
    writeFile(configPath, JSON.stringify(config));
    const ids = config.widgets.map(widget => widget.id).sort().join(',');
    const loaded = await until(() => entries().length === config.widgets.length &&
        entries().map(entry => entry.widget.id).sort().join(',') === ids &&
        entries().every(entry => entry.model), 10000);
    check(loaded, `min-distance: config did not load (${entries().length} widgets)`);
    await settled();
    return config;
}

async function restoreMainConfig(original) {
    writeFile(configPath, JSON.stringify(original));
    const ids = original.widgets.map(widget => widget.id).sort().join(',');
    const restored = await until(() => entries().length === original.widgets.length &&
        entries().map(entry => entry.widget.id).sort().join(',') === ids &&
        entries().every(entry => entry.model), 10000);
    check(restored, 'min-distance: the main config did not return');
    await settled();
}

// Scale 0.75 / width 250: the continuous drag is stopped at x=309.5, and the
// final integer margins must put the drawn card 4.5 px from the obstacle.
async function minDistanceSingleCard() {
    const path = GLib.getenv('HELPER_MIN_DISTANCE_CONFIG');
    if (!check(Boolean(path), 'min-distance: no single-card config path'))
        return;
    const original = readConfig();
    const fake = new FakeConfigurator();
    try {
        await loadMinDistanceFixture(path);
        check(await until(() => desktop()?._editMode === true, 3000),
            'min-distance: the configurator did not enable edit mode');
        const shell = desktop();
        const drag = entries().find(entry => entry.widget.id === 'm-drag');
        const obstacle = entries().find(entry => entry.widget.id === 'm-obstacle');
        if (!check(Boolean(drag && obstacle), 'min-distance: fixtures missing'))
            return;
        check(shell._beginDrag(drag, 100, 100), 'min-distance: could not start the drag');
        const dx = shell._drag.area.x + 312 - shell._drag.cardX;
        shell._moveDrag(100 + dx, 100);

        // Before release: the continuous constraint and the integer repair.
        check(drag.widget.x === 309,
            `min-distance: in-drag x is ${drag.widget.x}, expected 309`);
        check(drag.widget.y === 100,
            `min-distance: in-drag y is ${drag.widget.y}, expected 100`);
        const dragRect = drawnRect(drag);
        const obstacleRect = drawnRect(obstacle);
        const gap = obstacleRect.x - (dragRect.x + dragRect.width);
        check(Math.abs(gap - 4.5) < 1e-9,
            `min-distance: drawn gap is ${gap}, expected 4.5`);

        shell._finishDrag(100 + dx, 100);
        const saved = await until(() => {
            const widget = readConfig()?.widgets?.find(item => item.id === 'm-drag');
            return widget?.anchor === 'top-left' && widget.x === 309 && widget.y === 100;
        }, 3000);
        check(saved, 'min-distance: the constrained drop was not saved');
        const after = entries().find(entry => entry.widget.id === 'm-drag');
        check(after?.widget.anchor === 'top-left' && after.widget.x === 309 && after.widget.y === 100,
            'min-distance: the actor did not follow the saved drop');
    } finally {
        fake.destroy();
        await restoreMainConfig(original);
    }
}

// A card that already starts closer than 4 px must not teleport on a
// zero-delta drag. Moving closer resolves to a legal gap; moving away stays
// allowed even when the result is still under 4 px. Both the live drag and the
// release path are checked.
async function minDistanceAlreadyClose() {
    const path = GLib.getenv('HELPER_MIN_DISTANCE_CONFIG');
    if (!check(Boolean(path), 'min-distance close: no single-card config path'))
        return;
    const original = readConfig();
    const fake = new FakeConfigurator();
    const setDragX = async x => {
        // Wait until the extension has loaded the current file. A release
        // writes through the configurator asynchronously, and writing the
        // same text the extension already holds would be ignored.
        const [, bytes] = GLib.file_get_contents(configPath);
        const text = new TextDecoder().decode(bytes);
        await until(() => desktop()?._configText === text, 3000);
        const config = JSON.parse(text);
        const widget = config.widgets.find(item => item.id === 'm-drag');
        widget.anchor = 'top-left';
        widget.x = x;
        widget.y = 100;
        writeFile(configPath, JSON.stringify(config));
        const placed = await until(() => {
            const entry = entries().find(item => item.widget.id === 'm-drag');
            return entry?.widget.x === x && entry.widget.y === 100 && entry.model;
        }, 10000);
        check(placed, `min-distance close: could not place m-drag at ${x}`);
        await settled();
    };
    const savedDrag = () => readConfig()?.widgets?.find(item => item.id === 'm-drag');
    try {
        await loadMinDistanceFixture(path);
        await setDragX(312);
        let shell = desktop();
        check(await until(() => shell._editMode === true, 3000),
            'min-distance close: the configurator did not enable edit mode');
        let drag = entries().find(entry => entry.widget.id === 'm-drag');
        let obstacle = entries().find(entry => entry.widget.id === 'm-obstacle');
        if (!check(Boolean(drag && obstacle), 'min-distance close: fixtures missing'))
            return;
        let gap = clearance(drawnRect(drag), drawnRect(obstacle));
        check(Math.abs(gap.dx - 1.5) < 1e-9,
            `min-distance close: start gap is ${JSON.stringify(gap)}, expected 1.5`);

        // Move away (clear of gravity's alignment threshold), then back to the
        // exact press point. Both the live drag and the release must keep the
        // exact starting margins.
        check(shell._beginDrag(drag, 100, 100), 'min-distance close: could not start the drag');
        shell._moveDrag(88, 100);
        check(drag.widget.x === 300,
            `min-distance close: away drag x is ${drag.widget.x}, expected 300`);
        shell._moveDrag(100, 100);
        check(drag.widget.x === 312 && drag.widget.y === 100,
            `min-distance close: zero-delta drag moved to ${drag.widget.x},${drag.widget.y}`);
        shell._finishDrag(100, 100);
        check(await until(() => {
            const widget = savedDrag();
            return widget?.anchor === 'top-left' && widget.x === 312 && widget.y === 100;
        }, 3000), 'min-distance close: zero-delta release did not save the exact start');

        // Moving closer resolves to the legal 4.5 px drawn gap on release too.
        await setDragX(312);
        shell = desktop();
        drag = entries().find(entry => entry.widget.id === 'm-drag');
        obstacle = entries().find(entry => entry.widget.id === 'm-obstacle');
        check(shell._beginDrag(drag, 100, 100),
            'min-distance close: could not restart the drag');
        shell._moveDrag(106, 100);
        check(drag.widget.x === 309,
            `min-distance close: closer drag x is ${drag.widget.x}, expected 309`);
        gap = clearance(drawnRect(drag), drawnRect(obstacle));
        check(Math.abs(gap.dx - 4.5) < 1e-9,
            `min-distance close: closer gap is ${JSON.stringify(gap)}, expected 4.5`);
        shell._finishDrag(106, 100);
        check(await until(() => savedDrag()?.x === 309, 3000),
            'min-distance close: the closer release was not saved at a legal gap');

        // An away drag must save the same position the live drag showed; the
        // release path must not re-apply a different constraint.
        await setDragX(312);
        shell = desktop();
        drag = entries().find(entry => entry.widget.id === 'm-drag');
        check(shell._beginDrag(drag, 100, 100),
            'min-distance close: could not start the away release drag');
        shell._moveDrag(88, 100);
        check(drag.widget.x === 300,
            `min-distance close: away release drag x is ${drag.widget.x}, expected 300`);
        shell._finishDrag(88, 100);
        check(await until(() => savedDrag()?.x === 300, 3000),
            'min-distance close: the away release did not save the live position');
    } finally {
        fake.destroy();
        await restoreMainConfig(original);
    }
}

// A stack moves as a rigid group; every member, not just the leader, must
// keep 4 px from the third card. The drag starts on the follower and must map
// to the leader.
async function minDistanceStack() {
    const path = GLib.getenv('HELPER_MIN_DISTANCE_STACK_CONFIG');
    if (!check(Boolean(path), 'min-distance: no stack config path'))
        return;
    const original = readConfig();
    const fake = new FakeConfigurator();
    try {
        const fixture = await loadMinDistanceFixture(path);
        let shell = desktop();
        let area = Main.layoutManager.getWorkAreaForMonitor(0);
        const followerPlace = shell._stackPlacements.get('m-follow');
        if (!check(Boolean(followerPlace), 'min-distance stack: no follower placement'))
            return;
        // Put the third card 100 px below the follower, then reload so the
        // test geometry is exactly what the Shell draws.
        const thirdTop = followerPlace.y + followerPlace.height + 100;
        const thirdConfig = fixture.widgets.find(widget => widget.id === 'm-third');
        thirdConfig.anchor = 'top-left';
        thirdConfig.x = followerPlace.x - area.x;
        thirdConfig.y = thirdTop - area.y;
        writeFile(configPath, JSON.stringify(fixture));
        check(await until(() => {
            const third = entries().find(entry => entry.widget.id === 'm-third');
            if (!third?.monitor)
                return false;
            return Math.abs((third.monitor.y + third.cardY) - thirdTop) <= 1;
        }, 10000), 'min-distance stack: the third card was not placed');
        await settled();

        shell = desktop();
        area = Main.layoutManager.getWorkAreaForMonitor(0);
        const leader = entries().find(entry => entry.widget.id === 'm-lead');
        const follower = entries().find(entry => entry.widget.id === 'm-follow');
        const third = entries().find(entry => entry.widget.id === 'm-third');
        if (!check(Boolean(leader && follower && third), 'min-distance stack: fixtures missing'))
            return;
        const leaderPlace = shell._stackPlacements.get('m-lead');
        const followPlace = shell._stackPlacements.get('m-follow');
        check(await until(() => shell._editMode === true, 3000),
            'min-distance stack: the configurator did not enable edit mode');

        check(shell._beginDrag(follower, 100, 100), 'min-distance stack: could not start on the follower');
        check(shell._drag?.entry.widget.id === 'm-lead',
            `min-distance stack: the drag mapped to ${shell._drag?.entry.widget.id}`);
        const limit = thirdTop - 4 - (leaderPlace.height + 12) - followPlace.height;
        const dy = limit + 8 - shell._drag.cardY;
        shell._moveDrag(100, 100 + dy);

        check(leader.widget.x === 100,
            `min-distance stack: leader x moved to ${leader.widget.x}`);
        const movedLeader = shell._stackPlacements.get('m-lead');
        const movedFollower = shell._stackPlacements.get('m-follow');
        check(movedFollower.y === movedLeader.y + movedLeader.height + 12,
            `min-distance stack: follower ${movedFollower.y} is not below leader ` +
            `${movedLeader.y} + ${movedLeader.height} + 12`);
        const leaderRect = drawnRect(leader);
        const followerRect = drawnRect(follower);
        const thirdRect = drawnRect(third);
        const leaderClear = clearance(leaderRect, thirdRect);
        const followerClear = clearance(followerRect, thirdRect);
        check(leaderClear.clear,
            `min-distance stack: leader clearance ${JSON.stringify(leaderClear)}`);
        check(followerClear.clear,
            `min-distance stack: follower clearance ${JSON.stringify(followerClear)}`);
        check(followerClear.dy >= 4,
            `min-distance stack: follower vertical gap ${followerClear.dy} is under 4`);
        check(followerClear.dy === 4,
            `min-distance stack: follower gap is ${followerClear.dy}, expected exactly 4`);
        check(leaderClear.dy === 88,
            `min-distance stack: leader gap is ${leaderClear.dy}, expected 88`);
        check(leaderRect.y + leaderRect.height <= thirdRect.y,
            'min-distance stack: the leader crossed the third card');
        const inDrag = {anchor: leader.widget.anchor, x: leader.widget.x, y: leader.widget.y};
        check(inDrag.anchor === 'top-left' && inDrag.x === 100 && inDrag.y === 196,
            `min-distance stack: in-drag leader is ${JSON.stringify(inDrag)}, ` +
            'expected top-left (100,196)');

        // Mid-drag height change: the constraint must use the live height the
        // next layout draws, not the drag-start snapshot.
        const oldHeight = follower.height;
        follower.widget.options = {
            ...follower.widget.options,
            text: 'Minimum distance with a taller follower that wraps onto more lines.',
        };
        shell._scene.update(follower);
        check(follower.height > oldHeight,
            `min-distance stack: follower height did not grow (${oldHeight} -> ${follower.height})`);
        shell._moveDrag(100, 100 + dy);
        const refreshed = shell._drag.members.find(member => member.id === 'm-follow');
        check(Math.abs(refreshed.height - follower.height * shell._drag.scale) < 1e-9,
            `min-distance stack: member height ${refreshed.height} did not follow live ` +
            `height ${follower.height * shell._drag.scale}`);
        const grownFollowerRect = drawnRect(follower);
        const grownClear = clearance(grownFollowerRect, drawnRect(third));
        check(grownClear.clear,
            `min-distance stack: grown follower clearance ${JSON.stringify(grownClear)}`);
        const finalDrag = {
            anchor: leader.widget.anchor, x: leader.widget.x, y: leader.widget.y,
        };
        check(finalDrag.y <= inDrag.y,
            'min-distance stack: the taller follower did not push the leader up');

        shell._finishDrag(100, 100 + dy);
        const saved = await until(() => {
            const widget = readConfig()?.widgets?.find(item => item.id === 'm-lead');
            return widget?.anchor === finalDrag.anchor && widget.x === finalDrag.x &&
                widget.y === finalDrag.y;
        }, 3000);
        check(saved,
            `min-distance stack: saved leader placement differs from ${JSON.stringify(finalDrag)}`);
        const savedFollower = readConfig()?.widgets?.find(item => item.id === 'm-follow');
        check(savedFollower?.x === 100 && savedFollower?.y === 100,
            'min-distance stack: the follower config was written');
    } finally {
        fake.destroy();
        await restoreMainConfig(original);
    }
}

// A follower whose stored monitor differs from its leader renders on the
// leader's monitor, so it must be an obstacle there and not on its stored one.
async function minDistanceMixedMonitor() {
    if (EXPECTED_MONITORS !== 2)
        return;
    const path = GLib.getenv('HELPER_MIN_DISTANCE_MIXED_CONFIG');
    if (!check(Boolean(path), 'min-distance mixed: no config path'))
        return;
    const original = readConfig();
    const fake = new FakeConfigurator();
    try {
        const fixture = await loadMinDistanceFixture(path);
        let shell = desktop();
        const area0 = Main.layoutManager.getWorkAreaForMonitor(0);
        const area1 = Main.layoutManager.getWorkAreaForMonitor(1);
        const followPlace = shell._stackPlacements.get('o-follow');
        check(followPlace?.monitor === 0,
            `min-distance mixed: follower rendered on monitor ${followPlace?.monitor}`);
        if (!followPlace)
            return;
        // Align the moving card with the rendered follower, so only that
        // follower can stop it. The stored-monitor decoy is on monitor 1.
        const dragConfig = fixture.widgets.find(widget => widget.id === 'm-drag');
        dragConfig.y = followPlace.y - area0.y;
        writeFile(configPath, JSON.stringify(fixture));
        check(await until(() => {
            const drag = entries().find(entry => entry.widget.id === 'm-drag');
            if (!drag?.monitor)
                return false;
            return Math.abs((drag.monitor.y + drag.cardY) - followPlace.y) <= 1;
        }, 10000), 'min-distance mixed: the moving card was not aligned');
        await settled();

        shell = desktop();
        const drag = entries().find(entry => entry.widget.id === 'm-drag');
        if (!check(Boolean(drag), 'min-distance mixed: no moving card'))
            return;
        check(await until(() => shell._editMode === true, 3000),
            'min-distance mixed: the configurator did not enable edit mode');
        check(shell._beginDrag(drag, 100, 100), 'min-distance mixed: could not start the drag');
        const raw = shell._gravityRects(shell._drag);
        const drawn = shell._clearanceRects(shell._drag);
        const near = (rect, x, y) => Math.abs(rect[0] - x) < 0.01 && Math.abs(rect[1] - y) < 0.01;
        check(raw.some(rect => near(rect, followPlace.x, followPlace.y)),
            'min-distance mixed: the rendered follower is not a raw obstacle');
        const margin = 14 * shell._config.appearance.scale;
        const drawnFollow = {
            x: Math.round(followPlace.x - margin) + margin,
            y: Math.round(followPlace.y - margin) + margin,
        };
        check(drawn.some(rect => near(rect, drawnFollow.x, drawnFollow.y)),
            'min-distance mixed: the rendered follower is not a drawn obstacle');
        const decoyX = area1.x + 100;
        const decoyY = area1.y + 100;
        check(!raw.some(rect => near(rect, decoyX, decoyY)),
            'min-distance mixed: the monitor 1 decoy became an obstacle');
        check(!drawn.some(rect => near(rect, decoyX, decoyY)),
            'min-distance mixed: the monitor 1 decoy became a drawn obstacle');

        const dx = area0.x + 312 - shell._drag.cardX;
        shell._moveDrag(100 + dx, 100);
        check(drag.widget.x === 309,
            `min-distance mixed: the rendered follower did not stop the drag (x=${drag.widget.x})`);
        const gap = clearance(drawnRect(drag), drawnRect(entries().find(entry => entry.widget.id === 'o-follow')));
        check(gap.clear && gap.dx >= 4,
            `min-distance mixed: follower gap ${JSON.stringify(gap)}`);
        shell._finishDrag(100 + dx, 100);
        check(await until(() => {
            const widget = readConfig()?.widgets?.find(item => item.id === 'm-drag');
            return widget?.x === 309;
        }, 3000), 'min-distance mixed: the constrained drop was not saved');
    } finally {
        fake.destroy();
        await restoreMainConfig(original);
    }
}

async function minDistanceCoverage() {
    await minDistanceSingleCard();
    await minDistanceAlreadyClose();
    await minDistanceStack();
    await minDistanceMixedMonitor();
    steps.push('min-distance');
}

let started = false;

export default class Helper {
    enable() {
        if (started) // re-enabled by the Shell while it disables Widgetry
            return;
        started = true;
        log('loaded'); // run.sh: the Shell can load extensions here
        run().catch(error => {
            failures.push(`helper crashed: ${error}\n${error.stack}`);
        }).finally(() => {
            writeFile(GLib.build_filenamev([out, 'result.json']),
                JSON.stringify({ok: failures.length === 0, steps, failures}, null, 1));
            log(`done ok=${failures.length === 0}`);
            global.context.terminate();
        });
    }

    disable() {
    }
}
