#!/usr/bin/env node
// Terminal diagnostics for the Home Control plugin.
//
//   pnpm scan                       find WiZ + Tuya devices on every local interface
//   pnpm scan --save                ...and add them to the registry
//   pnpm scan --json                machine-readable
//   pnpm cli list                   show the registry
//   pnpm cli cloud <region> <id> <secret>   fetch Tuya local keys from the cloud project
//   pnpm cli import <devices.json>  merge tinytuya wizard output (Tuya local keys)
//   pnpm try <target> <command>     e.g. `pnpm try all off`, `pnpm try wiz:abc bri 60`
//   pnpm cli schema <tuyaId>        dump a Tuya bulb's raw DPS frame

import { scanAll, localInterfaces } from './discovery.js';
import { listDevices as listCloudDevices, REGIONS } from './tuya-cloud.js';
import * as registry from './registry.js';
import { DeviceManager } from './state.js';

const argv = process.argv.slice(2);
const cmd = argv[0] || 'scan';
const flags = new Set(argv.filter((a) => a.startsWith('--')));
const args = argv.slice(1).filter((a) => !a.startsWith('--'));

const pad = (s, n) => {
  s = String(s ?? '');
  return s.length >= n ? s : s + ' '.repeat(n - s.length);
};

async function scan() {
  const ifaces = localInterfaces();
  if (!flags.has('--json')) {
    console.log('Interfaces being scanned:');
    for (const i of ifaces) console.log(`  ${pad(i.name, 6)} ${pad(i.address, 16)} mask ${pad(i.netmask, 16)} bcast ${i.broadcast}`);
    if (!ifaces.length) console.log('  (none — no active network interface)');
    console.log('\nScanning… WiZ sweep ~8s, Tuya broadcast listen 12s\n');
  }

  const result = await scanAll({});

  if (flags.has('--json')) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  console.log(`WiZ bulbs found: ${result.wiz.length}`);
  for (const d of result.wiz) {
    const caps = d.caps || {};
    const feat = [caps.rgb && 'rgb', caps.tunableWhite && 'tw', caps.dimming && 'dim'].filter(Boolean).join('/');
    console.log(`  ${pad(d.ip, 16)} mac ${pad(d.mac, 14)} ${pad(caps.moduleName || '', 20)} ${pad(feat, 12)} state=${d.state} dim=${d.dimming}`);
  }

  console.log(`\nTuya devices found: ${result.tuya.length}`);
  for (const d of result.tuya) {
    const known = registry.getDevice(`tuya:${d.id}`);
    console.log(`  ${pad(d.ip, 16)} id ${pad(d.id, 24)} v${pad(d.version, 5)} key: ${known?.localKey ? 'ok' : 'missing (run the tinytuya wizard)'}`);
  }

  if (result.tuyaPortCandidates.length) {
    console.log(`\nNo Tuya broadcasts, but TCP 6668 is open on: ${result.tuyaPortCandidates.join(', ')}`);
    console.log('(device is there but its broadcast is filtered — configure it manually)');
  }

  if (flags.has('--save')) {
    let n = 0;
    for (const d of result.wiz) {
      registry.upsertDevice({ kind: 'wiz', ip: d.ip, mac: d.mac, caps: d.caps });
      n++;
    }
    for (const d of result.tuya) {
      registry.upsertDevice({ kind: 'tuya', devId: d.id, ip: d.ip, protoVersion: d.version, productKey: d.productKey });
      n++;
    }
    console.log(`\nSaved ${n} device(s) to ${registry.REGISTRY_PATH}`);
  }

  if (!result.wiz.length && !result.tuya.length) {
    console.log('\nNothing found. Checklist:');
    console.log('  1. Are the bulbs powered (wall switch on)? WiZ answers even when the light is "off".');
    console.log('  2. Is the Mac on the same L2 network as the bulbs? Wi-Fi from another router = another subnet.');
    console.log("     Fix: join Wi-Fi (en0) to the bulbs' SSID — Ethernet keeps the internet, this scan covers both.");
    console.log('  3. Is client/AP isolation or an IoT VLAN enabled on the router? That blocks all of this.');
  }
}

async function list() {
  const devices = registry.listDevices();
  console.log(`Registry: ${registry.REGISTRY_PATH}`);
  console.log(`\nDevices (${devices.length}):`);
  for (const d of devices) {
    const extra = d.kind === 'tuya' ? `v${d.protoVersion || '?'} key:${d.localKey ? 'ok' : 'MISSING'}` : d.caps?.moduleName || '';
    console.log(`  ${pad(d.id, 26)} ${pad(d.kind, 5)} ${pad(d.name, 22)} ${pad(d.ip, 16)} ${extra}`);
  }
  const groups = registry.listGroups();
  if (groups.length) {
    console.log(`\nGroups (${groups.length}):`);
    for (const g of groups) console.log(`  ${pad(g.id, 26)} ${pad(g.name, 22)} ${g.deviceIds.length} device(s)`);
  }
}

async function importCmd() {
  const path = args[0];
  if (!path) throw new Error('usage: pnpm cli import <path/to/devices.json>');
  const n = registry.importTinytuya(path);
  console.log(`Imported ${n} Tuya device(s) with local keys into ${registry.REGISTRY_PATH}`);
}

async function tryCmd() {
  const [target, action, value] = args;
  if (!target || !action) {
    throw new Error('usage: pnpm try <deviceId|all|group:id> <on|off|toggle|state|bri N|temp K|rgb r,g,b|scene N>');
  }

  const manager = new DeviceManager({ log: (m) => console.error(`! ${m}`) });
  manager.sync();

  const devices = manager.resolve(target);
  if (!devices.length) throw new Error(`no devices for target "${target}" — run \`pnpm cli list\``);

  const run = {
    on: (d) => d.setPower(true),
    off: (d) => d.setPower(false),
    toggle: (d) => d.toggle(),
    state: (d) => d.refresh(),
    bri: (d) => d.setBrightness(Number(value)),
    temp: (d) => d.setKelvin(Number(value)),
    rgb: (d) => {
      const [r, g, b] = String(value).split(',').map(Number);
      return d.setColor({ r, g, b });
    },
    scene: (d) => d.setScene(Number(value)),
  }[action];

  if (!run) throw new Error(`unknown action "${action}"`);

  const results = await manager.apply(target, run);
  for (const r of results) {
    const name = registry.getDevice(r.id)?.name || r.id;
    if (!r.ok) console.log(`  ${pad(name, 24)} FAILED  ${r.error}`);
    else console.log(`  ${pad(name, 24)} ok      ${JSON.stringify(r.state)}`);
  }
  manager.stop();
}

async function cloud() {
  const [region, clientId, clientSecret] = args;
  const stored = registry.getCloudConfig() || {};
  const cfg = {
    region: region || stored.region || 'eu',
    clientId: clientId || stored.clientId,
    clientSecret: clientSecret || stored.clientSecret,
  };
  if (!cfg.clientId || !cfg.clientSecret) {
    throw new Error('usage: pnpm cli cloud <region> <accessId> <accessSecret>   (regions: ' + Object.keys(REGIONS).join(', ') + ')');
  }

  console.log(`Asking Tuya (${REGIONS[cfg.region]?.label || cfg.region}) for your devices…`);
  const devices = await listCloudDevices(cfg);
  const { imported, matched, keyless } = registry.importCloudDevices(devices);
  registry.setCloudConfig(cfg);

  console.log(`\n${devices.length} device(s) on the account, ${imported} with a local key, ${matched} already found on the LAN.`);
  if (keyless.length) console.log(`No key returned for: ${keyless.join(', ')}`);
  console.log(`Saved to ${registry.REGISTRY_PATH}`);
}

async function schema() {
  const id = args[0];
  const manager = new DeviceManager();
  manager.sync();
  const dev = manager.get(id);
  if (!dev) throw new Error(`unknown device "${id}"`);
  if (dev.kind !== 'tuya') throw new Error('schema dump is Tuya-only');
  const frame = await dev.probeSchema();
  console.log(JSON.stringify(frame, null, 2));
  console.log(`\nResolved DPS map: ${JSON.stringify(dev.dps)} (legacy=${dev.legacy})`);
  manager.stop();
}

const commands = { scan, list, cloud, import: importCmd, try: tryCmd, schema };
const run = commands[cmd];

if (!run) {
  console.error(`Unknown command: ${cmd}\nAvailable: ${Object.keys(commands).join(', ')}`);
  process.exit(1);
}

run().then(
  () => process.exit(0),
  (err) => {
    console.error(String(err?.message || err));
    process.exit(1);
  }
);
