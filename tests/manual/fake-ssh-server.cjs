/** Fake SSH/SFTP server for deploy smoke: password auth, in-memory SFTP that mirrors
 *  writes/deletes to a real local directory (REMOTE_ROOT) so the smoke can verify uploads
 *  by reading the disk. Usage: node fake-ssh-server.cjs <port> <remoteRoot> */
const { Server } = require('ssh2')
const { createRequire } = require('node:module')
const fs = require('node:fs')
const path = require('node:path')

const PORT = Number(process.argv[2] || 2222)
const REMOTE_ROOT = process.argv[3]
const USER = 'smoke'
const PASSWORD = 'smoke-pass'

const { OPEN_MODE, STATUS_CODE } = createRequire(require.resolve('ssh2/package.json'))('ssh2/lib/protocol/sftp')

const hostKey = fs.readFileSync(path.join(__dirname, 'fake-ssh-host.key'))

const realPath = (virtual) => path.join(REMOTE_ROOT, virtual.replace(/^\/+/, '').replace(/\//g, path.sep))

const server = new Server({ hostKeys: [hostKey] }, (client) => {
  client.on('error', () => {})
  client.on('authentication', (ctx) => {
    if (ctx.method === 'password' && ctx.username === USER) ctx.accept()
    else ctx.reject()
  })
  client.on('ready', () => {
    client.on('session', (accept) => {
      const session = accept()
      session.on('sftp', (acceptSftp) => {
        const sftp = acceptSftp()
        const handles = new Map()
        let nextHandle = 1
        const handleNum = (h) => (Buffer.isBuffer(h) && h.length === 4 ? h.readUInt32BE(0) : -1)
        const ok = (reqid) => sftp.status(reqid, STATUS_CODE.OK)
        const fail = (reqid) => sftp.status(reqid, STATUS_CODE.FAILURE)
        const noSuch = (reqid) => sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE)
        const attrsOf = (virtual) => {
          const real = realPath(virtual)
          try {
            const st = fs.statSync(real)
            return { mode: st.mode, size: st.size, mtime: Math.floor(st.mtimeMs / 1000) }
          } catch {
            return null
          }
        }
        sftp.on('OPEN', (reqid, filename, flags) => {
          const isWrite = (flags & OPEN_MODE.WRITE) !== 0
          if (!isWrite && attrsOf(filename) === null) {
            noSuch(reqid)
            return
          }
          const handle = Buffer.alloc(4)
          handle.writeUInt32BE(nextHandle, 0)
          handles.set(nextHandle, { path: filename, write: isWrite, sent: false })
          nextHandle += 1
          sftp.handle(reqid, handle)
        })
        sftp.on('WRITE', (reqid, handle, offset, chunk) => {
          const state = handles.get(handleNum(handle))
          if (state === undefined || !state.write) {
            fail(reqid)
            return
          }
          const real = realPath(state.path)
          fs.mkdirSync(path.dirname(real), { recursive: true })
          if (offset === 0) fs.writeFileSync(real, chunk)
          else {
            const existing = fs.existsSync(real) ? fs.readFileSync(real) : Buffer.alloc(0)
            fs.writeFileSync(real, Buffer.concat([existing.subarray(0, offset), Buffer.from(chunk)]))
          }
          ok(reqid)
        })
        sftp.on('READ', (reqid, handle, _offset, length) => {
          const state = handles.get(handleNum(handle))
          if (state === undefined || state.write) {
            fail(reqid)
            return
          }
          if (state.sent) {
            sftp.status(reqid, STATUS_CODE.EOF)
            return
          }
          state.sent = true
          const data = fs.readFileSync(realPath(state.path))
          sftp.data(reqid, data.subarray(0, Math.min(length, data.length)))
        })
        sftp.on('CLOSE', (reqid) => ok(reqid))
        sftp.on('FSTAT', (reqid, handle) => {
          const state = handles.get(handleNum(handle))
          const attrs = state !== undefined ? attrsOf(state.path) : null
          sftp.attrs(reqid, attrs ?? { mode: 0o100644, size: 0, mtime: 1 })
        })
        sftp.on('STAT', (reqid, virtualPath) => {
          const attrs = attrsOf(virtualPath)
          if (attrs === null) noSuch(reqid)
          else sftp.attrs(reqid, attrs)
        })
        sftp.on('SETSTAT', (reqid, virtualPath, attrs) => {
          try {
            if (typeof attrs?.mode === 'number') fs.chmodSync(realPath(virtualPath), attrs.mode & 0o7777)
            ok(reqid)
          } catch {
            noSuch(reqid)
          }
        })
        sftp.on('FSETSTAT', (reqid) => ok(reqid))
        sftp.on('MKDIR', (reqid, virtualPath) => {
          fs.mkdirSync(realPath(virtualPath), { recursive: true })
          ok(reqid)
        })
        sftp.on('REMOVE', (reqid, virtualPath) => {
          try {
            fs.rmSync(realPath(virtualPath))
            ok(reqid)
          } catch {
            noSuch(reqid)
          }
        })
        sftp.on('OPENDIR', (reqid, virtualPath) => {
          if (!fs.existsSync(realPath(virtualPath)) || !fs.statSync(realPath(virtualPath)).isDirectory()) {
            noSuch(reqid)
            return
          }
          const handle = Buffer.alloc(4)
          handle.writeUInt32BE(nextHandle, 0)
          handles.set(nextHandle, { path: virtualPath, write: false, dirRead: false })
          nextHandle += 1
          sftp.handle(reqid, handle)
        })
        sftp.on('READDIR', (reqid, handle) => {
          const state = handles.get(handleNum(handle))
          if (state === undefined || state.write) {
            fail(reqid)
            return
          }
          // Клиент ssh2 читает каталог до статуса EOF: первый READDIR — список, повторный — EOF.
          if (state.dirRead) {
            sftp.status(reqid, STATUS_CODE.EOF)
            return
          }
          state.dirRead = true
          const real = realPath(state.path)
          const items = fs.readdirSync(real, { withFileTypes: true }).map((e) => ({
            filename: e.name,
            longname: e.name,
            attrs: attrsOf(path.join(state.path, e.name).replace(/\\/g, '/')) ?? { mode: e.isDirectory() ? 0o040755 : 0o100644, size: 0, mtime: 1 }
          }))
          sftp.name(reqid, items)
        })
        sftp.on('RENAME', (reqid, from, to) => {
          try {
            fs.renameSync(realPath(from), realPath(to))
            ok(reqid)
          } catch {
            noSuch(reqid)
          }
        })
        sftp.on('RMDIR', (reqid, virtualPath) => {
          try {
            fs.rmdirSync(realPath(virtualPath))
            ok(reqid)
          } catch {
            noSuch(reqid)
          }
        })
        sftp.on('REALPATH', (reqid, virtualPath) => {
          sftp.name(reqid, [{ filename: virtualPath, longname: virtualPath, attrs: { mode: 0o040755, size: 0, mtime: 1 } }])
        })
      })
    })
  })
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`fake-ssh listening on ${PORT}, root ${REMOTE_ROOT}`)
})
