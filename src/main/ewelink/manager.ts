import { EventEmitter } from 'node:events'
import type WebSocket from 'ws'
import {
  CloudClient,
  apiHost,
  loginCloud,
  type CloudDevice,
  type CloudDeviceUpdate,
  type CloudSession,
  type FetchLike,
} from './cloud'
import {
  LanManager,
  LAN_PRESENCE_WINDOW_MS,
  sanitizeIpv4,
  type LanDeviceInfo,
  type LanManagerOptions,
  type LanStateEvent,
} from './lan'
import {
  buildPowerOnDelayCommand,
  buildProtectionParams,
  buildStartupCommand,
  buildSwitchCommand,
  extractPowerOn,
  extractPowerOnDelay,
  extractPowerOnDelayConfig,
  extractProtection,
  extractState,
  isStartupValue,
  mergeStartupParams,
  validateProtectionLimits,
  type ExtractedState,
  type StartupCommand,
  type StartupValue,
} from './protocol'
import { MAX_HISTORY_SAMPLES, type PersistedAuth, type PersistedDevice, type Store } from '../store'
import type {
  AppSettings,
  AppState,
  AuthView,
  CommandRoute,
  ConnectionView,
  DeviceView,
  LastCommand,
  LoginInput,
  LoginResult,
  PowerSample,
  PowerState,
  ProtectionLimits,
  Source,
  Toast,
} from '../../shared/types'

const METER_UIIDS = new Set<number>([5, 7, 32, 182, 190, 276, 283, 294, 7032, 7054])

export function delaySecondsLabel(seconds: number): string {
  if (seconds >= 3600) {
    const h = Math.floor(seconds / 3600)
    const m = Math.round((seconds - h * 3600) / 60)
    return m ? `${h} h ${m} min` : `${h} h`
  }
  if (seconds >= 60 && seconds % 60 === 0) return `${seconds / 60} min`
  return `${Number.isInteger(seconds) ? seconds : seconds.toFixed(1)} s`
}

export function startupLabel(value: string): string {
  switch (value) {
    case 'on':
      return 'On'
    case 'off':
      return 'Off'
    case 'stay':
      return 'Last state'
    case 'invert':
      return 'Invert'
    case 'toggle':
      return 'Toggle'
    default:
      return value
  }
}

export interface ManagerDeps {
  store: Store
  fetchImpl?: FetchLike
  wsCtor?: typeof WebSocket
  apiBase?: string
  dispBase?: string
  wsUrlOverride?: string
  mdns?: { queryIntervalMs?: number; passiveOnly?: boolean }
  lanHttpPort?: number
  lanHttpTimeoutMs?: number
  lanOptions?: Partial<LanManagerOptions>
  /** inject a pre-built LanManager (used by tests) */
  lan?: LanManager
  version?: string
  platform?: string
  safeStorageAvailable?: boolean
}

interface Runtime {
  info: PersistedDevice
  cloudParams: Record<string, unknown>
  cloudKnown: boolean
  cloudOnline: boolean
  /** true once the cloud has reported this device during this session (not just cached) */
  cloudLive: boolean
  cloudAt: number | null
  localParams: Record<string, unknown> | null
  localAt: number | null
  localIp: string | null
  pending: boolean
  powerOnPending: boolean
  protectionPending: boolean
  lastCommand?: LastCommand
  error?: string
  powerSeen: boolean
}

interface EffectiveState {
  source: Source
  online: boolean
  lanReachable: boolean
  lanFresh: boolean
  lanIp?: string
  lanSeenAt?: number
  cloudOnline: boolean
  state: PowerState
  power: number | null
  voltage: number | null
  current: number | null
  powerOn: string | null
  powerOnDelay: number | null
  powerOnDelaySupported: boolean
  powerOnDelayEnabled: boolean
  powerOnDelayWidthSec: number | null
  updatedAt: number | null
  /** raw merged params used for optimistic command construction */
  params: Record<string, unknown>
}

export class DeviceManager extends EventEmitter {
  private store: Store
  private deps: ManagerDeps
  private lan: LanManager
  private client: CloudClient | null = null
  private runtimes = new Map<string, Runtime>()
  private order: string[] = []
  private pollTimer: NodeJS.Timeout | null = null
  private emitTimer: NodeJS.Timeout | null = null
  private syncing = false
  private lastHttpSync = 0
  private loggingIn = false
  private lanError: string | undefined
  private lastWsConnected = false
  private started = false
  private autoReloginTried = false

  constructor(deps: ManagerDeps) {
    super()
    this.deps = deps
    this.store = deps.store
    this.lan =
      deps.lan ??
      new LanManager({
        ...(deps.mdns ?? {}),
        ...(deps.lanOptions ?? {}),
        httpPort: deps.lanHttpPort ?? 8081,
        httpTimeoutMs: deps.lanHttpTimeoutMs ?? 3200,
        fetchImpl: deps.fetchImpl,
      })
    this.lan.on('state', (ev: LanStateEvent) => this.onLanState(ev))
    this.lan.on('presence', (p: { id: string; ip: string }) => this.onLanPresence(p))
    this.lan.on('error', (err: Error) => {
      this.lanError = err.message
      this.emitState()
    })
    this.loadFromStore()
  }

  // ------------------------------------------------------------------ lifecycle

  async init(): Promise<void> {
    if (this.started) return
    this.started = true
    await this.lan.start()
    if (this.canUseCloud() && this.settings.remoteFallback) {
      const client = this.ensureClient()
      if (client) {
        client.startWS()
        this.startPolling()
      }
      void this.syncDevicesHTTP({ silent: true })
    } else if (this.canUseCloud()) {
      this.ensureClient() // created lazily for manual refreshes only
    } else if (this.auth?.passwordEnc) {
      // Session token missing/expired but the user asked to remember the password:
      // try to refresh the session in the background using the OS keyring.
      void this.attemptAutoRelogin()
    }
    void this.lan.scan(1200)
  }

  /**
   * Refresh an expired/missing session with the remembered (OS-keyring encrypted)
   * password. Runs at most once per app instance; on failure it clears the stored
   * password so the app does not loop, while local control keeps working.
   */
  private async attemptAutoRelogin(): Promise<void> {
    if (this.autoReloginTried) return
    const auth = this.auth
    if (!auth?.passwordEnc) return
    const password = this.store.getPassword()
    if (!password) return
    this.autoReloginTried = true
    const result = await this.login({
      email: auth.email,
      password,
      countryCode: auth.countryCode,
      region: auth.region,
      rememberPassword: true,
    })
    if (!result.ok && this.auth && /wrong email or password/i.test(result.error ?? '')) {
      // The stored password no longer matches; stop trying it automatically.
      delete this.auth.passwordEnc
      this.store.saveNow()
    }
  }

  async shutdown(): Promise<void> {
    this.clearPolling()
    if (this.emitTimer) clearTimeout(this.emitTimer)
    this.emitTimer = null
    if (this.client) {
      this.client.removeAllListeners()
      this.client.stopWS()
      this.client = null
    }
    await this.lan.stop()
    this.store.saveNow()
  }

  private get settings(): AppSettings {
    return this.store.data.settings
  }

  private get auth(): PersistedAuth | undefined {
    return this.store.data.auth
  }

  private canUseCloud(): boolean {
    return !!this.auth && !!this.auth.at
  }

  private get remoteEnabled(): boolean {
    return this.settings.remoteFallback && this.canUseCloud()
  }

  // ------------------------------------------------------------------ state loading

  private loadFromStore(): void {
    this.runtimes.clear()
    this.order = []
    for (const info of this.store.data.devices) {
      this.order.push(info.deviceid)
      this.runtimes.set(info.deviceid, this.makeRuntime(info))
    }
    this.syncLanDevices()
  }

  private makeRuntime(info: PersistedDevice): Runtime {
    const params = { ...(info.params ?? {}) }
    const hasParams = Object.keys(params).length > 0
    if (!this.store.data.history[info.deviceid]) this.store.data.history[info.deviceid] = []
    return {
      info: { ...info, params },
      cloudParams: params,
      cloudKnown: hasParams,
      cloudOnline: info.online && hasParams,
      cloudLive: false,
      cloudAt: null,
      localParams: null,
      localAt: null,
      localIp: null,
      pending: false,
      powerOnPending: false,
      protectionPending: false,
      powerSeen: this.detectPowerMeter(info.uiid, params),
    }
  }

  private detectPowerMeter(uiid: number, params: Record<string, unknown>): boolean {
    if (METER_UIIDS.has(uiid)) return true
    return params.power !== undefined || params.voltage !== undefined || params.current !== undefined
  }

  private syncLanDevices(): void {
    const infos: LanDeviceInfo[] = []
    for (const rt of this.runtimes.values()) {
      infos.push({
        id: rt.info.deviceid,
        // newer plugs encrypt LAN traffic and mDNS beacons with a unique devicekey
        lanKey: rt.info.lanKey || rt.info.apikey,
        uiid: rt.info.uiid,
        hasSwitches: Array.isArray(rt.cloudParams.switches) || Array.isArray(rt.localParams?.switches),
      })
    }
    this.lan.setDevices(infos, this.settings.ipOverrides)
  }

  private persistDevices(): void {
    this.store.data.devices = this.order
      .map((id) => this.runtimes.get(id))
      .filter((rt): rt is Runtime => !!rt)
      .map((rt) => {
        const localFresh =
          !!rt.localParams && rt.localAt !== null && Date.now() - rt.localAt <= LAN_PRESENCE_WINDOW_MS
        rt.info.params = localFresh
          ? { ...rt.cloudParams, ...(rt.localParams ?? {}) }
          : { ...rt.cloudParams }
        rt.info.online = rt.cloudOnline
        return rt.info
      })
  }

  // ------------------------------------------------------------------ LAN events

  private onLanPresence(p: { id: string; ip: string }): void {
    const rt = this.runtimes.get(p.id)
    if (!rt) return
    rt.localIp = p.ip
    this.emitState()
  }

  private onLanState(ev: LanStateEvent): void {
    const rt = this.runtimes.get(ev.id)
    if (!rt) return
    rt.localParams = { ...ev.params }
    rt.localAt = ev.at
    rt.localIp = ev.ip
    rt.error = undefined
    if (Array.isArray(ev.params.switches)) {
      rt.info.params = { ...rt.info.params, switches: ev.params.switches }
      this.lan.setSwitchesFlag(ev.id, true)
    }
    if (this.detectPowerMeter(rt.info.uiid, ev.params)) rt.powerSeen = true
    if (rt.info.params.switch !== ev.params.switch) {
      this.persistDevices()
      this.store.saveSoon()
    }
    this.maybeRecord(rt, ev.at)
    this.emitState()
  }

  // ------------------------------------------------------------------ cloud plumbing

  private makeClient(session: CloudSession): CloudClient {
    return new CloudClient(session, {
      fetchImpl: this.deps.fetchImpl,
      wsCtor: this.deps.wsCtor,
      apiBase: this.deps.apiBase,
      dispBase: this.deps.dispBase,
      wsUrlOverride: this.deps.wsUrlOverride,
    })
  }

  private wireClient(client: CloudClient): void {
    client.on('status', () => {
      const ws = client.wsConnected
      if (ws && !this.lastWsConnected) this.queryAllWS()
      this.lastWsConnected = ws
      this.emitState()
    })
    client.on('device-update', (update: CloudDeviceUpdate) => this.onCloudUpdate(update))
    client.on('auth-error', () => this.onAuthError())
  }

  private ensureClient(): CloudClient | null {
    const auth = this.auth
    if (!auth || !auth.at) return null
    if (this.client) return this.client
    const session: CloudSession = {
      at: auth.at,
      userApiKey: auth.userApiKey,
      region: auth.region,
      host: auth.host || apiHost(auth.region),
      email: auth.email,
      countryCode: auth.countryCode,
    }
    const client = this.makeClient(session)
    this.wireClient(client)
    this.client = client
    this.lastWsConnected = false
    return client
  }

  private queryAllWS(): void {
    if (!this.client || !this.client.wsConnected) return
    for (const rt of this.runtimes.values()) {
      if (rt.info.apikey) void this.client.requestUpdateWS(rt.info.deviceid, rt.info.apikey)
    }
  }

  private onAuthError(): void {
    const auth = this.auth
    if (auth) {
      auth.at = ''
      this.store.saveNow()
    }
    this.stopWsAndPolling()
    if (this.client) {
      this.client.removeAllListeners()
      this.client.stopWS()
      this.client = null
    }
    this.emit('toast', {
      kind: 'error',
      message: 'Your eWeLink session expired. Local control still works; sign in again to restore remote access.',
    } satisfies Toast)
    this.emitState()
    if (this.auth?.passwordEnc) {
      // Try the remembered password once before asking the user to sign in again.
      void this.attemptAutoRelogin()
    }
  }

  private onCloudUpdate(update: CloudDeviceUpdate, full = false): void {
    const rt = this.runtimes.get(update.deviceid)
    if (!rt) return
    const params = { ...(update.params ?? {}) }
    const hasParams = Object.keys(params).length > 0
    if (hasParams) {
      rt.cloudParams = full ? params : { ...rt.cloudParams, ...params }
      rt.cloudKnown = true
      rt.cloudAt = Date.now()
      rt.cloudLive = true
      if (update.online === undefined) rt.cloudOnline = true
      if (this.detectPowerMeter(rt.info.uiid, params)) rt.powerSeen = true
      if (Array.isArray(params.switches)) this.lan.setSwitchesFlag(update.deviceid, true)
      rt.error = undefined
    }
    if (update.online !== undefined) {
      rt.cloudOnline = update.online
      rt.cloudLive = true
    }
    this.maybeRecord(rt)
    if (hasParams) {
      this.persistDevices()
      this.store.saveSoon()
    }
    this.emitState()
  }

  private applyCloudDeviceList(cloudDevices: CloudDevice[]): void {
    const now = Date.now()
    const nextOrder: string[] = []
    const seen = new Set<string>()
    const nextRuntimes = new Map<string, Runtime>()
    for (const dev of cloudDevices) {
      if (seen.has(dev.deviceid)) continue
      seen.add(dev.deviceid)
      const existing = this.runtimes.get(dev.deviceid)
      const info: PersistedDevice = {
        deviceid: dev.deviceid,
        name: dev.name,
        apikey: dev.apikey || existing?.info.apikey || '',
        lanKey: dev.devicekey || existing?.info.lanKey || dev.apikey || existing?.info.apikey || '',
        uiid: dev.uiid || existing?.info.uiid || 0,
        model: dev.model || existing?.info.model || '',
        productModel: dev.productModel || existing?.info.productModel || '',
        online: dev.online,
        params: { ...dev.params },
        familyid: dev.familyid,
        roomName: dev.roomName,
      }
      let rt: Runtime
      if (existing) {
        rt = existing
        rt.info = info
      } else {
        rt = this.makeRuntime(info)
      }
      rt.cloudParams = { ...dev.params }
      rt.cloudKnown = Object.keys(dev.params).length > 0
      rt.cloudOnline = dev.online
      rt.cloudLive = true
      rt.cloudAt = now
      if (this.detectPowerMeter(rt.info.uiid, dev.params)) rt.powerSeen = true
      if (Array.isArray(dev.params.switches)) {
        // flags are refreshed in syncLanDevices below
      }
      if (!this.store.data.history[dev.deviceid]) this.store.data.history[dev.deviceid] = []
      // keep local state only when the device still has a LAN key
      if (rt.localParams && !info.lanKey && !info.apikey) {
        rt.localParams = null
        rt.localAt = null
      }
      this.maybeRecord(rt, now)
      nextOrder.push(dev.deviceid)
      nextRuntimes.set(dev.deviceid, rt)
    }
    // Drop runtimes (and history) for devices no longer in the account.
    for (const id of this.runtimes.keys()) {
      if (!seen.has(id)) delete this.store.data.history[id]
    }
    this.runtimes = nextRuntimes
    this.order = nextOrder
    this.persistDevices()
    this.syncLanDevices()
    this.store.saveSoon()
    this.emitState()
  }

  private async syncDevicesHTTP(opts: { silent?: boolean } = {}): Promise<void> {
    if (this.syncing) return
    const client = this.ensureClient()
    if (!client) return
    this.syncing = true
    try {
      const devices = await client.fetchDevices()
      this.applyCloudDeviceList(devices)
      this.lastHttpSync = Date.now()
    } catch (err) {
      if (!opts.silent) {
        const message = err instanceof Error ? err.message : String(err)
        this.emit('toast', { kind: 'error', message: `Could not refresh from eWeLink: ${message}` } satisfies Toast)
      }
    } finally {
      this.syncing = false
      this.emitState()
    }
  }

  // ------------------------------------------------------------------ polling

  private startPolling(): void {
    this.clearPolling()
    const ms = Math.max(5, Math.min(120, this.settings.refreshIntervalSec || 15)) * 1000
    this.pollTimer = setInterval(() => void this.pollTick(), ms)
  }

  private clearPolling(): void {
    if (this.pollTimer) clearInterval(this.pollTimer)
    this.pollTimer = null
  }

  private stopWsAndPolling(): void {
    this.clearPolling()
    if (this.client) {
      this.client.stopWS()
      this.client.removeAllListeners()
      this.client = null
    }
    this.lastWsConnected = false
  }

  private async pollTick(): Promise<void> {
    if (!this.remoteEnabled) return
    const client = this.client
    if (!client) return
    const now = Date.now()
    if (client.wsConnected) {
      for (const rt of this.runtimes.values()) {
        if (rt.info.apikey) void client.requestUpdateWS(rt.info.deviceid, rt.info.apikey)
      }
      for (const rt of this.runtimes.values()) this.maybeRecord(rt, now)
      if (now - this.lastHttpSync > 60000) void this.syncDevicesHTTP({ silent: true })
    } else if (now - this.lastHttpSync > Math.max(3000, this.settings.refreshIntervalSec * 1000 * 0.7)) {
      await this.syncDevicesHTTP({ silent: true })
    }
    this.emitState()
  }

  // ------------------------------------------------------------------ effective state

  private authPresent(): boolean {
    return !!this.auth
  }

  /**
   * A local call failed with a network error. Keep the last device-reported local
   * parameters as the cached cloud snapshot before dropping LAN state, so later
   * cloud fallback commands still build on the device's newest known settings
   * (e.g. a power-on delay changed locally moments ago) instead of stale cloud data.
   */
  private dropLocalStateForFallback(rt: Runtime): void {
    if (rt.localParams) {
      rt.cloudParams = { ...rt.cloudParams, ...rt.localParams }
      if (Object.keys(rt.cloudParams).length > 0) rt.cloudKnown = true
    }
    rt.localParams = null
    rt.localAt = null
    this.lan.markUnreachable(rt.info.deviceid)
  }

  private effective(rt: Runtime, now: number): EffectiveState {
    const id = rt.info.deviceid
    const lanPresence = this.lan.isReachable(id, now)
    const lanFresh =
      !!rt.localParams &&
      rt.localAt !== null &&
      now - rt.localAt <= LAN_PRESENCE_WINDOW_MS &&
      lanPresence
    const lanSeenAt = this.lan.getLastSeen(id) ?? rt.localAt ?? undefined
    const lanIp = this.lan.getIp(id) ?? rt.localIp ?? undefined
    const remoteLive = this.remoteEnabled

    let source: Source = 'none'
    let merged: Record<string, unknown> = {}
    if (lanFresh) {
      source = 'local'
      merged = { ...rt.cloudParams, ...(rt.localParams ?? {}) }
    } else if (rt.cloudKnown) {
      source = 'cloud'
      merged = { ...rt.cloudParams }
    } else if (rt.localParams) {
      source = 'local'
      merged = { ...rt.localParams }
    }

    const ex: ExtractedState = extractState(merged, rt.info.uiid)
    const state: PowerState = ex.state ?? 'unknown'
    const powerOn = extractPowerOn(merged)
    const delayCfg = extractPowerOnDelayConfig(merged)
    const powerOnDelay =
      delayCfg.supported && delayCfg.enabled && delayCfg.widthSec !== null && delayCfg.widthSec > 0
        ? delayCfg.widthSec
        : null
    const online = lanPresence || (remoteLive && rt.cloudOnline && rt.cloudLive)
    let updatedAt: number | null = null
    if (rt.localAt !== null) updatedAt = rt.localAt
    if (rt.cloudAt !== null && (updatedAt === null || rt.cloudAt > updatedAt)) updatedAt = rt.cloudAt

    return {
      source,
      online,
      lanReachable: lanPresence,
      lanFresh,
      lanIp,
      lanSeenAt,
      cloudOnline: rt.cloudOnline,
      state,
      power: ex.power ?? null,
      voltage: ex.voltage ?? null,
      current: ex.current ?? null,
      powerOn,
      powerOnDelay,
      powerOnDelaySupported: delayCfg.supported,
      powerOnDelayEnabled: delayCfg.enabled,
      powerOnDelayWidthSec: delayCfg.widthSec,
      updatedAt,
      params: merged,
    }
  }

  private maybeRecord(rt: Runtime, now = Date.now()): { changed: boolean } {
    const eff = this.effective(rt, now)
    if (eff.power === null || eff.power === undefined) return { changed: false }
    let hist = this.store.data.history[rt.info.deviceid]
    if (!hist) {
      hist = []
      this.store.data.history[rt.info.deviceid] = hist
    }
    const last = hist[hist.length - 1]
    if (last && now - last.t < 5000) return { changed: false }
    hist.push({ t: now, p: eff.power })
    if (hist.length > MAX_HISTORY_SAMPLES) hist.splice(0, hist.length - MAX_HISTORY_SAMPLES)
    this.store.saveSoon()
    return { changed: true }
  }

  private buildView(rt: Runtime, now: number): DeviceView {
    const eff = this.effective(rt, now)
    const rssiRaw = eff.params.rssi
    const rssiNum = rssiRaw === undefined || rssiRaw === null || rssiRaw === '' ? NaN : Number(rssiRaw)
    const firmwareRaw = eff.params.fwVersion
    const firmware =
      typeof firmwareRaw === 'string' && firmwareRaw.trim() ? firmwareRaw.trim() : null
    const protectionInfo = extractProtection(eff.params)
    const view: DeviceView = {
      id: rt.info.deviceid,
      name: rt.info.name,
      model: rt.info.model || rt.info.productModel || (rt.info.uiid ? `UIID ${rt.info.uiid}` : 'eWeLink device'),
      uiid: rt.info.uiid || undefined,
      online: eff.online,
      source: eff.source,
      lanReachable: eff.lanReachable,
      lanIp: eff.lanIp,
      lanSeenAt: eff.lanSeenAt,
      cloudOnline: eff.cloudOnline,
      cloudKnown: rt.cloudKnown,
      state: eff.state,
      power: eff.power,
      voltage: eff.voltage,
      current: eff.current,
      updatedAt: eff.updatedAt,
      pending: rt.pending,
      powerOnState: eff.powerOn,
      powerOnDelaySec: eff.powerOnDelay,
      powerOnDelaySupported: eff.powerOnDelaySupported,
      powerOnDelayEnabled: eff.powerOnDelayEnabled,
      powerOnDelayWidthSec: eff.powerOnDelayWidthSec,
      powerOnPending: rt.powerOnPending,
      lastCommand: rt.lastCommand,
      error: rt.error,
      hasPowerMeter: rt.powerSeen,
      rssi: Number.isFinite(rssiNum) ? Math.round(rssiNum) : null,
      firmware,
      protection: protectionInfo ? { limits: protectionInfo.limits, ranges: protectionInfo.ranges } : null,
      protectionPending: rt.protectionPending,
    }
    return view
  }

  // ------------------------------------------------------------------ public state API

  getState(): AppState {
    const now = Date.now()
    const devices = this.order
      .map((id) => this.runtimes.get(id))
      .filter((rt): rt is Runtime => !!rt)
      .map((rt) => this.buildView(rt, now))
    let totalPower = 0
    for (const d of devices) {
      if (d.online && d.power !== null && d.power !== undefined && Number.isFinite(d.power)) {
        totalPower += d.power
      }
    }
    totalPower = Math.round(totalPower * 100) / 100

    const history: Record<string, PowerSample[]> = {}
    for (const id of this.order) {
      history[id] = (this.store.data.history[id] ?? []).slice(-180)
    }

    const auth = this.auth
    const remotePref = this.settings.remoteFallback
    let cloudState: ConnectionView['cloud']['state']
    if (!auth) cloudState = 'local-only'
    else if (!auth.at) cloudState = 'expired'
    else if (!remotePref) cloudState = 'local-only'
    else if (this.client?.connState === 'connected') cloudState = 'connected'
    else if (this.client?.connState === 'connecting') cloudState = 'connecting'
    else if (this.client?.connState === 'expired') cloudState = 'expired'
    else cloudState = 'offline'

    const authView: AuthView = {
      loggedIn: !!auth,
      email: auth?.email,
      region: auth?.region,
      countryCode: auth?.countryCode,
      canRememberPassword: this.deps.safeStorageAvailable === true,
      rememberPassword: !!auth?.passwordEnc,
    }

    const connection: ConnectionView = {
      lan: {
        running: this.lan.running,
        discovering: false,
        found: this.lan.foundCount(now),
        lastScanAt: this.lan.lastScanAt,
        error: this.lanError,
      },
      cloud: {
        enabled: remotePref && !!auth?.at,
        state: cloudState,
        ws: this.client?.wsConnected ?? false,
        lastSyncAt: this.client?.lastSyncAt ?? null,
        email: auth?.email,
        region: auth?.region,
        error: this.client?.lastError,
      },
    }

    return {
      auth: authView,
      connection,
      settings: {
        remoteFallback: this.settings.remoteFallback,
        refreshIntervalSec: this.settings.refreshIntervalSec,
        ipOverrides: { ...this.settings.ipOverrides },
      },
      devices,
      history,
      totalPower,
      version: this.deps.version ?? '1.0.0',
      platform: this.deps.platform ?? process.platform,
    }
  }

  private emitState(): void {
    if (this.emitTimer) return
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null
      this.emit('state', this.getState())
    }, 100)
  }

  private emitStateNow(): void {
    if (this.emitTimer) {
      clearTimeout(this.emitTimer)
      this.emitTimer = null
    }
    this.emit('state', this.getState())
  }

  private toast(kind: Toast['kind'], message: string): void {
    this.emit('toast', { kind, message } satisfies Toast)
  }

  // ------------------------------------------------------------------ auth

  async login(input: LoginInput): Promise<LoginResult> {
    if (this.loggingIn) return { ok: false, error: 'Sign-in is already in progress.' }
    this.loggingIn = true
    try {
      const session: CloudSession = await loginCloud(
        {
          email: input.email,
          password: input.password,
          countryCode: input.countryCode,
          region: input.region,
        },
        { fetchImpl: this.deps.fetchImpl, apiBase: this.deps.apiBase },
      )
      const tempClient = this.makeClient(session)
      let cloudDevices: CloudDevice[]
      try {
        cloudDevices = await tempClient.fetchDevices()
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Could not load devices.'
        return { ok: false, error: message }
      }
      // Success: swap in the new account/session.
      this.stopWsAndPolling()
      this.lastHttpSync = Date.now()
      this.store.data.auth = {
        email: session.email,
        countryCode: session.countryCode,
        region: session.region,
        host: session.host,
        at: session.at,
        userApiKey: session.userApiKey,
      }
      if (input.rememberPassword && this.deps.safeStorageAvailable) {
        this.store.setPassword(input.password)
      } else {
        delete this.store.data.auth.passwordEnc
      }
      this.client = tempClient
      this.wireClient(tempClient)
      this.lastWsConnected = false
      this.applyCloudDeviceList(cloudDevices)
      // Keep LAN keys for local control even if remote fallback is disabled.
      if (this.settings.remoteFallback) {
        this.client.startWS()
        this.startPolling()
      }
      this.store.saveNow()
      void this.lan.scan(1500)
      this.emitStateNow()
      this.toast('success', `Signed in as ${session.email}.`)
      return { ok: true }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Sign-in failed.'
      return { ok: false, error: message }
    } finally {
      this.loggingIn = false
    }
  }

  async logout(): Promise<void> {
    this.stopWsAndPolling()
    this.store.clearAccount()
    this.runtimes.clear()
    this.order = []
    this.lanError = undefined
    this.syncLanDevices()
    this.emitStateNow()
    this.toast('info', 'Signed out. Local device keys were removed.')
  }

  // ------------------------------------------------------------------ actions

  async setSwitch(id: string, on: boolean): Promise<boolean> {
    const rt = this.runtimes.get(id)
    if (!rt) return false
    if (rt.pending) {
      this.toast('info', `${rt.info.name} is already switching…`)
      return false
    }
    rt.pending = true
    rt.error = undefined
    this.emitState()

    let route: CommandRoute | null = null
    let localError: string | undefined
    let cloudError: string | undefined

    try {
      const eff = this.effective(rt, Date.now())
      const command = buildSwitchCommand(eff.params, on)

      // 1) Local-first: talk directly to the plug on the LAN when we have a key and address.
      if (this.lan.hasKey(id) && this.lan.hasIp(id)) {
        try {
          const res = await this.lan.sendControl(id, command.endpoint, command.params)
          route = 'local'
          rt.localIp = res.ip
          rt.localParams = {
            ...(rt.localParams ?? rt.cloudParams),
            ...command.params,
          }
          rt.localAt = Date.now()
        } catch (err) {
          localError = err instanceof Error ? err.message : String(err)
          // Drop stale local state so the UI falls back to cloud/cached values,
          // keeping last-known device params as the cached snapshot.
          this.dropLocalStateForFallback(rt)
        }
      }

      // 2) Cloud fallback (optional): realtime WS first, then plain HTTPS.
      if (!route) {
        if (!this.auth) {
          throw new Error('Not reachable on the LAN, and no eWeLink account is signed in.')
        }
        if (!this.settings.remoteFallback) {
          throw new Error(
            `Not reachable on the LAN${localError ? ` (${localError})` : ''}. Remote access is turned off in Settings.`,
          )
        }
        const client = this.ensureClient()
        if (!client) throw new Error('Remote access is not available. Sign in again.')
        const key = rt.info.apikey
        if (!key) throw new Error('This device has no stored eWeLink key. Refresh while signed in.')
        const params = command.params
        try {
          await client.sendUpdateWS(id, key, params)
          route = 'cloud-ws'
        } catch (err) {
          cloudError = err instanceof Error ? err.message : String(err)
        }
        if (!route) {
          try {
            await client.sendUpdateHTTP(id, params)
            route = 'cloud-http'
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            cloudError = cloudError ? `${cloudError} / ${msg}` : msg
          }
        }
        if (!route) {
          throw new Error(
            `Command failed.${localError ? ` LAN: ${localError}` : ''}${cloudError ? ` Cloud: ${cloudError}` : ''}`,
          )
        }
        rt.cloudParams = { ...rt.cloudParams, ...params }
        rt.cloudKnown = true
        rt.cloudOnline = true
        rt.cloudLive = true
        rt.cloudAt = Date.now()
      }

      this.lan.noteCommand(id)
      rt.lastCommand = { route, at: Date.now(), ok: true }
      rt.error = undefined
      this.maybeRecord(rt)
      this.persistDevices()
      this.store.saveSoon()
      const label = route === 'local' ? 'LAN' : route === 'cloud-ws' ? 'eWeLink cloud (realtime)' : 'eWeLink cloud'
      this.toast('success', `${rt.info.name} turned ${on ? 'on' : 'off'} via ${label}.`)
      // Verify with a fresh beacon/query shortly after the command.
      setTimeout(() => {
        this.lan.queryNow()
        const c = this.client
        const key = rt.info.apikey
        if (c?.wsConnected && key) void c.requestUpdateWS(id, key)
      }, 900)
      this.emitState()
      return true
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      rt.error = message
      rt.lastCommand = {
        route: route ?? (cloudError ? 'cloud-ws' : 'local'),
        at: Date.now(),
        ok: false,
        message,
      }
      this.toast('error', `Could not switch ${rt.info.name}: ${message}`)
      this.emitState()
      return false
    } finally {
      rt.pending = false
      this.emitState()
    }
  }

  /**
   * Change the device's power-on state (what it does when mains power returns):
   * 'off' | 'on' | 'stay' (stay = restore the state before the outage).
   * Local-first using /zeroconf/startup(s), with cloud WS/HTTPS fallback.
   */
  private async sendPowerOnCommand(
    rt: Runtime,
    command: StartupCommand,
    subject: string,
    valueLabel: string,
  ): Promise<boolean> {
    const id = rt.info.deviceid
    let route: CommandRoute | null = null
    let localError: string | undefined
    let cloudError: string | undefined

    try {
      // 1) Local-first.
      if (this.lan.hasKey(id) && this.lan.hasIp(id)) {
        try {
          const res = await this.lan.sendControl(id, command.endpoint, command.params)
          route = 'local'
          rt.localIp = res.ip
          rt.localParams = mergeStartupParams(rt.localParams ?? rt.cloudParams, command)
          rt.localAt = Date.now()
        } catch (err) {
          localError = err instanceof Error ? err.message : String(err)
          const code = (err as { code?: string }).code
          if (code === 'network' || code === 'no-ip') {
            // unreachable at this address right now: drop stale local state
            this.dropLocalStateForFallback(rt)
          }
          // code 'device-error'/'bad-response' means the plug IS reachable but
          // does not accept this endpoint locally — keep LAN state and fall back.
        }
      }

      // 2) Cloud fallback (optional).
      if (!route) {
        if (!this.auth) {
          throw new Error('Not reachable on the LAN, and no eWeLink account is signed in.')
        }
        if (!this.settings.remoteFallback) {
          throw new Error(
            `Not reachable on the LAN${localError ? ` (${localError})` : ''}. Remote access is turned off in Settings.`,
          )
        }
        const client = this.ensureClient()
        if (!client) throw new Error('Remote access is not available. Sign in again.')
        const key = rt.info.apikey
        if (!key) throw new Error('This device has no stored eWeLink key. Refresh while signed in.')
        try {
          await client.sendUpdateWS(id, key, command.params)
          route = 'cloud-ws'
        } catch (err) {
          cloudError = err instanceof Error ? err.message : String(err)
        }
        if (!route) {
          try {
            await client.sendUpdateHTTP(id, command.params)
            route = 'cloud-http'
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            cloudError = cloudError ? `${cloudError} / ${msg}` : msg
          }
        }
        if (!route) {
          throw new Error(
            `Command failed.${localError ? ` LAN: ${localError}` : ''}${cloudError ? ` Cloud: ${cloudError}` : ''}`,
          )
        }
        rt.cloudParams = mergeStartupParams(rt.cloudParams, command)
        if (rt.localParams) rt.localParams = mergeStartupParams(rt.localParams, command)
        rt.cloudKnown = true
        rt.cloudOnline = true
        rt.cloudLive = true
        rt.cloudAt = Date.now()
      }

      // Suppress pre-command beacons that could otherwise revert the optimistic state.
      this.lan.noteCommand(id)
      rt.error = undefined
      this.persistDevices()
      this.store.saveSoon()
      const via = route === 'local' ? 'LAN' : route === 'cloud-ws' ? 'eWeLink cloud (realtime)' : 'eWeLink cloud'
      this.toast('success', `${subject} for ${rt.info.name} set to ${valueLabel} via ${via}.`)
      setTimeout(() => {
        this.lan.queryNow()
        const c = this.client
        const key = rt.info.apikey
        if (c?.wsConnected && key) void c.requestUpdateWS(id, key)
      }, 900)
      return true
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      rt.error = message
      this.toast('error', `Could not change ${subject.toLowerCase()} for ${rt.info.name}: ${message}`)
      return false
    } finally {
      this.emitState()
    }
  }

  async setPowerOn(id: string, value: string): Promise<boolean> {
    const rt = this.runtimes.get(id)
    if (!rt) return false
    if (!isStartupValue(value)) {
      this.toast('error', 'Invalid power-on state. Use on, off or stay.')
      return false
    }
    if (rt.powerOnPending) {
      this.toast('info', `Power-on state for ${rt.info.name} is already being saved…`)
      return false
    }
    rt.powerOnPending = true
    this.emitState()
    try {
      const eff = this.effective(rt, Date.now())
      const command = buildStartupCommand(eff.params, value as StartupValue)
      return await this.sendPowerOnCommand(rt, command, 'Power-on state', startupLabel(value))
    } finally {
      rt.powerOnPending = false
      this.emitState()
    }
  }

  /**
   * Change the power-on delay for channels 0 (enableDelay + width in configure[]).
   * seconds is the delay before applying the power-on state; width is rounded to 500 ms.
   */
  async setPowerOnDelay(id: string, enabled: boolean, seconds: number): Promise<boolean> {
    const rt = this.runtimes.get(id)
    if (!rt) return false
    if (typeof enabled !== 'boolean' || !Number.isFinite(seconds) || seconds < 0.5 || seconds > 3599.5) {
      this.toast('error', 'Power-on delay must be between 0.5 and 3599.5 seconds.')
      return false
    }
    if (rt.powerOnPending) {
      this.toast('info', `Power-on settings for ${rt.info.name} are already being saved…`)
      return false
    }
    const eff = this.effective(rt, Date.now())
    const delayCfg = extractPowerOnDelayConfig(eff.params)
    if (!delayCfg.supported) {
      this.toast('error', `${rt.info.name} does not report a configurable power-on delay.`)
      return false
    }
    rt.powerOnPending = true
    this.emitState()
    try {
      const command = buildPowerOnDelayCommand(eff.params, enabled, seconds)
      const label = enabled ? delaySecondsLabel(Math.round(seconds * 2) / 2) : 'Off'
      return await this.sendPowerOnCommand(rt, command, 'Power-on delay', label)
    } finally {
      rt.powerOnPending = false
      this.emitState()
    }
  }

  /**
   * Save the overload protection thresholds (min/max power, voltage, current) for a
   * device. These are device settings, so they go through the eWeLink cloud realtime
   * channel (WS first, then HTTPS) and update both cloud and local snapshots.
   */
  async setProtection(id: string, limits: ProtectionLimits): Promise<boolean> {
    const rt = this.runtimes.get(id)
    if (!rt) return false
    if (rt.protectionPending) {
      this.toast('info', `Protection settings for ${rt.info.name} are already being saved…`)
      return false
    }
    const eff = this.effective(rt, Date.now())
    const info = extractProtection(eff.params)
    if (!info) {
      this.toast('error', `${rt.info.name} does not report protection settings.`)
      return false
    }
    const validationError = validateProtectionLimits(limits, info.ranges)
    if (validationError) {
      this.toast('error', `Invalid protection settings for ${rt.info.name}: ${validationError}`)
      return false
    }
    const updateParams = buildProtectionParams(eff.params, limits)
    if (!updateParams) {
      this.toast('error', `${rt.info.name} does not report protection settings.`)
      return false
    }
    rt.protectionPending = true
    this.emitState()

    try {
      if (!this.auth) {
        throw new Error('Protection settings need an eWeLink account. Sign in first.')
      }
      if (!this.settings.remoteFallback) {
        throw new Error('Protection settings are saved through the eWeLink cloud. Turn on Remote access in Settings.')
      }
      const client = this.ensureClient()
      if (!client) throw new Error('Remote access is not available. Sign in again.')
      const key = rt.info.apikey
      if (!key) throw new Error('This device has no stored eWeLink key. Refresh while signed in.')

      let route: 'cloud-ws' | 'cloud-http' | null = null
      let errors: string[] = []
      try {
        await client.sendUpdateWS(id, key, updateParams)
        route = 'cloud-ws'
      } catch (err) {
        errors.push(`Cloud realtime: ${err instanceof Error ? err.message : String(err)}`)
      }
      if (!route) {
        try {
          await client.sendUpdateHTTP(id, updateParams)
          route = 'cloud-http'
        } catch (err) {
          errors.push(`Cloud HTTPS: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
      if (!route) {
        throw new Error(errors.join(' / '))
      }

      // Apply to both snapshots so a fresh LAN beacon doesn't revert to stale thresholds.
      rt.cloudParams = { ...rt.cloudParams, ...updateParams }
      if (rt.localParams) rt.localParams = { ...rt.localParams, ...updateParams }
      rt.cloudKnown = true
      rt.cloudOnline = true
      rt.cloudLive = true
      rt.cloudAt = Date.now()
      rt.error = undefined
      this.lan.noteCommand(id)
      this.persistDevices()
      this.store.saveSoon()
      const via = route === 'cloud-ws' ? 'eWeLink cloud (realtime)' : 'eWeLink cloud'
      this.toast('success', `Protection settings for ${rt.info.name} saved via ${via}.`)
      setTimeout(() => {
        this.lan.queryNow()
        const c = this.client
        if (c?.wsConnected && key) void c.requestUpdateWS(id, key)
      }, 900)
      return true
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      rt.error = message
      this.toast('error', `Could not save protection settings for ${rt.info.name}: ${message}`)
      return false
    } finally {
      rt.protectionPending = false
      this.emitState()
    }
  }

  async refresh(): Promise<void> {
    void this.lan.queryNow()
    if (this.canUseCloud()) {
      if (this.settings.remoteFallback) {
        const client = this.ensureClient()
        if (client && !client.wsConnected && client.connState !== 'expired' && client.connState !== 'connecting') {
          client.startWS()
        }
      }
      await this.syncDevicesHTTP({ silent: false })
      if (this.client?.wsConnected) this.queryAllWS()
    }
    await this.lan.scan(1400)
    this.emitStateNow()
  }

  updateSettings(patch: Partial<Pick<AppSettings, 'remoteFallback' | 'refreshIntervalSec'>>): AppSettings {
    const prevRemote = this.settings.remoteFallback
    if (typeof patch.remoteFallback === 'boolean') this.settings.remoteFallback = patch.remoteFallback
    if (patch.refreshIntervalSec !== undefined) {
      const v = Number(patch.refreshIntervalSec)
      if (Number.isFinite(v)) this.settings.refreshIntervalSec = Math.min(120, Math.max(5, Math.round(v)))
    }
    this.store.saveSoon()
    if (this.settings.remoteFallback !== prevRemote) {
      if (this.settings.remoteFallback) {
        if (this.canUseCloud()) {
          const client = this.ensureClient()
          if (client) {
            client.startWS()
            this.startPolling()
            setTimeout(() => this.queryAllWS(), 1200)
          }
        }
      } else {
        this.stopWsAndPolling()
      }
    } else if (this.settings.remoteFallback) {
      this.startPolling()
    }
    this.emitState()
    return { ...this.settings }
  }

  setIpOverride(id: string, ip: string): void {
    const raw = (ip ?? '').trim()
    if (!raw) {
      delete this.settings.ipOverrides[id]
    } else {
      const sane = sanitizeIpv4(raw)
      if (!sane) throw new Error('Enter a valid IPv4 address, for example 192.168.1.50.')
      this.settings.ipOverrides[id] = sane
    }
    this.syncLanDevices()
    this.store.saveNow()
    this.lan.queryNow()
    this.emitState()
  }
}
