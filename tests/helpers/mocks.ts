import http from 'node:http'
import { createDecipheriv, createHmac, randomBytes } from 'node:crypto'
import { WebSocketServer, type WebSocket } from 'ws'
import { APP_ID, APP_SECRET } from '../../src/main/ewelink/cloud'
import { aesEncrypt, deriveLanKey } from '../../src/main/ewelink/protocol'

export interface MockDeviceSpec {
  deviceid: string
  name: string
  /** cloud device apikey (WS `apikey` field) */
  apikey: string
  /** per-device LAN key; defaults to apikey when omitted */
  devicekey?: string
  uiid: number
  model: string
  productModel: string
  online: boolean
  params: Record<string, unknown>
}

export interface CloudUpdateRecord {
  deviceid: string
  params: Record<string, unknown>
  via: 'ws' | 'http'
}

export interface MockCloudOptions {
  devices?: MockDeviceSpec[]
  email?: string
  password?: string
  token?: string
  userApiKey?: string
}

function readJson(req: http.IncomingMessage): Promise<{ raw: string; body: Record<string, unknown> | null }> {
  return new Promise((resolve) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      try {
        const parsed = JSON.parse(raw)
        resolve({ raw, body: parsed && typeof parsed === 'object' ? parsed : null })
      } catch {
        resolve({ raw, body: null })
      }
    })
  })
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const text = JSON.stringify(payload)
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(text)
}

export class MockCloud {
  server: http.Server
  wss: WebSocketServer
  port = 0
  baseUrl = ''
  devices: MockDeviceSpec[]
  email: string
  password: string
  token: string
  userApiKey: string

  loginAttempts: Array<{ email?: string; password?: string; sigOk: boolean; appid: string | undefined }> = []
  updates: CloudUpdateRecord[] = []
  requests: Array<{ method: string; url: string }> = []
  sockets = new Set<WebSocket>()
  rejectHandshake: number | null = null
  /** if set, the next login attempt answers 10004 with this region (once) */
  redirectRegionOnce: string | null = null

  constructor(opts: MockCloudOptions = {}) {
    this.devices = opts.devices ?? []
    this.email = opts.email ?? 'me@example.com'
    this.password = opts.password ?? 'secret'
    this.token = opts.token ?? 'abc123def456'
    this.userApiKey = opts.userApiKey ?? 'userkey123'
    this.server = http.createServer((req, res) => void this.handleHttp(req, res))
    this.wss = new WebSocketServer({ noServer: true })
    this.server.on('upgrade', (req, socket, head) => {
      this.wss.handleUpgrade(req, socket, head, (ws) => this.wss.emit('connection', ws, req))
    })
    this.wss.on('connection', (ws) => {
      this.sockets.add(ws)
      ws.on('message', (raw) => this.handleWs(ws, raw.toString()))
      ws.on('close', () => this.sockets.delete(ws))
    })
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', () => resolve()))
    const addr = this.server.address()
    if (!addr || typeof addr === 'string') throw new Error('no port')
    this.port = addr.port
    this.baseUrl = `http://127.0.0.1:${this.port}`
  }

  async stop(): Promise<void> {
    for (const ws of this.sockets) ws.terminate()
    this.sockets.clear()
    await new Promise<void>((resolve) => this.wss.close(() => resolve()))
    await new Promise<void>((resolve) => this.server.close(() => resolve()))
  }

  private authorized(req: http.IncomingMessage): boolean {
    return req.headers.authorization === `Bearer ${this.token}`
  }

  private device(deviceid: string): MockDeviceSpec | undefined {
    return this.devices.find((d) => d.deviceid === deviceid)
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    this.requests.push({ method: req.method ?? 'GET', url: url.pathname + url.search })
    const { raw, body } = await readJson(req)

    if (req.method === 'POST' && url.pathname === '/v2/user/login') {
      const sig = req.headers.authorization ?? ''
      const expected = `Sign ${createHmac('sha256', APP_SECRET).update(raw).digest('base64')}`
      const sigOk = sig === expected
      const appid = req.headers['x-ck-appid'] as string | undefined
      this.loginAttempts.push({
        email: body?.email as string | undefined,
        password: body?.password as string | undefined,
        sigOk,
        appid,
      })
      if (!sigOk || appid !== APP_ID) {
        sendJson(res, 200, { error: 400, msg: 'sign verification failed', data: {} })
        return
      }
      if (this.redirectRegionOnce) {
        const region = this.redirectRegionOnce
        this.redirectRegionOnce = null
        sendJson(res, 200, { error: 10004, msg: 'redirect', data: { region } })
        return
      }
      if (body?.email === this.email && body?.password === this.password) {
        sendJson(res, 200, {
          error: 0,
          data: { at: this.token, rt: 'refresh', user: { apikey: this.userApiKey, email: this.email } },
        })
      } else {
        sendJson(res, 200, { error: 10014, msg: 'account or password error!', data: {} })
      }
      return
    }

    if (req.method === 'POST' && url.pathname === '/dispatch/app') {
      sendJson(res, 200, { error: 0, domain: '127.0.0.1', port: this.port })
      return
    }

    if (!this.authorized(req)) {
      sendJson(res, 200, { error: 401, msg: 'cannot found access token info', data: {} })
      return
    }

    if (req.method === 'GET' && url.pathname === '/v2/family') {
      sendJson(res, 200, { error: 0, data: { familyList: [{ id: 'home1', name: 'Home' }] } })
      return
    }

    if (req.method === 'GET' && url.pathname === '/v2/device/thing') {
      const thingList: unknown[] = this.devices.map((d) => ({
        itemType: 1,
        itemData: {
          deviceid: d.deviceid,
          name: d.name,
          apikey: d.apikey,
          devicekey: d.devicekey ?? d.apikey,
          productModel: d.productModel,
          online: d.online,
          params: { ...d.params },
          extra: { uiid: d.uiid, model: d.model },
        },
      }))
      // groups and scenes must be ignored by the client
      thingList.push({ itemType: 3, itemData: { id: 'group1', name: 'All plugs', params: {} } })
      thingList.push({ itemType: 2, itemData: { id: 'scene1', name: 'Movie time' } })
      sendJson(res, 200, { error: 0, data: { thingList } })
      return
    }

    if (req.method === 'POST' && url.pathname === '/v2/device/thing/status') {
      const id = String(body?.id ?? '')
      const params = (body?.params && typeof body.params === 'object' ? body.params : {}) as Record<string, unknown>
      // eWeLink treats type 2 as a group: mirror its real 405 error when the client gets this wrong.
      if (Number(body?.type) !== 1) {
        sendJson(res, 200, {
          error: 405,
          msg: `get the group status error,can't find with groupid:${id}`,
          data: {},
        })
        return
      }
      const dev = this.device(id)
      if (!dev) {
        sendJson(res, 200, { error: 404, msg: 'device not found', data: {} })
        return
      }
      this.updates.push({ deviceid: id, params: { ...params }, via: 'http' })
      Object.assign(dev.params, params)
      sendJson(res, 200, { error: 0, data: {} })
      return
    }

    sendJson(res, 404, { error: 404, msg: 'not found' })
  }

  private handleWs(ws: WebSocket, text: string): void {
    if (text === 'ping') {
      ws.send('pong')
      return
    }
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(text)
    } catch {
      return
    }
    const sequence = msg.sequence
    if (msg.action === 'userOnline') {
      if (this.rejectHandshake !== null) {
        ws.send(JSON.stringify({ error: this.rejectHandshake, sequence }))
        return
      }
      ws.send(JSON.stringify({ error: 0, sequence, config: { hb: 1, hbInterval: 30 } }))
      return
    }
    if (msg.action === 'update') {
      const deviceid = String(msg.deviceid ?? '')
      const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>
      const dev = this.device(deviceid)
      // The WS `apikey` field must be the cloud device apikey (or the user apikey), never the LAN devicekey.
      if (dev && msg.apikey !== dev.apikey && msg.apikey !== this.userApiKey) {
        ws.send(JSON.stringify({ error: 403, sequence, deviceid, action: 'update', params: {} }))
        return
      }
      this.updates.push({ deviceid, params: { ...params }, via: 'ws' })
      if (dev) {
        Object.assign(dev.params, params)
        if (Array.isArray(params.configure)) {
          // mirror what a plug does: reflect channel 0 in its reported params
          const first = (params.configure as Array<Record<string, unknown>>).find((c) => c.outlet === 0)
          if (first && typeof first.startup === 'string') dev.params.startup = first.startup
        }
      }
      ws.send(
        JSON.stringify({
          error: dev ? 0 : 404,
          sequence,
          deviceid,
          action: 'update',
          params: { ...params },
        }),
      )
      return
    }
    if (msg.action === 'query') {
      const deviceid = String(msg.deviceid ?? '')
      const dev = this.device(deviceid)
      if (dev && msg.apikey !== dev.apikey && msg.apikey !== this.userApiKey) {
        ws.send(JSON.stringify({ error: 403, sequence, deviceid, action: 'update', params: {} }))
        return
      }
      ws.send(
        JSON.stringify({
          error: 0,
          sequence,
          deviceid,
          action: 'update',
          params: dev ? { ...dev.params } : {},
        }),
      )
    }
  }

  /** Push an unsolicited update to all connected websocket clients. */
  pushUpdate(deviceid: string, params: Record<string, unknown>, online = true): void {
    const payload = JSON.stringify({ action: 'update', deviceid, params: { ...params, online } })
    for (const ws of this.sockets) {
      try {
        ws.send(payload)
      } catch {
        // ignore
      }
    }
  }
}

export interface MockDeviceOptions {
  deviceid: string
  lanKey: string
  port?: number
  /** initial switch state */
  state?: 'on' | 'off'
}

export class MockPlug {
  server: http.Server
  port = 0
  deviceid: string
  lanKey: string
  params: Record<string, unknown>
  requests: Array<{ endpoint: string; params: Record<string, unknown> }> = []
  fail = false
  /** when set, startup/startups requests answer with this eWeLink error code */
  startupError: number | undefined

  constructor(opts: MockDeviceOptions) {
    this.deviceid = opts.deviceid
    this.lanKey = opts.lanKey
    this.params = { switch: opts.state ?? 'off' }
    this.server = http.createServer((req, res) => void this.handle(req, res))
  }

  async start(port = 0): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(port, '127.0.0.1', () => resolve())
    })
    const addr = this.server.address()
    if (!addr || typeof addr === 'string') throw new Error('no port')
    this.port = addr.port
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections?.()
    await new Promise<void>((resolve) => this.server.close(() => resolve()))
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const { raw, body } = await readJson(req)
    if (this.fail) {
      req.socket.destroy()
      return
    }
    const path = (req.url ?? '').split('?')[0]
    const m = /^\/zeroconf\/(switch|switches|startup|startups)$/.exec(path)
    if (req.method !== 'POST' || !m) {
      sendJson(res, 404, { error: 404 })
      return
    }
    if (!body || body.deviceid !== this.deviceid || typeof body.data !== 'string' || typeof body.iv !== 'string') {
      sendJson(res, 400, { error: 400 })
      return
    }
    let params: Record<string, unknown>
    try {
      const key = deriveLanKey(this.lanKey)
      const iv = Buffer.from(body.iv, 'base64')
      const decipher = createDecipheriv('aes-128-cbc', key, iv)
      const plain = Buffer.concat([decipher.update(Buffer.from(body.data, 'base64')), decipher.final()]).toString('utf8')
      params = JSON.parse(plain) as Record<string, unknown>
    } catch {
      sendJson(res, 200, { error: 401, msg: 'decrypt failed' })
      return
    }
    this.requests.push({ endpoint: m[1], params })
    if (m[1] === 'startup' || m[1] === 'startups') {
      if (this.startupError !== undefined) {
        sendJson(res, 200, { error: this.startupError, data: {} })
        return
      }
    }
    if (typeof params.switch === 'string') this.params.switch = params.switch
    if (Array.isArray(params.switches)) {
      const first = params.switches[0] as { switch?: string; outlet?: number } | undefined
      if (first?.switch) this.params.switch = first.switch
      const existing = Array.isArray(this.params.switches)
        ? (this.params.switches as Array<Record<string, unknown>>)
        : []
      for (const entry of params.switches as Array<Record<string, unknown>>) {
        const idx = existing.findIndex((e) => e.outlet === entry.outlet)
        if (idx >= 0) existing[idx] = entry
        else existing.push(entry)
      }
      if (existing.length > 0) this.params.switches = existing
    }
    if (typeof params.startup === 'string') this.params.startup = params.startup
    if (Array.isArray(params.configure)) {
      const existing = Array.isArray(this.params.configure)
        ? ([...(this.params.configure as Array<Record<string, unknown>>)] as Array<Record<string, unknown>>)
        : []
      for (const entry of params.configure as Array<Record<string, unknown>>) {
        const idx = existing.findIndex((e) => e.outlet === entry.outlet)
        if (idx >= 0) existing[idx] = entry
        else existing.push(entry)
      }
      this.params.configure = existing
    }
    sendJson(res, 200, { error: 0, data: { ...this.params }, sequence: body.sequence })
  }
}

/** Build an encrypted eWeLink mDNS TXT record for a beacon. */
export function makeBeaconTxt(
  deviceid: string,
  lanKey: string,
  params: Record<string, unknown>,
  opts: { seq?: string; iv?: Buffer; type?: string } = {},
): Record<string, string> {
  const iv = opts.iv ?? randomBytes(16)
  const encrypted = aesEncrypt(JSON.stringify(params), deriveLanKey(lanKey), iv).toString('base64')
  const chunk = Math.ceil(encrypted.length / 4)
  return {
    id: deviceid,
    type: opts.type ?? 'plug',
    txtvers: '1',
    apivers: '1',
    encrypt: 'true',
    iv: iv.toString('base64'),
    seq: opts.seq ?? '1',
    data1: encrypted.slice(0, chunk),
    data2: encrypted.slice(chunk, chunk * 2),
    data3: encrypted.slice(chunk * 2, chunk * 3),
    data4: encrypted.slice(chunk * 3),
  }
}


