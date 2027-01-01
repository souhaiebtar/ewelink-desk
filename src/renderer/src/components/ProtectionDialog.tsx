import { useEffect, useState } from 'react'
import type { DeviceView, ProtectionLimit, ProtectionLimits, ProtectionRanges } from '../../../shared/types'
import { formatCurrent, formatPower, formatVoltage } from '../format'
import { ShieldIcon, XIcon } from '../icons'

interface Props {
  device: DeviceView
  canEdit: boolean
  onSave: (limits: ProtectionLimits) => Promise<boolean>
  onClose: () => void
}

interface LimitDraft {
  enabled: boolean
  value: string
}

type LimitKey = 'power' | 'voltage' | 'current'

type Draft = Record<LimitKey, { min: LimitDraft; max: LimitDraft }>

const ROWS: Array<{ key: LimitKey; title: string; unit: string; step: string }> = [
  { key: 'power', title: 'Power', unit: 'W', step: '1' },
  { key: 'voltage', title: 'Voltage', unit: 'V', step: '0.1' },
  { key: 'current', title: 'Current', unit: 'A', step: '0.01' },
]

function fmtNum(n: number): string {
  return String(Number(n.toFixed(2)))
}

function toDraft(limits: ProtectionLimits): Draft {
  const one = (l: ProtectionLimit): LimitDraft => ({ enabled: l.enabled, value: fmtNum(l.value) })
  return {
    power: { min: one(limits.power.min), max: one(limits.power.max) },
    voltage: { min: one(limits.voltage.min), max: one(limits.voltage.max) },
    current: { min: one(limits.current.min), max: one(limits.current.max) },
  }
}

function validateDraft(
  draft: Draft,
  ranges: ProtectionRanges,
): { error: string | null; limits: ProtectionLimits | null } {
  const limits = {} as ProtectionLimits
  for (const row of ROWS) {
    const range = ranges[row.key]
    const pair = { min: null as unknown as ProtectionLimit, max: null as unknown as ProtectionLimit }
    for (const side of ['min', 'max'] as const) {
      const d = draft[row.key][side]
      const value = Number(d.value)
      if (!Number.isFinite(value)) {
        return { error: `${row.title} ${side} must be a number.`, limits: null }
      }
      if (d.enabled && (value < range.min - 1e-9 || value > range.max + 1e-9)) {
        return {
          error: `${row.title} ${side} must be between ${fmtNum(range.min)} and ${fmtNum(range.max)} ${row.unit}.`,
          limits: null,
        }
      }
      pair[side] = { enabled: d.enabled, value }
    }
    if (pair.min.enabled && pair.max.enabled && pair.max.value <= pair.min.value) {
      return { error: `${row.title} max must be greater than min.`, limits: null }
    }
    limits[row.key] = pair
  }
  return { error: null, limits }
}

export function ProtectionDialog({ device, canEdit, onSave, onClose }: Props) {
  const protection = device.protection
  const serverKey = protection ? JSON.stringify(toDraft(protection.limits)) : ''
  const [draft, setDraft] = useState<Draft>(() =>
    protection ? toDraft(protection.limits) : ({} as Draft),
  )
  // baseline tracks the last server-reported settings; a clean editor follows server updates
  const [baseline, setBaseline] = useState(serverKey)
  const [busy, setBusy] = useState(false)
  const [inlineError, setInlineError] = useState<string | null>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  // If the device's protection values arrive/update while the dialog is open and the
  // user hasn't edited anything, refresh the draft (prevents stale values on quick reopen).
  useEffect(() => {
    if (!protection) return
    const nextLimits = protection.limits
    setDraft((prev) => (JSON.stringify(prev) === baseline ? toDraft(nextLimits) : prev))
    setBaseline(serverKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverKey])

  if (!protection) return null

  const dirty = JSON.stringify(draft) !== baseline
  const { error: validationError, limits: parsedLimits } = validateDraft(draft, protection.ranges)
  const pending = busy || device.protectionPending
  const canSave = canEdit && dirty && !validationError && !pending && !!parsedLimits

  const setLimit = (key: LimitKey, side: 'min' | 'max', patch: Partial<LimitDraft>) => {
    setInlineError(null)
    setDraft((prev) => ({
      ...prev,
      [key]: { ...prev[key], [side]: { ...prev[key][side], ...patch } },
    }))
  }

  const submit = async () => {
    if (!canSave || !parsedLimits) return
    setBusy(true)
    setInlineError(null)
    const ok = await onSave(parsedLimits)
    setBusy(false)
    if (!ok) setInlineError('Could not save protection settings. Check the notification for the reason.')
  }

  const hasMeter = device.hasPowerMeter

  return (
    <div
      className="modal-overlay"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !pending) onClose()
      }}
    >
      <div
        className="modal protect-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="protection-title"
      >
        <header className="modal-head">
          <div className="protect-head-title">
            <span className="protect-head-icon" aria-hidden>
              <ShieldIcon size={18} />
            </span>
            <div>
              <h2 id="protection-title">Protection — {device.name}</h2>
              <p className="modal-sub">
                Min / max thresholds for this plug. When an enabled limit is exceeded the plug switches off.
              </p>
            </div>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close protection settings" disabled={pending}>
            <XIcon size={18} />
          </button>
        </header>

        <div className="modal-body">
          <div className="protect-live">
            <span className="protect-live-label">Live now</span>
            <span className="protect-live-values">
              {hasMeter
                ? `${formatPower(device.power)} W · ${formatVoltage(device.voltage)} V · ${formatCurrent(device.current)} A`
                : 'This plug does not report power/voltage/current'}
            </span>
          </div>

          {!canEdit && (
            <div className="banner banner-warn" role="alert">
              <div>
                <strong>Remote access is needed to change protection settings.</strong> Turn on Remote access in
                Settings (and make sure you are signed in) — or edit protection in the eWeLink app.
              </div>
            </div>
          )}

          <div className="protect-grid">
            {ROWS.map((row) => {
              const pair = draft[row.key]
              const range = protection.ranges[row.key]
              return (
                <div className="protect-row" key={row.key}>
                  <div className="protect-type">
                    <strong>
                      {row.title} <span>({row.unit})</span>
                    </strong>
                    <small>
                      Allowed {fmtNum(range.min)}–{fmtNum(range.max)} {row.unit}
                    </small>
                  </div>
                  {(['min', 'max'] as const).map((side) => {
                    const d = pair[side]
                    const inputId = `protect-${row.key}-${side}-${device.id}`
                    return (
                      <div className="protect-limit" key={side}>
                        <label className="protect-check">
                          <input
                            type="checkbox"
                            checked={d.enabled}
                            disabled={pending || !canEdit}
                            aria-label={`Enable ${side} ${row.title.toLowerCase()}`}
                            onChange={(e) => setLimit(row.key, side, { enabled: e.target.checked })}
                          />
                          <span>{side === 'min' ? 'Min' : 'Max'}</span>
                        </label>
                        <input
                          id={inputId}
                          className="input input-sm protect-input"
                          type="number"
                          inputMode="decimal"
                          step={row.step}
                          min={range.min}
                          max={range.max}
                          value={d.value}
                          disabled={pending || !canEdit || !d.enabled}
                          aria-label={`${side === 'min' ? 'Min' : 'Max'} ${row.title.toLowerCase()} (${row.unit})`}
                          onChange={(e) => setLimit(row.key, side, { value: e.target.value })}
                        />
                        <span className="protect-unit">{row.unit}</span>
                      </div>
                    )
                  })}
                </div>
              )
            })}
          </div>

          {(validationError || inlineError) && (
            <div className="form-error" role="alert">
              {validationError || inlineError}
            </div>
          )}

          <p className="protect-note">
            Saved to this device through the eWeLink cloud (realtime first, HTTPS fallback). Leaving a limit unchecked
            keeps its stored value but disables it.
          </p>
        </div>

        <footer className="modal-foot">
          <span className="meta-text">
            {pending ? 'Saving to the plug…' : dirty ? 'Unsaved changes' : 'No changes'}
          </span>
          <div className="confirm-row">
            <button type="button" className="btn btn-ghost btn-small" onClick={onClose} disabled={pending}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-primary btn-small protect-save"
              onClick={() => void submit()}
              disabled={!canSave}
              title={canEdit ? 'Save protection limits to this plug' : 'Remote access is required'}
            >
              {pending ? 'Saving…' : 'Save protection'}
            </button>
          </div>
        </footer>
      </div>
    </div>
  )
}
