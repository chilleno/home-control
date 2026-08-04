// Unit checks for the Tuya encoding/decoding layer — no device or network needed.
//   node test/tuya.test.js  (also run by `pnpm test`)

import { TuyaLight, encodeColour, decodeColour, encodeScene, decodeScene, TUYA_SCENES } from '../plugin/devices/tuya.js';

let failures = 0;
function check(name, condition, detail = '') {
  const ok = Boolean(condition);
  if (!ok) failures++;
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  return ok;
}

const near = (a, b, tol = 6) => Math.abs(a - b) <= tol;

// --- colour round trips ----------------------------------------------------
for (const rgb of [
  { r: 255, g: 0, b: 0 },
  { r: 0, g: 255, b: 0 },
  { r: 40, g: 90, b: 200 },
  { r: 255, g: 180, b: 107 },
]) {
  // no explicit brightness → value comes from the colour, so this must round trip
  const encoded = encodeColour(rgb, null, false);
  const back = decodeColour(encoded, false);
  check(
    `modern colour round trip ${JSON.stringify(rgb)}`,
    back && near(back.r, rgb.r) && near(back.g, rgb.g) && near(back.b, rgb.b),
    `${encoded} -> ${JSON.stringify(back)}`
  );
}

check('explicit brightness overrides the colour value', (() => {
  const dark = decodeColour(encodeColour({ r: 40, g: 90, b: 200 }, 100, false), false);
  return dark && dark.b === 255;
})(), 'brightness 100 on a dark blue = full-output blue');

check('explicit low brightness dims the colour', (() => {
  const dim = decodeColour(encodeColour({ r: 255, g: 0, b: 0 }, 20, false), false);
  return dim && dim.r > 40 && dim.r < 70 && dim.g === 0;
})());

check('modern colour payload is 12 hex chars', /^[0-9a-f]{12}$/.test(encodeColour({ r: 255, g: 0, b: 0 }, 100, false)));
check('legacy colour payload is 14 hex chars', /^[0-9a-f]{14}$/.test(encodeColour({ r: 255, g: 0, b: 0 }, 100, true)));
check('legacy colour decodes its rgb prefix', (() => {
  const back = decodeColour(encodeColour({ r: 18, g: 200, b: 77 }, 100, true), true);
  return back && back.r === 18 && back.g === 200 && back.b === 77;
})());

// --- DPS frame mapping -----------------------------------------------------
const modern = new TuyaLight({ id: 'tuya:test', kind: 'tuya', devId: 'x', localKey: 'y', ip: '127.0.0.1' });
let state = modern.ingest({ 20: true, 21: 'white', 22: 1000, 23: 1000 });
check('modern: detects the v2 DPS map', modern.dps.power === '20' && modern.legacy === false);
check('modern: full brightness reads as 100%', state.brightness === 100, JSON.stringify(state));
check('modern: max temp reads as 6500K', state.kelvin === 6500, String(state.kelvin));

state = modern.ingest({ 22: 10, 23: 0 });
check('modern: min brightness reads as 10%', state.brightness === 10, String(state.brightness));
check('modern: min temp reads as 2700K', state.kelvin === 2700, String(state.kelvin));

state = modern.ingest({ 21: 'colour', 24: encodeColour({ r: 255, g: 0, b: 0 }, 100, false) });
check('modern: colour mode exposes rgb and drops kelvin', state.rgb && state.rgb.r === 255 && state.kelvin === null, JSON.stringify(state.rgb));

const legacy = new TuyaLight({ id: 'tuya:legacy', kind: 'tuya', devId: 'x', localKey: 'y', ip: '127.0.0.1' });
state = legacy.ingest({ 1: true, 2: 'white', 3: 255, 4: 0 });
check('legacy: detects the v1 DPS map', legacy.dps.power === '1' && legacy.legacy === true);
check('legacy: full brightness reads as 100%', state.brightness === 100, String(state.brightness));
check('legacy: min temp reads as 2700K', state.kelvin === 2700, String(state.kelvin));

// --- scenes (dp 25 is JSON, not a number) ----------------------------------
const scene = JSON.parse(encodeScene(6));
check('scene payload carries the scene number', scene.scene_num === 6, encodeScene(6).slice(0, 40) + '…');
check('scene payload carries its units', Array.isArray(scene.scene_units) && scene.scene_units.length === 3);
check('scene units use the documented fields', (() => {
  const u = scene.scene_units[0];
  return ['unit_change_mode', 'unit_switch_duration', 'unit_gradient_duration', 'bright', 'temperature', 'h', 's', 'v']
    .every((k) => k in u);
})(), JSON.stringify(scene.scene_units[0]));
check('scene values stay inside the spec ranges', scene.scene_units.every((u) =>
  u.h >= 0 && u.h <= 360 && u.s >= 0 && u.s <= 1000 && u.v >= 0 && u.v <= 1000 && u.bright >= 0 && u.bright <= 1000));
check('scene ids round trip', decodeScene(encodeScene(3)) === 3);
check('out-of-range scene ids clamp to the 8 Tuya scenes', decodeScene(encodeScene(99)) === TUYA_SCENES.length);
check('a bare number is still readable', decodeScene(4) === 4);
check('garbage decodes to null instead of throwing', decodeScene('not json') === null);

// --- colour scale from the device specification ----------------------------
const scaled = new TuyaLight({
  id: 'tuya:scaled', kind: 'tuya', devId: 'x', localKey: 'y', ip: '127.0.0.1',
  dps: { power: '20', mode: '21', bright: '22', temp: '23', colour: '24', scene: '25' },
  dpsLegacy: false,
  spec: { bright: [10, 1000], temp: [0, 1000], colour: { sMax: 255, vMax: 255 } },
});
check('spec ranges win over the defaults', scaled.ranges.bright[1] === 1000 && scaled.colourScale.sMax === 255);
check('colour encodes against the model scale', (() => {
  const hexValue = encodeColour({ r: 255, g: 0, b: 0 }, 100, false, scaled.colourScale);
  return hexValue.slice(4, 8) === '00ff' && hexValue.slice(8, 12) === '00ff';
})(), encodeColour({ r: 255, g: 0, b: 0 }, 100, false, scaled.colourScale));
check('scaled colour still round trips', (() => {
  const back = decodeColour(encodeColour({ r: 0, g: 128, b: 255 }, null, false, scaled.colourScale), false, scaled.colourScale);
  return back && near(back.b, 255, 8) && near(back.g, 128, 8);
})());

// --- write order (the preset flash) ----------------------------------------
// A bulb that is off must receive colour/temp/scene BEFORE the power frame, otherwise it
// lights in the previous colour for the ~600 ms the remaining frames take.
function fakeBulb() {
  const sent = [];
  const light = new TuyaLight({
    id: 'tuya:order', kind: 'tuya', devId: 'x', localKey: '0123456789abcdef', ip: '127.0.0.1',
    dps: { power: '20', mode: '21', bright: '22', temp: '23', colour: '24', scene: '25' },
    dpsLegacy: false,
  });
  light.device = {
    isConnected: () => true,
    set: async (opts) => { sent.push(opts.data); },
    get: async () => { sent.push('QUERY'); return { dps: {} }; },
    disconnect: async () => {},
  };
  light.lastOkAt = Date.now(); // fresh session: connect() hands back the fake as-is
  light.state = { on: false, brightness: 50, rgb: null, kelvin: 2700, sceneId: null, reachable: true, ts: Date.now() };
  return { light, sent, keys: () => sent.filter(Boolean).map((f) => Object.keys(f)[0]) };
}

{
  const { light, keys } = fakeBulb();
  await light.setKelvin(4000, 80);
  check('temp preset powers on last', keys().at(-1) === '20' && keys()[0] === '21', keys().join(','));
}
{
  const { light, keys } = fakeBulb();
  await light.setColor({ r: 255, g: 0, b: 0 });
  check('colour preset powers on last', keys().at(-1) === '20' && keys().slice(0, 2).join(',') === '21,24', keys().join(','));
}
{
  const { light, keys } = fakeBulb();
  await light.setScene(6);
  check('scene preset powers on last', keys().at(-1) === '20' && keys().slice(0, 2).join(',') === '21,25', keys().join(','));
}
{
  const { light, keys } = fakeBulb();
  light.state.on = true;
  await light.setKelvin(4000);
  check('an already-on bulb gets no power frame', !keys().includes('20'), keys().join(','));
}

// --- redundant frames are dropped (press latency) --------------------------
{
  const { light, keys } = fakeBulb();
  light.state.on = true;
  light.state.mode = 'white';
  await light.setKelvin(4000);
  check('no mode frame when the bulb is already in that mode', keys().join(',') === '23', keys().join(','));
}
{
  const { light, keys } = fakeBulb();
  light.state.on = true;
  light.state.mode = 'white';
  await light.setColor({ r: 255, g: 0, b: 0 });
  check('a mode change still sends its frame', keys().join(',') === '21,24', keys().join(','));
}
{
  const { light } = fakeBulb();
  const started = Date.now();
  await light.setColor({ r: 0, g: 255, b: 0 }); // 3 frames on an off bulb
  const elapsed = Date.now() - started;
  check('a three-frame preset stays well under half a second', elapsed < 400, `${elapsed}ms`);
}

// --- a failed connect must not leak the socket -----------------------------
// The bulb allows only a couple of local sessions. A connect that timed out used to be
// thrown away without closing tuyapi's socket, so the leaked one kept the slot and every
// later connect was refused — the driver sat dead and no key press worked.
// The fake models the real tuyapi faithfully: disconnect() is a NO-OP while `_connected`
// is false (a stalled 3.4 handshake), so only destroying `client` actually frees the
// socket. An earlier version of this test had an unconditional disconnect() and passed
// while the real driver leaked — never simplify this back.
function halfOpenTuyapi(counters) {
  return {
    _connected: false,
    _pingPongInterval: null,
    _pingPongTimeout: null,
    client: { destroy: () => { counters.destroyed++; } },
    on() {},
    removeAllListeners() {},
    connect: () => new Promise(() => {}), // handshake never completes
    disconnect() {
      if (!this._connected) return; // ← the real no-op
      counters.disconnected++;
      this.client.destroy();
    },
    isConnected: () => false,
  };
}

{
  const light = new TuyaLight({
    id: 'tuya:leak', kind: 'tuya', devId: 'x', localKey: '0123456789abcdef', ip: '127.0.0.1',
    retryTimeoutMs: 120,
  });
  const counters = { destroyed: 0, disconnected: 0, built: 0 };
  light.createDevice = () => {
    counters.built++;
    return halfOpenTuyapi(counters);
  };
  const err = await light.connect().then(() => null, (e) => e);
  check('a connect that never completes rejects', err && /timed out/i.test(err.message), err?.message);
  check('the half-open raw socket is destroyed even though disconnect() is a no-op',
    counters.destroyed === 1, `destroyed=${counters.destroyed}`);
  check('no device is left behind', light.device === null);

  const err2 = await light.connect().then(() => null, (e) => e);
  check('the next attempt builds a fresh socket', counters.built === 2 && err2 !== null, `built=${counters.built}`);
  check('and destroys that one too', counters.destroyed === 2, `destroyed=${counters.destroyed}`);
}

// --- an idle session must not cost the user a key press --------------------
// Protocol 3.4 bulbs expire the negotiated session while idle and then swallow commands.
// The first press used to hang for the full timeout; several presses were lost to it.
{
  const { light } = fakeBulb();
  light.lastOkAt = Date.now();
  check('a fresh session is not stale', light.sessionStale === false);
  light.lastOkAt = Date.now() - 30_000;
  check('a session idle for 30 s is stale', light.sessionStale === true);
}
{
  const { light } = fakeBulb();
  const live = light.device;
  light.lastOkAt = Date.now() - 30_000; // idle, so the session must be renegotiated
  let dropped = false;
  live.disconnect = async () => { dropped = true; };
  let reconnects = 0;
  light.connect = async () => { reconnects++; light.device = live; light.lastOkAt = Date.now(); return live; };
  await light.setPower(true);
  check('a stale session is re-handshaked on the next call', reconnects >= 1, `reconnects=${reconnects}`);
  check('the press still goes through', light.state.on === true);
  check('the fake socket was reused, not dropped mid-call', dropped === false);
}
{
  // First write vanishes (expired session), reconnect succeeds, retry lands.
  const { light, sent } = fakeBulb();
  light.record.callTimeoutMs = 120;
  light.record.retryTimeoutMs = 500;
  const live = light.device;
  let attempt = 0;
  live.set = (opts) => {
    attempt++;
    if (attempt === 1) return new Promise(() => {}); // swallowed by the stale session
    sent.push(opts.data);
    return Promise.resolve();
  };
  live.disconnect = async () => {};
  light.connect = async () => { light.device = live; light.lastOkAt = Date.now(); return live; };
  const started = Date.now();
  const err = await light.setPower(true).then(() => null, (e) => e);
  const elapsed = Date.now() - started;
  check('a swallowed write is retried after a reconnect', attempt === 2, `attempts=${attempt}`);
  check('the retry keeps the press under two seconds', elapsed < 2000, `${elapsed}ms`);
  check('and the press ultimately succeeds', err === null, err?.message);
  check('the retried frame is the one that was asked for', JSON.stringify(sent.at(-1)) === '{"20":true}', JSON.stringify(sent.at(-1)));
}

// --- a hung device call must never wedge the driver ------------------------
// 0.5.1 shipped a press guard that waited on the write promise. A tuyapi call that never
// settled kept the guard closed forever and every later press was ignored.
{
  const { light, sent } = fakeBulb();
  light.record.callTimeoutMs = 150;
  light.record.retryTimeoutMs = 150;
  const live = light.device;
  live.set = () => new Promise(() => {}); // never resolves, on the retry too
  let reconnects = 0;
  light.connect = async () => { reconnects++; light.device = live; return live; };
  const started = Date.now();
  const err = await light.setPower(true).then(() => null, (e) => e);
  const elapsed = Date.now() - started;
  check('a bulb that never answers rejects instead of hanging', err && /timed out/i.test(err.message), err?.message);
  check('it gives up promptly, after one retry', elapsed < 1200 && reconnects >= 2, `${elapsed}ms, ${reconnects} connects`);
  check('nothing was recorded as applied', sent.length === 0);
}
{
  const { light } = fakeBulb();
  light.record.callTimeoutMs = 150;
  light.device.get = () => new Promise(() => {});
  const state = await light.refresh();
  check('a hung status read marks the bulb unreachable instead of hanging', state?.reachable === false);
}

// --- polling must never touch the bulb -------------------------------------
{
  const { light, sent } = fakeBulb();
  const polled = await light.poll();
  check('poll() issues no query and no write', sent.length === 0, JSON.stringify(sent));
  check('poll() keeps the cached state reachable', polled?.reachable === true);
}
{
  // The tick renews an idle session so the next press does not pay for the handshake.
  const { light, sent } = fakeBulb();
  light.lastOkAt = Date.now() - 30_000;
  let warmed = 0;
  light.connect = async () => { warmed++; light.lastOkAt = Date.now(); return light.device; };
  await light.poll();
  check('poll() re-handshakes an idle session in the background', warmed === 1, `warmed=${warmed}`);
  check('warming still sends nothing to the bulb', sent.length === 0, JSON.stringify(sent));
  warmed = 0;
  await light.poll();
  check('a session just renewed is left alone', warmed === 0);
}
{
  const { light, sent } = fakeBulb();
  light.device.isConnected = () => false;
  light.record.ip = null; // connect() fails fast without an address
  await light.poll();
  check('poll() marks a disconnected bulb unreachable', light.state.reachable === false);
  check('poll() still sends nothing to the device', sent.length === 0, JSON.stringify(sent));
}

// --- failure paths ---------------------------------------------------------
const noKey = new TuyaLight({ id: 'tuya:nokey', kind: 'tuya', devId: 'abc', ip: '127.0.0.1' });
const err = await noKey.setPower(true).then(() => null, (e) => e);
check('missing local key fails with a clear message', err && /local key/i.test(err.message), err?.message);

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
export const tuyaFailures = failures;
if (import.meta.url === `file://${process.argv[1]}`) process.exit(failures ? 1 : 0);
