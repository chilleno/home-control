# Home Control — project context for Claude

Ulanzi Stream Controller D200 plugin (macOS) controlling WiZ + Tuya Wi-Fi bulbs 100% over local
LAN. Public repo `chilleno/home-control`. Plugin lives in `com.homecontrol.lights.ulanziPlugin/`.

## Ground rules

- **pnpm only.** Studio's bundled node is v20 and cannot follow pnpm symlinks → installs use
  `--config.node-linker=hoisted`.
- **Author identity is the alias `chillenow`** (manifest, package.json, git user.name). The real
  name must never appear in tracked files — not even inside a grep pattern; the checker stores its
  name pattern base64-encoded for exactly that reason (history was rewritten once, 2026-08-04, to
  scrub it — don't make it necessary again). `scripts/check-sensitive.sh` blocks it (also LAN IPs,
  MACs, Tuya device ids, secret files) and runs as a pre-commit hook + inside the release build.
  Use RFC 5737 addresses (`192.0.2.x`) for test fixtures, never real LAN IPs.
- `registry.json` / `devices.json` / `ws-port.js` hold Tuya local keys — git-ignored, never commit.
  The live registry is only in the installed copy under
  `~/Library/Application Support/Ulanzi/UlanziDeck/Plugins/com.homecontrol.lights.ulanziPlugin/`
  (install.sh preserves it).
- Releases: semver. Bump `manifest.json` + `package.json`, date the `CHANGELOG.md` entry, commit,
  tag `vX.Y.Z`, `gh release create` with the artifact from `scripts/build-release.sh` (checks +
  tests + hoisted prod deps + zip → `dist/*.ulanziPlugin`, < 50 MB).

## Workflows

```sh
cd com.homecontrol.lights.ulanziPlugin
pnpm test                      # smoke (fake WiZ bulb) + tuya + cloud units — no hardware
pnpm check                     # syntax check with Studio's actual node runtime
../install.sh                  # deploy to Studio (rsync, keeps registry.json)
pkill -x UlanziDeck; sleep 3; open -a "Ulanzi Studio"   # restart Studio to reload JS
../scripts/build-release.sh    # store-ready .ulanziPlugin into dist/
```

Plugin log (Studio drops info-level — the plugin logs at **warn** on purpose):
`~/Library/Application Support/Ulanzi/UlanziDeck/logs/com.homecontrol.lights.log`

## Architecture (`plugin/`)

- `app.js` — $UD wiring, key dispatch, optimistic icons (`predictionFor`), BUSY deadline guard,
  offline press guard (≥90 s unreachable → power-cycle toast; all out → router hint)
- `state.js` — DeviceManager: driver lifecycle, polling, groups; `apply(target, fn, {expect})`
  verifies every command against the bulb's real state, retries once, then fails loudly;
  `stateMatches` tolerances: brightness ±5, kelvin ±200, rgb ±16
- `devices/wiz.js` — UDP 38899 + syncPilot push; verification via side-effect-free getPilot
- `devices/tuya.js` — tuyapi 7.7.1, protocol 3.4 sessions
- `icons.js` — 196×196 SVG keys; panel tint from bulb colour = at-a-glance state; OFFLINE overlay
- `property-inspector/` — PI pages; `pi.css` `.btn` must keep `width:auto` etc. because SDK
  `libs/css/uspi.css` forces every `<button>` to 124×32px (labels overflow otherwise)

## WiZ vs Tuya — brand differences that shaped the code

| | WiZ | Tuya |
|---|---|---|
| Transport | UDP 38899, plaintext JSON, stateless | TCP 6668, AES-encrypted, stateful session |
| Auth | none | per-device **local key** (only the Tuya cloud hands it out; changes on re-pair) |
| Discovery | responds to broadcast + unicast getPilot | passive broadcast listen (UDP 6666/6667) + TCP probe; id/key matched via cloud API |
| State push | `syncPilot` after registration (UDP 38900) | `data`/`dp-refresh` frames on the persistent socket (~300 ms after a write) |
| Safe state read | `getPilot` — side-effect-free, ~40 ms; used for verification | **no safe query** (tuyapi get can morph into SET → blink); verify from push frames only |
| Sessions | n/a | protocol 3.4 handshake; expires idle ~25 s; bulb swallows writes but still answers pings; **one local client slot** — close Smart Life app while testing |
| Command shape | one setPilot with everything | one frame per DPS, 100 ms gap, mode/value frames before power frame |
| Brightness | 10–100 (below 10 clamps) | 10–1000 device scale (spec-dependent, read from cloud spec) |
| After power loss | defaults to ON (app setting "Power loss recovery") | keeps last state |
| Failure mode after router blip | network stack zombies (ARP only) | same, plus half-open sockets if the driver isn't careful |

Phone apps look immune to LAN faults because they go through the vendor **cloud**; this plugin is
LAN-only by design — hence verify + retry + offline guidance instead of a cloud fallback.

## Hard-won gotchas (do not re-learn these)

- **tuyapi `get({schema:true})` can morph into a SET** on some replies → visible blink. Never
  query on poll/verify paths; Tuya verification uses the bulb's own push frames
  (`confirmedState`, frame-derived — optimistic state would always match by construction).
- **tuyapi `disconnect()` is a no-op while `_connected === false`** → half-open sockets leak and
  hold the bulb's only session slot. Always `#destroyDevice` (removeListeners + disconnect +
  clear ping timers + `client?.destroy()`).
- **Tuya 3.4 sessions expire when idle (~25 s)** and the bulb silently swallows writes while
  answering heartbeats → stale-session re-handshake before writes + retry-once on timeout.
- **DPS write order matters**: colour/temp/scene frames BEFORE the power frame, else off→on
  flashes the previous colour.
- **`Software.MinVersion` values compare against Studio's INTERNAL software version, which is 3.x**
  (marketplace plugins ship 3.0.11 etc.) even though the app markets itself as v5.x. Our old
  `MinVersion: "5.0"` failure was the value being too high, not the key. Per admin reply on forum
  thread 534, manifest ships `"Software": { "MinVersion": "3.1.9" }` (since v0.6.1, verified
  launching locally). `MinimumVersion` was our non-standard interim workaround — don't revert to it.
- WiZ bulbs default to ON after power loss (bulb-side setting, WiZ app → Power loss recovery);
  the plugin logs `turned on outside the deck` but cannot change it.
- Timeout timers must NOT be `unref`'d — an unref'd timer can fail to fire when it's the only
  pending work (the exact hung-call case it guards).
- After a router blip both bulb stacks can zombie (ARP answers, nothing else) — only a wall
  power-cycle fixes it; the OFFLINE key + toast guidance exists for this.

## Store + community status (as of 2026-08-06)

- **Official publishing guide** ("How to quickly publish your plugin in Ulanzi Studio"):
  <https://bbs.ulanzistudio.com/forum.php?mod=viewthread&tid=464> — folder structure, manifest
  fields, icon/cover/banner specs, pre-upload checklist, ugc.ulanzistudio.com flow.

- **Workshop submission: v0.6.1 in review.** Original v0.6.0 upload (submission id 49,
  2026-08-04) was edited in place on 2026-08-06 after admin feedback: new zip, version 0.6.1,
  update note about the MinVersion fix. 1:1 cover, 2 banners, 7 language listings (EN/ES/zh
  written, rest copied from EN), supported languages SC/EN/ES, devices D200/D200H/D200X,
  macOS both arches.
- **Forum announcement live:** <https://bbs.ulanzistudio.com/forum.php?mod=viewthread&tid=534>
  (board 插件分享 fid=10, account Chillenow via GitHub OAuth). Admin chxdon replied there with
  the correct `Software.MinVersion` declaration (see gotchas). Forum posts: 80-char title limit,
  CAPTCHA on submit for new members, editor defaults to WYSIWYG — `switchEditor(0)` before
  setting the textarea or the body is lost.
- **GitHub releases v0.6.0 + v0.6.1 published** with the `.ulanziPlugin` artifacts attached.
- Upload-form gotchas: the UGC uploader silently rejects `.ulanziPlugin` extension — rename the
  zip to `.zip` (it parses the manifest fine); **plugin covers are 1:1** (`store/cover-square.png`),
  the generic 2:1 cover guidance only applies to non-plugin works; every image goes through a
  crop dialog. `store/` keeps both covers + banners + `listing.md` (paste-ready EN/ES text).
- **UGC edit-review dialog gotchas** (ugc.ulanzistudio.com → Personal Center → edit pending work):
  - "Save review changes" only fires from a real (trusted) user click — automation clicks and
    JS-dispatched clicks close the dialog without any API request. Stage the form, then the
    user presses Save manually.
  - Values injected via native-setter + `input` event show in the DOM but never reach the Vue
    form state and get silently dropped on save. Only real typing / Playwright `fill()` sticks.
  - The dialog prefills every language's "Detailed introduction" with that language's *Summary*
    (server data is fine — display/model bug), and editing one tab can wipe another tab's
    detail back to the summary. After any edit session, re-check all 7 tabs before saving.
  - The 7 language *tab* buttons (`button.lang-tab`) and the 7 "Supported languages" *chips*
    (`button.chip`, section 4) share the same labels — target by class or you'll toggle
    the publish-scope chips instead of switching tabs.
- Roadmap in README: more device types (plugs, sensors, thermostats), more brands, Windows.
