export function notePipelineStatuses(
  seen: Map<number, string>,
  items: { id: number; status: string }[]
): { success: boolean; failure: boolean } {
  let success = false
  let failure = false
  for (const item of items) {
    const previous = seen.get(item.id)
    seen.set(item.id, item.status)
    if (previous === undefined || previous === item.status) continue
    if (item.status === 'success') success = true
    else if (item.status === 'failed') failure = true
  }
  return { success, failure }
}