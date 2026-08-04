// LAN discovery for WiZ (UDP 38899) and Tuya (UDP 6666/6667 broadcasts, TCP 6668).
// Sweeps every local IPv4 interface, so a dual-homed Mac (Ethernet + Wi-Fi on the
// bulbs' SSID) is covered without any extra configuration.

import dgram from 'dgram';
import net from 'net';
import os from 'os';
import crypto from 'crypto';

export const WIZ_PORT = 38899;
export const WIZ_SYNC_PORT = 38900;
export const TUYA_UDP_PORTS = [6666, 6667];
export const TUYA_TCP_PORT = 6668;

// Static key every Tuya device uses for its discovery broadcasts.
const TUYA_UDP_KEY = crypto.createHash('md5').update('yGAdlopoPVldABfn').digest();

/** Smallest subnet we are willing to sweep host-by-host (a /22 = 1022 hosts). */
const MIN_SWEEPABLE_MASK = 0xfffffc00;

/**
 * Usable IPv4 interfaces, each with its broadcast address.
 * Skips link-local (169.254/16, self-assigned when an interface has no DHCP lease) and
 * anything wider than a /22 — sweeping those is thousands of pointless connections.
 */
export function localInterfaces() {
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      if (a.address.startsWith('169.254.')) continue;
      if ((toInt(a.netmask) >>> 0) < MIN_SWEEPABLE_MASK) continue;
      out.push({ name, address: a.address, netmask: a.netmask, broadcast: broadcastAddr(a.address, a.netmask) });
    }
  }
  return out;
}

function toInt(ip) {
  return ip.split('.').reduce((acc, o) => ((acc << 8) >>> 0) + (Number(o) & 255), 0) >>> 0;
}

function toIp(n) {
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

function broadcastAddr(address, netmask) {
  return toIp((toInt(address) | (~toInt(netmask) >>> 0)) >>> 0);
}

/** Every host address on the interface's subnet, capped so a /16 can't explode. */
export function subnetHosts(address, netmask, max = 1024) {
  const mask = toInt(netmask);
  const net0 = (toInt(address) & mask) >>> 0;
  const bcast = (net0 | (~mask >>> 0)) >>> 0;
  const hosts = [];
  for (let n = net0 + 1; n < bcast && hosts.length < max; n++) hosts.push(toIp(n));
  return hosts;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- WiZ

function wizMessage(method, params = {}) {
  return Buffer.from(JSON.stringify({ method, params }));
}

/**
 * Broadcast + unicast sweep for WiZ bulbs on every interface.
 * Routers frequently drop directed broadcasts, so the sweep is what usually finds them.
 */
export async function scanWiz({ timeoutMs = 4000, onFound } = {}) {
  const found = new Map();
  const ifaces = localInterfaces();
  const sockets = [];

  await Promise.all(
    ifaces.map(
      (iface) =>
        new Promise((resolve) => {
          const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
          sock.on('error', () => { try { sock.close(); } catch {} resolve(); });
          sock.on('message', (msg, rinfo) => {
            let json;
            try { json = JSON.parse(msg.toString()); } catch { return; }
            const result = json?.result;
            if (!result || found.has(rinfo.address)) return;
            const dev = {
              kind: 'wiz',
              ip: rinfo.address,
              mac: result.mac,
              state: result.state,
              dimming: result.dimming,
              temp: result.temp,
              sceneId: result.sceneId,
              rgb: [result.r, result.g, result.b].some((v) => v != null)
                ? { r: result.r || 0, g: result.g || 0, b: result.b || 0 }
                : null,
              iface: iface.name,
            };
            found.set(rinfo.address, dev);
            onFound?.(dev);
          });
          sock.bind({ address: iface.address }, () => {
            try { sock.setBroadcast(true); } catch {}
            sockets.push(sock);
            resolve();
          });
        })
    )
  );

  const probe = wizMessage('getPilot');
  const send = (sock, ip) => { try { sock.send(probe, 0, probe.length, WIZ_PORT, ip); } catch {} };

  for (const sock of sockets) {
    const iface = ifaces.find((i) => i.address === sock.address().address);
    if (!iface) continue;
    const hosts = subnetHosts(iface.address, iface.netmask);
    for (let round = 0; round < 2; round++) {
      send(sock, iface.broadcast);
      send(sock, '255.255.255.255');
      // chunked so we don't overrun the socket send buffer
      for (let i = 0; i < hosts.length; i += 64) {
        for (const ip of hosts.slice(i, i + 64)) send(sock, ip);
        await sleep(12);
      }
      await sleep(300);
    }
  }

  await sleep(timeoutMs);
  for (const sock of sockets) { try { sock.close(); } catch {} }
  return [...found.values()];
}

/** One request/response round-trip to a single WiZ bulb, with retries (UDP is lossy). */
export function wizRequest(ip, method, params = {}, { retries = 3, timeoutMs = 1000 } = {}) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    const buf = wizMessage(method, params);
    let attempt = 0;
    let timer = null;
    let retryTimer = null;

    const done = (err, value) => {
      clearTimeout(timer);
      clearTimeout(retryTimer);
      try { sock.close(); } catch {}
      err ? reject(err) : resolve(value);
    };

    sock.on('error', (e) => done(e));
    sock.on('message', (msg) => {
      let json;
      try { json = JSON.parse(msg.toString()); } catch { return; }
      if (json.error) return done(new Error(json.error.message || 'WiZ error'));
      done(null, json.result ?? json);
    });

    const fire = () => {
      attempt++;
      try { sock.send(buf, 0, buf.length, WIZ_PORT, ip); } catch (e) { return done(e); }
      if (attempt < retries) retryTimer = setTimeout(fire, Math.floor(timeoutMs / retries));
    };

    timer = setTimeout(() => done(new Error(`WiZ ${ip} timed out (${method})`)), timeoutMs);
    fire();
  });
}

/** Capability probe: which controls this bulb actually supports. */
export async function wizCapabilities(ip) {
  const sys = await wizRequest(ip, 'getSystemConfig').catch(() => null);
  const model = await wizRequest(ip, 'getModelConfig').catch(() => null);
  const pilot = await wizRequest(ip, 'getPilot').catch(() => null);
  const moduleName = sys?.moduleName || '';
  // Module names look like "ESP01_SHRGB1C_31" — RGB / TW / DW / SOCKET encode the type.
  const rgb = /RGB/i.test(moduleName) || (pilot && ['r', 'g', 'b'].every((k) => pilot[k] != null));
  const tunableWhite = rgb || /TW|SHTW|DH/i.test(moduleName) || (pilot && pilot.temp != null);
  return {
    moduleName,
    fwVersion: sys?.fwVersion,
    mac: sys?.mac || pilot?.mac,
    rgb: Boolean(rgb),
    tunableWhite: Boolean(tunableWhite),
    dimming: true,
    scenes: Boolean(rgb || tunableWhite),
    kelvin: model?.cctRange ? { min: model.cctRange[0], max: model.cctRange[3] ?? model.cctRange[1] } : null,
  };
}

// ---------------------------------------------------------------- Tuya

function tuyaDecrypt(payload) {
  try {
    const d = crypto.createDecipheriv('aes-128-ecb', TUYA_UDP_KEY, null);
    return Buffer.concat([d.update(payload), d.final()]);
  } catch {
    return null;
  }
}

function parseJson(buf) {
  if (!buf || !buf.length) return null;
  const s = buf.toString('utf8').replace(/\0+$/, '').trim();
  if (!s.startsWith('{')) return null;
  try { return JSON.parse(s); } catch { return null; }
}

/** Decode a Tuya UDP discovery frame (plain on 6666, AES-ECB on 6667). */
export function decodeTuyaBroadcast(buf) {
  if (!buf || buf.length < 24) return null;
  if (buf.readUInt32BE(0) !== 0x000055aa) return null;
  const len = buf.readUInt32BE(12);
  const body = buf.subarray(16, Math.min(buf.length, 16 + Math.max(0, len - 8)));
  // Some frames carry a 4-byte return code before the payload — try with and without.
  for (const off of [0, 4]) {
    const p = body.subarray(off);
    const json = parseJson(p) || parseJson(tuyaDecrypt(p));
    if (json) return json;
  }
  return null;
}

/** Passive listen for the broadcast every Tuya device emits every ~5 s. */
export async function scanTuya({ timeoutMs = 12000, onFound } = {}) {
  const found = new Map();
  const sockets = [];

  for (const port of TUYA_UDP_PORTS) {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    sock.on('error', () => { try { sock.close(); } catch {} });
    sock.on('message', (msg, rinfo) => {
      const json = decodeTuyaBroadcast(msg);
      const id = json?.gwId || json?.devId;
      if (!id || found.has(id)) return;
      const dev = {
        kind: 'tuya',
        id,
        ip: json.ip || rinfo.address,
        version: String(json.version || '3.3'),
        productKey: json.productKey,
        encrypted: port === 6667,
        active: json.active,
        ability: json.ability ?? json.ablilty,
      };
      found.set(id, dev);
      onFound?.(dev);
    });
    try { sock.bind(port); sockets.push(sock); } catch {}
  }

  await sleep(timeoutMs);
  for (const sock of sockets) { try { sock.close(); } catch {} }
  return [...found.values()];
}

/** Fallback when broadcasts are blocked: who has TCP 6668 open? */
export async function probeTuyaPorts({ connectTimeoutMs = 700, concurrency = 96 } = {}) {
  const targets = [];
  for (const iface of localInterfaces()) {
    for (const ip of subnetHosts(iface.address, iface.netmask)) targets.push(ip);
  }

  const open = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < targets.length) {
      const ip = targets[cursor++];
      const ok = await new Promise((resolve) => {
        const sock = new net.Socket();
        const finish = (v) => { sock.destroy(); resolve(v); };
        sock.setTimeout(connectTimeoutMs);
        sock.once('connect', () => finish(true));
        sock.once('timeout', () => finish(false));
        sock.once('error', () => finish(false));
        sock.connect(TUYA_TCP_PORT, ip);
      });
      if (ok) open.push(ip);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return open;
}

// ---------------------------------------------------------------- targeted lookup

const normalizeMac = (mac) => String(mac || '').replace(/[^a-f0-9]/gi, '').toLowerCase();

/** Find one WiZ bulb by MAC — used to recover from a changed DHCP address. */
export async function findWizByMac(mac, { timeoutMs = 3500 } = {}) {
  const wanted = normalizeMac(mac);
  if (!wanted) return null;
  const found = await scanWiz({ timeoutMs });
  return found.find((d) => normalizeMac(d.mac) === wanted) || null;
}

/** Find one Tuya device by its device id, from the broadcasts it emits every ~5 s. */
export async function findTuyaById(devId, { timeoutMs = 8000 } = {}) {
  if (!devId) return null;
  const found = await scanTuya({ timeoutMs });
  return found.find((d) => d.id === devId) || null;
}

// ---------------------------------------------------------------- combined

/** Run every discovery method; returns devices plus diagnostics for the PI / CLI. */
export async function scanAll({ tuyaTimeoutMs = 12000, wizTimeoutMs = 4000, includePortProbe = true, onFound } = {}) {
  const ifaces = localInterfaces();
  const [wiz, tuya] = await Promise.all([
    scanWiz({ timeoutMs: wizTimeoutMs, onFound }),
    scanTuya({ timeoutMs: tuyaTimeoutMs, onFound }),
  ]);

  let tuyaPorts = [];
  if (includePortProbe && tuya.length === 0) tuyaPorts = await probeTuyaPorts();

  for (const dev of wiz) {
    dev.caps = await wizCapabilities(dev.ip).catch(() => null);
  }

  return { interfaces: ifaces, wiz, tuya, tuyaPortCandidates: tuyaPorts };
}
