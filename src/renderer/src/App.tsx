import { useCallback, useEffect, useRef, useState } from 'react'
import type { AppState, LoginInput, LoginResult, ProtectionLimits } from '../../shared/types'
import { Dashboard } from './components/Dashboard'
import { LoginScreen } from './components/LoginScreen'
import { ProtectionDialog } from './components/ProtectionDialog'
import { SettingsDialog } from './components/SettingsDialog'
import { Toasts, type ToastItem } from './components/Toasts'
import { BoltLogo } from './icons'

export default function App() {
  const [state, setState] = useState<AppState | null>(null)
  const [bridgeMissing, setBridgeMissing] = useState(false)
  const [toasts, setToasts] = useState<ToastItem[]>([])
  const [reauth, setReauth] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [protectDeviceId, setProtectDeviceId] = useState<string | null>(null)
  const [busyRefresh, setBusyRefresh] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const toastKey = useRef(0)

  const pushToast = useCallback((kind: ToastItem['kind'], message: string) => {
    const key = ++toastKey.current
    setToasts((prev) => [...prev.slice(-3), { key, kind, message }])
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.key !== key))
    }, 5000)
  }, [])

  const dismissToast = useCallback((key: number) => {
    setToasts((prev) => prev.filter((t) => t.key !== key))
  }, [])

  useEffect(() => {
    const api = window.ewelink
    if (!api) {
      setBridgeMissing(true)
      return
    }
    let alive = true
    api
      .getState()
      .then((s) => {
        if (alive) setState(s)
      })
      .catch(() => undefined)
    const offState = api.onState((s) => setState(s))
    const offToast = api.onToast((t) => pushToast(t.kind, t.message))
    return () => {
      alive = false
      offState()
      offToast()
    }
  }, [pushToast])

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [])

  const loggedIn = state?.auth.loggedIn ?? false
  useEffect(() => {
    if (!loggedIn) {
      setReauth(false)
      setSettingsOpen(false)
      setProtectDeviceId(null)
    }
  }, [loggedIn])

  const handleLogin = useCallback(async (input: LoginInput): Promise<LoginResult> => {
    const api = window.ewelink
    if (!api) return { ok: false, error: 'Desktop bridge unavailable.' }
    return api.login(input)
  }, [])

  const handleToggle = useCallback((id: string, on: boolean) => {
    const api = window.ewelink
    if (!api) return
    void api.setSwitch(id, on)
  }, [])

  const handleSetPowerOn = useCallback((id: string, value: 'on' | 'off' | 'stay') => {
    const api = window.ewelink
    if (!api) return
    void api.setPowerOn(id, value)
  }, [])

  const handleSetPowerOnDelay = useCallback((id: string, enabled: boolean, seconds: number) => {
    const api = window.ewelink
    if (!api) return
    void api.setPowerOnDelay(id, enabled, seconds)
  }, [])

  const handleRefresh = useCallback(async () => {
    const api = window.ewelink
    if (!api || busyRefresh) return
    setBusyRefresh(true)
    try {
      await api.refresh()
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : 'Refresh failed.')
    } finally {
      setBusyRefresh(false)
    }
  }, [busyRefresh, pushToast])

  const handleUpdateSettings = useCallback(
    async (patch: { remoteFallback?: boolean; refreshIntervalSec?: number }) => {
      const api = window.ewelink
      if (!api) return
      try {
        await api.updateSettings(patch)
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : 'Could not update settings.')
      }
    },
    [pushToast],
  )

  const handleSetIpOverride = useCallback(async (id: string, ip: string) => {
    const api = window.ewelink
    if (!api) return { ok: false, error: 'Desktop bridge unavailable.' }
    return api.setIpOverride(id, ip)
  }, [])

  const handleSaveProtection = useCallback(
    async (id: string, limits: ProtectionLimits): Promise<boolean> => {
      const api = window.ewelink
      if (!api) return false
      try {
        const ok = await api.setProtection(id, limits)
        if (ok) setProtectDeviceId(null)
        return ok
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : 'Could not save protection settings.')
        return false
      }
    },
    [pushToast],
  )

  const handleLogout = useCallback(async () => {
    const api = window.ewelink
    if (!api) return
    await api.logout()
    setSettingsOpen(false)
  }, [])

  if (bridgeMissing) {
    return (
      <div className="splash">
        <div className="splash-card">
          <h1>Desktop bridge unavailable</h1>
          <p>This page must be opened inside the eWeLink Desk desktop app.</p>
        </div>
      </div>
    )
  }

  if (!state) {
    return (
      <div className="splash">
        <div className="splash-inner">
          <span className="brand-mark brand-mark-lg">
            <BoltLogo size={28} />
          </span>
          <div className="splash-title">eWeLink Desk</div>
          <div className="splash-sub">
            <span className="spinner" aria-hidden /> Starting local network discovery…
          </div>
        </div>
      </div>
    )
  }

  const showLogin = !state.auth.loggedIn || reauth

  return (
    <>
      {showLogin ? (
        <LoginScreen
          defaultEmail={state.auth.email}
          defaultCountryCode={state.auth.countryCode}
          defaultRegion={state.auth.region as 'eu' | 'us' | 'as' | 'cn' | undefined}
          canRememberPassword={state.auth.canRememberPassword}
          reauth={state.auth.loggedIn}
          onLogin={handleLogin}
          onSuccess={() => {
            setReauth(false)
            setSettingsOpen(false)
          }}
          onCancel={state.auth.loggedIn ? () => setReauth(false) : undefined}
        />
      ) : (
        <Dashboard
          state={state}
          now={now}
          busyRefresh={busyRefresh}
          onToggle={handleToggle}
          onSetPowerOn={handleSetPowerOn}
          onSetPowerOnDelay={handleSetPowerOnDelay}
          onOpenProtection={(id) => setProtectDeviceId(id)}
          onRefresh={() => void handleRefresh()}
          onOpenSettings={() => setSettingsOpen(true)}
          onReauth={() => setReauth(true)}
        />
      )}

      {(() => {
        if (showLogin || !protectDeviceId) return null
        const device = state.devices.find((d) => d.id === protectDeviceId)
        if (!device || !device.protection) return null
        return (
          <ProtectionDialog
            key={device.id}
            device={device}
            canEdit={state.connection.cloud.enabled}
            onSave={(limits) => handleSaveProtection(device.id, limits)}
            onClose={() => setProtectDeviceId(null)}
          />
        )
      })()}

      {settingsOpen && !showLogin && (
        <SettingsDialog
          state={state}
          onClose={() => setSettingsOpen(false)}
          onUpdateSettings={handleUpdateSettings}
          onSetIpOverride={handleSetIpOverride}
          onLogout={() => void handleLogout()}
        />
      )}

      <Toasts items={toasts} onDismiss={dismissToast} />
    </>
  )
}
