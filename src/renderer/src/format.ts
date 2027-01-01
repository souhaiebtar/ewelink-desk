export function formatPower(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2
  return new Intl.NumberFormat('en-US', { minimumFractionDigits: 0, maximumFractionDigits: digits }).format(value)
}

export function formatVoltage(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  return value.toFixed(1)
}

export function formatCurrent(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  const digits = Math.abs(value) >= 1 ? 2 : 3
  return value.toFixed(digits)
}

export function timeAgo(timestamp: number | null | undefined, now: number): string {
  if (!timestamp) return 'never'
  const s = Math.max(0, Math.round((now - timestamp) / 1000))
  if (s < 2) return 'just now'
  if (s < 60) return `${s}s ago`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ago`
  return `${Math.floor(h / 24)}d ago`
}

export function routeLabel(route: 'local' | 'cloud-ws' | 'cloud-http'): string {
  if (route === 'local') return 'LAN'
  if (route === 'cloud-ws') return 'cloud'
  return 'cloud HTTP'
}

export function cloudLabel(state: 'offline' | 'connecting' | 'connected' | 'local-only' | 'expired', ws: boolean): string {
  switch (state) {
    case 'connected':
      return ws ? 'Cloud · live' : 'Cloud · connected'
    case 'connecting':
      return 'Cloud · connecting'
    case 'offline':
      return 'Cloud · offline'
    case 'expired':
      return 'Cloud · expired'
    default:
      return 'Local only'
  }
}

export function refreshLabel(seconds: number): string {
  return `Cloud refresh every ${seconds}s`
}

export function clockTime(timestamp: number | null | undefined): string {
  if (!timestamp) return ''
  try {
    return new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  } catch {
    return ''
  }
}
