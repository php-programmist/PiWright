/** Диалог «Git Checkout Problem» (референс PHPStorm): чекаут ветки заблокирован локальными
 *  изменениями — Force Checkout (отбросить), Smart Checkout (stash → checkout → pop),
 *  Don't Checkout. Хост монтируется в App, состояние — checkoutProblem в git-сторе. */
import { useEffect, useRef } from 'react'
import { useGitStore } from '../stores/git'
import { useT } from '../lib/i18n'

export function CheckoutProblemDialog(): React.JSX.Element | null {
  const t = useT()
  const problem = useGitStore((s) => s.checkoutProblem)
  const checkoutResolve = useGitStore((s) => s.checkoutResolve)
  const smartRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    if (problem === null) return
    smartRef.current?.focus()
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') checkoutResolve('cancel')
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [problem, checkoutResolve])

  if (problem === null) return null

  return (
    <div
      className="files-rename-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) checkoutResolve('cancel')
      }}
    >
      <div className="files-rename-box checkout-problem-box">
        <div className="files-rename-title">{t('Git Checkout Problem')}</div>
        <div className="checkout-problem-text">
          {t('Your local changes to the following files would be overwritten by checkout.')}
        </div>
        {problem.files.length > 0 && (
          <div className="checkout-problem-files">
            {problem.files.map((file) => (
              <div key={file} className="checkout-problem-file">
                {file}
              </div>
            ))}
          </div>
        )}
        <div className="checkout-problem-text">
          {t('PiWright can stash the changes, checkout and unstash them after that.')}
        </div>
        <div className="files-rename-actions">
          <button className="checkout-problem-force" onClick={() => checkoutResolve('force')}>
            {t('Force Checkout')}
          </button>
          <button ref={smartRef} className="primary" onClick={() => checkoutResolve('smart')}>
            {t('Smart Checkout')}
          </button>
          <button onClick={() => checkoutResolve('cancel')}>{t("Don't Checkout")}</button>
        </div>
      </div>
    </div>
  )
}
