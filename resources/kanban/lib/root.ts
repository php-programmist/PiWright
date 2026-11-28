import { execFile } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const GIT_TIMEOUT_MS = 10_000

/** Разовая миграция: `.pi/kanban` → `.piwright/kanban` (rename каталога). Если обе есть —
 *  старая не трогается; `.pi` подчищается, только если опустела. Ошибки глотаются —
 *  доски останутся в старом месте до следующего обращения. */
async function migrateLegacyBoardDir(root: string): Promise<void> {
  const from = join(root, '.pi', 'kanban')
  const to = join(root, '.piwright', 'kanban')
  try {
    await stat(from)
  } catch {
    return
  }
  try {
    await stat(to)
    return
  } catch {
    // цели ещё нет — мигрируем
  }
  try {
    await mkdir(dirname(to), { recursive: true })
    await rename(from, to)
    const rest = await readdir(join(root, '.pi')).catch(() => [] as string[])
    if (rest.length === 0) await rm(join(root, '.pi'), { recursive: true }).catch(() => {})
  } catch {
    // каталог занят (параллельный писатель) — ретрай при следующем обращении
  }
}

/** Корень досок: корень главного репо (dirname от `git rev-parse --git-common-dir`) —
 *  worktree-сессии видят общую доску; не-git проект или ошибка git — cwd.
 *  Расширение выполняется внутри pi (для WSL — тоже в WSL), поэтому git вызывается напрямую. */
export async function resolveKanbanRoot(cwd: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--git-common-dir'], {
      cwd,
      timeout: GIT_TIMEOUT_MS
    })
    const commonDir = stdout.trim()
    if (commonDir.length > 0) {
      const root = dirname(resolve(cwd, commonDir))
      await migrateLegacyBoardDir(root)
      return root
    }
  } catch {
    // не-git проект или git недоступен — доски рядом с проектом
  }
  const fallback = cwd
  await migrateLegacyBoardDir(fallback)
  return fallback
}
