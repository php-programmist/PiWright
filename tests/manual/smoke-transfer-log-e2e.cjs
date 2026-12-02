const { chromium } = require('playwright-core')
const { generateKeyPairSync } = require('node:crypto')
const { mkdtempSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { Server } = require('ssh2')
const { OPEN_MODE, STATUS_CODE } = require('ssh2/lib/protocol/sftp')

const PORT = process.env.SMOKE_CDP ? new URL(process.env.SMOKE_CDP).port : '9223'

/** Минимальный in-memory SFTP-сервер (как в tests/deploy-service.test.ts): достаточно
 *  для fastPut — OPEN/WRITE/CLOSE/FSETSTAT/SETSTAT/MKDIR/STAT. */
class FakeSftp {
  constructor() {
    this.files = new Map()
    this.dirs = new Set(['/'])
  }

  start() {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString()
    return new Promise((resolve) => {
      this.server = new Server({ hostKeys: [pem] }, (client) => {
        client.on('error', () => {})
        client.on('authentication', (ctx) => {
          if (ctx.method === 'password' && ctx.username === 'deploy' && ctx.password === 'deploy-pass') ctx.accept()
          else ctx.reject()
        })
        client.on('ready', () => {
          client.on('session', (accept) => {
            const session = accept()
            session.on('sftp', (acceptSftp) => this.handleSftp(acceptSftp()))
          })
        })
      })
      this.server.listen(0, '127.0.0.1', () => {
        const addr = this.server.address()
        resolve(typeof addr === 'object' && addr !== null ? addr.port : 0)
      })
    })
  }

  stop() {
    this.server.close()
  }

  handleSftp(sftp) {
    const handles = new Map()
    let nextHandle = 1
    const ok = (reqid) => sftp.status(reqid, STATUS_CODE.OK)
    const noSuch = (reqid) => sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE)
    sftp.on('OPEN', (reqid, filename, flags) => {
      if ((flags & OPEN_MODE.WRITE) === 0) return noSuch(reqid)
      const handle = Buffer.alloc(4)
      handle.writeUInt32BE(nextHandle, 0)
      handles.set(nextHandle, { path: filename })
      nextHandle += 1
      sftp.handle(reqid, handle)
    })
    sftp.on('WRITE', (reqid, handle, offset, chunk) => {
      const state = handles.get(handle.readUInt32BE(0))
      if (state === undefined) return sftp.status(reqid, STATUS_CODE.FAILURE)
      const existing = this.files.get(state.path) ?? { data: Buffer.alloc(0), mtime: 0 }
      const data = offset === 0 ? Buffer.from(chunk) : Buffer.concat([existing.data.subarray(0, offset), Buffer.from(chunk)])
      this.files.set(state.path, { data, mtime: Date.now() })
      ok(reqid)
    })
    sftp.on('CLOSE', (reqid) => ok(reqid))
    sftp.on('FSETSTAT', (reqid) => ok(reqid))
    sftp.on('SETSTAT', (reqid) => ok(reqid))
    sftp.on('MKDIR', (reqid, path) => {
      this.dirs.add(path)
      ok(reqid)
    })
    sftp.on('STAT', (reqid, path) => {
      if (this.dirs.has(path)) return sftp.attrs(reqid, { mode: 0o040755, size: 0, mtime: 1 })
      const file = this.files.get(path)
      if (file === undefined) return noSuch(reqid)
      sftp.attrs(reqid, { mode: 0o100644, size: file.data.length, mtime: file.mtime })
    })
  }
}

;(async () => {
  const fake = new FakeSftp()
  const fakePort = await fake.start()

  const b = await chromium.connectOverCDP(`http://localhost:${PORT}`)
  const p = b.contexts()[0].pages()[0]
  await p.waitForTimeout(1500)

  let failed = false
  const check = (name, ok, detail) => {
    console.log(`${name}: ${ok ? 'OK' : `FAIL — ${detail}`}`)
    if (!ok) failed = true
  }

  // Чистое состояние: журнал и терминал закрыты.
  await p.evaluate(() => {
    document.querySelector('.tlog-toggle')?.click()
    document.querySelector('.term-toggle')?.click()
  })
  await p.waitForTimeout(300)

  // Проект с файлом + цель деплоя (save) на фейковый сервер + цель с мёртвым портом.
  const projectDir = mkdtempSync(join(tmpdir(), 'piwright-tlog-'))
  writeFileSync(join(projectDir, 'a.txt'), 'hello journal')
  const project = { kind: 'native', dir: projectDir }
  const key = `native\u0000${projectDir.replace(/\\/g, '/')}`
  const settings = await p.evaluate(async ({ project, key, fakePort }) => {
    const current = await window.piwright.getSettings()
    return window.piwright.setSettings({
      ...current,
      projects: [...current.projects, project],
      sshServers: [
        ...current.sshServers,
        { id: 'srv-tlog', name: 'fake', host: '127.0.0.1', port: fakePort, user: 'deploy', auth: 'password' },
        { id: 'srv-dead', name: 'dead', host: '127.0.0.1', port: 1, user: 'deploy', auth: 'password' }
      ],
      projectDeployTargets: {
        ...current.projectDeployTargets,
        [key]: [
          { id: 'dep-ok', name: 'good', serverId: 'srv-tlog', mappings: [{ local: '', remote: '/var/www' }], deployMode: 'save', watchMode: 'watcher', deleteRemote: true },
          { id: 'dep-bad', name: 'dead', serverId: 'srv-dead', mappings: [{ local: '', remote: '/var/www' }], deployMode: 'save', watchMode: 'watcher', deleteRemote: true }
        ]
      }
    })
  }, { project, key, fakePort })
  await p.evaluate((serverId) => window.piwright.sshSetSecret(serverId, { password: 'deploy-pass' }), 'srv-tlog')
  await p.evaluate((serverId) => window.piwright.sshSetSecret(serverId, { password: 'deploy-pass' }), 'srv-dead')
  check('settings-saved', Array.isArray(settings?.projects) && settings.projects.some((x) => x.dir === projectDir), 'project missing')

  // Запись файла → автозагрузка (save): успешная на good, ошибочная на dead.
  const wr = await p.evaluate(async ({ project }) => window.piwright.filesWrite(project, 'a.txt', 'hello journal v2'), { project })
  check('file-write', wr?.ok === true, `write=${JSON.stringify(wr)}`)
  await p.waitForTimeout(4000)

  // Ошибка автозагрузки сама открыла док.
  check('auto-open-on-error', (await p.locator('.tlog-dock').count()) === 1, 'dock did not auto-open')

  const rows = await p.locator('.tlog-row').count()
  check('rows-rendered', rows === 2, `rows=${rows}`)
  const errRows = await p.locator('.tlog-row.error').count()
  check('error-row-red', errRows === 1, `errorRows=${errRows}`)
  const errText = errRows > 0 ? await p.locator('.tlog-row.error .tlog-err').textContent() : ''
  check('error-message', typeof errText === 'string' && errText.length > 0, `errText=${errText}`)
  const msgs = await p.locator('.tlog-msg').allTextContents()
  const uploadLine = msgs.find((m) => m.includes(`Upload file '${join(projectDir, 'a.txt').replace(/\\/g, '\\\\')}'`) || m.includes('a.txt'))
  check('upload-line-format', typeof uploadLine === 'string' && uploadLine.startsWith('Upload file') && uploadLine.includes('/var/www/a.txt'), `msgs=${JSON.stringify(msgs)}`)
  const ts = await p.locator('.tlog-ts').first().textContent()
  check('ts-format', /^\[\d{2}\.\d{2}\.\d{4} \d{1,2}:\d{2}\]$/.test(ts ?? ''), `ts=${ts}`)

  // Фильтры: только ошибки / только успешные.
  await p.locator('.tlog-filter-btn').nth(1).click()
  await p.waitForTimeout(200)
  check('filter-errors', (await p.locator('.tlog-row').count()) === 1 && (await p.locator('.tlog-row.error').count()) === 1, 'errors filter wrong')
  await p.locator('.tlog-filter-btn').nth(2).click()
  await p.waitForTimeout(200)
  check('filter-success', (await p.locator('.tlog-row').count()) === 1 && (await p.locator('.tlog-row.error').count()) === 0, 'success filter wrong')
  await p.locator('.tlog-filter-btn').nth(0).click()

  // Файл реально ушёл на фейковый сервер.
  check('uploaded-to-server', fake.files.get('/var/www/a.txt')?.data.toString('utf8') === 'hello journal v2', 'file missing on fake server')

  await p.screenshot({ path: 'tests/manual/transfer-log-panel.png' })

  fake.stop()
  await b.close()
  process.exit(failed ? 1 : 0)
})().catch((e) => {
  console.error(e.message)
  process.exit(1)
})
