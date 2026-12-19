/** Состояние панели браузера (правый рельс): видимость, ширина (persist panels.browser,
 *  hydrate в panels-prefs.ts) и табы. Табы приходят push-каналом browser:event; снапшот
 *  после перезагрузки renderer'а — browserList() в BrowserPanel при монтировании. */
import { create } from 'zustand'
import type { BrowserProfileInfo, BrowserTabEvent, BrowserTabInfo } from '../../../shared/ipc-contracts'

/** Ошибка загрузки активного таба (показывается в статусной строке панели). */
interface BrowserError {
  tabId: string
  description: string
}

interface BrowserState {
  /** Панель видима (кнопка в вертикальной панели справа, только при browserEnabled). */
  open: boolean
  /** Ширина панели, тянется за левую границу. */
  width: number
  tabs: BrowserTabInfo[]
  activeId: string | null
  error: BrowserError | null
  /** Размер стека закрытых табов в main (кнопка переоткрытия, Ctrl+Shift+T). */
  closedCount: number
  /** Профили (партиции); снапшот при монтировании панели. */
  profiles: BrowserProfileInfo[]
  /** Выбранный профиль для новых табов; снапшот + выбор юзера. */
  selectedProfileId: string
  /** Док DevTools открыт для активного таба. */
  devToolsOpen: boolean
  /** Высота дока DevTools (persist panels.browser.devToolsHeight). */
  devToolsHeight: number
  toggleOpen: () => void
  setWidth: (width: number) => void
  /** Снапшот списка табов (browserList при монтировании панели). */
  setTabs: (tabs: BrowserTabInfo[]) => void
  /** Снапшот стека закрытых табов (browserList при монтировании панели). */
  setClosedCount: (count: number) => void
  setProfiles: (profiles: BrowserProfileInfo[]) => void
  /** Выбор профиля для новых табов (только существующий id). */
  selectProfile: (id: string) => void
  setActive: (id: string | null) => void
  setError: (error: BrowserError | null) => void
  setDevToolsOpen: (open: boolean) => void
  setDevToolsHeight: (height: number) => void
  /** Применить push-событие таба из main (browser:event). */
  applyEvent: (tabId: string, event: BrowserTabEvent) => void
  /** Agent badge; clears 20s after the last command on this tab. */
  markAgentActive: (tabId: string) => void
}

function patchTab(tabs: BrowserTabInfo[], tabId: string, partial: Partial<BrowserTabInfo>): BrowserTabInfo[] {
  return tabs.map((tab) => (tab.id === tabId ? { ...tab, ...partial } : tab))
}

export const AGENT_ACTIVE_MS = 20_000
const agentTimers = new Map<string, ReturnType<typeof setTimeout>>()

function clearAgentTimer(tabId: string): void {
  const pending = agentTimers.get(tabId)
  if (pending === undefined) return
  clearTimeout(pending)
  agentTimers.delete(tabId)
}

export const useBrowserStore = create<BrowserState>((set, get) => ({
  open: false,
  width: 420,
  tabs: [],
  activeId: null,
  error: null,
  closedCount: 0,
  devToolsOpen: false,
  devToolsHeight: 240,
  profiles: [{ id: 'default', name: 'Default' }],
  selectedProfileId: 'default',
  toggleOpen: () => set((state) => ({ open: !state.open })),
  setWidth: (width) => set({ width: Math.min(Math.max(width, 280), window.innerWidth - 560) }),
  setTabs: (tabs) => set({ tabs }),
  setClosedCount: (closedCount) => set({ closedCount }),
  setProfiles: (profiles) =>
    set((state) => ({
      profiles,
      selectedProfileId: profiles.some((profile) => profile.id === state.selectedProfileId)
        ? state.selectedProfileId
        : 'default'
    })),
  selectProfile: (selectedProfileId) => set({ selectedProfileId }),
  setActive: (activeId) => set({ activeId }),
  setError: (error) => set({ error }),
  setDevToolsOpen: (devToolsOpen) => set({ devToolsOpen }),
  setDevToolsHeight: (devToolsHeight) =>
    set({ devToolsHeight: Math.min(Math.max(devToolsHeight, 120), Math.max(160, window.innerHeight - 320)) }),
  applyEvent: (tabId, event) => {
    const { tabs, activeId } = get()
    switch (event.type) {
      case 'created':
        if (!tabs.some((tab) => tab.id === tabId)) set({ tabs: [...tabs, event.tab] })
        break
      case 'closed': {
        clearAgentTimer(tabId)
        const remaining = tabs.filter((tab) => tab.id !== tabId)
        set({ tabs: remaining, activeId: activeId === tabId ? null : activeId, error: null })
        break
      }
      case 'closed-changed':
        set({ closedCount: event.count })
        break
      case 'navigated':
        set({ tabs: patchTab(tabs, tabId, { url: event.url, canGoBack: event.canGoBack, canGoForward: event.canGoForward }) })
        break
      case 'title':
        set({ tabs: patchTab(tabs, tabId, { title: event.title }) })
        break
      case 'favicon':
        set({ tabs: patchTab(tabs, tabId, { favicon: event.url }) })
        break
      case 'audio':
        set({ tabs: patchTab(tabs, tabId, { audio: event.audible, muted: event.muted }) })
        break
      case 'zoom':
        set({ tabs: patchTab(tabs, tabId, { zoomLevel: event.level }) })
        break
      case 'devtools':
        set({
          tabs: patchTab(tabs, tabId, { devToolsOpen: event.open }),
          devToolsOpen: activeId === tabId ? event.open : get().devToolsOpen
        })
        break
      case 'inspect':
        set({ tabs: patchTab(tabs, tabId, { inspecting: event.on }) })
        break
      case 'loading':
        set({
          tabs: patchTab(tabs, tabId, { loading: event.loading }),
          error: event.loading ? null : get().error
        })
        break
      case 'failed':
        if (activeId === tabId) set({ error: { tabId, description: event.description } })
        break
    }
  },
  markAgentActive: (tabId) => {
    clearAgentTimer(tabId)
    set({ tabs: patchTab(get().tabs, tabId, { agentActive: true }) })
    agentTimers.set(
      tabId,
      setTimeout(() => {
        agentTimers.delete(tabId)
        set({ tabs: patchTab(get().tabs, tabId, { agentActive: false }) })
      }, AGENT_ACTIVE_MS)
    )
  }
}))
