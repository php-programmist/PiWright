export interface GraphMark {
  branch: string
  pushed: boolean
}

function pickBranch(hash: string, map: ReadonlyMap<string, ReadonlySet<string>>, headBranch: string | null): string | null {
  const candidates = [...map.keys()].filter((branch) => map.get(branch)?.has(hash))
  if (candidates.length === 0) return null
  if (headBranch !== null && candidates.includes(headBranch)) return headBranch
  return candidates.sort()[0]!
}

export function classifyCommitGraph(
  hashes: readonly string[],
  unpushed: ReadonlyMap<string, ReadonlySet<string>>,
  pushed: ReadonlyMap<string, ReadonlySet<string>>,
  headBranch: string | null
): Map<string, GraphMark> {
  const marks = new Map<string, GraphMark>()
  for (const hash of hashes) {
    const unpushedBranch = pickBranch(hash, unpushed, headBranch)
    if (unpushedBranch !== null) {
      marks.set(hash, { branch: unpushedBranch, pushed: false })
      continue
    }
    const pushedBranch = pickBranch(hash, pushed, headBranch)
    if (pushedBranch !== null) marks.set(hash, { branch: pushedBranch, pushed: true })
  }
  return marks
}