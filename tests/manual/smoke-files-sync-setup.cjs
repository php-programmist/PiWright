/* Setup for smoke-files-sync.cjs: temp project with src/ files differing from the remote
 * mirror, seeds smoke userdata settings.json (project + sshServers + deploy target src → /www,
 * no BOM), prints JSON with paths. Usage: node smoke-files-sync-setup.cjs <userdataDir> */
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')

const userdata = process.argv[2]
if (!userdata) throw new Error('usage: node smoke-files-sync-setup.cjs <userdataDir>')

const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'piwright-smoke-sync-'))
const remoteRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'piwright-smoke-sync-remote-'))
fs.mkdirSync(path.join(remoteRoot, 'www'), { recursive: true })
fs.mkdirSync(path.join(projectDir, 'src'), { recursive: true })
fs.mkdirSync(path.join(projectDir, 'src', 'sub'), { recursive: true })
fs.mkdirSync(path.join(remoteRoot, 'www', 'sub'), { recursive: true })

fs.writeFileSync(path.join(projectDir, 'src', 'same.txt'), 'equal content')
fs.writeFileSync(path.join(remoteRoot, 'www', 'same.txt'), 'equal content')
fs.writeFileSync(path.join(projectDir, 'src', 'diff.txt'), 'local version of diff file')
fs.writeFileSync(path.join(remoteRoot, 'www', 'diff.txt'), 'remote')
fs.writeFileSync(path.join(projectDir, 'src', 'local-only.txt'), 'only here')
fs.writeFileSync(path.join(remoteRoot, 'www', 'remote-only.txt'), 'only there')
fs.writeFileSync(path.join(projectDir, 'src', 'sub', 'nested-diff.txt'), 'local nested')
fs.writeFileSync(path.join(remoteRoot, 'www', 'sub', 'nested-diff.txt'), 'remote nested')

const key = `native\u0000${projectDir.replace(/\\/g, '/')}`
const settings = {
  wslDistro: '',
  language: 'en',
  kanbanEnabled: false,
  sendOnEnter: true,
  theme: 'dark',
  panels: {},
  projects: [{ kind: 'native', dir: projectDir }],
  sshServers: [{ id: 'srv-smoke', name: 'smoke-srv', host: '127.0.0.1', port: 2299, user: 'smoke', auth: 'password' }],
  projectDeployTargets: {
    [key]: [
      {
        id: 'dep-smoke',
        name: 'smoke-target',
        serverId: 'srv-smoke',
        mappings: [{ local: 'src', remote: '/www' }],
        deployMode: 'off',
        watchMode: 'watcher',
        deleteRemote: true
      }
    ]
  },
  projectDbConnections: {}
}

fs.mkdirSync(userdata, { recursive: true })
fs.writeFileSync(path.join(userdata, 'settings.json'), JSON.stringify(settings, null, 2), { encoding: 'utf8' })

console.log(JSON.stringify({ projectDir, remoteRoot, userdata, settingsPath: path.join(userdata, 'settings.json') }))
