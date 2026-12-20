import type { BackendMode } from '../../../shared/ipc-contracts'

/** Чекбокс Trusted: уже trusted — молча; ошибка записи — alert, проект всё равно добавляется. */
export async function grantProjectTrust(kind: BackendMode, dir: string): Promise<void> {
  const status = await window.piwright.projectTrustStatus(kind, dir)
  if (status.ok && status.trusted) return
  const granted = await window.piwright.projectTrustGrant(kind, dir)
  if (!granted.ok) window.alert(granted.error ?? 'Failed to update Trusted')
}
