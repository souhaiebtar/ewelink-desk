export interface ToastItem {
  key: number
  kind: 'info' | 'success' | 'error'
  message: string
}

export function Toasts({ items, onDismiss }: { items: ToastItem[]; onDismiss: (key: number) => void }) {
  if (items.length === 0) return null
  return (
    <div className="toast-stack" role="region" aria-label="Notifications" aria-live="polite">
      {items.map((t) => (
        <div key={t.key} className={`toast toast-${t.kind}`} role={t.kind === 'error' ? 'alert' : 'status'}>
          <span className="toast-dot" aria-hidden />
          <span className="toast-text">{t.message}</span>
          <button type="button" className="toast-close" aria-label="Dismiss notification" onClick={() => onDismiss(t.key)}>
            ×
          </button>
        </div>
      ))}
    </div>
  )
}
