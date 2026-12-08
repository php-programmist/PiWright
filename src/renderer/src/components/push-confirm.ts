export function canConfirmPush(
  preview: { ok: boolean; upstream: string | null; commits: readonly unknown[] } | null,
  busy: boolean
): boolean {
  if (preview === null || !preview.ok || busy) return false
  return preview.commits.length > 0 || preview.upstream === null
}
