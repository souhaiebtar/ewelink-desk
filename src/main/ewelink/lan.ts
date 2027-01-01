import { EventEmitter } from 'node:events'
import { MdnsBrowser, type EwelinkBeacon, type MdnsBrowserOptions } from './mdns'
import { buildLocalRequest, decryptTxtState } from './protocol'
import type { FetchLike } from './cloud'

/** how long a device stays "seen on LAN" after its last mDNS beacon (ms) */
export const LAN_PRESENCE_WINDOW_MS = 30_000

export interface LanDeviceInfo {
  id: string
  lanKey: string
  uiid: number
  hasSwitches?: boolean
}

export interface LanPresence {
  ip: string
  at: number
  manual: boolean
}

export interface LanStateEvent {
  id: string
  ip: string
  params: Record<string, unknown>
  at: number
  seq?: string
}

export class LanError extends Error {
  code?: string
  constructor(message: string, code?: string) {
    super(message)
    this.name = 'LanError'
    this.code = code
  }
}

export interface LanManagerOptions extends MdnsBrowserOptions {
  httpTimeoutMs?: number
  fetchImpl?: FetchLike
  /** for tests: alternative port for device HTTP */
  httpPort?: number
}

export class LanManager extends EventEmitter {
  private browser: MdnsBrowser
  private keys = new Map<string, LanDeviceInfo>()
  private presences = new Map<string, LanPresence>()
  private overrides = new Map<string, string>()
  private lastDecoded = new Map<string, { key: string; params: Record<string, unknown> }>()
  /** highest mDNS seq seen per device (devices increment it on state changes) */
  private lastSeq = new Map<string, number>()
  /** devices with a just-sent command: ignore beacons that still carry the pre-command seq */
  private pendingCommand = new Map<string, { seq: number; at: number }>()
  private httpTimeoutMs: number
  private fetchImpl: FetchLike
  private httpPort: number
  private decryptFailures = new Set<string>()
  running = false
  lastScanAt: number | null = null

  constructor(opts: LanManagerOptions = {}) {
    super()
    this.browser = new MdnsBrowser(opts)
    this.httpTimeoutMs = opts.httpTimeoutMs ?? 3200
    this.fetchImpl = opts.fetchImpl ?? ((url, init) => fetch(url, init as RequestInit))
    this.httpPort = opts.httpPort ?? 8081
    this.browser.on('beacon', (beacon: EwelinkBeacon) => this.onBeacon(beacon))
    this.browser.on('presence', (p: { deviceId: string; ip: string; receivedAt: number }) => {
      this.onPresence(p.deviceId, p.ip, p.receivedAt)
    })
    this.browser.on('error', (err: Error) => {
      this.emit('error', err)
    })
  }

  async start(): Promise<void> {
    if (this.running) return
    this.running = true
    this.lastScanAt = Date.now()
    await this.browser.start()
  }

  async stop(): Promise<void> {
    this.running = false
    await this.browser.stop()
  }

  /** Update known device keys and overrides. */
  setDevices(infos: LanDeviceInfo[], overrides: Record<string, string> = {}): void {
    const next = new Map<string, LanDeviceInfo>()
    for (const info of infos) {
      if (!info.lanKey) continue
      next.set(info.id, info)
      const prev = this.keys.get(info.id)
      if (!prev || prev.lanKey !== info.lanKey) {
        this.lastDecoded.delete(info.id)
        this.lastSeq.delete(info.id)
        this.pendingCommand.delete(info.id)
      }
    }
    for (const id of [...this.lastDecoded.keys()]) {
      if (!next.has(id)) this.lastDecoded.delete(id)
    }
    for (const id of [...this.lastSeq.keys()]) {
      if (!next.has(id)) this.lastSeq.delete(id)
    }
    for (const id of [...this.pendingCommand.keys()]) {
      if (!next.has(id)) this.pendingCommand.delete(id)
    }
    this.keys = next
    this.overrides.clear()
    for (const [id, raw] of Object.entries(overrides)) {
      const ip = sanitizeIpv4(raw)
      if (ip) this.overrides.set(id, ip)
    }
    for (const id of [...this.decryptFailures]) {
      if (!this.keys.has(id)) this.decryptFailures.delete(id)
    }
  }

  private onPresence(deviceId: string, ip: string, at: number): void {
    const previous = this.presences.get(deviceId)
    this.presences.set(deviceId, {
      ip,
      at: Math.max(at, previous?.at ?? 0),
      manual: this.overrides.has(deviceId),
    })
    this.emit('presence', { id: deviceId, ip, at })
  }

  private onBeacon(beacon: EwelinkBeacon): void {
    const { deviceId, ip, txt, receivedAt } = beacon
    this.onPresence(deviceId, ip, receivedAt)
    const info = this.keys.get(deviceId)
    if (!info) {
      this.emit('unknown-device', { id: deviceId, ip, at: receivedAt })
      return
    }
    if (!txt.iv || !txt.data1) return

    // Ordering: mDNS beacons carry a sequence number that increases with state changes.
    // Ignore beacons older than the newest one we have seen, and — right after a command —
    // ignore beacons that still carry the pre-command sequence (they show the old state).
    const seqRaw = typeof txt.seq === 'string' ? txt.seq.trim() : ''
    const seqNum = /^\d+$/.test(seqRaw) ? Number(seqRaw) : undefined
    const prevSeq = this.lastSeq.get(deviceId)
    if (seqNum !== undefined && prevSeq !== undefined && seqNum < prevSeq) return
    const pending = this.pendingCommand.get(deviceId)
    if (pending) {
      if (Date.now() - pending.at > 3500) {
        this.pendingCommand.delete(deviceId)
      } else if (seqNum === undefined) {
        this.pendingCommand.delete(deviceId)
      } else if (pending.seq >= 0 && seqNum <= pending.seq) {
        return
      } else {
        this.pendingCommand.delete(deviceId)
      }
    }

    const dedupeKey = `${txt.iv ?? ''}:${txt.seq ?? ''}`
    let params: Record<string, unknown> | null
    const cached = this.lastDecoded.get(deviceId)
    if (cached && cached.key === dedupeKey) {
      params = cached.params
    } else {
      params = decryptTxtState(txt, info.lanKey)
    }
    if (!params) {
      // wrong key or corrupt record: still counts as seen on LAN, but no state
      if (!this.decryptFailures.has(deviceId)) {
        this.decryptFailures.add(deviceId)
        this.emit('decrypt-error', { id: deviceId, ip })
      }
      return
    }
    this.decryptFailures.delete(deviceId)
    if (!cached || cached.key !== dedupeKey) {
      this.lastDecoded.set(deviceId, { key: dedupeKey, params })
    }
    if (seqNum !== undefined && (prevSeq === undefined || seqNum > prevSeq)) {
      this.lastSeq.set(deviceId, seqNum)
    }
    const event: LanStateEvent = {
      id: deviceId,
      ip,
      params,
      at: receivedAt,
      seq: txt.seq,
    }
    this.emit('state', event)
  }

  /** True when the device announced itself on the LAN within the presence window. */
  isReachable(id: string, now = Date.now()): boolean {
    const p = this.presences.get(id)
    return !!p && now - p.at <= LAN_PRESENCE_WINDOW_MS
  }

  getLastSeen(id: string): number | undefined {
    return this.presences.get(id)?.at
  }

  /** Effective LAN IP: manual override first, then the last mDNS address. */
  getIp(id: string): string | undefined {
    return this.overrides.get(id) ?? this.presences.get(id)?.ip
  }

  hasIp(id: string): boolean {
    return !!this.getIp(id)
  }

  hasKey(id: string): boolean {
    return this.keys.has(id)
  }

  /** Number of eWeLink devices currently visible on the LAN. */
  foundCount(now = Date.now()): number {
    let count = 0
    for (const p of this.presences.values()) {
      if (now - p.at <= LAN_PRESENCE_WINDOW_MS) count += 1
    }
    return count
  }

  /** A failed local call means the device is not reachable at its last address right now. */
  markUnreachable(id: string): void {
    this.presences.delete(id)
  }

  /**
   * A switch/settings command was just accepted by the device (locally or via cloud).
   * Beacons that still carry the pre-command sequence number show the old state;
   * suppress them briefly until the device reports a newer sequence (max 3.5 s).
   */
  noteCommand(id: string): void {
    this.pendingCommand.set(id, { seq: this.lastSeq.get(id) ?? -1, at: Date.now() })
  }

  /** Ask devices to re-announce themselves right now. */
  queryNow(): void {
    if (this.running) this.browser.query()
  }

  /** Trigger a burst of mDNS queries and wait a little for answers. */
  async scan(waitMs = 1600): Promise<number> {
    this.lastScanAt = Date.now()
    this.browser.query()
    setTimeout(() => {
      if (this.running) this.browser.query()
    }, 700)
    await new Promise((resolve) => setTimeout(resolve, waitMs))
    return this.foundCount()
  }

  /**
   * Send a switch command directly to the device over the local encrypted HTTP API.
   * Resolves with the IP used; throws LanError on any failure.
   */
  async sendSwitch(id: string, on: boolean): Promise<{ ip: string }> {
    const info = this.keys.get(id)
    if (!info) throw new LanError('No local key is stored for this device yet. Sign in once while online.', 'no-key')
    const params = info.hasSwitches
      ? { switches: [{ outlet: 0, switch: on ? 'on' : 'off' }] }
      : { switch: on ? 'on' : 'off' }
    const endpoint = info.hasSwitches ? 'switches' : 'switch'
    return this.sendControl(id, endpoint, params)
  }

  /**
   * Send any encrypted zeroconf control command (e.g. switch, startup, startups).
   * Resolves with the IP used; throws LanError on any failure.
   */
  async sendControl(id: string, endpoint: string, params: Record<string, unknown>): Promise<{ ip: string }> {
    const info = this.keys.get(id)
    if (!info) throw new LanError('No local key is stored for this device yet. Sign in once while online.', 'no-key')
    const ip = this.getIp(id)
    if (!ip) throw new LanError('Device address is not known on the LAN.', 'no-ip')
    const { body } = buildLocalRequest(id, info.lanKey, params)
    const url = `http://${ip}:${this.httpPort}/zeroconf/${endpoint}`
    let res: Awaited<ReturnType<FetchLike>>
    try {
      res = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.httpTimeoutMs),
      })
    } catch (err) {
      const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
      throw new LanError(isTimeout ? 'Device did not answer on the LAN (timeout).' : 'Device is not reachable on the LAN.', 'network')
    }
    let text = ''
    try {
      text = await res.text()
    } catch {
      // ignore body read errors; status still checked below
    }
    let data: Record<string, unknown> | null = null
    try {
      const parsed = JSON.parse(text)
      if (parsed && typeof parsed === 'object') data = parsed as Record<string, unknown>
    } catch {
      data = null
    }
    if (!data) {
      throw new LanError(`Unexpected reply from device (HTTP ${res.status ?? '?'}).`, 'bad-response')
    }
    const error = Number(data.error ?? 0)
    if (error !== 0) {
      throw new LanError(`Device refused the command on the LAN (error ${error}).`, 'device-error')
    }
    // A successful local call proves the device is reachable at this IP right now.
    const prev = this.presences.get(id)
    this.presences.set(id, {
      ip,
      at: Math.max(Date.now(), prev?.at ?? 0),
      manual: this.overrides.has(id),
    })
    return { ip }
  }

  setSwitchesFlag(id: string, hasSwitches: boolean): void {
    const info = this.keys.get(id)
    if (info && info.hasSwitches !== hasSwitches) info.hasSwitches = hasSwitches
  }
}

export function sanitizeIpv4(value: string): string | undefined {
  const trimmed = value.trim()
  if (!trimmed) return undefined
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(trimmed)
  if (!m) return undefined
  for (let i = 1; i <= 4; i++) {
    const n = Number(m[i])
    if (n < 0 || n > 255) return undefined
  }
  return trimmed
}
