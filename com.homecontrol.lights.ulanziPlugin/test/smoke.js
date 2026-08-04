// End-to-end smoke test against a fake WiZ bulb (no hardware, no network).
//   pnpm test
import { mkdtempSync, writeFileSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const dir = mkdtempSync(join(tmpdir(), 'home-control-'));
process.env.HOME_CONTROL_REGISTRY = join(dir, 'registry.json');

const { startFakeWiz } = await import('./fake-wiz.js');
const registry = await import('../plugin/registry.js');
const { DeviceManager } = await import('../plugin/state.js');
const icons = await import('../plugin/icons.js');

let failures = 0;
function check(name, condition, detail = '') {
  const ok = Boolean(condition);
  if (!ok) failures++;
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}

const bulb = await startFakeWiz({ address: '127.0.0.1' });

registry.upsertDevice({ kind: 'wiz', ip: '127.0.0.1', mac: 'a8bb50fake01', name: 'Fake Desk' });
registry.upsertGroup({ id: 'group:test', name: 'Test group', deviceIds: registry.listDevices().map((d) => d.id) });

const manager = new DeviceManager({ log: (m) => console.log(`  log: ${m}`) });
manager.sync();
const [device] = manager.resolve('all');
check('registry resolves the device', Boolean(device), device?.id);

const initial = await device.refresh();
check('reads initial state', initial?.reachable === true && initial.on === false, JSON.stringify(initial));

await device.setPower(true);
check('turns on', bulb.pilot.state === true);

await device.toggle();
check('toggles back off', bulb.pilot.state === false);

await device.setBrightness(75);
check('sets brightness', bulb.pilot.dimming === 75 && bulb.pilot.state === true, `dimming=${bulb.pilot.dimming}`);

await device.setBrightness(2);
check('clamps brightness to the WiZ minimum', bulb.pilot.dimming === 10, `dimming=${bulb.pilot.dimming}`);

await device.setColor({ r: 255, g: 0, b: 128 }, 60);
check('sets colour', bulb.pilot.r === 255 && bulb.pilot.b === 128 && bulb.pilot.dimming === 60);

await device.setKelvin(4200, 80);
check('sets white temperature', bulb.pilot.temp === 4200 && bulb.pilot.dimming === 80);

await device.setScene(12, { brightness: 50 });
check('sets scene', bulb.pilot.sceneId === 12 && bulb.pilot.dimming === 50);

const caps = await device.probeCapabilities();
check('detects RGB capability', caps.rgb === true && caps.tunableWhite === true, caps.moduleName);

const applied = await manager.apply('group:test', (d) => d.setPower(false));
check('group apply reaches every member', applied.length === 1 && applied[0].ok === true);

await manager.pollAll();
const agg = manager.aggregate('all');
check('aggregate reports the group state', agg && agg.on === false && agg.count === 1, JSON.stringify(agg));

const iconOff = icons.renderLight({ name: 'Fake Desk', state: manager.aggregate('all') });
await device.setPower(true);
await device.refresh();
const iconOn = icons.renderLight({ name: 'Fake Desk', state: manager.aggregate('all') });
check('icon changes with state', iconOff !== iconOn);

// unreachable path
const missing = registry.upsertDevice({ kind: 'wiz', ip: '127.0.0.9', mac: 'a8bb50fake02', name: 'Gone' });
manager.sync();
const goneState = await manager.get(missing.id).refresh();
check('marks an unreachable bulb', goneState?.reachable === false);

const results = await manager.apply(missing.id, (d) => d.setPower(true));
check('apply reports failure instead of throwing', results.length === 1 && results[0].ok === false, results[0]?.error);

// stale cache must not hide a fresh reading
device.state.ts = Date.now() - 60_000;
device.state.on = false;
const fresh = await manager.freshAggregate('all', { maxAgeMs: 1000 });
check('freshAggregate refreshes stale state', fresh && fresh.on === true, JSON.stringify(fresh));

// registry edited by another process (CLI import, reinstall) must be picked up
const raw = JSON.parse(readFileSync(process.env.HOME_CONTROL_REGISTRY, 'utf8'));
raw.devices[0].name = 'Renamed Outside';
writeFileSync(process.env.HOME_CONTROL_REGISTRY, JSON.stringify(raw, null, 2));
check('registry reloads after an external write', registry.getDevice(device.id).name === 'Renamed Outside', registry.getDevice(device.id).name);

// re-discovery must never hand one device another device's address
const twin = registry.upsertDevice({ kind: 'tuya', devId: 'twin', localKey: 'k', name: 'Twin' });
registry.upsertDevice({ id: device.id, ip: '127.0.0.1' });
manager.sync();
const taken = new Set(registry.listDevices().filter((d) => d.id !== twin.id && d.ip).map((d) => d.ip));
check('a sibling address is excluded from handshake candidates', taken.has('127.0.0.1'));
const twinRecord = registry.getDevice(twin.id);
check('an address-less device stays address-less until proven', !twinRecord.ip, String(twinRecord.ip));

// --- command verification: a bulb that ACKs-but-ignores is caught -----------
{
  await device.setPower(true);
  await device.refresh();
  bulb.setIgnoreSets(1); // first off-command is acknowledged and ignored
  const res = await manager.apply(device.id, (d) => d.setPower(false), { expect: { on: false } });
  check('an ignored off-command is retried and lands', res[0].ok === true && bulb.pilot.state === false, JSON.stringify(res[0]));

  await device.setPower(true);
  await device.refresh();
  bulb.setIgnoreSets(2); // both the command and its retry are swallowed
  const res2 = await manager.apply(device.id, (d) => d.setPower(false), { expect: { on: false } });
  check('a twice-ignored command fails loudly instead of silently', res2[0].ok === false && /did not confirm/.test(res2[0].error || ''), JSON.stringify(res2[0]));
  bulb.setIgnoreSets(0);
  await device.setPower(false);
  await device.refresh();
}

// --- outage bookkeeping: unreachableSince, offlineSince, recovery log -------
{
  const logged = [];
  const w2 = new DeviceManager({ log: (m) => logged.push(m) });
  w2.sync();
  const gone = w2.get(missing.id);
  await w2.pollAll(); // 127.0.0.9 times out → unreachable
  check('an outage is timestamped', w2.unreachableSince.has(missing.id));
  const aggOut = w2.aggregate(missing.id);
  check('aggregate exposes offlineSince', typeof aggOut?.offlineSince === 'number', String(aggOut?.offlineSince));
  gone.ip = '127.0.0.1'; // the bulb "comes back" (as the fake)
  await w2.pollAll();
  check('recovery clears the outage and logs it',
    !w2.unreachableSince.has(missing.id) && logged.some((m) => /back online after \d+s/.test(m)), logged.join(' | '));
  w2.stop();
}

// --- offline key rendering ---------------------------------------------------
{
  const decode = (url) => Buffer.from(url.split(',')[1], 'base64').toString();
  const outage = { on: false, reachable: false, offlineSince: Date.now() - 120_000 };
  const blip = { on: false, reachable: false, offlineSince: Date.now() - 5_000 };
  const offlineIcon = icons.renderLight({ name: 'Gone', state: outage });
  check('a long outage renders the OFFLINE key', decode(offlineIcon).includes('OFFLINE') && decode(offlineIcon).includes('power-cycle?'));
  check('a short blip keeps the normal key', !decode(icons.renderLight({ name: 'Gone', state: blip })).includes('OFFLINE'));
  check('brightness key goes OFFLINE too', decode(icons.renderBrightness({ name: 'Gone', state: outage })).includes('OFFLINE'));
  check('preset key goes OFFLINE too', decode(icons.renderPreset({ name: 'Gone', preset: { type: 'temp', kelvin: 2700 }, on: false, unreachable: true, offlineSince: outage.offlineSince })).includes('OFFLINE'));
}

// --- tuya verification uses push frames, never a query ----------------------
{
  const rec = registry.upsertDevice({
    kind: 'tuya', devId: 'vt1', localKey: '0123456789abcdef', ip: '127.0.0.2', name: 'VerifyTuya',
    protoVersion: '3.3', dps: { power: '20', mode: '21', bright: '22', temp: '23', colour: '24', scene: '25' }, dpsLegacy: false,
  });
  const w3 = new DeviceManager({ log: () => {} });
  w3.sync();
  const drv = w3.get(rec.id);
  let gets = 0;
  const sent = [];
  drv.lastOkAt = Date.now();
  drv.device = {
    isConnected: () => true,
    get: async () => { gets++; return { dps: {} }; },
    set: async (o) => { sent.push(o.data); drv.ingest(o.data); }, // bulb echoes the write
    disconnect: async () => {},
  };
  const ok = await w3.apply(rec.id, (d) => d.setPower(true), { expect: { on: true } });
  check('tuya verification passes on the echo frame without any query', ok[0].ok === true && gets === 0, `gets=${gets}`);

  let lies = 1;
  const sent2 = [];
  drv.device.set = async (o) => { sent2.push(o.data); drv.ingest(lies-- > 0 ? { 20: false } : o.data); };
  const retried = await w3.apply(rec.id, (d) => d.setPower(true), { expect: { on: true } });
  check('a contradicting frame triggers exactly one re-send', retried[0].ok === true && sent2.length === 2, `sends=${sent2.length}`);
  check('still no query on the verification path', gets === 0, `gets=${gets}`);
  w3.stop();
  registry.removeDevice(rec.id);
}

// a bulb that turns itself on (power restore, app, schedule) must be logged;
// a bulb the deck just switched on must NOT be
{
  const logged = [];
  const watcher = new DeviceManager({ log: (m) => logged.push(m) });
  watcher.sync(); // subscriber not started → wiz is covered by pollAll
  const watched = watcher.resolve(device.id)[0];

  await watcher.apply(device.id, (d) => d.setPower(false)); // emits on:false → lastOn=false
  await watcher.apply(device.id, (d) => d.setPower(true)); // deck-initiated switch-on
  check('a deck-initiated switch-on is not flagged', !logged.some((m) => /outside the deck/.test(m)), logged.join(' | '));

  await watcher.apply(device.id, (d) => d.setPower(false));
  watcher.lastCommandAt.set(device.id, Date.now() - 60_000); // pretend the deck has been idle
  bulb.pilot.state = true; // the bulb comes on by itself
  watched.state.ts = 0; // make the cache stale so pollAll really reads the bulb
  await watcher.pollAll();
  check('a self-on is logged with a cause hint', logged.some((m) => /outside the deck/.test(m)), logged.join(' | '));
  watcher.stop();
}

manager.stop();
bulb.close();

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
