import type { AppState } from '../../../shared/types'
import { clockTime, formatPower, refreshLabel, cloudLabel } from '../format'
import { BoltLogo, CloudIcon, GearIcon, RefreshIcon, WifiIcon } from '../icons'
import { DeviceCard } from './DeviceCard'

interface Props {
  state: AppState
  now: number
  busyRefresh: boolean
  onToggle: (id: string, on: boolean) => void
  onSetPowerOn: (id: string, value: 'on' | 'off' | 'stay') => void
  onSetPowerOnDelay: (id: string, enabled: boolean, seconds: number) => void
  onOpenProtection: (id: string) => void
  onRefresh: () => void
  onOpenSettings: () => void
  onReauth: () => void
}

export function Dashboard({
  state,
  now,
  busyRefresh,
  onToggle,
  onSetPowerOn,
  onSetPowerOnDelay,
  onOpenProtection,
  onRefresh,
  onOpenSettings,
  onReauth,
}: Props) {
  const { devices, connection, settings, auth } = state
  const onCount = devices.filter((d) => d.state === 'on').length
  const onlineCount = devices.filter((d) => d.online).length
  const localCount = devices.filter((d) => d.lanReachable).length
  const cloud = connection.cloud
  const lan = connection.lan
  const expired = cloud.state === 'expired'

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden>
            <BoltLogo size={20} />
          </span>
          <div>
            <div className="brand-name">eWeLink Desk</div>
            <div className="brand-sub">{auth.email || 'Local control'}</div>
          </div>
        </div>

        <div className="topbar-right">
          <div className="pills" role="status" aria-live="polite">
            <span
              className={`pill ${lan.found > 0 ? 'pill-local' : 'pill-neutral'}`}
              title={`${lan.found} eWeLink device${lan.found === 1 ? '' : 's'} announced on your local network`}
            >
              <WifiIcon size={14} />
              LAN · {lan.found}
            </span>
            <span className={`pill pill-${cloudPillClass(cloud.state)}`} title={cloudPillHint(state)}>
              <CloudIcon size={14} />
              {cloudLabel(cloud.state, cloud.ws)}
            </span>
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={onRefresh}
            disabled={busyRefresh}
            aria-label="Refresh devices"
            title="Refresh: query LAN beacons and sync with eWeLink"
          >
            <RefreshIcon size={17} className={busyRefresh ? 'spin' : undefined} />
          </button>
          <button type="button" className="icon-btn" onClick={onOpenSettings} aria-label="Settings" title="Settings">
            <GearIcon size={17} />
          </button>
        </div>
      </header>

      <main className="content">
        {expired && (
          <div className="banner banner-warn" role="alert">
            <div>
              <strong>eWeLink session expired.</strong> Local control keeps working. Sign in again to restore remote
              access and refresh your device keys.
            </div>
            <button type="button" className="btn btn-small btn-warn" onClick={onReauth}>
              Sign in again
            </button>
          </div>
        )}

        <section className="summary" aria-label="Overview">
          <div className="summary-power">
            <span className="summary-label">Current power usage</span>
            <div className="summary-value-line">
              <span className="summary-value">{formatPower(state.totalPower)}</span>
              <span className="summary-unit">W</span>
            </div>
            <span className="summary-sub">
              across {onlineCount} online plug{onlineCount === 1 ? '' : 's'} · refresh every {settings.refreshIntervalSec}s
            </span>
          </div>

          <div className="summary-stats">
            <div className="stat">
              <span className="stat-label">Switched on</span>
              <span className="stat-value">
                {onCount}
                <small> / {devices.length}</small>
              </span>
            </div>
            <div className="stat">
              <span className="stat-label">Online</span>
              <span className="stat-value">
                {onlineCount}
                <small> / {devices.length}</small>
              </span>
            </div>
            <div className="stat">
              <span className="stat-label">On LAN</span>
              <span className="stat-value">
                {localCount}
                <small> / {devices.length}</small>
              </span>
            </div>
            <div className="stat">
              <span className="stat-label">Last cloud sync</span>
              <span className="stat-value stat-value-sm">{cloud.lastSyncAt ? clockTime(cloud.lastSyncAt) : '—'}</span>
            </div>
          </div>
        </section>

        <section className="devices-section" aria-label="Devices">
          <div className="section-head">
            <h2>Your plugs</h2>
            <span className="section-hint">
              {settings.remoteFallback
                ? 'Commands go straight to each plug on your Wi-Fi; the eWeLink cloud is used only when a plug is not reachable locally.'
                : 'Remote access is off: commands only use your local network.'}
            </span>
          </div>

          {devices.length === 0 ? (
            <div className="empty-state">
              <div className="empty-icon" aria-hidden>
                <WifiIcon size={22} />
              </div>
              <h3>No plugs loaded yet</h3>
              <p>
                {lan.found > 0
                  ? `Your network shows ${lan.found} eWeLink device${lan.found === 1 ? '' : 's'}, but none match this account yet.`
                  : 'Sign in with your eWeLink account to load your plugs and their local keys.'}
              </p>
              <div className="empty-actions">
                <button type="button" className="btn btn-secondary" onClick={onRefresh} disabled={busyRefresh}>
                  {busyRefresh ? 'Refreshing…' : 'Refresh'}
                </button>
                <button type="button" className="btn btn-ghost" onClick={onOpenSettings}>
                  Open settings
                </button>
              </div>
            </div>
          ) : (
            <div className="device-grid">
              {devices.map((device) => (
                <DeviceCard
                  key={device.id}
                  device={device}
                  history={state.history[device.id] ?? []}
                  now={now}
                  cloudEnabled={connection.cloud.enabled}
                  onToggle={onToggle}
                  onSetPowerOn={onSetPowerOn}
                  onSetPowerOnDelay={onSetPowerOnDelay}
                  onOpenProtection={onOpenProtection}
                />
              ))}
            </div>
          )}
        </section>

        <footer className="app-footer">
          <span>eWeLink Desk v{state.version}</span>
          <span>
            Local-first control · Region: {auth.region ? auth.region.toUpperCase() : '—'} ·{' '}
            {cloud.state === 'local-only' ? 'Cloud remote off or signed out' : refreshLabel(settings.refreshIntervalSec)}
          </span>
        </footer>
      </main>
    </div>
  )
}

function cloudPillClass(state: AppState['connection']['cloud']['state']): string {
  switch (state) {
    case 'connected':
      return 'cloud'
    case 'connecting':
      return 'connecting'
    case 'offline':
      return 'offline'
    case 'expired':
      return 'expired'
    default:
      return 'neutral'
  }
}

function cloudPillHint(state: AppState): string {
  const c = state.connection.cloud
  if (c.state === 'expired') return 'Your eWeLink session expired — sign in again for remote access'
  if (c.state === 'local-only') {
    return state.settings.remoteFallback ? 'Signed out: local control only' : 'Remote access is turned off in Settings'
  }
  if (c.state === 'connected') return `Realtime connection to eWeLink cloud${c.region ? ` (${c.region.toUpperCase()})` : ''}`
  if (c.error) return c.error
  return 'Connecting to eWeLink cloud…'
}
