/* Seeds settings.json + project dir for smoke-files-move: native project with
 * alpha.txt, beta/inner.txt, gamma/. Usage: node smoke-files-move-seed.cjs <user-data-dir> */
const fs = require('node:fs')
const path = require('node:path')
const ud = process.argv[2]
if (!ud) throw new Error('usage: node smoke-files-move-seed.cjs <user-data-dir>')
const projDir = path.join(require('node:os').tmpdir(), 'piwright-smoke-move-proj')
fs.rmSync(projDir, { recursive: true, force: true })
fs.mkdirSync(path.join(projDir, 'beta'), { recursive: true })
fs.mkdirSync(path.join(projDir, 'gamma'), { recursive: true })
fs.writeFileSync(path.join(projDir, 'alpha.txt'), 'alpha')
fs.writeFileSync(path.join(projDir, 'beta', 'inner.txt'), 'inner')
fs.mkdirSync(ud, { recursive: true })
const settingsPath = path.join(ud, 'settings.json')
let settings = {}
try {
  settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
} catch {}
settings.language = 'en'
settings.projects = [{ kind: 'native', dir: projDir, name: 'smoke-move' }]
fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf8')
console.log('SEEDED', settingsPath, 'project', projDir)
