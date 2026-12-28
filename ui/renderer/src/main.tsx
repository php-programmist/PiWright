import { createRoot } from 'react-dom/client'
import * as monaco from 'monaco-editor'
import editorWorker from 'monaco-editor/editor/editor.worker?worker'
import cssWorker from 'monaco-editor/language/css/css.worker?worker'
import htmlWorker from 'monaco-editor/language/html/html.worker?worker'
import jsonWorker from 'monaco-editor/language/json/json.worker?worker'
import tsWorker from 'monaco-editor/language/typescript/ts.worker?worker'
import { ensurePiWrightApi } from './api/ensure-piwright'
import { registerHttpLanguage } from './lib/monaco-http'
import './app.css'

registerHttpLanguage()

document.addEventListener('contextmenu', (e) => {
  const target = e.target instanceof Element ? e.target : null
  if (target?.closest('input, textarea, [contenteditable], a[href]')) return
  e.preventDefault()
})

;(self as unknown as { MonacoEnvironment: monaco.Environment }).MonacoEnvironment = {
  getWorker(_workerId, label) {
    switch (label) {
      case 'json':
        return new jsonWorker()
      case 'css':
      case 'scss':
      case 'less':
        return new cssWorker()
      case 'html':
      case 'handlebars':
      case 'razor':
        return new htmlWorker()
      case 'typescript':
      case 'javascript':
        return new tsWorker()
      default:
        return new editorWorker()
    }
  }
}

const container = document.getElementById('root')
if (container === null) throw new Error('Missing #root element')
// Выбор транспорта до монтирования: preload (Electron) или WS `/rpc` (веб-режим). App —
// динамическим импортом: модули рендерера (lib/platform.ts) читают window.piwright на eval,
// в веб-режиме он появляется только после рукопожатия WS.
void ensurePiWrightApi().then(
  async () => {
    const { App } = await import('./App')
    createRoot(container).render(<App />)
  },
  (err: unknown) => {
    document.body.textContent = `PiWright: transport failed — ${err instanceof Error ? err.message : String(err)}`
  }
)
