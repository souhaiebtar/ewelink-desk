import { useEffect, useRef, useState } from 'react'
import type { DeviceView, PowerSample } from '../../../shared/types'
import { clockTime, formatCurrent, formatPower, formatVoltage, routeLabel, timeAgo } from '../format'
import { ChevronDownIcon, PlugIcon, ShieldIcon } from '../icons'
import { Sparkline } from './Sparkline'

interface Props {
  device: DeviceView
  history: PowerSample[]
  now: number
  cloudEnabled: boolean
  onToggle: (id: string, on: boolean) => void
  onSetPowerOn: (id: string, value: 'on' | 'off' | 'stay') => void
  onSetPowerOnDelay: (id: string, enabled: boolean, seconds: number) => void
  onOpenProtection: (id: string) => void
}

const POWER_ON_OPTIONS: Array<{ value: 'off' | 'stay' | 'on'; label: string }> = [
  { value: 'off', label: 'Off' },
  { value: 'stay', label: 'Last state' },
  { value: 'on', label: 'On' },
]

function powerOnLabel(value: string | null): string {
  if (!value) return 'Not reported'
  switch (value) {
    case 'on':
      return 'On'
    case 'off':
      return 'Off'
    case 'stay':
      return 'Last state'
    case 'invert':
      return 'Invert'
    case 'toggle':
      return 'Toggle'
    default:
      return value
  }
}

function formatDelaySeconds(seconds: number): string {
  if (seconds >= 3600) {
    const h = Math.floor(seconds / 3600)
    const m = Math.round((seconds - h * 3600) / 60)
    return m ? `${h} h ${m} min` : `${h} h`
  }
  if (seconds >= 60 && seconds % 60 === 0) return `${seconds / 60} min`
  return `${Number.isInteger(seconds) ? seconds : seconds.toFixed(1)} s`
}

function PowerOnRow({
  device,
  onSetPowerOn,
  onSetPowerOnDelay,
}: Pick<Props, 'device' | 'onSetPowerOn' | 'onSetPowerOnDelay'>) {
  const current = device.powerOnState
  const delay = device.powerOnDelaySec
  const delaySupported = device.powerOnDelaySupported
  const currentDelayEnabled = device.powerOnDelayEnabled
  const currentWidth =
    device.powerOnDelayWidthSec !== null && device.powerOnDelayWidthSec !== undefined && device.powerOnDelayWidthSec >= 0.5
      ? device.powerOnDelayWidthSec
      : (device.powerOnDelaySec ?? 30)

  const [draftDelayEnabled, setDraftDelayEnabled] = useState(currentDelayEnabled)
  const [draftDelaySeconds, setDraftDelaySeconds] = useState(String(currentWidth))

  useEffect(() => {
    // re-sync the editor when the device's reported settings change (fresh beacon/cloud update)
    setDraftDelayEnabled(currentDelayEnabled)
    setDraftDelaySeconds(String(currentWidth))
  }, [device.id, currentDelayEnabled, currentWidth])

  const parsedSeconds = Number(draftDelaySeconds)
  const validSeconds = Number.isFinite(parsedSeconds) && parsedSeconds >= 0.5 && parsedSeconds <= 3599.5
  const delayDirty = draftDelayEnabled !== currentDelayEnabled || Math.abs(parsedSeconds - currentWidth) > 0.001
  const canSaveDelay = !device.powerOnPending && validSeconds && delayDirty

  const saveDelay = () => {
    if (!canSaveDelay) return
    onSetPowerOnDelay(device.id, draftDelayEnabled, parsedSeconds)
  }

  return (
    <div
      className="poweron-row"
      title="What this plug does when mains power returns after an outage. Sent over LAN first, then eWeLink cloud."
    >
      <div className="poweron-head">
        <span className="poweron-label">Power-on state</span>
        <span className="poweron-status">
          {!device.powerOnPending && current && delay && delay > 0 && (
            <span className="poweron-delay">{formatDelaySeconds(delay)} delay</span>
          )}
          <span className={`poweron-current ${current ? '' : 'poweron-unknown'}`}>
            {device.powerOnPending ? 'Saving…' : powerOnLabel(current)}
          </span>
        </span>
      </div>
      <div className="segmented poweron-seg" role="group" aria-label={`Power-on state for ${device.name}`}>
        {POWER_ON_OPTIONS.map((opt) => (
          <button
            key={opt.value}
            type="button"
            className={`segmented-btn ${current === opt.value ? 'segmented-active' : ''}`}
            aria-pressed={current === opt.value}
            disabled={device.powerOnPending}
            title={`Set power-on state to ${opt.label}`}
            onClick={() => onSetPowerOn(device.id, opt.value)}
          >
            {opt.label}
          </button>
        ))}
      </div>

      {delaySupported && (
        <div className="poweron-delay-box">
          <div className="poweron-delay-head">
            <span className="poweron-delay-label">Delay before applying</span>
            <span className={`poweron-delay-current ${currentDelayEnabled ? '' : 'poweron-unknown'}`}>
              {currentDelayEnabled ? formatDelaySeconds(currentWidth) : 'Off'}
            </span>
          </div>
          <div className="poweron-delay-controls">
            <label className="delay-enable" title="Turn the power-on delay on or off">
              <input
                type="checkbox"
                checked={draftDelayEnabled}
                disabled={device.powerOnPending}
                onChange={(e) => setDraftDelayEnabled(e.target.checked)}
              />
              <span>Delay</span>
            </label>
            <input
              className="input input-sm delay-input"
              type="number"
              inputMode="decimal"
              min={0.5}
              max={3599.5}
              step={0.5}
              value={draftDelaySeconds}
              disabled={device.powerOnPending}
              onChange={(e) => setDraftDelaySeconds(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') saveDelay()
              }}
              aria-label={`Power-on delay in seconds for ${device.name}`}
            />
            <span className="delay-unit">s</span>
            <button
              type="button"
              className="btn btn-small btn-secondary delay-save"
              disabled={!canSaveDelay}
              onClick={saveDelay}
              title="Save power-on delay"
            >
              {device.powerOnPending ? 'Saving…' : 'Save'}
            </button>
          </div>
          {!validSeconds && (
            <div className="delay-error" role="alert">
              Enter 0.5–3599.5 seconds
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function DeviceDetails({ device, now }: { device: DeviceView; now: number }) {
  const voltageAvailable = device.hasPowerMeter && device.voltage !== null
  const sourceText =
    device.lanReachable && device.source === 'local'
      ? 'LAN beacon'
      : device.source === 'local'
        ? 'Local (cached)'
        : device.source === 'cloud'
          ? device.cloudOnline
            ? 'eWeLink cloud'
            : 'Cloud snapshot'
          : 'None yet'
  const connection = device.lanReachable
    ? device.lanIp
      ? `Local · ${device.lanIp}`
      : 'Local (LAN)'
    : device.online
      ? 'Cloud'
      : 'Offline'
  const powerOn = device.powerOnState
    ? `${powerOnLabel(device.powerOnState)}${
        device.powerOnDelaySec && device.powerOnDelaySec > 0
          ? ` · ${formatDelaySeconds(device.powerOnDelaySec)} delay`
          : ''
      }`
    : 'Not reported'
  const lastCmd = device.lastCommand
    ? `${device.lastCommand.ok ? 'via' : 'failed via'} ${routeLabel(device.lastCommand.route)} · ${clockTime(
        device.lastCommand.at,
      )}`
    : 'None yet'
  const voltageNote = voltageAvailable
    ? `Updated ${timeAgo(device.updatedAt, now)}${clockTime(device.updatedAt) ? ` · ${clockTime(device.updatedAt)}` : ''}`
    : device.hasPowerMeter
      ? 'No voltage reading yet'
      : 'Not reported by this device'

  return (
    <section
      className="details-panel"
      id={`device-details-${device.id}`}
      aria-label={`Details for ${device.name}`}
    >
      <div className="voltage-hero">
        <div>
          <span className="details-eyebrow">Current voltage</span>
          <div className="voltage-line">
            <span className="voltage-value">{voltageAvailable ? formatVoltage(device.voltage) : '—'}</span>
            {voltageAvailable && <span className="voltage-unit">V</span>}
          </div>
          <span className="details-sub">{voltageNote}</span>
        </div>
        <div className="voltage-side">
          <div className="voltage-side-item">
            <span className="details-label">Current</span>
            <strong>{device.hasPowerMeter ? `${formatCurrent(device.current)} A` : '—'}</strong>
          </div>
          <div className="voltage-side-item">
            <span className="details-label">Power</span>
            <strong>{device.hasPowerMeter ? `${formatPower(device.power)} W` : '—'}</strong>
          </div>
        </div>
      </div>

      <dl className="details-grid">
        <div className="detail-item">
          <dt>Connection</dt>
          <dd>{connection}</dd>
        </div>
        <div className="detail-item">
          <dt>Values from</dt>
          <dd>{sourceText}</dd>
        </div>
        <div className="detail-item">
          <dt>Cloud online</dt>
          <dd>{device.cloudKnown ? (device.cloudOnline ? 'Yes' : 'No') : 'Unknown'}</dd>
        </div>
        <div className="detail-item">
          <dt>LAN IP</dt>
          <dd className="mono">{device.lanIp ?? 'Not known yet'}</dd>
        </div>
        <div className="detail-item">
          <dt>Device ID</dt>
          <dd className="mono">{device.id}</dd>
        </div>
        <div className="detail-item">
          <dt>Model</dt>
          <dd>{device.model}</dd>
        </div>
        <div className="detail-item">
          <dt>UIID</dt>
          <dd className="mono">{device.uiid ?? '—'}</dd>
        </div>
        <div className="detail-item">
          <dt>Firmware</dt>
          <dd className="mono">{device.firmware ?? '—'}</dd>
        </div>
        <div className="detail-item">
          <dt>Wi-Fi signal</dt>
          <dd className="mono">{device.rssi !== null ? `${device.rssi} dBm` : '—'}</dd>
        </div>
        <div className="detail-item">
          <dt>Power-on state</dt>
          <dd>{powerOn}</dd>
        </div>
        <div className="detail-item detail-span">
          <dt>Last command</dt>
          <dd>{lastCmd}</dd>
        </div>
      </dl>
    </section>
  )
}

function historyWindowLabel(history: PowerSample[]): string {
  if (history.length < 2) return 'live'
  const minutes = Math.round((history[history.length - 1].t - history[0].t) / 60000)
  if (minutes >= 60) {
    const h = Math.floor(minutes / 60)
    const m = minutes % 60
    return `last ${h}h${m ? ` ${m}m` : ''}`
  }
  return `last ${Math.max(1, minutes)} min`
}

export function DeviceCard({
  device,
  history,
  now,
  cloudEnabled,
  onToggle,
  onSetPowerOn,
  onSetPowerOnDelay,
  onOpenProtection,
}: Props) {
  const checked = device.state === 'on'
  const badge = device.lanReachable
    ? {
        label: 'Local',
        cls: 'local',
        hint: `Reachable on your LAN${device.lanIp ? ` · ${device.lanIp}` : ''}${device.source === 'local' ? ' · values from LAN' : ''}`,
      }
    : device.online
      ? {
          label: 'Cloud',
          cls: 'cloud',
          hint: `Reachable through eWeLink cloud${device.source === 'cloud' ? ' · values from cloud' : ''}`,
        }
      : { label: 'Offline', cls: 'offline', hint: 'Not reachable on the LAN or through eWeLink cloud right now' }

  const peak = history.length > 0 ? Math.max(...history.map((s) => s.p)) : null
  const offline = !device.online
  const [detailsOpen, setDetailsOpen] = useState(false)
  const detailsRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (detailsOpen) {
      // make sure the freshly opened "More" panel (current voltage) is visible in the viewport
      detailsRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    }
  }, [detailsOpen])

  return (
    <article
      className={`device-card state-${device.state} ${offline ? 'is-offline' : ''}`}
      data-device-id={device.id}
      aria-label={device.name}
    >
      <header className="device-head">
        <div className="device-title">
          <span className="device-icon" aria-hidden>
            <PlugIcon size={17} />
          </span>
          <div className="device-names">
            <h3 className="device-name" title={device.name}>
              {device.name}
            </h3>
            <span className="device-model">
              {device.model}
              {device.uiid ? ` · UIID ${device.uiid}` : ''}
            </span>
          </div>
        </div>
        <div className="device-head-right">
          <span className={`badge badge-${badge.cls}`} title={badge.hint}>
            <span className="badge-dot" aria-hidden />
            {badge.label}
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={checked}
            aria-label={`Turn ${device.name} ${checked ? 'off' : 'on'}`}
            className={`switch ${checked ? 'switch-on' : ''} ${device.pending ? 'switch-pending' : ''}`}
            disabled={device.pending}
            title={device.pending ? 'Switching…' : checked ? 'Turn off' : 'Turn on'}
            onClick={() => onToggle(device.id, !checked)}
          >
            {device.pending ? (
              <span className="spinner spinner-dark" aria-hidden />
            ) : (
              <span className="switch-knob" aria-hidden />
            )}
          </button>
        </div>
      </header>

      <div className="device-body">
        {device.hasPowerMeter ? (
          <>
            <div className="power-line">
              <span className={`power-value ${checked ? '' : 'power-idle'}`}>{formatPower(device.power)}</span>
              <span className="power-unit">W</span>
              <span className={`state-word ${checked ? 'state-on' : ''}`}>
                {device.state === 'on' ? 'On' : device.state === 'off' ? 'Off' : 'State unknown'}
              </span>
            </div>
            <div className="metric-row">
              <div className="metric">
                <span className="metric-label">Voltage</span>
                <span className="metric-value">
                  {formatVoltage(device.voltage)} <small>V</small>
                </span>
              </div>
              <div className="metric">
                <span className="metric-label">Current</span>
                <span className="metric-value">
                  {formatCurrent(device.current)} <small>A</small>
                </span>
              </div>
              <div className="metric">
                <span className="metric-label">Peak</span>
                <span className="metric-value">
                  {peak !== null ? formatPower(peak) : '—'} <small>W</small>
                </span>
              </div>
            </div>
            <PowerOnRow device={device} onSetPowerOn={onSetPowerOn} onSetPowerOnDelay={onSetPowerOnDelay} />
            <div className="spark-wrap">
              <div className="spark-head">
                <span>Power history</span>
                <span className="spark-window">{historyWindowLabel(history)}</span>
              </div>
              <Sparkline samples={history} />
            </div>
          </>
        ) : (
          <>
            <div className="no-meter">
              <span className={`state-word ${checked ? 'state-on' : ''}`}>
                {device.state === 'on' ? 'On' : device.state === 'off' ? 'Off' : 'State unknown'}
              </span>
              <p>This device does not report power, voltage or current.</p>
            </div>
            <PowerOnRow device={device} onSetPowerOn={onSetPowerOn} onSetPowerOnDelay={onSetPowerOnDelay} />
          </>
        )}
      </div>

      <footer className="device-foot">
        <span className="foot-updated" title={device.lanIp ? `LAN address ${device.lanIp}` : undefined}>
          {device.pending
            ? 'Switching…'
            : device.updatedAt
              ? `Updated ${timeAgo(device.updatedAt, now)}`
              : 'No readings yet'}
        </span>
        <span className="foot-right">
          {device.lastCommand && (
            <span
              className={`foot-route ${device.lastCommand.ok ? 'route-ok' : 'route-fail'}`}
              title={`${clockTime(device.lastCommand.at)} · ${device.lastCommand.ok ? 'sent via' : 'failed via'} ${routeLabel(
                device.lastCommand.route,
              )}${device.lastCommand.message ? ` · ${device.lastCommand.message}` : ''}`}
            >
              {device.lastCommand.ok ? `via ${routeLabel(device.lastCommand.route)}` : 'last command failed'}
            </span>
          )}
          {device.protection && (
            <button
              type="button"
              className="protect-btn"
              onClick={() => onOpenProtection(device.id)}
              title="Overload protection: min/max power, voltage and current"
            >
              <ShieldIcon size={13} />
              Protect
            </button>
          )}
          <button
            type="button"
            className={`more-btn ${detailsOpen ? 'more-open' : ''}`}
            aria-expanded={detailsOpen}
            aria-controls={`device-details-${device.id}`}
            onClick={() => setDetailsOpen((v) => !v)}
            title={detailsOpen ? 'Hide device details' : 'Show current voltage and device details'}
          >
            {detailsOpen ? 'Less' : 'More'}
            <ChevronDownIcon size={14} />
          </button>
        </span>
      </footer>

      {detailsOpen && (
        <div ref={detailsRef}>
          <DeviceDetails device={device} now={now} />
        </div>
      )}

      {device.error && (
        <div className="device-error" role="alert">
          {device.error}
        </div>
      )}
    </article>
  )
}
