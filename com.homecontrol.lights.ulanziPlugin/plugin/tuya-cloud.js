// Tuya Cloud API client — fetches each device's local key so the user never has to
// install Python or run the tinytuya wizard.
//
// Tuya still requires a (free) IoT Platform project: the local key is only handed out
// to an authenticated cloud project linked to the phone-app account. What this module
// removes is the terminal: paste the project's Access ID/Secret once, press a button.

import crypto from 'crypto';

/** Data centre → API host. The project's region must match the phone app's region. */
export const REGIONS = {
  eu: { host: 'https://openapi.tuyaeu.com', label: 'Central Europe' },
  'eu-west': { host: 'https://openapi-weaz.tuyaeu.com', label: 'Western Europe' },
  us: { host: 'https://openapi.tuyaus.com', label: 'Western America' },
  'us-east': { host: 'https://openapi-ueaz.tuyaus.com', label: 'Eastern America' },
  cn: { host: 'https://openapi.tuyacn.com', label: 'China' },
  in: { host: 'https://openapi.tuyain.com', label: 'India' },
};

const sha256 = (input) => crypto.createHash('sha256').update(input || '').digest('hex');

/**
 * Tuya API v2 signature.
 * str = client_id + [access_token] + t + nonce + stringToSign
 * stringToSign = METHOD \n sha256(body) \n signature-headers \n path?sorted-query
 */
export function signRequest({ method, path, body = '', clientId, clientSecret, accessToken = '', t, nonce = '' }) {
  const stringToSign = [method.toUpperCase(), sha256(body), '', path].join('\n');
  const payload = clientId + accessToken + t + nonce + stringToSign;
  return crypto.createHmac('sha256', clientSecret).update(payload).digest('hex').toUpperCase();
}

/** Path + query with parameters sorted, exactly as the signature requires. */
export function buildPath(path, query = {}) {
  const keys = Object.keys(query).filter((k) => query[k] != null).sort();
  if (!keys.length) return path;
  return `${path}?${keys.map((k) => `${k}=${encodeURIComponent(query[k])}`).join('&')}`;
}

async function request({ region, clientId, clientSecret, accessToken = '', method = 'GET', path, query, body }) {
  const host = REGIONS[region]?.host;
  if (!host) throw new Error(`Unknown Tuya region "${region}"`);

  const fullPath = buildPath(path, query);
  const t = Date.now().toString();
  const payload = body ? JSON.stringify(body) : '';
  const sign = signRequest({ method, path: fullPath, body: payload, clientId, clientSecret, accessToken, t });

  const res = await fetch(host + fullPath, {
    method,
    headers: {
      client_id: clientId,
      sign,
      t,
      sign_method: 'HMAC-SHA256',
      'Content-Type': 'application/json',
      ...(accessToken ? { access_token: accessToken } : {}),
    },
    ...(payload ? { body: payload } : {}),
  });

  const json = await res.json().catch(() => null);
  if (!json) throw new Error(`Tuya API returned ${res.status} with no JSON body`);
  if (json.success === false) {
    throw new Error(`Tuya API: ${json.msg || 'request failed'}${json.code ? ` (code ${json.code})` : ''}`);
  }
  return json.result;
}

export async function getToken({ region, clientId, clientSecret }) {
  const result = await request({
    region,
    clientId,
    clientSecret,
    path: '/v1.0/token',
    query: { grant_type: 1 },
  });
  if (!result?.access_token) throw new Error('Tuya API did not return an access token');
  return result.access_token;
}

/**
 * Every device linked to the app account, with its local key.
 * Falls back to the per-device endpoint for any entry the list call returns without one.
 */
export async function listDevices({ region, clientId, clientSecret }) {
  const accessToken = await getToken({ region, clientId, clientSecret });
  const common = { region, clientId, clientSecret, accessToken };

  const devices = [];
  let lastRowKey;
  for (let page = 0; page < 10; page++) {
    const result = await request({
      ...common,
      path: '/v1.0/iot-01/associated-users/devices',
      query: { size: 100, last_row_key: lastRowKey },
    });
    const batch = result?.devices || [];
    devices.push(...batch);
    if (!result?.has_more || !batch.length) break;
    lastRowKey = result.last_row_key;
  }

  for (const device of devices) {
    if (device.local_key) continue;
    try {
      const detail = await request({ ...common, path: `/v1.0/devices/${device.id}` });
      if (detail?.local_key) device.local_key = detail.local_key;
    } catch {
      // leave it keyless; the caller reports which devices are still missing one
    }
  }

  return devices.map((d) => ({
    id: d.id,
    name: d.name,
    localKey: d.local_key || null,
    productId: d.product_id,
    category: d.category,
    online: d.online,
  }));
}

/**
 * A device's data-point specification: the exact DP codes, ids, types and ranges the
 * model accepts. Far more reliable than guessing DPS numbers per product family.
 */
export async function getSpecification({ region, clientId, clientSecret, deviceId, accessToken }) {
  const token = accessToken || (await getToken({ region, clientId, clientSecret }));
  return request({
    region,
    clientId,
    clientSecret,
    accessToken: token,
    path: `/v1.1/devices/${deviceId}/specifications`,
  });
}

/** Current cloud-side status values, handy for confirming what a write actually did. */
export async function getStatus({ region, clientId, clientSecret, deviceId, accessToken }) {
  const token = accessToken || (await getToken({ region, clientId, clientSecret }));
  return request({
    region,
    clientId,
    clientSecret,
    accessToken: token,
    path: `/v1.0/devices/${deviceId}/status`,
  });
}

const parseValues = (fn) => {
  try {
    return typeof fn?.values === 'string' ? JSON.parse(fn.values) : fn?.values || {};
  } catch {
    return {};
  }
};

/**
 * Turn a device specification into the exact DPS map and value ranges for that model,
 * so nothing has to be guessed from product families.
 */
export function parseSpecification(spec) {
  const byCode = {};
  for (const fn of [...(spec?.functions || []), ...(spec?.status || [])]) {
    if (fn?.code && byCode[fn.code] == null) byCode[fn.code] = fn;
  }
  const pick = (...codes) => codes.map((c) => byCode[c]).find(Boolean);

  const power = pick('switch_led', 'switch', 'led_switch');
  const mode = pick('work_mode');
  const bright = pick('bright_value_v2', 'bright_value');
  const temp = pick('temp_value_v2', 'temp_value');
  const colour = pick('colour_data_v2', 'colour_data');
  const scene = pick('scene_data_v2', 'scene_data');
  if (!power || !bright) return null;

  const dp = (fn, fallback) => (fn?.dp_id != null ? String(fn.dp_id) : fallback);
  const brightValues = parseValues(bright);
  const tempValues = parseValues(temp);
  const colourValues = parseValues(colour);

  return {
    dps: {
      power: dp(power, '20'),
      mode: dp(mode, '21'),
      bright: dp(bright, '22'),
      temp: dp(temp, '23'),
      colour: dp(colour, '24'),
      scene: dp(scene, '25'),
    },
    dpsLegacy: bright.code === 'bright_value',
    spec: {
      category: spec?.category,
      bright: [brightValues.min ?? 10, brightValues.max ?? 1000],
      temp: [tempValues.min ?? 0, tempValues.max ?? 1000],
      colour: { sMax: colourValues?.s?.max ?? 1000, vMax: colourValues?.v?.max ?? 1000 },
      modes: parseValues(mode)?.range || [],
      hasColour: Boolean(colour),
      hasTemp: Boolean(temp),
      hasScene: Boolean(scene),
    },
  };
}

/** Specification-derived config for one device, ready to merge into the registry. */
export async function describeDevice({ region, clientId, clientSecret, deviceId, accessToken }) {
  const spec = await getSpecification({ region, clientId, clientSecret, deviceId, accessToken });
  return parseSpecification(spec);
}

/** Quick credential check that returns a friendly message instead of throwing. */
export async function verifyCredentials({ region, clientId, clientSecret }) {
  try {
    await getToken({ region, clientId, clientSecret });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error?.message || String(error) };
  }
}
