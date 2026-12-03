/** Расширения пользователя, которые регистрируют провайдер модели (`registerProvider`).
 *  Генератор названия запускает pi с `--no-extensions`, и такой провайдер (например xai-auth
 *  из pi-xai-oauth) не попадает в реестр: `set_model` отвечает "Model not found", название
 *  падает в обрезку первых слов. Явный `pi -e` при `--no-extensions` pi всё равно грузит. */
import type { ProjectEntry, Settings } from '../../shared/ipc-contracts'
import type { ProjectFs } from '../fs/project-fs'
import { stripWslUncPrefix } from './backends/shell'
import { piAgentRoot } from './bundled-extensions'

const EXTENSION_FILE = /\.(?:ts|js)$/

export interface PiPackageRef {
  source: string
  /** Фильтр `extensions` из settings.json; пустой массив — пакет без расширений. */
  extensions?: string[]
}

/** `npm:name`, `npm:@scope/name`, с опциональной версией `@1.2.3` после имени. Иначе null. */
export function npmPackageName(source: string): string | null {
  if (!source.startsWith('npm:')) return null
  let spec = source.slice('npm:'.length).trim()
  if (spec.length === 0) return null
  if (spec.startsWith('@')) {
    const slash = spec.indexOf('/')
    if (slash < 0) return null
    const at = spec.indexOf('@', slash + 1)
    if (at >= 0) spec = spec.slice(0, at)
  } else {
    const at = spec.indexOf('@')
    if (at >= 0) spec = spec.slice(0, at)
  }
  return spec.length > 0 ? spec : null
}

/** Записи `packages` из settings.json pi: строка или `{source, extensions?}`. */
export function readPiPackages(settingsJson: unknown): PiPackageRef[] {
  if (settingsJson === null || typeof settingsJson !== 'object') return []
  const packages = (settingsJson as { packages?: unknown }).packages
  if (!Array.isArray(packages)) return []
  const out: PiPackageRef[] = []
  for (const item of packages) {
    if (typeof item === 'string') {
      out.push({ source: item })
      continue
    }
    if (item === null || typeof item !== 'object') continue
    const source = (item as { source?: unknown }).source
    if (typeof source !== 'string') continue
    const extensions = (item as { extensions?: unknown }).extensions
    out.push({
      source,
      extensions: Array.isArray(extensions) ? extensions.filter((entry): entry is string => typeof entry === 'string') : undefined
    })
  }
  return out
}

/** Файл расширения включён фильтром пакета. `undefined` — все; `[]` — ни одного.
 *  `-`/`!` выключают, `+` включает обратно, `-` побеждает `+`. Совпадение — путь или имя файла. */
export function extensionEnabled(relPosix: string, patterns: string[] | undefined): boolean {
  if (patterns === undefined) return true
  if (patterns.length === 0) return false
  const base = relPosix.split('/').pop() ?? relPosix
  const matches = (pattern: string): boolean =>
    pattern === relPosix || pattern === base || relPosix.endsWith(`/${pattern}`)
  const plain = patterns.filter((p) => !p.startsWith('+') && !p.startsWith('-') && !p.startsWith('!'))
  const excludes = patterns.filter((p) => p.startsWith('!')).map((p) => p.slice(1))
  const forceIn = patterns.filter((p) => p.startsWith('+')).map((p) => p.slice(1))
  const forceOut = patterns.filter((p) => p.startsWith('-')).map((p) => p.slice(1))
  let enabled = plain.length === 0 || plain.some(matches)
  if (excludes.some(matches)) enabled = false
  if (forceIn.some(matches)) enabled = true
  if (forceOut.some(matches)) enabled = false
  return enabled
}

function isExtensionFile(path: string): boolean {
  return EXTENSION_FILE.test(path)
}

function relPosix(root: string, file: string): string {
  const norm = (value: string): string => value.replace(/\\/g, '/').replace(/\/+$/, '')
  const base = norm(root)
  const target = norm(file)
  const prefix = `${base}/`
  if (target.toLowerCase().startsWith(prefix.toLowerCase())) return target.slice(prefix.length)
  return target
}

/** Путь из manifest (`./extensions`) под корнем пакета. `..` — null. */
function resolveUnder(pfs: ProjectFs, root: string, entry: string): string | null {
  const parts = entry.replace(/^\.\//, '').split(/[\\/]+/).filter((part) => part.length > 0 && part !== '.')
  if (parts.some((part) => part === '..')) return null
  return pfs.join(root, ...parts)
}

async function readJson(pfs: ProjectFs, path: string): Promise<unknown | null> {
  try {
    return JSON.parse(await pfs.readText(path)) as unknown
  } catch {
    return null
  }
}

/** `pi.extensions` из package.json. `undefined` — поля нет, брать каталог `extensions/`. */
async function manifestExtensionEntries(pfs: ProjectFs, packageRoot: string): Promise<string[] | undefined> {
  const json = await readJson(pfs, pfs.join(packageRoot, 'package.json'))
  if (json === null || typeof json !== 'object') return undefined
  const pi = (json as { pi?: unknown }).pi
  if (pi === null || typeof pi !== 'object' || !Object.prototype.hasOwnProperty.call(pi, 'extensions')) return undefined
  const extensions = (pi as { extensions?: unknown }).extensions
  if (!Array.isArray(extensions)) return []
  return extensions.filter((entry): entry is string => typeof entry === 'string')
}

/** Точки входа, как их видит pi: `.ts`/`.js` в каталоге и `index.ts` в подкаталогах. */
async function collectAutoEntries(pfs: ProjectFs, dir: string): Promise<string[]> {
  let entries
  try {
    entries = await pfs.readdir(dir)
  } catch {
    return []
  }
  const found: string[] = []
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
    const full = pfs.join(dir, entry.name)
    if (!entry.isDir && isExtensionFile(entry.name)) {
      found.push(full)
      continue
    }
    if (!entry.isDir) continue
    const indexTs = pfs.join(full, 'index.ts')
    const indexJs = pfs.join(full, 'index.js')
    if (await pfs.exists(indexTs)) found.push(indexTs)
    else if (await pfs.exists(indexJs)) found.push(indexJs)
  }
  return found
}

async function expandExtensionPath(pfs: ProjectFs, path: string): Promise<string[]> {
  const stat = await pfs.stat(path)
  if (stat === null) return []
  if (!stat.isDir) return isExtensionFile(path) ? [path] : []
  return collectAutoEntries(pfs, path)
}

async function packageEntryFiles(pfs: ProjectFs, packageRoot: string): Promise<string[]> {
  if (!(await pfs.exists(packageRoot))) return []
  const manifest = await manifestExtensionEntries(pfs, packageRoot)
  if (manifest !== undefined) {
    const found: string[] = []
    for (const entry of manifest) {
      if (entry.startsWith('+') || entry.startsWith('-') || entry.startsWith('!')) continue
      const abs = resolveUnder(pfs, packageRoot, entry)
      if (abs === null) continue
      found.push(...(await expandExtensionPath(pfs, abs)))
    }
    return found
  }
  const convention = pfs.join(packageRoot, 'extensions')
  if (!(await pfs.exists(convention))) return []
  return expandExtensionPath(pfs, convention)
}

function relativeImportSpecifiers(source: string): string[] {
  const specs: string[] = []
  const relativeImport = /(?:import|export)\s+(?:[^'";]*?\s+from\s+)?['"](\.[^'"]+)['"]|require\(\s*['"](\.[^'"]+)['"]\s*\)/g
  for (const match of source.matchAll(relativeImport)) {
    const spec = match[1] ?? match[2]
    if (spec !== undefined) specs.push(spec)
  }
  return specs
}

function resolveImport(pfs: ProjectFs, fromFile: string, spec: string): string[] {
  const base = resolveUnder(pfs, pfs.dirname(fromFile), spec)
  if (base === null) return []
  if (isExtensionFile(base)) return [base]
  return [`${base}.ts`, `${base}.js`, pfs.join(base, 'index.ts'), pfs.join(base, 'index.js')]
}

function isInside(root: string, file: string): boolean {
  const norm = (value: string): string => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  const base = norm(root)
  const target = norm(file)
  return target === base || target.startsWith(`${base}/`)
}

/** Точка входа или её относительный импорт (в пределах пакета) вызывает `registerProvider(`. */
async function entryRegistersProvider(pfs: ProjectFs, entry: string, packageRoot: string): Promise<boolean> {
  const pending = [entry]
  const seen = new Set<string>()
  let left = 20
  while (pending.length > 0 && left > 0) {
    const file = pending.pop()
    if (file === undefined || seen.has(file)) continue
    seen.add(file)
    if (!isInside(packageRoot, file)) continue
    let text: string
    try {
      text = await pfs.readText(file)
    } catch {
      continue
    }
    left--
    if (text.includes('registerProvider(')) return true
    for (const spec of relativeImportSpecifiers(text)) {
      for (const next of resolveImport(pfs, file, spec)) {
        if (!seen.has(next)) pending.push(next)
      }
    }
  }
  return false
}

async function addPackage(pfs: ProjectFs, packageRoot: string, patterns: string[] | undefined, into: Set<string>): Promise<void> {
  const files = await packageEntryFiles(pfs, packageRoot)
  for (const file of files) {
    if (!extensionEnabled(relPosix(packageRoot, file), patterns)) continue
    if (await entryRegistersProvider(pfs, file, packageRoot)) into.add(file)
  }
}

async function addNpmPackages(pfs: ProjectFs, nodeModules: string, packages: PiPackageRef[], into: Set<string>): Promise<void> {
  for (const pkg of packages) {
    const name = npmPackageName(pkg.source)
    if (name === null) continue
    await addPackage(pfs, pfs.join(nodeModules, ...name.split('/')), pkg.extensions, into)
  }
}

async function addAutoDir(pfs: ProjectFs, dir: string, into: Set<string>): Promise<void> {
  if (!(await pfs.exists(dir))) return
  for (const file of await collectAutoEntries(pfs, dir)) {
    if (await entryRegistersProvider(pfs, file, dir)) into.add(file)
  }
}

/** Пути точек входа (в fs `pfs`), которые надо передать в `pi -e`. */
export async function findProviderExtensions(pfs: ProjectFs, agentDir: string, projectDir: string | null): Promise<string[]> {
  const found = new Set<string>()
  const userSettings = await readJson(pfs, pfs.join(agentDir, 'settings.json'))
  await addNpmPackages(pfs, pfs.join(agentDir, 'npm', 'node_modules'), readPiPackages(userSettings), found)
  await addAutoDir(pfs, pfs.join(agentDir, 'extensions'), found)
  if (projectDir !== null) {
    const projectPi = pfs.join(projectDir, '.pi')
    const projectSettings = await readJson(pfs, pfs.join(projectPi, 'settings.json'))
    await addNpmPackages(pfs, pfs.join(projectPi, 'npm', 'node_modules'), readPiPackages(projectSettings), found)
    await addAutoDir(pfs, pfs.join(projectPi, 'extensions'), found)
  }
  return [...found].sort()
}

/** Пути для `pi -e` на бэкенде проекта. WSL: POSIX внутри дистрибутива, не UNC.
 *  Любая ошибка чтения — пустой список, название тогда берёт запасной заголовок. */
export async function listProviderExtensions(project: ProjectEntry, settings: Settings): Promise<string[]> {
  try {
    const root = await piAgentRoot(project, settings)
    if (root === null) return []
    const found = await findProviderExtensions(root.pfs, root.dir, project.dir)
    if (project.kind !== 'wsl') return found
    return found.map((path) => stripWslUncPrefix(path) ?? path)
  } catch {
    return []
  }
}
