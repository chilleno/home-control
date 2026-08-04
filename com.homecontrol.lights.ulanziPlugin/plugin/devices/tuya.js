// Tuya driver — encrypted local TCP (port 6668) via tuyapi, protocol 3.1–3.5.
// One long-lived connection per bulb with heartbeat + backoff reconnect; never
// reconnect per key press.
// Normalized state: { on, brightness 0-100, rgb|null, kelvin|null, sceneId|null, reachable }

import TuyAPI from 'tuyapi';

// Modern bulbs (bright_value_v2 family) vs legacy 3.1-era bulbs.
const DPS_MODERN = { power: '20', mode: '21', bright: '22', temp: '23', colour: '24', scene: '25' };
const DPS_LEGACY = { power: '1', mode: '2', bright: '3', temp: '4', colour: '5', scene: '6' };

const RANGES = {
  modern: { bright: [10, 1000], temp: [0, 1000] },
  legacy: { bright: [25, 255], temp: [0, 255] },
};

const KELVIN_MIN = 2700;
const KELVIN_MAX = 6500;

/** Spacing between frames of one write sequence — see #write. */
const WRITE_GAP_MS = 100;
/**
 * No device call may hang: tuyapi's isConnected() can report true on a socket the bulb has
 * already abandoned, and its get()/set() then never settle. Kept short because a stale
 * session is only detectable by a command not coming back — this timeout is on the critical
 * path of the first key press after an idle period. A timed-out call reconnects and retries
 * once, so the press still lands well inside two seconds.
 */
const CALL_TIMEOUT_MS = 1500;
/** Ceiling for the retry after a reconnect, when the session is known to be fresh. */
const RETRY_TIMEOUT_MS = 4000;
/**
 * Protocol 3.4/3.5 negotiate a session key at connect. Bulbs expire it after a while idle and
 * then ignore commands while still answering heartbeats, so tuyapi never notices. Anything
 * older than this is re-handshaked before it is used — and the background tick does that
 * ahead of time, so a press never pays for it.
 */
const SESSION_MAX_IDLE_MS = 25_000;

class TimeoutError extends Error {}

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    // Deliberately not unref'd: an unref'd timer can fail to fire when it is the only thing
    // pending, which is precisely the hung-call case it exists to break. It is always cleared
    // as soon as the call settles, so it cannot hold the process open.
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new TimeoutError(`${label} timed out after ${ms}ms`)), ms);
    }),
  ]);
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));


/**
 * `scene_data_v2` (dp 25) is a JSON structure, not a number — sending a bare scene id
 * does nothing, which is why scenes never worked. Each scene is a list of "units" the
 * bulb walks through: static holds one colour, jump/gradient cycle between them.
 * h 0-360, s/v/bright/temperature 0-1000, matching the device specification.
 */
const unit = (h, s, v, { mode = 'static', bright = 1000, temperature = 0, hold = 0, fade = 0 } = {}) => ({
  unit_change_mode: mode,
  unit_switch_duration: hold,
  unit_gradient_duration: fade,
  bright,
  temperature,
  h,
  s,
  v,
});

export const TUYA_SCENES = [
  { id: 1, name: 'Night', units: [unit(0, 0, 0, { bright: 250, temperature: 0 })] },
  { id: 2, name: 'Read', units: [unit(0, 0, 0, { bright: 1000, temperature: 1000 })] },
  { id: 3, name: 'Work', units: [unit(0, 0, 0, { bright: 1000, temperature: 700 })] },
  { id: 4, name: 'Leisure', units: [unit(0, 0, 0, { bright: 600, temperature: 200 })] },
  {
    id: 5,
    name: 'Soft',
    units: [
      unit(30, 400, 900, { mode: 'gradient', hold: 12, fade: 12 }),
      unit(300, 400, 900, { mode: 'gradient', hold: 12, fade: 12 }),
    ],
  },
  {
    id: 6,
    name: 'Colourful',
    units: [
      unit(0, 1000, 1000, { mode: 'jump', hold: 8 }),
      unit(120, 1000, 1000, { mode: 'jump', hold: 8 }),
      unit(240, 1000, 1000, { mode: 'jump', hold: 8 }),
    ],
  },
  {
    id: 7,
    name: 'Dazzling',
    units: [
      unit(0, 1000, 1000, { mode: 'jump', hold: 3 }),
      unit(60, 1000, 1000, { mode: 'jump', hold: 3 }),
      unit(180, 1000, 1000, { mode: 'jump', hold: 3 }),
      unit(280, 1000, 1000, { mode: 'jump', hold: 3 }),
    ],
  },
  {
    id: 8,
    name: 'Gorgeous',
    units: [
      unit(0, 1000, 1000, { mode: 'gradient', hold: 6, fade: 6 }),
      unit(90, 1000, 1000, { mode: 'gradient', hold: 6, fade: 6 }),
      unit(180, 1000, 1000, { mode: 'gradient', hold: 6, fade: 6 }),
      unit(270, 1000, 1000, { mode: 'gradient', hold: 6, fade: 6 }),
    ],
  },
];

/** Build the dp 25 payload for a scene id (1-8), clamping anything out of range. */
export function encodeScene(sceneId) {
  const id = clamp(Math.round(Number(sceneId) || 1), 1, TUYA_SCENES.length);
  const scene = TUYA_SCENES.find((s) => s.id === id) || TUYA_SCENES[0];
  return JSON.stringify({ scene_num: scene.id, scene_units: scene.units });
}

/** Read a scene id back out of whatever the bulb reports on dp 25. */
export function decodeScene(value) {
  if (value == null) return null;
  if (typeof value === 'number') return value;
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return parsed?.scene_num ?? null;
  } catch {
    return null;
  }
}

function rgbToHsv({ r, g, b }) {
  const rr = r / 255;
  const gg = g / 255;
  const bb = b / 255;
  const max = Math.max(rr, gg, bb);
  const min = Math.min(rr, gg, bb);
  const d = max - min;
  let h = 0;
  if (d !== 0) {
    if (max === rr) h = ((gg - bb) / d) % 6;
    else if (max === gg) h = (bb - rr) / d + 2;
    else h = (rr - gg) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return { h: Math.round(h), s: max === 0 ? 0 : d / max, v: max };
}

function hsvToRgb({ h, s, v }) {
  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;
  const [r1, g1, b1] =
    h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return { r: Math.round((r1 + m) * 255), g: Math.round((g1 + m) * 255), b: Math.round((b1 + m) * 255) };
}

const hex = (n, width) => Math.round(n).toString(16).padStart(width, '0');

/**
 * colour_data_v2 = hhhhssssvvvv ; legacy colour_data = rrggbbhhhhssvv
 * `v` is the bulb's brightness. With no explicit brightness we take it from the
 * colour itself, so a dark blue stays dark instead of jumping to full output.
 */
function encodeColour(rgb, brightnessPct, legacy, scale) {
  const { h, s, v: value } = rgbToHsv(rgb);
  const v = clamp(brightnessPct ?? Math.round(value * 100), 1, 100);
  const sMax = scale?.sMax ?? 1000;
  const vMax = scale?.vMax ?? 1000;
  if (!legacy) return hex(h, 4) + hex(s * sMax, 4) + hex((v / 100) * vMax, 4);
  return (
    hex(rgb.r, 2) + hex(rgb.g, 2) + hex(rgb.b, 2) + hex(h, 4) + hex(s * 255, 2) + hex((v / 100) * 255, 2)
  );
}

function decodeColour(value, legacy, scale) {
  if (typeof value !== 'string') return null;
  try {
    if (!legacy && value.length >= 12) {
      const h = parseInt(value.slice(0, 4), 16);
      const s = parseInt(value.slice(4, 8), 16) / (scale?.sMax ?? 1000);
      const v = parseInt(value.slice(8, 12), 16) / (scale?.vMax ?? 1000);
      return hsvToRgb({ h, s, v });
    }
    if (value.length >= 6) {
      return { r: parseInt(value.slice(0, 2), 16), g: parseInt(value.slice(2, 4), 16), b: parseInt(value.slice(4, 6), 16) };
    }
  } catch {}
  return null;
}

export class TuyaLight {
  constructor(record, { onState, log } = {}) {
    this.log = log || (() => {});
    this.record = record;
    this.kind = 'tuya';
    this.id = record.id;
    this.onState = onState;
    this.state = null;
    this.dps = record.dps || null; // resolved on first data frame
    this.legacy = record.dpsLegacy ?? null;
    this.device = null;
    this.connecting = null;
    this.backoffMs = 1000;
    this.lastWriteAt = 0;
    this.lastFrameAt = 0;
    this.lastOkAt = 0; // last proof the session still works (connect, frame, or accepted write)
    this.destroyed = false;
  }

  /** Is the negotiated session old enough that the bulb may have dropped it? */
  get sessionStale() {
    return Boolean(this.device) && Date.now() - this.lastOkAt > SESSION_MAX_IDLE_MS;
  }

  /** Overridable so tests can supply a socket without a bulb on the other end. */
  createDevice(options) {
    return new TuyAPI(options);
  }

  /** Connect failures used to be swallowed everywhere, which is how a driver could sit dead
   *  for hours without a single line in the log. Throttled so a missing bulb cannot spam. */
  #noteConnectFailure(error) {
    if (this.lastConnectErrAt && Date.now() - this.lastConnectErrAt < 60_000) return;
    this.lastConnectErrAt = Date.now();
    this.log(`${this.record.name || this.id}: cannot connect — ${error?.message || error}`);
  }

  /**
   * Tear a TuyAPI instance down for real. Its own disconnect() is a no-op while
   * `_connected` is false — exactly the state of a connect that stalled mid-handshake —
   * so the TCP socket underneath must be destroyed explicitly. A half-open socket left
   * behind stays ESTABLISHED, keeps the bulb's only session slot, and every later
   * connect is refused: the driver looks permanently dead.
   */
  #destroyDevice(device) {
    if (!device) return;
    try { device.removeAllListeners?.(); } catch {}
    try { device.disconnect(); } catch {}
    // The rest is only needed when disconnect() bailed out early.
    try { clearInterval(device._pingPongInterval); } catch {}
    try { clearTimeout(device._pingPongTimeout); } catch {}
    try { device.client?.destroy(); } catch {}
  }

  /** Drop the socket so the next call builds a fresh one. */
  async #reset() {
    const device = this.device;
    this.device = null;
    this.connecting = null;
    this.lastFrameAt = 0;
    this.#destroyDevice(device);
  }

  /** Tests shorten these; production uses the module constants. */
  get callTimeout() {
    return this.record.callTimeoutMs || CALL_TIMEOUT_MS;
  }

  get retryTimeout() {
    return this.record.retryTimeoutMs || RETRY_TIMEOUT_MS;
  }

  get caps() {
    return this.record.caps || { rgb: true, tunableWhite: true, dimming: true, scenes: false };
  }

  get ranges() {
    const spec = this.record.spec;
    if (spec?.bright && spec?.temp) return { bright: spec.bright, temp: spec.temp };
    return this.legacy ? RANGES.legacy : RANGES.modern;
  }

  /** Saturation/value scale for colour_data; 1000 on v2 bulbs, 255 on some models. */
  get colourScale() {
    return this.record.spec?.colour || { sMax: 1000, vMax: 1000 };
  }

  #resolveDps(dpsFrame) {
    if (this.dps) return;
    const keys = Object.keys(dpsFrame || {});
    this.legacy = !keys.includes('20') && keys.includes('1');
    this.dps = this.legacy ? { ...DPS_LEGACY } : { ...DPS_MODERN };
    this.record.dps = this.dps;
    this.record.dpsLegacy = this.legacy;
  }

  /** The DPS map is only known once a frame has arrived; force one if needed. */
  async #ensureDps() {
    if (this.dps) return this.dps;
    await this.refresh();
    if (!this.dps) {
      this.legacy = false;
      this.dps = { ...DPS_MODERN };
    }
    return this.dps;
  }

  #applyFrame(dpsFrame) {
    if (!dpsFrame) return this.state;
    this.lastFrameAt = Date.now();
    this.lastOkAt = Date.now();
    this.#resolveDps(dpsFrame);
    const map = this.dps;
    const [bLo, bHi] = this.ranges.bright;
    const [tLo, tHi] = this.ranges.temp;
    const prev = this.state || {};

    const raw = dpsFrame[map.bright];
    const brightness = raw != null ? Math.round(((raw - bLo) / (bHi - bLo)) * 90 + 10) : prev.brightness ?? null;

    const rawTemp = dpsFrame[map.temp];
    const kelvin =
      rawTemp != null ? Math.round(KELVIN_MIN + ((rawTemp - tLo) / (tHi - tLo)) * (KELVIN_MAX - KELVIN_MIN)) : prev.kelvin ?? null;

    const mode = dpsFrame[map.mode] ?? prev.mode;
    const rgb = mode === 'colour' ? decodeColour(dpsFrame[map.colour], this.legacy, this.colourScale) ?? prev.rgb : null;

    this.state = {
      on: dpsFrame[map.power] != null ? Boolean(dpsFrame[map.power]) : prev.on ?? false,
      brightness: brightness != null ? clamp(brightness, 1, 100) : null,
      rgb,
      kelvin: mode === 'colour' ? null : kelvin,
      sceneId: mode === 'scene' ? decodeScene(dpsFrame[map.scene]) ?? prev.sceneId ?? null : null,
      mode,
      reachable: true,
      ts: Date.now(),
    };
    // Snapshot of what the BULB said, immune to the optimistic updates the setters apply
    // to this.state right after a write. Command verification reads this — comparing the
    // optimistic state would make every verification pass by construction.
    this.confirmedState = { ...this.state };
    this.onState?.(this.id, this.state);
    return this.state;
  }

  /** Feed a raw DPS frame in (used by tests and by any out-of-band refresh). */
  ingest(dpsFrame) {
    return this.#applyFrame(dpsFrame);
  }

  #markUnreachable() {
    this.state = { ...(this.state || { on: false, brightness: null, rgb: null, kelvin: null, sceneId: null }), reachable: false, ts: Date.now() };
    this.onState?.(this.id, this.state);
  }

  async connect() {
    if (this.destroyed) throw new Error('device destroyed');
    // A session the bulb may already have expired is worse than no session: commands vanish
    // and only a timeout reveals it. Re-handshake instead of trusting an idle socket.
    if (this.device && !this.connecting && this.sessionStale) {
      this.log(`${this.record.name || this.id}: session idle ${Math.round((Date.now() - this.lastOkAt) / 1000)}s — re-handshaking`);
      await this.#reset();
    }
    if (this.device?.isConnected()) return this.device;
    if (this.connecting) return this.connecting;

    this.connecting = (async () => {
      const { devId, localKey, ip, protoVersion } = this.record;
      const name = this.record.name || this.id;
      if (!devId || !localKey) throw new Error(`${name}: missing device id or local key`);
      // No address means the bulb has never been seen on this LAN. tuyapi's own find()
      // would burn seconds and report something cryptic; fail fast with the real fix so
      // the caller can run a targeted discovery instead.
      if (!ip) throw new Error(`${name} has not been found on your network yet — press Scan network with the bulb powered on`);

      const device = this.createDevice({
        id: devId,
        key: localKey,
        ip,
        version: String(protoVersion || '3.3'),
        issueRefreshOnConnect: true,
      });

      device.on('data', (data) => this.#applyFrame(data?.dps));
      device.on('dp-refresh', (data) => this.#applyFrame(data?.dps));
      device.on('error', () => {});
      device.on('disconnected', () => {
        this.#markUnreachable();
        if (!this.destroyed) this.#scheduleReconnect();
      });

      try {
        await withTimeout(device.connect(), this.retryTimeout, `${name} connect`);
      } catch (error) {
        // Critical: a connect that times out (or fails half way through the 3.4 session
        // handshake) leaves tuyapi's socket open — and disconnect() alone will NOT close
        // it, because it is a no-op before the handshake completes. #destroyDevice kills
        // the raw socket; anything less leaks it and the driver never recovers.
        this.#destroyDevice(device);
        throw error;
      }
      this.backoffMs = 1000;
      this.lastFrameAt = Date.now();
      this.lastOkAt = Date.now();
      this.device = device;
      return device;
    })();

    try {
      return await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  #scheduleReconnect() {
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, 30_000);
    const timer = setTimeout(() => this.connect().catch(() => {}), delay);
    if (typeof timer.unref === 'function') timer.unref();
  }

  /**
   * Tuya devices dislike bursts, but the gap is paid on every frame of a preset, so it is
   * also what a key press *feels* like. 300 ms made a three-frame preset take ~1 s and the
   * key read as dead; 100 ms is still comfortably inside what the bulbs accept.
   */
  async #write(data, { retry = true } = {}) {
    const device = await this.connect();
    const gap = Date.now() - this.lastWriteAt;
    if (gap < WRITE_GAP_MS) await sleep(WRITE_GAP_MS - gap);
    this.lastWriteAt = Date.now();
    const name = this.record.name || this.id;
    this.log(`${name} → ${JSON.stringify(data)}`);
    try {
      await withTimeout(
        device.set({ multiple: true, data }),
        retry ? this.callTimeout : this.retryTimeout,
        `${name} write`
      );
      this.lastOkAt = Date.now();
    } catch (error) {
      if (!(error instanceof TimeoutError)) throw error;
      // The command vanished: an expired session or a socket the bulb has abandoned. Drop it
      // and try once on a fresh handshake — that is what used to take a dozen key presses.
      await this.#reset();
      if (!retry) throw error;
      this.log(`${name}: no answer — reconnecting and retrying`);
      return this.#write(data, { retry: false });
    }
    return this.state;
  }

  /**
   * Send several frames in order instead of one combined frame. Protocol 3.4/3.5 bulbs
   * often accept a multi-DPS write at the socket level and then apply none of it — which
   * looks exactly like "the light ignores colour and scenes". Null steps are skipped and
   * #write already spaces the frames out.
   *
   * Order matters: colour/temp/scene go first and the power frame last, so a bulb that is
   * off comes up already showing the preset. Powering on first made it light in the
   * previous colour for the ~600 ms the remaining frames took — a visible flash.
   */
  async #writeSteps(steps) {
    let last = this.state;
    for (const data of steps) {
      if (!data || !Object.keys(data).length) continue;
      last = await this.#write(data);
    }
    return last;
  }

  /** tuyapi returns either {dps:{…}} or a bare {dp: value} map depending on protocol. */
  #frameOf(result) {
    if (!result || typeof result !== 'object') return null;
    if (result.dps && typeof result.dps === 'object') return result.dps;
    const keys = Object.keys(result);
    if (keys.length && keys.every((k) => /^\d+$/.test(k))) return result;
    return null;
  }

  async refresh() {
    try {
      const device = await this.connect();
      const raw = await withTimeout(
        device.get({ schema: true }),
        this.callTimeout,
        `${this.record.name || this.id} status`
      ).catch(async (error) => {
        if (error instanceof TimeoutError) await this.#reset();
        throw error;
      });
      const frame = this.#frameOf(raw);
      if (!frame) this.log(`${this.record.name || this.id} ← unrecognised status reply: ${String(JSON.stringify(raw)).slice(0, 200)}`);
      if (!frame) {
        // Unknown shape: the state is genuinely unknown rather than "off", otherwise a
        // toggle would keep sending the value the bulb already has and look dead.
        this.state = { ...(this.state || {}), on: null, reachable: true, ts: Date.now() };
        this.onState?.(this.id, this.state);
        return this.state;
      }
      return this.#applyFrame(frame);
    } catch {
      this.#markUnreachable();
      return this.state;
    }
  }

  async getState({ maxAgeMs = 5000 } = {}) {
    if (this.state && Date.now() - this.state.ts < maxAgeMs) return this.state;
    return this.refresh();
  }

  /**
   * Liveness check for the background loop — deliberately does NOT query the bulb.
   * tuyapi's `get()` silently falls back to a SET write when a bulb answers a query with
   * `json obj data unvalid` / `data format error` (see node_modules/tuyapi/index.js), and a
   * control frame makes some bulbs blink. Polling every 10 s therefore produced random
   * flashes. The persistent socket already pushes `data`/`dp-refresh` whenever the bulb
   * changes, so the cached state is current as long as the connection is up.
   */
  async poll() {
    // isConnected() only reports the local socket's opinion. A bulb that rebooted or dropped
    // the session can leave it true, and every call then hangs — which once blocked key
    // presses entirely. tuyapi's own heartbeat timestamp is the honest signal.
    const lastPing = this.device?._lastPingAt ? new Date(this.device._lastPingAt).getTime() : 0;
    const silent = Boolean(this.device) && lastPing > 0 && Date.now() - lastPing > SILENCE_MS;


    // Renew an idle session here rather than on the next key press. connect() would do it
    // anyway, but then the user pays the handshake; doing it on the background tick means the
    // press finds a live session. No command is sent to the bulb — a handshake only.
    if (!silent && this.sessionStale) {
      this.log(`${this.record.name || this.id}: warming idle session (${Math.round((Date.now() - this.lastOkAt) / 1000)}s)`);
      try {
        await this.connect();
      } catch (error) {
        this.#noteConnectFailure(error);
        this.#markUnreachable();
      }
      return this.state;
    }

    if (this.device?.isConnected() && !silent) {
      if (this.state && this.state.reachable !== true) {
        this.state = { ...this.state, reachable: true, ts: Date.now() };
        this.onState?.(this.id, this.state);
      }
      return this.state;
    }

    if (silent) {
      this.log(`${this.record.name || this.id}: heartbeat silent for ${Math.round((Date.now() - lastPing) / 1000)}s — reconnecting`);
      await this.#reset();
    }

    try {
      await this.connect(); // issueRefreshOnConnect delivers fresh state through the events
    } catch (error) {
      this.#noteConnectFailure(error);
      this.#markUnreachable();
    }
    return this.state;
  }

  async setPower(on) {
    await this.connect();
    const dps = await this.#ensureDps();
    await this.#write({ [dps.power]: Boolean(on) });
    this.state = { ...(this.state || { reachable: true }), on: Boolean(on), reachable: true, ts: Date.now() };
    this.onState?.(this.id, this.state);
    return this.state;
  }

  async toggle() {
    // Always read the bulb itself: a stale or unknown cached value is exactly what makes
    // a toggle key look broken (it keeps re-sending the state the bulb is already in).
    const current = await this.refresh();
    if (current?.on == null) {
      // State unreadable — assume it is on, so the first press visibly does something.
      return this.setPower(false);
    }
    return this.setPower(!current.on);
  }

  async setBrightness(pct) {
    await this.connect();
    const dps = await this.#ensureDps();
    const [lo, hi] = this.ranges.bright;
    const value = Math.round(lo + ((clamp(pct, 1, 100) - 10) / 90) * (hi - lo));
    await this.#writeSteps([
      { [dps.bright]: clamp(value, lo, hi) },
      this.state?.on ? null : { [dps.power]: true },
    ]);
    if (this.state) Object.assign(this.state, { on: true, brightness: clamp(pct, 1, 100) });
    return this.state;
  }

  async setColor(rgb, brightness) {
    await this.connect();
    const dps = await this.#ensureDps();
    // brightness omitted → encodeColour derives it from the colour's own value
    await this.#writeSteps([
      this.state?.mode === 'colour' ? null : { [dps.mode]: 'colour' },
      { [dps.colour]: encodeColour(rgb, brightness ?? null, this.legacy, this.colourScale) },
      this.state?.on ? null : { [dps.power]: true },
    ]);
    if (this.state) {
      Object.assign(this.state, { on: true, mode: 'colour', rgb, kelvin: null });
      if (brightness != null) this.state.brightness = clamp(brightness, 1, 100);
    }
    return this.state;
  }

  async setKelvin(kelvin, brightness) {
    await this.connect();
    const dps = await this.#ensureDps();
    const [lo, hi] = this.ranges.temp;
    const ratio = (clamp(kelvin, KELVIN_MIN, KELVIN_MAX) - KELVIN_MIN) / (KELVIN_MAX - KELVIN_MIN);
    const value = { [dps.temp]: Math.round(lo + ratio * (hi - lo)) };
    if (brightness != null) {
      const [bLo, bHi] = this.ranges.bright;
      value[dps.bright] = Math.round(bLo + ((clamp(brightness, 1, 100) - 10) / 90) * (bHi - bLo));
    }
    await this.#writeSteps([
      this.state?.mode === 'white' ? null : { [dps.mode]: 'white' },
      value,
      this.state?.on ? null : { [dps.power]: true },
    ]);
    if (this.state) Object.assign(this.state, { on: true, mode: 'white', kelvin, rgb: null });
    return this.state;
  }

  async setScene(sceneValue) {
    await this.connect();
    const dps = await this.#ensureDps();
    // Legacy bulbs take a hex blob on dp 6; v2 bulbs take the scene_data_v2 JSON.
    const payload = this.legacy ? String(sceneValue) : encodeScene(sceneValue);
    await this.#writeSteps([
      this.state?.mode === 'scene' ? null : { [dps.mode]: 'scene' },
      { [dps.scene]: payload },
      this.state?.on ? null : { [dps.power]: true },
    ]);
    if (this.state) Object.assign(this.state, { on: true, mode: 'scene', sceneId: Number(sceneValue) || null });
    return this.state;
  }

  /** Dump the raw schema — the only reliable way to learn a model's DPS map. */
  async probeSchema() {
    const device = await this.connect();
    const dps = await device.get({ schema: true });
    const frame = dps?.dps || dps;
    this.#resolveDps(frame);
    return frame;
  }

  async destroy() {
    this.destroyed = true;
    this.#destroyDevice(this.device);
    this.device = null;
  }
}

/**
 * Last-resort address lookup: try a real local handshake against each candidate host.
 * Only the right device accepts this id + key pair, so a successful connect identifies it.
 * Used when a device broadcasts nothing (some networks filter them).
 */
export async function findTuyaByHandshake({ devId, localKey, protoVersion = '3.3', candidates = [], timeoutMs = 2500 }) {
  for (const ip of candidates) {
    const probe = new TuyAPI({ id: devId, key: localKey, ip, version: String(protoVersion) });
    probe.on('error', () => {});

    // A TCP connect proves nothing — another Tuya bulb happily accepts the socket. Only a
    // successful data read proves this key decrypts this device's payloads, i.e. that it
    // really is the device we are looking for.
    const identified = await Promise.race([
      (async () => {
        await probe.connect();
        const frame = await probe.get({ schema: true });
        const dps = frame?.dps || frame;
        return Boolean(dps && typeof dps === 'object' && Object.keys(dps).length);
      })().catch(() => false),
      new Promise((resolve) => setTimeout(() => resolve(false), timeoutMs)),
    ]);

    // disconnect() is a no-op on a half-open probe (see #destroyDevice) — kill the socket too.
    try { probe.removeAllListeners?.(); } catch {}
    try { probe.disconnect(); } catch {}
    try { clearInterval(probe._pingPongInterval); } catch {}
    try { clearTimeout(probe._pingPongTimeout); } catch {}
    try { probe.client?.destroy(); } catch {}
    if (identified) return ip;
  }
  return null;
}

export { encodeColour, decodeColour, rgbToHsv, hsvToRgb, DPS_MODERN, DPS_LEGACY };
