import { useEffect, useState } from 'react'
import type { AppState } from '../../../shared/types'
import { XIcon } from '../icons'

interface Props {
  state: AppState
  onClose: () => void
  onUpdateSettings: (patch: { remoteFallback?: boolean; refreshIntervalSec?: number }) => Promise<void>
  onSetIpOverride: (id: string, ip: string) => Promise<{ ok: boolean; error?: string }>
  onLogout: () => void
}

const INTERVALS = [10, 15, 30, 60]

export function SettingsDialog({ state, onClose, onUpdateSettings, onSetIpOverride, onLogout }: Props) {
  const { settings, connection, auth, devices } = state
  const [ipDrafts, setIpDrafts] = useState<Record<string, string>>(() => ({ ...settings.ipOverrides }))
  const [ipErrors, setIpErrors] = useState<Record<string, string>>({})
  const [ipSaved, setIpSaved] = useState<Record<string, boolean>>({})
  const [saving, setSaving] = useState<string | null>(null)
  const [confirmLogout, setConfirmLogout] = useState(false)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  async function applyIp(id: string) {
    const value = (ipDrafts[id] ?? '').trim()
    setSaving(id)
    const result = await onSetIpOverride(id, value)
    setSaving(null)
    if (!result.ok) {
      setIpErrors((prev) => ({ ...prev, [id]: result.error || 'Invalid address.' }))
      setIpSaved((prev) => ({ ...prev, [id]: false }))
    } else {
      setIpErrors((prev) => {
        const { [id]: _drop, ...rest } = prev
        return rest
      })
      setIpSaved((prev) => ({ ...prev, [id]: true }))
      setTimeout(() => setIpSaved((prev) => ({ ...prev, [id]: false })), 1800)
    }
  }

  const hasSession = auth.loggedIn
  const intervalOptions = INTERVALS.includes(settings.refreshIntervalSec)
    ? INTERVALS
    : [...INTERVALS, settings.refreshIntervalSec].sort((a, b) => a - b)

  return (
    <div className="modal-overlay" role="presentation" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="settings-title">
        <header className="modal-head">
          <div>
            <h2 id="settings-title">Settings</h2>
            <p className="modal-sub">Connection priority, refresh timing and device addresses.</p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close settings">
            <XIcon size={18} />
          </button>
        </header>

        <div className="modal-body">
          <section className="setting-group">
            <div className="setting-row">
              <div className="setting-text">
                <strong>Remote access (eWeLink cloud fallback)</strong>
                <p>
                  When a plug is not reachable on your local network, send commands and read state through the eWeLink
                  cloud. Turn this off to stay strictly local.
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={settings.remoteFallback}
                aria-label="Remote access via eWeLink cloud"
                className={`switch ${settings.remoteFallback ? 'switch-on' : ''}`}
                onClick={() => void onUpdateSettings({ remoteFallback: !settings.remoteFallback })}
              >
                <span className="switch-knob" aria-hidden />
              </button>
            </div>
            <div className="setting-meta">
              <span className={`badge badge-${connection.cloud.state === 'connected' ? 'cloud' : connection.cloud.state === 'expired' ? 'offline' : 'neutral'}`}>
                <span className="badge-dot" aria-hidden />
                {connection.cloud.state === 'connected'
                  ? connection.cloud.ws
                    ? 'Cloud realtime connected'
                    : 'Cloud connected'
                  : connection.cloud.state === 'local-only'
                    ? 'Local only'
                    : connection.cloud.state === 'connecting'
                      ? 'Cloud connecting…'
                      : connection.cloud.state === 'expired'
                        ? 'Session expired'
                        : 'Cloud offline'}
              </span>
              {hasSession && (
                <span className="meta-text">
                  {auth.email} · region {(auth.region || '—').toUpperCase()} · {settings.remoteFallback ? 'cloud fallback on' : 'strictly local'}
                </span>
              )}
            </div>
          </section>

          <section className="setting-group">
            <div className="setting-row">
              <div className="setting-text">
                <strong>Power refresh interval</strong>
                <p>How often live readings are requested from devices (LAN beacons arrive continuously).</p>
              </div>
              <div className="segmented" role="group" aria-label="Refresh interval in seconds">
                {intervalOptions.map((sec) => (
                  <button
                    key={sec}
                    type="button"
                    className={`segmented-btn ${settings.refreshIntervalSec === sec ? 'segmented-active' : ''}`}
                    aria-pressed={settings.refreshIntervalSec === sec}
                    onClick={() => void onUpdateSettings({ refreshIntervalSec: sec })}
                  >
                    {sec}s
                  </button>
                ))}
              </div>
            </div>
          </section>

          <section className="setting-group">
            <div className="setting-text">
              <strong>Device LAN addresses</strong>
              <p>
                Plugs are discovered automatically via mDNS. Set an IPv4 address only if a plug is not being found —
                it will still be tried first for local control.
              </p>
            </div>
            <div className="ip-list">
              {devices.length === 0 && <p className="meta-text">No devices loaded yet.</p>}
              {devices.map((d) => (
                <div key={d.id} className="ip-row">
                  <div className="ip-device">
                    <span className="ip-name">{d.name}</span>
                    <span className="ip-state">
                      {d.lanReachable && d.lanIp ? `LAN ${d.lanIp}` : d.lanIp ? `last LAN ${d.lanIp}` : 'not seen on LAN'}
                    </span>
                  </div>
                  <div className="ip-controls">
                    <input
                      className={`input input-sm ${ipErrors[d.id] ? 'input-error' : ''}`}
                      type="text"
                      inputMode="decimal"
                      placeholder="auto"
                      aria-label={`LAN IP address for ${d.name}`}
                      value={ipDrafts[d.id] ?? ''}
                      onChange={(e) => setIpDrafts((prev) => ({ ...prev, [d.id]: e.target.value }))}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void applyIp(d.id)
                      }}
                    />
                    <button
                      type="button"
                      className="btn btn-small btn-secondary"
                      onClick={() => void applyIp(d.id)}
                      disabled={saving === d.id}
                    >
                      {saving === d.id ? 'Saving…' : ipSaved[d.id] ? 'Saved' : 'Set'}
                    </button>
                  </div>
                  {ipErrors[d.id] && (
                    <div className="ip-error" role="alert">
                      {ipErrors[d.id]}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </section>

          <section className="setting-group">
            <div className="setting-text">
              <strong>Local network</strong>
              <p>
                {connection.lan.found > 0
                  ? `${connection.lan.found} eWeLink device${connection.lan.found === 1 ? '' : 's'} visible on your LAN right now.`
                  : 'No eWeLink devices are visible on your LAN right now. Make sure this computer is on the same Wi-Fi as the plugs.'}
                {connection.lan.error ? ` (${connection.lan.error})` : ''}
              </p>
            </div>
          </section>

          {hasSession && (
            <section className="setting-group setting-danger">
              <div className="setting-row">
                <div className="setting-text">
                  <strong>Account</strong>
                  <p>
                    Signing out removes the saved session, device keys and local power history from this computer. You
                    can still sign in again at any time.
                  </p>
                </div>
                {!confirmLogout ? (
                  <button type="button" className="btn btn-secondary" onClick={() => setConfirmLogout(true)}>
                    Sign out…
                  </button>
                ) : (
                  <div className="confirm-row">
                    <button type="button" className="btn btn-ghost btn-small" onClick={() => setConfirmLogout(false)}>
                      Cancel
                    </button>
                    <button type="button" className="btn btn-danger btn-small" onClick={onLogout}>
                      Sign out &amp; remove keys
                    </button>
                  </div>
                )}
              </div>
            </section>
          )}
        </div>

        <footer className="modal-foot">
          <span className="meta-text">
            {auth.canRememberPassword
              ? auth.rememberPassword
                ? 'Password is stored in your OS keyring.'
                : 'Password is not stored; only the session token is kept.'
              : 'No OS keyring detected — password is not stored.'}
          </span>
          <button type="button" className="btn btn-primary" onClick={onClose}>
            Done
          </button>
        </footer>
      </div>
    </div>
  )
}
