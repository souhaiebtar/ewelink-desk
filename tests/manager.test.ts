import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DeviceManager } from '../src/main/ewelink/manager'
import { LanManager } from '../src/main/ewelink/lan'
import type { FetchLike } from '../src/main/ewelink/cloud'
import { Store, type StoreCrypto } from '../src/main/store'
import type { AppState, Toast } from '../src/shared/types'
import { MockCloud, MockPlug, makeBeaconTxt, type MockDeviceSpec } from './helpers/mocks'

const fetchImpl = globalThis.fetch.bind(globalThis) as unknown as FetchLike

const DEVICE_ID = '1002a631ff'
const LAN_KEY = '0123456789abcdef0123456789abcdef'

const DEVICE_SPEC: MockDeviceSpec = {
  deviceid: DEVICE_ID,
  name: 'Living room plug',
  apikey: LAN_KEY,
  uiid: 32,
  model: 'S31',
  productModel: 'S31',
  online: true,
  params: {
    switch: 'off',
    power: '12.5',
    voltage: '230.1',
    current: '0.054',
    startup: 'off',
    rssi: -41,
    fwVersion: '1.0.4',
  },
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

async function waitFor(check: () => boolean, timeoutMs = 5000, label = 'condition'): Promise<void> {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((r) => setTimeout(r, 15))
  }
}

interface Harness {
  manager: DeviceManager
  lan: LanManager
  cloud: MockCloud
  plug: MockPlug
  store: Store
  state: AppState
  toasts: Toast[]
  tmpDir: string
  emitBeacon: (params: Record<string, unknown>, seq: string, ip?: string) => void
  login: () => Promise<void>
  waitConnected: () => Promise<void>
  cleanup: () => Promise<void>
}

const active: Harness[] = []

async function createHarness(
  opts: {
    wsOverride?: string
    settings?: Partial<AppState['settings']>
    safeStorageAvailable?: boolean
    crypto?: StoreCrypto
    deviceSpec?: Partial<MockDeviceSpec>
  } = {},
): Promise<Harness> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ewdesk-test-'))
  const spec: MockDeviceSpec = {
    ...DEVICE_SPEC,
    ...(opts.deviceSpec ?? {}),
    params: { ...DEVICE_SPEC.params, ...(opts.deviceSpec?.params ?? {}) },
  }
  const plugKey = spec.devicekey ?? spec.apikey
  const cloud = new MockCloud({ devices: [spec] })
  await cloud.start()
  const plug = new MockPlug({ deviceid: DEVICE_ID, lanKey: plugKey, state: 'off' })
  await plug.start()
  const lan = new LanManager({ passiveOnly: true, httpPort: plug.port, httpTimeoutMs: 700, fetchImpl })
  await lan.start()
  const store = new Store(path.join(tmpDir, 'config.json'), opts.crypto)
  if (opts.settings) Object.assign(store.data.settings, opts.settings)
  const manager = new DeviceManager({
    store,
    fetchImpl,
    apiBase: cloud.baseUrl,
    wsUrlOverride: opts.wsOverride ?? `ws://127.0.0.1:${cloud.port}/api/ws`,
    lan,
    safeStorageAvailable: opts.safeStorageAvailable ?? false,
    version: 'test-version',
    platform: 'linux',
    mdns: { passiveOnly: true, queryIntervalMs: 100000 },
  })
  const h: Harness = {
    manager,
    lan,
    cloud,
    plug,
    store,
    state: manager.getState(),
    toasts: [],
    tmpDir,
    emitBeacon: (params, seq, ip = '127.0.0.1') => {
      ;(lan as unknown as { onBeacon: (b: unknown) => void }).onBeacon({
        deviceId: DEVICE_ID,
        source: ip,
        ip,
        fqdn: `eWeLink_${DEVICE_ID}._ewelink._tcp.local`,
        txt: makeBeaconTxt(DEVICE_ID, plugKey, params, { seq }),
        receivedAt: Date.now(),
      })
    },
    login: async () => {
      const res = await manager.login({
        email: 'me@example.com',
        password: 'secret',
        countryCode: '+216',
        region: 'auto',
        rememberPassword: false,
      })
      expect(res).toEqual({ ok: true })
    },
    waitConnected: async () => {
      await waitFor(() => h.state.connection.cloud.ws === true, 5000, 'cloud websocket')
    },
    cleanup: async () => {
      await manager.shutdown().catch(() => undefined)
      manager.removeAllListeners()
      await cloud.stop()
      await plug.stop()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    },
  }
  manager.on('state', (s: AppState) => {
    h.state = s
  })
  manager.on('toast', (t: Toast) => {
    h.toasts.push(t)
  })
  await manager.init()
  active.push(h)
  return h
}

afterEach(async () => {
  while (active.length > 0) {
    const h = active.pop()!
    await h.cleanup()
  }
})

describe('DeviceManager', () => {
  it('signs in, loads the plug, shows cloud state and connects realtime', async () => {
    const h = await createHarness()
    await h.login()
    expect(h.state.auth.loggedIn).toBe(true)
    expect(h.state.auth.email).toBe('me@example.com')
    expect(h.state.auth.region).toBe('eu')
    expect(h.state.devices).toHaveLength(1)
    const d = h.state.devices[0]
    expect(d).toMatchObject({
      id: DEVICE_ID,
      name: 'Living room plug',
      source: 'cloud',
      state: 'off',
      power: 12.5,
      voltage: 230.1,
      current: 0.054,
      online: true,
      hasPowerMeter: true,
      pending: false,
      rssi: -41,
      firmware: '1.0.4',
    })
    expect(h.state.totalPower).toBe(12.5)
    expect(h.state.history[DEVICE_ID]?.length).toBeGreaterThanOrEqual(1)
    expect(h.state.history[DEVICE_ID][0].p).toBe(12.5)

    await h.waitConnected()
    expect(h.state.connection.cloud.state).toBe('connected')
    expect(h.state.connection.cloud.enabled).toBe(true)

    // persisted to disk with owner-only permissions and without the password
    const raw = fs.readFileSync(path.join(h.tmpDir, 'config.json'), 'utf8')
    expect(raw).toContain(DEVICE_ID)
    expect(raw).toContain(LAN_KEY)
    expect(raw).not.toContain('secret')
    expect(fs.statSync(path.join(h.tmpDir, 'config.json')).mode & 0o777).toBe(0o600)
  })

  it('prefers LAN for state and switching, leaving the cloud untouched', async () => {
    const h = await createHarness()
    await h.login()
    await h.waitConnected()
    h.manager.setIpOverride(DEVICE_ID, '127.0.0.1')
    h.emitBeacon({ switch: 'on', power: '25.4', voltage: '229.8', current: '0.11' }, '1')
    await waitFor(() => h.state.devices[0].source === 'local' && h.state.devices[0].power === 25.4, 3000, 'local state')
    expect(h.state.devices[0]).toMatchObject({
      source: 'local',
      lanReachable: true,
      lanIp: '127.0.0.1',
      online: true,
      state: 'on',
      power: 25.4,
      voltage: 229.8,
      current: 0.11,
    })
    expect(h.state.totalPower).toBe(25.4)
    expect(h.state.connection.lan.found).toBe(1)

    h.cloud.updates.length = 0
    h.plug.requests.length = 0
    const ok = await h.manager.setSwitch(DEVICE_ID, false)
    expect(ok).toBe(true)
    await waitFor(
      () => !h.state.devices[0].pending && h.state.devices[0].state === 'off',
      2000,
      'local switch reflected in state',
    )
    expect(h.plug.requests.at(-1)).toEqual({ endpoint: 'switch', params: { switch: 'off' } })
    expect(h.plug.params.switch).toBe('off')
    expect(h.cloud.updates).toHaveLength(0)
    expect(h.state.devices[0]).toMatchObject({ state: 'off', source: 'local', pending: false })
    expect(h.state.devices[0].lastCommand).toMatchObject({ route: 'local', ok: true })
    expect(h.toasts.some((t) => t.kind === 'success' && /via LAN/.test(t.message))).toBe(true)

    // the plug confirms via a beacon
    h.emitBeacon({ switch: 'off', power: '0', voltage: '230.0', current: '0' }, '2')
    await waitFor(() => h.state.devices[0].power === 0, 3000, 'beacon power 0')

    // switching on also stays local
    const ok2 = await h.manager.setSwitch(DEVICE_ID, true)
    expect(ok2).toBe(true)
    await waitFor(() => h.state.devices[0].state === 'on' && !h.state.devices[0].pending, 2000, 'state on')
    expect(h.plug.params.switch).toBe('on')
    expect(h.cloud.updates).toHaveLength(0)
  })

  it('falls back to cloud realtime when the plug fails locally, and refuses remote when disabled', async () => {
    const h = await createHarness()
    await h.login()
    await h.waitConnected()
    h.manager.setIpOverride(DEVICE_ID, '127.0.0.1')
    h.emitBeacon({ switch: 'on', power: '25.4' }, '1')
    await waitFor(() => h.state.devices[0].source === 'local', 3000, 'local state')

    h.plug.fail = true
    h.cloud.updates.length = 0
    const ok = await h.manager.setSwitch(DEVICE_ID, false)
    expect(ok).toBe(true)
    await waitFor(
      () => !h.state.devices[0].pending && h.state.devices[0].source === 'cloud' && h.state.devices[0].state === 'off',
      2000,
      'cloud fallback reflected in state',
    )
    expect(h.cloud.updates).toHaveLength(1)
    expect(h.cloud.updates[0]).toMatchObject({ deviceid: DEVICE_ID, via: 'ws', params: { switch: 'off' } })
    expect(h.cloud.devices[0].params.switch).toBe('off')
    expect(h.state.devices[0]).toMatchObject({ state: 'off', source: 'cloud', online: true, pending: false })
    expect(h.state.devices[0].lastCommand).toMatchObject({ route: 'cloud-ws', ok: true })
    expect(h.toasts.some((t) => t.message.includes('via eWeLink cloud (realtime)'))).toBe(true)

    // turn remote access off: local failure must now be reported, without touching the cloud
    h.manager.updateSettings({ remoteFallback: false })
    await waitFor(
      () => h.state.connection.cloud.enabled === false && h.state.connection.cloud.state === 'local-only',
      2000,
      'local-only reflected in state',
    )
    await waitFor(() => h.cloud.sockets.size === 0, 2000, 'ws closed')
    h.cloud.updates.length = 0
    const failed = await h.manager.setSwitch(DEVICE_ID, true)
    expect(failed).toBe(false)
    await waitFor(() => !h.state.devices[0].pending && !!h.state.devices[0].error, 2000, 'failure reflected')
    expect(h.cloud.updates).toHaveLength(0)
    expect(h.state.devices[0].lastCommand).toMatchObject({ ok: false })
    expect(h.state.devices[0].error).toMatch(/Remote access is turned off/)
    expect(h.toasts.some((t) => t.kind === 'error' && /Could not switch/.test(t.message))).toBe(true)

    // local control still works with remote off once the plug is reachable again
    h.plug.fail = false
    h.emitBeacon({ switch: 'off', power: '4.2' }, '3')
    await waitFor(() => h.state.devices[0].source === 'local', 3000, 'local state restored')
    const localOk = await h.manager.setSwitch(DEVICE_ID, true)
    expect(localOk).toBe(true)
    expect(h.plug.params.switch).toBe('on')
    expect(h.cloud.updates).toHaveLength(0)
  })

  it('reads the power-on state and changes it over LAN before touching the cloud', async () => {
    const h = await createHarness()
    await h.login()
    await h.waitConnected()
    expect(h.state.devices[0].powerOnState).toBe('off')
    expect(h.state.devices[0].powerOnPending).toBe(false)

    h.manager.setIpOverride(DEVICE_ID, '127.0.0.1')
    h.emitBeacon({ switch: 'on', power: '25.4', startup: 'off' }, '1')
    await waitFor(() => h.state.devices[0].source === 'local', 3000, 'local state')
    expect(h.state.devices[0].powerOnState).toBe('off')

    h.cloud.updates.length = 0
    h.plug.requests.length = 0
    const ok = await h.manager.setPowerOn(DEVICE_ID, 'stay')
    expect(ok).toBe(true)
    await waitFor(
      () => !h.state.devices[0].powerOnPending && h.state.devices[0].powerOnState === 'stay',
      3000,
      'power-on state updated in state',
    )
    expect(h.plug.requests.at(-1)).toEqual({ endpoint: 'startup', params: { startup: 'stay' } })
    expect(h.plug.params.startup).toBe('stay')
    expect(h.cloud.updates).toHaveLength(0)
    expect(h.state.devices[0]).toMatchObject({ powerOnState: 'stay', powerOnPending: false, source: 'local' })
    expect(h.toasts.some((t) => t.kind === 'success' && /Last state via LAN/.test(t.message))).toBe(true)
    expect(h.store.data.devices[0].params).toMatchObject({ startup: 'stay' })

    // invalid values never reach the device
    const requestsBefore = h.plug.requests.length
    expect(await h.manager.setPowerOn(DEVICE_ID, 'invert')).toBe(false)
    expect(h.plug.requests).toHaveLength(requestsBefore)

    // a fresh beacon reporting the new startup value keeps showing it
    h.emitBeacon({ switch: 'on', power: '25.4', startup: 'stay' }, '2')
    await waitFor(() => h.state.devices[0].powerOnState === 'stay', 2000, 'startup from beacon')
  })

  it('uses the per-device LAN key (devicekey) locally and the cloud apikey for WebSocket commands', async () => {
    const CLOUD_APIKEY = 'cloud-apikey-000000000000000000000000'
    const DEVICEKEY = 'local-devicekey-11111111111111111111111'
    const h = await createHarness({
      deviceSpec: {
        apikey: CLOUD_APIKEY,
        devicekey: DEVICEKEY,
        uiid: 276,
        params: {
          switch: 'off',
          power: '12.5',
          voltage: '230.1',
          current: '0.054',
          startup: 'off',
        },
      },
    })
    await h.login()
    await h.waitConnected()
    expect(h.store.data.devices[0]).toMatchObject({ apikey: CLOUD_APIKEY, lanKey: DEVICEKEY })
    expect(h.lan.hasKey(DEVICE_ID)).toBe(true)
    const raw = fs.readFileSync(path.join(h.tmpDir, 'config.json'), 'utf8')
    expect(raw).toContain(DEVICEKEY)
    expect(raw).toContain(CLOUD_APIKEY)

    // mDNS beacon is encrypted with the LAN devicekey (not the cloud apikey)
    h.manager.setIpOverride(DEVICE_ID, '127.0.0.1')
    h.emitBeacon({ switches: [{ outlet: 0, switch: 'on' }], power: 8912, voltage: 23447, current: 67, startup: 'on' }, '7')
    await waitFor(() => h.state.devices[0].source === 'local' && h.state.devices[0].power === 89.12, 3000, 'local state from devicekey beacon')
    expect(h.state.devices[0]).toMatchObject({ state: 'on', power: 89.12, voltage: 234.47, current: 0.67, powerOnState: 'on' })

    // local switch + power-on commands are encrypted with devicekey and work with the mock plug
    h.cloud.updates.length = 0
    h.plug.requests.length = 0
    expect(await h.manager.setSwitch(DEVICE_ID, false)).toBe(true)
    expect(await h.manager.setPowerOn(DEVICE_ID, 'stay')).toBe(true)
    await waitFor(() => !h.state.devices[0].pending && !h.state.devices[0].powerOnPending, 3000, 'local commands done')
    expect(h.plug.requests).toContainEqual({ endpoint: 'switches', params: { switches: [{ outlet: 0, switch: 'off' }] } })
    expect(h.plug.requests).toContainEqual({ endpoint: 'startup', params: { startup: 'stay' } })
    expect(h.cloud.updates).toHaveLength(0)

    // cloud fallback must send the cloud apikey, not the LAN key (MockCloud rejects the wrong key with 403)
    h.plug.fail = true
    h.cloud.updates.length = 0
    expect(await h.manager.setSwitch(DEVICE_ID, true)).toBe(true)
    await waitFor(() => h.state.devices[0].source === 'cloud' && h.state.devices[0].state === 'on', 3000, 'cloud fallback state')
    // device reports switches[], so the cloud fallback uses that same shape
    expect(h.cloud.updates.at(-1)).toMatchObject({
      via: 'ws',
      params: { switches: [{ outlet: 0, switch: 'on' }] },
    })
    expect(h.cloud.updates.at(-1)?.params).toEqual({ switches: [{ outlet: 0, switch: 'on' }] })
    expect(h.cloud.devices[0].apikey).toBe(CLOUD_APIKEY)
  })

  it('falls back to the cloud for power-on state when the plug rejects the LAN endpoint or fails locally', async () => {
    const h = await createHarness()
    await h.login()
    await h.waitConnected()
    h.manager.setIpOverride(DEVICE_ID, '127.0.0.1')
    h.emitBeacon({ switch: 'on', power: '25.4', startup: 'off' }, '1')
    await waitFor(() => h.state.devices[0].source === 'local', 3000, 'local state')

    // Plug is reachable on LAN but does not accept /zeroconf/startup: keep LAN state, use cloud WS
    h.plug.startupError = 400
    h.cloud.updates.length = 0
    const ok = await h.manager.setPowerOn(DEVICE_ID, 'on')
    expect(ok).toBe(true)
    await waitFor(
      () => !h.state.devices[0].powerOnPending && h.state.devices[0].powerOnState === 'on',
      3000,
      'cloud fallback power-on state',
    )
    expect(h.cloud.updates.at(-1)).toMatchObject({ deviceid: DEVICE_ID, via: 'ws', params: { startup: 'on' } })
    expect(h.cloud.devices[0].params.startup).toBe('on')
    expect(h.state.devices[0]).toMatchObject({ source: 'local', lanReachable: true, powerOnState: 'on' })
    expect(h.toasts.some((t) => t.message.includes('set to On via eWeLink cloud (realtime)'))).toBe(true)

    // Plug unreachable locally: local state dropped, cloud takes over
    h.plug.startupError = undefined
    h.plug.fail = true
    h.cloud.updates.length = 0
    const ok2 = await h.manager.setPowerOn(DEVICE_ID, 'stay')
    expect(ok2).toBe(true)
    await waitFor(
      () =>
        !h.state.devices[0].powerOnPending &&
        h.state.devices[0].powerOnState === 'stay' &&
        h.state.devices[0].source === 'cloud',
      3000,
      'network failure cloud fallback',
    )
    expect(h.cloud.updates.at(-1)).toMatchObject({ via: 'ws', params: { startup: 'stay' } })

    // With remote access off, a LAN failure is reported clearly
    h.manager.updateSettings({ remoteFallback: false })
    await waitFor(() => h.state.connection.cloud.state === 'local-only', 2000, 'local-only')
    h.cloud.updates.length = 0
    const failed = await h.manager.setPowerOn(DEVICE_ID, 'off')
    expect(failed).toBe(false)
    await waitFor(() => !h.state.devices[0].powerOnPending && !!h.state.devices[0].error, 2000, 'failure shown')
    expect(h.cloud.updates).toHaveLength(0)
    expect(h.state.devices[0].error).toMatch(/Remote access is turned off/)
  })

  it('builds multi-channel configure[] commands for power-on state', async () => {
    const h = await createHarness()
    await h.login()
    await h.waitConnected()
    h.cloud.pushUpdate(
      DEVICE_ID,
      {
        switches: [{ outlet: 0, switch: 'on' }, { outlet: 1, switch: 'off' }],
        configure: [{ outlet: 0, startup: 'on' }, { outlet: 1, startup: 'stay' }],
        // stale scalar value must not win over configure[] channel 0
        startup: 'off',
      },
      true,
    )
    await waitFor(() => h.state.devices[0].powerOnState === 'on', 3000, 'multi-channel startup state')
    h.manager.setIpOverride(DEVICE_ID, '127.0.0.1')
    h.plug.requests.length = 0
    const ok = await h.manager.setPowerOn(DEVICE_ID, 'stay')
    expect(ok).toBe(true)
    await waitFor(() => h.state.devices[0].powerOnState === 'stay', 3000, 'multi power-on state updated')
    expect(h.plug.requests.at(-1)).toEqual({
      endpoint: 'startups',
      params: { configure: [{ outlet: 0, startup: 'stay' }, { outlet: 1, startup: 'stay' }] },
    })
    expect(h.plug.params.configure).toEqual([
      { outlet: 0, startup: 'stay' },
      { outlet: 1, startup: 'stay' },
    ])
  })

  it('reads and changes the power-on delay over LAN first, then falls back to the cloud', async () => {
    const h = await createHarness({
      deviceSpec: {
        uiid: 276,
        params: {
          switches: [{ outlet: 0, switch: 'on' }],
          configure: [{ outlet: 0, startup: 'off', enableDelay: 1, width: 1800000 }],
          power: 1000,
          voltage: 23000,
          current: 40,
        },
      },
    })
    await h.login()
    await h.waitConnected()
    expect(h.state.devices[0]).toMatchObject({
      powerOnState: 'off',
      powerOnDelaySupported: true,
      powerOnDelayEnabled: true,
      powerOnDelaySec: 1800,
      powerOnDelayWidthSec: 1800,
    })
    expect(h.state.devices[0].powerOnPending).toBe(false)

    h.manager.setIpOverride(DEVICE_ID, '127.0.0.1')
    h.emitBeacon(
      {
        switches: [{ outlet: 0, switch: 'on' }],
        configure: [{ outlet: 0, startup: 'off', enableDelay: 0, width: 6000 }],
        power: 1000,
        voltage: 23000,
        current: 40,
      },
      '1',
    )
    await waitFor(
      () => h.state.devices[0].source === 'local' && h.state.devices[0].powerOnDelayEnabled === false,
      3000,
      'local delay state',
    )
    expect(h.state.devices[0]).toMatchObject({
      powerOnDelaySupported: true,
      powerOnDelayEnabled: false,
      powerOnDelaySec: null,
      powerOnDelayWidthSec: 6,
    })

    // enable a 45 s delay locally: startup mode & width/enableDelay are preserved
    h.cloud.updates.length = 0
    h.plug.requests.length = 0
    expect(await h.manager.setPowerOnDelay(DEVICE_ID, true, 45)).toBe(true)
    await waitFor(
      () => !h.state.devices[0].powerOnPending && h.state.devices[0].powerOnDelaySec === 45,
      3000,
      'delay 45s applied locally',
    )
    expect(h.plug.requests.at(-1)).toEqual({
      endpoint: 'startups',
      params: { configure: [{ outlet: 0, startup: 'off', enableDelay: 1, width: 45000 }] },
    })
    expect(h.plug.params.configure).toEqual([
      { outlet: 0, startup: 'off', enableDelay: 1, width: 45000 },
    ])
    expect(h.cloud.updates).toHaveLength(0)
    expect(h.state.devices[0]).toMatchObject({
      powerOnDelayEnabled: true,
      powerOnDelaySec: 45,
      powerOnDelayWidthSec: 45,
      source: 'local',
    })
    expect(h.toasts.some((t) => t.kind === 'success' && /Power-on delay for Living room plug set to 45 s via LAN/.test(t.message))).toBe(true)
    expect(h.store.data.devices[0].params.configure).toEqual([
      { outlet: 0, startup: 'off', enableDelay: 1, width: 45000 },
    ])

    // disable the delay but keep the configured width
    expect(await h.manager.setPowerOnDelay(DEVICE_ID, false, 45)).toBe(true)
    await waitFor(
      () => !h.state.devices[0].powerOnPending && h.state.devices[0].powerOnDelayEnabled === false,
      3000,
      'delay disabled locally',
    )
    expect(h.plug.requests.at(-1)).toEqual({
      endpoint: 'startups',
      params: { configure: [{ outlet: 0, startup: 'off', enableDelay: 0, width: 45000 }] },
    })
    expect(h.state.devices[0]).toMatchObject({ powerOnDelayEnabled: false, powerOnDelaySec: null, powerOnDelayWidthSec: 45 })

    // local failure → cloud WS fallback with the same configure payload
    h.plug.fail = true
    h.cloud.updates.length = 0
    expect(await h.manager.setPowerOnDelay(DEVICE_ID, true, 30)).toBe(true)
    await waitFor(
      () =>
        !h.state.devices[0].powerOnPending &&
        h.state.devices[0].source === 'cloud' &&
        h.state.devices[0].powerOnDelaySec === 30,
      3000,
      'delay applied via cloud',
    )
    expect(h.cloud.updates.at(-1)).toMatchObject({
      deviceid: DEVICE_ID,
      via: 'ws',
      params: { configure: [{ outlet: 0, startup: 'off', enableDelay: 1, width: 30000 }] },
    })
    expect(h.state.devices[0]).toMatchObject({
      powerOnDelayEnabled: true,
      powerOnDelaySec: 30,
      powerOnDelayWidthSec: 30,
    })
    expect(h.toasts.some((t) => t.message.includes('set to 30 s via eWeLink cloud (realtime)'))).toBe(true)

    // invalid ranges and unsupported devices are rejected without sending commands
    const requestsBefore = h.plug.requests.length
    const updatesBefore = h.cloud.updates.length
    expect(await h.manager.setPowerOnDelay(DEVICE_ID, true, 0)).toBe(false)
    expect(await h.manager.setPowerOnDelay(DEVICE_ID, true, 4000)).toBe(false)
    expect(await h.manager.setPowerOnDelay(DEVICE_ID, true, Number.NaN)).toBe(false)
    expect(h.plug.requests).toHaveLength(requestsBefore)
    expect(h.cloud.updates).toHaveLength(updatesBefore)
    expect(h.toasts.some((t) => t.kind === 'error' && /between 0.5 and 3599.5/.test(t.message))).toBe(true)

    // a device whose configure entry has no delay fields is reported as unsupported
    const h2 = await createHarness({
      deviceSpec: {
        params: {
          configure: [{ outlet: 0, startup: 'off' }],
        },
      },
    })
    await h2.login()
    await h2.waitConnected()
    expect(h2.state.devices[0]).toMatchObject({
      powerOnDelaySupported: false,
      powerOnDelayEnabled: false,
      powerOnDelaySec: null,
      powerOnDelayWidthSec: null,
    })
    expect(await h2.manager.setPowerOnDelay(DEVICE_ID, true, 10)).toBe(false)
    expect(h2.plug.requests).toHaveLength(0)
    expect(h2.cloud.updates).toHaveLength(0)
    expect(h2.toasts.some((t) => t.kind === 'error' && /does not report a configurable power-on delay/.test(t.message))).toBe(true)
  })

  it('does not let a stale pre-command beacon revert a just-sent power-on change', async () => {
    const h = await createHarness({
      deviceSpec: {
        uiid: 276,
        params: {
          switches: [{ outlet: 0, switch: 'off' }],
          configure: [{ outlet: 0, startup: 'off', enableDelay: 0, width: 6000 }],
          power: 0,
          voltage: 23100,
          current: 0,
        },
      },
    })
    await h.login()
    await h.waitConnected()
    h.manager.setIpOverride(DEVICE_ID, '127.0.0.1')
    h.emitBeacon(
      {
        switches: [{ outlet: 0, switch: 'off' }],
        configure: [{ outlet: 0, startup: 'off', enableDelay: 0, width: 6000 }],
        power: 0,
      },
      '10',
    )
    await waitFor(() => h.state.devices[0].source === 'local', 3000, 'local state seq 10')

    expect(await h.manager.setPowerOnDelay(DEVICE_ID, true, 45)).toBe(true)
    await waitFor(
      () => !h.state.devices[0].powerOnPending && h.state.devices[0].powerOnDelaySec === 45,
      3000,
      'delay applied',
    )

    // same-seq pre-command beacon (old startup + old delay) arrives late: must be ignored
    h.emitBeacon(
      {
        switches: [{ outlet: 0, switch: 'off' }],
        configure: [{ outlet: 0, startup: 'stay', enableDelay: 0, width: 6000 }],
        power: 0,
      },
      '10',
    )
    await sleep(250)
    expect(h.state.devices[0]).toMatchObject({ powerOnState: 'off', powerOnDelayEnabled: true, powerOnDelaySec: 45 })

    // newer beacon with the device's applied state is accepted
    h.emitBeacon(
      {
        switches: [{ outlet: 0, switch: 'off' }],
        configure: [{ outlet: 0, startup: 'off', enableDelay: 1, width: 45000 }],
        power: 0,
      },
      '12',
    )
    await waitFor(
      () => h.state.devices[0].powerOnDelayEnabled === true && h.state.devices[0].powerOnDelaySec === 45,
      3000,
      'newer beacon accepted',
    )

    // an older seq (11) arriving after seq 12 is stale and ignored
    h.emitBeacon(
      {
        switches: [{ outlet: 0, switch: 'on' }],
        configure: [{ outlet: 0, startup: 'stay', enableDelay: 0, width: 6000 }],
        power: 77,
      },
      '11',
    )
    await sleep(250)
    expect(h.state.devices[0]).toMatchObject({
      powerOnState: 'off',
      powerOnDelayEnabled: true,
      powerOnDelaySec: 45,
      state: 'off',
    })
  })

  it('reads per-device overload protection and saves edits through the cloud with validation', async () => {
    const protectionParams = {
      overload: [
        {
          outlet: 0,
          minAP: { en: 0, val: 200 },
          maxAP: { en: 1, val: 400000 },
          minV: { en: 0, val: 16500 },
          maxV: { en: 1, val: 27700 },
          minC: { en: 0, val: 10 },
          maxC: { en: 1, val: 1600 },
        },
      ],
      pLowRangeMin: 200,
      pLowRangeMax: 400000,
      pUpRangeMin: 200,
      pUpRangeMax: 400000,
      vLowRangeMin: 16500,
      vLowRangeMax: 27700,
      vUpRangeMin: 16500,
      vUpRangeMax: 27700,
      cLowRangeMin: 10,
      cLowRangeMax: 1600,
      cUpRangeMin: 10,
      cUpRangeMax: 1600,
    }
    const h = await createHarness({
      deviceSpec: {
        uiid: 276,
        params: { ...protectionParams, switches: [{ outlet: 0, switch: 'off' }] },
      },
    })
    await h.login()
    await h.waitConnected()
    expect(h.state.devices[0].protection).toEqual({
      limits: {
        power: { min: { enabled: false, value: 2 }, max: { enabled: true, value: 4000 } },
        voltage: { min: { enabled: false, value: 165 }, max: { enabled: true, value: 277 } },
        current: { min: { enabled: false, value: 0.1 }, max: { enabled: true, value: 16 } },
      },
      ranges: {
        power: { min: 2, max: 4000 },
        voltage: { min: 165, max: 277 },
        current: { min: 0.1, max: 16 },
      },
    })
    expect(h.state.devices[0].protectionPending).toBe(false)

    const valid = {
      power: { min: { enabled: false, value: 2 }, max: { enabled: true, value: 3500 } },
      voltage: { min: { enabled: true, value: 200 }, max: { enabled: true, value: 277 } },
      current: { min: { enabled: false, value: 0.1 }, max: { enabled: true, value: 16 } },
    }

    // validation rejects out-of-range and inverted min/max without touching the cloud
    h.cloud.updates.length = 0
    expect(
      await h.manager.setProtection(DEVICE_ID, {
        ...valid,
        power: { ...valid.power, max: { enabled: true, value: 5000 } },
      }),
    ).toBe(false)
    expect(
      await h.manager.setProtection(DEVICE_ID, {
        ...valid,
        voltage: { min: { enabled: true, value: 250 }, max: { enabled: true, value: 240 } },
      }),
    ).toBe(false)
    expect(
      await h.manager.setProtection(DEVICE_ID, { power: valid.power } as never),
    ).toBe(false)
    expect(h.cloud.updates).toHaveLength(0)
    expect(h.toasts.some((t) => t.kind === 'error' && /between 2 and 4000 W/.test(t.message))).toBe(true)
    expect(h.toasts.some((t) => t.kind === 'error' && /Voltage max must be greater than min/.test(t.message))).toBe(true)

    // valid edit goes over cloud WS with hundredths and preserves the array shape
    expect(await h.manager.setProtection(DEVICE_ID, valid)).toBe(true)
    await waitFor(
      () =>
        !h.state.devices[0].protectionPending &&
        h.state.devices[0].protection?.limits.power.max.value === 3500 &&
        h.state.devices[0].protection?.limits.voltage.min.enabled === true &&
        h.state.devices[0].protection?.limits.voltage.min.value === 200,
      3000,
      'protection edit reflected in state',
    )
    expect(h.cloud.updates.at(-1)).toMatchObject({
      deviceid: DEVICE_ID,
      via: 'ws',
      params: {
        overload: [
          {
            outlet: 0,
            minAP: { en: 0, val: 200 },
            maxAP: { en: 1, val: 350000 },
            minV: { en: 1, val: 20000 },
            maxV: { en: 1, val: 27700 },
            minC: { en: 0, val: 10 },
            maxC: { en: 1, val: 1600 },
          },
        ],
      },
    })
    const cloudOverload = (h.cloud.devices[0].params.overload as Array<Record<string, unknown>>)[0] as Record<string, any>
    expect(cloudOverload.maxAP.val).toBe(350000)
    expect(cloudOverload.minV).toEqual({ en: 1, val: 20000 })
    const persistedOverload = h.store.data.devices[0].params.overload as Array<Record<string, unknown>>
    expect(persistedOverload[0].maxAP).toEqual({ en: 1, val: 350000 })
    expect(
      h.toasts.some((t) => t.kind === 'success' && /Protection settings for Living room plug saved via eWeLink cloud \(realtime\)/.test(t.message)),
    ).toBe(true)

    // with remote access off protection cannot be saved and nothing is sent
    h.manager.updateSettings({ remoteFallback: false })
    await waitFor(() => h.state.connection.cloud.state === 'local-only', 2000, 'local-only')
    h.cloud.updates.length = 0
    expect(await h.manager.setProtection(DEVICE_ID, valid)).toBe(false)
    expect(h.cloud.updates).toHaveLength(0)
    await waitFor(() => !h.state.devices[0].protectionPending && !!h.state.devices[0].error, 2000, 'protection error shown')
    expect(h.state.devices[0].error).toMatch(/Turn on Remote access/)
  })

  it('saves overload_00-shaped protection for UIID 190 and rejects unsupported devices', async () => {
    const h190 = await createHarness({
      deviceSpec: {
        uiid: 190,
        params: {
          switches: [{ outlet: 0, switch: 'off' }],
          overload_00: {
            minAP: { en: 0, val: 10 },
            maxAP: { en: 1, val: 400000 },
            minV: { en: 0, val: 16500 },
            maxV: { en: 0, val: 27700 },
            maxC: { en: 1, val: 1700 },
            minC: { en: 0, val: 10 },
          },
          threshold: {
            actPow: { min: 10, max: 400000 },
            voltage: { min: 16500, max: 27700 },
            current: { min: 10, max: 1700 },
          },
        },
      },
    })
    await h190.login()
    await h190.waitConnected()
    expect(h190.state.devices[0].protection?.limits.current.max).toEqual({ enabled: true, value: 17 })
    expect(h190.state.devices[0].protection?.ranges.current).toEqual({ min: 0.1, max: 17 })
    const limits = {
      power: { min: { enabled: false, value: 0.1 }, max: { enabled: true, value: 3000 } },
      voltage: { min: { enabled: false, value: 165 }, max: { enabled: true, value: 250 } },
      current: { min: { enabled: false, value: 0.1 }, max: { enabled: true, value: 17 } },
    }
    h190.cloud.updates.length = 0
    expect(await h190.manager.setProtection(DEVICE_ID, limits)).toBe(true)
    await waitFor(
      () => !h190.state.devices[0].protectionPending && h190.state.devices[0].protection?.limits.voltage.max.enabled === true,
      3000,
      'uiid190 protection saved',
    )
    const update = h190.cloud.updates.at(-1)!
    expect(update.via).toBe('ws')
    expect(update.params).not.toHaveProperty('overload')
    expect(update.params).toMatchObject({
      overload_00: {
        minAP: { en: 0, val: 10 },
        maxAP: { en: 1, val: 300000 },
        minV: { en: 0, val: 16500 },
        maxV: { en: 1, val: 25000 },
        maxC: { en: 1, val: 1700 },
        minC: { en: 0, val: 10 },
      },
    })
    expect(h190.state.devices[0].protection?.limits.power.max.value).toBe(3000)
    expect(h190.state.devices[0].protection?.limits.voltage.max).toEqual({ enabled: true, value: 250 })

    // a device without overload params has no protection editor and rejects saves
    const hPlain = await createHarness()
    await hPlain.login()
    await hPlain.waitConnected()
    expect(hPlain.state.devices[0].protection).toBeNull()
    hPlain.cloud.updates.length = 0
    expect(await hPlain.manager.setProtection(DEVICE_ID, limits)).toBe(false)
    expect(hPlain.cloud.updates).toHaveLength(0)
    expect(hPlain.toasts.some((t) => t.kind === 'error' && /does not report protection settings/.test(t.message))).toBe(true)
  })

  it('uses cloud HTTPS fallback when the realtime websocket cannot connect', async () => {
    const h = await createHarness({ wsOverride: 'ws://127.0.0.1:1/api/ws' })
    await h.login()
    await waitFor(() => h.state.connection.cloud.state === 'offline', 5000, 'ws offline')
    expect(h.state.connection.cloud.ws).toBe(false)

    h.cloud.updates.length = 0
    const ok = await h.manager.setSwitch(DEVICE_ID, true)
    expect(ok).toBe(true)
    await waitFor(
      () => !h.state.devices[0].pending && h.state.devices[0].state === 'on' && h.state.devices[0].source === 'cloud',
      2000,
      'http fallback reflected in state',
    )
    expect(h.cloud.updates).toHaveLength(1)
    expect(h.cloud.updates[0]).toMatchObject({ deviceid: DEVICE_ID, via: 'http', params: { switch: 'on' } })
    expect(h.cloud.devices[0].params.switch).toBe('on')
    expect(h.state.devices[0]).toMatchObject({ state: 'on', source: 'cloud', online: true })
    expect(h.state.devices[0].lastCommand).toMatchObject({ route: 'cloud-http', ok: true })
  })

  it('applies pushed cloud updates and online/offline notifications', async () => {
    const h = await createHarness()
    await h.login()
    await h.waitConnected()
    h.cloud.pushUpdate(DEVICE_ID, { switch: 'on', power: '77.7', voltage: '231.0', current: '0.336' }, true)
    await waitFor(() => h.state.devices[0].power === 77.7, 3000, 'pushed cloud state')
    expect(h.state.devices[0]).toMatchObject({ state: 'on', source: 'cloud', online: true })
    expect(h.state.totalPower).toBe(77.7)

    h.cloud.pushUpdate(DEVICE_ID, { online: false } as unknown as Record<string, unknown>, false)
    await waitFor(() => h.state.devices[0].online === false, 3000, 'offline notification')
    expect(h.state.devices[0].power).toBe(77.7) // last known values remain visible
    expect(h.state.totalPower).toBe(0) // but offline plugs are excluded from total

    h.cloud.pushUpdate(DEVICE_ID, { online: true }, true)
    await waitFor(() => h.state.devices[0].online === true, 3000, 'online notification')
  })

  it('falls back to local-only when the session expires, keeping keys for LAN control', async () => {
    const h = await createHarness()
    await h.login()
    await h.waitConnected()
    h.manager.setIpOverride(DEVICE_ID, '127.0.0.1')
    h.emitBeacon({ switch: 'on', power: '10' }, '1')
    await waitFor(() => h.state.devices[0].source === 'local', 3000, 'local state')

    h.cloud.token = 'rotated-token'
    await h.manager.refresh()
    await waitFor(() => h.state.connection.cloud.state === 'expired', 3000, 'expired state')
    expect(h.store.data.auth?.at).toBe('')
    expect(h.state.auth.loggedIn).toBe(true)
    expect(h.state.devices).toHaveLength(1)
    expect(h.toasts.some((t) => /session expired/i.test(t.message))).toBe(true)

    h.plug.requests.length = 0
    h.cloud.updates.length = 0
    const ok = await h.manager.setSwitch(DEVICE_ID, false)
    expect(ok).toBe(true)
    expect(h.plug.requests.at(-1)).toEqual({ endpoint: 'switch', params: { switch: 'off' } })
    expect(h.cloud.updates).toHaveLength(0)

    // a fresh sign-in restores remote access
    const relogin = await h.manager.login({
      email: 'me@example.com',
      password: 'secret',
      countryCode: '+216',
      region: 'auto',
      rememberPassword: false,
    })
    expect(relogin).toEqual({ ok: true })
    await h.waitConnected()
    expect(h.state.connection.cloud.state).toBe('connected')
  })

  it('clamps settings and validates LAN IP overrides', async () => {
    const h = await createHarness()
    await h.login()
    expect(h.manager.updateSettings({ refreshIntervalSec: 999 }).refreshIntervalSec).toBe(120)
    await waitFor(() => h.state.settings.refreshIntervalSec === 120, 2000, 'clamped high value')
    expect(h.manager.updateSettings({ refreshIntervalSec: 1 }).refreshIntervalSec).toBe(5)
    await waitFor(() => h.state.settings.refreshIntervalSec === 5, 2000, 'clamped low value')
    expect(h.store.data.settings.refreshIntervalSec).toBe(5)

    expect(() => h.manager.setIpOverride(DEVICE_ID, '999.1.1.1')).toThrow(/valid IPv4/)
    expect(() => h.manager.setIpOverride(DEVICE_ID, 'not-an-ip')).toThrow(/valid IPv4/)
    h.manager.setIpOverride(DEVICE_ID, ' 192.168.1.50 ')
    expect(h.lan.getIp(DEVICE_ID)).toBe('192.168.1.50')
    await waitFor(() => h.state.settings.ipOverrides[DEVICE_ID] === '192.168.1.50', 2000, 'override reflected')
    h.manager.setIpOverride(DEVICE_ID, '')
    expect(h.lan.getIp(DEVICE_ID)).toBeUndefined()
    await waitFor(() => h.state.settings.ipOverrides[DEVICE_ID] === undefined, 2000, 'override cleared')

    // "remember password" is ignored when no secure storage is available
    const relogin = await h.manager.login({
      email: 'me@example.com',
      password: 'secret',
      countryCode: '+216',
      region: 'auto',
      rememberPassword: true,
    })
    expect(relogin.ok).toBe(true)
    expect(h.store.data.auth?.passwordEnc).toBeUndefined()
  })

  it('uses the remembered password once to recover an expired session', async () => {
    const crypto: StoreCrypto = {
      encrypt: (plain) => `v1:${Buffer.from(plain, 'utf8').toString('base64')}`,
      decrypt: (cipher) => Buffer.from(cipher.replace(/^v1:/, ''), 'base64').toString('utf8'),
    }
    const h = await createHarness({ safeStorageAvailable: true, crypto })
    const res = await h.manager.login({
      email: 'me@example.com',
      password: 'secret',
      countryCode: '+216',
      region: 'auto',
      rememberPassword: true,
    })
    expect(res).toEqual({ ok: true })
    await h.waitConnected()
    expect(h.store.data.auth?.passwordEnc).toBeTruthy()
    const raw = fs.readFileSync(path.join(h.tmpDir, 'config.json'), 'utf8')
    expect(raw).not.toContain('secret')
    expect(raw).not.toContain('"password"')

    // rotate the token server-side and force an auth failure on refresh
    h.cloud.token = 'rotated-token'
    const loginsBefore = h.cloud.loginAttempts.length
    await h.manager.refresh()
    await waitFor(() => h.store.data.auth?.at === 'rotated-token', 4000, 'auto re-login refreshed token')
    await waitFor(() => h.state.connection.cloud.state === 'connected', 5000, 'cloud reconnected')
    expect(h.cloud.loginAttempts.length).toBe(loginsBefore + 1)
    expect(h.cloud.loginAttempts.at(-1)?.password).toBe('secret')
    expect(h.store.data.auth?.passwordEnc).toBeTruthy()
    expect(h.state.auth.loggedIn).toBe(true)
  })

  it('drops an outdated remembered password instead of looping', async () => {
    const crypto: StoreCrypto = {
      encrypt: (plain) => `v1:${Buffer.from(plain, 'utf8').toString('base64')}`,
      decrypt: (cipher) => Buffer.from(cipher.replace(/^v1:/, ''), 'base64').toString('utf8'),
    }
    const h = await createHarness({ safeStorageAvailable: true, crypto })
    const res = await h.manager.login({
      email: 'me@example.com',
      password: 'secret',
      countryCode: '+216',
      region: 'auto',
      rememberPassword: true,
    })
    expect(res).toEqual({ ok: true })
    await h.waitConnected()
    h.cloud.token = 'rotated-token'
    h.cloud.password = 'changed-on-server'
    await h.manager.refresh()
    await waitFor(() => h.store.data.auth?.at === '' && !h.store.data.auth?.passwordEnc, 4000, 'remembered password dropped')
    await waitFor(() => h.state.connection.cloud.state === 'expired', 3000, 'still expired')
    expect(h.state.auth.loggedIn).toBe(true)
    expect(h.state.devices).toHaveLength(1)
  })

  it('clears account, device keys and history on sign out', async () => {
    const h = await createHarness()
    await h.login()
    await h.waitConnected()
    expect(h.lan.hasKey(DEVICE_ID)).toBe(true)
    await h.manager.logout()
    expect(h.state.auth.loggedIn).toBe(false)
    expect(h.state.devices).toHaveLength(0)
    expect(h.state.totalPower).toBe(0)
    expect(h.store.data.auth).toBeUndefined()
    expect(h.store.data.devices).toHaveLength(0)
    expect(Object.keys(h.store.data.history)).toHaveLength(0)
    expect(h.lan.hasKey(DEVICE_ID)).toBe(false)
    const raw = fs.readFileSync(path.join(h.tmpDir, 'config.json'), 'utf8')
    expect(raw).not.toContain(DEVICE_ID)
    expect(raw).not.toContain(LAN_KEY)
  })
})
