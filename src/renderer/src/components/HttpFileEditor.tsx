/** HTTP-клиент: вкладка .http/.rest файла — Monaco (язык http), тулбар (Run / Run with
 *  environment / Run All / Import cURL / History), ответ под редактором (Body/Headers/Tests).
 *  Запросы выполняются в main-процессе (http:run), окружения — http-client.env.json. */
import { useCallback, useEffect, useRef, useState } from 'react'
import * as monaco from 'monaco-editor'
import { useT } from '../lib/i18n'
import { useFilesStore } from '../stores/files'
import { useTabsStore } from '../stores/tabs'
import {
  fireHttpLensRefresh,
  registerHttpRunHandler,
  requestIndexAtCursor,
  setHttpRunCommand
} from '../lib/monaco-http'
import { curlToHttpText } from '../../../shared/http/curl'
import { parseHttpFile } from '../../../shared/http/http-file'
import { FileEditor } from './FileEditor'
import type { HttpHistoryEntry, HttpRunResult } from '../../../shared/ipc-contracts'
import type { ProjectTab } from '../stores/tabs'

type ResponseTab = 'body' | 'headers' | 'tests'

function statusClass(status: number | null): string {
  if (status === null) return 'http-status http-status-none'
  if (status < 300) return 'http-status http-status-2xx'
  if (status < 400) return 'http-status http-status-3xx'
  return 'http-status http-status-err'
}

function prettyBody(result: HttpRunResult): string {
  if (result.contentType.includes('json')) {
    try {
      return JSON.stringify(JSON.parse(result.body), null, 2)
    } catch {
      return result.body
    }
  }
  return result.body
}

function formatTime(at: number): string {
  const date = new Date(at)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

export function HttpFileEditor({ tab, wordWrap }: { tab: ProjectTab; wordWrap: boolean }): React.JSX.Element {
  const t = useT()
  const path = tab.path ?? ''
  const project = tab.project
  const contents = useFilesStore((s) => s.contents)
  const content = contents[path] ?? ''
  const fileLoaded = contents[path] !== undefined
  const env = useFilesStore((s) => s.httpEnv[path] ?? null)
  const setHttpEnv = useFilesStore((s) => s.setHttpEnv)
  const saveContent = useFilesStore((s) => s.saveContent)
  const openTab = useTabsStore((s) => s.openTab)

  const [envs, setEnvs] = useState<string[]>([])
  const [result, setResult] = useState<HttpRunResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [running, setRunning] = useState(false)
  const [progress, setProgress] = useState<string | null>(null)
  const [history, setHistory] = useState<HttpHistoryEntry[]>([])
  const [historyOpen, setHistoryOpen] = useState(false)
  const [envMenuOpen, setEnvMenuOpen] = useState(false)
  const [responseTab, setResponseTab] = useState<ResponseTab>('body')
  const [responseHeight, setResponseHeight] = useState(260)
  const [editorReady, setEditorReady] = useState(false)
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null)
  const runningRef = useRef(false)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      const list = await window.piwright.httpEnvs(project, path)
      if (!cancelled && list.ok) setEnvs(list.envs)
    })()
    return () => {
      cancelled = true
    }
  }, [project, path])

  useEffect(() => {
    editorRef.current?.updateOptions({ wordWrap: wordWrap ? 'on' : 'off' })
  }, [wordWrap])

  const execute = useCallback(
    async (
      requestIndex: number,
      contentOverride: string | null,
      envOverride: string | null
    ): Promise<HttpRunResult | null> => {
      if (runningRef.current) return null
      runningRef.current = true
      setRunning(true)
      setError(null)
      try {
        const runResult = await window.piwright.httpRun(project, {
          file: path,
          content: contentOverride,
          requestIndex,
          env: envOverride
        })
        setResult(runResult)
        if (!runResult.ok && runResult.error !== null) setError(runResult.error)
        return runResult.ok ? runResult : null
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        setError(message)
        return null
      } finally {
        runningRef.current = false
        setRunning(false)
      }
    },
    [project, path]
  )

  const runAtLine = useCallback(
    (requestLine: number): void => {
      const editor = editorRef.current
      if (editor === null) return
      const parsed = parseHttpFile(editor.getValue())
      const request = parsed.requests.find((r) => r.requestLine === requestLine)
      if (request === undefined) return
      void execute(request.index, editor.getValue(), env)
    },
    [env, execute]
  )

  const runCurrent = useCallback((): void => {
    const editor = editorRef.current
    if (editor === null) return
    const parsed = parseHttpFile(editor.getValue())
    if (parsed.requests.length === 0) {
      setError(t('No requests in file'))
      return
    }
    void execute(requestIndexAtCursor(editor), editor.getValue(), env)
  }, [env, execute, t])

  useHttpRunCommand(editorRef, runCurrent)

  const runAll = useCallback(async (): Promise<void> => {
    const editor = editorRef.current
    if (editor === null) return
    const value = editor.getValue()
    const parsed = parseHttpFile(value)
    const runnable = parsed.requests.filter((r) => r.requestLine > 0)
    if (runnable.length === 0) {
      setError(t('No requests in file'))
      return
    }
    for (let i = 0; i < runnable.length; i++) {
      setProgress(t('Run All {done}/{total}', { done: String(i + 1), total: String(runnable.length) }))
      await execute(runnable[i].index, value, env)
    }
    setProgress(null)
  }, [env, execute, t])

  const importCurl = useCallback(async (): Promise<void> => {
    const editor = editorRef.current
    if (editor === null) return
    let text: string
    try {
      text = await navigator.clipboard.readText()
    } catch {
      setError(t('Clipboard is not available'))
      return
    }
    const converted = curlToHttpText(text)
    if (converted === null) {
      setError(t('No cURL command found in clipboard'))
      return
    }
    const model = editor.getModel()
    if (model === null) return
    const last = model.getLineCount()
    const lastLine = model.getLineContent(last)
    const needsBlank = lastLine.trim().length > 0
    const insertLine = last + 1
    editor.executeEdits('http-curl-import', [
      {
        range: new monaco.Range(insertLine, 1, insertLine, 1),
        text: `${needsBlank ? '\n\n' : ''}${converted}\n`,
        forceMoveMarkers: true
      }
    ])
    editor.revealLine(insertLine + 2)
    void saveContent(project, path, model.getValue())
  }, [path, project, saveContent, t])

  const rerunHistory = useCallback(
    async (entry: HttpHistoryEntry): Promise<void> => {
      setHistoryOpen(false)
      await execute(entry.requestIndex, null, entry.env)
    },
    [execute]
  )

  const loadHistory = useCallback(async (): Promise<void> => {
    const list = await window.piwright.httpHistory(project)
    if (list.ok) setHistory(list.entries)
  }, [project])

  useEffect(() => {
    if (!editorReady || !fileLoaded) return
    const editor = editorRef.current
    if (editor === null) return
    const model = editor.getModel()
    if (model === null) return
    const handler = registerHttpRunHandler(model.uri, runAtLine)
    const contentListener = model.onDidChangeContent(() => fireHttpLensRefresh())
    fireHttpLensRefresh()
    return () => {
      handler()
      contentListener.dispose()
    }
  }, [editorReady, runAtLine, fileLoaded])

  const startResize = useCallback(
    (event: React.MouseEvent): void => {
      event.preventDefault()
      const startY = event.clientY
      const startHeight = responseHeight
      const onMove = (move: MouseEvent): void => {
        const delta = move.clientY - startY
        setResponseHeight(Math.min(Math.max(startHeight - delta, 120), Math.max(window.innerHeight - 320, 160)))
      }
      const onUp = (): void => {
        window.removeEventListener('mousemove', onMove)
        window.removeEventListener('mouseup', onUp)
      }
      window.addEventListener('mousemove', onMove)
      window.addEventListener('mouseup', onUp)
    },
    [responseHeight]
  )

  const addEnv = useCallback(
    async (kind: 'public' | 'private'): Promise<void> => {
      setEnvMenuOpen(false)
      const created = await window.piwright.httpEnsureEnv(project, kind, path)
      if (created.ok) {
        openTab(project, { kind: 'file', path: created.path })
        const list = await window.piwright.httpEnvs(project, path)
        if (list.ok) setEnvs(list.envs)
      } else {
        setError(created.error)
      }
    },
    [openTab, path, project]
  )

  const status =
    result !== null && result.ok
      ? `${result.status}${result.statusText.length > 0 ? ` ${result.statusText}` : ''} · ${result.durationMs} ms`
      : null

  return (
    <div className="http-view">
      <div className="file-view-head http-toolbar">
        <button className="http-run" disabled={running} title={t('Run (Ctrl+Enter)')} onClick={runCurrent}>
          ▶ {t('Run')}
        </button>
        <button className="http-run" disabled={running} title={t('Run all requests in file')} onClick={() => void runAll()}>
          {t('Run All')}
        </button>
        <span className="http-env-label">{t('Run with')}</span>
        <select
          className="http-env-select"
          value={env ?? ''}
          onChange={(e) => setHttpEnv(path, e.target.value === '' ? null : e.target.value)}
        >
          <option value="">{t('No Environment')}</option>
          {envs.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
        <span className="http-env-menu-wrap">
          <button className="icon" title={t('Add environment')} onClick={() => setEnvMenuOpen((open) => !open)}>
            ⋯
          </button>
          {envMenuOpen && (
            <div className="http-env-menu">
              <button onClick={() => void addEnv('public')}>{t('Add Environment to Public File…')}</button>
              <button onClick={() => void addEnv('private')}>{t('Add Environment to Private File…')}</button>
            </div>
          )}
        </span>
        <button className="http-run" disabled={running} title={t('Convert cURL from clipboard')} onClick={() => void importCurl()}>
          {t('Import cURL')}
        </button>
        <span className="http-history-wrap">
          <button
            className={`http-run${historyOpen ? ' active' : ''}`}
            title={t('Request history')}
            onClick={() => {
              if (!historyOpen) void loadHistory()
              setHistoryOpen((open) => !open)
            }}
          >
            {t('History')}
          </button>
          {historyOpen && (
            <div className="http-history-menu">
              {history.length === 0 && <div className="http-history-empty">{t('History is empty')}</div>}
              {history.map((entry) => (
                <button key={entry.id} onClick={() => void rerunHistory(entry)} title={entry.url}>
                  <span className="http-history-time">{formatTime(entry.at)}</span>
                  <span className="http-history-method">{entry.method}</span>
                  <span className="http-history-url">{entry.url}</span>
                  {entry.status !== null && <span className={statusClass(entry.status)}>{entry.status}</span>}
                </button>
              ))}
              {history.length > 0 && (
                <button
                  className="http-history-clear"
                  onClick={async () => {
                    await window.piwright.httpHistoryClear(project)
                    setHistory([])
                  }}
                >
                  {t('Clear history')}
                </button>
              )}
            </div>
          )}
        </span>
        <span className="spacer" />
        {running && <span className="db-table-loading">{progress ?? t('loading…')}</span>}
        {status !== null && <span className="db-console-status">{status}</span>}
      </div>
      {error !== null && (
        <div className="files-error">
          <span>{error}</span>
          <button className="icon" onClick={() => setError(null)}>×</button>
        </div>
      )}
      <div className="http-editor">
        <FileEditor
          project={project}
          path={path}
          content={content}
          wordWrap={wordWrap}
          language="http"
          ready={fileLoaded}
          onReady={(editor) => {
            editorRef.current = editor
            setEditorReady(true)
          }}
        />
      </div>
      <div className="http-resize" onMouseDown={startResize} />
      <div className="http-response" style={{ height: responseHeight }}>
        {result === null ? (
          <div className="panel-hint">{t('Response will appear here')}</div>
        ) : !result.ok ? (
          <div className="panel-hint">{result.error}</div>
        ) : (
          <>
            <div className="http-response-head">
              <span className={statusClass(result.status)}>
                {result.status} {result.statusText}
              </span>
              <span className="http-response-meta">
                {result.durationMs} ms · {result.body.length} B
                {result.bodyTruncated ? ` · ${t('truncated')}` : ''}
              </span>
              {result.unresolved.length > 0 && (
                <span className="http-unresolved" title={result.unresolved.join(', ')}>
                  ⚠ {t('Unresolved variables')}: {result.unresolved.join(', ')}
                </span>
              )}
              <span className="spacer" />
              <div className="http-response-tabs">
                {(['body', 'headers', 'tests'] as ResponseTab[]).map((name) => (
                  <button
                    key={name}
                    className={responseTab === name ? 'active' : ''}
                    onClick={() => setResponseTab(name)}
                  >
                    {name === 'body' ? t('Body') : name === 'headers' ? t('Headers') : t('Tests')}
                    {name === 'tests' && result.tests.length > 0
                      ? ` (${result.tests.filter((x) => x.passed).length}/${result.tests.length})`
                      : ''}
                  </button>
                ))}
              </div>
            </div>
            <div className="http-response-body">
              {responseTab === 'body' && <pre className="http-body">{prettyBody(result)}</pre>}
              {responseTab === 'headers' && (
                <table className="http-headers">
                  <tbody>
                    {result.headers.map((header, index) => (
                      <tr key={index}>
                        <td>{header.name}</td>
                        <td>{header.value}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              {responseTab === 'tests' && (
                <div className="http-tests">
                  {result.scriptError !== null && <div className="http-test-fail">⚠ {result.scriptError}</div>}
                  {result.tests.map((test, index) => (
                    <div key={index} className={test.passed ? 'http-test-pass' : 'http-test-fail'}>
                      {test.passed ? '✓' : '✗'} {test.name}
                      {test.error !== null && <span className="http-test-error"> — {test.error}</span>}
                    </div>
                  ))}
                  {result.logs.map((line, index) => (
                    <div key={`log-${index}`} className="http-test-log">
                      {line}
                    </div>
                  ))}
                  {result.tests.length === 0 && result.logs.length === 0 && result.scriptError === null && (
                    <div className="panel-hint">{t('No tests in response handler')}</div>
                  )}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  )
}

/** Ctrl+Enter поверх FileEditor: команда регистрируется на инстансе Monaco. */
export function useHttpRunCommand(
  editorRef: { current: monaco.editor.IStandaloneCodeEditor | null },
  onRun: () => void
): void {
  const runRef = useRef(onRun)
  useEffect(() => {
    runRef.current = onRun
  }, [onRun])
  useEffect(() => {
    const editor = editorRef.current
    if (editor === null) return
    const commandId = editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => runRef.current())
    setHttpRunCommand(commandId)
    fireHttpLensRefresh()
    return () => {
      setHttpRunCommand(null)
    }
  }, [editorRef])
}
