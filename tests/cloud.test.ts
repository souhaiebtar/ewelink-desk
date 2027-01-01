import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CloudClient, CloudError, loginCloud, type CloudSession, type FetchLike } from '../src/main/ewelink/cloud'
import { MockCloud } from './helpers/mocks'

const fetchImpl = globalThis.fetch.bind(globalThis) as unknown as FetchLike

const DEVICE = {
  deviceid: '1002a631ff',
  name: 'Living room plug',
  apikey: '0123456789abcdef0123456789abcdef',
  devicekey: 'fedcba9876543210fedcba9876543210',
  uiid: 32,
  model: 'S31',
  productModel: 'S31',
  online: true,
  params: { switch: 'off', power: '12.5', voltage: '230.1', current: '0.054' },
}

async function waitFor(check: () => boolean, timeoutMs = 4000, label = 'condition'): Promise<void> {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((r) => setTimeout(r, 15))
  }
}

let cloud: MockCloud

beforeEach(async () => {
  cloud = new MockCloud({ devices: [{ ...DEVICE, params: { ...DEVICE.params } }] })
  await cloud.start()
})

afterEach(async () => {
  await cloud.stop()
})

describe('loginCloud', () => {
  it('signs the request body, sends the app id and returns a session', async () => {
    const session = await loginCloud(
      { email: 'me@example.com', password: 'secret', countryCode: '216', region: 'auto' },
      { fetchImpl, apiBase: cloud.baseUrl },
    )
    expect(session.at).toBe(cloud.token)
    expect(session.userApiKey).toBe(cloud.userApiKey)
    expect(session.region).toBe('eu')
    expect(session.countryCode).toBe('+216')
    expect(cloud.loginAttempts).toHaveLength(1)
    expect(cloud.loginAttempts[0]).toMatchObject({
      email: 'me@example.com',
      password: 'secret',
      sigOk: true,
      appid: 'Uw83EKZFxdif7XFXEsrpduz5YyjP7nTl',
    })
  })

  it('honours an explicit region', async () => {
    const session = await loginCloud(
      { email: 'me@example.com', password: 'secret', countryCode: '+216', region: 'cn' },
      { fetchImpl, apiBase: cloud.baseUrl },
    )
    expect(session.region).toBe('cn')
  })

  it('follows the region hint returned with error 10004', async () => {
    cloud.redirectRegionOnce = 'us'
    const session = await loginCloud(
      { email: 'me@example.com', password: 'secret', countryCode: '+216', region: 'auto' },
      { fetchImpl, apiBase: cloud.baseUrl },
    )
    expect(session.region).toBe('us')
    expect(cloud.loginAttempts).toHaveLength(2)
  })

  it('reports wrong credentials clearly', async () => {
    await expect(
      loginCloud(
        { email: 'me@example.com', password: 'wrongpass', countryCode: '+216', region: 'auto' },
        { fetchImpl, apiBase: cloud.baseUrl },
      ),
    ).rejects.toMatchObject({ message: 'Wrong email or password.', code: 10014 })
    expect(cloud.loginAttempts.map((a) => a.password)).toContain('wrongpass')
  })

  it('reports unreachable cloud with a friendly message', async () => {
    await expect(
      loginCloud(
        { email: 'me@example.com', password: 'secret', countryCode: '+216', region: 'auto' },
        { fetchImpl, apiBase: 'http://127.0.0.1:1' },
      ),
    ).rejects.toThrow(/Cannot reach the eWeLink cloud/)
  })
})

describe('CloudClient', () => {
  let session: CloudSession
  let client: CloudClient

  beforeEach(async () => {
    session = await loginCloud(
      { email: 'me@example.com', password: 'secret', countryCode: '+216', region: 'auto' },
      { fetchImpl, apiBase: cloud.baseUrl },
    )
    client = new CloudClient(session, {
      fetchImpl,
      apiBase: cloud.baseUrl,
      wsUrlOverride: `ws://127.0.0.1:${cloud.port}/api/ws`,
    })
  })

  afterEach(() => {
    client.stopWS()
  })

  it('lists devices from every home and skips scenes and groups', async () => {
    const devices = await client.fetchDevices()
    expect(devices).toHaveLength(1)
    expect(devices[0]).toMatchObject({
      deviceid: DEVICE.deviceid,
      name: DEVICE.name,
      apikey: DEVICE.apikey,
      devicekey: DEVICE.devicekey,
      uiid: 32,
      model: 'S31',
      productModel: 'S31',
      online: true,
    })
    expect(devices[0].params).toMatchObject({ switch: 'off', power: '12.5', voltage: '230.1', current: '0.054' })
    expect(client.lastSyncAt).not.toBeNull()
  })

  it('connects the websocket, switches a plug and receives pushed updates', async () => {
    client.startWS()
    await waitFor(() => client.wsConnected, 4000, 'websocket handshake')
    expect(client.connState).toBe('connected')

    await client.sendUpdateWS(DEVICE.deviceid, DEVICE.apikey, { switch: 'on' })
    const wsUpdate = cloud.updates.find((u) => u.via === 'ws')
    expect(wsUpdate).toBeDefined()
    expect(wsUpdate!.params).toEqual({ switch: 'on' })
    expect(cloud.devices[0].params.switch).toBe('on')

    const updates: Array<{ deviceid: string; params: Record<string, unknown>; online?: boolean }> = []
    client.on('device-update', (u) => updates.push(u))
    cloud.pushUpdate(DEVICE.deviceid, { switch: 'off', power: '3.2' }, true)
    await waitFor(() => updates.length > 0, 2000, 'pushed update')
    expect(updates[0]).toMatchObject({
      deviceid: DEVICE.deviceid,
      params: { switch: 'off', power: '3.2' },
      online: true,
    })
    expect(updates[0].params).not.toHaveProperty('online')

    cloud.devices[0].params.power = '9.9'
    await client.requestUpdateWS(DEVICE.deviceid, DEVICE.apikey)
    await waitFor(
      () => updates.some((u) => u.params.power === '9.9'),
      2000,
      'query response',
    )
  })

  it('sends commands over HTTPS (type=1) when the websocket is not running', async () => {
    await client.sendUpdateHTTP(DEVICE.deviceid, { switch: 'on' })
    const httpUpdate = cloud.updates.find((u) => u.via === 'http')
    expect(httpUpdate).toBeDefined()
    expect(httpUpdate!.params).toEqual({ switch: 'on' })
    expect(cloud.devices[0].params.switch).toBe('on')
    // the mock rejects type=2 with 405 like the real service; a successful update proves type=1 was sent
    await expect(client.sendUpdateHTTP('unknown-device', { switch: 'on' })).rejects.toMatchObject({ code: 404 })
  })

  it('rejects WebSocket commands sent with the LAN devicekey instead of the cloud apikey', async () => {
    client.startWS()
    await waitFor(() => client.wsConnected, 4000, 'websocket handshake')
    await expect(client.sendUpdateWS(DEVICE.deviceid, DEVICE.devicekey, { switch: 'on' })).rejects.toMatchObject({
      code: 403,
    })
    expect(cloud.updates).toHaveLength(0)
    // with the cloud apikey the command goes through
    await client.sendUpdateWS(DEVICE.deviceid, DEVICE.apikey, { switch: 'on' })
    expect(cloud.updates).toHaveLength(1)
  })

  it('throws a CloudError when the websocket is not connected', async () => {
    await expect(client.sendUpdateWS(DEVICE.deviceid, DEVICE.apikey, { switch: 'on' })).rejects.toMatchObject({
      code: 'ws-closed',
    })
    await expect(client.sendUpdateWS(DEVICE.deviceid, DEVICE.apikey, { switch: 'on' })).rejects.toBeInstanceOf(CloudError)
  })

  it('reports an expired session when HTTP auth fails', async () => {
    const errors: unknown[] = []
    client.on('auth-error', (e) => errors.push(e))
    cloud.token = 'another-token'
    await expect(client.fetchDevices()).rejects.toMatchObject({ code: 401 })
    expect(errors).toHaveLength(1)
    expect(client.connState).toBe('expired')
  })

  it('stops reconnecting when the websocket handshake reports an expired session', async () => {
    cloud.rejectHandshake = 406
    const errors: unknown[] = []
    client.on('auth-error', (e) => errors.push(e))
    client.startWS()
    await waitFor(() => client.connState === 'expired', 4000, 'expired state')
    expect(errors.length).toBeGreaterThan(0)
    expect(client.wsConnected).toBe(false)
  })
})
