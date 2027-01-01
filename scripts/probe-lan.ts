/**
 * Live LAN probe: lists eWeLink beacons seen via mDNS on the current network.
 * Usage: npm run probe:lan -- [seconds]
 * Read-only: it does not send any commands to devices.
 */
import { MdnsBrowser } from '../src/main/ewelink/mdns'

const seconds = Number(process.argv[2]) || 12
const browser = new MdnsBrowser({ queryIntervalMs: 2500 })
const seen = new Map<string, { ip: string; count: number; seq?: string; type?: string; hasState: boolean; last: number }>()

browser.on('beacon', (b: { deviceId: string; ip: string; txt: Record<string, string>; receivedAt: number }) => {
  const prev = seen.get(b.deviceId)
  seen.set(b.deviceId, {
    ip: b.ip,
    count: (prev?.count ?? 0) + 1,
    seq: b.txt.seq,
    type: b.txt.type,
    hasState: !!(b.txt.iv && b.txt.data1),
    last: b.receivedAt,
  })
  console.log(
    `[beacon] ${b.deviceId} at ${b.ip} type=${b.txt.type ?? '?'} seq=${b.txt.seq ?? '?'} encryptedState=${!!(b.txt.iv && b.txt.data1)}`,
  )
})
browser.on('presence', (p: { deviceId: string; ip: string }) => {
  console.log(`[presence] ${p.deviceId} at ${p.ip}`)
})
browser.on('error', (err: Error) => console.error('[mdns error]', err.message))

async function main(): Promise<void> {
  await browser.start()
  console.log(`Listening for _ewelink._tcp.local for ${seconds}s…`)
  await new Promise((r) => setTimeout(r, seconds * 1000))
  await browser.stop()

  console.log(`\nFound ${seen.size} eWeLink device(s):`)
  for (const [id, info] of seen) {
    console.log(`  ${id}  ${info.ip}  type=${info.type ?? '?'}  beacons=${info.count}`)
  }
  process.exit(0)
}

void main()
