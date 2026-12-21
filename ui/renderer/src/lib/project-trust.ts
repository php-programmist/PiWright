import type { BackendMode } from '../../../shared/ipc-contracts'
import { useErrorToastsStore } from '../stores/error-toasts'

/** Чекбокс Trusted: уже trusted — молча; ошибка записи — alert, проект всё равно добавляется. */
export async function grantProjectTrust(kind: BackendMode, dir: string): Promise<void> {
  const status = await window.piwright.projectTrustStatus(kind, dir)
  if (status.ok && status.trusted) return
  const granted = await window.piwright.projectTrustGrant(kind, dir)
  if (!granted.ok) useErrorToastsStore.getState().push(granted.error ?? 'Failed to update Trusted')
}
