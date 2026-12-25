import { useEffect, useRef, useState } from 'react'
import { parentTabKey, useCenterProject, useTabsStore } from '../../stores/tabs'
import { isPhone } from '../../api/web'
import { useKanbanStore } from '../../stores/kanban'
import { projectKey, useSessionsStore } from '../../stores/sessions'
import { useT } from '../../lib/i18n'
import { persistPanel } from '../../stores/panels-prefs'
import { confirmDialog } from '../../components/ConfirmDialog'
import { kanbanThemeAccent } from '../../../../shared/kanban-theme'
import { advancedFlag } from '../../../../shared/advanced'
import { kanbanThemeVars } from '../../lib/appearance'
import type { KanbanBoard, KanbanCard, KanbanColumn } from '../../../../shared/kanban'
import type { KanbanBoardSummary, ProjectEntry } from '../../../../shared/ipc-contracts'
import { BADGE_CLASS, DOT_LABEL, cardDotOf, useCardDotInputs, type CardDotInputs } from '../../lib/kanban-card-dot'
import { CardDot } from './CardDot'
import { startKanbanLoop } from '../../lib/kanban-loop'
import {
  setColumnsCollapsed,
  toggleBoardExpanded,
  toggleColumnCollapsed,
  useBoardExpanded,
  useBoardTheme,
  useColumnCollapsed,
} from '../../lib/kanban-tree-prefs'

/** Кружки свёрнутой колонки: сколько задач каждого цвета ждут внимания (как бейджи у проектов). */
function countCardDots(cards: KanbanCard[], boardId: string, inputs: CardDotInputs): { cls: string; label: string; count: number }[] {
  const groups = new Map<string, { cls: string; label: string; count: number }>()
  for (const card of cards) {
    const hit = cardDotOf(card, boardId, inputs)
    if (hit === null) continue
    const existing = groups.get(hit.dot)
    if (existing === undefined) groups.set(hit.dot, { cls: BADGE_CLASS[hit.dot], label: DOT_LABEL[hit.dot], count: 1 })
    else existing.count += 1
  }
  return [...groups.values()]
}

/** Колонка первым уровнем дерева + её задачи вторым; сворачивается своим шевроном. */
function ColumnRow({
  project,
  boardId,
  boardName,
  multiBoard,
  loopsEnabled,
  column,
  index,
  cards,
  otherColumns,
  onReload,
  onOpen,
  onOpenCard,
}: {
  project: ProjectEntry
  boardId: string
  boardName: string
  multiBoard: boolean
  loopsEnabled: boolean
  column: KanbanColumn
  index: number
  cards: KanbanCard[]
  otherColumns: { id: string; name: string }[]
  onReload: () => void
  onOpen?: () => void
  onOpenCard: (cardId: string, title: string) => void
}): React.JSX.Element {
  const t = useT()
  const theme = useBoardTheme(project)
  const collapsed = useColumnCollapsed(project, boardId, column.id)
  const inputs = useCardDotInputs(project)
  const accent = theme === null ? undefined : kanbanThemeAccent(theme, index)
  const dots = collapsed ? countCardDots(cards, boardId, inputs) : null
  const [menuOpen, setMenuOpen] = useState(false)
  const [moveTargets, setMoveTargets] = useState(false)
  const menuRef = useRef<HTMLSpanElement | null>(null)

  useEffect(() => {
    if (!menuOpen) return
    const onDown = (e: MouseEvent): void => {
      if (menuRef.current !== null && !menuRef.current.contains(e.target as HTMLElement)) {
        setMenuOpen(false)
        setMoveTargets(false)
      }
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        setMenuOpen(false)
        setMoveTargets(false)
      }
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [menuOpen])

  const moveCards = (targetColumnId: string): void => {
    void window.piwright.kanbanColumnCardsMove(project, boardId, { id: column.id, targetColumnId }).then(() => {
      setMenuOpen(false)
      setMoveTargets(false)
      onReload()
    })
  }

  const startLoop = async (mode: 'while' | 'count'): Promise<void> => {
    setMenuOpen(false)
    setMoveTargets(false)
    const prompt = multiBoard
      ? t('Kanban. Take a task from the {name} column on the {board} board and complete it', { name: column.name, board: boardName })
      : t('Kanban. Take a task from the {name} column and complete it', { name: column.name })
    const exit =
      mode === 'while'
        ? multiBoard
          ? t('The kanban column {name} on the {board} board has no tasks', { name: column.name, board: boardName })
          : t('The kanban column {name} has no tasks', { name: column.name })
        : ''
    await startKanbanLoop(project, prompt, exit, Math.max(1, cards.length - 1))
    onOpen?.()
  }

  return (
    <div className="kanban-tree-group">
      <div className="kanban-tree-col">
        <button
          className="expand"
          title={collapsed ? t('Expand column') : t('Collapse column')}
          onClick={() => toggleColumnCollapsed(project, boardId, column.id)}
        >
          {collapsed ? '▸' : '▾'}
        </button>
        <span className="kanban-col-accent" style={accent === undefined ? undefined : { background: accent }} />
        <span className="kanban-tree-col-name" title={column.name}>
          {column.name}
        </span>
        {collapsed &&
          dots?.map((badge) => (
            <span key={badge.cls} className={`proj-badge ${badge.cls}`} title={t(badge.label)}>
              {badge.count}
            </span>
          ))}
        <span className="kanban-board-count">{cards.length}</span>
        <span className="menu-wrap" ref={menuOpen ? menuRef : undefined}>
          <button
            className="kanban-col-action"
            title={t('Column menu')}
            onClick={() => {
              setMenuOpen((open) => !open)
              setMoveTargets(false)
            }}
          >
            ⋯
          </button>
          {menuOpen && (
            <div className="project-menu">
              {moveTargets ? (
                otherColumns.map((target) => (
                  <button key={target.id} className="project-menu-item" onClick={() => moveCards(target.id)}>
                    {target.name}
                  </button>
                ))
              ) : (
                <>
                  {loopsEnabled && (
                    <>
                      <button className="project-menu-item" onClick={() => void startLoop('while')}>
                        {t('Loop: while there are tasks')}
                      </button>
                      <button className="project-menu-item" onClick={() => void startLoop('count')}>
                        {t('Loop: exact count')}
                      </button>
                      <div className="project-menu-sep" />
                    </>
                  )}
                  <button className="project-menu-item" disabled={otherColumns.length === 0} onClick={() => setMoveTargets(true)}>
                    {t('Move tasks to...')}
                  </button>
                </>
              )}
            </div>
          )}
        </span>
      </div>
      {!collapsed &&
        cards.map((card) => (
          <div key={card.id} className="kanban-tree-card" title={card.title} onClick={() => onOpenCard(card.id, card.title)}>
            <CardDot card={card} boardId={boardId} inputs={inputs} />
            <span className="kanban-tree-card-title">{card.title}</span>
          </div>
        ))}
    </div>
  )
}

/** Дерево задач раскрытой доски. */
function BoardTree({
  project,
  boardId,
  boardName,
  multiBoard,
  loopsEnabled,
  rev,
  onOpenCard,
  onOpen,
}: {
  project: ProjectEntry
  boardId: string
  boardName: string
  multiBoard: boolean
  loopsEnabled: boolean
  rev: number
  onOpenCard: (cardId: string, title: string) => void
  onOpen?: () => void
}): React.JSX.Element {
  const [data, setData] = useState<KanbanBoard | null>(null)
  const [tick, setTick] = useState(0)
  useEffect(() => {
    let cancelled = false
    void window.piwright.kanbanBoardGet(project, boardId).then((result) => {
      if (cancelled || !result.ok) return
      setData(result.board)
    })
    return () => {
      cancelled = true
    }
  }, [project, boardId, rev, tick])
  if (data === null) return <div className="panel-hint">…</div>
  return (
    <div className="kanban-tree">
      {data.columns.map((column, index) => (
        <ColumnRow
          key={column.id}
          project={project}
          boardId={data.id}
          boardName={boardName}
          multiBoard={multiBoard}
          loopsEnabled={loopsEnabled}
          column={column}
          index={index}
          cards={data.cards.filter((card) => card.columnId === column.id).sort((a, b) => a.order - b.order)}
          otherColumns={data.columns.filter((item) => item.id !== column.id).map((item) => ({ id: item.id, name: item.name }))}
          onReload={() => setTick((value) => value + 1)}
          onOpen={onOpen}
          onOpenCard={onOpenCard}
        />
      ))}
    </div>
  )
}

function BoardRow({
  project,
  board,
  multiBoard,
  loopsEnabled,
  renaming,
  renameText,
  onRenameText,
  onStartRename,
  onSubmitRename,
  onCancelRename,
  menuOpen,
  onToggleMenu,
  menuRef,
  onOpen,
}: {
  project: ProjectEntry
  board: KanbanBoardSummary
  multiBoard: boolean
  loopsEnabled: boolean
  renaming: boolean
  renameText: string
  onRenameText: (text: string) => void
  onStartRename: () => void
  onSubmitRename: (name: string) => void
  onCancelRename: () => void
  menuOpen: boolean
  onToggleMenu: () => void
  menuRef: React.Ref<HTMLSpanElement>
  onOpen?: () => void
}): React.JSX.Element {
  const t = useT()
  const expanded = useBoardExpanded(project, board.id)

  const collapseAll = async (collapsed: boolean): Promise<void> => {
    onToggleMenu()
    const result = await window.piwright.kanbanBoardGet(project, board.id)
    if (!result.ok || result.board === null) return
    setColumnsCollapsed(project, board.id, result.board.columns.map((column) => column.id), collapsed)
  }

  const deleteBoard = async (): Promise<void> => {
    onToggleMenu()
    const ok = await confirmDialog({ message: t('Delete board "{name}"?', { name: board.name }), confirmLabel: t('Delete'), danger: true })
    if (!ok) return
    void useKanbanStore.getState().remove(project, board.id)
  }

  const openCard = (cardId: string, title: string): void => {
    const tabs = useTabsStore.getState()
    tabs.setActiveProject(parentTabKey(project))
    if (isPhone) {
      tabs.openTab(project, { kind: 'task', boardId: board.id, title, taskId: cardId })
      onOpen?.()
      return
    }
    tabs.openTab(project, { kind: 'kanban', boardId: board.id, title: board.name })
    useKanbanStore.getState().setOpenCard(`${projectKey(project)}\u0000${board.id}`, cardId)
    onOpen?.()
  }

  if (renaming) {
    return (
      <input
        className="kanban-name-input"
        autoFocus
        value={renameText}
        onChange={(e) => onRenameText(e.target.value)}
        onBlur={() => onSubmitRename(renameText)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') onSubmitRename(renameText)
          if (e.key === 'Escape') onCancelRename()
        }}
      />
    )
  }

  return (
    <div className="kanban-tree-board">
      <div className="kanban-board-row">
        <button className="expand" title={t('Tasks tree')} onClick={() => toggleBoardExpanded(project, board.id)}>
          {expanded ? '▾' : '▸'}
        </button>
        <button
          className="kanban-board-name"
          title={t('Open board')}
          onClick={() => {
            if (isPhone) {
              toggleBoardExpanded(project, board.id)
              return
            }
            useTabsStore.getState().openTab(project, { kind: 'kanban', boardId: board.id, title: board.name })
            onOpen?.()
          }}
        >
          {board.name}
        </button>
        <span className="kanban-board-count">{board.cards}</span>
        <span className="menu-wrap" ref={menuOpen ? menuRef : undefined}>
          <button className="kanban-board-action" title={t('Board menu')} onClick={onToggleMenu}>
            ⋯
          </button>
          {menuOpen && (
            <div className="project-menu">
              <button className="project-menu-item" onClick={onStartRename}>
                <span className="kanban-menu-glyph">✎</span>
                {t('Rename')}
              </button>
              <button className="project-menu-item" onClick={() => void collapseAll(true)}>
                <span className="kanban-menu-glyph">⊟</span>
                {t('Collapse all columns')}
              </button>
              <button className="project-menu-item" onClick={() => void collapseAll(false)}>
                <span className="kanban-menu-glyph">⊞</span>
                {t('Expand all columns')}
              </button>
              <div className="project-menu-sep" />
              <button className="project-menu-item danger" onClick={() => void deleteBoard()}>
                <span className="kanban-menu-glyph">✕</span>
                {t('Delete board')}
              </button>
            </div>
          )}
        </span>
      </div>
      {expanded && (
        <BoardTree
          project={project}
          boardId={board.id}
          boardName={board.name}
          multiBoard={multiBoard}
          loopsEnabled={loopsEnabled}
          rev={board.rev}
          onOpenCard={openCard}
          onOpen={onOpen}
        />
      )}
    </div>
  )
}

/** Панель досок канбана (правый рельс): список досок проекта, добавить, меню «...»
 *  (переименовать / свернуть все / удалить) и раскрытие дерева задач. */
export function KanbanPanel({ fill = false, onOpen }: { fill?: boolean; onOpen?: () => void } = {}): React.JSX.Element {
  const project = useCenterProject()
  const boardTheme = useBoardTheme(project)
  const width = useKanbanStore((s) => s.width)
  const boards = useKanbanStore((s) => s.boards)
  const loading = useKanbanStore((s) => s.loading)
  const error = useKanbanStore((s) => s.error)
  const loopsEnabled = useSessionsStore((s) => s.settings !== null && project !== null && advancedFlag(s.settings, project, 'loopsEnabled'))
  const multiBoard = boards.length > 1
  const t = useT()
  const [adding, setAdding] = useState(false)
  const [newName, setNewName] = useState('')
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameText, setRenameText] = useState('')
  const [menuBoardId, setMenuBoardId] = useState<string | null>(null)
  const menuRef = useRef<HTMLSpanElement | null>(null)

  useEffect(() => {
    useKanbanStore.getState().setProject(project)
  }, [project])

  // Агент мутирует доску через pi-расширение напрямую (мимо renderer) — summary и дерево
  // задачи свежие только поллингом; rev в summary перезапускает загрузку дерева.
  useEffect(() => {
    if (project === null) return
    const timer = window.setInterval(() => {
      void useKanbanStore.getState().refresh(project)
    }, 3000)
    return () => window.clearInterval(timer)
  }, [project])

  useEffect(() => {
    if (menuBoardId === null) return
    const onDown = (e: MouseEvent): void => {
      if (menuRef.current !== null && !menuRef.current.contains(e.target as HTMLElement)) setMenuBoardId(null)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setMenuBoardId(null)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [menuBoardId])

  const startResize = (down: React.MouseEvent): void => {
    down.preventDefault()
    const move = (e: MouseEvent): void => useKanbanStore.getState().setWidth(window.innerWidth - e.clientX)
    const up = (): void => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      document.body.style.userSelect = ''
      document.body.style.cursor = ''
      persistPanel('kanban', { width: useKanbanStore.getState().width })
    }
    document.body.style.userSelect = 'none'
    document.body.style.cursor = 'col-resize'
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  const submitCreate = (): void => {
    const name = newName.trim()
    setAdding(false)
    setNewName('')
    if (name.length === 0 || project === null) return
    void useKanbanStore.getState().create(project, name)
  }

  const submitRename = (name: string): void => {
    const id = renamingId
    setRenamingId(null)
    setRenameText('')
    if (name.trim().length === 0 || id === null || project === null) return
    void useKanbanStore.getState().rename(project, id, name.trim())
  }

  return (
    <aside className={`kanban-panel${fill ? ' fill' : ''}`} style={fill ? kanbanThemeVars(boardTheme) : { width, ...kanbanThemeVars(boardTheme) }}>
      {!fill && <div className="git-resizer" onMouseDown={startResize} />}
      <div className="git-head">
        <span>{t('Kanban')}</span>
        <span className="spacer" />
        <button
          className="kanban-add"
          title={t('New board')}
          onClick={() => {
            setAdding(true)
            setNewName('')
          }}
        >
          +
        </button>
        {!fill && (
        <button
          className="icon"
          title={t('Collapse panel')}
          onClick={() => {
            useKanbanStore.getState().toggleOpen()
            persistPanel('kanban', { open: false })
          }}
        >
          −
        </button>
        )}
      </div>
      <div className="kanban-body">
        {adding && (
          <input
            className="kanban-name-input"
            autoFocus
            placeholder={t('Board name')}
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            onBlur={submitCreate}
            onKeyDown={(e) => {
              if (e.key === 'Enter') submitCreate()
              if (e.key === 'Escape') setAdding(false)
            }}
          />
        )}
        {error !== null && (
          <div className="git-error">
            <span>{error}</span>
          </div>
        )}
        {loading && boards.length === 0 ? (
          <div className="panel-hint">…</div>
        ) : boards.length === 0 ? (
          <div className="panel-hint">{t('No boards yet')}</div>
        ) : (
          boards.map((board) =>
            project === null ? null : (
              <BoardRow
                key={board.id}
                project={project}
                board={board}
                multiBoard={multiBoard}
                loopsEnabled={loopsEnabled}
                renaming={renamingId === board.id}
                renameText={renamingId === board.id ? renameText : ''}
                onStartRename={() => {
                  setMenuBoardId(null)
                  setRenamingId(board.id)
                  setRenameText(board.name)
                }}
                onRenameText={setRenameText}
                onSubmitRename={submitRename}
                onCancelRename={() => {
                  setRenamingId(null)
                  setRenameText('')
                }}
                menuOpen={menuBoardId === board.id}
                onToggleMenu={() => setMenuBoardId((current) => (current === board.id ? null : board.id))}
                menuRef={menuRef}
                onOpen={onOpen}
              />
            ),
          )
        )}
      </div>
    </aside>
  )
}
