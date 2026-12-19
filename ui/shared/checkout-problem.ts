/** Разбор stderr `git checkout`: чекаут заблокирован локальными изменениями
 *  ("Your local changes to the following files would be overwritten by checkout" —
 *  файлы идут табулированными строками после этой строки). */

export function parseCheckoutBlockedFiles(error: string): string[] | null {
  const lines = error.split('\n')
  const marker = lines.findIndex((line) => line.includes('would be overwritten by checkout'))
  if (marker === -1) return null
  const files: string[] = []
  for (let i = marker + 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (!line.startsWith('\t')) break
    const name = line.trim()
    if (name.length > 0) files.push(name)
  }
  return files
}
