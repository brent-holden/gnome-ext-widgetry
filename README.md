# Widgetry

**Friendly, configurable desktop widgets for Fedora and GNOME.**

Widgetry is a new take on the old Conky/gDesklets idea: useful information on
the desktop, but with a visual Settings window instead of a configuration
language. Add a widget, drag it where you want it on a live picture of your
desktop, and watch it move on the real desktop as you drag.

![Widgetry on a GNOME 51 desktop, dark style](docs/desktop-dark.jpg)

## Install

**Widgetry is a GNOME Shell extension** for GNOME 46–51. The easiest install is
one command:

```bash
curl -fsSL https://brent-holden.github.io/widgetry/install.sh | bash
```

It downloads the latest release zip, installs it for your user, and enables
it. No `sudo`, Flatpak, or package manager. If this is your first install,
log out and back in once when the installer finishes so GNOME Shell can load
it; then open **Settings** from the Extensions app.

Prefer to install by hand? Download
`widgetry@brent-holden.github.io.shell-extension.zip` from the
[latest GitHub release](https://github.com/brent-holden/widgetry/releases),
then run:

```bash
gnome-extensions install --force widgetry@brent-holden.github.io.shell-extension.zip
gnome-extensions enable widgetry@brent-holden.github.io
gnome-extensions prefs widgetry@brent-holden.github.io
```

On a first manual install, log out and back in before the `enable` and `prefs`
commands. An [extensions.gnome.org](https://extensions.gnome.org/) listing is
planned once the review is complete.

Requirements: GNOME 46–51. Some widgets use optional system tools: Network
Performance uses `ping` (iputils), Device Batteries uses UPower, and Updates
counts dnf, apt, or pacman updates plus Flatpak apps when those are installed.

## Upgrading from 0.9 or earlier

Version 1.0 is extension-only. The CLI, the Python editor, the RPM, DEB and
Arch packages, and the old Flatpak are retired. Settings no longer
exports/imports layout bundles or imports Conky configs. Remove the old
installation first:

- **Flatpak:**
  `curl -fsSL https://brent-holden.github.io/widgetry/install.sh | bash -s -- --uninstall`,
  or `flatpak uninstall --user io.github.brent_holden.Widgetry`.
- **Packages:** `sudo dnf remove widgetry`, `sudo apt remove widgetry`, or
  `sudo pacman -R widgetry`.
- **Checkout installs:** run `./install.sh --uninstall` from a v0.9.0
  checkout.

Then run the one-command installer above. Your configuration
(`~/.config/widgetry/config.json`), secrets and plugins are untouched. A
per-user extension install overrides a package's system-wide copy.

It is not a Conky skin or a port. It is a separate, smaller project with a
visual-first design.

## Why not just Conky?

Conky is far more flexible, and it remains the better choice if you want to
script arbitrary output. Widgetry aims to be better at the common case:

| | Conky | Widgetry |
|---|---|---|
| Setup | Write a Lua/text config, restart to test | Pick widgets from a catalog |
| Placement | Pixel offsets in a file | Drag on a live preview of your desktop |
| Looks out of the box | Plain text unless you find or write a theme | Frosted-glass cards, ring gauges, history sparklines, drawn weather icons, GNOME light/dark |
| Wayland/GNOME | Runs as a separate window; desktop placement varies by compositor | Drawn by GNOME Shell below your windows |
| Changes | Edit, save, reload | Apply instantly |

Every screenshot here comes from the real extension running headless (GNOME
Shell 51 for the desktop, GNOME's own preferences host for Settings), not a
mockup.

| Light style | Settings |
|---|---|
| ![Light style](docs/desktop-light.jpg) | ![Settings with draggable desktop preview](docs/settings.png) |

## What it can show

Fifty-five widgets, plus community plugins:

![Eleven more widgets on GNOME Shell 51](docs/more-widgets-dark.jpg)

**Time and place**

- Clock and date
- World clock: several cities with day/night markers and offsets
- Calendar: a month view with event markers, plus your upcoming events
- Sun & Moon: sunrise, sunset, daylight, and the moon phase, calculated offline
- Weather: current conditions, today's high and low, and a three-day forecast;
  choose Open-Meteo or MET Norway, and click the card for that provider's
  forecast (Windy or [yr.no](https://www.yr.no))
- Severe weather alerts: active US National Weather Service watches, warnings,
  and advisories for the chosen city, with severity, urgency, times, area, and
  safety instructions; optional notifications for new alerts
- Tides: NOAA high/low predictions for a coastal station, with the next high
  and low, rising/falling state, feet or meters, an explicit datum, and an
  optional 24-hour curve; times use the station's own standard/daylight clock
- Wind: current speed and gusts, a compass showing where the wind blows,
  the strongest wind and gusts in the next 24 hours, and an hourly forecast;
  click it for a live wind map on [Windy](https://www.windy.com)
- Rain radar: live rain and snow radar around your city over a city-lights or
  satellite map; click it to open the full radar map
- Air quality: the US or European AQI, particles, ozone, and (in Europe) pollen
- Stargazing: tonight's cloud cover, moonlight, and hours of darkness, as a score
- ISS & Aurora: how far away the space station is, and the Kp index with your
  chance of seeing aurora
- Next meeting: a countdown to your next calendar event, with progress while
  it runs
- Countdown: important dates with days/hours remaining, optional yearly repeat
  and links, and per-event notifications; one-shot events stay visible on
  their day, then archive
- Trash: collection days from weekly, every-other-week (anchored), or monthly
  rules, holiday/exception dates, and an optional local municipal ICS file;
  optional evening-before or morning-of notifications
- Transit departures: the next departures from an MBTA or TfL stop, or from
  stops in many countries through Transitous; Settings links to each
  operator's stop-ID lookup

**System**

- CPU usage, core count, and load average
- CPU cores: a bar for every core
- Memory use and availability
- GPU: load (clock speed on Intel), video memory, and temperature
- Top processes: the apps using the most CPU or memory, grouped by app
- Disk use for any folder or mount point
- Disk activity: read and write speed with a history graph
- Download and upload rates
- Network performance: latency, jitter, packet loss, and a quality rating
- Battery charge and status
- Device batteries: wireless mice, keyboards, headphones, and controllers
- Thermal-sensor temperature
- System uptime
- Updates: pending dnf and Flatpak updates
- Fedora release, host name, and kernel

**Personal**

- Now Playing: the song or video in any media app, with album art, progress,
  and previous/play-pause/next controls
- A note
- A Conky-style template with live system values
- Output from an approved command, with a time limit and bounded output
- An offline Linux/Fedora "Daily Discovery"
- Tasks: open tasks from a [todo.txt](http://todotxt.org) file, overdue and
  due-soon first (read-only)
- Backup status: when Déjà Dup (or any tool that touches a stamp file) last
  finished, with a warning when it's overdue
- Focus timer: a Pomodoro timer with Start/Pause, Skip and Reset buttons on
  the card, and a notification when a session ends
- Clipboard history: recently copied text; click an entry to copy it again
- Photo frame: pictures from a folder, changing on a schedule; click for the
  next one
- Community widget: a card from an installed plugin (see
  [Community widgets](#community-widgets))

**Online**

- Stocks: prices and the day's change for ticker symbols, indexes, and
  currency pairs (Yahoo Finance, possibly delayed)
- News feeds: the newest headlines across RSS and Atom feeds
- Server status: whether your sites respond, with response times
- Domains: registration expiry from public RDAP with a manual-date fallback,
  plus TLS certificate expiry, issuer, and subject for each configured
  host:port; warning thresholds, daily caching, click-through to the site or
  RDAP record, and opt-in expiry notifications
- Sports scores: live, upcoming, and final games for a league, optionally
  only your teams (ESPN's public scoreboard)

**Accounts and home services**

- Email: unread messages in an IMAP folder (counts only; nothing is downloaded)
- GitHub: unread notifications, with links to the pull request or issue
- Package tracker: where your parcels are and when they're due (Ship24)
- Home Assistant: the state of the sensors, lights, and switches you list
- Pi-hole: whether blocking is on, and today's queries and blocks (Pi-hole 6)
- Syncthing: sync progress for each folder and how many devices are
  connected
- Plex: who is watching on your Plex Media Server or Tautulli, with movie,
  episode, and music labels, user/player, play/pause, progress, and direct
  play, direct stream, or transcode; optional poster art and user-name hiding
- Jellyfin / Emby: the same read-only activity card for your Jellyfin or Emby
  server, using `/Sessions` and an `X-Emby-Token` header

Tokens and passwords for these are entered in Settings and stored in
`~/.local/state/widgetry/credentials.json` (readable only by you), never in
`config.json`. Each one is tied to the address it was entered for: change a
widget's server and the old secret is withheld rather than sent to the new
host. Removing a widget deletes its secrets.

Cards are frosted glass: the wallpaper behind each card shows through,
softly blurred, with rounded corners. Turn it off under **Appearance →
Frosted glass** for plain translucent cards. Cards have no outline by
default; while Settings is open, the desktop cards are outlined in your
accent color so you can see and drag them.

Gauges change color as they approach their limits (amber at 75%, red at 90%;
inverted for battery). CPU, memory, and network cards show the last minute of
history.

Cards you can act on take clicks on the desktop: rows open their page
(headlines, servers, pull requests, quotes, parcels), and cards like
Calendar, Updates, Backup Status and Tasks open the matching app or file.
Only `http(s)` and `file://` links and installed apps are opened. Cards
without anything to click let clicks through to the desktop. Rotating stacks
are the exception: they take clicks even when their cards have no links, so
they can be turned by hand. Click an empty part of the card for the next
widget, Shift+click for the previous one, or scroll over it; a click on a
link, button or row still does that action instead. Clicking the title of an
online card fetches its data again right away; when data has not been
refreshed for three refresh intervals (and at least 15 minutes), the title
gets an amber dot and "OUT OF DATE".

With **Save power** on (Appearance, the default), the desktop stops updating
while the session is idle for five minutes or while fullscreen windows cover
every display with cards, and on battery it refreshes and samples three times
less often. Clocks, the focus timer, templates and the next-meeting countdown
keep their pace, and focus-timer alerts always fire. Settings keeps
everything live while it is open.

Accessibility: every card has a screen-reader name describing what it shows.
**Ctrl+Alt+Tab → Desktop Widgets** moves keyboard focus onto the cards; Tab
or the arrow keys step through rows and buttons (a focus ring shows where),
Enter or Space activates, and Escape leaves. With High Contrast on, cards are
opaque with full-strength text and clear borders and are not frosted, on the
desktop and in Settings. With animations off (or Reduced Motion), stacks no
longer turn by themselves; each stack keeps showing its current card. Manual
turning still works: click the card, scroll over it, or focus it and press
PageUp/PageDown; Enter or Space on the "Show next widget in stack" target
also advances it.

Widgets support drag-to-place, per-display placement, corner anchoring,
margins, width, refresh interval, enable/disable, and type-specific options. Global appearance
settings include system/light/dark/transparent themes, accent color, scale,
and opacity.

## How it works

GNOME on Wayland does not allow an ordinary app window to pin itself below
other windows. Widgetry is therefore a single GNOME Shell extension,
`widgetry@brent-holden.github.io`: its Settings window writes
`~/.config/widgetry/config.json` atomically, and the extension reads that
file, watches it, and renders widgets in the desktop background layer.

There is no background daemon. Close Settings and the widgets keep running in
GNOME Shell.

## Settings

- **Add Widget** opens a gallery: widgets grouped by category, a search box
  (try "music", "ram" or "rain"), and up to four suggestions based on what
  this computer has — a calendar or music app, a battery, Syncthing, Déjà Dup,
  a `todo.txt` file or photos in Pictures. Suggestions look only at installed
  apps and local files. Click **+** to add a widget at once; the gallery
  previews each widget with your appearance settings (widgets that go online
  show their empty state until added).
- The top of the window is a live preview of your display, with your real
  wallpaper. **Drag any widget** to move it. On release it attaches to the
  nearest screen corner, so it stays in place if your resolution changes.
- While Settings is open, the widgets on the desktop itself are editable too:
  drag them directly, then drop them where you want. They snap to a 4-pixel
  grid, line up with nearby cards (guide lines show the alignment), stay at
  least 4 px away from other cards, and re-attach to the nearest corner.
  Closing Settings makes the desktop widgets click-through again.
- Select a widget to fine-tune its title, display, corner, margins, width,
  refresh interval, and options. Its **Appearance** group can override the
  accent color and opacity for that widget; by default it inherits the global
  Appearance settings.
- Transit departures has a **Find your stop ID** row under the Operator and
  Stop ID fields. It shows the selected operator's format and an example, and
  its **Open** button opens the operator's stop lookup in your browser:
  [MBTA stops](https://www.mbta.com/stops) (with the
  [V3 API docs](https://www.mbta.com/developers/v3-api)),
  [TfL StopPoint API](https://api.tfl.gov.uk/) (with
  [station information](https://tfl.gov.uk/travel-information/stations-stops-and-piers/)),
  or [Transitous](https://transitous.org/), where a place or stop name can be
  looked up. Changing Operator updates the link, example, and validation hint
  without clearing the stop you typed. Nothing is opened or requested until
  you click a button.
- The **Font** group overrides the typeface for one widget: choose any
  installed Pango family, or leave it on **Default**, and set the size from
  50% to 200% in 5% steps. A family that is not installed on this computer is
  kept as "(not installed)" rather than silently replaced; Pango falls back
  to a similar face until it is available. Font overrides are stored as the
  optional `font_family` and `font_scale` fields in `config.json`.
- **Size** picks a standard card width: Small (180), Medium (250) or Large
  (340). Setting the width by hand switches it back to Custom.
- Widgets that share a **Stack** name flow below the first member. Give the
  first member a **Rotate stack** interval (in seconds) and the stack shows
  one member at a time in that slot, advancing on the interval. Rotation
  pauses while Settings is open, so every member can be dragged. Turn a
  rotating stack by hand with a click (Shift+click backwards), the scroll
  wheel, or PageUp/PageDown while it has keyboard focus. Dragging any member
  moves the whole stack, and every member keeps the 4 px clearance from
  other cards.
- New widgets stack vertically in the nearest free spot, and changing a
  widget's corner moves it to a free spot there instead of overlapping. While
  dragging in the preview, a grid appears and cards snap to it. Cards also
  have alignment gravity: they snap to nearby cards' edges and centres, with
  guide lines, vertically first and then horizontally. The 4 px minimum
  applies only while dragging: existing layouts are not reflowed and
  resizing does not enforce it. A card that already starts closer than 4 px
  is not moved when the drag begins; the drag may keep that spacing or move
  away, but moving closer is resolved to a legal gap.
- The menu contains Starter, Minimal, and System layout presets and global
  appearance settings. **About Widgetry** is in the **Presets** group.
- Changes are saved immediately; there is no Apply button.
- If a text editor or another Settings window changes the JSON file, the open
  Settings window notices and reloads it instead of overwriting it with stale
  state. If the change lands just before one of your own edits is saved,
  Settings reloads and tells you that your last change was not saved.
- Settings takes a short lock while saving, so two Settings windows cannot
  overwrite each other's changes.

## Where the data comes from

Everything except weather, the city search, an optional internet ping, and
the online and account widgets below is read on this computer.

| Widget | Source | Leaves your computer? |
|---|---|---|
| Network Performance | One `ping` per refresh to your router (default), Cloudflare's `1.1.1.1`, or a host you choose | Only if you pick Internet or an outside host |
| Now Playing | MPRIS over D-Bus: Spotify, Firefox, Chromium, Rhythmbox, and other players | No. Only local (`file://`) album art is shown; remote art is never downloaded |
| Calendar | The event list GNOME Shell already keeps for its calendar menu (your Online Accounts calendars) | No |
| Updates | `dnf5 --cacheonly` (using the system cache kept current by `dnf-makecache.timer`) and `flatpak remote-ls --cached`, checked every 30 minutes | No. It never refreshes metadata, downloads, or installs |
| Device Batteries | UPower | No |
| Command | An approved local argument list, run without a shell | Whatever the approved command itself does |
| GPU | `/sys` for Intel and AMD, `nvidia-smi` for NVIDIA | No |
| Top Processes, CPU Cores, Disk Activity | `/proc` | No |
| Sun & Moon | Calculated from the chosen city's coordinates | Only the one-time city search |
| Weather | [Open-Meteo](https://open-meteo.com) (default) or [MET Norway](https://www.met.no/), your choice | The chosen city's coordinates and units, to the selected provider only |
| Severe Weather Alerts | [US National Weather Service](https://www.weather.gov/documentation/services-web-api) active alerts for the chosen point | The chosen city's coordinates (4 decimals), to api.weather.gov only. US and territories only |
| Tides | [NOAA CO-OPS](https://tidesandcurrents.noaa.gov/) high/low and hourly predictions for the configured station | The NOAA station ID, units, and datum, to api.tidesandcurrents.noaa.gov only. No key or account |
| Next Meeting | The same event list as Calendar | No |
| Countdown | The local events you enter in Settings | No |
| Trash | Local weekly/biweekly/monthly rules, exception dates, and an optional ICS file you choose | No. The ICS file is read from disk, never from a URL |
| Stocks | [Yahoo Finance](https://finance.yahoo.com)'s chart API | The ticker symbols you entered |
| News Feeds | Each feed address you entered | A request to each feed's site |
| Server Status | An HTTP request to each address you entered | A request to each address |
| Domains | Public [RDAP](https://rdap.org) for registration expiry and a direct TLS handshake to each configured host:port | The domain name to rdap.org, which redirects to the registry's own RDAP service; a TLS connection to the configured host. No registrar credentials; certificate details stay local |
| Air Quality | [Open-Meteo](https://open-meteo.com)'s air-quality API | The chosen city's coordinates |
| Rain Radar | [RainViewer](https://www.rainviewer.com)'s public radar tiles over [NASA GIBS](https://earthdata.nasa.gov/gibs) imagery. Map tiles are cached in `~/.cache/widgetry/tiles`; the composed picture in `~/.cache/widgetry/radar` | The map tiles around the chosen city (which reveal its area) |
| Stargazing | Open-Meteo's cloud-cover forecast; darkness and the moon are calculated locally | The chosen city's coordinates |
| Sports Scores | ESPN's public scoreboard for the league | Which league you follow |
| ISS & Aurora | [wheretheiss.at](https://wheretheiss.at) and NOAA's planetary Kp index | Nothing about you; distance is calculated locally |
| Transit Departures | The MBTA or TfL API, or [Transitous](https://transitous.org) | The stop ID you entered. The optional Settings lookup links open the operator's website only when you click them |
| Email | Your IMAP server, over TLS (`STATUS` only) | Your user name and password, to your server only |
| GitHub | The GitHub notifications API | Your token, to api.github.com only |
| Package Tracker | [Ship24](https://www.ship24.com)'s tracking API | Your API key and the tracking numbers |
| Home Assistant | Your Home Assistant's REST API | Your token, to your Home Assistant only |
| Pi-hole | Your Pi-hole's API | Your app password, to your Pi-hole only |
| Syncthing | Syncthing's REST API (the key is read from Syncthing's settings on this computer) | Nothing, for this computer; the API key for another device |
| Plex | Your Plex Media Server `/status/sessions`, or Tautulli's activity API | Your Plex token or Tautulli API key, to the configured server only. Plex uses the `X-Plex-Token` header; Tautulli requires `apikey` in the API query, which is redacted from diagnostics |
| Jellyfin / Emby | Your server's `/Sessions` API | Your Jellyfin/Emby API key, to the configured server only, in the `X-Emby-Token` header |
| Tasks | The todo.txt file you choose | No |
| Backup Status | Déjà Dup's settings, or a stamp file's change time | No |
| Focus Timer | Kept by the desktop in `$XDG_RUNTIME_DIR/widgetry/pomodoro.json` (gone at logout) so Settings can show it | No |
| Clipboard History | GNOME Shell's clipboard, kept in memory only while the card is on the desktop. Never written to disk; entries password managers mark secret are skipped | No |
| Photo Frame | The pictures in one folder (default: Pictures) | No |

Commands run without a shell, with a time limit and capped output. Hosts for
Network Performance are validated, so an entry such as `-oSomething` can never
be passed to `ping` as an option.

To show calendar events in the Settings preview, the extension saves the
upcoming event titles and times to `$XDG_RUNTIME_DIR/widgetry/calendar.json`
(normally `/run/user/<uid>/widgetry/`), readable only by you and cleared when
you log out. Released versions up to 0.3.1 used
`~/.cache/widgetry/calendar.json`; the extension now deletes that old copy.

Online widgets send only what the table lists, with the same generic
`Widgetry/<version> (+https://github.com/brent-holden/widgetry)` user agent as
weather. Each reply is capped at 2 MiB and parsed as data; nothing in it is
run. Requests are shared between cards with the same settings and made at most
once a minute (less often for forecasts, alerts, tides, and domains).

## Weather and privacy

Weather comes from the provider you choose in Settings:

- [Open-Meteo](https://open-meteo.com) (the default), free for non-commercial
  use and needing no account or API key. Its card opens a
  [Windy](https://www.windy.com) forecast map for the city.
- [MET Norway](https://www.met.no/)'s Locationforecast API, which is free and
  needs no key. Its card opens the [yr.no](https://www.yr.no) forecast for the
  city. MET Norway asks clients to identify themselves, so requests carry the
  `Widgetry/<version> (+https://github.com/brent-holden/widgetry)` user agent
  above; no personal email address is sent. MET Norway data is licensed
  [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).

City search, air quality, stargazing cloud cover, and Wind always use
Open-Meteo, even when the Weather card uses MET Norway.

- You choose the city by name in Widgetry. The name is sent once to
  Open-Meteo's geocoding service to find its coordinates.
- After that, only those coordinates and your unit choice are sent to the
  selected weather provider. Open-Meteo is asked at most once every 15
  minutes per city; MET Norway is never asked before the `Expires` time in its
  last response and uses `If-Modified-Since` so an unchanged forecast is not
  downloaded again. Widgetry never looks up your location from your IP
  address, and sends no identifiers beyond the user agent above.
- Results are cached in `~/.cache/widgetry/weather` (a private directory),
  shared by Settings and the desktop. The cache filename contains the rounded
  coordinates and units (for example `52.520_13.405_celsius.json`, with a
  provider suffix for MET Norway). This coordinate-bearing filename is the
  intentional compatibility exception to the hashed/fingerprinted cache names
  used by other online widgets, and it is why the directory is private. If
  you're offline, the card keeps showing the last reading and says how old it
  is.
- **Automatic** units follow your locale (Fahrenheit for US-style regions,
  Celsius elsewhere). C/POSIX or unknown locales use the explicit **Fallback
  for Automatic units** setting. That fallback itself defaults from your
  locale where it identifies a region (Fahrenheit for US-style regions,
  Celsius elsewhere), and you can change it.
- Clicking the Weather card opens the selected provider's forecast for the
  city's coordinates in your browser: Windy for Open-Meteo or yr.no for MET
  Norway. Clicking the Wind card opens Windy's wind map. Nothing is sent to
  either site until you click.

### Severe weather alerts (United States)

The Weather Alerts card uses the [National Weather Service API](https://www.weather.gov/documentation/services-web-api)
at `api.weather.gov`, which needs no API key. It covers the United States and
its territories; **it does not provide European or worldwide alerts**. The
selected city's coordinates (four decimal places) are sent to NWS with the
same project user agent as the other online widgets. Alert text and geometry
are never executed. Responses stay in memory; there is no coordinate-bearing
alert cache file.

NWS alerts are checked about every 15 minutes, and later when the response's
`Cache-Control`/`Expires` says the data is fresh for longer. HTTP 429/503
`Retry-After` is honored. Cancelled and expired alerts are removed, and
updates replace the alerts they reference. The card distinguishes no alerts,
being outside NWS coverage, offline mode, and provider errors. Clicking an
alert opens its official NWS alert record.

Desktop notifications are **off by default**. If you turn them on, choose a
severity threshold (moderate, severe, or extreme). The first successful check
only establishes a baseline, so alerts already active when the card starts do
not announce themselves. Later alerts are deduplicated by event, area, start
time, and notification eligibility; the small state file
`$XDG_STATE_HOME/widgetry/notifications.json` stores only opaque hashes and
timestamps, never alert text or coordinates.

**European follow-up decision:** [MeteoAlarm](https://www.meteoalarm.org/) was
evaluated as a possible second provider. Its legacy country Atom feeds need a
region-mapping and feed-parser design. The newer MeteoGate EDR API does offer
GeoJSON spatio-temporal queries, but it requires an API key and a separate
provider/authentication and terms design. MeteoAlarm support is therefore
deferred to a follow-up task; this release does not claim European coverage.

### NOAA tides

The Tides card uses [NOAA CO-OPS](https://tidesandcurrents.noaa.gov/) predictions
for a station you choose by ID. Settings links to NOAA's station map and shows
an example ID; no account or API key is needed. Enter a US coastal, Great Lakes,
or territorial station that offers tide predictions.

- **Units and datum** are explicit: feet or meters, and a choice of MLLW, MSL,
  MTL, MHW, MLW, NAVD88, or station datum. Heights are shown exactly in the
  selected datum; the default is MLLW.
- **Station time zone and DST** are handled from NOAA's own data. Prediction
  times are requested in local standard time (`lst`, which never includes
  DST) and compared with NOAA's `lst_ldt` product to detect whether the
  station actually applies daylight time. This avoids trusting the
  `observedst` metadata flag alone: some stations, including Pearl Harbor,
  report it while staying on standard time year-round. The card shows the
  next high and low with heights, the current rising/falling state when it
  can be derived, and an optional 24-hour curve.
- **Caching** is daily per station, units, and datum, so opening Settings or
  adding a second card does not repeatedly download the same predictions. The
  card keeps recomputing the next tide from the cached predictions as the day
  advances. A transient provider failure is retried after about five minutes;
  the card's manual refresh action always forces a new request. There is no
  coordinate-bearing tide cache: only the station ID is sent to NOAA.
- **Failures are distinct**: an unknown station, a station without predictions
  for the chosen datum, an empty response, offline mode, and provider errors
  each have their own state. Clicking the card opens the NOAA station page.

### Domain expiry and TLS health

The Domains card tracks registration expiry and the TLS certificate of each
configured `host:port`.

- **Registration expiry** comes from public [RDAP](https://rdap.org), which
  redirects to the registry's own RDAP service; no registrar account is used
  and no registrar page is scraped. Where a TLD or registrar does not publish
  an expiration event, enter a manual `expires` date (`YYYY-MM-DD`) in the
  domain's JSON line. RDAP is used when available, the manual date is the
  fallback, and the row says which source it is showing. An unsupported or
  missing record is "unknown"; a network/server failure is "lookup failed".
- **TLS health** is a direct, one-shot diagnostic connection to the configured
  host and port (443 unless set). It records the peer certificate's issuer,
  subject, fingerprint, and expiry, plus any validation errors. A certificate
  that fails normal verification is rejected and reported as data; the probe
  never disables verification globally and never makes an insecure fallback
  connection. No application request is sent over the probe.
- **Caching** is daily per domain and per TLS endpoint, so one failing
  registry or host does not blank another's last good data. Warning
  thresholds are configurable separately for registration and TLS. The
  registration row opens the RDAP record; the TLS row opens the site.
- **Notifications** are off by default. When enabled, an expiring or expired
  registration/certificate notifies once per threshold; the shared
  notification state contains only opaque hashes and timestamps, never domain
  details.

### Plex Now Playing

The Plex card shows active sessions from your own Plex Media Server or from
Tautulli. It is read-only: it never controls playback.

- **Source and sign-in.** Choose Plex or Tautulli and enter the server address.
  Plex uses `/status/sessions` and sends the token in the `X-Plex-Token`
  header; use a Plex account that can see the server's activity (normally the
  server owner/admin). Tautulli uses `cmd=activity` with the API key from
  Tautulli's Settings → Web Interface → API. The secret is stored in
  `~/.local/state/widgetry/credentials.json` (mode 0600), bound to the chosen
  source and exact server address, never in `config.json`, logs, cache names,
  or card data. Changing the source or address withholds the old secret rather
  than sending it to a different service. Tautulli requires `apikey` in the
  request query: it is on the wire, but diagnostics redact it and the cache
  identity contains only a fingerprint.
- **What it shows.** The session count and one row per session: movie title
  and year, `Series · SxxEyy · Episode`, or `Artist · Track · Album`; the
  user and player; Playing/Paused/Buffering; progress; and Direct play,
  Direct stream, or Transcode. "Nobody is watching" is distinct from an
  unreachable server, a rejected token/API key, and stale data. Turn off
  **Show user names** to keep names out of the card and its model.
- **Refresh and failures.** The refresh interval is clamped to 5-60 seconds
  (default 10 s) so a hand-edited config cannot turn it into a per-frame
  request. A title click refreshes immediately. A transient poll failure
  (unreachable server, offline, rate limit, or an unreadable reply) keeps the
  last good session list and marks it stale; the next successful poll replaces
  it. A rejected token/API key, a missing credential, or a blocked redirect is
  shown immediately instead. Data older than the normal stale window (three
  refresh intervals, at least 15 minutes) is marked out of date.
- **Posters and clicks.** Optional poster art is fetched from the configured
  server and cached in the private `$XDG_CACHE_HOME/widgetry/posters`
  directory. Plex is asked for a small 96 px transcode instead of the original
  artwork. Downloads that reach the HTTP layer's 2 MiB cap are rejected rather
  than cached as a truncated image. Filenames are SHA-256 hashes of provider,
  server, and thumbnail path, so no token appears in a path; the cache is
  bounded to 40 files and 32 MiB, and missing/pruned files are fetched again.
  Clicking the card or a session opens Plex Web's Activity view, or Tautulli's
  Home/Activity page, in your browser.
- **Live validation is still required.** The parsers and states are
  fixture-tested, but the release has not been exercised against a live Plex
  or Tautulli server from this environment. Validate your server URL,
  token/API-key permissions, session labels, posters, and click targets before
  relying on it; the Asana task stays open for that checklist.

### Jellyfin / Emby activity

The Jellyfin / Emby card reuses the Plex activity card and model. It is
read-only: it never controls playback.

- **Source and sign-in.** Choose Jellyfin or Emby and enter the server address.
  Both use `/Sessions` and send the API key in the `X-Emby-Token` header, so it
  is not in the request URL. Create the key in the server's API Keys settings
  (Jellyfin: Dashboard → Advanced → API Keys; Emby: Manage Emby Server → API
  Keys). The key is stored in `~/.local/state/widgetry/credentials.json`
  (mode 0600), bound to the selected source and exact server address, never in
  `config.json`, logs, cache names, or card data. Changing the source or
  address withholds the old key rather than sending it to a different service.
- **What it shows.** The session count and one row per session: movie title
  and year, `Series · SxxEyy · Episode`, or `Artist · Track · Album`; the user
  and player; Playing/Paused; progress from `PositionTicks`/`RunTimeTicks`;
  and Direct play, Direct stream, or Transcode from `PlayState.PlayMethod`
  (with `TranscodingInfo` as a fallback). "Nobody is watching" is distinct from
  an unreachable server, a rejected key, and stale data. Turn off **Show user
  names** to keep names out of the card and its model.
- **Refresh and failures.** The same 5-60 second clamp (default 10 s), stale
  last-good behavior, and immediate auth/redirect errors as the Plex card
  apply. A title click refreshes immediately.
- **Posters and clicks.** Optional poster art is fetched from the configured
  server's `/Items/<id>/Images/Primary` endpoint with the key in the
  `X-Emby-Token` header and cached under
  `$XDG_CACHE_HOME/widgetry/posters` with hashed names, bounded to 40 files
  and 32 MiB. Clicking the card or a session opens the Jellyfin web client
  (`#!/home`) or Emby web client (`#!/home.html`) in your browser.
- **Live validation is still required.** The parsers and states are
  fixture-tested against Jellyfin and Emby response shapes, but the release has
  not been exercised against a live Jellyfin or Emby server from this
  environment. Validate your server URL, API-key permissions, session labels,
  posters, and web-client links before relying on it; the Asana task stays open
  for that checklist.

### Local countdowns and collection schedules

Countdown and Trash are entirely local. Their events, rules, and exceptions
are stored in `config.json` as one JSON object per line; Settings shows the
format and marks invalid lines instead of saving them. If a hand-edited file
contains a malformed line, the card keeps the valid entries and shows a
warning row instead of silently presenting a partial schedule. No event,
schedule, or location data is sent anywhere.

- **Countdown** accepts a title, a real date, an optional 24-hour time
  (midnight when omitted), optional yearly repeat, an optional `http(s)` link,
  and a per-event `notify` flag. A one-shot event stays visible through its
  local day and then archives. Yearly events repeat on the same month/day;
  **Feb 29 events happen only in leap years** and are skipped in other years,
  not moved to Feb 28 or Mar 1. Remaining time is elapsed time, so a countdown
  across a DST change can show a 23- or 25-hour day. Notifications fire once
  when the event's time arrives, deduplicated per event and occurrence.
- **Trash** accepts weekly weekday rules, an every-other-week rule anchored to
  a date, and monthly days (a 31st is skipped in shorter months). Exception
  dates can skip a collection, replace its types, or add a make-up day. The
  optional municipal calendar is an ICS **file on disk**, never a URL. Single
  VEVENTs and yearly/monthly/weekly recurrence rules are expanded locally,
  including `BYMONTH`, negative `BYMONTHDAY` (for example `-1` for the last
  day), `WKST` week starts, `BYSETPOS`, and `BYMONTHDAY`+`BYDAY`
  intersections; `RDATE` additions (with their own time/zone) and `EXDATE`
  exclusions are honored. A `RECURRENCE-ID` override replaces the original
  occurrence (or removes it when cancelled), so a moved holiday does not
  appear on both dates. Unreasonable `INTERVAL` values and oversized `BYxxx`
  lists are treated as malformed instead of being expanded. Parsed events are
  cached in
  the private `~/.cache/widgetry/trash` directory under a hash of the file
  path, keyed by the file's size and modification time (including
  microseconds).
- **Collection notifications** are off by default. Choose evening-before,
  morning-of, or both; each trigger is deduplicated per collection date and
  type. The shared notification state file stores only opaque hashes and
  timestamps, never event titles or schedule details.

## Configuration

The default file is `$XDG_CONFIG_HOME/widgetry/config.json` (normally
`~/.config/widgetry/config.json`). Writes are atomic and the file is private
(`0600`). A malformed or newer configuration is never silently replaced. If
you make the file or its folder read-only, Settings treats the layout as
read-only and leaves the permissions as they are. If `config.json`
is a symbolic link (for example into a dotfiles repository), Widgetry
replaces the file it points to and keeps the link.

`WIDGETRY_CONFIG` overrides the file path; `WIDGETRY_CONFIG_DIR` overrides its
parent directory.

Widgets may carry optional `font_family` (1-100 printable characters) and
`font_scale` (0.5-2.0) fields. Both are omitted when unset, so existing
configurations stay unchanged; the Shell and Settings renderers both honour
them.

## Development and tests

Checks that need a real GNOME/Wayland session are listed in
[docs/manual-tests.md](docs/manual-tests.md).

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

## Community widgets

Plugins add cards without adding code. A plugin is a single `manifest.json`
that says where its data comes from (a JSON address, a file, or an approved
command) and how the card looks (a big value or a list of rows, filled from
templates).

Install one from Settings: **Community plugins → Install Plugin…**, choose
its `manifest.json`, review the source, hosts, files and commands, then
**Install and Review**. Settings records the file's SHA-256 in
`~/.local/state/widgetry/plugins.json`. Add **Community Widget** and pick the
plugin; its settings appear under Options. The
[manual install path](plugins/README.md#installing-manually) is still
documented.

Plugins are kept in `~/.local/share/widgetry/plugins/<id>/`. What they may do
is limited:

- They fetch only from the hosts they list, and settings can only fill parts
  of the address after the host. They read only the files they list.
- API 1 plugins cannot run commands, see passwords or tokens, or send anything
  but a plain GET request. API 2 command plugins run only after you approve
  their exact static argument list in Settings; changing the command requires
  a new approval.
- Your review is bound to the manifest's SHA-256 in
  `~/.local/state/widgetry/plugins.json`, so a manifest changed afterwards
  does nothing until you review it again. Removing a plugin leaves its cards
  showing "Plugin not installed".

Examples and how to write one are in [plugins/](plugins/README.md).

## Limitations and safety

- Widgetry is a GNOME Shell extension; a plain Wayland window cannot provide
  the same behavior reliably.
- Command widgets run only after you approve the exact argument list. They
  never use a shell, and their approval is kept outside `config.json` so a
  config edit cannot approve itself.
- Frosted glass blurs the wallpaper, not whatever else is on the desktop (for
  example, desktop-icon extensions). Time-based slideshow wallpapers (`.xml`)
  use the current frame, and "Stretched" wallpapers use separate horizontal
  and vertical scaling.
- The Calendar widget reads GNOME Shell's own calendar list. If you browse to
  another month in GNOME's calendar menu, the widget follows that month until
  the menu resets.
- On Intel graphics, the GPU gauge shows clock speed relative to the maximum,
  because the i915 driver does not report a busy percentage. A powered-down AMD
  graphics card shows "Asleep" instead of being woken up to read it.
- Top Processes sums memory across an app's processes, so shared memory is
  counted more than once, as in most process lists.
- Weather, Wind, Weather Alerts, Tides, and Domains need a network connection.
  Weather depends on the selected provider (Open-Meteo or MET Norway); Wind,
  air quality, and stargazing cloud cover depend on Open-Meteo being
  available. Weather Alerts uses NWS and is limited to the US and its
  territories; MeteoAlarm/European coverage is a separate follow-up. Tides
  uses NOAA CO-OPS and needs a valid station that offers predictions. Domains
  needs public RDAP for registration expiry (or a manual date) and a direct
  TLS connection to each configured host:port; an unreachable endpoint is a
  lookup failure, not a silently accepted certificate. The city search returns
  the service's best matches; pick the right one from the list when names are
  ambiguous.
- The Settings preview follows the real work area published by the extension,
  including hidden or moved panels. Without the extension it falls back to a
  standard top bar.
- Network rates skip loopback, VPN tunnels, and common container/VM
  interfaces so virtual links do not double-count physical traffic. Disk usage
  uses the path you configure.
- The daily-fact widget is offline and deterministic; it does not fetch web
  content or track you.
- Countdown and Trash are offline. A Trash ICS file is read from disk only;
  Widgetry does not subscribe to a calendar URL or refresh it over the network.
- Widgetry runs inside GNOME Shell, so it shares the desktop's main loop.
  Files are read in the background, and only for widgets that are on the
  desktop. Card repaints are coalesced and spread over idle callbacks, so
  opening the editor, adding a widget, or updating the wallpaper backdrop does
  not freeze the Shell. Reading statistics for the starter layout (clock, CPU, memory) costs
  about 0.15 ms of main-loop time per second, measured on a ThinkPad P1 Gen 8;
  0.3.1 took about 7 ms. Drawing the cards costs more, and the cost grows with
  the number of widgets.
- Clipboard History is never shown in the Settings preview, and card buttons
  work on the desktop only.
- Pi-hole support needs Pi-hole 6 or newer. Ship24's free plan tracks a
  limited number of parcels a month, so the tracker checks at most every 30
  minutes (hourly by default).
- Widgetry does not claim feature parity with Conky or macOS widgets.

## Roadmap

- Publish on [extensions.gnome.org](https://extensions.gnome.org/) once the
  review is complete.
- Polish and broader widget coverage.

## License

MIT. See [LICENSE](LICENSE).