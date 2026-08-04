// A fake WiZ bulb: answers getPilot/setPilot/getSystemConfig on UDP 38899 so the
// driver, manager and icon pipeline can be exercised without hardware.

import dgram from 'dgram';

export function startFakeWiz({ address = '127.0.0.1', port = 38899, mac = 'a8bb50fake01' } = {}) {
  const pilot = { mac, state: false, sceneId: 0, temp: 3000, dimming: 40, r: 0, g: 0, b: 0, rssi: -55 };
  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  const seen = [];
  // ACK-but-ignore: the next N setPilot commands reply success without applying anything —
  // the real-world failure where a bulb acknowledges a write and does nothing.
  let ignoreSets = 0;

  sock.on('message', (msg, rinfo) => {
    let req;
    try { req = JSON.parse(msg.toString()); } catch { return; }
    seen.push(req);

    let result;
    switch (req.method) {
      case 'getPilot':
        result = { ...pilot };
        break;
      case 'setPilot':
        if (ignoreSets > 0) {
          ignoreSets--;
          result = { success: true }; // lie: acknowledged, not applied
          break;
        }
        Object.assign(pilot, req.params || {});
        if (req.params?.sceneId) { pilot.r = 0; pilot.g = 0; pilot.b = 0; }
        result = { success: true };
        break;
      case 'getSystemConfig':
        result = { mac, moduleName: 'ESP01_SHRGB1C_31', fwVersion: '1.25.0', homeId: 1 };
        break;
      case 'getModelConfig':
        result = { cctRange: [2200, 2700, 6500, 6500] };
        break;
      case 'registration':
        result = { mac, success: true };
        break;
      default:
        result = { success: true };
    }

    const reply = Buffer.from(JSON.stringify({ method: req.method, env: 'pro', result }));
    sock.send(reply, 0, reply.length, rinfo.port, rinfo.address);
  });

  return new Promise((resolve) => {
    sock.bind(port, address, () =>
      resolve({ socket: sock, pilot, seen, setIgnoreSets: (n) => { ignoreSets = n; }, close: () => sock.close() })
    );
  });
}
