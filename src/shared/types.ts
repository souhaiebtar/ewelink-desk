export type Source = 'local' | 'cloud' | 'none'
export type PowerState = 'on' | 'off' | 'unknown'
export type CommandRoute = 'local' | 'cloud-ws' | 'cloud-http'

export interface PowerSample {
  /** epoch milliseconds */
  t: number
  /** watts */
  p: number
}

export interface ProtectionLimit {
  enabled: boolean
  /** value in the limit's display unit: W (power), V (voltage), A (current) */
  value: number
}

export interface ProtectionLimits {
  power: { min: ProtectionLimit; max: ProtectionLimit }
  voltage: { min: ProtectionLimit; max: ProtectionLimit }
  current: { min: ProtectionLimit; max: ProtectionLimit }
}

export interface ProtectionRange {
  min: number
  max: number
}

export interface ProtectionRanges {
  power: ProtectionRange
  voltage: ProtectionRange
  current: ProtectionRange
}

export interface DeviceProtection {
  limits: ProtectionLimits
  ranges: ProtectionRanges
}

export interface LastCommand {
  route: CommandRoute
  at: number
  ok: boolean
  message?: string
}

export interface DeviceView {
  id: string
  name: string
  model: string
  uiid?: number
  /** reachable through at least one active path (fresh local presence or cloud online) */
  online: boolean
  /** where the currently displayed live values came from */
  source: Source
  /** device was seen on the LAN recently (mDNS beacon or manual IP) */
  lanReachable: boolean
  lanIp?: string
  lanSeenAt?: number
  cloudOnline: boolean
  cloudKnown: boolean
  state: PowerState
  power: number | null
  voltage: number | null
  current: number | null
  updatedAt: number | null
  pending: boolean
  /** current power-on ("startup") behaviour reported by the plug; null if not reported */
  powerOnState: string | null
  /** effective power-on delay in seconds (only when enableDelay is on and width > 0) */
  powerOnDelaySec: number | null
  /** the plug's configure[] entry reports enableDelay/width fields */
  powerOnDelaySupported: boolean
  /** enableDelay flag reported by the plug */
  powerOnDelayEnabled: boolean
  /** configured width in seconds regardless of enabled state (for editing when off) */
  powerOnDelayWidthSec: number | null
  powerOnPending: boolean
  lastCommand?: LastCommand
  error?: string
  hasPowerMeter: boolean
  /** Wi-Fi signal strength (dBm) reported by the plug, when available */
  rssi: number | null
  /** firmware version reported by the plug, when available */
  firmware: string | null
  /** overload protection thresholds reported by the plug (null when unsupported) */
  protection: DeviceProtection | null
  protectionPending: boolean
}

export type PowerOnValue = 'on' | 'off' | 'stay'

export interface AppSettings {
  /** allow falling back to the eWeLink cloud when a device is not reachable locally */
  remoteFallback: boolean
  /** seconds between cloud status polls while the websocket is unavailable */
  refreshIntervalSec: number
  /** manual per-device IP addresses (deviceId -> IPv4) */
  ipOverrides: Record<string, string>
}

export interface ConnectionView {
  lan: {
    running: boolean
    discovering: boolean
    found: number
    lastScanAt: number | null
    error?: string
  }
  cloud: {
    /** remote fallback allowed and account session available */
    enabled: boolean
    state: 'offline' | 'connecting' | 'connected' | 'local-only' | 'expired'
    ws: boolean
    lastSyncAt: number | null
    email?: string
    region?: string
    error?: string
  }
}

export interface AuthView {
  loggedIn: boolean
  email?: string
  region?: string
  countryCode?: string
  canRememberPassword: boolean
  rememberPassword: boolean
}

export interface AppState {
  auth: AuthView
  connection: ConnectionView
  settings: AppSettings
  devices: DeviceView[]
  history: Record<string, PowerSample[]>
  totalPower: number
  version: string
  platform: string
}

export interface LoginInput {
  email: string
  password: string
  countryCode: string
  region: 'auto' | 'eu' | 'us' | 'as' | 'cn'
  rememberPassword: boolean
}

export interface LoginResult {
  ok: boolean
  error?: string
}

export interface Toast {
  kind: 'info' | 'success' | 'error'
  message: string
}

export interface EwelinkBridge {
  getState(): Promise<AppState>
  login(input: LoginInput): Promise<LoginResult>
  logout(): Promise<void>
  setSwitch(id: string, on: boolean): Promise<boolean>
  setPowerOn(id: string, value: PowerOnValue): Promise<boolean>
  setPowerOnDelay(id: string, enabled: boolean, seconds: number): Promise<boolean>
  setProtection(id: string, limits: ProtectionLimits): Promise<boolean>
  refresh(): Promise<void>
  updateSettings(patch: Partial<Pick<AppSettings, 'remoteFallback' | 'refreshIntervalSec'>>): Promise<AppSettings>
  setIpOverride(id: string, ip: string): Promise<{ ok: boolean; error?: string }>
  onState(cb: (state: AppState) => void): () => void
  onToast(cb: (toast: Toast) => void): () => void
}
