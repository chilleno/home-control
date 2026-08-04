// Shared device + group registry. One store for the whole plugin, so bulbs are
// configured once instead of per key. Persisted next to the plugin (never in git —
// it holds Tuya local keys).

import { readFileSync, writeFileSync, existsSync, renameSync, statSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
// HOME_CONTROL_REGISTRY lets tests (and a second profile) point somewhere else.
export const REGISTRY_PATH = process.env.HOME_CONTROL_REGISTRY || join(__dirname, '..', 'registry.json');

const EMPTY = { version: 1, devices: [], groups: [] };

let cache = null;
let cacheMtime = 0;

function fileMtime() {
  try {
    return statSync(REGISTRY_PATH).mtimeMs;
  } catch {
    return 0;
  }
}

export function load({ force = false } = {}) {
  // Reload when the file changed underneath us (CLI import, reinstall, second process).
  const mtime = fileMtime();
  if (cache && !force && mtime === cacheMtime) return cache;
  if (!existsSync(REGISTRY_PATH)) {
    cache = structuredClone(EMPTY);
    cacheMtime = 0;
    return cache;
  }
  cacheMtime = mtime;
  try {
    const data = JSON.parse(readFileSync(REGISTRY_PATH, 'utf8'));
    cache = { ...structuredClone(EMPTY), ...data };
    cache.devices ||= [];
    cache.groups ||= [];
  } catch {
    cache = structuredClone(EMPTY);
  }
  return cache;
}

export function save(data = cache) {
  cache = data;
  const tmp = `${REGISTRY_PATH}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  renameSync(tmp, REGISTRY_PATH);
  cacheMtime = fileMtime();
  return data;
}

export function listDevices() {
  return load().devices;
}

export function getDevice(id) {
  return listDevices().find((d) => d.id === id) || null;
}

/** Stable id: WiZ keyed by MAC (survives DHCP changes), Tuya by device id. */
export function deviceId(dev) {
  if (dev.id) return dev.id;
  if (dev.kind === 'wiz') return `wiz:${(dev.mac || dev.ip || '').replace(/[^a-z0-9]/gi, '').toLowerCase()}`;
  return `tuya:${dev.devId || dev.gwId || dev.ip}`;
}

export function upsertDevice(dev) {
  const reg = load();
  const id = deviceId(dev);
  const idx = reg.devices.findIndex((d) => d.id === id);
  const merged = { ...(idx >= 0 ? reg.devices[idx] : {}), ...dev, id };
  merged.name ||= defaultName(merged);
  if (idx >= 0) reg.devices[idx] = merged;
  else reg.devices.push(merged);
  save(reg);
  return merged;
}

export function removeDevice(id) {
  const reg = load();
  reg.devices = reg.devices.filter((d) => d.id !== id);
  for (const g of reg.groups) g.deviceIds = g.deviceIds.filter((d) => d !== id);
  save(reg);
}

function defaultName(dev) {
  if (dev.kind === 'wiz') return `WiZ ${dev.ip || dev.mac || ''}`.trim();
  return `Tuya ${dev.ip || dev.devId || ''}`.trim();
}

export function listGroups() {
  return load().groups;
}

export function upsertGroup(group) {
  const reg = load();
  const id = group.id || `group:${Date.now().toString(36)}`;
  const idx = reg.groups.findIndex((g) => g.id === id);
  const merged = { ...(idx >= 0 ? reg.groups[idx] : {}), ...group, id, deviceIds: group.deviceIds || [] };
  if (idx >= 0) reg.groups[idx] = merged;
  else reg.groups.push(merged);
  save(reg);
  return merged;
}

export function removeGroup(id) {
  const reg = load();
  reg.groups = reg.groups.filter((g) => g.id !== id);
  save(reg);
}

/**
 * Resolve a key's target into concrete device records.
 * 'all' → every device; 'group:x' → that group's members; otherwise a single device.
 */
export function resolveTarget(targetId) {
  if (!targetId) return [];
  if (targetId === 'all') return listDevices();
  if (targetId.startsWith('group:')) {
    const group = listGroups().find((g) => g.id === targetId);
    if (!group) return [];
    return group.deviceIds.map(getDevice).filter(Boolean);
  }
  const dev = getDevice(targetId);
  return dev ? [dev] : [];
}

export function targetLabel(targetId) {
  if (targetId === 'all') return 'All lights';
  if (targetId?.startsWith('group:')) return listGroups().find((g) => g.id === targetId)?.name || 'Group';
  return getDevice(targetId)?.name || 'Unassigned';
}

/** Tuya Cloud project credentials, so keys can be refreshed without re-typing them. */
export function getCloudConfig() {
  const { cloud } = load();
  return cloud || null;
}

export function setCloudConfig(cloud) {
  const reg = load();
  reg.cloud = { ...(reg.cloud || {}), ...cloud };
  save(reg);
  return reg.cloud;
}

/**
 * Merge cloud devices (id + local key) into the registry.
 * A device already found on the LAN keeps its ip and protocol version; a device only
 * known to the cloud is still stored, so a later scan just fills in its address.
 */
export function importCloudDevices(devices, { prune = true } = {}) {
  let withKey = 0;
  let matched = 0;
  const keyless = [];
  const seen = new Set();

  for (const d of devices || []) {
    if (!d.id) continue;
    seen.add(d.id);
    if (!d.localKey) {
      keyless.push(d.name || d.id);
      continue;
    }
    const existing = getDevice(`tuya:${d.id}`);
    // The Tuya app is the source of truth for names — a rename there must show up here.
    // The only exception is a name the user set inside this plugin (nameSource: 'user').
    const keepLocalName = existing?.nameSource === 'user';
    upsertDevice({
      kind: 'tuya',
      devId: d.id,
      localKey: d.localKey,
      name: keepLocalName ? existing.name : d.name || existing?.name,
      nameSource: keepLocalName ? 'user' : 'cloud',
      ip: existing?.ip,
      protoVersion: existing?.protoVersion,
      productKey: d.productId || existing?.productKey,
    });
    withKey++;
    if (existing) matched++;
  }

  // A bulb deleted in the phone app disappears from the account — drop it here too,
  // otherwise the list keeps showing devices that can never respond again.
  const removed = [];
  if (prune && seen.size) {
    for (const dev of [...listDevices()]) {
      if (dev.kind !== 'tuya' || !dev.devId || seen.has(dev.devId)) continue;
      removed.push(dev.name || dev.devId);
      removeDevice(dev.id);
    }
  }

  return { imported: withKey, matched, keyless, removed };
}

/**
 * Merge a tinytuya wizard `devices.json` into the registry — that file is the only
 * practical source of Tuya local keys. Matches on device id, so a prior LAN scan
 * (which supplies ip + protocol version) is complemented rather than overwritten.
 */
export function importTinytuya(path) {
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  const entries = Array.isArray(raw) ? raw : raw.devices || [];
  let imported = 0;
  for (const e of entries) {
    const devId = e.id || e.gwId;
    if (!devId) continue;
    const key = e.key || e.local_key || e.localKey;
    if (!key) continue;
    upsertDevice({
      kind: 'tuya',
      devId,
      localKey: key,
      ip: e.ip || getDevice(`tuya:${devId}`)?.ip,
      protoVersion: String(e.version || e.ver || getDevice(`tuya:${devId}`)?.protoVersion || '3.3'),
      name: e.name || undefined,
      productKey: e.productKey || e.product_id,
    });
    imported++;
  }
  return imported;
}
