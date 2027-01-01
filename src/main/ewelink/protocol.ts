import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import type {
  DeviceProtection,
  ProtectionLimit,
  ProtectionLimits,
  ProtectionRanges,
} from '../../shared/types'

/** aes-128-cbc key for a device: md5(lanKey) raw 16 bytes */
export function deriveLanKey(lanKey: string): Buffer {
  return createHash('md5').update(Buffer.from(lanKey, 'utf8')).digest()
}

export function aesEncrypt(plain: string, key: Buffer, iv: Buffer): Buffer {
  const cipher = createCipheriv('aes-128-cbc', key, iv)
  return Buffer.concat([cipher.update(Buffer.from(plain, 'utf8')), cipher.final()])
}

export function aesDecrypt(cipherB64: string, key: Buffer, ivB64: string): string {
  const iv = Buffer.from(ivB64, 'base64')
  if (iv.length !== 16) throw new Error('invalid iv length')
  const decipher = createDecipheriv('aes-128-cbc', key, iv)
  return Buffer.concat([
    decipher.update(Buffer.from(cipherB64, 'base64')),
    decipher.final(),
  ]).toString('utf8')
}

export interface EwelinkTxtFields {
  id?: string
  type?: string
  encrypt?: string
  iv?: string
  seq?: string
  data1?: string
  data2?: string
  data3?: string
  data4?: string
}

/**
 * Decrypt an encrypted mDNS TXT state record from an eWeLink device.
 * Returns the raw params object or null when the record is not encrypted/decryptable.
 */
export function decryptTxtState(txt: Record<string, string>, lanKey: string): Record<string, unknown> | null {
  if (!txt.iv || !txt.data1) return null
  const dataB64 = `${txt.data1}${txt.data2 ?? ''}${txt.data3 ?? ''}${txt.data4 ?? ''}`
  try {
    const json = aesDecrypt(dataB64, deriveLanKey(lanKey), txt.iv)
    const parsed = JSON.parse(json)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return null
  } catch {
    return null
  }
}

export interface LocalRequest {
  body: {
    data: string
    deviceid: string
    encrypt: true
    iv: string
    selfApikey: '123'
    sequence: string
  }
  /** unix ms used as the request sequence */
  sequence: string
}

/**
 * Build the encrypted JSON body for a local command such as POST /zeroconf/switch.
 */
export function buildLocalRequest(
  deviceId: string,
  lanKey: string,
  params: Record<string, unknown>,
  opts: { iv?: Buffer; sequence?: string } = {},
): LocalRequest {
  const iv = opts.iv ?? randomBytes(16)
  if (iv.length !== 16) throw new Error('iv must be 16 bytes')
  const sequence = opts.sequence ?? Date.now().toString()
  const encrypted = aesEncrypt(JSON.stringify(params), deriveLanKey(lanKey), iv)
  return {
    body: {
      data: encrypted.toString('base64'),
      deviceid: deviceId,
      encrypt: true,
      iv: iv.toString('base64'),
      selfApikey: '123',
      sequence,
    },
    sequence,
  }
}

export interface ExtractedState {
  state?: 'on' | 'off'
  power?: number
  voltage?: number
  current?: number
  hasMeter?: boolean
}

/** UIIDs whose meter values (power/voltage/current) are reported in hundredths. */
export const HUNDREDTH_UIIDS = new Set<number>([190, 276, 283, 294, 7032, 7054])

function toNumber(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '') return undefined
  const n = typeof value === 'number' ? value : Number.parseFloat(String(value))
  return Number.isFinite(n) ? n : undefined
}

function roundTo(n: number, digits: number): number {
  const factor = 10 ** digits
  return Math.round(n * factor) / factor
}

/**
 * Pull switch/power/voltage/current out of an eWeLink params object.
 * UIID 190 reports power/voltage/current in hundredths (handled with a divisor).
 */
export function extractState(params: Record<string, unknown> | undefined | null, uiid?: number): ExtractedState {
  if (!params || typeof params !== 'object') return {}
  const out: ExtractedState = {}
  const divisor = uiid !== undefined && HUNDREDTH_UIIDS.has(uiid) ? 100 : 1

  // Newer plugs report switches[] (even for one channel); that array is canonical if present.
  let sw: unknown
  if (Array.isArray(params.switches) && params.switches.length > 0) {
    sw = (params.switches[0] as Record<string, unknown>)?.switch
  }
  if (sw !== 'on' && sw !== 'off') sw = params.switch
  if (sw === 'on' || sw === 'off') out.state = sw

  const power = toNumber(params.power)
  if (power !== undefined) out.power = roundTo(power / divisor, 2)
  const voltage = toNumber(params.voltage)
  if (voltage !== undefined) out.voltage = roundTo(voltage / divisor, 2)
  const current = toNumber(params.current)
  if (current !== undefined) out.current = roundTo(current / divisor, 3)
  if (out.power !== undefined || out.voltage !== undefined || out.current !== undefined) out.hasMeter = true
  return out
}

/** Params to send for a single-channel plug switch command. */
export function switchParams(on: boolean): Record<string, unknown> {
  return { switch: on ? 'on' : 'off' }
}

export interface SwitchCommand {
  /** params object sent to the plug (local encrypted body and cloud update) */
  params: Record<string, unknown>
  /** local zeroconf endpoint suffix */
  endpoint: 'switch' | 'switches'
}

/**
 * Build the switch command for a device: plugs that report `switches[]`
 * (including newer single-channel Matter/eWeLink plugs) expect channel 0 in that
 * array; classic single-channel plugs expect `{ switch }`.
 */
export function buildSwitchCommand(params: Record<string, unknown> | undefined | null, on: boolean): SwitchCommand {
  const p = params ?? {}
  const switches = Array.isArray(p.switches) ? (p.switches as Array<Record<string, unknown>>) : null
  const target = on ? 'on' : 'off'
  if (switches && switches.length > 0) {
    const next = switches.map((entry, idx) => {
      const outlet = typeof entry?.outlet === 'number' ? entry.outlet : idx
      return { ...entry, outlet, switch: outlet === 0 ? target : (entry?.switch ?? 'off') }
    })
    if (!next.some((e) => e.outlet === 0)) next.unshift({ outlet: 0, switch: target })
    return { params: { switches: next }, endpoint: 'switches' }
  }
  return { params: { switch: target }, endpoint: 'switch' }
}

export type StartupValue = 'on' | 'off' | 'stay'

/** Values we offer in the UI, in the same wording as the eWeLink app. */
export const STARTUP_VALUES: StartupValue[] = ['off', 'stay', 'on']

export function isStartupValue(value: unknown): value is StartupValue {
  return value === 'on' || value === 'off' || value === 'stay'
}

/**
 * Current power-on ("startup") setting from an eWeLink params object.
 * Single-channel devices report `startup`; multi-channel devices report
 * `configure: [{ outlet, startup }, ...]` (channel 0 is the one we show).
 */
export function extractPowerOn(params: Record<string, unknown> | undefined | null): string | null {
  if (!params || typeof params !== 'object') return null
  const configure = params.configure
  if (Array.isArray(configure) && configure.length > 0) {
    const entry =
      configure.find(
        (c) => c && typeof c === 'object' && ((c as Record<string, unknown>).outlet === 0 || (c as Record<string, unknown>).outlet === undefined),
      ) ?? configure[0]
    const s = entry && typeof entry === 'object' ? (entry as Record<string, unknown>).startup : undefined
    if (typeof s === 'string' && s.trim()) return s.trim().toLowerCase()
  }
  const raw = params.startup
  if (typeof raw === 'string' && raw.trim()) return raw.trim().toLowerCase()
  return null
}

function configureEntryForChannel0(params: Record<string, unknown> | undefined | null): Record<string, unknown> | null {
  if (!params || typeof params !== 'object') return null
  const configure = params.configure
  if (!Array.isArray(configure) || configure.length === 0) return null
  const entry =
    configure.find(
      (c) =>
        c &&
        typeof c === 'object' &&
        ((c as Record<string, unknown>).outlet === 0 || (c as Record<string, unknown>).outlet === undefined),
    ) ?? configure[0]
  return entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : null
}

export interface PowerOnDelayConfig {
  /** true when the plug's configure entry carries enableDelay/width fields */
  supported: boolean
  /** enableDelay flag from the plug */
  enabled: boolean
  /** configured width in seconds regardless of whether the delay is enabled (null if not reported) */
  widthSec: number | null
}

/** Full power-on delay configuration reported by channel 0 of `configure[]`. */
export function extractPowerOnDelayConfig(params: Record<string, unknown> | undefined | null): PowerOnDelayConfig {
  const e = configureEntryForChannel0(params)
  if (!e) return { supported: false, enabled: false, widthSec: null }
  const supported = Object.prototype.hasOwnProperty.call(e, 'enableDelay') || Object.prototype.hasOwnProperty.call(e, 'width')
  const enabled = e.enableDelay === 1 || e.enableDelay === true || e.enableDelay === '1'
  const width = toNumber(e.width)
  const widthSec =
    width !== undefined && width >= 0 ? Math.round((width / 1000) * 10) / 10 : null
  return { supported, enabled, widthSec }
}

/**
 * Effective power-on delay (seconds) when enabled, else null.
 * Devices that support it send `enableDelay: 1, width: <milliseconds>`.
 */
export function extractPowerOnDelay(params: Record<string, unknown> | undefined | null): number | null {
  const cfg = extractPowerOnDelayConfig(params)
  if (!cfg.supported || !cfg.enabled || cfg.widthSec === null || cfg.widthSec <= 0) return null
  return Math.round(cfg.widthSec)
}

/**
 * Build the configure[] command that changes the power-on delay for channel 0.
 * Preserves `startup` and any other outlets/fields; rounds width to 500 ms steps
 * (eWeLink range 500..3599500 ms).
 */
export function buildPowerOnDelayCommand(
  params: Record<string, unknown> | undefined | null,
  enabled: boolean,
  seconds: number,
): StartupCommand {
  const p = params ?? {}
  const source: Array<Record<string, unknown>> = Array.isArray(p.configure)
    ? (p.configure as Array<Record<string, unknown>>).map((entry) => ({ ...entry }))
    : []
  if (source.length === 0) {
    source.push({ outlet: 0, startup: extractPowerOn(p) ?? 'off' })
  }
  const existing = source.find((e) => typeof e.outlet !== 'number' || e.outlet === 0) ?? source[0]
  const existingWidth = toNumber(existing?.width)
  let widthMs = Math.round((seconds * 1000) / 500) * 500
  if (!Number.isFinite(widthMs) || widthMs <= 0) {
    widthMs = existingWidth && existingWidth > 0 ? existingWidth : 500
  }
  widthMs = Math.min(3599500, Math.max(500, widthMs))
  const next: Array<Record<string, unknown>> = source.map((entry, idx) => {
    const outlet = typeof entry?.outlet === 'number' ? entry.outlet : idx
    if (outlet !== 0) return { ...entry, outlet }
    return { ...entry, outlet: 0, enableDelay: enabled ? 1 : 0, width: widthMs }
  })
  if (!next.some((e) => e.outlet === 0)) {
    next.unshift({ outlet: 0, startup: extractPowerOn(p) ?? 'off', enableDelay: enabled ? 1 : 0, width: widthMs })
  }
  return { params: { configure: next }, endpoint: 'startups' }
}

export interface StartupCommand {
  /** params object sent to the plug (local encrypted body and cloud update) */
  params: Record<string, unknown>
  /** local zeroconf endpoint suffix */
  endpoint: 'startup' | 'startups'
}

/**
 * Build the params to change a device's power-on state.
 * - single channel: { startup: value } → /zeroconf/startup
 * - multi channel: keeps the other outlets and updates channel 0 in `configure` → /zeroconf/startups
 */
export function buildStartupCommand(
  params: Record<string, unknown> | undefined | null,
  value: StartupValue,
): StartupCommand {
  const p = params ?? {}
  const configure = Array.isArray(p.configure) ? (p.configure as Array<Record<string, unknown>>) : null
  if (configure && configure.length > 0) {
    const next = configure.map((entry, idx) => {
      const outlet = typeof entry?.outlet === 'number' ? entry.outlet : idx
      const startup = typeof entry?.startup === 'string' && entry.startup ? entry.startup : 'off'
      return { ...entry, outlet, startup: outlet === 0 ? value : startup }
    })
    if (!next.some((e) => e.outlet === 0)) next.unshift({ outlet: 0, startup: value })
    return { params: { configure: next }, endpoint: 'startups' }
  }
  const switches = Array.isArray(p.switches) ? (p.switches as Array<Record<string, unknown>>) : null
  if (switches && switches.length > 1) {
    const next = switches.map((entry, idx) => {
      const outlet = typeof entry?.outlet === 'number' ? entry.outlet : idx
      return { outlet, startup: outlet === 0 ? value : 'off' }
    })
    return { params: { configure: next }, endpoint: 'startups' }
  }
  return { params: { startup: value }, endpoint: 'startup' }
}

/** Merge a startup command into a params snapshot (for optimistic UI updates). */
export function mergeStartupParams(
  params: Record<string, unknown>,
  command: StartupCommand,
): Record<string, unknown> {
  if (command.endpoint === 'startups') {
    return { ...params, configure: command.params.configure }
  }
  return { ...params, startup: command.params.startup }
}

// ------------------------------------------------------------------ overload protection

export type ProtectionKind = 'array' | 'suffixed' | 'object'

export interface ProtectionInfo extends DeviceProtection {
  kind: ProtectionKind
}

interface ProtectionSource {
  kind: ProtectionKind
  entry: Record<string, unknown>
  array?: Array<Record<string, unknown>>
  arrayIndex?: number
}

function findProtectionSource(params: Record<string, unknown> | undefined | null): ProtectionSource | null {
  if (!params || typeof params !== 'object') return null
  const overload = params.overload
  if (Array.isArray(overload) && overload.length > 0) {
    const entries = overload.filter((e): e is Record<string, unknown> => !!e && typeof e === 'object')
    if (entries.length === 0) return null
    let index = overload.findIndex(
      (e) => e && typeof e === 'object' && ((e as Record<string, unknown>).outlet === 0 || (e as Record<string, unknown>).outlet === undefined),
    )
    if (index < 0) index = overload.findIndex((e) => e && typeof e === 'object')
    if (index < 0) return null
    return {
      kind: 'array',
      entry: overload[index] as Record<string, unknown>,
      array: overload as Array<Record<string, unknown>>,
      arrayIndex: index,
    }
  }
  if (overload && typeof overload === 'object' && !Array.isArray(overload)) {
    return { kind: 'object', entry: overload as Record<string, unknown> }
  }
  const suffixed = params.overload_00
  if (suffixed && typeof suffixed === 'object' && !Array.isArray(suffixed)) {
    return { kind: 'suffixed', entry: suffixed as Record<string, unknown> }
  }
  return null
}

function readProtectionLimit(raw: unknown): ProtectionLimit {
  if (!raw || typeof raw !== 'object') return { enabled: false, value: 0 }
  const o = raw as Record<string, unknown>
  const enabled = o.en === 1 || o.en === true || o.en === '1'
  const val = toNumber(o.val)
  return { enabled, value: val !== undefined ? roundTo(val / 100, 2) : 0 }
}

function readRange(candidates: unknown[], fallback: { min: number; max: number }): { min: number; max: number } {
  const nums = candidates
    .map(toNumber)
    .filter((n): n is number => n !== undefined && n > 0)
    .map((n) => n / 100)
  if (nums.length === 0) return fallback
  return { min: roundTo(Math.min(...nums), 2), max: roundTo(Math.max(...nums), 2) }
}

/**
 * Read overload-protection thresholds and allowed ranges from device params.
 * Supports the shapes seen in the wild:
 *  - UIID 276 / newer plugs: `overload: [{ outlet: 0, minAP, maxAP, minV, maxV, minC, maxC }]`
 *  - UIID 190 / CUBE-style: `overload_00: { minAP, maxAP, minV, maxV, minC, maxC }` (+ `threshold` ranges)
 * Wire values are hundredths: maxAP 400000 -> 4000 W, maxV 27700 -> 277 V, maxC 1600 -> 16 A.
 */
export function extractProtection(params: Record<string, unknown> | undefined | null): ProtectionInfo | null {
  const src = findProtectionSource(params)
  if (!src) return null
  const e = src.entry
  const limits: ProtectionLimits = {
    power: { min: readProtectionLimit(e.minAP), max: readProtectionLimit(e.maxAP) },
    voltage: { min: readProtectionLimit(e.minV), max: readProtectionLimit(e.maxV) },
    current: { min: readProtectionLimit(e.minC), max: readProtectionLimit(e.maxC) },
  }
  const p = params ?? {}
  const threshold = p.threshold && typeof p.threshold === 'object' ? (p.threshold as Record<string, unknown>) : undefined
  const thr = (key: string): Record<string, unknown> | undefined => {
    const v = threshold?.[key]
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : undefined
  }
  const ranges: ProtectionRanges = {
    power: readRange(
      [p.pLowRangeMin, p.pLowRangeMax, p.pUpRangeMin, p.pUpRangeMax, thr('actPow')?.min, thr('actPow')?.max],
      { min: 0.01, max: 4000 },
    ),
    voltage: readRange(
      [p.vLowRangeMin, p.vLowRangeMax, p.vUpRangeMin, p.vUpRangeMax, thr('voltage')?.min, thr('voltage')?.max],
      { min: 1, max: 300 },
    ),
    current: readRange(
      [p.cLowRangeMin, p.cLowRangeMax, p.cUpRangeMin, p.cUpRangeMax, thr('current')?.min, thr('current')?.max],
      { min: 0.01, max: 32 },
    ),
  }
  return { kind: src.kind, limits, ranges }
}

function encodeProtectionLimit(limit: ProtectionLimit): { en: number; val: number } {
  return { en: limit.enabled ? 1 : 0, val: Math.round(limit.value * 100) }
}

/** Build the cloud params object to write protection thresholds for channel 0. */
export function buildProtectionParams(
  params: Record<string, unknown> | undefined | null,
  limits: ProtectionLimits,
): Record<string, unknown> | null {
  const src = findProtectionSource(params)
  if (!src) return null
  const updated: Record<string, unknown> = { ...src.entry }
  const merge = (key: string, limit: ProtectionLimit) => {
    const prev = updated[key] && typeof updated[key] === 'object' ? (updated[key] as Record<string, unknown>) : {}
    updated[key] = { ...prev, ...encodeProtectionLimit(limit) }
  }
  merge('minAP', limits.power.min)
  merge('maxAP', limits.power.max)
  merge('minV', limits.voltage.min)
  merge('maxV', limits.voltage.max)
  merge('minC', limits.current.min)
  merge('maxC', limits.current.max)
  if (src.kind === 'array') {
    if (typeof updated.outlet !== 'number') updated.outlet = 0
    const arr = src.array!.map((entry, idx) => (idx === src.arrayIndex ? updated : { ...entry }))
    return { overload: arr }
  }
  if (src.kind === 'suffixed') return { overload_00: updated }
  return { overload: updated }
}

function fmtLimit(n: number): string {
  return Number.isInteger(n) ? String(n) : String(roundTo(n, 2))
}

/** Validate user-entered protection limits against the device's allowed ranges. */
export function validateProtectionLimits(
  limits: ProtectionLimits | undefined | null,
  ranges: ProtectionRanges,
): string | null {
  if (!limits || typeof limits !== 'object') return 'Invalid protection limits.'
  const groups: Array<{
    key: 'power' | 'voltage' | 'current'
    title: string
    unit: string
  }> = [
    { key: 'power', title: 'Power', unit: 'W' },
    { key: 'voltage', title: 'Voltage', unit: 'V' },
    { key: 'current', title: 'Current', unit: 'A' },
  ]
  for (const g of groups) {
    const pair = limits[g.key]
    const range = ranges[g.key]
    if (!pair || typeof pair !== 'object') return `${g.title} limits are missing.`
    for (const side of ['min', 'max'] as const) {
      const l = pair[side]
      if (!l || typeof l.enabled !== 'boolean' || typeof l.value !== 'number' || !Number.isFinite(l.value)) {
        return `${g.title} ${side} is invalid.`
      }
      if (l.enabled && (l.value < range.min - 1e-9 || l.value > range.max + 1e-9)) {
        return `${g.title} ${side} must be between ${fmtLimit(range.min)} and ${fmtLimit(range.max)} ${g.unit}.`
      }
    }
    if (pair.min.enabled && pair.max.enabled && pair.max.value <= pair.min.value) {
      return `${g.title} max must be greater than min.`
    }
  }
  return null
}

/** Device IDs look like 10 hex characters, e.g. 1002a631ff. */
export function looksLikeDeviceId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8,14}$/i.test(value)
}

/**
 * Candidate passwords to try against the cloud login.
 * Plain first; then a base64-decoded value if the user pasted one; then base64(plain)
 * for clients that expect the password pre-encoded.
 */
export function passwordCandidates(input: string): string[] {
  const out: string[] = [input]
  let addedDecoded = false
  try {
    const decoded = Buffer.from(input, 'base64').toString('utf8').replace(/\r\n|\n|\r/g, '').trim()
    const roundTrip = Buffer.from(decoded, 'utf8').toString('base64').replace(/=+$/, '')
    if (
      decoded &&
      roundTrip === input.replace(/=+$/, '') &&
      /^[\x20-\x7e]+$/.test(decoded) &&
      !out.includes(decoded)
    ) {
      out.push(decoded)
      addedDecoded = true
    }
  } catch {
    // not base64, ignore
  }
  if (!addedDecoded) {
    const encoded = Buffer.from(input, 'utf8').toString('base64')
    if (!out.includes(encoded)) out.push(encoded)
  }
  return out
}
