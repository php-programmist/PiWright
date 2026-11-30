/** Monaco language 'http' for .http/.rest files: Monarch tokenizer, language config and
 *  CodeLens "Run" per request. Run commands are wired per-editor via registerHttpRunHandler. */
import * as monaco from 'monaco-editor'
import { parseHttpFile, findRequestIndexAtLine } from '../../../shared/http/http-file'

let registered = false

const runHandlers = new Map<string, (requestLine: number) => void>()
let runCommandId: string | null = null
const lensEmitter = new monaco.Emitter<monaco.languages.CodeLensProvider>()

/** Component wires its run handler for a model; returns dispose. */
export function registerHttpRunHandler(
  uri: monaco.Uri,
  handler: (requestLine: number) => void
): () => void {
  runHandlers.set(uri.toString(), handler)
  lensEmitter.fire(undefined as unknown as monaco.languages.CodeLensProvider)
  return () => {
    if (runHandlers.get(uri.toString()) === handler) runHandlers.delete(uri.toString())
    lensEmitter.fire(undefined as unknown as monaco.languages.CodeLensProvider)
  }
}

/** Called by the editor component after editor.addCommand — stores the command id for lenses. */
export function setHttpRunCommand(id: string | null): void {
  runCommandId = id
}

export function fireHttpLensRefresh(): void {
  lensEmitter.fire(undefined as unknown as monaco.languages.CodeLensProvider)
}

const MONARCH: monaco.languages.IMonarchLanguage = {
  defaultToken: '',
  tokenPostfix: '.http',
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS', 'CONNECT', 'TRACE'],
  scriptKeywords: [
    'const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while', 'await', 'async',
    'new', 'true', 'false', 'null', 'undefined', 'typeof', 'throw', 'try', 'catch', 'of', 'in'
  ],
  tokenizer: {
    root: [
      [/^#{3,}.*$/, 'comment.separator'],
      [/^\s*#.*$/, 'comment'],
      [/^\s*\/\/.*$/, 'comment'],
      [/^@[\w.-]+\s*=/, 'variable.predefined'],
      [/^@[\w-]+/, 'annotation'],
      [/^<\s*\{%/, { token: 'delimiter.bracket', next: '@script' }],
      [/^>\s*\{%/, { token: 'delimiter.bracket', next: '@script' }],
      [/^>\s*>>!?.*$/, 'string'],
      [/^>\s*[^>{].*$/, 'string'],
      [/^<\s+[^{].*$/, 'string'],
      [/^([A-Za-z][A-Za-z0-9]*)(?=\s)/, { cases: { '@methods': 'keyword', '@default': '' } }],
      [/^HTTP\/[\d.]+/, 'annotation'],
      [/\{\{[^{}]*\}\}/, 'variable'],
      [/"(?:[^"\\]|\\.)*"/, 'string'],
      [/'(?:[^'\\]|\\.)*'/, 'string'],
      [/-?\d+(?:\.\d+)?/, 'number'],
      [/\b(?:true|false|null)\b/, 'keyword'],
      [/[{}[\],:]/, 'delimiter']
    ],
    script: [
      [/%\}/, { token: 'delimiter.bracket', next: '@pop' }],
      [/\/\/.*$/, 'comment'],
      [/`(?:[^`\\]|\\.)*`/, 'string'],
      [/"(?:[^"\\]|\\.)*"/, 'string'],
      [/'(?:[^'\\]|\\.)*'/, 'string'],
      [
        /[a-zA-Z_$][\w$]*(?=\s*:)?/,
        {
          cases: {
            '@scriptKeywords': 'keyword',
            '@default': 'identifier'
          }
        }
      ],
      [/-?\d+(?:\.\d+)?/, 'number'],
      [/./, 'identifier']
    ]
  }
}

export function registerHttpLanguage(): void {
  if (registered) return
  registered = true
  monaco.languages.register({ id: 'http', extensions: ['.http', '.rest'], aliases: ['HTTP'] })
  monaco.languages.setMonarchTokensProvider('http', MONARCH)
  monaco.languages.setLanguageConfiguration('http', {
    comments: { lineComment: '#' },
    folding: { markers: { start: /^#{3,}/, end: /^(?=#{3,})/ } }
  })
  monaco.languages.registerCodeLensProvider('http', {
    onDidChange: lensEmitter.event,
    provideCodeLenses(model) {
      if (runCommandId === null) return { lenses: [], dispose: () => {} }
      const handler = runHandlers.get(model.uri.toString())
      if (handler === undefined) return { lenses: [], dispose: () => {} }
      const parsed = parseHttpFile(model.getValue())
      return {
        lenses: parsed.requests
          .filter((request) => request.requestLine > 0)
          .map((request) => ({
            range: {
              startLineNumber: request.startLine,
              startColumn: 1,
              endLineNumber: request.startLine,
              endColumn: 1
            },
            command: {
              id: runCommandId!,
              title: '▶ Run',
              arguments: [request.requestLine]
            }
          })),
        dispose: () => {}
      }
    }
  })
}

/** Request index for a cursor position (Ctrl+Enter / toolbar Run). */
export function requestIndexAtCursor(editor: monaco.editor.IStandaloneCodeEditor): number {
  const model = editor.getModel()
  if (model === null) return 0
  const position = editor.getPosition()
  const line = position?.lineNumber ?? 1
  const parsed = parseHttpFile(model.getValue())
  return findRequestIndexAtLine(parsed, line) ?? 0
}
