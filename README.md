# eWeLink Desk

[![CI](https://github.com/souhaiebtar/ewelink-desk/actions/workflows/ci.yml/badge.svg)](https://github.com/souhaiebtar/ewelink-desk/actions/workflows/ci.yml)
[![Release](https://github.com/souhaiebtar/ewelink-desk/actions/workflows/release.yml/badge.svg)](https://github.com/souhaiebtar/ewelink-desk/actions/workflows/release.yml)
[![Latest release](https://img.shields.io/github/v/release/souhaiebtar/ewelink-desk?label=release)](https://github.com/souhaiebtar/ewelink-desk/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A local-first Linux desktop app for **eWeLink / SONOFF** smart plugs. It controls your plugs **directly over your local network** and only falls back to your eWeLink account over the internet when a plug isn't reachable locally.

Built with Electron + React + TypeScript. Packaged as AppImage and `.deb` by GitHub Actions on every tagged release.

![eWeLink Desk dashboard](docs/screenshots/dashboard.png)

## Features

- 🔌 **Local-first switching** — discovers plugs with mDNS (`_ewelink._tcp.local`) and sends encrypted commands straight to each plug on port 8081. Cloud WebSocket / HTTPS is only used when the local call fails and Remote access is enabled.
- ☁️ **Remote fallback** — optional eWeLink cloud sign-in (region auto-detect, e.g. Tunisia → `eu`), realtime WebSocket, HTTPS status fallback.
- ⚡ **Live power** — watts, volts, amps, peak and total power, plus a per-plug power-history sparkline.
- 🔁 **Power-on state per plug** — **Off**, **Last state** or **On**, editable from the card (LAN first, cloud fallback).
- ⏱ **Power-on delay per plug** — for plugs that report `enableDelay` / `width` in `configure[]`, enable/disable the delay and set it in seconds (0.5–3599.5 s, 500 ms steps), preserving the startup mode and vice versa.
- 🛡 **Overload protection per plug** — a focused **Protect** dialog with independent **Min/Max Power (W)**, **Min/Max Voltage (V)** and **Min/Max Current (A)** enable toggles + values, live readings, device-reported allowed ranges and validation.
- 🔎 **More panel per plug** — expands live **Current voltage**, current/power, connection and data source, LAN IP, device ID, model/UIID, firmware, Wi-Fi RSSI, power-on state & delay and last command.
- 🟢 **Connection badge** — `Local`, `Cloud` or `Offline` per plug, plus `via LAN` / `via cloud` on the last command. Offline plugs keep their last known values visible.
- 🔐 **Privacy** — credentials are only sent to eWeLink's sign-in endpoint and never logged. Per-device local keys are cached so LAN control keeps working offline or on an expired session. Optional "Remember password" uses the OS keyring.
- ⚙️ **Settings** — remote-access toggle (strict local mode), refresh interval, per-plug LAN IPv4 override, sign out, session expiry handling.

| More → current voltage & details | Protect (overload protection) |
| --- | --- |
| ![More details](docs/screenshots/more-details.png) | ![Protection dialog](docs/screenshots/protection.png) |

| Power-on state & delay | Settings |
| --- | --- |
| ![Power-on delay](docs/screenshots/power-on-delay.png) | ![Settings](docs/screenshots/settings.png) |

<details>
<summary>Sign-in screen</summary>

![Sign in](docs/screenshots/login.png)

</details>

## Download & install

Grab the latest build from the [Releases page](https://github.com/souhaiebtar/ewelink-desk/releases/latest). Each release includes the AppImage, the `.deb` and `SHA256SUMS.txt`, plus its changelog.

```bash
# AppImage (portable)
chmod +x eWeLink-Desk-1.4.0-x86_64.AppImage
./eWeLink-Desk-1.4.0-x86_64.AppImage

# Debian / Ubuntu
sudo apt install ./eWeLink-Desk-1.4.0-amd64.deb
```

Then sign in with your eWeLink email and password. Leave **Region** on **Auto-detect** unless you know your region (`eu`, `us`, `as`, `cn`). See [CHANGELOG.md](CHANGELOG.md) for what's new in each release.

### First run

1. Sign in with your eWeLink account. This loads your plugs and fetches each plug's local key (`devicekey`) once.
2. Cards show live power/voltage/current. A green **Local** badge means values/commands are going directly over your Wi-Fi.
3. Use the toggle to switch a plug — the toast says whether it went `via LAN`, `via eWeLink cloud (realtime)` or `via eWeLink cloud`.
4. Use **More** for current voltage and device details, **Protect** for overload thresholds, and the **Power-on state / Delay** controls at the bottom of each card.
5. Open **Settings** (gear) to disable remote fallback for strict local-only operation, change the refresh interval, set a fixed LAN IP for a plug, or sign out.

## How it works

```text
Toggle / readings needed
        │
        ├─► LAN path (preferred)
        │     mDNS `_ewelink._tcp.local` → IP
        │     AES-128-CBC (key = md5(lanKey), random IV) JSON to HTTP :8081
        │     /zeroconf/switch(es), /startup(s) + encrypted mDNS TXT beacons
        │
        ├─► if LAN has no key/IP or the local call fails:
        │     cloud WebSocket (action=update) → HTTPS /v2/device/thing/status (type=1)
        │     (only when Remote access is on and a session exists)
        │
        └─► otherwise: clear error is shown; last known values remain
```

- **Discovery** — the app listens to and actively queries `_ewelink._tcp.local` (UDP 5353) every 4 s. Newer plugs advertise a unique per-device `devicekey` used to decrypt encrypted TXT state beacons and to encrypt LAN commands; older plugs fall back to `apikey`. Cloud WebSocket commands still use the cloud `apikey` field.
- **Switching** — plugs that report `switches[]` use `/zeroconf/switches` with the same array shape in the cloud fallback; classic plugs use `/zeroconf/switch` / `{switch}`.
- **Power-on state & delay** — read from `startup` or channel 0 of `configure[]`; written via `/zeroconf/startup` (`{startup}`) or `/zeroconf/startups` (`{configure:[…]}` preserving other outlets, `startup`, `enableDelay`, `width`) and cloud `update` with the same params.
- **Overload protection** — read from `overload[]` entries `{minAP, maxAP, minV, maxV, minC, maxC}` (UIID 276-style, `overload`) or `overload_00` (UIID 190-style) where each limit is `{en, val}` in hundredths (`maxAP 400000` → `4000 W`, `maxV 27700` → `277 V`, `maxC 1600` → `16 A`). Allowed ranges come from `p/v/c*RangeMin/Max` or `threshold.*`. Saves go through eWeLink cloud WS/HTTPS so the cloud/device snapshot stays authoritative; the Protect dialog shows an explanatory notice when cloud access is off or the session is expired.
- **Meter scaling** — UIID `190`, `276`, `283`, `294`, `7032`, `7054` report power/voltage/current in hundredths; the app divides by 100 and scales existing local history on migration.
- **Stale beacon ordering** — mDNS beacons carry a `seq` that increases on state changes. Out-of-order older beacons are ignored, and pre-command-seq beacons are suppressed briefly after a command so a late old beacon cannot revert a fresh change. Last local params are also kept as the cloud fallback base after a LAN network failure.
- **Offline & session expiry** — cached keys keep LAN control working with no internet or after the token expires; an inline banner lets you sign in again. Remembered-password sessions are renewed once automatically (OS keyring only).
- **Data location** — Linux: `~/.config/eWeLink Desk/config.json` (or `$EWELINK_DESK_DATA_DIR`), file mode `0600`. Stores email, region, token, per-device local keys, cached state, settings, history and overrides. Logs (`ewelink-desk.log`) contain lifecycle/action results only — never passwords, tokens or keys.

## Development

Requirements: Node.js 22+ and npm. On Linux, Electron may need its usual runtime libraries (GTK 3, NSS, GBM, ALSA).

```bash
npm install
npm run dev            # electron-vite dev with HMR
npm start              # build + launch
npm run typecheck
npm test               # 71 unit / integration tests
npm run build
npm run dist           # AppImage + .deb into release/
```

Useful scripts:

```bash
npm run probe:lan -- 12          # read-only live mDNS probe: lists eWeLink devices on the LAN
npx tsx scripts/e2e-mock.ts      # full Electron UI e2e against a mock cloud + mock plug on 127.0.0.1:8081
npm run dist                     # electron-builder --linux
```

Tests live in `tests/`: protocol/AES/mDNS/cloud/LAN/manager/store plus a real-Electron e2e script (`scripts/e2e-mock.ts`) that covers sign-in, dashboard, More/current-voltage panel, Protect dialog (validation, cloud WS save, reopen), LAN toggle, power-on state/delay, cloud fallback, remote toggle, persistence and offline relaunch. On headless Linux run the e2e under Xvfb:

```bash
xvfb-run -a --server-args="-screen 0 1280x900x24" npx tsx scripts/e2e-mock.ts
```

Architecture notes live in [docs/DESIGN.md](docs/DESIGN.md).

## GitHub Actions, releases and changelog

- **CI** (`.github/workflows/ci.yml`) runs on pushes to `main` and pull requests: `npm ci`, typecheck, unit/integration tests, build, and the Electron e2e under Xvfb (mock cloud + mock plug). Screenshots from the e2e run are uploaded as a workflow artifact.
- **Release** (`.github/workflows/release.yml`) runs on tags matching `v*`:
  1. checks the tag matches `package.json` version;
  2. runs typecheck, tests, build and the Electron e2e;
  3. builds the Linux AppImage + `.deb` and writes `release/SHA256SUMS.txt`;
  4. generates the changelog for the release (`scripts/changelog.mjs`): reuses an existing section in `CHANGELOG.md` for that version if present, otherwise groups conventional commits since the previous tag into Features / Fixes / Performance / … with commit links and a compare link, then prepends it to `CHANGELOG.md`;
  5. publishes a GitHub Release with the AppImage, `.deb`, checksums and **the generated changelog as the release notes**, and commits the updated `CHANGELOG.md` back to `main` (best effort).

### Publishing a new release

Use [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `perf:`, `docs:`, …) so the changelog is grouped automatically.

```bash
# 1. bump version in package.json (e.g. 1.4.0 -> 1.4.1), commit changes
git add -A && git commit -m "fix: ..."
# 2. tag and push
git tag v1.4.1
git push origin main --tags
```

The Release workflow then builds, tests, creates the GitHub Release with the changelog for that tag, and uploads the artifacts. Existing releases keep their own changelog; see the [Releases page](https://github.com/souhaiebtar/ewelink-desk/releases) and [CHANGELOG.md](CHANGELOG.md).

## Limitations & notes

- Uses the eWeLink mobile-app API surface (not an official public developer API); eWeLink can change it. Tests run against mocks that pin our side of the contract, and live verification was done against real UIID 276 / 190 plugs.
- Local control needs each plug's `devicekey` (or legacy `apikey`), fetched when signing in once while the cloud is reachable. SONOFF DIY-mode devices are not specifically targeted.
- Multi-channel plugs are listed once; the toggle drives the first channel. Single-channel SONOFF plugs (S26/S31/TH16/POW and the newer UIID 276/190 plugs) are the focus.
- Protection settings require eWeLink cloud access (realtime WS with HTTPS fallback) because the LAN beacon does not report overload settings back.
- mDNS discovery requires the computer and plugs on the same L2 network/subnet with multicast allowed; use the per-plug IPv4 override in Settings if discovery is blocked.
- Linux x64 packaging only is configured.
- Not affiliated with or endorsed by eWeLink / SONOFF / ITEAD. Use at your own risk.

## License

[MIT](LICENSE)
