// Home Control — main service. Owns the device manager, renders key icons, and
// answers the property inspectors.

import UlanziApi from './plugin-common-node/index.js';
import * as registry from './registry.js';
import { DeviceManager, OFFLINE_MS } from './state.js';
import { scanAll } from './discovery.js';
import { listDevices as listCloudDevices, describeDevice, getToken, REGIONS } from './tuya-cloud.js';
import { renderLight, renderBrightness, renderPreset, renderUnassigned } from './icons.js';

const PLUGIN_UUID = 'com.homecontrol.lights.plugin';
const ACTION = {
  light: `${PLUGIN_UUID}.light`,
  brightness: `${PLUGIN_UUID}.brightness`,
  preset: `${PLUGIN_UUID}.preset`,
};

const $UD = new UlanziApi();
const log = (msg, level = 'info') => {
  try { $UD.logMessage(`[home-control] ${msg}`, level); } catch {}
  console.log(`[home-control] ${msg}`);
};

const manager = new DeviceManager({ log: (m) => log(m, 'warn') });

/** context -> { uuid, settings } for every key currently carrying one of our actions. */
const KEYS = new Map();
/** context -> last icon data URL, so we only push on real change. */
const LAST_ICON = new Map();
/** context -> ramp bookkeeping for hold-to-dim. */
const RAMP = new Map();

let dialogContext = null;
let scanning = false;

const actionOf = (context) => ($UD.decodeContext(context) || {}).uuid || '';
const uuid0 = (context) => actionOf(context).split('.').pop();

const num = (v, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

// ------------------------------------------------------------------ rendering

function stateFor(settings) {
  const target = settings?.target;
  if (!target) return null;
  return manager.aggregate(target);
}

/**
 * A Tuya press takes a few hundred ms of encrypted round trips before the bulb reports back.
 * Without an immediate answer the key looks dead and gets pressed again — and every extra
 * press toggled the light, which is why "it only works after pressing a lot of times".
 * PENDING holds the state we expect, so the key acknowledges the press at once; the real
 * state replaces it as soon as the device answers.
 */
const PENDING = new Map(); // context -> { state, until }

function optimistic(context, state) {
  const pending = PENDING.get(context);
  if (!pending) return state;
  if (Date.now() > pending.until) {
    PENDING.delete(context);
    return state;
  }
  return { ...(state || {}), ...pending.state };
}

function predict(context, patch, ms = 4000) {
  PENDING.set(context, { state: patch, until: Date.now() + ms });
  render(context);
}

function clearPrediction(context) {
  PENDING.delete(context);
}

function iconFor(context, settings) {
  const uuid = actionOf(context);
  const target = settings?.target;
  if (!target) return renderUnassigned();

  const state = optimistic(context, stateFor(settings));
  const name = settings.label || registry.targetLabel(target);
  const count = state?.count ?? 1;

  if (uuid === ACTION.brightness) {
    const absolute = settings.mode === 'set' ? num(settings.level, 50) : null;
    return renderBrightness({
      name,
      state,
      direction: settings.mode === 'down' ? 'down' : 'up',
      step: num(settings.step, 10),
      absolute,
    });
  }

  if (uuid === ACTION.preset) {
    return renderPreset({
      name: settings.label,
      preset: presetOf(settings),
      on: state ? state.on : true,
      unreachable: state ? state.reachable === false : false,
      offlineSince: state?.offlineSince ?? null,
    });
  }

  return renderLight({ name, state, count, onCount: state?.onCount ?? (state?.on ? 1 : 0) });
}

function render(context) {
  const entry = KEYS.get(context);
  if (!entry) return;
  const icon = iconFor(context, entry.settings);
  if (LAST_ICON.get(context) === icon) return;
  LAST_ICON.set(context, icon);
  $UD.setBaseDataIcon(context, icon);
}

function renderAll() {
  for (const context of KEYS.keys()) render(context);
}

/** Re-render only the keys whose target includes the changed device. */
function renderForDevice(deviceId) {
  for (const [context, entry] of KEYS) {
    const target = entry.settings?.target;
    if (!target) continue;
    if (target === deviceId || registry.resolveTarget(target).some((d) => d.id === deviceId)) render(context);
  }
}

// ------------------------------------------------------------------ presets

function presetOf(settings) {
  const type = settings?.presetType || 'color';
  if (type === 'temp') return { type, kelvin: num(settings.kelvin, 3000), brightness: settings.brightness ? num(settings.brightness, null) : null };
  if (type === 'scene') return { type, sceneId: num(settings.sceneId, 1), brightness: settings.brightness ? num(settings.brightness, null) : null };
  return { type: 'color', rgb: hexToRgb(settings.color || '#ffb46b'), brightness: settings.brightness ? num(settings.brightness, null) : null };
}

function hexToRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
  if (!m) return { r: 255, g: 180, b: 107 };
  const int = parseInt(m[1], 16);
  return { r: (int >> 16) & 255, g: (int >> 8) & 255, b: int & 255 };
}

// ------------------------------------------------------------------ actions

async function runLight(context, settings) {
  const mode = settings.mode || 'toggle';
  const fn =
    mode === 'on' ? (d) => d.setPower(true) : mode === 'off' ? (d) => d.setPower(false) : (d) => d.toggle();

  // For a group toggle, drive every member to the same state instead of flipping each.
  if (mode === 'toggle' && (settings.target === 'all' || settings.target?.startsWith('group:'))) {
    const agg = manager.aggregate(settings.target);
    const next = !agg?.on;
    return manager.apply(settings.target, (d) => d.setPower(next), { expect: { on: next } });
  }
  // A plain toggle reads each bulb itself, so there is no single expected state to verify
  // against without racing it — on/off modes get the strict check.
  const expect = mode === 'on' ? { on: true } : mode === 'off' ? { on: false } : null;
  return manager.apply(settings.target, fn, { expect });
}

async function runBrightness(context, settings, { rampDirection } = {}) {
  const mode = rampDirection || settings.mode || 'up';
  if (mode === 'set') {
    const level = num(settings.level, 50);
    // Ramp ticks skip verification (far too chatty); a real press gets the full check.
    const expect = rampDirection ? null : { on: true, brightness: level };
    return manager.apply(settings.target, (d) => d.setBrightness(level), { expect });
  }
  const step = num(settings.step, 10) * (mode === 'down' ? -1 : 1);
  // Each device steps from its own level, so only the power-on effect is verifiable.
  const expect = rampDirection ? null : { on: true };
  return manager.apply(
    settings.target,
    async (d) => {
      const state = await d.getState({ maxAgeMs: 2000 });
      const current = state?.brightness ?? 50;
      const next = Math.max(1, Math.min(100, current + step));
      return d.setBrightness(next);
    },
    { expect }
  );
}

/** Is the light already showing this exact preset? Used to decide apply vs switch off. */
function presetMatches(state, preset) {
  if (!state?.on) return false;
  if (preset.type === 'scene') return state.sceneId != null && Number(state.sceneId) === Number(preset.sceneId);
  if (preset.type === 'temp') return !state.rgb && state.kelvin != null && Math.abs(state.kelvin - preset.kelvin) <= 200;
  if (!state.rgb) return false;
  return ['r', 'g', 'b'].every((c) => Math.abs((state.rgb[c] || 0) - (preset.rgb[c] || 0)) <= 16);
}

async function runPreset(context, settings) {
  const preset = presetOf(settings);

  // One key does both jobs: apply the colour/scene, and switch the light off when it is
  // already showing it. Pressing a *different* preset key always applies — it never
  // turns the light off, which would look like "colour doesn't work".
  if (settings.toggle !== false && settings.toggle !== 'false') {
    // 15 s, not the 3 s default: both drivers push state changes (Tuya over its live socket,
    // WiZ via syncPilot), so the cache is trustworthy, and an extra query here was a full
    // round trip on the critical path of every press.
    const current = await manager.freshAggregate(settings.target, { maxAgeMs: 15_000 });
    if (presetMatches(current, preset)) {
      $UD.toast('Already showing this — switching off');
      return manager.apply(settings.target, (d) => d.setPower(false), { expect: { on: false } });
    }
  }

  const expect = {
    on: true,
    rgb: preset.type === 'color' ? preset.rgb : null,
    kelvin: preset.type === 'temp' ? preset.kelvin : null,
    sceneId: preset.type === 'scene' ? preset.sceneId : null,
    brightness: preset.brightness ?? null,
  };
  return manager.apply(
    settings.target,
    (d) => {
      if (preset.type === 'temp') return d.setKelvin(preset.kelvin, preset.brightness);
      if (preset.type === 'scene') return d.setScene(preset.sceneId, { brightness: preset.brightness });
      return d.setColor(preset.rgb, preset.brightness);
    },
    { expect }
  );
}

/**
 * Targets with a press in flight — see dispatch(). Entries carry a deadline: a guard that
 * depends on a promise settling is a guard that can wedge the key forever if the device call
 * hangs, and that is exactly what happened in 0.5.1 (every press logged "ignored, previous
 * press still applying"). After BUSY_MAX_MS the next press goes through regardless.
 */
const BUSY = new Map();
// Worst realistic press: 1.5 s for a vanished command + re-handshake + retry.
const BUSY_MAX_MS = 4000;

/** What the key should show the instant it is pressed, before the bulb has answered. */
function predictionFor(uuid, settings) {
  const current = manager.aggregate(settings.target);

  if (uuid === ACTION.brightness) {
    if (settings.mode === 'set') return { on: true, brightness: num(settings.level, 50) };
    const step = num(settings.step, 10) * (settings.mode === 'down' ? -1 : 1);
    return { on: true, brightness: Math.max(1, Math.min(100, (current?.brightness ?? 50) + step)) };
  }

  if (uuid === ACTION.preset) {
    const preset = presetOf(settings);
    const toggles = settings.toggle !== false && settings.toggle !== 'false';
    if (toggles && presetMatches(current, preset)) return { on: false };
    return {
      on: true,
      rgb: preset.type === 'color' ? preset.rgb : null,
      kelvin: preset.type === 'temp' ? preset.kelvin : null,
      sceneId: preset.type === 'scene' ? preset.sceneId : null,
    };
  }

  if (settings.mode === 'on') return { on: true };
  if (settings.mode === 'off') return { on: false };
  const next = !current?.on;
  return { on: next, onCount: next ? current?.count ?? 1 : 0 };
}

async function dispatch(context) {
  const entry = KEYS.get(context);
  if (!entry) return;
  const settings = entry.settings || {};

  if (!settings.target) {
    $UD.toast('Pick a light in the key settings first');
    $UD.showAlert(context);
    return;
  }

  // The target can disappear (deleted in the Tuya app, then pruned here). Without this
  // the press resolves to zero devices and silently does nothing.
  if (!manager.resolve(settings.target).length) {
    log(`press ${uuid0(context)} → ${settings.target}: target no longer exists`, 'warn');
    $UD.toast('That light is gone from your account — pick another in the key settings');
    $UD.showAlert(context);
    LAST_ICON.delete(context);
    $UD.setBaseDataIcon(context, renderUnassigned('Missing'));
    return;
  }

  const uuid = actionOf(context);

  // Persistent outage (≥90 s unreachable): the command is doomed, so say what actually
  // fixes it instead of failing silently. A bulb in this state survived the overnight
  // router blip with a hung network stack — only power at the wall resets it.
  const agg = manager.aggregate(settings.target);
  if (agg && agg.reachable === false && agg.offlineSince && Date.now() - agg.offlineSince > OFFLINE_MS) {
    const since = new Date(agg.offlineSince).toTimeString().slice(0, 5);
    const known = registry.listDevices();
    const everythingOut = known.length > 1 && known.every((d) => manager.unreachableSince.has(d.id));
    const message = everythingOut
      ? 'All lights are unreachable — this looks like a Wi-Fi/router problem, check the router'
      : `"${registry.targetLabel(settings.target)}" unreachable since ${since} — power-cycle it at the wall switch`;
    log(`press ${uuid.split('.').pop()} → ${settings.target}: offline since ${since}, told the user to power-cycle`, 'warn');
    $UD.toast(message);
    $UD.showAlert(context);
    render(context);
    return;
  }

  // One light, one press at a time. Two overlapping presses each sent their own frame
  // sequence, the frames interleaved, and the bulb ended up wherever the last frame left
  // it — the "sometimes it doesn't work" case.
  const busyUntil = BUSY.get(settings.target) || 0;
  if (Date.now() < busyUntil) {
    log(`press ${uuid.split('.').pop()} → ${settings.target}: ignored, previous press still applying`, 'warn');
    return;
  }

  predict(context, predictionFor(uuid, settings));

  const job =
    uuid === ACTION.brightness
      ? runBrightness(context, settings)
      : uuid === ACTION.preset
        ? runPreset(context, settings)
        : runLight(context, settings);
  BUSY.set(settings.target, Date.now() + BUSY_MAX_MS);

  let results;
  try {
    results = await job;
  } catch (error) {
    // manager.apply() never rejects, so this is a bug or a hung driver call — report it
    // instead of leaving the key silent.
    log(`press ${uuid.split('.').pop()} → ${settings.target}: ${error?.message || error}`, 'warn');
    $UD.showAlert(context);
    $UD.toast(error?.message || 'Light did not respond');
    results = [];
  } finally {
    BUSY.delete(settings.target);
    clearPrediction(context);
  }

  // 'warn' on purpose: Studio's log file drops info-level lines, and a press that does
  // nothing is exactly the case we need a record of.
  log(
    `press ${uuid.split('.').pop()} → ${settings.target} ${JSON.stringify(presetOf(settings))}: ` +
      (results || []).map((r) => `${r.id}=${r.ok ? JSON.stringify(r.state) : `FAIL ${r.error}`}`).join(', '),
    'warn'
  );

  const failed = (results || []).filter((r) => !r.ok);
  if (failed.length) {
    $UD.showAlert(context);
    $UD.toast(failed[0].error || 'Light did not respond');
    const offline = failed.find((r) => /not been found on your network/i.test(r.error || ''));
    if (offline) log(`${registry.getDevice(offline.id)?.name || offline.id} has no LAN address yet`, 'warn');
  }
  render(context);
}

// ------------------------------------------------------------------ hold-to-ramp

function startRamp(context, settings) {
  if (RAMP.has(context)) return;
  const direction = settings.mode === 'down' ? 'down' : 'up';
  const entry = { fired: false, timer: null, delay: null };

  entry.delay = setTimeout(() => {
    entry.timer = setInterval(async () => {
      entry.fired = true;
      await runBrightness(context, { ...settings, step: num(settings.step, 10) / 2 }, { rampDirection: direction }).catch(() => {});
      render(context);
    }, 220);
  }, 450);

  RAMP.set(context, entry);
}

function stopRamp(context) {
  const entry = RAMP.get(context);
  if (!entry) return false;
  clearTimeout(entry.delay);
  clearInterval(entry.timer);
  RAMP.delete(context);
  if (entry.fired) {
    // A ramp happened — swallow the click that Studio reports on release.
    RAMP.set(`${context}::swallow`, { until: Date.now() + 800 });
  }
  return entry.fired;
}

function shouldSwallow(context) {
  // Studio may deliver `run` either before or after `keyup`, so check both the
  // still-active ramp and the flag stopRamp leaves behind.
  const active = RAMP.get(context);
  if (active?.fired) return true;
  const flag = RAMP.get(`${context}::swallow`);
  if (!flag) return false;
  RAMP.delete(`${context}::swallow`);
  return Date.now() < flag.until;
}

// ------------------------------------------------------------------ property inspector

function sendDevices(context, extra = {}) {
  $UD.sendToPropertyInspector(
    {
      cmd: 'devices',
      devices: registry.listDevices().map((d) => ({
        id: d.id,
        kind: d.kind,
        name: d.name,
        ip: d.ip,
        hasKey: d.kind !== 'tuya' || Boolean(d.localKey),
        onLan: Boolean(d.ip),
        caps: d.caps || null,
      })),
      groups: registry.listGroups(),
      ...extra,
    },
    context
  );
}

async function handleScan(context) {
  if (scanning) {
    $UD.toast('Scan already running…');
    return;
  }
  scanning = true;
  $UD.toast('Scanning the network for lights…');
  try {
    const result = await scanAll({});
    for (const d of result.wiz) registry.upsertDevice({ kind: 'wiz', ip: d.ip, mac: d.mac, caps: d.caps });
    for (const d of result.tuya) {
      registry.upsertDevice({ kind: 'tuya', devId: d.id, ip: d.ip, protoVersion: d.version, productKey: d.productKey });
    }

    // A LAN scan cannot tell "deleted in the app" from "switched off", so re-ask the
    // cloud when we have credentials: that is the only authority on which Tuya devices
    // still exist, and it keeps the list in step with the phone app.
    let removed = [];
    const cloud = registry.getCloudConfig();
    if (cloud?.clientId && cloud?.clientSecret) {
      try {
        const cloudDevices = await listCloudDevices(cloud);
        ({ removed } = registry.importCloudDevices(cloudDevices));
      } catch (cloudError) {
        log(`cloud refresh during scan failed: ${cloudError?.message}`, 'warn');
      }
    }

    manager.sync();
    const total = result.wiz.length + result.tuya.length;
    const removedNote = removed.length ? `, removed ${removed.length} deleted in the Tuya app` : '';
    $UD.toast(total ? `Found ${total} light(s)${removedNote}` : `No lights found on this network${removedNote}`);
    sendDevices(context, { scanned: true, interfaces: result.interfaces, tuyaPortCandidates: result.tuyaPortCandidates });
    renderAll();
  } catch (e) {
    log(`scan failed: ${e?.message}`, 'error');
    $UD.toast(`Scan failed: ${e?.message || 'unknown error'}`);
    sendDevices(context, { scanned: true });
  } finally {
    scanning = false;
  }
}

function handleSendToPlugin(msg) {
  // sendToPlugin wraps the PI's object in `payload` (see plugin-common-node/libs/ulanziApi.js).
  const payload = msg?.payload || msg?.param || {};
  const context = msg?.context;

  switch (payload.cmd) {
    case 'getDevices':
      sendDevices(context);
      break;

    case 'scan':
      handleScan(context);
      break;

    case 'importKeys':
      dialogContext = context;
      $UD.selectFileDialog('file(*.json)');
      break;

    case 'getCloudConfig': {
      const cloud = registry.getCloudConfig() || {};
      $UD.sendToPropertyInspector(
        {
          cmd: 'cloudConfig',
          regions: Object.entries(REGIONS).map(([id, r]) => ({ id, label: r.label })),
          region: cloud.region || 'eu',
          clientId: cloud.clientId || '',
          hasSecret: Boolean(cloud.clientSecret),
        },
        context
      );
      break;
    }

    case 'fetchCloudKeys':
      fetchCloudKeys(context, payload);
      break;

    case 'openUrl':
      if (payload.url) $UD.openUrl(payload.url);
      break;

    case 'renameDevice':
      if (payload.id && payload.name) {
        // Mark it as the user's own name so a later cloud sync does not overwrite it.
        registry.upsertDevice({ id: payload.id, name: payload.name, nameSource: 'user' });
        manager.sync();
        sendDevices(context);
        renderAll();
      }
      break;

    case 'removeDevice':
      if (payload.id) {
        registry.removeDevice(payload.id);
        manager.sync();
        sendDevices(context);
        renderAll();
      }
      break;

    case 'saveGroup':
      if (payload.name) {
        registry.upsertGroup({ id: payload.id, name: payload.name, deviceIds: payload.deviceIds || [] });
        sendDevices(context);
        renderAll();
      }
      break;

    case 'removeGroup':
      if (payload.id) {
        registry.removeGroup(payload.id);
        sendDevices(context);
        renderAll();
      }
      break;

    case 'identify':
      // Blink the selected light so the user knows which bulb they picked.
      identify(payload.id).catch(() => {});
      break;

    default:
      break;
  }
}

/** Wizard step 3: pull every linked device's local key straight from Tuya's cloud. */
async function fetchCloudKeys(context, payload) {
  const stored = registry.getCloudConfig() || {};
  const region = payload.region || stored.region || 'eu';
  const clientId = (payload.clientId || stored.clientId || '').trim();
  // An empty secret means "reuse the one already saved" — the PI never echoes it back.
  const clientSecret = (payload.clientSecret || stored.clientSecret || '').trim();

  const reply = (data) => $UD.sendToPropertyInspector({ cmd: 'cloudResult', ...data }, context);

  if (!clientId || !clientSecret) {
    reply({ ok: false, error: 'Enter the Access ID and Access Secret from your Tuya Cloud project.' });
    return;
  }

  reply({ ok: null, message: 'Talking to Tuya…' });

  try {
    const devices = await listCloudDevices({ region, clientId, clientSecret });
    const { imported, matched, keyless, removed } = registry.importCloudDevices(devices);
    registry.setCloudConfig({ region, clientId, clientSecret });

    // Ask Tuya what each model actually accepts (DP ids, ranges, colour scale) instead
    // of assuming a product family — this is what makes colour and scenes land correctly.
    try {
      const accessToken = await getToken({ region, clientId, clientSecret });
      for (const device of devices) {
        if (!device.localKey) continue;
        const described = await describeDevice({ region, clientId, clientSecret, deviceId: device.id, accessToken });
        if (described) registry.upsertDevice({ id: `tuya:${device.id}`, ...described });
      }
    } catch (specError) {
      log(`tuya specs unavailable, falling back to defaults: ${specError?.message}`, 'warn');
    }

    manager.sync();
    renderAll();

    let summary = imported
      ? `Got ${imported} local key(s); ${matched} matched a light already on your network.`
      : 'Connected to Tuya, but no devices with a local key came back.';
    if (removed?.length) summary += ` Removed ${removed.length} device(s) no longer in your Tuya account: ${removed.join(', ')}.`;
    reply({ ok: true, message: summary, keyless, removed, total: devices.length });
    sendDevices(context, { imported });
    $UD.toast(imported ? `Tuya: ${imported} key(s) imported` : 'Tuya: no keys returned');
  } catch (error) {
    const message = error?.message || String(error);
    log(`tuya cloud: ${message}`, 'error');
    reply({ ok: false, error: message, hint: cloudHint(message) });
  }
}

/** Turn Tuya's terse API errors into something actionable. */
function cloudHint(message) {
  const text = String(message).toLowerCase();
  if (text.includes('sign invalid')) return 'Access ID or Access Secret is wrong — copy them again from the project overview.';
  if (text.includes('cross-region') || text.includes('permission deny')) {
    return 'The project region does not match your app account. Pick the data centre your Smart Life account belongs to.';
  }
  if (text.includes('no permissions') || text.includes('1106')) {
    return 'Enable the "Device Management" and "Authorization" APIs on the project, then link your app account under Devices → Link Tuya App Account.';
  }
  if (text.includes('token invalid')) return 'Try again — the cloud token expired mid-request.';
  return 'Check the project has your app account linked under Devices → Link Tuya App Account.';
}

async function identify(targetId) {
  const devices = manager.resolve(targetId);
  for (const dev of devices) {
    const before = await dev.getState({ maxAgeMs: 2000 }).catch(() => null);
    await dev.setPower(!before?.on).catch(() => {});
    setTimeout(() => dev.setPower(Boolean(before?.on)).catch(() => {}), 700);
  }
}

// ------------------------------------------------------------------ wiring

$UD.connect(PLUGIN_UUID);

$UD.onConnected(() => {
  log('connected to Ulanzi Studio');
  manager.start();
  manager.onChange((deviceId) => renderForDevice(deviceId));
});

$UD.onAdd((msg) => {
  KEYS.set(msg.context, { uuid: actionOf(msg.context), settings: msg.param || {} });
  render(msg.context);
  manager.pollAll().then(() => render(msg.context)).catch(() => {});
});

$UD.onParamFromApp((msg) => {
  const entry = KEYS.get(msg.context) || { uuid: actionOf(msg.context), settings: {} };
  entry.settings = msg.param || {};
  KEYS.set(msg.context, entry);
  render(msg.context);
});

$UD.onParamFromPlugin((msg) => {
  const entry = KEYS.get(msg.context);
  if (!entry) return;
  entry.settings = msg.param || entry.settings;
  render(msg.context);
});

$UD.onRun(async (msg) => {
  if (shouldSwallow(msg.context)) return;
  try {
    await dispatch(msg.context);
  } catch (e) {
    log(`run failed: ${e?.message}`, 'error');
    $UD.toast(`Light control failed: ${e?.message || 'unknown error'}`);
    $UD.showAlert(msg.context);
  }
});

$UD.onKeyDown((msg) => {
  const entry = KEYS.get(msg.context);
  if (!entry) return;
  if (actionOf(msg.context) !== ACTION.brightness) return;
  const settings = entry.settings || {};
  if (settings.hold === false || settings.hold === 'false' || settings.mode === 'set') return;
  if (!settings.target) return;
  startRamp(msg.context, settings);
});

$UD.onKeyUp((msg) => {
  stopRamp(msg.context);
});

$UD.onSetActive((msg) => {
  if (msg?.active === false) return;
  renderAll();
});

$UD.onClear((msg) => {
  for (const item of msg?.param || []) {
    KEYS.delete(item.context);
    LAST_ICON.delete(item.context);
    stopRamp(item.context);
  }
});

$UD.onSendToPlugin(handleSendToPlugin);

$UD.onSelectdialog((msg) => {
  const path = msg?.path || msg?.param?.path;
  if (!path) return;
  try {
    const n = registry.importTinytuya(path);
    manager.sync();
    $UD.toast(n ? `Imported ${n} Tuya key(s)` : 'No Tuya keys found in that file');
    if (dialogContext) sendDevices(dialogContext, { imported: n });
    renderAll();
  } catch (e) {
    $UD.toast(`Import failed: ${e?.message || 'unreadable file'}`);
  } finally {
    dialogContext = null;
  }
});

$UD.onError((err) => log(`socket error: ${err?.message || err}`, 'error'));

/**
 * Studio owns this process: it spawns one on launch and expects it to die with the app.
 * Without this, a quit leaves an orphan behind that keeps holding the bulb's single
 * allowed local connection, so the next instance can never talk to it.
 */
$UD.onClose(() => {
  log('Studio socket closed — shutting down so the next instance owns the devices', 'warn');
  try { manager.stop(); } catch {}
  setTimeout(() => process.exit(0), 1000).unref?.();
});

process.on('uncaughtException', (e) => log(`uncaught: ${e?.stack || e}`, 'error'));
process.on('unhandledRejection', (e) => log(`unhandled: ${e?.stack || e}`, 'error'));
