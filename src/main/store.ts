import fs from 'node:fs'
import path from 'node:path'
import type { Region } from './ewelink/cloud'
import type { AppSettings, PowerSample } from '../shared/types'

export const MAX_HISTORY_SAMPLES = 360

export interface PersistedDevice {
  deviceid: string
  name: string
  /** cloud device apikey (used as the WS `apikey` field) */
  apikey: string
  /** local LAN encryption key (`devicekey` from eWeLink); falls back to apikey when absent */
  lanKey?: string
  uiid: number
  model: string
  productModel: string
  online: boolean
  params: Record<string, unknown>
  familyid?: string
  roomName?: string
}

export interface PersistedAuth {
  email: string
  countryCode: string
  region: Region
  host: string
  at: string
  userApiKey: string
  /** OS-keyring encrypted password (base64), only when "remember password" was on */
  passwordEnc?: string
}

export interface PersistedData {
  version: 2
  auth?: PersistedAuth
  devices: PersistedDevice[]
  settings: AppSettings
  history: Record<string, PowerSample[]>
}

export function defaultData(): PersistedData {
  return {
    version: 2,
    devices: [],
    settings: {
      remoteFallback: true,
      refreshIntervalSec: 15,
      ipOverrides: {},
    },
    history: {},
  }
}

export interface StoreCrypto {
  encrypt(plain: string): string | undefined
  decrypt(cipher: string): string | undefined
}

/** UIIDs (other than 190, which was always scaled) that v1 stored unscaled in power history. */
const V1_UNSCALED_HISTORY_UIIDS = new Set([276, 283, 294, 7032, 7054])

function sanitizeData(raw: unknown): PersistedData {
  const base = defaultData()
  if (!raw || typeof raw !== 'object') return base
  const obj = raw as Record<string, unknown>
  const fromVersion = Number(obj.version) || 1
  if (obj.auth && typeof obj.auth === 'object') {
    const a = obj.auth as Record<string, unknown>
    if (typeof a.email === 'string' && typeof a.region === 'string' && ['eu', 'us', 'as', 'cn'].includes(a.region)) {
      base.auth = {
        email: a.email,
        countryCode: typeof a.countryCode === 'string' ? a.countryCode : '+216',
        region: a.region as Region,
        host: typeof a.host === 'string' ? a.host : '',
        at: typeof a.at === 'string' ? a.at : '',
        userApiKey: typeof a.userApiKey === 'string' ? a.userApiKey : '',
        passwordEnc: typeof a.passwordEnc === 'string' ? a.passwordEnc : undefined,
      }
    }
  }
  if (Array.isArray(obj.devices)) {
    for (const d of obj.devices as Array<Record<string, unknown>>) {
      if (!d || typeof d !== 'object') continue
      if (typeof d.deviceid !== 'string' || !d.deviceid) continue
      base.devices.push({
        deviceid: d.deviceid,
        name: typeof d.name === 'string' && d.name ? d.name : d.deviceid,
        apikey: typeof d.apikey === 'string' ? d.apikey : '',
        lanKey: typeof d.lanKey === 'string' ? d.lanKey : undefined,
        uiid: Number.isFinite(Number(d.uiid)) ? Number(d.uiid) : 0,
        model: typeof d.model === 'string' ? d.model : '',
        productModel: typeof d.productModel === 'string' ? d.productModel : '',
        online: d.online === true,
        params: d.params && typeof d.params === 'object' ? (d.params as Record<string, unknown>) : {},
        familyid: typeof d.familyid === 'string' ? d.familyid : undefined,
        roomName: typeof d.roomName === 'string' ? d.roomName : undefined,
      })
    }
  }
  const s = obj.settings && typeof obj.settings === 'object' ? (obj.settings as Record<string, unknown>) : {}
  base.settings.remoteFallback = s.remoteFallback !== false
  const interval = Number(s.refreshIntervalSec)
  base.settings.refreshIntervalSec = Number.isFinite(interval) ? Math.min(120, Math.max(5, Math.round(interval))) : 15
  if (s.ipOverrides && typeof s.ipOverrides === 'object') {
    for (const [id, ip] of Object.entries(s.ipOverrides as Record<string, unknown>)) {
      if (typeof ip === 'string' && ip.trim()) base.settings.ipOverrides[id] = ip.trim()
    }
  }
  if (obj.history && typeof obj.history === 'object') {
    for (const [id, samples] of Object.entries(obj.history as Record<string, unknown>)) {
      if (!Array.isArray(samples)) continue
      const clean: PowerSample[] = []
      for (const sample of samples) {
        if (!sample || typeof sample !== 'object') continue
        const t = Number((sample as Record<string, unknown>).t)
        const p = Number((sample as Record<string, unknown>).p)
        if (Number.isFinite(t) && Number.isFinite(p)) clean.push({ t, p })
      }
      base.history[id] = clean.slice(-MAX_HISTORY_SAMPLES)
    }
  }
  // v1 computed power history for UIID 276/283/294/7032/7054 without the hundredths divisor.
  if (fromVersion < 2) {
    for (const dev of base.devices) {
      if (!V1_UNSCALED_HISTORY_UIIDS.has(dev.uiid)) continue
      const samples = base.history[dev.deviceid]
      if (!samples) continue
      for (const sample of samples) {
        sample.p = Math.round((sample.p / 100) * 100) / 100
      }
    }
  }
  return base
}

export class Store {
  readonly filePath: string
  data: PersistedData
  private saveTimer: NodeJS.Timeout | null = null
  private crypto?: StoreCrypto

  constructor(filePath: string, crypto?: StoreCrypto) {
    this.filePath = filePath
    this.crypto = crypto
    this.data = this.load()
  }

  private load(): PersistedData {
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8')
      return sanitizeData(JSON.parse(raw))
    } catch {
      return defaultData()
    }
  }

  /** Write immediately (atomic replace, owner-only permissions). */
  saveNow(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer)
      this.saveTimer = null
    }
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 })
      const tmp = `${this.filePath}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 })
      fs.renameSync(tmp, this.filePath)
      try {
        fs.chmodSync(this.filePath, 0o600)
      } catch {
        // best effort
      }
    } catch {
      // never crash the app because persistence failed
    }
  }

  /** Debounced write for high-frequency changes such as history samples. */
  saveSoon(delayMs = 400): void {
    if (this.saveTimer) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      this.saveNow()
    }, delayMs)
  }

  setPassword(plain: string): void {
    if (!this.data.auth) return
    if (!this.crypto) return
    const enc = this.crypto.encrypt(plain)
    if (enc) this.data.auth.passwordEnc = enc
    else delete this.data.auth.passwordEnc
  }

  getPassword(): string | undefined {
    const enc = this.data.auth?.passwordEnc
    if (!enc || !this.crypto) return undefined
    try {
      return this.crypto.decrypt(enc)
    } catch {
      return undefined
    }
  }

  clearAccount(): void {
    delete this.data.auth
    this.data.devices = []
    this.data.history = {}
    this.data.settings.ipOverrides = {}
    this.saveNow()
  }
}
