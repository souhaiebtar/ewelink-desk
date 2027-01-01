import dgram from 'node:dgram'
import { EventEmitter } from 'node:events'
import os from 'node:os'
import { looksLikeDeviceId } from './protocol'

const MDNS_ADDR = '224.0.0.251'
const MDNS_PORT = 5353
export const EWELINK_SERVICE = '_ewelink._tcp.local'

export interface DnsQuestion {
  name: string
  type: number
  class: number
}

export interface DnsRecord {
  name: string
  type: number
  class: number
  ttl: number
  data: unknown
}

export interface DnsPacket {
  id: number
  flags: number
  isResponse: boolean
  questions: DnsQuestion[]
  answers: DnsRecord[]
  authorities: DnsRecord[]
  additionals: DnsRecord[]
}

function readName(buf: Buffer, start: number): { name: string; next: number } | null {
  const labels: string[] = []
  let offset = start
  let next = -1
  let jumps = 0
  while (offset >= 0 && offset < buf.length) {
    const len = buf[offset]
    if (len === 0) {
      offset += 1
      break
    }
    if ((len & 0xc0) === 0xc0) {
      if (offset + 1 >= buf.length) return null
      const ptr = ((len & 0x3f) << 8) | buf[offset + 1]
      if (next === -1) next = offset + 2
      if (++jumps > 24 || ptr >= buf.length) return null
      offset = ptr
      continue
    }
    if ((len & 0xc0) !== 0) return null
    if (offset + 1 + len > buf.length) return null
    labels.push(buf.subarray(offset + 1, offset + 1 + len).toString('utf8'))
    offset += 1 + len
  }
  return { name: labels.join('.'), next: next === -1 ? offset : next }
}

function parseTxt(buf: Buffer, offset: number, length: number): Record<string, string> {
  const out: Record<string, string> = {}
  let i = offset
  const end = offset + length
  while (i < end) {
    const len = buf[i]
    i += 1
    if (len === 0) continue
    if (i + len > end) break
    const entry = buf.subarray(i, i + len).toString('utf8')
    i += len
    const eq = entry.indexOf('=')
    if (eq === -1) out[entry] = ''
    else out[entry.slice(0, eq)] = entry.slice(eq + 1)
  }
  return out
}

export function parseDnsPacket(buf: Buffer): DnsPacket | null {
  if (!buf || buf.length < 12) return null
  const id = buf.readUInt16BE(0)
  const flags = buf.readUInt16BE(2)
  const qd = buf.readUInt16BE(4)
  const an = buf.readUInt16BE(6)
  const ns = buf.readUInt16BE(8)
  const ar = buf.readUInt16BE(10)
  let offset = 12
  const questions: DnsQuestion[] = []
  try {
    for (let i = 0; i < qd; i++) {
      const parsed = readName(buf, offset)
      if (!parsed) return null
      offset = parsed.next
      if (offset + 4 > buf.length) return null
      questions.push({
        name: parsed.name,
        type: buf.readUInt16BE(offset),
        class: buf.readUInt16BE(offset + 2),
      })
      offset += 4
    }
    const readRecords = (count: number): DnsRecord[] => {
      const records: DnsRecord[] = []
      for (let i = 0; i < count; i++) {
        const parsed = readName(buf, offset)
        if (!parsed) throw new Error('bad name')
        offset = parsed.next
        if (offset + 10 > buf.length) throw new Error('truncated record')
        const type = buf.readUInt16BE(offset)
        const cls = buf.readUInt16BE(offset + 2) & 0x7fff
        const ttl = buf.readUInt32BE(offset + 4)
        const rdlen = buf.readUInt16BE(offset + 8)
        offset += 10
        if (offset + rdlen > buf.length) throw new Error('truncated rdata')
        const rdStart = offset
        let data: unknown = null
        if (type === 1 && rdlen === 4) {
          data = `${buf[rdStart]}.${buf[rdStart + 1]}.${buf[rdStart + 2]}.${buf[rdStart + 3]}`
        } else if (type === 12) {
          const target = readName(buf, rdStart)
          data = target?.name ?? null
        } else if (type === 16) {
          data = parseTxt(buf, rdStart, rdlen)
        } else if (type === 33 && rdlen >= 7) {
          const priority = buf.readUInt16BE(rdStart)
          const weight = buf.readUInt16BE(rdStart + 2)
          const port = buf.readUInt16BE(rdStart + 4)
          const target = readName(buf, rdStart + 6)
          data = { priority, weight, port, target: target?.name ?? null }
        }
        records.push({ name: parsed.name, type, class: cls, ttl, data })
        offset = rdStart + rdlen
      }
      return records
    }
    const answers = readRecords(an)
    const authorities = readRecords(ns)
    const additionals = readRecords(ar)
    return { id, flags, isResponse: (flags & 0x8000) !== 0, questions, answers, authorities, additionals }
  } catch {
    return null
  }
}

function encodeName(name: string): Buffer {
  const parts: Buffer[] = []
  for (const label of name.split('.').filter(Boolean)) {
    const bytes = Buffer.from(label, 'utf8')
    parts.push(Buffer.from([bytes.length]), bytes)
  }
  parts.push(Buffer.from([0]))
  return Buffer.concat(parts)
}

/** Compose a query packet. type defaults to ANY (255). */
export function buildQueryPacket(name: string = EWELINK_SERVICE, type = 255): Buffer {
  const header = Buffer.alloc(12)
  header.writeUInt16BE(0, 0) // id
  header.writeUInt16BE(0, 2) // standard query
  header.writeUInt16BE(1, 4) // one question
  const question = Buffer.alloc(4)
  question.writeUInt16BE(type, 0)
  question.writeUInt16BE(1, 2) // IN
  return Buffer.concat([header, encodeName(name), question])
}

export interface EwelinkBeacon {
  deviceId: string
  /** address the packet came from */
  source: string
  /** device address resolved from the A record when available */
  ip: string
  fqdn: string
  txt: Record<string, string>
  receivedAt: number
}

export interface MdnsBrowserOptions {
  queryIntervalMs?: number
  /** disable binding/querying; used by unit tests that call handlePacket directly */
  passiveOnly?: boolean
}

/**
 * Small mDNS browser specialised for eWeLink devices: binds 5353, joins the
 * multicast group on every IPv4 interface, listens for TXT records and actively
 * queries _ewelink._tcp.local so devices re-announce their current state.
 */
export class MdnsBrowser extends EventEmitter {
  private socket: dgram.Socket | null = null
  private timer: NodeJS.Timeout | null = null
  private queryTimer: NodeJS.Timeout | null = null
  private started = false
  private queryIntervalMs: number
  private passiveOnly: boolean
  private queryPacket = buildQueryPacket()
  private lastIps = new Map<string, string>()
  private recent = new Map<string, number>()

  constructor(opts: MdnsBrowserOptions = {}) {
    super()
    this.queryIntervalMs = opts.queryIntervalMs ?? 4000
    this.passiveOnly = opts.passiveOnly ?? false
  }

  start(): Promise<void> {
    if (this.started) return Promise.resolve()
    this.started = true
    if (this.passiveOnly) return Promise.resolve()
    return new Promise((resolve) => {
      const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })
      this.socket = socket
      let settled = false
      const done = () => {
        if (!settled) {
          settled = true
          resolve()
        }
      }
      socket.on('error', (err) => {
        this.emit('error', err)
        done()
      })
      socket.on('message', (buf, rinfo) => this.handlePacket(buf, rinfo.address, rinfo.port))
      socket.bind({ port: MDNS_PORT, exclusive: false }, () => {
        try {
          socket.setMulticastLoopback(false)
          socket.setMulticastTTL(255)
        } catch {
          // best effort
        }
        for (const iface of this.getInterfaceAddresses()) {
          try {
            socket.addMembership(MDNS_ADDR, iface)
          } catch {
            // interface may not support multicast, ignore
          }
        }
        try {
          socket.addMembership(MDNS_ADDR)
        } catch {
          // already joined without interface
        }
        this.query()
        this.timer = setInterval(() => this.query(), this.queryIntervalMs)
        done()
      })
      // do not hang forever if binding fails silently
      this.queryTimer = setTimeout(done, 1500)
    })
  }

  stop(): Promise<void> {
    this.started = false
    if (this.timer) clearInterval(this.timer)
    if (this.queryTimer) clearTimeout(this.queryTimer)
    this.timer = null
    this.queryTimer = null
    const socket = this.socket
    this.socket = null
    if (!socket) return Promise.resolve()
    return new Promise((resolve) => {
      try {
        socket.close(() => resolve())
      } catch {
        resolve()
      }
    })
  }

  get running(): boolean {
    return this.started
  }

  private getInterfaceAddresses(): string[] {
    const list: string[] = []
    for (const infos of Object.values(os.networkInterfaces())) {
      for (const info of infos ?? []) {
        if (info.family === 'IPv4' && !info.internal) list.push(info.address)
      }
    }
    return list
  }

  /** Send an active query on every IPv4 interface. */
  query(): void {
    const socket = this.socket
    if (!socket) return
    const packet = this.queryPacket
    const send = (iface?: string) => {
      try {
        if (iface) socket.setMulticastInterface(iface)
        socket.send(packet, 0, packet.length, MDNS_PORT, MDNS_ADDR, () => {
          // errors are surfaced via socket 'error'
        })
      } catch {
        // ignore individual interface failures
      }
    }
    const ifaces = this.getInterfaceAddresses()
    if (ifaces.length === 0) send()
    else ifaces.forEach((iface) => send(iface))
  }

  /** Exposed for tests: process one raw DNS message. */
  handlePacket(buf: Buffer, source: string, _port = MDNS_PORT): void {
    const packet = parseDnsPacket(buf)
    if (!packet || !packet.isResponse) return
    const all = [...packet.answers, ...packet.authorities, ...packet.additionals]
    const aByHost = new Map<string, string>()
    const srvTargetByInstance = new Map<string, string>()
    for (const rec of all) {
      const lower = rec.name.toLowerCase()
      if (rec.type === 1 && typeof rec.data === 'string') {
        aByHost.set(lower, rec.data)
        const idMatch = /^ewelink_([0-9a-z]+)\./i.exec(lower)
        const idFromHost = idMatch?.[1]
        if (looksLikeDeviceId(idFromHost)) this.lastIps.set(idFromHost, rec.data)
      } else if (rec.type === 33 && rec.data && typeof rec.data === 'object') {
        const target = (rec.data as { target?: string }).target
        if (target) srvTargetByInstance.set(lower, target.toLowerCase())
        const idMatch = /^ewelink_([0-9a-z]+)\._ewelink\._tcp\.local$/i.exec(lower)
        const idFromSrv = idMatch?.[1]
        if (looksLikeDeviceId(idFromSrv) && target) {
          const ip = aByHost.get(target.toLowerCase())
          if (ip) this.lastIps.set(idFromSrv, ip)
        }
      }
    }

    const emittedPresence = new Set<string>()
    for (const rec of all) {
      if (rec.type !== 16) continue
      const lower = rec.name.toLowerCase()
      if (!lower.includes('_ewelink._tcp.local')) continue
      const txt = (rec.data as Record<string, string>) ?? {}
      let deviceId = looksLikeDeviceId(txt.id) ? txt.id : undefined
      if (!deviceId) {
        const m = /^ewelink_([0-9a-f]+)\./i.exec(lower)
        if (looksLikeDeviceId(m?.[1])) deviceId = m[1]
      }
      if (!deviceId) continue
      const target = srvTargetByInstance.get(lower)
      const ip =
        (target && aByHost.get(target)) ||
        aByHost.get(lower.replace('_ewelink._tcp', '')) ||
        aByHost.get(`ewelink_${deviceId}.local`) ||
        this.lastIps.get(deviceId) ||
        source
      this.lastIps.set(deviceId, ip)
      const now = Date.now()
      const dedupeKey = `${deviceId}:${source}:${txt.seq ?? ''}:${txt.iv ?? ''}`
      const lastEmit = this.recent.get(dedupeKey)
      if (lastEmit !== undefined && now - lastEmit < 200) continue
      this.recent.set(dedupeKey, now)
      if (this.recent.size > 300) {
        for (const [key, at] of this.recent) {
          if (now - at > 2000) this.recent.delete(key)
        }
      }
      const beacon: EwelinkBeacon = {
        deviceId,
        source,
        ip,
        fqdn: rec.name,
        txt,
        receivedAt: Date.now(),
      }
      emittedPresence.add(deviceId)
      this.emit('beacon', beacon)
    }

    // A-record-only announcements still tell us the device is on the LAN and where.
    for (const rec of all) {
      if (rec.type !== 1 || typeof rec.data !== 'string') continue
      const m = /^ewelink_([0-9a-f]+)\.local$/i.exec(rec.name)
      if (!m || !looksLikeDeviceId(m[1])) continue
      const deviceId = m[1]
      if (emittedPresence.has(deviceId)) continue
      this.lastIps.set(deviceId, rec.data)
      this.emit('presence', { deviceId, ip: rec.data, receivedAt: Date.now() })
    }
  }
}
