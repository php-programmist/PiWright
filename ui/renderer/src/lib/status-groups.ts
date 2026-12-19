import type { SessionRow } from '../stores/sessions'

/** Группы панели «Сессии по статусам», в дефолтном порядке. */
export type StatusGroupId = 'error' | 'active' | 'waiting' | 'unread' | 'read'

export const STATUS_GROUP_IDS: StatusGroupId[] = ['error', 'active', 'waiting', 'unread', 'read']

/** Группа сессии: ошибка/обрыв → ожидание субагентов → живая работа (включая
 *  диалоги confirm/question) → непрочитанное → прочитанное. */
export function statusGroupOf(row: SessionRow, unread: boolean): StatusGroupId {
  if (row.dot === 'error' || row.state === 'error' || row.state === 'disconnected') return 'error'
  if (row.dot === 'waiting' || row.state === 'waiting') return 'waiting'
  if (row.dot === 'busy' || row.dot === 'confirm' || row.dot === 'question' || row.state === 'starting' || row.state === 'streaming') {
    return 'active'
  }
  return unread ? 'unread' : 'read'
}

/** Цвет бейджа группы (классы .proj-badge). */
export const STATUS_GROUP_BADGE: Record<StatusGroupId, string> = {
  error: 'red',
  active: 'busy',
  waiting: 'waiting',
  unread: 'green',
  read: 'read'
}

/** Порядок групп из настроек поверх дефолтного: известные id в сохранённом порядке,
 *  неизвестные/новые группы — в дефолтных позициях в конце. */
export function orderedStatusGroups(saved: string[] | undefined): StatusGroupId[] {
  if (saved === undefined || saved.length === 0) return [...STATUS_GROUP_IDS]
  const known = saved.filter((id): id is StatusGroupId => (STATUS_GROUP_IDS as string[]).includes(id))
  const rest = STATUS_GROUP_IDS.filter((id) => !known.includes(id))
  return [...known, ...rest]
}
