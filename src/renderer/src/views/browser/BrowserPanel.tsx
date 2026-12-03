/** Панель браузера (правый рельс): таб-бар (+/×/индикатор звука), адресная строка
 *  (back/forward/reload), статус загрузки и пустая область таба — поверх неё main
 *  позиционирует WebContentsView через browser:set-bounds (ресайз/скролл/переключение
 *  вкладок, throttle через rAF). Закрытие панели открепляет view (browserActivate(null)).
 *  План: spec/browser-plan.md, задача 2. */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useBrowserStore } from '../../stores/browser'
import { persistPanel } from '../../stores/panels-prefs'
import { useT } from '../../lib/i18n'
import { confirmDialog } from '../../components/ConfirmDialog'
import { DrawOverlay, type DrawSession } from '../../components/DrawOverlay'
import { projectKey, useSessionsStore } from '../../stores/sessions'
import { useCenterProject } from '../../stores/tabs'
import type { BrowserHistoryEntry, BrowserImportSource, BrowserProfileInfo, BrowserSuggestion } from '../../../../shared/ipc-contracts'
import { ZOOM_STEP_PERCENTS, zoomPercentOf } from '../../../../shared/browser-zoom-levels'

/** URL из адресной строки: без схемы — https://; about:blank, file:// и т.п. проходят как есть. */
function normalizeUrl(raw: string): string {
  const value = raw.trim()
  if (value === '') return ''
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) return value
  return `https://${value}`
}

/** Подсветка совпавшего с запросом диапазона (жирным), если совпадение в этом поле. */
function highlightText(text: string, s: BrowserSuggestion, field: 'url' | 'title'): React.ReactNode {
  if (s.matchField !== field || s.matchStart < 0 || s.matchLength <= 0) return text
  const start = Math.min(s.matchStart, text.length)
  const end = Math.min(start + s.matchLength, text.length)
  return (
    <>
      {text.slice(0, start)}
      <b>{text.slice(start, end)}</b>
      {text.slice(end)}
    </>
  )
}

export function BrowserPanel(): React.JSX.Element {
  const t = useT()
  const width = useBrowserStore((s) => s.width)
  const setWidth = useBrowserStore((s) => s.setWidth)
  const tabs = useBrowserStore((s) => s.tabs)
  const activeId = useBrowserStore((s) => s.activeId)
  const error = useBrowserStore((s) => s.error)
  const closedCount = useBrowserStore((s) => s.closedCount)
  const profiles = useBrowserStore((s) => s.profiles)
  const selectedProfileId = useBrowserStore((s) => s.selectedProfileId)
  const selectProfile = useBrowserStore((s) => s.selectProfile)
  const setProfiles = useBrowserStore((s) => s.setProfiles)
  const [urlDraft, setUrlDraft] = useState<string | null>(null)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [historyQuery, setHistoryQuery] = useState('')
  const [historyVisits, setHistoryVisits] = useState<BrowserHistoryEntry[]>([])
  const [suggestOpen, setSuggestOpen] = useState(false)
  const [suggestions, setSuggestions] = useState<BrowserSuggestion[]>([])
  const [suggestIndex, setSuggestIndex] = useState(-1)
  const [profilesOpen, setProfilesOpen] = useState(false)
  const [newProfileName, setNewProfileName] = useState('')
  const [importSources, setImportSources] = useState<BrowserImportSource[] | null>(null)
  const [importStatus, setImportStatus] = useState<string | null>(null)
  const [zoomOpen, setZoomOpen] = useState(false)
  const [drawBusy, setDrawBusy] = useState(false)
  const [drawError, setDrawError] = useState<string | null>(null)
  const [draw, setDraw] = useState<DrawSession | null>(null)
  const areaRef = useRef<HTMLDivElement>(null)
  const devToolsAreaRef = useRef<HTMLDivElement>(null)
  const rafRef = useRef<number | null>(null)

  const devToolsOpen = useBrowserStore((s) => s.devToolsOpen)
  const devToolsHeight = useBrowserStore((s) => s.devToolsHeight)
  const setDevToolsHeight = useBrowserStore((s) => s.setDevToolsHeight)

  const active = tabs.find((tab) => tab.id === activeId) ?? null

  // Дефолтный профиль проекта: выбирается при смене проекта (ручной выбор живёт,
  // пока дефолт не изменится) — для новых табов.
  const project = useCenterProject()
  const settings = useSessionsStore((s) => s.settings)
  const centerKey = project !== null ? projectKey(project) : null
  const projectDefaultProfile = centerKey !== null ? settings?.projectBrowserProfiles[centerKey] ?? null : null
  useEffect(() => {
    if (projectDefaultProfile !== null && projectDefaultProfile !== '') selectProfile(projectDefaultProfile)
  }, [projectDefaultProfile, selectProfile])

  const sendBounds = useCallback((tabId: string): void => {
    const area = areaRef.current
    if (area === null) return
    const rect = area.getBoundingClientRect()
    window.piwright.browserSetBounds(tabId, {
      x: rect.left,
      y: rect.top,
      width: rect.width,
      height: rect.height
    })
  }, [])

  const sendDevToolsBounds = useCallback((): void => {
    const area = devToolsAreaRef.current
    if (area === null) return
    const rect = area.getBoundingClientRect()
    window.piwright.browserSetDevToolsBounds({
      x: rect.left,
      y: rect.top,
      width: rect.width,
      height: rect.height
    })
  }, [])

  /** Коалесцируем серии обновлений геометрии (перетаскивание ресайзера, анимации) в один
   *  IPC-вызов на кадр; активный таб читается в кадре, чтобы не отправить bounds старому. */
  const scheduleBounds = useCallback((): void => {
    if (rafRef.current !== null) return
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null
      const state = useBrowserStore.getState()
      if (state.activeId !== null) sendBounds(state.activeId)
      if (state.devToolsOpen) sendDevToolsBounds()
    })
  }, [sendBounds, sendDevToolsBounds])

  const activateTab = useCallback(
    async (id: string): Promise<void> => {
      const store = useBrowserStore.getState()
      store.setActive(id)
      store.setError(null)
      setUrlDraft(null)
      setSuggestOpen(false)
      await window.piwright.browserActivate(id)
      sendBounds(id)
      if (useBrowserStore.getState().devToolsOpen) sendDevToolsBounds()
    },
    [sendBounds, sendDevToolsBounds]
  )

  const newTab = useCallback(async (): Promise<void> => {
    const res = await window.piwright.browserCreate('about:blank', useBrowserStore.getState().selectedProfileId)
    if (!res.ok || res.tab === null) return
    useBrowserStore.getState().applyEvent(res.tab.id, { type: 'created', tab: res.tab })
    void activateTab(res.tab.id)
  }, [activateTab])

  const reopenTab = useCallback(async (): Promise<void> => {
    const res = await window.piwright.browserReopen()
    if (!res.ok || res.tab === null) return
    useBrowserStore.getState().applyEvent(res.tab.id, { type: 'created', tab: res.tab })
    void activateTab(res.tab.id)
  }, [activateTab])

  const closeTab = useCallback(
    async (id: string): Promise<void> => {
      const state = useBrowserStore.getState()
      const index = state.tabs.findIndex((tab) => tab.id === id)
      const remaining = state.tabs.filter((tab) => tab.id !== id)
      await window.piwright.browserClose(id)
      const next = remaining[Math.min(Math.max(index, 0), remaining.length - 1)] ?? null
      if (next !== null) void activateTab(next.id)
      else {
        useBrowserStore.getState().setActive(null)
        await window.piwright.browserActivate(null)
      }
    },
    [activateTab]
  )

  const navigate = (raw: string): void => {
    if (activeId === null) return
    const url = normalizeUrl(raw)
    if (url === '') return
    setUrlDraft(null)
    void window.piwright.browserNavigate(activeId, url)
  }

  // Монтирование: снапшот табов из main (после перезагрузки renderer'а табы живут там)
  // и активация первого; размонтирование — открепить view от окна.
  useEffect(() => {
    let disposed = false
    void (async () => {
      const res = await window.piwright.browserList()
      if (disposed || !res.ok) return
      const store = useBrowserStore.getState()
      store.setTabs(res.tabs)
      store.setClosedCount(res.closedCount)
      const profilesRes = await window.piwright.browserProfilesList()
      if (!disposed && profilesRes.ok) store.setProfiles(profilesRes.profiles)
      const first = res.tabs[0] ?? null
      if (first === null) {
        await window.piwright.browserActivate(null)
        return
      }
      store.setActive(first.id)
      // Док DevTools: состояние дока в main — источник истины; сохранённая настройка (hydrate)
      // говорит, каким оно должно быть, и расхождение исправляется одним toggle.
      const want = useBrowserStore.getState().devToolsOpen
      if (first.devToolsOpen !== want) {
        const res = await window.piwright.browserDevToolsToggle(first.id)
        useBrowserStore.getState().setDevToolsOpen(res.ok && res.open === true)
      } else {
        useBrowserStore.getState().setDevToolsOpen(first.devToolsOpen)
      }
      await window.piwright.browserActivate(first.id)
      sendBounds(first.id)
      if (useBrowserStore.getState().devToolsOpen) scheduleBounds()
    })()
    return () => {
      disposed = true
      void window.piwright.browserActivate(null)
      const store = useBrowserStore.getState()
      store.setActive(null)
      store.setTabs([])
      store.setError(null)
    }
  }, [sendBounds, scheduleBounds])

  // Push-события табов из main.
  useEffect(
    () => window.piwright.onBrowserEvent((message) => useBrowserStore.getState().applyEvent(message.tabId, message.event)),
    []
  )

  useEffect(
    () => window.piwright.onBrowserAgentActivity((message) => useBrowserStore.getState().markAgentActive(message.tabId)),
    []
  )

  // Подсказки адресной строки: ранжированная история профиля активного таба
  // (пустой запрос — топ-сайты по частоте/свежести).
  useEffect(() => {
    if (!suggestOpen) return
    let cancelled = false
    void window.piwright
      .browserSuggest(active?.profileId ?? 'default', urlDraft ?? '', 8)
      .then((res) => {
        if (cancelled || !res.ok) return
        setSuggestions(res.suggestions)
        setSuggestIndex(-1)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [suggestOpen, urlDraft, active?.profileId])

  // История: перезапрос при открытии попапа, смене запроса и смене активного таба
  // (профиль истории берётся у активного таба).
  useEffect(() => {
    if (!historyOpen) return
    let cancelled = false
    void window.piwright
      .browserHistorySearch(active?.profileId ?? 'default', historyQuery)
      .then((res) => {
        if (!cancelled && res.ok) setHistoryVisits(res.visits)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [historyOpen, historyQuery, active?.profileId])

  // Ctrl+Shift+T — переоткрыть закрытый таб (main отклонит при пустом стеке).
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && (e.key === 'T' || e.key === 't')) {
        e.preventDefault()
        void reopenTab()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [reopenTab])

  const applyZoom = useCallback(
    async (action: 'in' | 'out' | 'reset'): Promise<void> => {
      const id = useBrowserStore.getState().activeId
      if (id === null) return
      const res = await window.piwright.browserZoomStep(id, action)
      if (res.ok && res.level !== null) {
        useBrowserStore.getState().applyEvent(id, { type: 'zoom', level: res.level })
      }
    },
    []
  )

  const toggleDevTools = useCallback(async (): Promise<void> => {
    const id = useBrowserStore.getState().activeId
    if (id === null) return
    const res = await window.piwright.browserDevToolsToggle(id)
    if (!res.ok) return
    const open = res.open === true
    useBrowserStore.getState().setDevToolsOpen(open)
    persistPanel('browser', { devTools: open })
    if (open) scheduleBounds()
  }, [scheduleBounds])

  const toggleInspect = useCallback(async (): Promise<void> => {
    const id = useBrowserStore.getState().activeId
    if (id === null) return
    const on = useBrowserStore.getState().tabs.find((tab) => tab.id === id)?.inspecting === true
    await window.piwright.browserInspectSet(id, !on)
  }, [])

  const closeDraw = useCallback((): void => {
    const id = draw?.tabId ?? null
    setDraw(null)
    if (id !== null) {
      void window.piwright.browserActivate(id).then(() => sendBounds(id))
    }
  }, [draw, sendBounds])

  const startDraw = useCallback(async (): Promise<void> => {
    const id = useBrowserStore.getState().activeId
    if (id === null || drawBusy || draw !== null) return
    setDrawBusy(true)
    setDrawError(null)
    const res = await window.piwright.browserCapture(id, null)
    setDrawBusy(false)
    if (!res.ok || res.width <= 0 || res.height <= 0) {
      setDrawError(res.error ?? 'Screenshot failed')
      return
    }
    await window.piwright.browserActivate(null)
    setDraw({
      tabId: id,
      src: `data:image/png;base64,${res.data}`,
      width: res.width,
      height: res.height,
      multiplier: res.multiplier > 0 ? res.multiplier : 1
    })
  }, [draw, drawBusy])

  // Пункты меню приложения (акселераторы живут в main, действие — к активному табу).
  useEffect(() => {
    const offZoom = window.piwright.onMenuBrowserZoom((action) => {
      void applyZoom(action)
    })
    const offDevTools = window.piwright.onMenuBrowserDevTools(() => {
      void toggleDevTools()
    })
    return () => {
      offZoom()
      offDevTools()
    }
  }, [applyZoom, toggleDevTools])

  const refreshProfiles = useCallback(async (): Promise<void> => {
    const res = await window.piwright.browserProfilesList()
    if (res.ok) setProfiles(res.profiles)
  }, [setProfiles])

  const openProfilesPopup = (): void => {
    setProfilesOpen((open) => !open)
    setHistoryOpen(false)
    setSuggestOpen(false)
    setImportSources(null)
    setImportStatus(null)
  }

  const createProfile = async (): Promise<void> => {
    const name = newProfileName.trim()
    if (name === '') return
    const res = await window.piwright.browserProfilesCreate(name)
    if (!res.ok || res.profile === null) {
      setImportStatus(res.error)
      return
    }
    setNewProfileName('')
    setImportStatus(null)
    await refreshProfiles()
    selectProfile(res.profile.id)
  }

  const deleteProfile = async (profile: BrowserProfileInfo): Promise<void> => {
    const ok = await confirmDialog({
      message: t('Delete profile and its cookies, storage and history?'),
      danger: true,
      confirmLabel: t('Delete')
    })
    if (!ok) return
    const res = await window.piwright.browserProfilesDelete(profile.id)
    if (!res.ok) {
      setImportStatus(res.error)
      return
    }
    await refreshProfiles()
    const list = await window.piwright.browserList()
    const store = useBrowserStore.getState()
    if (list.ok && store.activeId === null && list.tabs.length > 0) void activateTab(list.tabs[0].id)
  }

  const formatImport = (res: { imported: number; skipped: number; warnings: string[] }): string =>
    [`${t('Cookies imported')}: ${res.imported}`, ...(res.skipped > 0 ? [`${t('skipped')}: ${res.skipped}`] : []), ...res.warnings].join('. ')

  const importFromFile = async (): Promise<void> => {
    setImportStatus(null)
    const res = await window.piwright.browserImportFile(selectedProfileId)
    if (res.ok) setImportStatus(formatImport(res))
    else if (res.error !== 'Canceled') setImportStatus(res.error)
  }

  const loadImportSources = async (): Promise<void> => {
    setImportStatus(null)
    const res = await window.piwright.browserImportSources()
    if (!res.ok) {
      setImportSources([])
      setImportStatus(res.error)
      return
    }
    setImportSources(res.sources)
    if (res.sources.length === 0) setImportStatus(t('No Chrome/Edge profiles found'))
  }

  const importFromSource = async (source: BrowserImportSource): Promise<void> => {
    setImportStatus(null)
    const res = await window.piwright.browserImportChrome(selectedProfileId, source.dir)
    setImportStatus(res.ok ? formatImport(res) : res.error)
  }

  const openVisit = (url: string): void => {
    setHistoryOpen(false)
    setSuggestOpen(false)
    if (activeId !== null) {
      setUrlDraft(null)
      void window.piwright.browserNavigate(activeId, url)
      return
    }
    void (async () => {
      const res = await window.piwright.browserCreate(url, useBrowserStore.getState().selectedProfileId)
      if (!res.ok || res.tab === null) return
      useBrowserStore.getState().applyEvent(res.tab.id, { type: 'created', tab: res.tab })
      void activateTab(res.tab.id)
    })()
  }

  // Геометрия области таба и дока DevTools: любой ресайз (панель, окно, доки) и скролл → bounds в main.
  useEffect(() => {
    const area = areaRef.current
    if (area === null) return
    const observer = new ResizeObserver(scheduleBounds)
    observer.observe(area)
    const devToolsArea = devToolsAreaRef.current
    if (devToolsArea !== null) observer.observe(devToolsArea)
    window.addEventListener('resize', scheduleBounds)
    window.addEventListener('scroll', scheduleBounds, true)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', scheduleBounds)
      window.removeEventListener('scroll', scheduleBounds, true)
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current)
    }
  }, [scheduleBounds, devToolsOpen])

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

  const startDevToolsResize = (down: React.MouseEvent): void => {
    down.preventDefault()
    const move = (e: MouseEvent): void => setDevToolsHeight(window.innerHeight - e.clientY)
    const up = (): void => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      document.body.style.userSelect = ''
      document.body.style.cursor = ''
      persistPanel('browser', { devToolsHeight: useBrowserStore.getState().devToolsHeight })
      scheduleBounds()
    }
    document.body.style.userSelect = 'none'
    document.body.style.cursor = 'row-resize'
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  return (
    <aside className="git-panel db-panel browser-panel" style={{ width }} data-testid="browser-panel">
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
      <div className="browser-tabbar" data-testid="browser-tabbar" role="tablist">
        {tabs.map((tab) => (
          <div
            key={tab.id}
            role="tab"
            aria-selected={tab.id === activeId}
            className={`browser-tab${tab.id === activeId ? ' active' : ''}`}
            data-testid="browser-tab"
            data-tabid={tab.id}
            title={tab.title !== '' ? tab.title : tab.url}
            onClick={() => void activateTab(tab.id)}
          >
            {tab.favicon !== null && (
              <img
                className="browser-tab-favicon"
                src={tab.favicon}
                alt=""
                onError={(e) => {
                  e.currentTarget.style.display = 'none'
                }}
              />
            )}
            <span className="browser-tab-title">{tab.title !== '' ? tab.title : tab.url}</span>
            {tab.agentActive === true && (
              <svg
                className="browser-tab-agent"
                width="14"
                height="14"
                viewBox="0 0 16 16"
                data-testid="browser-tab-agent"
                role="img"
                aria-label={t('Agent is using this tab')}
              >
                <path d="M3 1.5l1.2 10.2 2.5-2.6 3.6 4.4 1.6-1.3-3.5-4.3 4.1-.6z" fill="currentColor" />
              </svg>
            )}
            <button
              className={`icon browser-tab-mute${tab.muted ? ' muted' : ''}`}
              title={tab.muted ? t('Unmute tab') : t('Mute tab')}
              data-testid="browser-tab-mute"
              onClick={(e) => {
                e.stopPropagation()
                void window.piwright.browserMute(tab.id)
              }}
            >
              {tab.muted ? (
                <svg className="browser-tab-audio" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M2 6h3l4-3v10l-4-3H2z" fill="currentColor" />
                  <path d="M11 6l4 4M15 6l-4 4" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                </svg>
              ) : tab.audio ? (
                <svg className="browser-tab-audio" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
                  <title>{t('Tab is playing audio')}</title>
                  <path d="M2 6h3l4-3v10l-4-3H2z" fill="currentColor" />
                  <path d="M11.5 5.5c1 .9 1 4.1 0 5" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                </svg>
              ) : (
                <svg className="browser-tab-audio idle" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M2 6h3l4-3v10l-4-3H2z" fill="currentColor" />
                  <path d="M11.5 5.5c1 .9 1 4.1 0 5" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                  <path d="M2 14L14 2" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
                </svg>
              )}
            </button>
            <button
              className="icon browser-tab-close"
              title={t('Close tab')}
              data-testid="browser-tab-close"
              onClick={(e) => {
                e.stopPropagation()
                void closeTab(tab.id)
              }}
            >
              <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
              </svg>
            </button>
          </div>
        ))}
        <button className="icon browser-tab-add" title={t('New tab')} data-testid="browser-tab-add" onClick={() => void newTab()}>
          <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M8 3v10M3 8h10" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
          </svg>
        </button>
        <button
          className="icon browser-tab-add"
          title={t('Reopen closed tab')}
          data-testid="browser-reopen"
          disabled={closedCount === 0}
          onClick={() => void reopenTab()}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M3 7.5h6.5a3.25 3.25 0 0 1 0 6.5H6" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
            <path d="M6 4.5L3 7.5l3 3" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      </div>
      <div className="browser-addressbar">
        <button
          className="icon browser-nav"
          title={t('Back')}
          data-testid="browser-back"
          disabled={active === null || !active.canGoBack}
          onClick={() => {
            if (activeId !== null) void window.piwright.browserBack(activeId)
          }}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M10 3L5 8l5 5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <button
          className="icon browser-nav"
          title={t('Forward')}
          data-testid="browser-forward"
          disabled={active === null || !active.canGoForward}
          onClick={() => {
            if (activeId !== null) void window.piwright.browserForward(activeId)
          }}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M6 3l5 5-5 5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <button
          className="icon browser-nav"
          title={t('Reload')}
          data-testid="browser-reload"
          disabled={active === null}
          onClick={() => {
            if (activeId !== null) void window.piwright.browserReload(activeId)
          }}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
            <path
              d="M13 8A5 5 0 1 1 11.5 4.4M13 2.5V5h-2.5"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
        <button
          className="icon browser-nav"
          title={t('History')}
          data-testid="browser-history-btn"
          aria-expanded={historyOpen}
          onClick={() => {
            setHistoryOpen((open) => !open)
            setHistoryQuery('')
            setSuggestOpen(false)
          }}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="8" cy="8" r="5.75" fill="none" stroke="currentColor" strokeWidth="1.3" />
            <path d="M8 4.75V8l2.25 1.5" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <select
          className="browser-profile"
          data-testid="browser-profile"
          title={t('Profile for new tabs')}
          value={profiles.some((profile) => profile.id === selectedProfileId) ? selectedProfileId : 'default'}
          onChange={(e) => selectProfile(e.target.value)}
        >
          {profiles.map((profile) => (
            <option key={profile.id} value={profile.id}>
              {profile.name}
            </option>
          ))}
        </select>
        <button
          className="icon browser-nav"
          title={t('Manage profiles')}
          data-testid="browser-profiles-btn"
          aria-expanded={profilesOpen}
          onClick={openProfilesPopup}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="8" cy="5.25" r="2.6" fill="none" stroke="currentColor" strokeWidth="1.3" />
            <path
              d="M2.75 13.5c0-2.6 2.3-4.1 5.25-4.1s5.25 1.5 5.25 4.1"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.3"
              strokeLinecap="round"
            />
          </svg>
        </button>
        <button
          className="icon browser-nav"
          title={t('Zoom')}
          data-testid="browser-zoom-btn"
          aria-expanded={zoomOpen}
          disabled={active === null}
          onClick={() => {
            setZoomOpen((open) => !open)
            setHistoryOpen(false)
            setProfilesOpen(false)
            setSuggestOpen(false)
          }}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="7" cy="7" r="4.25" fill="none" stroke="currentColor" strokeWidth="1.3" />
            <path d="M10.25 10.25L14 14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
          </svg>
        </button>
        <span className="browser-zoom-value" data-testid="browser-zoom-value">
          {zoomPercentOf(active?.zoomLevel ?? 0)}%
        </span>
        <button
          className={`icon browser-nav${active?.inspecting === true ? ' active' : ''}`}
          title={t('Select element')}
          data-testid="browser-inspect-btn"
          aria-pressed={active?.inspecting === true}
          disabled={active === null}
          onClick={() => void toggleInspect()}
        >
          <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="8" cy="8" r="3.25" fill="none" stroke="currentColor" strokeWidth="1.3" />
            <path d="M8 1.25v2.5M8 12.25v2.5M1.25 8h2.5M12.25 8h2.5" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
          </svg>
        </button>
        <button
          className="icon browser-nav"
          title={t('Draw')}
          data-testid="browser-draw-btn"
          disabled={active === null || drawBusy}
          onClick={() => void startDraw()}
        >
          <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
            <path
              d="M2.5 11.5l8.2-8.2a1.2 1.2 0 0 1 1.7 0l.3.3a1.2 1.2 0 0 1 0 1.7L4.5 13.5H2.5v-2z"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.3"
              strokeLinejoin="round"
            />
            <path d="M9.2 4.8l2 2" fill="none" stroke="currentColor" strokeWidth="1.3" />
          </svg>
        </button>
        <button
          className={`icon browser-nav${devToolsOpen ? ' active' : ''}`}
          title={t('Toggle DevTools')}
          data-testid="browser-devtools-btn"
          aria-pressed={devToolsOpen}
          disabled={active === null}
          onClick={() => void toggleDevTools()}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
            <path
              d="M10.5 2.5a3.5 3.5 0 0 0-4.2 4.4L2.5 10.7a1.3 1.3 0 0 0 1.8 1.8l3.8-3.8a3.5 3.5 0 0 0 4.4-4.2l-2 2-1.5-1.5z"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.3"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
        <input
          className="browser-url"
          data-testid="browser-url"
          placeholder={t('Search or type a URL')}
          value={urlDraft ?? active?.url ?? ''}
          disabled={active === null}
          spellCheck={false}
          onChange={(e) => {
            setUrlDraft(e.target.value)
            setSuggestOpen(true)
            setSuggestIndex(-1)
          }}
          onFocus={() => {
            setSuggestOpen(true)
            setHistoryOpen(false)
          }}
          onBlur={() => {
            setUrlDraft(null)
            setSuggestOpen(false)
          }}
          onKeyDown={(e) => {
            if (suggestOpen && suggestions.length > 0) {
              if (e.key === 'ArrowDown') {
                e.preventDefault()
                setSuggestIndex((i) => (i + 1) % suggestions.length)
                return
              }
              if (e.key === 'ArrowUp') {
                e.preventDefault()
                setSuggestIndex((i) => (i - 1 + suggestions.length) % suggestions.length)
                return
              }
              if (e.key === 'Escape') {
                e.preventDefault()
                setSuggestOpen(false)
                setUrlDraft(null)
                return
              }
              if (e.key === 'Enter') {
                e.preventDefault()
                const picked = suggestions[suggestIndex]
                if (picked !== undefined) openVisit(picked.url)
                else navigate(e.currentTarget.value)
                return
              }
            }
            if (e.key === 'Enter') navigate(e.currentTarget.value)
          }}
        />
      </div>
      {zoomOpen && (
        <div className="browser-zoom" data-testid="browser-zoom">
          {ZOOM_STEP_PERCENTS.map((pct) => (
            <button
              key={pct}
              data-testid="browser-zoom-item"
              disabled={active === null}
              onClick={() => {
                void window.piwright.browserSetZoom(activeId ?? '', pct).then((res) => {
                  if (res.ok && res.level !== null && activeId !== null) {
                    useBrowserStore.getState().applyEvent(activeId, { type: 'zoom', level: res.level })
                  }
                })
                setZoomOpen(false)
              }}
            >
              {pct}%
            </button>
          ))}
        </div>
      )}
      {suggestOpen && suggestions.length > 0 && (
        <div className="browser-suggest" data-testid="browser-suggest">
          {suggestions.map((s, i) => (
            <button
              key={s.url}
              className={`browser-suggest-item${i === suggestIndex ? ' current' : ''}`}
              data-testid="browser-suggest-item"
              title={s.url}
              onMouseEnter={() => setSuggestIndex(i)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => openVisit(s.url)}
            >
              <svg className="browser-suggest-icon" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
                <circle cx="8" cy="8" r="5.75" fill="none" stroke="currentColor" strokeWidth="1.3" />
                <ellipse cx="8" cy="8" rx="2.6" ry="5.75" fill="none" stroke="currentColor" strokeWidth="1.1" />
                <path d="M2.25 8h11.5" fill="none" stroke="currentColor" strokeWidth="1.1" />
              </svg>
              <span className="browser-suggest-texts">
                {s.title !== '' && <span className="browser-suggest-title">{highlightText(s.title, s, 'title')}</span>}
                <span className="browser-suggest-url">{highlightText(s.url, s, 'url')}</span>
              </span>
            </button>
          ))}
        </div>
      )}
      {historyOpen && (
        <div className="browser-history" data-testid="browser-history">
          <input
            className="browser-history-search"
            data-testid="browser-history-search"
            placeholder={t('Search history')}
            value={historyQuery}
            autoFocus
            spellCheck={false}
            onChange={(e) => setHistoryQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setHistoryOpen(false)
              if (e.key === 'Enter' && historyVisits[0] !== undefined) openVisit(historyVisits[0].url)
            }}
          />
          {historyVisits.length === 0 ? (
            <div className="browser-history-empty">{t('No history yet')}</div>
          ) : (
            <div className="browser-history-list" data-testid="browser-history-list">
              {historyVisits.map((visit) => (
                <button
                  key={`${visit.ts}-${visit.url}`}
                  className="browser-history-item"
                  data-testid="browser-history-item"
                  title={visit.url}
                  onClick={() => openVisit(visit.url)}
                >
                  <span className="browser-history-item-title">{visit.title !== '' ? visit.title : visit.url}</span>
                  <span className="browser-history-item-url">{visit.url}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      {profilesOpen && (
        <div className="browser-profiles" data-testid="browser-profiles">
          <div className="browser-profiles-new">
            <input
              className="browser-history-search"
              data-testid="browser-profile-name"
              placeholder={t('Profile name')}
              value={newProfileName}
              spellCheck={false}
              onChange={(e) => setNewProfileName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void createProfile()
                if (e.key === 'Escape') setProfilesOpen(false)
              }}
            />
            <button
              data-testid="browser-profile-create"
              disabled={newProfileName.trim() === ''}
              onClick={() => void createProfile()}
            >
              {t('Add')}
            </button>
          </div>
          <div className="browser-profiles-list" data-testid="browser-profiles-list">
            {profiles.map((profile) => (
              <div key={profile.id} className="browser-profiles-item">
                <span className="browser-profiles-name">{profile.name}</span>
                {profile.id !== 'default' && (
                  <button
                    className="icon browser-profiles-delete"
                    title={t('Delete profile')}
                    data-testid="browser-profile-delete"
                    onClick={() => void deleteProfile(profile)}
                  >
                    <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
                      <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
                    </svg>
                  </button>
                )}
              </div>
            ))}
          </div>
          <div className="browser-profiles-import">
            <button
              data-testid="browser-import-file"
              title={`${t('Profile')}: ${profiles.find((profile) => profile.id === selectedProfileId)?.name ?? 'Default'}`}
              onClick={() => void importFromFile()}
            >
              {t('Import cookies from file')}
            </button>
            <button
              data-testid="browser-import-chrome"
              title={`${t('Profile')}: ${profiles.find((profile) => profile.id === selectedProfileId)?.name ?? 'Default'}`}
              onClick={() => void loadImportSources()}
            >
              {t('Import cookies from Chrome/Edge')}
            </button>
          </div>
          {importSources !== null && importSources.length > 0 && (
            <div className="browser-profiles-sources" data-testid="browser-import-sources">
              {importSources.map((source) => (
                <button
                  key={source.dir}
                  className="browser-profiles-source"
                  title={source.dir}
                  onClick={() => void importFromSource(source)}
                >
                  {source.name}
                </button>
              ))}
            </div>
          )}
          {importStatus !== null && <div className="browser-profiles-status" data-testid="browser-import-status">{importStatus}</div>}
        </div>
      )}
      {drawError !== null && (
        <div className="browser-status error" data-testid="browser-draw-error">
          <span className="browser-status-text">{drawError}</span>
        </div>
      )}
      {active !== null && active.loading && <div className="browser-progress" data-testid="browser-progress" />}
      {error !== null && error.tabId === activeId && (
        <div className="browser-status error" data-testid="browser-status">
          <span className="browser-status-text">
            {t('Failed to load')}: {error.description}
          </span>
          <button className="icon browser-status-close" title={t('Close')} onClick={() => useBrowserStore.getState().setError(null)}>
            <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
            </svg>
          </button>
        </div>
      )}
      <div className="browser-body" ref={areaRef} data-testid="browser-area">
        {active === null && !devToolsOpen && <div className="browser-empty">{t('No tabs yet — open one with the + button above')}</div>}
      </div>
      {draw !== null && <DrawOverlay session={draw} project={project} onClose={closeDraw} />}
      {devToolsOpen && (
        <>
          <div className="browser-devtools-resizer" data-testid="browser-devtools-resizer" onMouseDown={startDevToolsResize} />
          <div className="browser-devtools" ref={devToolsAreaRef} data-testid="browser-devtools-area" style={{ height: devToolsHeight }} />
        </>
      )}
    </aside>
  )
}
