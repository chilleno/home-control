// Key renderer — SVG strings turned into data URLs for $UD.setBaseDataIcon.
// D200 keys are 196x196.

const W = 196;
const H = 196;
const BG = '#1f1f23';
const TEXT = '#ffffff';
const MUTED = '#8b8b96';
const OFF_BULB = '#3a3a42';
const WARN = '#e0564f';

const escapeXml = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

export function toDataUrl(svg) {
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
}

function svgDoc(body, bg = BG) {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">` +
    `<rect width="${W}" height="${H}" rx="18" fill="${bg}"/>${body}</svg>`
  );
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/** Tanner Helland's black-body approximation — good enough for a 196px key. */
export function kelvinToRgb(kelvin) {
  const t = clamp(kelvin, 1000, 40000) / 100;
  let r;
  let g;
  let b;
  if (t <= 66) {
    r = 255;
    g = 99.4708025861 * Math.log(t) - 161.1195681661;
    b = t <= 19 ? 0 : 138.5177312231 * Math.log(t - 10) - 305.0447927307;
  } else {
    r = 329.698727446 * Math.pow(t - 60, -0.1332047592);
    g = 288.1221695283 * Math.pow(t - 60, -0.0755148492);
    b = 255;
  }
  return { r: Math.round(clamp(r, 0, 255)), g: Math.round(clamp(g, 0, 255)), b: Math.round(clamp(b, 0, 255)) };
}

const toHex = ({ r, g, b }) => `#${[r, g, b].map((v) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, '0')).join('')}`;

const mix = (a, b, ratio) => ({
  r: a.r + (b.r - a.r) * ratio,
  g: a.g + (b.g - a.g) * ratio,
  b: a.b + (b.b - a.b) * ratio,
});

/** The colour a key should glow with, given a normalized device state. */
export function stateColor(state) {
  if (!state || !state.on) return null;
  if (state.rgb && (state.rgb.r || state.rgb.g || state.rgb.b)) return state.rgb;
  if (state.kelvin) return kelvinToRgb(state.kelvin);
  return { r: 255, g: 214, b: 160 };
}

function truncate(s, max) {
  s = String(s ?? '');
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * Key background. A lit bulb tints the whole panel with its own colour, which is what makes
 * on/off readable at a glance from across the room — the bulb glyph alone is too small.
 * Dim lights tint less, so brightness stays visible too.
 */
function panel(state, color) {
  if (!state?.on || !color) return BG;
  const dim = clamp(state.brightness ?? 100, 10, 100) / 100;
  return toHex(mix({ r: 31, g: 31, b: 35 }, color, 0.1 + 0.16 * dim));
}

/** Rays around a lit bulb — the universal "this is shining" cue. */
function rays({ cx, cy, r, color, dim = 100 }) {
  const opacity = (0.35 + 0.55 * (clamp(dim, 10, 100) / 100)).toFixed(2);
  const inner = r + 9;
  const outer = r + 20;
  let out = '';
  for (let i = 0; i < 8; i++) {
    const a = (i * Math.PI) / 4;
    const dx = Math.cos(a);
    const dy = Math.sin(a);
    out +=
      `<line x1="${(cx + dx * inner).toFixed(1)}" y1="${(cy + dy * inner).toFixed(1)}" ` +
      `x2="${(cx + dx * outer).toFixed(1)}" y2="${(cy + dy * outer).toFixed(1)}" ` +
      `stroke="${toHex(color)}" stroke-width="5" stroke-linecap="round" opacity="${opacity}"/>`;
  }
  return out;
}

/** ON / OFF pill — the unambiguous readout, so state never depends on reading a tint. */
function statePill(on, color) {
  const w = 56;
  const x = W / 2 - w / 2;
  const fill = on ? toHex(color || { r: 255, g: 214, b: 160 }) : '#2c2c34';
  const stroke = on ? 'none' : '#4a4a53';
  const text = on ? '#151519' : MUTED;
  return (
    `<rect x="${x}" y="9" width="${w}" height="24" rx="12" fill="${fill}" ${stroke === 'none' ? '' : `stroke="${stroke}" stroke-width="2"`}/>` +
    `<text x="${W / 2}" y="26" text-anchor="middle" font-family="-apple-system,Helvetica,Arial,sans-serif" ` +
    `font-size="14" font-weight="700" letter-spacing="1" fill="${text}">${on ? 'ON' : 'OFF'}</text>`
  );
}

/** Bulb glyph: filled and radiating when on, hollow outline when off. */
function bulb({ cx = 98, cy = 84, scale = 0.9, color, on, dim = 100 }) {
  const rgb = color || { r: 255, g: 214, b: 160 };
  const r = 34 * scale;
  const fill = toHex(mix({ r: 40, g: 40, b: 48 }, rgb, clamp(dim, 15, 100) / 100));
  const glow = toHex(rgb);

  const body = on
    ? `<defs><radialGradient id="g"><stop offset="0%" stop-color="${glow}" stop-opacity="${(0.55 * clamp(dim, 20, 100)) / 100}"/>` +
      `<stop offset="100%" stop-color="${glow}" stop-opacity="0"/></radialGradient></defs>` +
      `<circle cx="${cx}" cy="${cy}" r="${r * 2.1}" fill="url(#g)"/>` +
      rays({ cx, cy, r, color: rgb, dim }) +
      `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${fill}"/>`
    : `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${OFF_BULB}" stroke-width="5"/>`;

  return (
    body +
    `<rect x="${cx - 13 * scale}" y="${cy + r - 4 * scale}" width="${26 * scale}" height="${9 * scale}" rx="3" fill="${on ? '#c9c9d2' : '#4a4a53'}"/>` +
    `<rect x="${cx - 10 * scale}" y="${cy + r + 6 * scale}" width="${20 * scale}" height="${7 * scale}" rx="3" fill="${on ? '#9a9aa5' : '#3f3f47'}"/>`
  );
}

function label(text, { y = 172, color = TEXT, size = 18, weight = 600 } = {}) {
  return (
    `<text x="${W / 2}" y="${y}" text-anchor="middle" font-family="-apple-system,Helvetica,Arial,sans-serif" ` +
    `font-size="${size}" font-weight="${weight}" fill="${color}">${escapeXml(text)}</text>`
  );
}

function warnBadge() {
  return `<circle cx="170" cy="26" r="12" fill="${WARN}"/><text x="170" y="32" text-anchor="middle" font-family="-apple-system,Helvetica,Arial,sans-serif" font-size="16" font-weight="700" fill="#fff">!</text>`;
}

/** How long a bulb must be unreachable before its keys escalate ⚠ to a full OFFLINE look. */
export const OFFLINE_AFTER_MS = 90_000;

/** Transient blip (⚠ badge) vs real outage (OFFLINE key with a power-cycle hint). */
function isOffline(state) {
  return Boolean(
    state && state.reachable === false && state.offlineSince && Date.now() - state.offlineSince > OFFLINE_AFTER_MS
  );
}

/** Red OFFLINE pill + the one thing the user can actually do about it. */
function offlineOverlay() {
  const w = 76;
  const x = W / 2 - w / 2;
  return (
    `<rect x="${x}" y="9" width="${w}" height="24" rx="12" fill="${WARN}"/>` +
    `<text x="${W / 2}" y="26" text-anchor="middle" font-family="-apple-system,Helvetica,Arial,sans-serif" ` +
    `font-size="13" font-weight="700" letter-spacing="1" fill="#fff">OFFLINE</text>` +
    label('power-cycle?', { y: 146, color: MUTED, size: 14, weight: 500 })
  );
}

/** Light action key: bulb + name, tinted with the live colour. */
export function renderLight({ name, state, count = 1, onCount = 0 }) {
  if (isOffline(state)) {
    return toDataUrl(svgDoc(bulb({ on: false }) + offlineOverlay() + label(truncate(name, 12), { y: 178, color: MUTED })));
  }
  const on = Boolean(state?.on);
  const color = stateColor(state);
  const parts = [bulb({ color, on, dim: state?.brightness ?? 100 }), statePill(on, color)];

  if (state && state.reachable === false) parts.push(warnBadge());
  if (count > 1) parts.push(label(`${onCount}/${count} on`, { y: 146, color: on ? '#d8d8e0' : MUTED, size: 15, weight: 500 }));
  else if (on && state?.brightness != null) parts.push(label(`${state.brightness}%`, { y: 146, color: '#d8d8e0', size: 15, weight: 500 }));

  parts.push(label(truncate(name, 12), { y: 178, color: on ? TEXT : MUTED }));
  return toDataUrl(svgDoc(parts.join(''), panel(state, color)));
}

/** Brightness action key: big +/- with the current level. */
export function renderBrightness({ name, state, direction = 'up', step = 10, absolute = null }) {
  if (isOffline(state)) {
    return toDataUrl(
      svgDoc(
        `<circle cx="98" cy="84" r="46" fill="none" stroke="#33333c" stroke-width="10"/>` +
          offlineOverlay() +
          label(truncate(name, 12), { y: 178, color: MUTED })
      )
    );
  }
  const on = Boolean(state?.on);
  const color = stateColor(state) || { r: 255, g: 214, b: 160 };
  const level = state?.brightness ?? null;
  const glyph = absolute != null ? `${absolute}%` : direction === 'down' ? '–' : '+';
  const arcColor = on ? toHex(color) : OFF_BULB;

  const track = `<circle cx="98" cy="84" r="46" fill="none" stroke="#33333c" stroke-width="10"/>`;
  const pct = clamp(level ?? 0, 0, 100) / 100;
  const circ = 2 * Math.PI * 46;
  const arc =
    level == null
      ? ''
      : `<circle cx="98" cy="84" r="46" fill="none" stroke="${arcColor}" stroke-width="10" stroke-linecap="round" ` +
        `stroke-dasharray="${circ * pct} ${circ}" transform="rotate(-90 98 84)"/>`;

  const center =
    `<text x="98" y="${absolute != null ? 94 : 100}" text-anchor="middle" font-family="-apple-system,Helvetica,Arial,sans-serif" ` +
    `font-size="${absolute != null ? 34 : 52}" font-weight="700" fill="${TEXT}">${escapeXml(glyph)}</text>`;

  // Clear of the arc (cy 84 + r 46 + half the 10px stroke = 135).
  const sub = level != null && absolute == null ? label(`${level}%`, { y: 152, color: on ? '#d8d8e0' : MUTED, size: 15, weight: 500 }) : '';
  const warn = state && state.reachable === false ? warnBadge() : '';
  const caption = absolute != null ? truncate(name, 12) : `${truncate(name, 9)} ${direction === 'down' ? `−${step}` : `+${step}`}`;

  // Same panel tint as the light key, so a row of keys reads as one lit (or dark) room.
  return toDataUrl(
    svgDoc(track + arc + center + sub + warn + label(caption, { y: 172, color: MUTED, size: 16 }), panel(state, stateColor(state)))
  );
}

/** Preset action key: swatch of the colour / temperature / scene it applies. */
export function renderPreset({ name, preset, active = false, unreachable = false, on = true, offlineSince = null }) {
  if (isOffline({ reachable: unreachable ? false : true, offlineSince })) {
    return toDataUrl(
      svgDoc(
        `<circle cx="98" cy="88" r="44" fill="none" stroke="#4a4a53" stroke-width="3"/>` +
          offlineOverlay() +
          label(truncate(name || 'Preset', 12), { y: 178, color: MUTED })
      )
    );
  }
  let color = { r: 255, g: 214, b: 160 };
  let caption = name;

  if (preset?.type === 'color' && preset.rgb) color = preset.rgb;
  else if (preset?.type === 'temp' && preset.kelvin) color = kelvinToRgb(preset.kelvin);
  else if (preset?.type === 'scene') color = { r: 138, g: 122, b: 255 };

  if (!caption) {
    if (preset?.type === 'temp') caption = `${preset.kelvin}K`;
    else if (preset?.type === 'scene') caption = `Scene ${preset.sceneId}`;
    else caption = 'Preset';
  }

  const ring = active ? `<circle cx="98" cy="88" r="56" fill="none" stroke="${toHex(color)}" stroke-width="4" opacity=".8"/>` : '';

  // Lights off: show the same swatch dimmed, so the key reads as "press to light this".
  const face = on ? color : mix(color, { r: 26, g: 26, b: 31 }, 0.72);
  const glow = on
    ? `<defs><radialGradient id="halo"><stop offset="0%" stop-color="${toHex(color)}" stop-opacity=".45"/>` +
      `<stop offset="100%" stop-color="${toHex(color)}" stop-opacity="0"/></radialGradient></defs>` +
      `<circle cx="98" cy="88" r="88" fill="url(#halo)"/>`
    : '';
  const swatch =
    `<defs><radialGradient id="p"><stop offset="0%" stop-color="${toHex(face)}" stop-opacity="1"/>` +
    `<stop offset="100%" stop-color="${toHex(mix(face, { r: 0, g: 0, b: 0 }, 0.45))}" stop-opacity="1"/></radialGradient></defs>` +
    `<circle cx="98" cy="88" r="44" fill="url(#p)"/>` +
    (on ? '' : `<circle cx="98" cy="88" r="44" fill="none" stroke="#4a4a53" stroke-width="3"/>`);

  const scene = preset?.type === 'scene'
    ? `<text x="98" y="99" text-anchor="middle" font-family="-apple-system,Helvetica,Arial,sans-serif" font-size="34" font-weight="700" fill="${on ? '#fff' : '#9a9aa5'}">${escapeXml(preset.sceneId)}</text>`
    : '';

  // The preset key is also the on/off key for its light, so it carries the same readout.
  const pill = statePill(on, color);
  const bg = on ? toHex(mix({ r: 31, g: 31, b: 35 }, color, 0.16)) : BG;

  return toDataUrl(
    svgDoc(
      glow + swatch + scene + ring + pill + (unreachable ? warnBadge() : '') +
        label(truncate(caption, 12), { y: 178, color: on ? TEXT : MUTED }),
      bg
    )
  );
}

/** Shown when a key has no target configured yet. */
export function renderUnassigned(text = 'Set up') {
  return toDataUrl(
    svgDoc(
      bulb({ on: false }) +
        label(text, { y: 178, color: MUTED }) +
        `<text x="98" y="146" text-anchor="middle" font-family="-apple-system,Helvetica,Arial,sans-serif" font-size="14" fill="${MUTED}">no target</text>`
    )
  );
}
