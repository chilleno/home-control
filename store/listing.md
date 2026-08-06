# Ulanzi store listing — paste-ready

Upload at <https://ugc.ulanzistudio.com>: main file `dist/com.homecontrol.lights.ulanziPlugin-v<version>.ulanziPlugin`
(build with `scripts/build-release.sh`), cover `store/cover.png` (2:1), banners
`store/banner-01.png` + `store/banner-02.png` (3:2).

## English

**Name:** Home Control Lights

**Overview (one line):**
Local LAN control for WiZ and Tuya bulbs, straight from the deck.

**Description:**
Control WiZ and Tuya Wi-Fi bulbs from your Ulanzi deck, entirely over the local network — no phone
app, no cloud round trip. Works even when the internet is down.

- **Light** — toggle / on / off for a bulb, a named group, or all lights. The key shows the live
  on/off state and the bulb's actual colour, readable across the room.
- **Brightness** — step up/down, set an exact level, or hold the key to ramp.
- **Colour / Scene** — apply an RGB colour, a white temperature, or a scene with one press.

Every press is verified: the plugin reads the bulb's real state back, retries once if the command
didn't land, and warns you when a light goes offline — including what to do about it.

Setup is quick: the plugin scans your network and finds WiZ bulbs automatically. Tuya bulbs need a
one-time key fetch, guided step by step from the key settings panel (a free Tuya developer account —
no terminal required).

Requires macOS and bulbs on the same local network.

## Español

**Nombre:** Luces Home Control

**Resumen (una línea):**
Control local por LAN de bombillas WiZ y Tuya, directo desde el deck.

**Descripción:**
Controla bombillas Wi-Fi WiZ y Tuya desde tu deck Ulanzi, todo por la red local — sin app de móvil
y sin pasar por la nube. Funciona incluso sin internet.

- **Luz** — alternar / encender / apagar una bombilla, un grupo o todas las luces. La tecla muestra
  el estado real y el color de la bombilla, visible desde el otro lado de la habitación.
- **Brillo** — subir/bajar por pasos, fijar un nivel exacto, o mantener pulsado para regular.
- **Color / Escena** — aplica un color RGB, una temperatura de blanco o una escena con una pulsación.

Cada pulsación se verifica: el plugin lee el estado real de la bombilla, reintenta una vez si el
comando no llegó, y avisa cuando una luz queda sin conexión — incluyendo qué hacer para arreglarlo.

La configuración es rápida: el plugin escanea tu red y encuentra las WiZ automáticamente. Las Tuya
necesitan obtener su clave una sola vez, guiado paso a paso desde el panel de ajustes de la tecla
(cuenta gratuita de desarrollador Tuya — sin terminal).

Requiere macOS y las bombillas en la misma red local.

## Note — Software.MinVersion

Resolved (2026-08-06, admin reply on forum thread 534): the manifest ships
`"Software": { "MinVersion": "3.1.9" }`. Studio's *software* versioning is 3.x internally (the app
markets itself as 5.x, but marketplace plugins declare `MinVersion` values like 3.0.11) — the earlier
"refuses to launch" failure was our value `"5.0"` exceeding the running Studio version, not the key
itself. Verified locally on v0.6.1: Studio launches the plugin with this manifest.
