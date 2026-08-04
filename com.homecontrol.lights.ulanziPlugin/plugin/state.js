// Device manager: owns one driver instance per registry entry, keeps a state cache
// fresh (WiZ push subscription + polling fallback, Tuya persistent socket), and
// notifies listeners so keys can re-render only when something actually changed.

import { WizLight, WizSubscriber } from './devices/wiz.js';
import { TuyaLight, findTuyaByHandshake } from './devices/tuya.js';
import * as registry from './registry.js';
import { findWizByMac, findTuyaById, probeTuyaPorts } from './discovery.js';

const POLL_MS = 10_000;
/** Never re-discover the same device more often than this. */
const REDISCOVER_COOLDOWN_MS = 60_000;
/** A device that has never been seen on this LAN is probably switched off — look far
 *  less often, so an absent bulb doesn't trigger a subnet sweep every minute. */
const NEVER_SEEN_COOLDOWN_MS = 300_000;
/** Unreachable for longer than this = a real outage (hung bulb, router event), not a blip.
 *  Keys switch to the OFFLINE look and presses get the power-cycle hint. */
export const OFFLINE_MS = 90_000;
/** How long to wait for a Tuya push frame to confirm a write before assuming it applied. */
const CONFIRM_WAIT_MS = 1200;

/**
 * Does a device's reported state satisfy what a key press meant to achieve?
 * Only the keys present (and non-null) in `expect` are compared — a null expectation
 * (e.g. "kelvin: null" in a colour preset) is skipped rather than enforced, because
 * bulbs differ in which fields they blank out. Tolerances match presetMatches():
 * brightness ±5, kelvin ±200, rgb ±16 per channel; `on` is strict.
 */
export function stateMatches(state, expect) {
  if (!expect) return true;
  if (!state) return false;
  if (expect.on != null && Boolean(state.on) !== Boolean(expect.on)) return false;
  // Everything below only matters when the light is meant to be on.
  if (expect.on === false) return true;
  if (expect.brightness != null && (state.brightness == null || Math.abs(state.brightness - expect.brightness) > 5)) return false;
  if (expect.kelvin != null && (state.kelvin == null || Math.abs(state.kelvin - expect.kelvin) > 200)) return false;
  if (expect.rgb != null) {
    if (!state.rgb) return false;
    for (const c of ['r', 'g', 'b']) {
      if (Math.abs((state.rgb[c] || 0) - (expect.rgb[c] || 0)) > 16) return false;
    }
  }
  if (expect.sceneId != null && Number(state.sceneId) !== Number(expect.sceneId)) return false;
  return true;
}

export class DeviceManager {
  constructor({ log = () => {} } = {}) {
    this.log = log;
    this.instances = new Map(); // deviceId -> driver
    this.listeners = new Set();
    this.pollTimer = null;
    this.rediscovery = new Map(); // deviceId -> { at, promise }
    this.lastCommandAt = new Map(); // deviceId -> ts of the last deck-initiated write
    this.lastOn = new Map(); // deviceId -> last observed on/off, for self-on detection
    this.unreachableSince = new Map(); // deviceId -> ts of the reachable→false transition
    this.subscriber = new WizSubscriber((ip, state) => this.#onWizSync(ip, state));
  }

  start() {
    this.sync();
    this.subscriber.start();
    this.pollTimer = setInterval(() => this.pollAll(), POLL_MS);
    if (typeof this.pollTimer.unref === 'function') this.pollTimer.unref();
  }

  stop() {
    clearInterval(this.pollTimer);
    this.pollTimer = null;
    this.subscriber.stop();
    for (const dev of this.instances.values()) dev.destroy?.().catch?.(() => {});
    this.instances.clear();
  }

  /** Reconcile driver instances with the registry (call after any registry edit). */
  sync() {
    const records = registry.listDevices();
    const ids = new Set(records.map((r) => r.id));

    for (const [id, dev] of this.instances) {
      if (!ids.has(id)) {
        dev.destroy?.().catch?.(() => {});
        this.instances.delete(id);
      }
    }

    for (const record of records) {
      const existing = this.instances.get(record.id);
      if (existing) {
        existing.record = record;
        if (record.kind === 'wiz') existing.ip = record.ip;
        continue;
      }
      this.instances.set(record.id, this.#create(record));
    }

    this.subscriber.setDevices(records.filter((r) => r.kind === 'wiz' && r.ip).map((r) => r.ip));
    return this.instances;
  }

  #create(record) {
    if (record.kind === 'wiz') return new WizLight(record);
    return new TuyaLight(record, { onState: (id, state) => this.#emit(id, state), log: (m) => this.log(m) });
  }

  get(id) {
    if (!this.instances.has(id)) {
      const record = registry.getDevice(id);
      if (!record) return null;
      this.instances.set(id, this.#create(record));
    }
    return this.instances.get(id);
  }

  /** Drivers for a key's target ('all', 'group:x', or a device id). */
  resolve(targetId) {
    return registry.resolveTarget(targetId).map((r) => this.get(r.id)).filter(Boolean);
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  #emit(id, state) {
    // Outage bookkeeping: remember when a bulb dropped off, celebrate when it returns.
    if (state?.reachable === false) {
      if (!this.unreachableSince.has(id)) this.unreachableSince.set(id, Date.now());
    } else if (state?.reachable === true && this.unreachableSince.has(id)) {
      const secs = Math.round((Date.now() - this.unreachableSince.get(id)) / 1000);
      this.unreachableSince.delete(id);
      this.log(`${registry.getDevice(id)?.name || id} back online after ${secs}s`);
    }

    // A bulb that reports "on" when it was off and the deck sent nothing turned itself on:
    // power-loss recovery after an outage, the phone app, or a schedule inside the bulb.
    // Log it so a "the light was on this morning" report has a timestamped cause.
    if (state?.on === true && this.lastOn.get(id) === false && Date.now() - (this.lastCommandAt.get(id) || 0) > 10_000) {
      this.log(`${registry.getDevice(id)?.name || id} turned on outside the deck (power restore, app, or schedule)`);
    }
    if (state?.on === true || state?.on === false) this.lastOn.set(id, state.on);

    for (const fn of this.listeners) {
      try { fn(id, state); } catch (e) { this.log(`listener error: ${e?.message}`); }
    }
  }

  #onWizSync(ip, state) {
    for (const dev of this.instances.values()) {
      if (dev.kind !== 'wiz' || dev.ip !== ip) continue;
      dev.state = { ...state, ts: Date.now() };
      this.#emit(dev.id, dev.state);
    }
  }

  async pollAll() {
    // The push subscription covers WiZ when it works; poll anyway if it's silent.
    const wizNeedsPoll = !this.subscriber.healthy;
    const jobs = [];
    for (const dev of this.instances.values()) {
      if (dev.kind === 'wiz' && !wizNeedsPoll) continue;
      // Tuya drivers expose poll(): a connection check, not a query. Querying a Tuya bulb
      // on a timer can make it blink (tuyapi turns a rejected query into a SET write), and
      // the live socket already pushes every state change.
      const tick = dev.poll ? dev.poll() : dev.refresh();
      jobs.push(
        tick.then(
          (state) => {
            this.#emit(dev.id, state);
            // Silent bulb: try to find its new address in the background.
            if (state && state.reachable === false) this.rediscover(dev).catch(() => {});
          },
          () => {}
        )
      );
    }
    await Promise.all(jobs);
  }

  /**
   * A bulb that stopped answering has usually just moved to another DHCP address.
   * Look it up again by MAC (WiZ) or device id (Tuya) and update the registry, so the
   * user never has to press "Scan network" a second time. Rate-limited per device.
   */
  async rediscover(dev) {
    const record = dev?.record;
    if (!record) return false;

    const cooldown = record.ip ? REDISCOVER_COOLDOWN_MS : NEVER_SEEN_COOLDOWN_MS;
    const pending = this.rediscovery.get(dev.id);
    if (pending) {
      if (pending.promise) return pending.promise;
      if (Date.now() - pending.at < cooldown) return false;
    }

    const promise = (async () => {
      try {
        let found =
          record.kind === 'wiz'
            ? await findWizByMac(record.mac)
            : await findTuyaById(record.devId);

        // Some networks swallow Tuya's broadcasts. Fall back to proving identity with a
        // real handshake against every host that has the Tuya port open.
        if (!found && record.kind === 'tuya' && record.localKey) {
          // Never consider an address another device already owns — two bulbs cannot share
          // one IP, and claiming a sibling's address is worse than finding nothing.
          const taken = new Set(
            registry.listDevices().filter((d) => d.id !== record.id && d.ip).map((d) => d.ip)
          );
          const candidates = (await probeTuyaPorts({})).filter((ip) => !taken.has(ip));
          const ip = await findTuyaByHandshake({
            devId: record.devId,
            localKey: record.localKey,
            protoVersion: record.protoVersion,
            candidates,
          });
          if (ip) found = { ip, version: record.protoVersion };
        }
        if (!found) return false;

        const changed = found.ip && found.ip !== record.ip;
        registry.upsertDevice(
          record.kind === 'wiz'
            ? { id: record.id, ip: found.ip, mac: found.mac }
            : { id: record.id, ip: found.ip, protoVersion: found.version || record.protoVersion }
        );
        this.sync();
        if (changed) this.log(`${record.name || dev.id}: address moved to ${found.ip}`);
        return true;
      } catch {
        return false;
      } finally {
        this.rediscovery.set(dev.id, { at: Date.now(), promise: null });
      }
    })();

    this.rediscovery.set(dev.id, { at: Date.now(), promise });
    return promise;
  }

  /**
   * Did the bulb actually do what we told it? The optimistic state a driver sets after a
   * write is exactly that — optimistic — and the overnight incident proved a bulb can ACK
   * and ignore. WiZ: one side-effect-free getPilot. Tuya: wait for the bulb's own push
   * frame from the write — never query, tuyapi can turn a rejected query into a SET
   * (visible blink, see poll()).
   */
  async #verify(dev, expect, writeTs) {
    if (!expect) return true;
    if (dev.kind === 'tuya') {
      const deadline = Date.now() + CONFIRM_WAIT_MS;
      while (Date.now() < deadline) {
        // confirmedState is frame-derived only — the driver's optimistic post-write state
        // would satisfy any expectation by construction.
        if ((dev.lastFrameAt || 0) >= writeTs) return stateMatches(dev.confirmedState || dev.state, expect);
        await new Promise((r) => setTimeout(r, 120));
      }
      // No frame at all: some 3.4 firmwares ACK without echoing DPS. Assume applied rather
      // than blink the bulb with a query; the next push/poll corrects the icon if not.
      return true;
    }
    const state = await dev.refresh().catch(() => null);
    if (!state || state.reachable === false) return false;
    return stateMatches(state, expect);
  }

  /**
   * Run an action across a target; returns per-device results (never throws).
   * With `expect`, every device is verified against the intended state and the command is
   * re-sent once on mismatch — a press either takes effect or fails loudly, never silently.
   */
  async apply(targetId, fn, { expect = null } = {}) {
    const devices = this.resolve(targetId);
    const results = await Promise.all(
      devices.map(async (dev) => {
        this.lastCommandAt.set(dev.id, Date.now());
        try {
          const writeTs = Date.now();
          const state = await fn(dev);

          let verified = await this.#verify(dev, expect, writeTs);
          if (!verified) {
            const name = dev.record?.name || dev.id;
            this.log(`${name}: state does not match the command — sending it again`);
            this.lastCommandAt.set(dev.id, Date.now());
            const retryTs = Date.now();
            await fn(dev);
            verified = await this.#verify(dev, expect, retryTs);
            if (!verified) {
              // Show the truth on the key, not the optimistic prediction.
              dev.refresh?.().then((s) => this.#emit(dev.id, s)).catch(() => {});
              return { id: dev.id, ok: false, error: `${name} did not confirm the command — it may need a power cycle` };
            }
          }

          this.#emit(dev.id, state ?? dev.state);
          return { id: dev.id, ok: true, state: state ?? dev.state };
        } catch (error) {
          // Second chance: the bulb may simply have a new address.
          const recovered = await this.rediscover(dev);
          if (recovered) {
            try {
              const live = this.instances.get(dev.id) || dev;
              const state = await fn(live);
              this.#emit(live.id, state ?? live.state);
              return { id: live.id, ok: true, state: state ?? live.state, rediscovered: true };
            } catch (retryError) {
              this.log(`${dev.record?.name || dev.id}: ${retryError?.message || retryError}`);
              return { id: dev.id, ok: false, error: retryError?.message || String(retryError) };
            }
          }
          this.log(`${dev.record?.name || dev.id}: ${error?.message || error}`);
          return { id: dev.id, ok: false, error: error?.message || String(error) };
        }
      })
    );
    return results;
  }

  /** Aggregate, refreshing any device whose cached state is older than `maxAgeMs`. */
  async freshAggregate(targetId, { maxAgeMs = 3000 } = {}) {
    const devices = this.resolve(targetId);
    await Promise.all(
      devices.map((dev) => (dev.state && Date.now() - dev.state.ts < maxAgeMs ? null : dev.refresh().catch(() => {})))
    );
    return this.aggregate(targetId);
  }

  /** Aggregate state for a group key: on if any is on, average brightness. */
  aggregate(targetId) {
    const devices = this.resolve(targetId);
    if (!devices.length) return null;
    // Oldest ongoing outage among the members — icons use it to escalate ⚠ to OFFLINE.
    const outages = devices.map((d) => this.unreachableSince.get(d.id)).filter(Boolean);
    const offlineSince = outages.length ? Math.min(...outages) : null;
    const states = devices.map((d) => d.state).filter(Boolean);
    if (!states.length) return { on: false, brightness: null, rgb: null, kelvin: null, reachable: false, count: devices.length, offlineSince };
    const on = states.some((s) => s.on);
    const brightnesses = states.filter((s) => s.on && s.brightness != null).map((s) => s.brightness);
    const first = states.find((s) => s.on) || states[0];
    return {
      on,
      brightness: brightnesses.length ? Math.round(brightnesses.reduce((a, b) => a + b, 0) / brightnesses.length) : first.brightness,
      rgb: devices.length === 1 ? first.rgb : states.find((s) => s.on && s.rgb)?.rgb ?? null,
      kelvin: devices.length === 1 ? first.kelvin : states.find((s) => s.on && s.kelvin)?.kelvin ?? null,
      sceneId: devices.length === 1 ? first.sceneId : null,
      reachable: states.some((s) => s.reachable),
      count: devices.length,
      onCount: states.filter((s) => s.on).length,
      offlineSince,
    };
  }
}
