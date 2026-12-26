import { useEffect, useRef } from 'react'

type EscapeHandler = () => void

const stack: EscapeHandler[] = []

function onKeyDown(e: KeyboardEvent): void {
  if (e.key !== 'Escape') return
  const top = stack[stack.length - 1]
  if (top === undefined) return
  e.preventDefault()
  top()
}

export function pushEscape(handler: EscapeHandler): () => void {
  stack.push(handler)
  if (stack.length === 1) window.addEventListener('keydown', onKeyDown)
  return () => {
    const index = stack.lastIndexOf(handler)
    if (index === -1) return
    stack.splice(index, 1)
    if (stack.length === 0) window.removeEventListener('keydown', onKeyDown)
  }
}

export function useEscape(handler: EscapeHandler, active = true): void {
  const ref = useRef(handler)
  useEffect(() => {
    ref.current = handler
  })
  useEffect(() => {
    if (!active) return
    return pushEscape(() => ref.current())
  }, [active])
}
