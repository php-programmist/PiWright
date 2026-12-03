/** Bridge: a panel (browser Draw) pushes an AttachmentResult into the chat composer. */
import type { AttachmentResult } from '../../../shared/ipc-contracts'

type Listener = (res: AttachmentResult) => void

const listeners = new Set<Listener>()

export function onAttachmentInject(listener: Listener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function injectAttachment(res: AttachmentResult): void {
  for (const listener of listeners) listener(res)
}
