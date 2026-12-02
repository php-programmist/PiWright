/** Панель браузера (правый рельс): оболочка панели — шапка, ресайз, пустая область таба.
 *  Таб-бар, адресная строка и bounds-синхронизация WebContentsView — следующая задача
 *  плана браузера (spec/browser-plan.md, задача 2). */
import { useBrowserStore } from '../../stores/browser'
import { persistPanel } from '../../stores/panels-prefs'
import { useT } from '../../lib/i18n'

export function BrowserPanel(): React.JSX.Element {
  const t = useT()
  const width = useBrowserStore((s) => s.width)
  const setWidth = useBrowserStore((s) => s.setWidth)

  const startResize = (down: React.MouseEvent): void => {
    down.preventDefault()
    const move = (e: MouseEvent): void => setWidth(window.innerWidth - e.clientX)
    const up = (): void => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      document.body.style.userSelect = ''
      document.body.style.cursor = ''
      persistPanel('browser', { width: useBrowserStore.getState().width })
    }
    document.body.style.userSelect = 'none'
    document.body.style.cursor = 'col-resize'
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  return (
    <aside className="git-panel db-panel" style={{ width }} data-testid="browser-panel">
      <div className="git-resizer" onMouseDown={startResize} />
      <div className="git-head">
        <span>{t('Browser')}</span>
        <span className="spacer" />
        <button
          className="icon"
          title={t('Collapse panel')}
          onClick={() => {
            useBrowserStore.getState().toggleOpen()
            persistPanel('browser', { open: false })
          }}
        >
          <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M3 8h10" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
          </svg>
        </button>
      </div>
      <div className="browser-body" />
    </aside>
  )
}
