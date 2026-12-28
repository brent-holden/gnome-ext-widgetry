# Data sources and privacy

This page describes where Widgetry widgets get their data, what leaves this computer, and the privacy behavior of the weather, alerts, tides, domains, and local-countdown features.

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
`Widgetry/<version> (+https://github.com/brent-holden/gnome-ext-widgetry)` user agent as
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
  `Widgetry/<version> (+https://github.com/brent-holden/gnome-ext-widgetry)` user agent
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
