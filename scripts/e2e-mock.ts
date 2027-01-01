/**
 * End-to-end verification of the built Electron app against a mock eWeLink
 * cloud + a mock plug on 127.0.0.1:8081, driven through the DevTools protocol.
 *
 * Usage: npm run build && npx tsx scripts/e2e-mock.ts
 * Screenshots are written to /tmp/ewdesk-shots.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import WebSocket from 'ws'
import { MockCloud, MockPlug, type MockDeviceSpec } from '../tests/helpers/mocks'

const require = createRequire(path.join(process.cwd(), 'package.json'))
const electronPath = require('electron') as unknown as string

const SHOTS = '/tmp/ewdesk-shots'
fs.mkdirSync(SHOTS, { recursive: true })

const DEVICE_ID = '1002ffff01'
// Mirrors the real account's newer plugs: distinct cloud apikey vs per-device LAN key,
// UIID 276 with switches[] + configure[] and meter values in hundredths.
const CLOUD_APIKEY = 'cloud-apikey-000000000000000000000000'
const DEVICE_KEY = 'lan-devicekey-11111111111111111111111'
const DEVICE: MockDeviceSpec = {
  deviceid: DEVICE_ID,
  name: 'Living room plug',
  apikey: CLOUD_APIKEY,
  devicekey: DEVICE_KEY,
  uiid: 276,
  model: 'SN-BK7238-S61-01',
  productModel: 'SN-BK7238-S61-01',
  online: true,
  params: {
    switches: [{ outlet: 0, switch: 'off' }],
    configure: [{ outlet: 0, startup: 'off', enableDelay: 0, width: 6000 }],
    power: 8912,
    voltage: 23000,
    current: 50,
    rssi: -39,
    fwVersion: '1.0.4',
    overload: [
      {
        outlet: 0,
        minAP: { en: 0, val: 200 },
        maxAP: { en: 1, val: 400000 },
        minV: { en: 0, val: 16500 },
        maxV: { en: 1, val: 27700 },
        minC: { en: 0, val: 10 },
        maxC: { en: 1, val: 1600 },
      },
    ],
    pLowRangeMin: 200,
    pLowRangeMax: 400000,
    pUpRangeMin: 200,
    pUpRangeMax: 400000,
    vLowRangeMin: 16500,
    vLowRangeMax: 27700,
    vUpRangeMin: 16500,
    vUpRangeMax: 27700,
    cLowRangeMin: 10,
    cLowRangeMax: 1600,
    cUpRangeMin: 10,
    cUpRangeMax: 1600,
  },
}

type WithChannels = { switches?: Array<{ switch?: string }>; configure?: Array<{ startup?: string; enableDelay?: number; width?: number }> }
const firstSwitch = (params: Record<string, unknown>): string | undefined =>
  (params as WithChannels).switches?.[0]?.switch
const firstStartup = (params: Record<string, unknown>): string | undefined =>
  (params as WithChannels).configure?.[0]?.startup

class Cdp {
  private ws: WebSocket
  private id = 0
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  exceptions: string[] = []
  consoleErrors: string[] = []

  constructor(ws: WebSocket) {
    this.ws = ws
    ws.on('message', (raw) => {
      let msg: any
      try {
        msg = JSON.parse(raw.toString())
      } catch {
        return
      }
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id)!
        this.pending.delete(msg.id)
        if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'))
        else p.resolve(msg.result)
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params?.exceptionDetails
        this.exceptions.push(d?.exception?.description || d?.text || 'exception')
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        this.consoleErrors.push(msg.params.args.map((a: any) => a.value ?? a.description ?? '').join(' '))
      }
    })
  }

  send(method: string, params: Record<string, unknown> = {}, timeoutMs = 10000): Promise<any> {
    const id = ++this.id
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP timeout: ${method}`))
      }, timeoutMs)
      const done = (fn: (v: any) => void) => (v: any) => {
        clearTimeout(timer)
        fn(v)
      }
      this.pending.set(id, { resolve: done(resolve), reject: done(reject) })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const res = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (res.exceptionDetails) {
      throw new Error(`eval failed: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}\n${expression}`)
    }
    return res.result?.value as T
  }

  async waitFor(expression: string, label: string, timeoutMs = 12000): Promise<void> {
    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
      try {
        const ok = await this.eval<boolean>(`!!(${expression})`)
        if (ok) {
          if (process.env.E2E_DEBUG) console.log(`  [waitFor ok ${Date.now() - start}ms] ${label}`)
          return
        }
      } catch (err) {
        if (process.env.E2E_DEBUG) console.log(`  [waitFor eval error] ${label}: ${err instanceof Error ? err.message.split('\n')[0] : err}`)
      }
      await sleep(100)
    }
    throw new Error(`Timed out waiting for ${label}: ${expression}`)
  }

  async text(selector: string): Promise<string> {
    return this.eval<string>(`document.querySelector(${JSON.stringify(selector)})?.innerText ?? ''`)
  }

  async screenshot(name: string): Promise<void> {
    const res = await this.send('Page.captureScreenshot', { format: 'png' })
    const file = path.join(SHOTS, name)
    fs.writeFileSync(file, Buffer.from(res.data, 'base64'))
    console.log(`  screenshot: ${file}`)
  }

  async close(): Promise<void> {
    try {
      this.ws.close()
    } catch {
      // ignore
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

interface AppHandle {
  child: ChildProcess
  cdp: Cdp
  logs: () => string
  stop: () => Promise<void>
}

async function launchApp(opts: {
  dataDir: string
  port: number
  apiBase: string
  wsUrl: string
  display: string
}): Promise<AppHandle> {
  let out = ''
  const child = spawn(
    electronPath,
    ['--no-sandbox', '--disable-gpu', '--ozone-platform=x11', '--force-device-scale-factor=1', `--remote-debugging-port=${opts.port}`, '.'],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        DISPLAY: opts.display,
        EWELINK_DESK_DATA_DIR: opts.dataDir,
        EWELINK_API_BASE: opts.apiBase,
        EWELINK_WS_URL: opts.wsUrl,
        EWELINK_DISP_BASE: opts.apiBase,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  child.stdout?.on('data', (d) => (out += d.toString()))
  child.stderr?.on('data', (d) => (out += d.toString()))

  let target: { type: string; url: string; webSocketDebuggerUrl?: string } | undefined
  const start = Date.now()
  while (Date.now() - start < 15000) {
    try {
      const res = await fetch(`http://127.0.0.1:${opts.port}/json/list`)
      const list = (await res.json()) as Array<{ type: string; url: string; webSocketDebuggerUrl?: string }>
      target = list.find((t) => t.type === 'page' && t.url.includes('index.html') && !!t.webSocketDebuggerUrl)
      if (target) break
    } catch {
      // not ready
    }
    await sleep(200)
  }
  if (!target?.webSocketDebuggerUrl) {
    child.kill('SIGKILL')
    throw new Error(`App did not expose a page target (exit=${child.exitCode}, signal=${child.signalCode}).\n${out}`)
  }
  const ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`CDP socket open timeout.\n${out}`)), 8000)
    ws.once('open', () => {
      clearTimeout(t)
      resolve()
    })
    ws.once('error', (e) => {
      clearTimeout(t)
      reject(e)
    })
  })
  const cdp = new Cdp(ws)
  await cdp.send('Runtime.enable')
  await cdp.send('Page.enable')
  console.log(`  app launched (pid ${child.pid}, cdp port ${opts.port})`)
  return {
    child,
    cdp,
    logs: () => out,
    stop: async () => {
      await cdp.close()
      await sleep(300)
      if (!child.killed) {
        try {
          child.kill('SIGTERM')
        } catch {
          // ignore
        }
      }
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          try {
            child.kill('SIGKILL')
          } catch {
            // ignore
          }
          resolve()
        }, 2500)
        child.once('exit', () => {
          clearTimeout(t)
          resolve()
        })
      })
    },
  }
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(`ASSERTION FAILED: ${message}`)
}

const SET_INPUT_JS = `
(() => {
  window.__setInput = (selector, value) => {
    const el = document.querySelector(selector);
    if (!el) throw new Error('missing input ' + selector);
    const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(el, value);
    el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
    return true;
  };
  window.__clickText = (selector, text) => {
    const el = [...document.querySelectorAll(selector)].find(e => e.textContent.trim().includes(text));
    if (!el) throw new Error('missing element ' + selector + ' with text ' + text);
    el.click();
    return true;
  };
  return true;
})()
`

async function main(): Promise<void> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ewdesk-e2e-'))
  const cloud = new MockCloud({ devices: [{ ...DEVICE, params: { ...DEVICE.params } }] })
  await cloud.start()
  const plug = new MockPlug({ deviceid: DEVICE_ID, lanKey: DEVICE_KEY, state: 'off' })
  await plug.start(8081)
  console.log(`mock cloud on ${cloud.baseUrl}, mock plug on 127.0.0.1:${plug.port}`)

  let app: AppHandle | null = null
  let app2: AppHandle | null = null
  try {
    // ---------------------------------------------------------------- launch 1: full flow
    app = await launchApp({
      dataDir,
      port: 9333,
      apiBase: cloud.baseUrl,
      wsUrl: `ws://127.0.0.1:${cloud.port}/api/ws`,
      display: process.env.DISPLAY || ':1',
    })
    const cdp = app.cdp

    // 1. login screen
    await cdp.waitFor(`document.querySelector('.login-page')`, 'login screen')
    const loginText = await cdp.text('.login-page')
    assert(loginText.includes('eWeLink Desk'), 'login shows brand')
    assert(loginText.includes('Local first'), 'login explains local-first')
    assert(loginText.includes('Sign in'), 'login has sign-in action')
    await cdp.screenshot('01-login.png')
    console.log('✓ login screen rendered')

    // 2. sign in through the real form
    await cdp.eval(SET_INPUT_JS)
    await cdp.eval(`window.__setInput('input[name="email"]', 'me@example.com')`)
    await cdp.eval(`window.__setInput('input[name="password"]', 'secret')`)
    await cdp.eval(`document.querySelector('button.login-submit').click()`)
    await cdp.waitFor(`document.querySelector('.app-shell')`, 'dashboard after login')
    await cdp.waitFor(`document.querySelectorAll('.device-card').length === 1`, 'device card')
    await cdp.waitFor(`document.querySelector('.pill-cloud')?.textContent.includes('live')`, 'cloud websocket live')

    const card0 = await cdp.text('.device-card')
    assert(card0.includes('Living room plug'), 'device name shown')
    assert(card0.includes('SN-BK7238-S61-01'), 'model shown')
    assert(card0.includes('89.1'), 'power shown scaled from hundredths (8912 -> 89.1 W)')
    assert(card0.includes('230.0'), 'voltage shown scaled from hundredths (23000 -> 230.0 V)')
    assert(card0.includes('0.500'), 'current shown scaled from hundredths (50 -> 0.500 A)')
    assert(card0.includes('Cloud'), 'initially cloud badge')
    assert(/power-on state/i.test(card0), 'power-on state row shown')
    assert((await cdp.text('.poweron-current')).trim() === 'Off', 'current power-on state shown as Off')
    assert((await cdp.text('.poweron-delay-current')).trim() === 'Off', 'power-on delay shown as Off')
    assert(
      (await cdp.eval<string>(`document.querySelector('.delay-input').value`)) === '6',
      'stored delay width prefilled (6 s)',
    )
    assert(cloud.loginAttempts.length === 1 && cloud.loginAttempts[0].sigOk, 'login signed correctly')
    await cdp.screenshot('02-dashboard.png')
    console.log('✓ signed in, device loaded from cloud, realtime WS connected')

    // More button per device: expands a details panel led by the live current voltage
    assert(
      !(await cdp.eval<boolean>(`!!document.querySelector('.details-panel')`)),
      'details panel hidden initially',
    )
    assert((await cdp.text('.more-btn')).trim().startsWith('More'), 'More button shown')
    const cardHeightBefore = await cdp.eval<number>(
      `document.querySelector('.device-card').getBoundingClientRect().height`,
    )
    await cdp.eval(`document.querySelector('.more-btn').click()`)
    await cdp.waitFor(
      `!!document.querySelector('.details-panel') &&
       document.querySelector('.more-btn').getAttribute('aria-expanded') === 'true'`,
      'More details panel opened',
    )
    const voltageText = (await cdp.text('.voltage-value')).trim()
    assert(voltageText === '230.0', `details show current voltage 230.0 (got ${voltageText})`)
    const detailsText = await cdp.text('.details-panel')
    assert(/current voltage/i.test(detailsText), 'panel labels Current voltage')
    assert(detailsText.includes('0.500 A') && detailsText.includes('89.1 W'), 'panel shows current and power')
    assert(
      detailsText.includes('1002ffff01') &&
        detailsText.includes('SN-BK7238-S61-01') &&
        detailsText.includes('1.0.4') &&
        detailsText.includes('-39 dBm') &&
        detailsText.includes('Cloud') &&
        detailsText.includes('eWeLink cloud'),
      'panel shows connection and device info',
    )
    assert((await cdp.text('.more-btn')).trim().startsWith('Less'), 'button now shows Less')
    const cardHeightOpen = await cdp.eval<number>(
      `document.querySelector('.device-card').getBoundingClientRect().height`,
    )
    assert(cardHeightOpen > cardHeightBefore + 80, 'opening More grows only the card content')
    // the opened panel scrolls into view so current voltage is visible immediately
    await cdp.waitFor(
      `(() => { const r = document.querySelector('.details-panel')?.getBoundingClientRect(); return !!r && r.bottom <= window.innerHeight + 2 && r.top >= 0 })()`,
      'details panel scrolled into view',
    )
    await sleep(450)
    await cdp.screenshot('02b-more-details.png')
    await cdp.eval(`document.querySelector('.more-btn').click()`)
    await cdp.waitFor(
      `!document.querySelector('.details-panel') &&
       document.querySelector('.more-btn').getAttribute('aria-expanded') === 'false'`,
      'More details panel closed',
    )
    const cardHeightAfter = await cdp.eval<number>(
      `document.querySelector('.device-card').getBoundingClientRect().height`,
    )
    assert(
      Math.abs(cardHeightAfter - cardHeightBefore) <= 2,
      `collapsed card returns to its content height (${cardHeightBefore} -> ${cardHeightAfter})`,
    )
    console.log('✓ More button expands live current voltage and device details, then collapses to original height')

    // Protection: per-device min/max power, voltage and current in a focused modal
    assert((await cdp.text('.protect-btn')).trim().startsWith('Protect'), 'Protect button shown')
    await cdp.eval(`document.querySelector('.protect-btn').click()`)
    await cdp.waitFor(`!!document.querySelector('.protect-modal')`, 'Protection modal opened')
    const pVal = (label: string) =>
      cdp.eval<string>(`document.querySelector('.protect-modal input[aria-label=${JSON.stringify(label)}]').value`)
    const pChk = (label: string) =>
      cdp.eval<boolean>(`document.querySelector('.protect-modal input[aria-label=${JSON.stringify('Enable ' + label)}]').checked`)
    assert((await pChk('min power')) === false && (await pVal('Min power (W)')) === '2', 'power min 2 W unchecked')
    assert((await pChk('max power')) === true && (await pVal('Max power (W)')) === '4000', 'power max 4000 W enabled')
    assert((await pChk('min voltage')) === false && (await pVal('Min voltage (V)')) === '165', 'voltage min 165 V unchecked')
    assert((await pChk('max voltage')) === true && (await pVal('Max voltage (V)')) === '277', 'voltage max 277 V enabled')
    assert((await pChk('min current')) === false && (await pVal('Min current (A)')) === '0.1', 'current min 0.1 A unchecked')
    assert((await pChk('max current')) === true && (await pVal('Max current (A)')) === '16', 'current max 16 A enabled')
    const protectText = await cdp.text('.protect-modal')
    assert(protectText.includes('Allowed 2–4000 W') && protectText.includes('Allowed 165–277 V') && protectText.includes('Allowed 0.1–16 A'), 'allowed ranges shown per type')
    assert(protectText.includes('89.1 W') && protectText.includes('230.0 V') && protectText.includes('0.500 A'), 'live readings shown in protection modal')

    // validation: enabling min voltage above the allowed range disables Save with an explanation
    await cdp.eval(`document.querySelector('.protect-modal input[aria-label="Enable min voltage"]').click()`)
    await cdp.eval(`window.__setInput('.protect-modal input[aria-label="Min voltage (V)"]', '280')`)
    await cdp.waitFor(
      `document.querySelector('.protect-modal .form-error')?.textContent.includes('Voltage min must be between 165 and 277 V') &&
       document.querySelector('.protect-save').disabled`,
      'protection range validation shown',
    )
    // fix values: min voltage 200 V enabled, max power 3500 W
    await cdp.eval(`window.__setInput('.protect-modal input[aria-label="Min voltage (V)"]', '200')`)
    await cdp.eval(`window.__setInput('.protect-modal input[aria-label="Max power (W)"]', '3500')`)
    await cdp.waitFor(`!document.querySelector('.protect-save').disabled`, 'protection save enabled')
    await sleep(300)
    await cdp.screenshot('02c-protection-modal.png')
    const beforeProtectSave = cloud.updates.length
    await cdp.eval(`document.querySelector('.protect-save').click()`)
    await cdp.waitFor(`!document.querySelector('.protect-modal')`, 'Protection modal closed after save')
    await cdp.waitFor(
      `[...document.querySelectorAll('.toast-text')].some(t => t.textContent.includes('Protection settings for Living room plug saved via eWeLink cloud (realtime).'))`,
      'protection saved toast',
    )
    const protUpdate = cloud.updates
      .slice(beforeProtectSave)
      .find((u) => u.via === 'ws' && Array.isArray((u.params as { overload?: unknown }).overload))
    assert(protUpdate, 'cloud WS received the overload protection update')
    const ov = (protUpdate!.params as { overload: Array<Record<string, any>> }).overload[0]
    assert(
      ov.outlet === 0 &&
        ov.maxAP.en === 1 &&
        ov.maxAP.val === 350000 &&
        ov.minV.en === 1 &&
        ov.minV.val === 20000 &&
        ov.maxV.en === 1 &&
        ov.maxV.val === 27700 &&
        ov.maxC.en === 1 &&
        ov.maxC.val === 1600 &&
        ov.minAP.val === 200 &&
        ov.minC.val === 10,
      'overload payload has hundredths values and preserved limits',
    )
    const cloudOv = (cloud.devices[0].params as { overload: Array<Record<string, any>> }).overload[0]
    assert(cloudOv.maxAP.val === 350000 && cloudOv.minV.en === 1 && cloudOv.minV.val === 20000, 'mock cloud overload updated')

    // reopen and confirm the saved values are shown as the current settings
    await cdp.eval(`document.querySelector('.protect-btn').click()`)
    await cdp.waitFor(
      `!!document.querySelector('.protect-modal') &&
       document.querySelector('.protect-modal input[aria-label="Max power (W)"]').value === '3500' &&
       document.querySelector('.protect-modal input[aria-label="Enable min voltage"]').checked &&
       document.querySelector('.protect-modal input[aria-label="Min voltage (V)"]').value === '200'`,
      'reopened protection modal shows saved values',
    )
    await cdp.eval(
      `[...document.querySelectorAll('.protect-modal .modal-foot .btn')].find(b => b.textContent.includes('Cancel')).click()`,
    )
    await cdp.waitFor(`!document.querySelector('.protect-modal')`, 'protection modal cancelled')
    console.log('✓ Protect modal: per-device thresholds, enable toggles, validation and cloud save')

    // register LAN IP override via the settings UI
    await cdp.eval(`document.querySelector('button[aria-label="Settings"]').click()`)
    await cdp.waitFor(`document.querySelector('.modal')`, 'settings modal')
    await cdp.screenshot('03-settings.png')
    await cdp.eval(
      `window.__setInput('input[aria-label="LAN IP address for Living room plug"]', '127.0.0.1')`,
    )
    await cdp.eval(
      `document.querySelector('input[aria-label="LAN IP address for Living room plug"]').parentElement.querySelector('button').click()`,
    )
    await cdp.waitFor(
      `document.querySelector('input[aria-label="LAN IP address for Living room plug"]').parentElement.querySelector('button').textContent.includes('Saved')`,
      'IP override saved',
    )
    await cdp.eval(`window.__clickText('.modal-foot .btn', 'Done')`)
    await cdp.waitFor(`!document.querySelector('.modal')`, 'settings closed')
    console.log('✓ LAN IP override saved through settings UI')

    // 3. toggle ON: must go over LAN, not the cloud
    const cloudUpdatesBefore = cloud.updates.length
    await cdp.eval(`document.querySelector('.device-card .switch').click()`)
    await cdp.waitFor(
      `document.querySelector('.device-card').classList.contains('state-on') && document.querySelector('.device-card .badge-local')`,
      'local toggle on',
    )
    await cdp.waitFor(`document.querySelector('.device-card .foot-route')?.textContent.includes('via LAN')`, 'route label LAN')
    assert(plug.requests.length === 1, 'plug received exactly one local request')
    assert(
      plug.requests[0].endpoint === 'switches' && firstSwitch(plug.requests[0].params) === 'on',
      'plug received switches[0]=on over the encrypted LAN endpoint',
    )
    assert(plug.params.switch === 'on', 'plug state is on')
    assert(cloud.updates.length === cloudUpdatesBefore, 'cloud was NOT used for the local switch')
    assert((await cdp.text('.toast-stack')).includes('via LAN'), 'success toast mentions LAN')
    await sleep(400)
    await cdp.screenshot('04-local-on.png')
    console.log('✓ toggle ON went over LAN (cloud untouched)')

    // 3b. Power-on state: current value shown, changed over LAN first with cloud untouched
    const cloudBeforeStartup = cloud.updates.length
    plug.requests.length = 0
    await cdp.eval(`window.__clickText('.poweron-seg .segmented-btn', 'Last state')`)
    await cdp.waitFor(
      `document.querySelector('.poweron-current')?.textContent.includes('Last state') &&
       document.querySelector('.poweron-seg .segmented-active')?.textContent.includes('Last state') &&
       !document.querySelector('.poweron-seg .segmented-btn').disabled`,
      'power-on state changed locally to Last state',
    )
    assert(
      plug.requests.at(-1)?.endpoint === 'startups' && firstStartup(plug.requests.at(-1)!.params) === 'stay',
      'plug received encrypted configure[0].startup=stay over LAN',
    )
    assert(
      (plug.requests.at(-1)?.params as WithChannels).configure?.[0]?.width === 6000 &&
        (plug.requests.at(-1)?.params as WithChannels).configure?.[0]?.enableDelay === 0,
      'existing power-on delay fields were preserved',
    )
    assert(cloud.updates.length === cloudBeforeStartup, 'cloud was NOT used for the local power-on state change')
    assert(firstStartup(cloud.devices[0].params) === 'off', 'mock cloud still has the old startup value')
    assert((await cdp.text('.toast-stack')).includes('Last state via LAN'), 'toast mentions Last state via LAN')
    await sleep(400)
    await cdp.screenshot('04b-poweron-local.png')
    console.log('✓ power-on state read and changed over LAN (cloud untouched)')

    // 3c. Power-on delay: enable + set 45 s over LAN, preserving the startup mode
    const cloudBeforeDelay = cloud.updates.length
    plug.requests.length = 0
    await cdp.eval(`document.querySelector('.delay-enable input').click()`)
    await cdp.eval(`window.__setInput('.delay-input', '45')`)
    await cdp.waitFor(`!document.querySelector('.delay-save').disabled`, 'delay save button enabled')
    await cdp.eval(`document.querySelector('.delay-save').click()`)
    await cdp.waitFor(
      `document.querySelector('.poweron-delay-current')?.textContent.trim() === '45 s' &&
       document.querySelector('.poweron-delay')?.textContent.includes('45 s delay') &&
       document.querySelector('.delay-save').disabled &&
       !document.querySelector('.poweron-seg .segmented-btn').disabled`,
      'power-on delay 45 s applied locally',
    )
    const delayReq = plug.requests.at(-1)
    assert(delayReq?.endpoint === 'startups', 'delay change sent to /zeroconf/startups')
    const delayCfg = (delayReq?.params as WithChannels).configure?.[0]
    assert(
      delayCfg?.startup === 'stay' && delayCfg?.enableDelay === 1 && delayCfg?.width === 45000,
      'configure[0] has startup=stay preserved, enableDelay=1, width=45000',
    )
    assert(cloud.updates.length === cloudBeforeDelay, 'cloud was NOT used for the local delay change')
    const cloudDelayCfg = (cloud.devices[0].params as WithChannels).configure?.[0]
    assert(
      cloudDelayCfg?.enableDelay === 0 && cloudDelayCfg?.width === 6000,
      'mock cloud still has the old delay settings',
    )
    assert(
      (await cdp.text('.toast-stack')).includes('Power-on delay for Living room plug set to 45 s via LAN'),
      'toast mentions delay via LAN',
    )
    await sleep(400)
    await cdp.screenshot('04c-poweron-delay-local.png')
    console.log('✓ power-on delay read and changed over LAN (startup mode preserved, cloud untouched)')

    // 4. local failure -> cloud realtime fallback
    plug.fail = true
    await cdp.eval(`document.querySelector('.device-card .switch').click()`)
    await cdp.waitFor(
      `document.querySelector('.device-card').classList.contains('state-off') && document.querySelector('.device-card .badge-cloud')`,
      'cloud fallback toggle off',
    )
    await cdp.waitFor(
      `document.querySelector('.device-card .foot-route')?.textContent.includes('via cloud')`,
      'route label cloud',
    )
    const wsUpdate = cloud.updates.find((u) => u.via === 'ws' && firstSwitch(u.params) === 'off')
    assert(wsUpdate, 'cloud WS received the switches[0]=off command')
    assert(firstSwitch(cloud.devices[0].params) === 'off', 'cloud device state updated')

    // 4b. power-on state falls back to the cloud realtime path too
    await cdp.eval(`window.__clickText('.poweron-seg .segmented-btn', 'On')`)
    await cdp.waitFor(
      `document.querySelector('.poweron-current')?.textContent.trim() === 'On' &&
       !document.querySelector('.poweron-seg .segmented-btn').disabled`,
      'power-on state cloud fallback to On',
    )
    const startupWsUpdate = cloud.updates.find((u) => u.via === 'ws' && firstStartup(u.params) === 'on')
    assert(startupWsUpdate, 'cloud WS received configure[0].startup=on')
    const fallbackCfg = (startupWsUpdate?.params as WithChannels).configure?.[0]
    assert(
      fallbackCfg?.enableDelay === 1 && fallbackCfg?.width === 45000,
      'cloud fallback preserved the locally configured delay (enableDelay=1, width=45000)',
    )
    assert(firstStartup(cloud.devices[0].params) === 'on', 'cloud device startup updated')
    await cdp.waitFor(
      `document.querySelector('.poweron-delay-current')?.textContent.trim() === '45 s' &&
       document.querySelector('.poweron-delay')?.textContent.includes('45 s delay')`,
      'delay shown after cloud fallback',
    )
    await sleep(400)
    await cdp.screenshot('05-cloud-fallback.png')
    console.log('✓ local failure fell back to eWeLink cloud realtime (switch + power-on state)')

    // 5. remote access switch in settings
    await cdp.eval(`document.querySelector('button[aria-label="Settings"]').click()`)
    await cdp.waitFor(`document.querySelector('.modal')`, 'settings modal reopen')
    await cdp.eval(`document.querySelector('button[aria-label="Remote access via eWeLink cloud"]').click()`)
    await cdp.waitFor(`document.querySelector('.pill')?.parentElement?.textContent.includes('Local only')`, 'local-only pill')
    await cdp.eval(`document.querySelector('button[aria-label="Remote access via eWeLink cloud"]').click()`)
    await cdp.waitFor(
      `[...document.querySelectorAll('.pill')].some(p => /Cloud · (live|connected|connecting)/.test(p.textContent))`,
      'cloud pill restored',
    )
    await cdp.eval(`window.__clickText('.modal-foot .btn', 'Done')`)
    await cdp.waitFor(`!document.querySelector('.modal')`, 'settings closed again')
    console.log('✓ remote-access toggle updates connection state live')

    assert(cdp.exceptions.length === 0, `no uncaught renderer exceptions: ${cdp.exceptions.join('; ')}`)
    console.log('  renderer console errors:', cdp.consoleErrors.length ? cdp.consoleErrors : 'none')

    // persisted data on disk
    const config = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'))
    assert(config.auth?.email === 'me@example.com', 'auth persisted')
    assert(config.devices?.[0]?.deviceid === DEVICE_ID, 'device persisted')
    assert(config.devices?.[0]?.apikey === CLOUD_APIKEY, 'cloud apikey persisted')
    assert(config.devices?.[0]?.lanKey === DEVICE_KEY, 'per-device LAN key persisted')
    const persistedOv = config.devices?.[0]?.params?.overload?.[0]
    assert(persistedOv?.maxAP?.val === 350000 && persistedOv?.minV?.en === 1, 'protection settings persisted')
    assert(config.settings?.ipOverrides?.[DEVICE_ID] === '127.0.0.1', 'override persisted')
    assert(!JSON.stringify(config).includes('"secret"'), 'password not stored')
    console.log('✓ config persisted (account, device, local key, override; no password)')

    await app.stop()
    app = null
    await sleep(400)

    // ---------------------------------------------------------------- launch 2: offline, local-first
    plug.fail = false
    plug.requests.length = 0
    plug.params.switch = 'off'
    app2 = await launchApp({
      dataDir,
      port: 9334,
      apiBase: 'http://127.0.0.1:1',
      wsUrl: 'ws://127.0.0.1:1/api/ws',
      display: process.env.DISPLAY || ':1',
    })
    const cdp2 = app2.cdp
    await cdp2.waitFor(`document.querySelector('.app-shell')`, 'dashboard from cached session offline')
    await cdp2.eval(SET_INPUT_JS)
    await cdp2.waitFor(`document.querySelectorAll('.device-card').length === 1`, 'cached device card')
    await cdp2.waitFor(
      `[...document.querySelectorAll('.pill')].some(p => /Cloud · (offline|connecting)/.test(p.textContent))`,
      'cloud offline pill',
    )
    const cachedCard = await cdp2.text('.device-card')
    assert(cachedCard.includes('Living room plug'), 'cached device shown without cloud')
    assert(cachedCard.includes('89.1'), 'cached power shown without cloud')

    await cdp2.eval(`document.querySelector('.device-card .switch').click()`)
    await cdp2.waitFor(
      `document.querySelector('.device-card').classList.contains('state-on') && document.querySelector('.device-card .badge-local')`,
      'offline local toggle on',
    )
    await cdp2.waitFor(`document.querySelector('.device-card .foot-route')?.textContent.includes('via LAN')`, 'offline route LAN')
    assert(
      plug.requests.length === 1 &&
        plug.requests[0].endpoint === 'switches' &&
        firstSwitch(plug.requests[0].params) === 'on',
      'plug switched via LAN with switches[0]=on while cloud unreachable',
    )
    assert(plug.params.switch === 'on', 'plug is on while offline')
    assert((await cdp2.text('.poweron-current')).trim() === 'On', 'cached power-on state shown while offline')
    assert((await cdp2.text('.poweron-delay-current')).trim() === '45 s', 'cached delay 45 s shown while offline')
    assert(
      (await cdp2.eval<string>(`document.querySelector('.delay-input').value`)) === '45',
      'cached delay seconds prefilled',
    )

    // power-on state can still be changed over LAN with the cloud unreachable
    await cdp2.eval(`window.__clickText('.poweron-seg .segmented-btn', 'Off')`)
    await cdp2.waitFor(
      `document.querySelector('.poweron-current')?.textContent.trim() === 'Off' &&
       !document.querySelector('.poweron-seg .segmented-btn').disabled`,
      'offline power-on state change to Off',
    )
    assert(
      Number(plug.requests.length) === 2 &&
        plug.requests[1].endpoint === 'startups' &&
        firstStartup(plug.requests[1].params) === 'off' &&
        (plug.requests[1].params as WithChannels).configure?.[0]?.enableDelay === 1 &&
        (plug.requests[1].params as WithChannels).configure?.[0]?.width === 45000,
      'plug received configure[0].startup=off via LAN while offline, preserving delay 45 s',
    )
    assert(firstStartup(plug.params) === 'off', 'plug power-on state is off')

    // power-on delay can still be disabled over LAN while offline (width is kept)
    await cdp2.eval(`document.querySelector('.delay-enable input').click()`)
    await cdp2.waitFor(`!document.querySelector('.delay-save').disabled`, 'offline delay save enabled')
    await cdp2.eval(`document.querySelector('.delay-save').click()`)
    await cdp2.waitFor(
      `document.querySelector('.poweron-delay-current')?.textContent.trim() === 'Off' &&
       !document.querySelector('.poweron-delay') &&
       document.querySelector('.delay-save').disabled`,
      'offline delay disabled',
    )
    const disabledDelayReq = plug.requests.at(-1)
    const disabledDelayCfg = (disabledDelayReq?.params as WithChannels).configure?.[0]
    assert(
      Number(plug.requests.length) === 3 &&
        disabledDelayReq?.endpoint === 'startups' &&
        disabledDelayCfg?.startup === 'off' &&
        disabledDelayCfg?.enableDelay === 0 &&
        disabledDelayCfg?.width === 45000,
      'plug received configure[0] enableDelay=0 width=45000 while offline',
    )
    await sleep(400)
    await cdp2.screenshot('06-offline-local.png')
    assert(cdp2.exceptions.length === 0, `no uncaught exceptions on offline launch: ${cdp2.exceptions.join('; ')}`)
    console.log('✓ relaunch with cloud unreachable: cached device shown, switch + power-on state still work over LAN')

    await app2.stop()
    app2 = null

    console.log('\nALL END-TO-END CHECKS PASSED')
  } catch (err) {
    console.error('\nE2E FAILED:', err instanceof Error ? err.stack || err.message : err)
    if (app) console.error('--- app 1 logs ---\n' + app.logs().slice(-3000))
    if (app2) console.error('--- app 2 logs ---\n' + app2.logs().slice(-3000))
    process.exitCode = 1
  } finally {
    if (app) await app.stop()
    if (app2) await app2.stop()
    await plug.stop().catch(() => undefined)
    await cloud.stop().catch(() => undefined)
    try {
      const log = fs.readFileSync(path.join(dataDir, 'ewelink-desk.log'), 'utf8')
      console.log('--- app log tail ---\n' + log.split('\n').slice(-12).join('\n'))
    } catch {
      // no log file
    }
    if (!process.env.KEEP_E2E_DATA) fs.rmSync(dataDir, { recursive: true, force: true })
  }
}

void main()
