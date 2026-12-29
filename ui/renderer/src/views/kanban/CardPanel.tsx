import { useEffect, useRef, useState } from 'react'
import type { KanbanBlockRef, KanbanBoard, KanbanCard, KanbanChecklistItem, KanbanCommitRef } from '../../../../shared/kanban'
import { isStaleRevErrorText } from '../../../../shared/kanban'
import type { KanbanMutationResult, ProjectEntry } from '../../../../shared/ipc-contracts'
import { ATTACHMENT_MAX_DECODED_BYTES, base64FromBytesAsync } from '../../../../shared/attachments'
import { useGitLogStore } from '../../stores/gitlog'
import { useTabsStore } from '../../stores/tabs'
import { useTerminalStore } from '../../stores/terminal'
import { persistPanel } from '../../stores/panels-prefs'
import { projectKey } from '../../stores/sessions'
import { useLang, useT } from '../../lib/i18n'
import { startCardSession } from '../../lib/kanban-loop'
import { confirmDialog } from '../../components/ConfirmDialog'
import { Lightbox } from '../../components/Lightbox'
import { RichText, SessionChip } from '../../components/LinkChips'
import { TokenField } from '../../components/TokenField'
import { isPhone } from '../../api/web'
import { useEscape } from '../../lib/escape'

/** dataUrl превью по пути вложения — кэш на модуль, чтобы не перечитывать файл. */
const thumbCache = new Map<string, string>()

function KanbanThumb({ project, path, onOpen }: { project: ProjectEntry; path: string; onOpen: (src: string) => void }): React.JSX.Element {
  const [src, setSrc] = useState(() => thumbCache.get(path) ?? '')
  useEffect(() => {
    if (src !== '') return
    let cancelled = false
    void window.piwright.kanbanAttachmentGet(project, path).then((res) => {
      if (cancelled || !res.ok || res.dataUrl === '') return
      thumbCache.set(path, res.dataUrl)
      setSrc(res.dataUrl)
    })
    return () => {
      cancelled = true
    }
  }, [project, path, src])
  if (src === '') return <div className="board-thumb loading" />
  return <img className="board-thumb" src={src} alt={path} onClick={() => onOpen(src)} />
}

/** Чип коммита: первый клик — док «История Git» + выделение коммита, повторный —
 *  дифф первого файла коммита во вкладке. */
function CommitChip({ project, commit, at }: { project: ProjectEntry; commit: KanbanCommitRef; at?: string }): React.JSX.Element {
  const lang = useLang()
  const when = at === undefined ? '' : ` · ${new Date(at).toLocaleString(lang === 'ru' ? 'ru-RU' : 'en-US')}`
  const open = (): void => {
    const gl = useGitLogStore.getState()
    if (!gl.open) {
      if (useTerminalStore.getState().open) {
        useTerminalStore.getState().toggleOpen()
        persistPanel('terminal', { open: false })
      }
      gl.toggleOpen()
      persistPanel('gitlog', { open: true })
    }
    gl.setProject(project)
    void gl.refresh(project)
    if (gl.selectedHash === commit.hash) {
      const file = gl.files[0]
      if (file !== undefined) useTabsStore.getState().openTab(project, { kind: 'diff', path: file.path, hash: commit.hash })
    } else {
      void gl.select(project, commit.hash)
    }
  }
  return (
    <span className="board-chip commit" title={`${commit.message}${when}`} onClick={open}>
      {commit.hash.slice(0, 7)}
    </span>
  )
}

function BlockRow({ item, board, onOpenCard, children }: {
  item: KanbanBlockRef
  board: KanbanBoard
  onOpenCard?: (cardId: string) => void
  children?: React.ReactNode
}): React.JSX.Element {
  const t = useT()
  const project = item.project
  const external = project !== undefined
  const sameBoard = !external && item.boardId === undefined
  const liveTitle = sameBoard ? board.cards.find((c) => c.id === item.cardId)?.title ?? item.title : item.title
  const projectBase = external ? project.split(/[\\/]+/).filter(Boolean).pop() ?? project : ''
  const openable = sameBoard && onOpenCard !== undefined
  return (
    <div className={external ? 'board-block-item external' : 'board-block-item'}>
      {external && (
        <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
          <path
            d="M6.5 2.5H2.5v11h11v-4M9.5 1.5h5v5M14.5 1.5 7.5 8.5"
            stroke="currentColor"
            strokeWidth="1.3"
            fill="none"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      )}
      <span
        className={openable ? 'board-block-text clickable' : 'board-block-text'}
        title={openable ? t('Open card') : undefined}
        onClick={openable ? () => onOpenCard(item.cardId) : undefined}
      >
        {liveTitle}
      </span>
      {external && (
        <span className="board-block-project" title={project}>
          {projectBase}
        </span>
      )}
      {!external && item.boardId !== undefined && (
        <span className="board-block-project" title={t('Other board')}>
          {item.boardId}
        </span>
      )}
      {children}
    </div>
  )
}

/** Содержимое карточки: заголовок, описание, лента активности, рейл (колонка, вложения,
 *  сессии, коммиты), поле комментария. Общая для модалки на доске и вкладки задачи.
 *  Escape закрывает лайтбокс, иначе вызывает onRequestClose; после удаления карточки — onDeleted. */
export function CardPanel({
  project,
  board,
  cardId,
  apply,
  onError,
  onRequestClose,
  onDeleted,
  onOpenInTab,
  onOpenCard,
}: {
  project: ProjectEntry
  board: KanbanBoard
  cardId: string
  apply: (result: KanbanMutationResult) => void
  onError: (message: string) => void
  onRequestClose: () => void
  onDeleted: () => void
  /** Board modal only. Task tab omits this, so the expand button stays hidden. */
  onOpenInTab?: (title: string) => void
  onOpenCard?: (cardId: string) => void
}): React.JSX.Element {
  const t = useT()
  const lang = useLang()
  const card = board.cards.find((item) => item.id === cardId)
  const [title, setTitle] = useState(card?.title ?? '')
  const [description, setDescription] = useState(card?.description ?? '')
  const commentDraftKey = `piwright.comment-draft.${projectKey(project)}.${board.id}.${cardId}`
  const [comment, setComment] = useState(() => localStorage.getItem(commentDraftKey) ?? '')
  const [editingCommentId, setEditingCommentId] = useState<string | null>(null)
  const [editCommentText, setEditCommentText] = useState('')
  const [checklistDraft, setChecklistDraft] = useState('')
  const [editingItemId, setEditingItemId] = useState<string | null>(null)
  const [editItemText, setEditItemText] = useState('')
  const [blocksDraft, setBlocksDraft] = useState('')
  const [blocksError, setBlocksError] = useState<string | null>(null)
  const [pendingImages, setPendingImages] = useState<{ name: string; path: string }[]>([])
  const [lightbox, setLightbox] = useState<string | null>(null)
  const lightboxRef = useRef<string | null>(null)
  const uploadingRef = useRef(false)
  const cardFileRef = useRef<HTMLInputElement | null>(null)
  const commentFileRef = useRef<HTMLInputElement | null>(null)
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const scrollOnCommentRef = useRef(false)
  const detailsRef = useRef({ title, description, card, board })
  const saveTimerRef = useRef<number | null>(null)
  useEffect(() => {
    detailsRef.current = { title, description, card, board }
  })

  useEffect(() => {
    if (!scrollOnCommentRef.current) return
    scrollOnCommentRef.current = false
    bodyRef.current?.scrollTo({ top: bodyRef.current.scrollHeight })
  }, [card?.comments.length])

  const setLightboxSafe = (src: string | null): void => {
    lightboxRef.current = src
    setLightbox(src)
  }

  useEscape(() => {
    if (lightboxRef.current !== null) {
      setLightboxSafe(null)
      return
    }
    onRequestClose()
  })

  /** Мутация карточки с авто-повтором при устаревшем rev: пока агент пишет в доску,
   *  перечитываем доску и повторяем дельту против свежей карточки (до 4 попыток).
   *  null — карточка исчезла или изменений нет, apply не нужен. */
  const runCardOp = async (
    op: (board: KanbanBoard, card: KanbanCard) => Promise<KanbanMutationResult | null>,
  ): Promise<KanbanMutationResult | null> => {
    let result: KanbanMutationResult | null = null
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const { card, board } = detailsRef.current
      if (card === undefined) return null
      result = await op(board, card)
      if (result === null || result.ok || !isStaleRevErrorText(result.error)) return result
      const fresh = await window.piwright.kanbanBoardGet(project, board.id)
      if (!fresh.ok || fresh.board === null) return result
      const freshCard = fresh.board.cards.find((item) => item.id === cardId)
      if (freshCard === undefined) return result
      detailsRef.current = { ...detailsRef.current, card: freshCard, board: fresh.board }
    }
    return result
  }

  /** Сохранение по актуальным значениям из detailsRef — можно вызывать из таймера и при размонтировании. */
  const saveDetailsNow = async (): Promise<void> => {
    const result = await runCardOp(async (board, card) => {
      const nextTitle = detailsRef.current.title.trim()
      const description = detailsRef.current.description
      if (nextTitle === card.title && description === card.description) return null
      return window.piwright.kanbanCardUpdate(project, board.id, {
        id: card.id,
        ...(nextTitle.length > 0 && nextTitle !== card.title ? { title: nextTitle } : {}),
        ...(description !== card.description ? { description } : {}),
        rev: board.rev,
      })
    })
    if (result !== null) apply(result)
  }

  const cancelDetailsSave = (): void => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }
  }

  /** Автосохранение при вводе (debounce 2 с). */
  const scheduleDetailsSave = (): void => {
    cancelDetailsSave()
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null
      void saveDetailsNow()
    }, 2000)
  }

  const saveDetails = async (): Promise<void> => {
    cancelDetailsSave()
    await saveDetailsNow()
  }

  // Ctrl+Tab и закрытие вкладки размонтируют панель без blur — сохраняем черновик при размонтировании.
  useEffect(() => {
    return () => {
      cancelDetailsSave()
      void saveDetailsNow()
    }
  }, [])

  if (card === undefined) return <></>

  const uploadFiles = async (files: File[]): Promise<{ name: string; path: string }[]> => {
    if (uploadingRef.current || files.length === 0) return []
    uploadingRef.current = true
    const uploaded: { name: string; path: string }[] = []
    for (const file of files) {
      try {
        const bytes = new Uint8Array(await file.arrayBuffer())
        if (bytes.byteLength > ATTACHMENT_MAX_DECODED_BYTES) {
          onError('Attachment is too large (limit is 32 MiB)')
          continue
        }
        const res = await window.piwright.kanbanAttachmentPut(project, file.name.length > 0 ? file.name : 'pasted.png', await base64FromBytesAsync(bytes))
        if (res.ok) uploaded.push({ name: res.name, path: res.path })
        else onError(res.error ?? 'Upload failed')
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err))
      }
    }
    uploadingRef.current = false
    return uploaded
  }

  const addCardImages = (files: File[]): void => {
    void uploadFiles(files).then((uploaded) => {
      if (uploaded.length === 0) return
      const paths = uploaded.map((item) => item.path)
      void runCardOp(async (board, card) =>
        window.piwright.kanbanCardUpdate(project, board.id, { id: card.id, images: [...card.images, ...paths], rev: board.rev }),
      ).then((result) => {
        if (result !== null) apply(result)
      })
    })
  }

  const removeCardImage = (path: string): void => {
    void runCardOp(async (board, card) =>
      window.piwright.kanbanCardUpdate(project, board.id, { id: card.id, images: card.images.filter((item) => item !== path), rev: board.rev }),
    ).then((result) => {
      if (result !== null) apply(result)
    })
  }

  const addCommentImages = (files: File[]): void => {
    void uploadFiles(files).then((uploaded) => {
      if (uploaded.length === 0) return
      setPendingImages((prev) => [...prev, ...uploaded])
    })
  }

  const pasteImages = (e: React.ClipboardEvent): void => {
    const files = Array.from(e.clipboardData.items)
      .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
      .map((item) => item.getAsFile())
      .filter((file): file is File => file !== null)
    if (files.length === 0) return
    e.preventDefault()
    if (e.target instanceof HTMLTextAreaElement && e.target.classList.contains('board-comment-input')) addCommentImages(files)
    else addCardImages(files)
  }

  const addComment = async (): Promise<void> => {
    const text = comment.trim()
    if (text.length === 0 && pendingImages.length === 0) return
    setComment('')
    localStorage.removeItem(commentDraftKey)
    const images = pendingImages.map((item) => item.path)
    setPendingImages([])
    scrollOnCommentRef.current = true
    const result = await window.piwright.kanbanCardComment(project, board.id, { cardId: card.id, text, images })
    apply(result)
  }

  const startEditComment = (item: { id: string; text: string }): void => {
    setEditingCommentId(item.id)
    setEditCommentText(localStorage.getItem(`${commentDraftKey}:edit:${item.id}`) ?? item.text)
  }

  const cancelEditComment = (): void => {
    if (editingCommentId !== null) localStorage.removeItem(`${commentDraftKey}:edit:${editingCommentId}`)
    setEditingCommentId(null)
    setEditCommentText('')
  }

  const saveEditComment = async (): Promise<void> => {
    if (editingCommentId === null) return
    const text = editCommentText.trim()
    if (text.length === 0) return
    const commentId = editingCommentId
    const result = await runCardOp((board, card) =>
      window.piwright.kanbanCommentUpdate(project, board.id, {
        cardId: card.id,
        commentId,
        text,
        rev: board.rev,
      }),
    )
    cancelEditComment()
    if (result !== null) apply(result)
  }

  const removeComment = async (commentId: string): Promise<void> => {
    const ok = await confirmDialog({
      message: t('Delete comment?'),
      confirmLabel: t('Delete'),
      danger: true,
    })
    if (!ok) return
    apply(await window.piwright.kanbanCommentDelete(project, board.id, card.id, commentId))
  }

  const moveCardToColumn = (columnId: string): void => {
    if (columnId === card.columnId) return
    void window.piwright.kanbanCardMove(project, board.id, { id: card.id, columnId }).then(apply)
  }

  const checklistOp = (
    op: 'add' | 'update' | 'remove' | 'toggle',
    payload: { items?: string[]; itemId?: string; text?: string; done?: boolean },
  ): void => {
    void runCardOp(async (board, card) =>
      window.piwright.kanbanChecklistUpdate(project, board.id, {
        cardId: card.id,
        op,
        ...payload,
        rev: board.rev,
      }),
    ).then((result) => {
      if (result !== null) apply(result)
    })
  }

  const addChecklistItems = (): void => {
    const texts = checklistDraft
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
    if (texts.length === 0) return
    setChecklistDraft('')
    checklistOp('add', { items: texts })
  }

  const startEditItem = (item: KanbanChecklistItem): void => {
    setEditingItemId(item.id)
    setEditItemText(item.text)
  }

  const saveEditItem = (): void => {
    const text = editItemText.trim()
    const itemId = editingItemId
    setEditingItemId(null)
    setEditItemText('')
    if (itemId === null || text.length === 0) return
    checklistOp('update', { itemId, text })
  }

  const blocksOp = (
    op: 'add' | 'remove',
    payload: { targets?: { cardId: string; board?: string }[]; itemId?: string },
  ): void => {
    void runCardOp(async (board, card) =>
      window.piwright.kanbanBlocksUpdate(project, board.id, {
        cardId: card.id,
        op,
        ...payload,
        rev: board.rev,
      }),
    ).then((result) => {
      if (result !== null) apply(result)
    })
  }

  const addBlockTarget = (): void => {
    const query = blocksDraft.trim()
    if (query.length === 0) return
    const byId = board.cards.find((item) => item.id === query)
    const byTitle = byId === undefined ? board.cards.filter((item) => item.title.toLowerCase() === query.toLowerCase()) : []
    const target = byId ?? (byTitle.length === 1 ? byTitle[0] : undefined)
    if (target === undefined) {
      setBlocksError(byTitle.length > 1 ? t('Ambiguous title') : t('Task not found'))
      return
    }
    setBlocksDraft('')
    setBlocksError(null)
    blocksOp('add', { targets: [{ cardId: target.id }] })
  }

  const removeCard = async (): Promise<void> => {
    const ok = await confirmDialog({
      message: t('Delete card "{title}"?', { title: card.title }),
      confirmLabel: t('Delete'),
      danger: true,
    })
    if (!ok) return
    apply(await window.piwright.kanbanCardDelete(project, board.id, card.id))
    onDeleted()
  }

  const locale = lang === 'ru' ? 'ru-RU' : 'en-US'

  return (
    <div className="board-modal board-card-modal" onPaste={pasteImages}>
      <header className="board-modal-head">
        <input
          className="board-modal-title"
          value={title}
          onChange={(e) => {
            setTitle(e.target.value)
            scheduleDetailsSave()
          }}
          onBlur={() => void saveDetails()}
          onKeyDown={(e) => {
            if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
          }}
        />
        <button
          className="board-head-run"
          title={t('Run in new session')}
          onClick={() => void startCardSession(project, board, card, t)}
        >
          <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M5 3.2 12.6 8 5 12.8z" fill="currentColor" />
          </svg>
        </button>
        {onOpenInTab !== undefined && (
          <button className="board-head-expand" title={t('Open in separate tab')} onClick={() => onOpenInTab(title)}>
            <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
              <path
                d="M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4"
                stroke="currentColor"
                strokeWidth="1.3"
                fill="none"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        )}
        <button className="board-head-danger" title={t('Delete card')} onClick={() => void removeCard()}>
          🗑
        </button>
        <button className="settings-close" title={t('Close')} onClick={onRequestClose}>
          ×
        </button>
      </header>
      {isPhone && (
        <div className="board-modal-column">
          <span className="board-section-label">{t('Column')}</span>
          <select
            className="board-column-select"
            title={t('Move to column')}
            value={card.columnId}
            onChange={(e) => moveCardToColumn(e.target.value)}
          >
            {board.columns.map((column) => (
              <option key={column.id} value={column.id}>
                {column.name}
              </option>
            ))}
          </select>
        </div>
      )}
      <div className="board-card-split">
        <div className="board-modal-body" ref={bodyRef}>
          <div className="board-section-label">{t('Description')}</div>
          <TokenField
            className="board-modal-description"
            project={project}
            placeholder={t('Description')}
            value={description}
            onChange={(e) => {
              setDescription(e.target.value)
              scheduleDetailsSave()
            }}
            onBlur={() => void saveDetails()}
          />
          <div className="board-checklist-section">
            <span className="board-section-label">
              {t('Checklist')}{' '}
              {(card.checklist?.length ?? 0) > 0 && (
                <span className="board-section-count">
                  ({card.checklist!.filter((item) => item.done).length}/{card.checklist!.length})
                </span>
              )}
            </span>
            <div className="board-checklist-list">
              {card.checklist?.map((item) => (
                <div key={item.id} className={item.done ? 'board-checklist-item done' : 'board-checklist-item'}>
                  <input
                    type="checkbox"
                    checked={item.done}
                    onChange={(e) => checklistOp('toggle', { itemId: item.id, done: e.target.checked })}
                  />
                  {editingItemId === item.id ? (
                    <input
                      className="board-checklist-edit"
                      value={editItemText}
                      autoFocus
                      onChange={(e) => setEditItemText(e.target.value)}
                      onBlur={saveEditItem}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') saveEditItem()
                        if (e.key === 'Escape') {
                          e.stopPropagation()
                          setEditingItemId(null)
                          setEditItemText('')
                        }
                      }}
                    />
                  ) : (
                    <span className="board-checklist-text" title={t('Edit')} onClick={() => startEditItem(item)}>
                      {item.text}
                    </span>
                  )}
                  <button
                    className="board-checklist-remove"
                    title={t('Delete')}
                    onClick={() => checklistOp('remove', { itemId: item.id })}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
            <input
              className="board-checklist-add"
              placeholder={t('Add checklist item')}
              value={checklistDraft}
              onChange={(e) => setChecklistDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') addChecklistItems()
              }}
            />
          </div>
          <div className="board-blocks-section">
            <span className="board-section-label">
              {t('Blocks')}{' '}
              {(card.blocks?.length ?? 0) > 0 && <span className="board-section-count">({card.blocks!.length})</span>}
            </span>
            <div className="board-blocks-list">
              {card.blocks?.map((item) => (
                <BlockRow key={item.id} item={item} board={board} onOpenCard={onOpenCard}>
                  <button
                    className="board-checklist-remove"
                    title={t('Delete')}
                    onClick={() => blocksOp('remove', { itemId: item.id })}
                  >
                    ×
                  </button>
                </BlockRow>
              ))}
            </div>
            <input
              className="board-block-add"
              placeholder={t('Block a task by id or title')}
              value={blocksDraft}
              onChange={(e) => {
                setBlocksDraft(e.target.value)
                setBlocksError(null)
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') addBlockTarget()
              }}
            />
            {blocksError !== null && <div className="board-blocks-error">{blocksError}</div>}
          </div>
          {(card.blockedBy?.length ?? 0) > 0 && (
            <div className="board-blocks-section">
              <span className="board-section-label">
                {t('Blocked by')} <span className="board-section-count">({card.blockedBy!.length})</span>
              </span>
              <div className="board-blocks-list">
                {card.blockedBy!.map((item) => (
                  <BlockRow key={item.id} item={item} board={board} onOpenCard={onOpenCard} />
                ))}
              </div>
            </div>
          )}
          {(card.qa?.length ?? 0) > 0 && (
            <div className="board-qa-section">
              <span className="board-section-label">{t('Q&A')}</span>
              <div className="board-qa-list">
                {card.qa?.map((item) => (
                  <div key={item.id} className="board-qa-item" title={new Date(item.at).toLocaleString(locale)}>
                    <div className="board-qa-question">{item.question}</div>
                    <div className="board-qa-answer">{item.answer}</div>
                  </div>
                ))}
              </div>
            </div>
          )}
          <div className="board-section-label">
            {t('Activity')} <span className="board-section-count">({card.comments.length})</span>
          </div>
          <div className="board-feed">
            {card.comments.map((item) => (
              <div key={item.id} className="board-feed-item">
                <div className={item.author === 'agent' ? 'board-feed-avatar agent' : 'board-feed-avatar user'}>
                  {(item.author === 'agent' ? t('Agent') : t('You')).charAt(0)}
                </div>
                <div className="board-feed-main">
                  <div className="board-feed-head">
                    <span className="board-feed-name">{item.author === 'agent' ? t('Agent') : t('You')}</span>
                    {item.author === 'agent' && item.role !== undefined && (
                      <span className="board-feed-role">{item.role}</span>
                    )}
                    <span className="board-feed-date">{new Date(item.at).toLocaleString(locale)}</span>
                    {item.author === 'user' && editingCommentId !== item.id && (
                      <div className="board-comment-actions">
                        <button title={t('Edit')} onClick={() => startEditComment(item)}>
                          ✏️
                        </button>
                        <button title={t('Delete')} onClick={() => void removeComment(item.id)}>
                          ×
                        </button>
                      </div>
                    )}
                  </div>
                  {editingCommentId === item.id ? (
                    <>
                      <TokenField
                        className="board-comment-edit"
                        project={project}
                        value={editCommentText}
                        autoFocus
                        onChange={(e) => {
                          setEditCommentText(e.target.value)
                          if (editingCommentId !== null) {
                            localStorage.setItem(`${commentDraftKey}:edit:${editingCommentId}`, e.target.value)
                          }
                        }}
                        onKeyDown={(e) => {
                          if (e.ctrlKey && e.key === 'Enter') void saveEditComment()
                          if (e.key === 'Escape') {
                            e.stopPropagation()
                            cancelEditComment()
                          }
                        }}
                      />
                      <div className="board-comment-edit-actions">
                        <button className="board-primary" onClick={() => void saveEditComment()}>
                          {t('Save')}
                        </button>
                        <button onClick={cancelEditComment}>{t('Cancel')}</button>
                      </div>
                    </>
                  ) : (
                    <div className="board-comment-text">
                      <RichText text={item.text} project={project} />
                    </div>
                  )}
                  {(item.session !== undefined || (item.commits?.length ?? 0) > 0) && (
                    <div className="board-comment-refs">
                      {item.session !== undefined && <SessionChip project={project} session={item.session} at={item.at} />}
                      {item.commits?.map((commit) => (
                        <CommitChip key={commit.hash} project={project} commit={commit} at={item.at} />
                      ))}
                    </div>
                  )}
                  {item.images.length > 0 && (
                    <div className="board-comment-images">
                      {item.images.map((path) => (
                        <KanbanThumb key={path} project={project} path={path} onOpen={setLightboxSafe} />
                      ))}
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
        <aside className="board-card-rail">
          {!isPhone && (
            <div className="board-rail-section">
              <span className="board-section-label">{t('Column')}</span>
              <select
                className="board-column-select"
                title={t('Move to column')}
                value={card.columnId}
                onChange={(e) => moveCardToColumn(e.target.value)}
              >
                {board.columns.map((column) => (
                  <option key={column.id} value={column.id}>
                    {column.name}
                  </option>
                ))}
              </select>
            </div>
          )}
          <div className="board-rail-section">
            <span className="board-section-label">{t('Attachments')}</span>
            <div className="board-card-images">
              {card.images.map((path) => (
                <div key={path} className="board-thumb-wrap">
                  <KanbanThumb project={project} path={path} onOpen={setLightboxSafe} />
                  <button className="board-thumb-remove" title={t('Remove image')} onClick={() => removeCardImage(path)}>
                    ×
                  </button>
                </div>
              ))}
              <button className="board-thumb-add" title={t('Attach image')} onClick={() => cardFileRef.current?.click()}>
                +
              </button>
            </div>
          </div>
          {(card.sessions?.length ?? 0) > 0 && (
            <div className="board-rail-section">
              <span className="board-section-label">{t('Sessions')}</span>
              <div className="board-comment-refs">
                {card.sessions?.map((item) => (
                  <SessionChip key={item.id} project={project} session={item} at={item.at} />
                ))}
              </div>
            </div>
          )}
          {(card.commits?.length ?? 0) > 0 && (
            <div className="board-rail-section">
              <span className="board-section-label">{t('Commits')}</span>
              <div className="board-comment-refs">
                {card.commits?.map((item) => (
                  <CommitChip key={item.hash} project={project} commit={item} at={item.at} />
                ))}
              </div>
            </div>
          )}
        </aside>
      </div>
      <footer className="board-modal-foot">
        {pendingImages.length > 0 && (
          <div className="board-pending-images">
            {pendingImages.map((item) => (
              <span key={item.path} className="board-pending-image" title={item.name}>
                🖼 {item.name}
                <button
                  className="board-pending-remove"
                  title={t('Remove image')}
                  onClick={() => setPendingImages((prev) => prev.filter((p) => p.path !== item.path))}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        )}
        <TokenField
          className="board-comment-input"
          project={project}
          placeholder={t('Add comment')}
          value={comment}
          onChange={(e) => {
            setComment(e.target.value)
            localStorage.setItem(commentDraftKey, e.target.value)
          }}
          onKeyDown={(e) => {
            if (e.ctrlKey && e.key === 'Enter') void addComment()
          }}
        />
        <div className="board-modal-actions">
          <button className="board-attach" title={t('Attach image')} onClick={() => commentFileRef.current?.click()}>
            📎
          </button>
          <button className="board-primary" onClick={() => void addComment()}>
            {t('Send comment')}
          </button>
        </div>
        <input
          ref={cardFileRef}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(e) => {
            addCardImages(Array.from(e.target.files ?? []))
            e.target.value = ''
          }}
        />
        <input
          ref={commentFileRef}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(e) => {
            addCommentImages(Array.from(e.target.files ?? []))
            e.target.value = ''
          }}
        />
      </footer>
      {lightbox !== null && <Lightbox src={lightbox} alt="" onClose={() => setLightboxSafe(null)} />}
    </div>
  )
}
