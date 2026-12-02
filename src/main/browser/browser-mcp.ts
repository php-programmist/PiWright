/** Managed MCP-запись встроенного браузера в user-scope mcp.json бэкенда проекта:
 *  `piwright-browser` = `npx @playwright/mcp@latest`. Порт не вшивается в аргументы —
 *  ephemeral порт меняется между запусками приложения, эндпоинт доезжает до MCP-сервера
 *  через env `PLAYWRIGHT_MCP_CDP_ENDPOINT` (инъекция в спавн сессии). Пользовательские
 *  записи не трогаются: read-modify-write через listMcpServers/saveMcpServers. */
import type { ProjectEntry, Settings } from '../../shared/ipc-contracts'
import { listMcpServers, saveMcpServers } from '../mcp/mcp-config'

export const BROWSER_MCP_NAME = 'piwright-browser'

export function browserMcpConfig(): Record<string, unknown> {
  return { command: 'npx', args: ['@playwright/mcp@latest'] }
}

/** endpoint=null — запись убирается (браузер выключен/закрыт); true — файл в целевом состоянии. */
export async function syncBrowserMcp(project: ProjectEntry, settings: Settings, endpoint: string | null): Promise<boolean> {
  // SSH: удалённый хост не достучится до localhost-порта main — запись там бессмысленна.
  if (project.kind === 'ssh') return true
  const list = await listMcpServers(project, 'user', settings)
  if (!list.ok) return false
  const others = list.servers.filter((s) => s.name !== BROWSER_MCP_NAME)
  const existing = list.servers.find((s) => s.name === BROWSER_MCP_NAME)
  if (endpoint === null) {
    if (existing === undefined) return true
    return (await saveMcpServers(project, 'user', settings, others)).ok
  }
  const desired = browserMcpConfig()
  if (existing !== undefined && JSON.stringify(existing.config) === JSON.stringify(desired)) return true
  return (await saveMcpServers(project, 'user', settings, [...others, { name: BROWSER_MCP_NAME, config: desired }])).ok
}
