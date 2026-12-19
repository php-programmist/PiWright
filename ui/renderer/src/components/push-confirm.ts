export function canConfirmPush(
  preview: { ok: boolean; upstream: string | null; commits: readonly unknown[]; tags?: readonly unknown[] } | null,
  busy: boolean,
  pushTags = false
): boolean {
  if (preview === null || !preview.ok || busy) return false
  if (preview.commits.length > 0 || preview.upstream === null) return true
  return pushTags && (preview.tags?.length ?? 0) > 0
}

export function showDialogForcePush(
  forceWithLease: boolean,
  branch: string | null,
  preview: { ok: boolean; upstream: string | null } | null
): boolean {
  if (forceWithLease || branch === null) return false
  if (preview === null) return true
  return preview.ok && preview.upstream !== null
}
