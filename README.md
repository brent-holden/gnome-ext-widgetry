# Widgetry

**Friendly, configurable desktop widgets for GNOME.**

Widgetry puts useful cards on your desktop, with a visual Settings window
instead of a configuration language. Add a widget, drag it where you want it,
and watch it move on the real desktop as you drag.

![Widgetry on a GNOME desktop, dark style](docs/desktop-dark.jpg)

## Install

Widgetry is a GNOME Shell extension for GNOME 46–51:

```bash
curl -fsSL https://brent-holden.github.io/gnome-ext-widgetry/install.sh | bash
```

On a first install, log out and back in once, then open **Settings** from the
Extensions app. The zip is also on the
[releases page](https://github.com/brent-holden/gnome-ext-widgetry/releases).

## Widgets

Over fifty widgets, plus community plugins. A few examples:

- **Weather**: current conditions and a three-day forecast from Open-Meteo or
  MET Norway.
- **System**: CPU, memory, and disk gauges with short history graphs.
- **Countdown**: upcoming dates such as trips and birthdays, kept entirely on
  this computer.

| Light style | Settings |
|---|---|
| ![Light style](docs/desktop-light.jpg) | ![Settings with draggable desktop preview](docs/settings.png) |

![More widgets](docs/more-widgets-dark.jpg)

## More

- [Data sources and privacy](docs/data-sources.md): where each widget gets its
  data and what leaves this computer.
- [Community plugins](plugins/README.md): add cards from a reviewed
  `manifest.json`.
- Configuration lives in `~/.config/widgetry/config.json`.

## License

MIT. See [LICENSE](LICENSE).
