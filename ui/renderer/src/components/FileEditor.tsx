/** Monaco-редактор файла: правки автосохраняются (debounce 500 мс), Ctrl+S — сразу;
 *  внешние изменения (watcher) перезатирают модель без обратной записи. */
import { useCallback, useEffect, useRef } from 'react'
import * as monaco from 'monaco-editor'
import type { ProjectEntry } from '../../../shared/ipc-contracts'
import { useFilesStore } from '../stores/files'
import { projectKey } from '../stores/sessions'
import { editorScrollKey, peekEditorView, saveEditorView } from '../views/files/file-scroll'

interface FileEditorProps {
  project: ProjectEntry
  path: string
  content: string
  wordWrap: boolean
  /** Явный язык Monaco (иначе выводится из расширения URI). */
  language?: string
  /** Свой канал сохранения (удалённый файл — deploy:write-file); иначе files-стор. */
  onSave?: (value: string) => void
  /** Доступ к редактору для надстроек (HTTP-клиент: запуск запросов). */
  onReady?: (editor: monaco.editor.IStandaloneCodeEditor) => void
  ready?: boolean
  scrollScope?: string
}

export function FileEditor({ project, path, content, wordWrap, language, onSave, onReady, ready = true, scrollScope = '' }: FileEditorProps): React.JSX.Element {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null)
  const modelRef = useRef<monaco.editor.ITextModel | null>(null)
  const flashRef = useRef<monaco.editor.IEditorDecorationsCollection | null>(null)
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const saveContent = useFilesStore((s) => s.saveContent)
  const pendingRef = useRef<{ project: ProjectEntry; path: string; value: string } | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const applyingRef = useRef(false)
  const scrollKeyRef = useRef<string | null>(null)
  const targetRef = useRef({ project, path })
  const flushRef = useRef<() => void>(() => {})

  useEffect(() => {
    targetRef.current = { project, path }
  }, [project, path])

  const flush = useCallback((): void => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    const pending = pendingRef.current
    pendingRef.current = null
    if (pending === null) return
    if (onSave !== undefined) onSave(pending.value)
    else void saveContent(pending.project, pending.path, pending.value)
  }, [saveContent, onSave])

  useEffect(() => {
    flushRef.current = flush
  }, [flush])

  const onReadyRef = useRef(onReady)
  useEffect(() => {
    onReadyRef.current = onReady
  }, [onReady])

  useEffect(() => {
    const editor = monaco.editor.create(containerRef.current!, {
      theme: 'vs-dark',
      automaticLayout: true,
      scrollBeyondLastLine: false,
      minimap: { enabled: false },
      fontSize: 12.5
    })
    editorRef.current = editor
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => flushRef.current())
    onReadyRef.current?.(editor)
    const disposable = editor.onDidChangeModelContent(() => {
      if (applyingRef.current) return
      const value = editor.getModel()?.getValue()
      if (value === undefined) return
      pendingRef.current = { project: targetRef.current.project, path: targetRef.current.path, value }
      if (timerRef.current !== null) clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => flushRef.current(), 500)
    })
    return () => {
      disposable.dispose()
      flushRef.current()
      if (scrollKeyRef.current !== null) saveEditorView(scrollKeyRef.current, editor.saveViewState())
      editor.dispose()
      editorRef.current = null
      modelRef.current?.dispose()
      modelRef.current = null
    }
  }, [])

  useEffect(() => {
    editorRef.current?.updateOptions({ wordWrap: wordWrap ? 'on' : 'off' })
  }, [wordWrap])

  const jump = useFilesStore((s) => (s.jump?.path === path ? s.jump : null))
  const loaded = useFilesStore((s) => s.contents[path] !== undefined)

  useEffect(() => {
    const editor = editorRef.current
    if (editor === null || !ready) return
    const safePath = path.replace(/^[\/\\]+/, '')
    const uri = monaco.Uri.parse(`inmemory://file/${safePath}`)
    const newKey = editorScrollKey(projectKey(project), path, scrollScope)
    if (modelRef.current?.uri.toString() !== uri.toString()) {
      if (scrollKeyRef.current !== null) saveEditorView(scrollKeyRef.current, editor.saveViewState())
      flushRef.current()
      modelRef.current?.dispose()
      const model = monaco.editor.createModel(content, language ?? undefined, uri)
      modelRef.current = model
      editor.setModel(model)
      const view = peekEditorView(newKey)
      if (view !== undefined) editor.restoreViewState(view)
      scrollKeyRef.current = newKey
    } else if (modelRef.current.getValue() !== content) {
      if (scrollKeyRef.current !== null && scrollKeyRef.current !== newKey) {
        saveEditorView(scrollKeyRef.current, editor.saveViewState())
        applyingRef.current = true
        modelRef.current.setValue(content)
        applyingRef.current = false
        const view = peekEditorView(newKey)
        if (view !== undefined) editor.restoreViewState(view)
      } else {
        const view = editor.saveViewState()
        applyingRef.current = true
        modelRef.current.setValue(content)
        applyingRef.current = false
        editor.restoreViewState(view)
      }
      scrollKeyRef.current = newKey
    } else if (scrollKeyRef.current !== newKey) {
      if (scrollKeyRef.current !== null) saveEditorView(scrollKeyRef.current, editor.saveViewState())
      const view = peekEditorView(newKey)
      if (view !== undefined) editor.restoreViewState(view)
      scrollKeyRef.current = newKey
    }
  }, [path, content, language, ready, project, scrollScope])

  useEffect(() => {
    if (!loaded || jump === null) return
    const editor = editorRef.current
    const model = editor?.getModel()
    if (editor === null || model === null || model === undefined) return
    const lineNumber = Math.min(Math.max(1, jump.line), model.getLineCount())
    editor.setPosition({ lineNumber, column: Math.max(1, jump.column) })
    editor.revealLineInCenter(lineNumber)
    editor.focus()
    flashRef.current?.clear()
    if (flashTimerRef.current !== null) clearTimeout(flashTimerRef.current)
    flashRef.current = editor.createDecorationsCollection([
      {
        range: new monaco.Range(lineNumber, 1, lineNumber, 1),
        options: { isWholeLine: true, className: 'find-line-flash', zIndex: 5 }
      }
    ])
    flashTimerRef.current = setTimeout(() => {
      flashRef.current?.clear()
      flashRef.current = null
      flashTimerRef.current = null
    }, 2000)
    useFilesStore.getState().clearJump()
  }, [loaded, jump, content])

  useEffect(() => {
    return () => {
      if (flashTimerRef.current !== null) clearTimeout(flashTimerRef.current)
      flashRef.current?.clear()
    }
  }, [])

  return <div ref={containerRef} className="file-editor" />
}
