// Tuya Cloud signing + registry merge checks. No network, no credentials.
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

process.env.HOME_CONTROL_REGISTRY = join(mkdtempSync(join(tmpdir(), 'home-control-cloud-')), 'registry.json');

const { signRequest, buildPath, REGIONS, parseSpecification } = await import('../plugin/tuya-cloud.js');
const { localInterfaces, subnetHosts } = await import('../plugin/discovery.js');
const registry = await import('../plugin/registry.js');

let failures = 0;
function check(name, condition, detail = '') {
  const ok = Boolean(condition);
  if (!ok) failures++;
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}

// --- signing ---------------------------------------------------------------
const base = { method: 'GET', path: '/v1.0/token?grant_type=1', clientId: 'abc123', clientSecret: 'secret', t: '1700000000000' };
const sig = signRequest(base);

check('signature is 64 uppercase hex chars', /^[0-9A-F]{64}$/.test(sig), sig.slice(0, 16) + '…');
check('signature is deterministic', signRequest(base) === sig);
check('signature changes with the path', signRequest({ ...base, path: '/v1.0/token?grant_type=2' }) !== sig);
check('signature changes with the timestamp', signRequest({ ...base, t: '1700000000001' }) !== sig);
check('signature changes with the secret', signRequest({ ...base, clientSecret: 'other' }) !== sig);
check('access token participates in the signature', signRequest({ ...base, accessToken: 'tok' }) !== sig);
check('body participates in the signature', signRequest({ ...base, method: 'POST', body: '{"a":1}' }) !== signRequest({ ...base, method: 'POST' }));

// --- query building --------------------------------------------------------
check('query params are sorted', buildPath('/x', { size: 100, last_row_key: 'k' }) === '/x?last_row_key=k&size=100', buildPath('/x', { size: 100, last_row_key: 'k' }));
check('empty query leaves the path alone', buildPath('/x', {}) === '/x');
check('null params are dropped', buildPath('/x', { a: 1, b: null }) === '/x?a=1');
check('every region has a host', Object.values(REGIONS).every((r) => /^https:\/\//.test(r.host)));

// --- interface selection ---------------------------------------------------
const ifaces = localInterfaces();
check('no link-local interface is ever swept', ifaces.every((i) => !i.address.startsWith('169.254.')), JSON.stringify(ifaces.map((i) => i.address)));
check('no interface wider than a /22 is swept', ifaces.every((i) => subnetHosts(i.address, i.netmask).length <= 1024));
check('a /24 still yields its 254 hosts', subnetHosts('192.0.2.4', '255.255.255.0').length === 254);

// --- specification parsing (fixture copied from the real dj bulbs) ---------
const DJ_SPEC = {
  category: 'dj',
  functions: [
    { code: 'switch_led', dp_id: 20, type: 'Boolean', values: '{}' },
    { code: 'work_mode', dp_id: 21, type: 'Enum', values: '{"range":["white","colour","scene","music"]}' },
    { code: 'bright_value_v2', dp_id: 22, type: 'Integer', values: '{"min":10,"max":1000,"scale":0,"step":1}' },
    { code: 'temp_value_v2', dp_id: 23, type: 'Integer', values: '{"min":0,"max":1000,"scale":0,"step":1}' },
    { code: 'colour_data_v2', dp_id: 24, type: 'Json', values: '{"h":{"min":0,"max":360},"s":{"min":0,"max":1000},"v":{"min":0,"max":1000}}' },
    { code: 'scene_data_v2', dp_id: 25, type: 'Json', values: '{"scene_num":{"min":1,"max":8}}' },
  ],
  status: [],
};

const parsed = parseSpecification(DJ_SPEC);
check('dps map comes from the spec', JSON.stringify(parsed.dps) === JSON.stringify({ power: '20', mode: '21', bright: '22', temp: '23', colour: '24', scene: '25' }), JSON.stringify(parsed.dps));
check('v2 bulbs are not flagged legacy', parsed.dpsLegacy === false);
check('brightness range read from the spec', parsed.spec.bright[0] === 10 && parsed.spec.bright[1] === 1000);
check('colour scale read from the spec', parsed.spec.colour.sMax === 1000 && parsed.spec.colour.vMax === 1000);
check('capabilities detected', parsed.spec.hasColour && parsed.spec.hasTemp && parsed.spec.hasScene);
check('work modes captured', parsed.spec.modes.join(',') === 'white,colour,scene,music');

// a legacy bulb with different dp ids must map to its own numbers, not the v2 defaults
const legacySpec = parseSpecification({
  category: 'dj',
  functions: [
    { code: 'switch_led', dp_id: 1, type: 'Boolean', values: '{}' },
    { code: 'work_mode', dp_id: 2, type: 'Enum', values: '{"range":["white","colour"]}' },
    { code: 'bright_value', dp_id: 3, type: 'Integer', values: '{"min":25,"max":255}' },
    { code: 'temp_value', dp_id: 4, type: 'Integer', values: '{"min":0,"max":255}' },
    { code: 'colour_data', dp_id: 5, type: 'Json', values: '{"s":{"max":255},"v":{"max":255}}' },
  ],
  status: [],
});
check('legacy bulb maps to its own dp ids', legacySpec.dps.power === '1' && legacySpec.dps.bright === '3');
check('legacy bulb is flagged legacy with its own ranges', legacySpec.dpsLegacy === true && legacySpec.spec.bright[1] === 255);
check('a spec without a switch is rejected', parseSpecification({ functions: [], status: [] }) === null);

// --- registry merge --------------------------------------------------------
// a device already discovered on the LAN keeps its address and protocol version
registry.upsertDevice({ kind: 'tuya', devId: 'dev1', ip: '192.0.2.5', protoVersion: '3.4' });
const result = registry.importCloudDevices([
  { id: 'dev1', name: 'Desk bulb', localKey: 'KEY1', productId: 'p1' },
  { id: 'dev2', name: 'Cloud only', localKey: 'KEY2' },
  { id: 'dev3', name: 'No key here', localKey: null },
]);

const dev1 = registry.getDevice('tuya:dev1');
check('LAN device gains its key', dev1?.localKey === 'KEY1');
check('LAN device keeps ip and protocol version', dev1?.ip === '192.0.2.5' && dev1?.protoVersion === '3.4', JSON.stringify(dev1));
check('cloud-only device is stored too', registry.getDevice('tuya:dev2')?.localKey === 'KEY2');
check('keyless devices are reported, not stored', !registry.getDevice('tuya:dev3') && result.keyless.length === 1, JSON.stringify(result));
check('counts are right', result.imported === 2 && result.matched === 1, JSON.stringify(result));

// renaming a bulb in the Tuya app must propagate here
registry.importCloudDevices([{ id: 'dev1', name: 'Renamed In App', localKey: 'KEY1' }], { prune: false });
check('a rename in the Tuya app propagates', registry.getDevice('tuya:dev1')?.name === 'Renamed In App', registry.getDevice('tuya:dev1')?.name);

// ...but a name the user set in the plugin must survive a cloud sync
registry.upsertDevice({ id: 'tuya:dev1', name: 'My Desk', nameSource: 'user' });
registry.importCloudDevices([{ id: 'dev1', name: 'Renamed Again', localKey: 'KEY1' }], { prune: false });
check('a name set in the plugin is not overwritten', registry.getDevice('tuya:dev1')?.name === 'My Desk', registry.getDevice('tuya:dev1')?.name);

// a bulb deleted in the phone app must disappear from the registry on the next fetch
registry.upsertGroup({ id: 'group:g1', name: 'G', deviceIds: ['tuya:dev1', 'tuya:dev2'] });
const second = registry.importCloudDevices([{ id: 'dev1', name: 'Desk bulb', localKey: 'KEY1' }]);
check('a device removed from the Tuya account is pruned', !registry.getDevice('tuya:dev2'), JSON.stringify(second.removed));
check('the surviving device is untouched', registry.getDevice('tuya:dev1')?.localKey === 'KEY1');
check('pruned devices drop out of groups too', !registry.listGroups()[0].deviceIds.includes('tuya:dev2'), JSON.stringify(registry.listGroups()[0].deviceIds));
check('pruning is reported', second.removed.length === 1);

// an empty cloud reply must never wipe the registry
const guard = registry.importCloudDevices([]);
check('an empty cloud response prunes nothing', Boolean(registry.getDevice('tuya:dev1')) && guard.removed.length === 0);

registry.setCloudConfig({ region: 'eu', clientId: 'abc', clientSecret: 's3cret' });
check('cloud credentials round trip', registry.getCloudConfig()?.clientSecret === 's3cret');

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
