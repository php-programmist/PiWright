/** Общий confirm-стор (без JSX — импортируется и из сторов): zustand-очередь из одного
 *  pending-запроса. Хост-компонент — ConfirmDialog.tsx (монтируется в App). confirm() возвращает Promise. */
import { create } from 'zustand'

export interface ConfirmOptions {
  message: string
  /** Текст кнопки подтверждения; по умолчанию «OK». */
  confirmLabel?: string
  /** Красная кнопка подтверждения (удаление). */
  danger?: boolean
  /** Одна кнопка OK вместо OK/Cancel (показ ошибки). */
  okOnly?: boolean
}

interface Pending extends ConfirmOptions {
  resolve: (value: boolean) => void
}

interface ConfirmState {
  pending: Pending | null
  confirm: (options: ConfirmOptions) => Promise<boolean>
  answer: (value: boolean) => void
}

export const useConfirmStore = create<ConfirmState>((set, get) => ({
  pending: null,

  confirm: (options) =>
    new Promise<boolean>((resolve) => {
      const previous = get().pending
      if (previous !== null) previous.resolve(false)
      set({ pending: { ...options, resolve } })
    }),

  answer: (value) => {
    const pending = get().pending
    if (pending === null) return
    set({ pending: null })
    pending.resolve(value)
  }
}))

export function confirmDialog(options: ConfirmOptions): Promise<boolean> {
  return useConfirmStore.getState().confirm(options)
}
