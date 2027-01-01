import { createHmac, randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import WebSocket from 'ws'
import { passwordCandidates } from './protocol'

export const APP_ID = 'Uw83EKZFxdif7XFXEsrpduz5YyjP7nTl'
export const APP_SECRET = 'mXLOjea0woSMvK9gw7Fjsy7YlFO4iSu6'

export type Region = 'eu' | 'us' | 'as' | 'cn'
export type CloudRegionChoice = 'auto' | Region

export const REGIONS: Region[] = ['eu', 'us', 'as', 'cn']

export function apiHost(region: Region): string {
  return region === 'cn' ? 'cn-apia.coolkit.cn' : `${region}-apia.coolkit.cc`
}

export function dispHost(region: Region): string {
  return region === 'cn' ? 'cn-disp.coolkit.cn' : `${region}-disp.coolkit.cc`
}

export type FetchLike = (input: string, init?: Record<string, unknown>) => Promise<{
  status?: number
  ok?: boolean
  text(): Promise<string>
  json?(): Promise<unknown>
}>

export class CloudError extends Error {
  code?: number | string
  constructor(message: string, code?: number | string) {
    super(message)
    this.name = 'CloudError'
    this.code = code
  }
}

function nonce(): string {
  // eWeLink requires X-CK-Nonce to be exactly 8 characters.
  return randomBytes(4).toString('hex')
}

function parseJson(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

async function readResponse(res: { status?: number; text(): Promise<string> }, url: string): Promise<Record<string, unknown>> {
  const text = await res.text()
  const data = parseJson(text)
  if (!data) {
    throw new CloudError(`Unexpected response from eWeLink (${res.status ?? '?'} ${url}).`)
  }
  return data
}

export interface CloudLoginInput {
  email: string
  password: string
  countryCode: string
  region: CloudRegionChoice
}

export interface CloudSession {
  at: string
  userApiKey: string
  region: Region
  host: string
  email: string
  countryCode: string
}

export interface CloudLoginDeps {
  fetchImpl?: FetchLike
  /** base URL override, mainly for tests (e.g. http://127.0.0.1:9001) */
  apiBase?: string
}

function normalizeCountryCode(input: string): string {
  const trimmed = input.trim()
  if (!trimmed) return '+216'
  return trimmed.startsWith('+') ? trimmed : `+${trimmed}`
}

function signBody(raw: string): string {
  return createHmac('sha256', APP_SECRET).update(raw).digest('base64')
}

/**
 * Sign in to the eWeLink cloud. Tries the selected region or auto-detects one
 * by following the region hint returned by the login endpoint.
 */
export async function loginCloud(input: CloudLoginInput, deps: CloudLoginDeps = {}): Promise<CloudSession> {
  const fetchImpl: FetchLike = deps.fetchImpl ?? ((url, init) => fetch(url, init as RequestInit))
  const email = input.email.trim()
  const countryCode = normalizeCountryCode(input.countryCode)
  if (!email) throw new CloudError('Enter your eWeLink email address.')
  if (!input.password) throw new CloudError('Enter your eWeLink password.')

  const candidates = passwordCandidates(input.password)
  const initialRegions: Region[] = input.region === 'auto' ? [...REGIONS] : [input.region]
  let authFailed = false
  let lastError = 'Could not sign in to eWeLink.'

  for (let ci = 0; ci < candidates.length; ci++) {
    const password = candidates[ci]
    const queue: Region[] = [...initialRegions]
    const tried = new Set<Region>()
    let networkFailed = false
    for (let attempt = 0; attempt < 8 && queue.length > 0; attempt++) {
      const region = queue.shift()!
      if (tried.has(region)) continue
      tried.add(region)
      const url = `${deps.apiBase ?? `https://${apiHost(region)}`}/v2/user/login`
      const payload: Record<string, string> = { countryCode, password }
      if (email.includes('@')) payload.email = email
      else payload.phoneNumber = email
      const raw = JSON.stringify(payload)
      let body: Record<string, unknown>
      try {
        const res = await fetchImpl(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Sign ${signBody(raw)}`,
            'X-CK-Appid': APP_ID,
            'X-CK-Nonce': nonce(),
          },
          body: raw,
          signal: AbortSignal.timeout(15000),
        })
        body = await readResponse(res, url)
      } catch (err) {
        if (err instanceof CloudError) {
          // unexpected body (e.g. proxy/HTML) — try next region
          lastError = err.message
          continue
        }
        lastError = 'Cannot reach the eWeLink cloud. Check your internet connection.'
        // A dead network won't get better on another region or password variant.
        networkFailed = true
        break
      }

      const error = Number(body.error ?? 0)
      const data = (body.data ?? {}) as Record<string, unknown>
      if (error === 0 && typeof data.at === 'string' && data.at) {
        const user = (data.user ?? {}) as Record<string, unknown>
        const hinted = typeof data.region === 'string' ? (data.region as string).toLowerCase() : ''
        const finalRegion: Region = REGIONS.includes(hinted as Region) ? (hinted as Region) : region
        return {
          at: data.at,
          userApiKey: typeof user.apikey === 'string' ? user.apikey : '',
          region: finalRegion,
          host: apiHost(finalRegion),
          email: typeof user.email === 'string' ? user.email : email,
          countryCode,
        }
      }
      if (error === 10004 && typeof data.region === 'string') {
        const hinted = data.region.toLowerCase() as Region
        if (REGIONS.includes(hinted) && !tried.has(hinted)) {
          queue.unshift(hinted)
          continue
        }
      }
      if (error === 10001 || error === 10014) {
        // wrong email/password for this password variant; try the next candidate
        authFailed = true
        lastError = 'Wrong email or password.'
        break
      }
      lastError = typeof body.msg === 'string' && body.msg ? body.msg : `eWeLink sign-in failed (${error || 'error'}).`
      // Non-auth failure on one region: try the next candidate region if auto-detecting.
    }
    // Only retry other password encodings when the server rejected the credentials.
    if (!authFailed || networkFailed) break
  }
  if (authFailed) throw new CloudError('Wrong email or password.', 10014)
  throw new CloudError(lastError)
}

export interface CloudDevice {
  deviceid: string
  name: string
  /** device apikey used as the `apikey` field for cloud WebSocket commands */
  apikey: string
  /** per-device local network key (LAN encryption + mDNS decryption); falls back to apikey */
  devicekey: string
  uiid: number
  model: string
  productModel: string
  online: boolean
  params: Record<string, unknown>
  familyid?: string
  roomName?: string
}

export interface CloudClientOptions {
  fetchImpl?: FetchLike
  wsCtor?: typeof WebSocket
  apiBase?: string
  dispBase?: string
  wsScheme?: 'ws' | 'wss'
  /** connect WebSocket without waiting for a dispatch lookup (tests) */
  wsUrlOverride?: string
}

interface Pending {
  deviceId?: string
  resolve: (value: Record<string, unknown>) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

export type CloudConnState = 'offline' | 'connecting' | 'connected' | 'expired'

export interface CloudStatusEvent {
  state: CloudConnState
  ws: boolean
  error?: string
}

export interface CloudDeviceUpdate {
  deviceid: string
  params: Record<string, unknown>
  online?: boolean
}

const AUTH_ERROR_CODES = new Set<number>([401, 403, 10003])

export class CloudClient extends EventEmitter {
  private fetchImpl: FetchLike
  private wsCtor: typeof WebSocket
  private apiBase?: string
  private dispBase?: string
  private wsScheme?: 'ws' | 'wss'
  private wsUrlOverride?: string

  private ws: WebSocket | null = null
  private hbTimer: NodeJS.Timeout | null = null
  private reconnectTimer: NodeJS.Timeout | null = null
  private shouldRun = false
  private reconnectDelay = 2000
  private pending = new Map<string, Pending>()
  private handshakeDone = false

  connState: CloudConnState = 'offline'
  lastError?: string
  lastSyncAt: number | null = null

  constructor(public session: CloudSession, opts: CloudClientOptions = {}) {
    super()
    this.fetchImpl = opts.fetchImpl ?? ((url, init) => fetch(url, init as RequestInit))
    this.wsCtor = opts.wsCtor ?? WebSocket
    this.apiBase = opts.apiBase
    this.dispBase = opts.dispBase
    this.wsScheme = opts.wsScheme
    this.wsUrlOverride = opts.wsUrlOverride
  }

  get wsConnected(): boolean {
    return !!this.ws && this.ws.readyState === WebSocket.OPEN && this.handshakeDone
  }

  private emitStatus(error?: string): void {
    if (error !== undefined) this.lastError = error
    const ev: CloudStatusEvent = { state: this.connState, ws: this.wsConnected }
    if (this.lastError && (this.connState === 'offline' || this.connState === 'expired')) ev.error = this.lastError
    this.emit('status', ev)
  }

  private headers(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${this.session.at}`,
      'X-CK-Appid': APP_ID,
      'X-CK-Nonce': nonce(),
    }
  }

  private get apiBaseUrl(): string {
    return this.apiBase ?? `https://${apiHost(this.session.region)}`
  }

  private async api(method: 'GET' | 'POST', path: string, body?: unknown, timeoutMs = 15000): Promise<Record<string, unknown>> {
    const url = `${this.apiBaseUrl}${path}`
    let res: Awaited<ReturnType<FetchLike>>
    try {
      res = await this.fetchImpl(url, {
        method,
        headers: this.headers(),
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch {
      throw new CloudError('Cannot reach the eWeLink cloud. Check your internet connection.', 'network')
    }
    const data = await readResponse(res, url)
    const error = Number(data.error ?? 0)
    if (AUTH_ERROR_CODES.has(error)) {
      this.connState = 'expired'
      this.lastError = 'Your eWeLink session expired. Sign in again.'
      this.emitStatus(this.lastError)
      this.emit('auth-error', { error })
      throw new CloudError(this.lastError, error)
    }
    return data
  }

  async fetchDevices(): Promise<CloudDevice[]> {
    const families = await this.api('GET', '/v2/family')
    if (Number(families.error ?? 0) !== 0) {
      throw new CloudError(typeof families.msg === 'string' ? families.msg : 'Could not load your eWeLink homes.')
    }
    const familyList = ((families.data as Record<string, unknown> | undefined)?.familyList ?? []) as Array<Record<string, unknown>>
    const out: CloudDevice[] = []
    const seen = new Set<string>()
    const homes = familyList.length > 0 ? familyList : [{ id: undefined }]
    for (const home of homes) {
      const query = home.id !== undefined ? `?num=0&familyid=${encodeURIComponent(String(home.id))}` : '?num=0'
      const res = await this.api('GET', `/v2/device/thing${query}`)
      if (Number(res.error ?? 0) !== 0) {
        throw new CloudError(typeof res.msg === 'string' ? res.msg : 'Could not load your eWeLink devices.')
      }
      const thingList = ((res.data as Record<string, unknown> | undefined)?.thingList ?? []) as Array<Record<string, unknown>>
      for (const thing of thingList) {
        const item = (thing.itemData ?? null) as Record<string, unknown> | null
        if (!item || typeof item !== 'object') continue
        const extra = (item.extra ?? {}) as Record<string, unknown>
        if (extra.uiid === undefined || extra.uiid === null) continue // scenes/groups have no UIID
        const deviceid = item.deviceid
        if (typeof deviceid !== 'string' || !deviceid || seen.has(deviceid)) continue
        seen.add(deviceid)
        const uiid = Number(extra.uiid)
        out.push({
          deviceid,
          name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : deviceid,
          apikey: typeof item.apikey === 'string' ? item.apikey : '',
          devicekey: typeof item.devicekey === 'string' ? item.devicekey : '',
          uiid: Number.isFinite(uiid) ? uiid : 0,
          model: typeof extra.model === 'string' ? extra.model : '',
          productModel: typeof item.productModel === 'string' ? item.productModel : '',
          online: item.online === true || item.online === 1,
          params: (item.params && typeof item.params === 'object' ? item.params : {}) as Record<string, unknown>,
          familyid: home.id !== undefined ? String(home.id) : undefined,
          roomName: typeof item.roomName === 'string' ? item.roomName : undefined,
        })
      }
    }
    this.lastSyncAt = Date.now()
    return out
  }

  // ------------------------------------------------------------------ WebSocket

  startWS(): void {
    if (this.shouldRun) return
    this.shouldRun = true
    this.reconnectDelay = 2000
    void this.connectLoop()
  }

  stopWS(): void {
    this.shouldRun = false
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    this.clearHeartbeat()
    this.rejectAllPending('Connection closed')
    this.closeSocket()
    if (this.connState !== 'expired') this.connState = 'offline'
    this.emitStatus()
  }

  private closeSocket(): void {
    this.handshakeDone = false
    const ws = this.ws
    this.ws = null
    if (ws) {
      const wasConnecting = ws.readyState === WebSocket.CONNECTING
      ws.removeAllListeners()
      // Swallow late errors (ws emits "closed before established" after terminate
      // when the socket was still connecting).
      ws.on('error', () => undefined)
      try {
        ws.terminate()
      } catch {
        // ignore
      }
      if (wasConnecting) {
        try {
          ws.on('close', () => undefined)
        } catch {
          // ignore
        }
      }
    }
  }

  private clearHeartbeat(): void {
    if (this.hbTimer) clearInterval(this.hbTimer)
    this.hbTimer = null
  }

  private async connectLoop(): Promise<void> {
    if (!this.shouldRun) return
    if (this.connState !== 'expired') {
      this.connState = 'connecting'
      this.lastError = undefined
      this.emitStatus()
    }
    try {
      await this.connectOnce()
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (this.connState !== 'expired') {
        this.connState = 'offline'
        this.lastError = message
        this.emitStatus(message)
      }
    }
    if (!this.shouldRun || this.connState === 'expired') return
    if (!this.wsConnected) {
      const delay = this.reconnectDelay
      this.reconnectDelay = Math.min(this.reconnectDelay * 2, 30000)
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null
        void this.connectLoop()
      }, delay)
    }
  }

  private async dispatch(): Promise<{ domain: string; port: number }> {
    if (this.wsUrlOverride) {
      const url = new URL(this.wsUrlOverride)
      return { domain: url.hostname, port: Number(url.port) || (url.protocol === 'wss:' ? 443 : 80) }
    }
    const dispBase = this.dispBase ?? `https://${dispHost(this.session.region)}:8080`
    const url = `${dispBase}/dispatch/app`
    let res: Awaited<ReturnType<FetchLike>>
    try {
      res = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.session.at}` },
        body: JSON.stringify({ appid: APP_ID, nonce: nonce(), ts: Math.floor(Date.now() / 1000), version: 8 }),
        signal: AbortSignal.timeout(10000),
      })
    } catch {
      throw new CloudError('Cannot reach the eWeLink dispatch service.', 'network')
    }
    const data = await readResponse(res, url)
    const dispatchError = Number(data.error ?? 0)
    if (AUTH_ERROR_CODES.has(dispatchError)) {
      this.connState = 'expired'
      this.lastError = 'Your eWeLink session expired. Sign in again.'
      this.shouldRun = false
      this.emitStatus(this.lastError)
      this.emit('auth-error', { error: dispatchError })
      throw new CloudError(this.lastError, dispatchError)
    }
    if (dispatchError !== 0 || typeof data.domain !== 'string' || !data.domain) {
      throw new CloudError(typeof data.msg === 'string' ? data.msg : 'Could not get a realtime server from eWeLink.')
    }
    const port = Number(data.port)
    return { domain: data.domain, port: Number.isFinite(port) && port > 0 ? port : 443 }
  }

  private async connectOnce(): Promise<void> {
    this.closeSocket()
    this.clearHeartbeat()
    let url: string
    if (this.wsUrlOverride) {
      url = this.wsUrlOverride
    } else {
      const { domain, port } = await this.dispatch()
      const scheme =
        this.wsScheme ?? (/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(domain) ? 'ws' : 'wss')
      url = `${scheme}://${domain}:${port}/api/ws`
    }
    const ws = new this.wsCtor(url, { handshakeTimeout: 8000 })
    this.ws = ws
    await new Promise<void>((resolve, reject) => {
      const onOpen = () => {
        cleanup()
        resolve()
      }
      const onError = (err: Error) => {
        cleanup()
        reject(new CloudError(`Realtime connection failed: ${err.message}`))
      }
      const onClose = () => {
        cleanup()
        reject(new CloudError('Realtime connection closed during connect.'))
      }
      const cleanup = () => {
        ws.removeListener('open', onOpen)
        ws.removeListener('error', onError)
        ws.removeListener('close', onClose)
      }
      ws.once('open', onOpen)
      ws.once('error', onError)
      ws.once('close', onClose)
    })
    if (!this.shouldRun) {
      this.closeSocket()
      return
    }
    this.attachSocketHandlers(ws)

    const sequence = String(Date.now())
    const payload = {
      action: 'userOnline',
      apikey: this.session.userApiKey,
      appid: APP_ID,
      at: this.session.at,
      nonce: nonce(),
      sequence,
      ts: Math.floor(Date.now() / 1000),
      userAgent: 'app',
      version: 8,
    }
    const res = await this.sendRequest(payload, 9000)
    if (res.error === 406 || res.error === 401 || res.error === 403) {
      this.connState = 'expired'
      this.lastError = 'Your eWeLink session expired. Sign in again.'
      this.emitStatus(this.lastError)
      this.emit('auth-error', { error: res.error })
      this.shouldRun = false
      this.closeSocket()
      throw new CloudError(this.lastError, Number(res.error))
    }
    if (Number(res.error ?? 0) !== 0 && !(res.config as Record<string, unknown> | undefined)) {
      throw new CloudError(`Realtime sign-in failed (${String(res.error ?? 'unknown')}).`)
    }
    const config = (res.config ?? {}) as Record<string, unknown>
    const hbInterval = Number(config.hbInterval)
    this.handshakeDone = true
    this.connState = 'connected'
    this.lastError = undefined
    this.reconnectDelay = 2000
    const pingMs = (Number.isFinite(hbInterval) && hbInterval > 0 ? hbInterval : 30) * 1000 + 7000
    this.hbTimer = setInterval(() => {
      try {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send('ping')
      } catch {
        // ignore; close handler will reconnect
      }
    }, pingMs)
    this.emitStatus()
  }

  private attachSocketHandlers(ws: WebSocket): void {
    ws.on('message', (data) => this.handleMessage(data))
    ws.on('close', () => {
      if (this.ws !== ws) return
      this.handshakeDone = false
      this.clearHeartbeat()
      this.rejectAllPending('Realtime connection closed')
      if (this.connState !== 'expired') {
        this.connState = 'offline'
        this.emitStatus('Realtime connection lost; reconnecting…')
      }
      this.scheduleReconnect()
    })
    ws.on('error', (err) => {
      if (this.ws !== ws) return
      this.lastError = `Realtime connection error: ${err.message}`
    })
  }

  private scheduleReconnect(): void {
    if (!this.shouldRun || this.reconnectTimer || this.connState === 'expired') return
    const delay = this.reconnectDelay
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, 30000)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      void this.connectLoop()
    }, delay)
  }

  private handleMessage(raw: WebSocket.RawData): void {
    const text = raw.toString()
    if (text === 'pong' || text === 'ping' || text === '') return
    let msg: Record<string, unknown>
    try {
      const parsed = JSON.parse(text)
      if (!parsed || typeof parsed !== 'object') return
      msg = parsed as Record<string, unknown>
    } catch {
      return
    }
    const seq = msg.sequence !== undefined ? String(msg.sequence) : undefined
    if (seq && this.pending.has(seq)) {
      const p = this.pending.get(seq)!
      this.pending.delete(seq)
      clearTimeout(p.timer)
      p.resolve(msg)
    } else if (typeof msg.deviceid === 'string' && !msg.action) {
      // response without an echoed sequence: match the oldest pending request for this device
      for (const [key, p] of this.pending) {
        if (p.deviceId === msg.deviceid) {
          this.pending.delete(key)
          clearTimeout(p.timer)
          p.resolve(msg)
          break
        }
      }
    } else if (!seq && msg.deviceid === undefined && !msg.action) {
      // handshake reply without an echoed sequence: resolve the oldest handshake request
      for (const [key, p] of this.pending) {
        if (p.deviceId === undefined) {
          this.pending.delete(key)
          clearTimeout(p.timer)
          p.resolve(msg)
          break
        }
      }
    }

    const error = msg.error !== undefined ? Number(msg.error) : undefined
    if (error !== undefined && AUTH_ERROR_CODES.has(error) && !msg.deviceid) {
      this.connState = 'expired'
      this.lastError = 'Your eWeLink session expired. Sign in again.'
      this.shouldRun = false
      this.emitStatus(this.lastError)
      this.emit('auth-error', { error })
      this.clearHeartbeat()
      this.closeSocket()
      return
    }

    const deviceid = typeof msg.deviceid === 'string' ? msg.deviceid : undefined
    if (!deviceid) return
    const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>
    let online: boolean | undefined
    if (error !== undefined && Object.keys(params).length === 0) online = error === 0
    if (params.online !== undefined) {
      online = params.online === true || params.online === 1 || params.online === 'online'
      delete params.online
    }
    if (Object.keys(params).length > 0 || online !== undefined) {
      const update: CloudDeviceUpdate = { deviceid, params, online }
      this.emit('device-update', update)
    }
  }

  private sendRequest(payload: Record<string, unknown>, timeoutMs: number, deviceId?: string): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const ws = this.ws
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        reject(new CloudError('Realtime connection is not open.', 'ws-closed'))
        return
      }
      let sequence = String(payload.sequence ?? Date.now())
      if (this.pending.has(sequence)) sequence = `${sequence}-${Math.floor(Math.random() * 100000)}`
      const toSend = { ...payload, sequence }
      const timer = setTimeout(() => {
        this.pending.delete(sequence)
        reject(new CloudError('The eWeLink cloud did not answer in time.', 'timeout'))
      }, timeoutMs)
      this.pending.set(sequence, { deviceId, resolve, reject, timer })
      try {
        ws.send(JSON.stringify(toSend))
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(sequence)
        reject(new CloudError(`Could not send command: ${err instanceof Error ? err.message : String(err)}`))
      }
    })
  }

  private rejectAllPending(reason: string): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer)
      p.reject(new CloudError(reason, 'ws-closed'))
    }
    this.pending.clear()
  }

  async sendUpdateWS(deviceId: string, lanKey: string, params: Record<string, unknown>, timeoutMs = 7000): Promise<void> {
    if (!this.wsConnected) throw new CloudError('Realtime connection is not open.', 'ws-closed')
    const sequence = String(Date.now())
    const payload = {
      action: 'update',
      deviceid: deviceId,
      apikey: lanKey,
      params,
      userAgent: 'app',
      sequence,
      ts: 0,
    }
    const res = await this.sendRequest(payload, timeoutMs, deviceId)
    const error = Number(res.error ?? 0)
    if (error === 0) return
    if (error === 504) throw new CloudError('The device did not respond (timed out in the cloud).', 504)
    // A device-level rejection (e.g. 403 wrong device key) must not expire the account session.
    if (error === 401 || error === 10003) {
      this.connState = 'expired'
      this.emitStatus('Your eWeLink session expired. Sign in again.')
      this.emit('auth-error', { error })
    }
    throw new CloudError(`eWeLink cloud rejected the command (${error}).`, error)
  }

  async sendUpdateHTTP(deviceId: string, params: Record<string, unknown>): Promise<void> {
    // type 1 = device, type 2 = group (using 2 here makes eWeLink answer 405 "group not found")
    const res = await this.api('POST', '/v2/device/thing/status', { type: 1, id: deviceId, params })
    const error = Number(res.error ?? 0)
    if (error !== 0) {
      throw new CloudError(`eWeLink cloud rejected the command (${error}${typeof res.msg === 'string' ? `: ${res.msg}` : ''}).`, error)
    }
  }

  async requestUpdateWS(deviceId: string, lanKey: string): Promise<void> {
    if (!this.wsConnected || !this.ws) return
    const payload = {
      action: 'query',
      deviceid: deviceId,
      apikey: lanKey,
      params: [],
      userAgent: 'app',
      sequence: String(Date.now()),
      ts: 0,
    }
    try {
      this.ws.send(JSON.stringify(payload))
    } catch {
      // ignore; next poll will retry
    }
  }

  /** Ask for the last 100 days of consumption (only used directly by tests / future views). */
  async requestEnergyHistoryWS(deviceId: string, lanKey: string, timeoutMs = 9000): Promise<string | undefined> {
    if (!this.wsConnected) throw new CloudError('Realtime connection is not open.', 'ws-closed')
    const sequence = String(Date.now())
    const payload = {
      action: 'update',
      deviceid: deviceId,
      apikey: lanKey,
      params: { hundredDaysKwh: 'get' },
      userAgent: 'app',
      sequence,
      ts: 0,
    }
    const res = await this.sendRequest(payload, timeoutMs, deviceId)
    const config = (res.config ?? {}) as Record<string, unknown>
    return typeof config.hundredDaysKwhData === 'string' ? config.hundredDaysKwhData : undefined
  }
}

export function isLocalHost(host: string): boolean {
  return /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)
}

export function makeNonce(): string {
  return nonce()
}
