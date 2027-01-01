import { afterEach, describe, expect, it } from 'vitest'
import { LanError, LanManager, type LanStateEvent } from '../src/main/ewelink/lan'
import type { FetchLike } from '../src/main/ewelink/cloud'
import { MockPlug, makeBeaconTxt } from './helpers/mocks'

const fetchImpl = globalThis.fetch.bind(globalThis) as unknown as FetchLike
const DEVICE_ID = '1002a631ff'
const LAN_KEY = '0123456789abcdef0123456789abcdef'

let plug: MockPlug
let lan: LanManager

afterEach(async () => {
  if (lan) await lan.stop()
  if (plug) await plug.stop()
})

describe('LanManager', () => {
  it('sends an encrypted switch command over the local HTTP API', async () => {
    plug = new MockPlug({ deviceid: DEVICE_ID, lanKey: LAN_KEY, state: 'off' })
    await plug.start()
    lan = new LanManager({ passiveOnly: true, httpPort: plug.port, httpTimeoutMs: 1200, fetchImpl })
    await lan.start()
    lan.setDevices([{ id: DEVICE_ID, lanKey: LAN_KEY, uiid: 32 }], { [DEVICE_ID]: '127.0.0.1' })

    expect(lan.isReachable(DEVICE_ID)).toBe(false)
    expect(lan.hasIp(DEVICE_ID)).toBe(true)
    expect(lan.getIp(DEVICE_ID)).toBe('127.0.0.1')

    const result = await lan.sendSwitch(DEVICE_ID, true)
    expect(result.ip).toBe('127.0.0.1')
    expect(plug.requests).toHaveLength(1)
    expect(plug.requests[0]).toEqual({ endpoint: 'switch', params: { switch: 'on' } })
    expect(plug.params.switch).toBe('on')
    // a successful call proves the device is reachable right now
    expect(lan.isReachable(DEVICE_ID)).toBe(true)
    expect(lan.foundCount()).toBe(1)

    await lan.sendSwitch(DEVICE_ID, false)
    expect(plug.requests[1]).toEqual({ endpoint: 'switch', params: { switch: 'off' } })
    expect(plug.params.switch).toBe('off')
  })

  it('supports multi-channel plugins via the switches endpoint', async () => {
    plug = new MockPlug({ deviceid: DEVICE_ID, lanKey: LAN_KEY })
    await plug.start()
    lan = new LanManager({ passiveOnly: true, httpPort: plug.port, httpTimeoutMs: 1200, fetchImpl })
    await lan.start()
    lan.setDevices([{ id: DEVICE_ID, lanKey: LAN_KEY, uiid: 2, hasSwitches: true }], { [DEVICE_ID]: '127.0.0.1' })
    await lan.sendSwitch(DEVICE_ID, true)
    expect(plug.requests[0].endpoint).toBe('switches')
    expect(plug.requests[0].params).toEqual({ switches: [{ outlet: 0, switch: 'on' }] })
  })

  it('sends encrypted power-on state commands to startup/startups', async () => {
    plug = new MockPlug({ deviceid: DEVICE_ID, lanKey: LAN_KEY })
    await plug.start()
    lan = new LanManager({ passiveOnly: true, httpPort: plug.port, httpTimeoutMs: 1200, fetchImpl })
    await lan.start()
    lan.setDevices([{ id: DEVICE_ID, lanKey: LAN_KEY, uiid: 32 }], { [DEVICE_ID]: '127.0.0.1' })

    await lan.sendControl(DEVICE_ID, 'startup', { startup: 'stay' })
    expect(plug.requests.at(-1)).toEqual({ endpoint: 'startup', params: { startup: 'stay' } })
    expect(plug.params.startup).toBe('stay')

    await lan.sendControl(DEVICE_ID, 'startups', {
      configure: [{ outlet: 0, startup: 'on' }, { outlet: 1, startup: 'off' }],
    })
    expect(plug.requests.at(-1)).toEqual({
      endpoint: 'startups',
      params: { configure: [{ outlet: 0, startup: 'on' }, { outlet: 1, startup: 'off' }] },
    })
    expect(plug.params.configure).toEqual([
      { outlet: 0, startup: 'on' },
      { outlet: 1, startup: 'off' },
    ])

    // a plug that answers with an error is reported as a device error (not a network error)
    plug.startupError = 400
    await expect(lan.sendControl(DEVICE_ID, 'startup', { startup: 'off' })).rejects.toMatchObject({
      code: 'device-error',
    })
  })

  it('ignores out-of-order beacons and pre-command beacons until a newer seq arrives', async () => {
    plug = new MockPlug({ deviceid: DEVICE_ID, lanKey: LAN_KEY })
    await plug.start()
    lan = new LanManager({ passiveOnly: true, httpPort: plug.port, httpTimeoutMs: 800, fetchImpl })
    await lan.start()
    lan.setDevices([{ id: DEVICE_ID, lanKey: LAN_KEY, uiid: 276 }], {})

    const states: LanStateEvent[] = []
    lan.on('state', (s: LanStateEvent) => states.push(s))
    const emit = (params: Record<string, unknown>, seq: string) => {
      ;(lan as unknown as { onBeacon: (b: unknown) => void }).onBeacon({
        deviceId: DEVICE_ID,
        source: '192.168.1.44',
        ip: '192.168.1.44',
        fqdn: `eWeLink_${DEVICE_ID}._ewelink._tcp.local`,
        txt: makeBeaconTxt(DEVICE_ID, LAN_KEY, params, { seq }),
        receivedAt: Date.now(),
      })
    }

    emit({ switch: 'on', power: '10' }, '10')
    expect(states).toHaveLength(1)
    expect(states[0].seq).toBe('10')

    // older sequence arriving late is ignored
    emit({ switch: 'off', power: '0' }, '9')
    expect(states).toHaveLength(1)

    // a command was sent while last seen seq was 10: pre-command beacons are suppressed
    lan.noteCommand(DEVICE_ID)
    emit({ switch: 'off', power: '0' }, '10')
    expect(states).toHaveLength(1)

    // the device's new state (higher seq) is accepted and clears the pending command
    emit({ switch: 'off', power: '0' }, '12')
    expect(states).toHaveLength(2)
    expect(states[1]).toMatchObject({ seq: '12' })
    expect(states[1].params).toMatchObject({ switch: 'off' })

    // older seqs are ignored even after the pending command was cleared
    emit({ switch: 'on', power: '99' }, '11')
    emit({ switch: 'on', power: '99' }, '10')
    expect(states).toHaveLength(2)

    // same newest seq re-announced refreshes freshness (emits cached state again)
    emit({ switch: 'off', power: '0' }, '12')
    expect(states).toHaveLength(3)
  })

  it('fails with a LanError when the device refuses or is offline', async () => {
    plug = new MockPlug({ deviceid: DEVICE_ID, lanKey: LAN_KEY })
    await plug.start()
    lan = new LanManager({ passiveOnly: true, httpPort: plug.port, httpTimeoutMs: 800, fetchImpl })
    await lan.start()
    lan.setDevices([{ id: DEVICE_ID, lanKey: LAN_KEY, uiid: 32 }], { [DEVICE_ID]: '127.0.0.1' })

    plug.fail = true
    await expect(lan.sendSwitch(DEVICE_ID, true)).rejects.toBeInstanceOf(LanError)
    await expect(lan.sendSwitch(DEVICE_ID, true)).rejects.toMatchObject({ code: 'network' })

    plug.fail = false
    // device with no address and no override
    lan.setDevices([{ id: DEVICE_ID, lanKey: LAN_KEY, uiid: 32 }], {})
    await expect(lan.sendSwitch(DEVICE_ID, true)).rejects.toMatchObject({ code: 'no-ip' })
    // device with no key
    lan.setDevices([], { [DEVICE_ID]: '127.0.0.1' })
    await expect(lan.sendSwitch(DEVICE_ID, true)).rejects.toMatchObject({ code: 'no-key' })
  })

  it('decrypts mDNS beacons with the stored lan key and tracks presence', async () => {
    plug = new MockPlug({ deviceid: DEVICE_ID, lanKey: LAN_KEY })
    await plug.start()
    lan = new LanManager({ passiveOnly: true, httpPort: plug.port, httpTimeoutMs: 800, fetchImpl })
    await lan.start()
    lan.setDevices([{ id: DEVICE_ID, lanKey: LAN_KEY, uiid: 32 }], {})

    const states: LanStateEvent[] = []
    const presences: Array<{ id: string; ip: string }> = []
    lan.on('state', (s: LanStateEvent) => states.push(s))
    lan.on('presence', (p: { id: string; ip: string }) => presences.push(p))

    // simulate the browser emitting a beacon
    const emitBeacon = (params: Record<string, unknown>, seq: string, at: number) => {
      ;(lan as unknown as { onBeacon: (b: unknown) => void }).onBeacon({
        deviceId: DEVICE_ID,
        source: '192.168.1.44',
        ip: '192.168.1.44',
        fqdn: `eWeLink_${DEVICE_ID}._ewelink._tcp.local`,
        txt: makeBeaconTxt(DEVICE_ID, LAN_KEY, params, { seq }),
        receivedAt: at,
      })
    }
    const t0 = Date.now()
    emitBeacon({ switch: 'on', power: '18.4', voltage: '230.4', current: '0.08' }, '10', t0)
    expect(states).toHaveLength(1)
    expect(states[0]).toMatchObject({ id: DEVICE_ID, ip: '192.168.1.44', seq: '10' })
    expect(states[0].params).toMatchObject({ switch: 'on', power: '18.4', voltage: '230.4', current: '0.08' })
    expect(lan.isReachable(DEVICE_ID, t0)).toBe(true)
    expect(lan.getIp(DEVICE_ID)).toBe('192.168.1.44')
    expect(presences.at(-1)).toMatchObject({ id: DEVICE_ID, ip: '192.168.1.44' })

    // same encrypted state re-announced later is emitted again (keeps presence fresh)
    emitBeacon({ switch: 'on', power: '18.4' }, '10', t0 + 4000)
    expect(states).toHaveLength(2)
    expect(lan.isReachable(DEVICE_ID, t0 + 4000)).toBe(true)

    // presence expires after the window
    expect(lan.isReachable(DEVICE_ID, t0 + 4000 + 31_000)).toBe(false)

    // wrong key: still present, no state emitted
    lan.setDevices([{ id: DEVICE_ID, lanKey: 'ffffffffffffffffffffffffffffffff', uiid: 32 }], {})
    const before = states.length
    emitBeacon({ switch: 'off' }, '11', t0 + 5000)
    expect(states).toHaveLength(before)
    expect(lan.isReachable(DEVICE_ID, t0 + 5000)).toBe(true)
  })
})
