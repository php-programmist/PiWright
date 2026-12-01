/* Setup for smoke-deploy.cjs: creates temp project (git repo with main/feature branches),
 * seeds smoke userdata settings.json (project + sshServers + deploy target, no BOM),
 * prints JSON with paths for the orchestrator. Usage: node smoke-deploy-setup.cjs <userdataDir> */
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { execFileSync } = require('node:child_process')

const userdata = process.argv[2]
if (!userdata) throw new Error('usage: node smoke-deploy-setup.cjs <userdataDir>')

const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'piwright-smoke-deploy-'))
const remoteRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'piwright-smoke-remote-'))
fs.mkdirSync(path.join(remoteRoot, 'www'), { recursive: true })
const git = (args) => execFileSync('git', ['-C', projectDir, ...args], { stdio: 'ignore' })

git(['init', '-b', 'main'])
git(['config', 'user.email', 'smoke@smoke'])
git(['config', 'user.name', 'smoke'])
fs.mkdirSync(path.join(projectDir, 'src'), { recursive: true })
fs.writeFileSync(path.join(projectDir, 'src', 'a.txt'), 'main version')
git(['add', '.'])
git(['commit', '-m', 'main'])
git(['checkout', '-b', 'feature'])
fs.writeFileSync(path.join(projectDir, 'src', 'a.txt'), 'feature version')
git(['add', '.'])
git(['commit', '-m', 'feature'])
git(['checkout', 'main'])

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
        deployMode: 'auto',
        watchMode: 'events',
        deleteRemote: true
      }
    ]
  },
  projectDbConnections: {}
}

fs.mkdirSync(userdata, { recursive: true })
fs.writeFileSync(path.join(userdata, 'settings.json'), JSON.stringify(settings, null, 2), { encoding: 'utf8' })

console.log(
  JSON.stringify({
    projectDir,
    remoteRoot,
    userdata,
    settingsPath: path.join(userdata, 'settings.json')
  })
)
