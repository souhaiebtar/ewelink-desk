import { useId } from 'react'
import type { PowerSample } from '../../../shared/types'

interface Props {
  samples: PowerSample[]
}

const WIDTH = 300
const HEIGHT = 62
const PAD_X = 4
const PAD_Y = 7

export function Sparkline({ samples }: Props) {
  const gradientId = useId().replace(/:/g, '')
  if (samples.length < 2) {
    return (
      <div className="spark-empty">
        <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="none" aria-hidden>
          <line x1="0" y1={HEIGHT - PAD_Y} x2={WIDTH} y2={HEIGHT - PAD_Y} className="spark-baseline" />
        </svg>
        <span>Waiting for power readings…</span>
      </div>
    )
  }

  const values = samples.map((s) => s.p)
  const min = Math.min(...values)
  const max = Math.max(...values)
  const flat = max === min
  const lo = flat ? min - 1 : min
  const hi = flat ? max + 1 : max
  const span = hi - lo || 1
  const n = samples.length
  const x = (i: number) => PAD_X + (i / (n - 1)) * (WIDTH - PAD_X * 2)
  const y = (v: number) => PAD_Y + (1 - (v - lo) / span) * (HEIGHT - PAD_Y * 2)

  let line = ''
  for (let i = 0; i < n; i++) {
    line += `${i === 0 ? 'M' : 'L'}${x(i).toFixed(2)},${y(samples[i].p).toFixed(2)} `
  }
  const area = `${line}L${x(n - 1).toFixed(2)},${HEIGHT} L${x(0).toFixed(2)},${HEIGHT} Z`

  return (
    <svg
      className="spark"
      viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
      preserveAspectRatio="none"
      role="img"
      aria-label={`Power history: minimum ${min} W, maximum ${max} W across ${n} readings`}
    >
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.32" />
          <stop offset="100%" stopColor="var(--accent)" stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={area} fill={`url(#${gradientId})`} />
      <path d={line} className="spark-line" vectorEffect="non-scaling-stroke" />
    </svg>
  )
}
