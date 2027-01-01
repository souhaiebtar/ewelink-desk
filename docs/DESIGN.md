# eWeLink Desk — design

## Intent

A single Linux desktop app (Electron) for a homeowner with several eWeLink/SONOFF plugs on their Wi-Fi, to:

- see each plug's live state and power draw (W, V, A) at a glance;
- switch each plug on/off, and edit per-plug settings (power-on state, power-on delay, overload protection);
- have commands work directly on the LAN, with the eWeLink cloud only as an option/fallback for when away.

Success: with the computer on the same Wi-Fi, toggling a plug goes over the LAN (cloud untouched); internet loss or remote-off still leaves local control working; away from home, remote fallback works through the eWeLink account.

## Goals / non-goals

- **Goals**: local-first routing with visible source badge; cloud login with region auto-detect; live power + per-plug history; per-plug power-on state/delay/protection editors; More details panel with current voltage; per-plug IP override; remote-access toggle; signed-out/expired sessions degrade to local-only using cached keys; no plaintext password storage/logging.
- **Non-goals**: scenes/groups/automations, multi-account, scheduling, flashing/DIY-mode firmware, Windows/macOS packaging, multi-channel UI (single state per plug; toggle drives channel 0).
- **Anti-goals**: silently falling back to the cloud when local control was possible; blocking local control when the cloud is down; leaking credentials into logs/config unless the user opts into OS-keyring storage; overloading the card UI with settings.

## Approaches considered

1. **Cloud-only** (eWeLink REST/WS): simplest, works everywhere, but violates local-first, adds latency and depends on internet — rejected.
2. **Local-only DIY/re-flash**: no cloud dependency, but requires changing firmware/keys per device — rejected as it changes the user's plugs.
3. **Local-first hybrid (chosen)**: use the eWeLink account once to get each plug's local key (`devicekey`), then control through the device's encrypted LAN API (`:8081` HTTP + encrypted mDNS beacons). Keep cloud WebSocket/HTTPS as fallback behind a toggle, and use cloud realtime for settings the LAN beacon doesn't expose (overload protection).

## What was decided

- **Stack**: Electron 45 + React 19 + TypeScript, electron-vite build, electron-builder for AppImage/deb. Node main process owns networking/crypto; renderer only talks through a typed `contextBridge` API (context isolation + sandbox).
- **Local protocol**: AES-128-CBC with `key = md5(lanKey)`, random 16-byte IV; `POST /zeroconf/switch` / `switches` and `/zeroconf/startup` / `startups`; mDNS `_ewelink._tcp.local` TXT `iv`/`data1..4` decrypted for state. Newer devices (UIID 276 etc.) expose a unique `devicekey` used as the LAN key and mDNS decryption key, while `apikey` remains the WS `apikey` field. Active mDNS query every 4 s keeps readings fresh; a successful local call marks the plug reachable; a failed one clears it.
- **Device payload shapes**: plugs reporting `switches[]` always get `/zeroconf/switches` + cloud `{switches:[{outlet:0,switch}]}`; classic plugs get `{switch}`. Power-on state uses channel 0 of `configure[]` with `enableDelay`/`width` preserved when changing `startup`; delay edits send `width` rounded to 500 ms and preserve `startup`. Meter values for UIID 190/276/283/294/7032/7054 are divided by 100; older v1 history is rescaled on load.
- **Beacon ordering & fallback**: mDNS beacons carry a state-change `seq`. Out-of-order older beacons are ignored; after a command, beacons still carrying the pre-command seq are suppressed briefly (up to 3.5 s or until a newer seq arrives). When a local command fails with a network error, the last device-reported local params are merged into the cached snapshot before dropping LAN state so cloud fallback commands keep locally changed settings.
- **Cloud protocol**: login `POST /v2/user/login` with HMAC-SHA256 `Sign` body, `X-CK-Appid`, 8-char `X-CK-Nonce`; region auto-detect by trying `eu/us/as/cn` and following `10004` hints; devices from `/v2/family` + `/v2/device/thing`; realtime via `/dispatch/app` → `wss://{domain}:{port}/api/ws` `userOnline` handshake + heartbeat; commands via WS `update`, HTTPS fallback `POST /v2/device/thing/status` with `type: 1` (type 2 is groups → 405). Password variants tried: plain, base64-decoded (if pasted encoded), base64.
- **Device manager**: keeps cloud snapshot + LAN state per device; LAN state wins while fresh (≤30 s); falls back to cloud snapshot/WS; exposes one `AppState` over IPC (throttled 100 ms). Commands: LAN first → cloud WS → cloud HTTP for switch/power-on; protection settings cloud-only (WS → HTTPS) because the LAN beacon does not report overload back. Token expiry (`401/403/10003`, handshake 406) flips to `expired`, clears token, keeps keys for LAN.
- **Overload protection model**: `overload[]` (UIID 276) or `overload_00` (UIID 190) entries with `minAP/maxAP`, `minV/maxV`, `minC/maxC` each `{en, val}`; wire values are hundredths of W/V/A; ranges come from `p/v/c*RangeMin/Max` or `threshold.actPow/voltage/current`. `DeviceView.protection` carries limits + ranges; `setProtection` validates numeric/range/min<max, encodes hundredths, preserves other fields/outlets, and writes via cloud WS then HTTPS. Only devices reporting overload params show the Protect button.
- **Credentials**: email/password entered in the app's login screen (never in chat/logs). Token + lanKeys in `config.json` (0600). Optional remember-password only when `safeStorage` has a real keyring backend (`basic_text` is treated as unavailable); when present it is used once in the background to recover an expired session, then dropped if the server rejects it.
- **UI**: dark dashboard; login split card with local-first explanation; summary strip (total W, switched on, online, on LAN, last cloud sync); plug cards with source badge, toggle, big W, V/A/peak metrics, power-on state + delay editor, SVG sparkline, last-command route, inline error; a **More/Less** toggle per card that scrolls open a details panel led by the live **Current voltage** (plus current/power, connection/data source, LAN IP, device ID, model/UIID, firmware, RSSI, power-on settings, last command); a compact **Protect** button opening a focused `ProtectionDialog` (live readings, three rows Power/Voltage/Current with Min/Max enable + value, range hints, validation, Save/Cancel, cloud-required notice); settings modal (remote fallback, refresh interval, per-plug IP override, local discovery info, sign out); toasts for command results/errors; expired-session banner with re-sign-in.
- **Persistence**: atomic JSON store with debounced writes; history capped at 360 samples (UI returns last 180), at most one sample per 5 s. Config version 2 migrates v1 history.

## CI / release design

- GitHub Actions **CI** on main pushes and PRs: install, typecheck, 71 unit/integration tests, build, Electron e2e under Xvfb against a mock cloud + mock plug; uploads e2e screenshots.
- **Release** on `v*` tags: verify tag matches `package.json` version, test/build/e2e, build AppImage + `.deb` + `SHA256SUMS.txt`, generate changelog for the tag with `scripts/changelog.mjs` (reuse existing `CHANGELOG.md` section or group conventional commits since previous tag with compare link), publish a GitHub Release whose body is that changelog, and commit the updated `CHANGELOG.md` back to main (best effort).

## Verification performed

See README "Development" for commands. 71 unit/integration tests plus a real-Electron e2e run (mock cloud + mock plug on 127.0.0.1:8081, DevTools protocol driving the UI) cover:

- login form → dashboard → realtime WS;
- per-card More/Current voltage + device details panel (open/scroll/collapse);
- Protect dialog: limits/ranges/live readings, validation, cloud WS save (hundredths payload, preserved fields), reopen persistence;
- power-on state + delay LAN edits with mode/delay preservation, cloud WS fallback and offline relaunch edits;
- switch LAN-first with zero cloud updates, forced LAN failure → cloud WS fallback;
- remote-access toggle, session expiry/local-only, config persistence/permissions and v1 history migration.

Production probes confirmed: sign-in request passes eWeLink validation (test account returns `10014`), dispatch endpoint reachable at `:8080` with valid TLS, mDNS discovery finds LAN plugs, and live tests on a real account/plug (UIID 276) verified LAN switch/power-on/delay changes and cloud WS/HTTPS paths via the plug's own beacons and cloud state. Protection saves are covered by unit/integration + mock-cloud e2e; the live protection edit was not run because the cached eWeLink session had expired (401) — the UI explains cloud access is needed until sign-in.

## Left for later

- Live protection-settings edit verification after a fresh sign-in.
- Optional: energy totals (`hundredDaysKwh`), per-channel controls, Windows/macOS packaging.
