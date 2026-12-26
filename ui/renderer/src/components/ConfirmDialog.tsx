/** Хост общего диалога подтверждения (стор и confirm() — в lib/confirm.ts). Монтируется в App. */
import { useEffect, useRef } from 'react'
import { useConfirmStore } from '../lib/confirm'
import { useT } from '../lib/i18n'
import { useEscape } from '../lib/escape'

export { confirmDialog, useConfirmStore } from '../lib/confirm'
export type { ConfirmOptions } from '../lib/confirm'

export function ConfirmDialogHost(): React.JSX.Element | null {
  const t = useT()
  const pending = useConfirmStore((s) => s.pending)
  const answer = useConfirmStore((s) => s.answer)
  const confirmRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    if (pending === null) return
    confirmRef.current?.focus()
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Enter') answer(true)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [pending, answer])

  useEscape(() => answer(false), pending !== null)

  if (pending === null) return null

  return (
    <div
      className="files-rename-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) answer(false)
      }}
    >
      <div className="files-rename-box confirm-box">
        <div className="files-rename-title confirm-message">{pending.message}</div>
        <div className="files-rename-actions">
          {!pending.okOnly && <button onClick={() => answer(false)}>{t('Cancel')}</button>}
          <button
            ref={confirmRef}
            className={`primary${pending.danger ? ' danger' : ''}`}
            onClick={() => answer(true)}
          >
            {pending.confirmLabel ?? t('OK')}
          </button>
        </div>
      </div>
    </div>
  )
}
