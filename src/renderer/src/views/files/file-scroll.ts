import type * as monaco from 'monaco-editor'

const editorViews = new Map<string, monaco.editor.ICodeEditorViewState>()
const domScrolls = new Map<string, { top: number; left: number }>()

export function editorScrollKey(projectId: string, path: string, scope = ''): string {
  return `${scope}\0${projectId}\0${path}\0editor`
}

export function domScrollKey(projectId: string, path: string, mode: 'md' | 'image'): string {
  return `\0${projectId}\0${path}\0${mode}`
}

export function saveEditorView(key: string, state: monaco.editor.ICodeEditorViewState | null): void {
  if (state === null) return
  editorViews.set(key, state)
}

export function peekEditorView(key: string): monaco.editor.ICodeEditorViewState | undefined {
  return editorViews.get(key)
}

export function saveDomScroll(key: string, top: number, left: number): void {
  if (!Number.isFinite(top) || !Number.isFinite(left) || top < 0 || left < 0) return
  domScrolls.set(key, { top, left })
}

export function peekDomScroll(key: string): { top: number; left: number } | undefined {
  return domScrolls.get(key)
}