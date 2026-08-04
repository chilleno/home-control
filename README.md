# Home Control Lights — Ulanzi D200 plugin

<p align="center">
  <img src="store/cover-square.png" alt="Home Control Lights" width="420">
</p>

[![Release](https://img.shields.io/github/v/release/chilleno/home-control?include_prereleases&label=release)](https://github.com/chilleno/home-control/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

Control WiZ and Tuya Wi-Fi bulbs from an Ulanzi Stream Controller D200 on macOS, entirely over the
local network. No phone app, no cloud round trip — works even when the internet is down.

![Home Control Lights](store/banner-01.png)

- **Light** — toggle / on / off for a bulb, a group, or all lights. The key shows the live state and colour.
- **Brightness** — step up/down, set an exact level, or hold the key to ramp.
- **Colour / Scene** — apply an RGB colour, a white temperature, or a scene.

Every action targets a single bulb, a named group, or *All lights*. Devices are configured once in a
shared registry, not per key.

## Requirements

- Ulanzi Studio (its bundled Node is v20; the plugin targets that runtime)
- pnpm — the only supported package manager here
- The Mac and the bulbs on the **same L2 network** (see *Network* below)
- Python + tinytuya once, offline, to extract Tuya local keys

## Install from a release

Grab the latest `.ulanziPlugin` file from the
[releases page](https://github.com/chilleno/home-control/releases) and double-click it — Ulanzi
Studio installs it. Then follow *Tuya local keys* below if you have Tuya bulbs.

## Quick start (from source)

```sh
cd com.homecontrol.lights.ulanziPlugin
pnpm install
pnpm scan            # find bulbs on every local interface
pnpm scan --save     # ...and add them to the registry
pnpm test            # driver + encoding checks against a fake bulb (no hardware)
```

Then install into Studio and restart it:

```sh
./install.sh
osascript -e 'tell application "Ulanzi Studio" to quit'; sleep 4; open -a "Ulanzi Studio"
```

## Tuya local keys (one time)

Tuya's local protocol is encrypted; each device has a secret key that only the Tuya cloud will hand out.
The plugin fetches those keys for you — no Python, no terminal.

Open any Light key's settings → **Tuya setup**:

1. **Create a free Tuya developer project** — the panel's button opens <https://iot.tuya.com/>.
   Cloud → Development → Create Cloud Project, same data centre as your phone app, and enable the
   *Device Management* + *Authorization* APIs.
2. **Link your phone app account** — project → Devices → Link App Account → Add App Account, then scan
   the QR code from Smart Life / Tuya Smart (Me → scan icon).
3. **Paste the Access ID and Access Secret**, pick the data centre, press **Get my Tuya keys**. The
   plugin calls Tuya's API itself, stores each device's local key, and matches them to the bulbs already
   found on your network.

Terminal equivalent, if you prefer: `pnpm cli cloud <region> <accessId> <accessSecret>`
(regions: `eu`, `eu-west`, `us`, `us-east`, `cn`, `in`).

Advanced fallback — if you already use tinytuya: `python -m tinytuya wizard` then **Import devices.json**
in the same panel, or `pnpm cli import /path/to/devices.json`.

Notes:
- The local key changes whenever a device is removed and re-paired in the app — press **Get my Tuya keys** again.
- Credentials and keys live only in `registry.json` on this Mac (git-ignored, mode 0600).
- Close the Tuya/Smart Life phone app while testing; some bulbs accept only one local client.
- `devices.json` and `registry.json` are git-ignored. Treat local keys as secrets.

## Network

The scanner sweeps **every** local IPv4 interface — broadcast *and* a unicast sweep of each subnet for
WiZ (UDP 38899), plus a passive listen for Tuya broadcasts (UDP 6666/6667) and a TCP 6668 fallback probe.

If nothing is found:

1. Check the bulbs have power. A WiZ bulb answers even when the light is off; a bulb cut at the wall does not.
2. Check the Mac can reach the bulbs' subnet. Wi-Fi from a second router is a different network — the
   simplest fix is to join Wi-Fi (`en0`) to the bulbs' SSID and leave Ethernet for internet. The scan
   covers both interfaces, so nothing else needs changing.
3. Check the router isn't isolating clients (AP isolation / IoT VLAN); that blocks all local control.

## When a light stops responding

Every key press is verified: the plugin reads the bulb's real state back, re-sends the command once
if it didn't take, and alerts if it still didn't. A short blip shows a small **⚠** badge; a bulb
unreachable for more than ~90 s switches its keys to **OFFLINE / power-cycle?** and a press explains
the fix instead of failing silently.

- **One light OFFLINE** → its network stack is hung (this can happen after a router reboot or power
  blip even if the wall switch was never touched). Cut its wall power for 10 s and restore it — the
  plugin reconnects on its own, even if the bulb comes back with a new IP.
- **All lights OFFLINE** → the problem is the Wi-Fi/router, not the bulbs. Check the router.
- **A light turns itself on** → that is the bulb, not the deck: power-loss recovery after an outage,
  a phone-app schedule, or a rhythm. The log records `turned on outside the deck` with a timestamp.
  For WiZ, set **Settings → Power loss recovery → last state** in the WiZ app so an outage doesn't
  switch the lamp on at night; check the app's Schedules/Rhythms are empty. (This is a bulb setting —
  the plugin cannot change it locally.)

## CLI

```sh
pnpm scan [--save] [--json]        # discovery + network diagnosis
pnpm cli list                      # show the registry
pnpm cli cloud <region> <id> <secret>   # fetch Tuya local keys from your cloud project
pnpm cli import <devices.json>     # merge tinytuya keys
pnpm try <target> on|off|toggle|state|bri 60|temp 3000|rgb 255,0,128|scene 12
pnpm cli schema <tuyaDeviceId>     # dump a bulb's raw DPS frame
```

`<target>` is a device id from `pnpm cli list`, `all`, or a `group:…` id.

## How it works

| File | Role |
|---|---|
| `plugin/app.js` | main service: `$UD` wiring, key dispatch, hold-to-ramp, property-inspector messages |
| `plugin/discovery.js` | WiZ + Tuya LAN discovery across all interfaces |
| `plugin/devices/wiz.js` | UDP 38899 driver + `syncPilot` push subscription (UDP 38900) |
| `plugin/devices/tuya.js` | tuyapi driver, protocol 3.1–3.5, persistent socket, DPS mapping |
| `plugin/registry.js` | shared device/group store (`registry.json`) |
| `plugin/state.js` | driver lifecycle, state cache, polling, group aggregation |
| `plugin/icons.js` | SVG key renderer (196×196) |

Key icons update from bulb state, including changes made from the phone apps: WiZ bulbs are registered
as subscribers and push `syncPilot`; Tuya bulbs report over their persistent connection. A 10 s poll
covers whatever push misses.

## Development

- Edit here, deploy with `./install.sh`, restart Studio for JS changes.
- Syntax-check against the runtime that actually runs the plugin:
  `"/Applications/Ulanzi Studio.app/Contents/MacOS/NodeJS/node" --check plugin/app.js`
- `pnpm test` runs an end-to-end pass against a fake WiZ bulb plus the Tuya encoding unit checks.
- Debug in Studio: launch with `--log --nodeRemoteDebug`, attach via `chrome://inspect`.
- `scripts/build-release.sh` packages the store-ready `.ulanziPlugin` into `dist/` (runs tests and
  a sensitive-data check first).
- `scripts/check-sensitive.sh` blocks LAN IPs, MAC addresses, device ids and secret files from ever
  being committed; it also runs as a pre-commit hook.

## Versioning & releases

[Semantic versioning](https://semver.org): patch = fixes, minor = features, major = breaking.
Each release bumps `manifest.json` + `package.json`, gets a [CHANGELOG](CHANGELOG.md) entry, an
annotated `vX.Y.Z` tag, and a GitHub release with the built `.ulanziPlugin` attached.

## Roadmap (WIP)

This project is a work in progress — lights are just the start. Planned:

- [ ] More device types: smart plugs, sensors, thermostats
- [ ] More bulb brands beyond WiZ and Tuya
- [ ] Publication on the Ulanzi plugin store
- [ ] Windows support

Ideas and issues welcome — [open one](https://github.com/chilleno/home-control/issues).
