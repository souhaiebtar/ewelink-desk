import { useState, type FormEvent } from 'react'
import type { LoginInput, LoginResult } from '../../../shared/types'
import { BoltLogo, CloudIcon, EyeIcon, EyeOffIcon, LockIcon, ShieldIcon, WifiIcon } from '../icons'

interface Props {
  defaultEmail?: string
  defaultCountryCode?: string
  defaultRegion?: 'eu' | 'us' | 'as' | 'cn'
  canRememberPassword: boolean
  reauth: boolean
  onLogin: (input: LoginInput) => Promise<LoginResult>
  onSuccess: () => void
  onCancel?: () => void
}

type RegionChoice = LoginInput['region']

const REGION_OPTIONS: Array<{ value: RegionChoice; label: string }> = [
  { value: 'auto', label: 'Auto-detect (recommended)' },
  { value: 'eu', label: 'Europe (eu) — Tunisia & Africa' },
  { value: 'as', label: 'Asia (as)' },
  { value: 'us', label: 'North America (us)' },
  { value: 'cn', label: 'China (cn)' },
]

export function LoginScreen({
  defaultEmail,
  defaultCountryCode,
  defaultRegion,
  canRememberPassword,
  reauth,
  onLogin,
  onSuccess,
  onCancel,
}: Props) {
  const [email, setEmail] = useState(defaultEmail ?? '')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [countryCode, setCountryCode] = useState(defaultCountryCode || '+216')
  const [region, setRegion] = useState<RegionChoice>(defaultRegion ?? 'auto')
  const [remember, setRemember] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    if (busy) return
    const trimmedEmail = email.trim()
    if (!trimmedEmail) {
      setError('Enter your eWeLink email address.')
      return
    }
    if (!password) {
      setError('Enter your eWeLink password.')
      return
    }
    setError(null)
    setBusy(true)
    try {
      const result = await onLogin({
        email: trimmedEmail,
        password,
        countryCode: countryCode.trim() || '+216',
        region,
        rememberPassword: remember && canRememberPassword,
      })
      if (result.ok) {
        setPassword('')
        onSuccess()
      } else {
        setError(result.error || 'Sign-in failed.')
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-in failed.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="login-page">
      <div className="login-card">
        <section className="login-intro">
          <div className="brand brand-lg">
            <span className="brand-mark" aria-hidden>
              <BoltLogo size={22} />
            </span>
            <div>
              <div className="brand-name">eWeLink Desk</div>
              <div className="brand-sub">SONOFF plugs, local first.</div>
            </div>
          </div>

          <h1 className="intro-title">
            Your plugs respond <span className="accent-text">on your LAN</span> first. The cloud is only the fallback.
          </h1>

          <ul className="benefit-list">
            <li>
              <span className="benefit-icon benefit-local">
                <WifiIcon size={18} />
              </span>
              <div>
                <strong>Local first</strong>
                <p>Switching and live power readings go directly to each plug on your Wi-Fi, without touching eWeLink servers.</p>
              </div>
            </li>
            <li>
              <span className="benefit-icon benefit-cloud">
                <CloudIcon size={18} />
              </span>
              <div>
                <strong>Remote fallback</strong>
                <p>Not at home? The same controls fall back to your eWeLink account over the internet, automatically.</p>
              </div>
            </li>
            <li>
              <span className="benefit-icon benefit-safe">
                <ShieldIcon size={18} />
              </span>
              <div>
                <strong>Keys stay on this computer</strong>
                <p>Signing in once fetches each plug&apos;s local key so LAN control keeps working offline. Nothing is sent anywhere else.</p>
              </div>
            </li>
          </ul>

          <p className="intro-footnote">
            <LockIcon size={14} /> Uses the same eWeLink email and password as the official app.
          </p>
        </section>

        <section className="login-form-panel">
          <h2 className="form-title">{reauth ? 'Sign in again' : 'Connect your account'}</h2>
          <p className="form-subtitle">
            {reauth
              ? 'Your eWeLink session expired. Local plugs keep working; sign in to restore remote access.'
              : 'Sign in to load your plugs and their local network keys.'}
          </p>

          <form className="login-form" onSubmit={handleSubmit} noValidate>
            <label className="field">
              <span className="field-label">Email</span>
              <input
                className="input"
                type="email"
                name="email"
                autoComplete="username"
                placeholder="you@example.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                disabled={busy}
                autoFocus={!defaultEmail}
              />
            </label>

            <label className="field">
              <span className="field-label">Password</span>
              <div className="input-with-action">
                <input
                  className="input"
                  type={showPassword ? 'text' : 'password'}
                  name="password"
                  autoComplete="current-password"
                  placeholder="eWeLink password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  disabled={busy}
                  autoFocus={!!defaultEmail}
                />
                <button
                  type="button"
                  className="input-action"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  title={showPassword ? 'Hide password' : 'Show password'}
                  disabled={busy}
                >
                  {showPassword ? <EyeOffIcon size={17} /> : <EyeIcon size={17} />}
                </button>
              </div>
            </label>

            <div className="field-row">
              <label className="field field-country">
                <span className="field-label">Country code</span>
                <input
                  className="input"
                  type="text"
                  inputMode="tel"
                  name="countryCode"
                  placeholder="+216"
                  value={countryCode}
                  onChange={(e) => setCountryCode(e.target.value)}
                  disabled={busy}
                />
              </label>
              <label className="field field-region">
                <span className="field-label">Region</span>
                <select
                  className="input select"
                  name="region"
                  value={region}
                  onChange={(e) => setRegion(e.target.value as RegionChoice)}
                  disabled={busy}
                >
                  {REGION_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <label className={`checkbox-row ${canRememberPassword ? '' : 'checkbox-row-disabled'}`}>
              <input
                type="checkbox"
                checked={remember && canRememberPassword}
                onChange={(e) => setRemember(e.target.checked)}
                disabled={!canRememberPassword || busy}
              />
              <span>
                Remember password on this device
                <small>
                  {canRememberPassword
                    ? 'Stored encrypted in your operating system keyring. Without this, only the session token is kept and you sign in again when it expires.'
                    : 'Not available: no secure OS keyring was detected. Only the session token is kept.'}
                </small>
              </span>
            </label>

            {error && (
              <div className="form-error" role="alert">
                {error}
              </div>
            )}

            <button type="submit" className="btn btn-primary btn-lg login-submit" disabled={busy}>
              {busy ? (
                <>
                  <span className="spinner" aria-hidden /> Signing in…
                </>
              ) : reauth ? (
                'Sign in again'
              ) : (
                'Sign in'
              )}
            </button>

            {onCancel && (
              <button type="button" className="btn btn-ghost login-cancel" onClick={onCancel} disabled={busy}>
                Cancel — keep using local control
              </button>
            )}
          </form>

          <p className="login-privacy">
            Your password is sent only to eWeLink&apos;s sign-in service, never stored in plain text, and never written to logs.
          </p>
        </section>
      </div>
    </div>
  )
}
