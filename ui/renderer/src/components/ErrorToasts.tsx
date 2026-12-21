import { useErrorToastsStore } from '../stores/error-toasts'

export function ErrorToasts(): React.JSX.Element {
  const toasts = useErrorToastsStore((s) => s.toasts)
  return (
    <div className="error-toasts">
      {toasts.map((toast) => (
        <div key={toast.id} className="error-toast" role="alert">
          <span className="error-toast-text">{toast.text}</span>
          <button
            className="error-toast-close"
            aria-label="Close"
            onClick={() => useErrorToastsStore.getState().dismiss(toast.id)}
          >
            <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M3.5 3.5l9 9M12.5 3.5l-9 9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
          </button>
        </div>
      ))}
    </div>
  )
}
