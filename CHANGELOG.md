## 0.6.1 — 2026-08-06

- **Manifest declares `Software.MinVersion: "3.1.9"`** per Ulanzi admin guidance on the forum
  announcement thread. Studio's software versioning is 3.x internally (marketplace plugins ship
  `MinVersion` values like 3.0.11); the earlier launch failure came from the value `"5.0"`
  exceeding the running Studio version, not from the key itself. Replaces the non-standard
  `MinimumVersion` workaround. Verified locally: Studio launches the plugin with the new manifest.
- `pnpm check` script quoted so the space in `/Applications/Ulanzi Studio.app` no longer breaks it.

## 0.6.0 — 2026-08-04

- **Every press is now verified against the bulb's real state.** After on/off, brightness, colour,
  temperature or scene, the plugin reads the actual result back (WiZ: one side-effect-free getPilot;
  Tuya: the bulb's own push frames — never a query, which could blink). If the bulb acknowledged but
  did nothing, the command is re-sent once; if it still didn't take, the key alerts with
  *"did not confirm the command — it may need a power cycle"* instead of pretending it worked.
  Verification compares only what the bulb actually reported (a frame-derived snapshot), not the
  driver's optimistic state — otherwise every check would pass by construction.
- **Real outages are labelled OFFLINE with the fix on the key.** Unreachable ≥90 s escalates the small
  ⚠ badge to a full OFFLINE / *power-cycle?* key on all three actions. Pressing it explains what to
  do: one light out → *"unreachable since HH:MM — power-cycle it at the wall switch"*; every light
  out → *"looks like a Wi-Fi/router problem, check the router"*. Recovery is logged
  (*back online after Xs*) and the keys restore themselves.
- README: new "When a light stops responding" section, including the WiZ *Power loss recovery*
  app setting that stops a bulb switching itself on after an outage.

## 0.5.6 — unreleased

- **Half-open Tuya sockets are now destroyed for real.** 0.5.5 closed a failed connect with tuyapi's
  `disconnect()`, but that method is a no-op until the session handshake has completed — precisely the
  state of a connect that stalled mid-handshake. The TCP socket stayed ESTABLISHED, held the bulb's
  only session slot, and every connect from 12:37 onwards timed out: the overnight "Tuya not working".
  All teardown paths (failed connect, reset, destroy, discovery probes) now destroy the raw socket and
  clear tuyapi's timers, with a test that models the real no-op so it cannot regress unnoticed.
- **A bulb that turns itself on is logged.** The WiZ bulb came on twice overnight with zero deck
  writes — power-loss recovery after the 04:59 network blip, the app, or a schedule. The plugin cannot
  prevent that (set *Power loss recovery* in the WiZ app), but it now logs
  `turned on outside the deck (power restore, app, or schedule)` the moment it happens, so the next
  morning-mystery has a timestamped cause.

## 0.5.5 — unreleased

- **The real cause of the dead Tuya keys: a leaked socket.** A connect that timed out — or that failed
  part way through the 3.4 session handshake — was thrown away without closing tuyapi's socket. The
  bulb allows only a couple of local sessions, so the leaked one kept the slot and every later connect
  was refused. The driver then sat with no connection at all and no line in the log, which is why
  presses needed many tries, why they stopped again after a pause, and why the 0.5.4 session warm-up
  never ran (there was no session to warm). Failed connects now always close their socket.
- Connect failures are logged (throttled to once a minute per bulb) instead of being swallowed.

## 0.5.4 — unreleased

- **The handshake moved off the key press.** 0.5.3 renewed an expired Tuya session when a press needed
  it, which still cost that press 300–900 ms. The background tick now renews an idle session before it
  is used, so even the first press after a long pause is as quick as any other. It is a handshake only —
  no command reaches the bulb, so nothing flashes.

## 0.5.3 — unreleased

- **The first Tuya press after a pause works again.** Protocol 3.4 negotiates a session key at connect;
  the bulb expires it once the connection sits idle and then silently swallows commands while still
  answering heartbeats, so nothing noticed until a command failed to come back. The first press paid the
  full 5 s timeout and every press made during it was discarded — hence "press many times and eventually
  it works". Now a session idle for more than 25 s is re-handshaked before it is used, a command that
  vanishes fails after 1.5 s instead of 5 s, and the driver reconnects and retries it once by itself.
  Measured worst case: ~300 ms, one press.

## 0.5.2 — unreleased

- **Fixes the regression in 0.5.1, where Tuya keys stopped working entirely.** The new "one press at a
  time" guard waited on the write promise, and a tuyapi call that never settles kept it closed forever —
  every later press logged *"ignored, previous press still applying"* and did nothing. The guard now
  carries a 6 s deadline, so it can delay a press but never block one.
- **No device call can hang any more.** `isConnected()` reports the local socket's opinion and stays
  true on a session the bulb has already abandoned; `get()`/`set()` then wait forever. Connect, read and
  write are each bounded (5 s), a timed-out call drops the socket so the next one reconnects, and a
  press that fails now says so instead of leaving the key silent.
- A connected bulb whose heartbeat has been silent for 45 s is reconnected on the next tick.

## 0.5.1 — unreleased

- **Tuya keys no longer need several presses.** The presses were never lost: each one took up to
  ~1.5 s of encrypted round trips before the bulb visibly reacted, so a second press landed while the
  first was still being written, the two frame sequences interleaved, and the light ended up wherever
  the last frame left it. Three changes: a key acknowledges the press immediately (the icon shows the
  state it is about to reach), a second press for the same light is ignored while the first is still
  applying, and the write itself is faster — frame spacing 300 ms → 100 ms, no mode frame when the bulb
  is already in that mode, and no status query on the critical path (both drivers push state changes).
  A three-frame preset now takes ~200 ms instead of ~600 ms of pure waiting.

## 0.5.0 — unreleased

- **On/off is now readable at a glance.** A lit key tints its whole panel with the light's own colour,
  the bulb radiates, and an ON/OFF pill sits at the top so state never depends on reading a tint. An
  unlit bulb is a hollow outline on a flat dark panel. Brightness keys carry the same tint, so a row of
  keys reads as one lit (or dark) room, and the preset key — which toggles its light — shows the pill too.
- Brightness percentage moved clear of the progress ring it was printed on top of.

## 0.4.3 — unreleased

- **Tuya bulbs no longer flash at random.** The 10-second status poll queried the bulb, and when a bulb
  answered a query with `json obj data unvalid` / `data format error`, tuyapi silently retried it as a
  *write* (`set: null`) — a control frame some bulbs answer with a visible blink. Polling now only
  checks that the connection is alive; the persistent socket already pushes every state change.
- **Presets no longer flash when they switch a light on.** Colour, white temperature and scenes were
  sent after the power frame, so the bulb lit in its previous colour for the ~600 ms the remaining
  frames took. The power frame now goes last, so the light comes up already showing the preset.

## 0.4.2 — unreleased

- **A key whose light was deleted now says so.** Its target resolved to zero devices, so the press did
  nothing at all: no toast, no alert, no icon change. It now warns, marks the key *Missing*, and logs it.
- **"Already showing this — switching off"** is announced, so a preset key that finds the light already
  at that colour/temperature reads as intentional rather than broken.
- Diagnostics: key presses log at warning level (Studio's log file discards info lines), including the
  resolved preset and each device's resulting state, plus every Tuya frame sent and any status reply
  that could not be parsed.

## 0.4.1 — unreleased

- **Renaming a bulb in the Tuya app now updates its name here.** Name-preservation logic was keeping any
  existing name, so a cloud rename could never win. Names from the Tuya account are adopted on every
  sync; a name you set inside the plugin is tagged as yours and is never overwritten.

## 0.4.0 — unreleased

- **Tuya writes are sent as separate frames.** Colour, white temperature, scene and brightness used to
  put power + work_mode + value in one multi-DPS write; 3.4/3.5 bulbs often accept that at the socket
  and then apply none of it. Each part is now its own frame, in order.
- **Toggle can no longer get stuck.** A toggle key now reads the bulb itself instead of trusting the
  cache, unrecognised status replies mark the state *unknown* rather than *off* (previously every press
  re-sent "on" to an already-on bulb, which looked like a dead key), and a power write updates and
  publishes the state immediately.
- **Deleting a bulb in the Tuya app now removes it here.** Cloud import prunes devices that are no
  longer in your Tuya account — group memberships included — and *Scan network* re-checks the cloud so
  the list matches the phone app. An empty cloud reply never prunes anything.
- Every key press is logged with its target and per-device outcome, so a dead press explains itself.

## 0.3.5 — unreleased

- Bulbs that have never been seen on the LAN are re-hunted every 5 minutes instead of every minute, so
  a switched-off bulb no longer triggers a subnet sweep on every poll.

## 0.3.4 — unreleased

- **No more orphaned plugin processes.** When Ulanzi Studio quit, the plugin's Node process kept
  running with a dead websocket — invisible to the deck, yet still holding the Tuya bulb's single
  allowed local connection, so the freshly spawned instance could never reach it. The service now shuts
  itself down when the Studio socket closes.

## 0.3.3 — unreleased

- **Fixed a serious re-discovery bug: a bulb could be given another bulb's address.** The handshake
  probe treated a successful TCP connect as proof of identity, but any Tuya device accepts the socket —
  so an address-less bulb latched onto its sibling's IP. Identity now requires a successful *data read*
  (only the right key decrypts that device's payloads), and any address already owned by another device
  in the registry is excluded from the candidate list outright.

## 0.3.2 — unreleased

- **Discovery no longer sweeps useless subnets.** An interface with a self-assigned link-local address
  (169.254/16) was being scanned host by host — ~100 dead connection attempts per lookup. Link-local
  addresses and any subnet wider than a /22 are now skipped everywhere (scan, sweep, handshake probe).

## 0.3.1 — unreleased

- **Bulbs that only exist in the cloud are no longer silent failures.** A Tuya device imported by the
  wizard has a key but no LAN address until a scan finds it; pressing such a key used to fall through to
  tuyapi's `find()` and time out with a cryptic message. It now fails immediately with
  "… has not been found on your network yet — press Scan network", the target dropdown marks it
  *⚠ not on network*, and the Tuya panel explains it in place.
- **Handshake-based address lookup.** If a Tuya bulb broadcasts nothing (some networks filter it),
  re-discovery now scans for open port 6668 and proves identity with a real local handshake using the
  stored key, then saves the address it found.

## 0.3.0 — unreleased

- **Tuya scenes actually work.** `scene_data_v2` (dp 25) is a JSON structure — a bare scene id was
  silently ignored. Scenes are now built as `{scene_num, scene_units[]}` with the documented fields and
  ranges, and the inspector shows the eight real Tuya scenes when the target is a Tuya bulb (the WiZ
  1–32 list stays for WiZ).
- **Model-accurate DPS mapping.** The wizard now also pulls each device's specification from Tuya, so
  DP ids, brightness/temperature ranges, colour saturation scale and supported modes come from the
  model itself instead of a guessed product family. Legacy bulbs map to their own dp ids.
- **Colour keys no longer look broken.** A preset key only switches the light off when it is already
  showing that exact colour/temperature/scene; pressing a different preset always applies it.

## 0.2.0 — unreleased

- **Self-healing addresses.** When a bulb stops answering, the plugin re-discovers it by MAC (WiZ) or
  device id (Tuya), updates the stored address and retries the command — no more pressing *Scan network*
  after a DHCP change. Rate-limited to once per minute per device; the 10 s poll also recovers silent bulbs.
- **Registry hot-reload.** A long-running plugin now notices external edits to `registry.json`
  (CLI import, reinstall) instead of holding a stale copy until Studio restarts.
- **Colour / Scene keys toggle.** Lights off → turn on with the configured colour, temperature or scene;
  already on → turn off. One key instead of two. Optional (checkbox, on by default), and the key icon
  dims its swatch while the target is off.
- **Tuya setup wizard on every inspector**, not just on/off: a Tuya bulb can be the target of a
  brightness or colour key too. The panel is injected from one shared definition, and it opens itself
  with a red note naming the bulb whenever the selected target is a Tuya device with no local key yet.
- **Tuya setup wizard**: three guided steps, paste the cloud project's Access ID
  and Secret, and the plugin fetches every local key itself (signed Tuya API v2 calls, no Python, no
  tinytuya). Errors are translated into what to actually fix. Terminal equivalent: `pnpm cli cloud`.
  `devices.json` import remains as the advanced fallback.

## 0.1.0 — unreleased

First working plugin.

- Three actions: **Light** (toggle/on/off), **Brightness** (step, exact level, hold-to-ramp),
  **Colour / Scene** (RGB, white temperature, scene id).
- Every action targets a single bulb, a named group, or *All lights*.
- Shared device registry (`registry.json`) with groups; Tuya local keys imported from a tinytuya
  `devices.json` via the property inspector or `pnpm cli import`.
- Discovery across every local IPv4 interface: WiZ broadcast + unicast sweep (UDP 38899), passive Tuya
  broadcast decode (UDP 6666/6667), TCP 6668 fallback probe.
- WiZ driver over `dgram` with retries, plus `registration`/`syncPilot` push subscription (UDP 38900)
  so keys follow changes made from the phone app; 10 s poll as fallback.
- Tuya driver on tuyapi 7.7.1 (protocol 3.1–3.5), persistent socket, backoff reconnect, automatic
  DPS map detection (v2 and legacy bulbs).
- SVG key renderer: live colour, brightness, group counts, unreachable badge.
- CLI: `pnpm scan`, `pnpm cli list|import|schema`, `pnpm try`.
- Tests: end-to-end pass against a fake WiZ bulb + Tuya encoding unit checks (`pnpm test`).
- English and Spanish localization.

Not yet verified against real hardware — the bulbs were unreachable from this Mac while building
(Wi-Fi off, nothing on the Ethernet subnet).
