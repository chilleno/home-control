// WiZ driver — plain JSON over UDP 38899, no auth, no dependency.
// Normalized state: { on, brightness 0-100, rgb|null, kelvin|null, sceneId|null, reachable }

import dgram from 'dgram';
import os from 'os';
import { wizRequest, wizCapabilities, WIZ_PORT, WIZ_SYNC_PORT } from '../discovery.js';

const MIN_DIMMING = 10; // bulbs reject anything lower
const MAX_DIMMING = 100;

const clampDim = (v) => Math.max(MIN_DIMMING, Math.min(MAX_DIMMING, Math.round(v)));

function normalize(pilot) {
  if (!pilot) return null;
  const hasRgb = ['r', 'g', 'b'].some((k) => pilot[k] != null) && (pilot.r || pilot.g || pilot.b);
  return {
    on: Boolean(pilot.state),
    brightness: pilot.dimming ?? null,
    rgb: hasRgb ? { r: pilot.r || 0, g: pilot.g || 0, b: pilot.b || 0 } : null,
    kelvin: pilot.temp ?? null,
    sceneId: pilot.sceneId || null,
    reachable: true,
    ts: Date.now(),
  };
}

export class WizLight {
  constructor(record) {
    this.record = record;
    this.ip = record.ip;
    this.kind = 'wiz';
    this.id = record.id;
    this.state = null;
    this.queue = Promise.resolve(); // serialize per bulb — UDP has no flow control
  }

  get caps() {
    return this.record.caps || { rgb: true, tunableWhite: true, dimming: true, scenes: true };
  }

  /** Serializes every request against this bulb. */
  #enqueue(fn) {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  async refresh() {
    try {
      const pilot = await this.#enqueue(() => wizRequest(this.ip, 'getPilot'));
      this.state = normalize(pilot);
    } catch {
      this.state = { ...(this.state || {}), reachable: false, ts: Date.now() };
    }
    return this.state;
  }

  async getState({ maxAgeMs = 5000 } = {}) {
    if (this.state && Date.now() - this.state.ts < maxAgeMs) return this.state;
    return this.refresh();
  }

  async #setPilot(params) {
    await this.#enqueue(() => wizRequest(this.ip, 'setPilot', params));
    // Optimistic local update; the syncPilot push or next poll confirms it.
    this.state = { ...(this.state || {}), reachable: true, ts: Date.now() };
    return this.state;
  }

  async setPower(on) {
    await this.#setPilot({ state: Boolean(on) });
    this.state.on = Boolean(on);
    return this.state;
  }

  async toggle() {
    const current = await this.getState({ maxAgeMs: 1500 });
    return this.setPower(!current?.on);
  }

  async setBrightness(pct) {
    const dimming = clampDim(pct);
    await this.#setPilot({ state: true, dimming });
    this.state.on = true;
    this.state.brightness = dimming;
    return this.state;
  }

  async setColor({ r, g, b }, brightness) {
    const params = { state: true, r: r & 255, g: g & 255, b: b & 255 };
    if (brightness != null) params.dimming = clampDim(brightness);
    await this.#setPilot(params);
    Object.assign(this.state, { on: true, rgb: { r, g, b }, sceneId: null, kelvin: null });
    if (params.dimming) this.state.brightness = params.dimming;
    return this.state;
  }

  async setKelvin(kelvin, brightness) {
    const params = { state: true, temp: Math.round(kelvin) };
    if (brightness != null) params.dimming = clampDim(brightness);
    await this.#setPilot(params);
    Object.assign(this.state, { on: true, kelvin: params.temp, rgb: null, sceneId: null });
    if (params.dimming) this.state.brightness = params.dimming;
    return this.state;
  }

  async setScene(sceneId, { speed, brightness } = {}) {
    const params = { state: true, sceneId: Number(sceneId) };
    if (speed != null) params.speed = Math.max(10, Math.min(200, Math.round(speed)));
    if (brightness != null) params.dimming = clampDim(brightness);
    await this.#setPilot(params);
    Object.assign(this.state, { on: true, sceneId: Number(sceneId) });
    if (params.dimming) this.state.brightness = params.dimming;
    return this.state;
  }

  async probeCapabilities() {
    const caps = await wizCapabilities(this.ip);
    this.record.caps = caps;
    return caps;
  }

  async destroy() {
    // nothing to tear down — UDP sockets are per-request
  }
}

/**
 * Push-based state updates: a registered bulb sends `syncPilot` to UDP 38900 whenever
 * it changes — including changes made from the WiZ phone app. Falls back to polling
 * (state.js) if no bulb ever answers.
 */
export class WizSubscriber {
  constructor(onSync) {
    this.onSync = onSync;
    this.socket = null;
    this.timer = null;
    this.ips = new Set();
    this.lastSyncAt = 0;
  }

  start() {
    if (this.socket) return;
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    sock.on('error', () => { try { sock.close(); } catch {} this.socket = null; });
    sock.on('message', (msg, rinfo) => {
      let json;
      try { json = JSON.parse(msg.toString()); } catch { return; }
      if (json.method !== 'syncPilot' || !json.params) return;
      this.lastSyncAt = Date.now();
      this.onSync?.(rinfo.address, normalize(json.params));
      // ack keeps the bulb sending
      const ack = Buffer.from(JSON.stringify({ method: 'syncPilot', env: 'pro', result: { mac: json.params.mac } }));
      try { sock.send(ack, 0, ack.length, rinfo.port, rinfo.address); } catch {}
    });
    sock.bind(WIZ_SYNC_PORT);
    this.socket = sock;
    this.timer = setInterval(() => this.registerAll(), 30_000);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  setDevices(ips) {
    this.ips = new Set(ips);
    this.registerAll();
  }

  registerAll() {
    for (const ip of this.ips) this.register(ip).catch(() => {});
  }

  async register(ip) {
    const local = localAddressFor(ip);
    if (!local) return;
    await wizRequest(
      ip,
      'registration',
      { phoneIp: local.address, register: true, phoneMac: (local.mac || '').replace(/:/g, ''), homeId: 0 },
      { retries: 2, timeoutMs: 1200 }
    );
  }

  get healthy() {
    return this.socket != null && Date.now() - this.lastSyncAt < 90_000;
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
    try { this.socket?.close(); } catch {}
    this.socket = null;
  }
}

/** The local interface that can actually reach `ip` (same /24). */
function localAddressFor(ip) {
  const target = ip.split('.').slice(0, 3).join('.');
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      if (a.address.split('.').slice(0, 3).join('.') === target) return a;
    }
  }
  return null;
}

export { WIZ_PORT, WIZ_SYNC_PORT };
