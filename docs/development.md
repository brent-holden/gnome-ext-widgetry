# Development and tests

Checks that need a real GNOME/Wayland session are listed in
[manual-tests.md](manual-tests.md).

```bash
gjs -m tests/js/runner.js        # extension unit tests
./tests/headless.sh              # private Xvfb + D-Bus: runner, smokes, zip, Settings
./tests/shell/run.sh             # the extension in a private headless GNOME Shell
WIDGETRY_HARNESS_MONITORS=2 ./tests/shell/run.sh   # two virtual monitors
./tests/ci-ubuntu.sh             # Ubuntu 24.04 / GNOME 46, run via podman
./scripts/verify.sh              # all of the above plus syntax checks
./scripts/make-zip.sh            # extension zip in dist/
```

To install a development build:

```bash
./scripts/make-zip.sh && gnome-extensions install --force dist/widgetry@brent-holden.github.io.shell-extension.zip
```

The test suite covers the schema and failure cases, atomic persistence,
`/proc` and `/sys` parsers with fake roots, metadata, and JavaScript syntax.
The extension has its own tests:

- **GJS unit tests** (`tests/js/`, a small dependency-free runner): config
  normalization, the import boundaries between `lib/` and `shell/`, statistics
  sampling against an in-memory `/proc` and `/sys`, subprocess cleanup on
  cancel and `disable()`, and the asynchronous file helpers.
- **Frozen reference fixtures** (`tests/fixtures/`, read by
  `tests/js/golden.test.js` and `tests/js/config_corpus.test.js`): golden view
  models for every widget type and its empty, error and data states, plus the
  strict config validator's corpus. They are frozen reference outputs and are
  never regenerated; the extension must keep matching them.
- **Settings window** (`tests/prefs/host-env.sh`, run by `tests/headless.sh`):
  loads GNOME Shell's own preferences host code and opens the extension's
  Settings in it under a private X server, then drives the real controls:
  the canvas drag, every form, the city search (with a fake service), About,
  presets, an outside edit, a read-only file, the "widgets are off" banner
  and closing the window. It also checks that those actions add no GLib
  sources or signal handlers. Where the system allows it, it runs in a
  network namespace with no network access at all.
- **GNOME 46** (`tests/ci-ubuntu.sh`, run in an Ubuntu 24.04 container): the
  GJS unit tests, the renderer and the Settings smoke test on gjs 1.80,
  GTK 4.14 and libadwaita 1.5, through GNOME 46's own preferences host.
- **Writers** (`tests/js/store.test.js`): the lock-and-replay writer against
  real files on disk and tmpfs.
- **Headless GNOME Shell** (`tests/shell/run.sh`): installs the extension zip
  into a temporary home, starts `gnome-shell --headless` on private D-Bus
  buses, and checks every widget type, moving a widget without rebuilding it,
  `disable()` cleanup, re-enabling and opening Settings through GNOME Shell
  (inside the private test environment). It fails on any JavaScript error or
  unhandled promise rejection in the Shell log, and if any callback takes
  over 16 ms during a 10-second steady-state window (start-up, rebuilds and
  re-enabling are reported but not held to that limit). CI runs it too, and
  reports a warning instead of a failure only if GNOME Shell cannot start in
  the container at all.

The extension's sources are split into `gnome-extension/lib/` (shared code
with no GNOME Shell imports) and `gnome-extension/shell/` (the parts that
need GNOME Shell). `scripts/extension-files.txt` lists every file the
extension ships; `scripts/make-zip.sh` packs exactly that list, so a new file
must be added there. `tests/js/metadata.test.js` checks that the manifest
matches `gnome-extension/` exactly.
