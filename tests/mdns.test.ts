import { describe, expect, it } from 'vitest'
import { MdnsBrowser, buildQueryPacket, parseDnsPacket, EWELINK_SERVICE } from '../src/main/ewelink/mdns'

function encodeName(name: string): Buffer {
  const parts: Buffer[] = []
  for (const label of name.split('.').filter(Boolean)) {
    const bytes = Buffer.from(label, 'utf8')
    parts.push(Buffer.from([bytes.length]), bytes)
  }
  parts.push(Buffer.from([0]))
  return Buffer.concat(parts)
}

function txtRdata(entries: Record<string, string>): Buffer {
  const parts: Buffer[] = []
  for (const [k, v] of Object.entries(entries)) {
    const s = Buffer.from(`${k}=${v}`, 'utf8')
    parts.push(Buffer.from([s.length]), s)
  }
  return Buffer.concat(parts)
}

function dnsRecord(name: string, type: number, rdata: Buffer, ttl = 120): Buffer {
  const head = Buffer.alloc(10)
  head.writeUInt16BE(type, 0)
  head.writeUInt16BE(0x8001, 2) // IN + cache-flush
  head.writeUInt32BE(ttl, 4)
  head.writeUInt16BE(rdata.length, 8)
  return Buffer.concat([encodeName(name), head, rdata])
}

function responsePacket(sections: { answers?: Buffer[]; additionals?: Buffer[] }): Buffer {
  const answers = sections.answers ?? []
  const additionals = sections.additionals ?? []
  const header = Buffer.alloc(12)
  header.writeUInt16BE(0, 0)
  header.writeUInt16BE(0x8400, 2)
  header.writeUInt16BE(0, 4)
  header.writeUInt16BE(answers.length, 6)
  header.writeUInt16BE(0, 8)
  header.writeUInt16BE(additionals.length, 10)
  return Buffer.concat([header, ...answers, ...additionals])
}

const ID = '1002a632ff'
const FQDN = `eWeLink_${ID}._ewelink._tcp.local`
const HOST = `eWeLink_${ID}.local`

describe('mDNS query builder / parser', () => {
  it('composes a parseable ANY query for _ewelink._tcp.local', () => {
    const packet = parseDnsPacket(buildQueryPacket())
    expect(packet).not.toBeNull()
    expect(packet!.isResponse).toBe(false)
    expect(packet!.questions).toHaveLength(1)
    expect(packet!.questions[0]).toMatchObject({ name: EWELINK_SERVICE, type: 255, class: 1 })
  })

  it('resolves compressed names (pointer) in records', () => {
    const qname = 'ewelink_x._ewelink._tcp.local'
    const qNameBuf = encodeName(qname)
    const header = Buffer.alloc(12)
    header.writeUInt16BE(0, 0)
    header.writeUInt16BE(0x8400, 2)
    header.writeUInt16BE(1, 4) // one question at offset 12
    header.writeUInt16BE(1, 6)
    const question = Buffer.alloc(4)
    question.writeUInt16BE(12, 0)
    question.writeUInt16BE(1, 2)
    const answerHead = Buffer.from([0xc0, 0x0c, 0x00, 0x01, 0x80, 0x01, 0x00, 0x00, 0x00, 0x3c, 0x00, 0x04, 1, 2, 3, 4])
    const packet = parseDnsPacket(Buffer.concat([header, qNameBuf, question, answerHead]))
    expect(packet).not.toBeNull()
    expect(packet!.questions[0].name).toBe(qname)
    expect(packet!.answers[0]).toMatchObject({ name: qname, type: 1, data: '1.2.3.4' })
  })
})

describe('MdnsBrowser eWeLink handling', () => {
  it('extracts device id, TXT state and resolved A-record IP from a beacon', () => {
    const browser = new MdnsBrowser({ passiveOnly: true })
    const beacons: Array<{ deviceId: string; ip: string; txt: Record<string, string>; fqdn: string }> = []
    browser.on('beacon', (b) => beacons.push(b))

    const srv = Buffer.concat([
      Buffer.from([0, 0, 0, 0, 0x1f, 0x91]), // port 8081
      encodeName(HOST),
    ])
    const packet = responsePacket({
      answers: [dnsRecord(EWELINK_SERVICE, 12, encodeName(FQDN))],
      additionals: [
        dnsRecord(FQDN, 33, srv),
        dnsRecord(FQDN, 16, txtRdata({ id: ID, type: 'plug', iv: 'aXY=', data1: 'ZGF0YQ==', seq: '5' })),
        dnsRecord(HOST, 1, Buffer.from([192, 168, 1, 50])),
      ],
    })
    browser.handlePacket(packet, '192.168.1.99')
    expect(beacons).toHaveLength(1)
    expect(beacons[0]).toMatchObject({ deviceId: ID, ip: '192.168.1.50', fqdn: FQDN })
    expect(beacons[0].txt).toMatchObject({ id: ID, type: 'plug', iv: 'aXY=', data1: 'ZGF0YQ==', seq: '5' })
  })

  it('falls back to the packet source when no A record is present', () => {
    const browser = new MdnsBrowser({ passiveOnly: true })
    const beacons: Array<{ deviceId: string; ip: string }> = []
    browser.on('beacon', (b) => beacons.push(b))

    const packet = responsePacket({
      answers: [dnsRecord(FQDN, 16, txtRdata({ id: ID, encrypt: 'true', iv: 'aXY=', data1: 'ZGF0YQ==' }))],
    })
    browser.handlePacket(packet, '192.168.1.77')
    expect(beacons).toHaveLength(1)
    expect(beacons[0].ip).toBe('192.168.1.77')
  })

  it('ignores queries and unrelated services', () => {
    const browser = new MdnsBrowser({ passiveOnly: true })
    let count = 0
    browser.on('beacon', () => count++)
    browser.on('presence', () => count++)
    // a query packet (QR=0) is ignored
    browser.handlePacket(buildQueryPacket(), '192.168.1.20')
    // unrelated TXT record
    const packet = responsePacket({ answers: [dnsRecord('_googlecast._tcp.local', 16, txtRdata({ id: ID }))] })
    browser.handlePacket(packet, '192.168.1.20')
    expect(count).toBe(0)
  })

  it('deduplicates identical beacons arriving within 200ms', () => {
    const browser = new MdnsBrowser({ passiveOnly: true })
    let count = 0
    browser.on('beacon', () => count++)
    const packet = responsePacket({
      answers: [dnsRecord(FQDN, 16, txtRdata({ id: ID, iv: 'aXY=', data1: 'ZGF0YQ==', seq: '9' }))],
    })
    browser.handlePacket(packet, '192.168.1.77')
    browser.handlePacket(packet, '192.168.1.77')
    expect(count).toBe(1)
  })
})
