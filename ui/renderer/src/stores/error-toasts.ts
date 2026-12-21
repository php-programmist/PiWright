import { create } from 'zustand'
import { sanitizeErrorText } from '../../../shared/errors'

const MAX_TOASTS = 5

export interface ErrorToast {
  id: number
  text: string
}

interface ErrorToastsState {
  toasts: ErrorToast[]
  push: (text: string) => number
  pushChannel: (channel: string, error: string) => number
  dismiss: (id: number) => void
}

let nextId = 1

export const useErrorToastsStore = create<ErrorToastsState>((set, get) => ({
  toasts: [],

  push: (text) => {
    const id = nextId++
    set((state) => ({ toasts: [...state.toasts, { id, text: sanitizeErrorText(text) }].slice(-MAX_TOASTS) }))
    return id
  },

  pushChannel: (channel, error) => get().push(`${channel}: ${error}`),

  dismiss: (id) => set((state) => ({ toasts: state.toasts.filter((toast) => toast.id !== id) }))
}))
