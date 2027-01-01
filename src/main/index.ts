import { app, BrowserWindow, ipcMain, net, safeStorage, shell } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { DeviceManager } from './ewelink/manager'
import { Store, type StoreCrypto } from './store'
import type { LoginInput, ProtectionLimits } from '../shared/types'

let mainWindow: BrowserWindow | null = null
let manager: DeviceManager | null = null
let store: Store | null = null
let quitting = false

function dataDir(): string {
  return process.env.EWELINK_DESK_DATA_DIR || app.getPath('userData')
}

function logToFile(message: string): void {
  try {
    const dir = dataDir()
    fs.mkdirSync(dir, { recursive: true })
    const line = `${new Date().toISOString()} ${message}\n`
    const file = path.join(dir, 'ewelink-desk.log')
    try {
      const stat = fs.statSync(file)
      if (stat.size > 512 * 1024) fs.renameSync(file, `${file}.1`)
    } catch {
      // no log file yet
    }
    fs.appendFileSync(file, line)
  } catch {
    // logging must never break the app
  }
}

function makeSafeStorage(): { available: boolean; crypto?: StoreCrypto } {
  try {
    if (!safeStorage.isEncryptionAvailable()) return { available: false }
    const backend = typeof safeStorage.getSelectedStorageBackend === 'function' ? safeStorage.getSelectedStorageBackend() : 'unknown'
    // On Linux without a keyring Electron falls back to plain "basic_text" obfuscation.
    if (backend === 'basic_text' || backend === 'unknown') return { available: false }
    return {
      available: true,
      crypto: {
        encrypt: (plain) => {
          try {
            return safeStorage.encryptString(plain).toString('base64')
          } catch {
            return undefined
          }
        },
        decrypt: (cipher) => {
          try {
            return safeStorage.decryptString(Buffer.from(cipher, 'base64'))
          } catch {
            return undefined
          }
        },
      },
    }
  } catch {
    return { available: false }
  }
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1220,
    height: 840,
    minWidth: 920,
    minHeight: 620,
    show: false,
    backgroundColor: '#0a0f14',
    title: 'eWeLink Desk',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  })

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show()
  })

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })

  mainWindow.webContents.on('will-navigate', (event, url) => {
    const devUrl = process.env.ELECTRON_RENDERER_URL
    const allowed = devUrl ? url.startsWith(devUrl) : url.startsWith('file://')
    if (!allowed) event.preventDefault()
  })

  const devUrl = process.env.ELECTRON_RENDERER_URL
  if (devUrl) {
    void mainWindow.loadURL(devUrl)
  } else {
    void mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'))
  }

  mainWindow.on('closed', () => {
    mainWindow = null
  })
}

function isLoginInput(value: unknown): value is LoginInput {
  if (!value || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  return (
    typeof v.email === 'string' &&
    typeof v.password === 'string' &&
    typeof v.countryCode === 'string' &&
    typeof v.region === 'string' &&
    ['auto', 'eu', 'us', 'as', 'cn'].includes(v.region) &&
    typeof v.rememberPassword === 'boolean'
  )
}

function registerIpc(): void {
  ipcMain.handle('state:get', () => manager!.getState())

  ipcMain.handle('auth:login', async (_event, input: unknown) => {
    if (!isLoginInput(input)) return { ok: false, error: 'Invalid sign-in details.' }
    const result = await manager!.login(input)
    logToFile(`login attempt for ${input.email}: ${result.ok ? 'ok' : `failed (${result.error})`}`)
    return result
  })

  ipcMain.handle('auth:logout', async () => {
    await manager!.logout()
    logToFile('signed out')
  })

  ipcMain.handle('device:setSwitch', async (_event, id: unknown, on: unknown) => {
    if (typeof id !== 'string' || !id || typeof on !== 'boolean') return false
    const result = await manager!.setSwitch(id, on)
    logToFile(`switch ${id} -> ${on ? 'on' : 'off'}: ${result ? 'sent' : 'failed'}`)
    return result
  })

  ipcMain.handle('device:setPowerOn', async (_event, id: unknown, value: unknown) => {
    if (typeof id !== 'string' || !id || typeof value !== 'string' || !['on', 'off', 'stay'].includes(value)) {
      return false
    }
    const result = await manager!.setPowerOn(id, value)
    logToFile(`power-on state ${id} -> ${value}: ${result ? 'sent' : 'failed'}`)
    return result
  })

  ipcMain.handle('device:setPowerOnDelay', async (_event, id: unknown, enabled: unknown, seconds: unknown) => {
    if (
      typeof id !== 'string' ||
      !id ||
      typeof enabled !== 'boolean' ||
      typeof seconds !== 'number' ||
      !Number.isFinite(seconds) ||
      seconds < 0.5 ||
      seconds > 3599.5
    ) {
      return false
    }
    const result = await manager!.setPowerOnDelay(id, enabled, seconds)
    logToFile(`power-on delay ${id} -> ${enabled ? `${seconds}s` : 'off'}: ${result ? 'sent' : 'failed'}`)
    return result
  })

  ipcMain.handle('device:setProtection', async (_event, id: unknown, limits: unknown) => {
    if (typeof id !== 'string' || !id || !limits || typeof limits !== 'object') return false
    const result = await manager!.setProtection(id, limits as ProtectionLimits)
    logToFile(`protection ${id}: ${result ? 'sent' : 'failed'}`)
    return result
  })

  ipcMain.handle('app:refresh', async () => {
    await manager!.refresh()
  })

  ipcMain.handle('settings:update', (_event, patch: unknown) => {
    if (!patch || typeof patch !== 'object') return manager!.getState().settings
    const p = patch as Record<string, unknown>
    const clean: { remoteFallback?: boolean; refreshIntervalSec?: number } = {}
    if (typeof p.remoteFallback === 'boolean') clean.remoteFallback = p.remoteFallback
    if (typeof p.refreshIntervalSec === 'number') clean.refreshIntervalSec = p.refreshIntervalSec
    const settings = manager!.updateSettings(clean)
    logToFile(`settings updated: remoteFallback=${settings.remoteFallback} refresh=${settings.refreshIntervalSec}s`)
    return settings
  })

  ipcMain.handle('settings:setIpOverride', (_event, id: unknown, ip: unknown) => {
    if (typeof id !== 'string' || !id || typeof ip !== 'string') return { ok: false, error: 'Invalid device or address.' }
    try {
      manager!.setIpOverride(id, ip)
      return { ok: true }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Invalid address.' }
    }
  })
}

async function bootstrap(): Promise<void> {
  const dir = dataDir()
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const secure = makeSafeStorage()
  store = new Store(path.join(dir, 'config.json'), secure.crypto)
  const fetchImpl = (url: string, init?: Record<string, unknown>) =>
    net.fetch(url, init as Parameters<typeof net.fetch>[1])

  manager = new DeviceManager({
    store,
    fetchImpl,
    apiBase: process.env.EWELINK_API_BASE || undefined,
    dispBase: process.env.EWELINK_DISP_BASE || undefined,
    wsUrlOverride: process.env.EWELINK_WS_URL || undefined,
    safeStorageAvailable: secure.available,
    version: app.getVersion(),
    platform: process.platform,
  })

  manager.on('state', (state) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('state', state)
    }
  })
  manager.on('toast', (toast) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('toast', toast)
    }
  })
  manager.on('error', (err: Error) => logToFile(`manager error: ${err.message}`))

  registerIpc()
  createWindow()
  try {
    await manager.init()
  } catch (err) {
    logToFile(`init error: ${err instanceof Error ? err.message : String(err)}`)
  }
  logToFile('app started')
}

const gotLock = app.requestSingleInstanceLock()
if (!gotLock && !process.env.EWELINK_DESK_DATA_DIR) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
  })

  app.whenReady().then(bootstrap).catch((err) => {
    logToFile(`fatal: ${err instanceof Error ? err.stack || err.message : String(err)}`)
    app.exit(1)
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  app.on('before-quit', (event) => {
    if (quitting || !manager) return
    event.preventDefault()
    quitting = true
    void manager
      .shutdown()
      .catch(() => undefined)
      .finally(() => {
        store?.saveNow()
        logToFile('app quit')
        app.exit(0)
      })
  })
}
