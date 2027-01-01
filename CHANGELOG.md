# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.4.1] - 2027-01-01

### 🐛 Bug Fixes

- **ui:** prevent collapsed More panel from leaving stretched card gap ([77a3fec](https://github.com/souhaiebtar/ewelink-desk/commit/77a3fec09154401a3f3178807b636ce6a3cc757f))

### 🧹 Chores

- **release:** v1.4.1 ([55610e4](https://github.com/souhaiebtar/ewelink-desk/commit/55610e41d0194e473646ad102327528a94e15076))

**Full Changelog**: https://github.com/souhaiebtar/ewelink-desk/compare/v1.4.0...v1.4.1

## [1.4.0] - 2027-01-01

### Added

- Local-first control of eWeLink / SONOFF plugs over the LAN: mDNS discovery (`_ewelink._tcp.local`), encrypted HTTP :8081 commands and encrypted mDNS state beacons, with automatic eWeLink cloud fallback (WebSocket realtime + HTTPS).
- Live power readings (watts, volts, amps), total power, peak and per-plug power-history sparkline.
- Per-plug **Power-on state** editor (Off / Last state / On) and **Power-on delay** editor (enable toggle + seconds, 0.5–3599.5 s in 500 ms steps) that preserve each other's settings.
- Per-plug **Protect** dialog for overload thresholds: Min/Max Power (W), Min/Max Voltage (V) and Min/Max Current (A), each with its own enable checkbox and value, plus live readings, device-reported allowed ranges and validation.
- Per-plug **More** panel led by the live **Current voltage**, with current, power, connection/data source, LAN IP, device ID, model/UIID, firmware, Wi-Fi signal (RSSI), power-on settings and last command.
- Settings: Remote access toggle (strict local mode), refresh interval, per-plug LAN IPv4 override, sign out, and optional OS-keyring remembered password with silent session renewal.
- Graceful offline / local-only mode using cached device keys, expired-session banner and clear cloud-required notices.
- 71 unit/integration tests, mock-cloud Electron e2e script, LAN probe script, Linux AppImage + `.deb` packaging, GitHub Actions CI and tag-driven release workflow with per-release changelogs.

### Fixed

- Use each plug's unique `devicekey` for LAN encryption and mDNS decryption while keeping the cloud `apikey` for WebSocket commands.
- Scale hundredths metering for UIID 190 / 276 / 283 / 294 / 7032 / 7054 (e.g. `8912` → `89.12 W`) and migrate older v1 history entries on load.
- Use the `switches[]` command shape for plugs that report channel arrays, both on LAN and in the cloud fallback.
- HTTPS fallback posts `/v2/device/thing/status` with `type: 1` (device) instead of group type `2` (which returns 405).
- Ignore out-of-order mDNS beacons and suppress pre-command beacon sequences briefly after a command so late beacons cannot revert fresh changes.
- Keep last device-reported local params as the cloud fallback base after a LAN network failure so locally changed settings are not overwritten by stale cloud data.

### Notes

- Uses the eWeLink mobile-app API surface (unofficial; subject to change). Not affiliated with or endorsed by eWeLink / SONOFF / ITEAD.
- Protection settings require an active eWeLink cloud session and are saved through the cloud realtime/HTTPS path.
- Linux x64 packaging only is configured.
