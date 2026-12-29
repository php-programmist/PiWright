/** Веб-оверрайды API: браузерная механика вместо нативной — <input type=file> + upload,
 *  Blob-download, window.open. Нативный десктоп (native=true) сохраняет soundsChoose и
 *  shellOpenExternal через RPC; компоненты остаются транспорт-слепыми. */
import { ATTACHMENT_MAX_DECODED_BYTES, base64FromBytesAsync } from '../../../shared/attachments'
import { errorMessage } from '../../../shared/errors'
import type { AttachmentResult, GitOpResult, KanbanThemeImportResult, PiWrightApi } from '../../../shared/ipc-contracts'

function pickFile(accept: string): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    if (accept.length > 0) input.accept = accept
    input.onchange = () => resolve(input.files?.[0] ?? null)
    input.oncancel = () => resolve(null)
    input.click()
  })
}

function downloadText(name: string, text: string, mime = 'application/json'): void {
  const url = URL.createObjectURL(new Blob([text], { type: mime }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = name
  anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

const cancelledAttachment: AttachmentResult = { ok: false, error: 'cancelled', name: '', isImage: false, ref: '', dataUrl: '' }
const cancelledThemes: KanbanThemeImportResult = { ok: false, error: 'cancelled', themes: [], imported: 0, skipped: 0 }

async function attachmentBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  if (bytes.byteLength > ATTACHMENT_MAX_DECODED_BYTES) throw new Error('Attachment is too large (limit is 32 MiB)')
  return base64FromBytesAsync(bytes)
}

/** Отказ транспорта (кадр сверх лимита, разрыв соединения) — обычный ошибочный результат,
 *  а не необработанное исключение в компоненте. */
async function asResult<T>(run: () => Promise<T>, cancelled: T): Promise<T> {
  try {
    return await run()
  } catch (err) {
    return { ...cancelled, ok: false, error: errorMessage(err) }
  }
}

export function withWebOverrides(api: PiWrightApi, native: boolean): PiWrightApi {
  const overridden: PiWrightApi = {
    ...api,
    async chooseAttachment(project) {
      const file = await pickFile('')
      if (file === null) return cancelledAttachment
      return asResult(async () => api.putAttachment(project, file.name, await attachmentBase64(file)), cancelledAttachment)
    },
    async kanbanThemeImport(project) {
      const file = await pickFile('.json,application/json')
      if (file === null) return cancelledThemes
      return asResult(async () => api.kanbanThemeImportData(await file.text(), project), cancelledThemes)
    },
    async kanbanThemeExport(id, project) {
      const result = await api.kanbanThemeExportData(id, project)
      if (!result.ok) return { ok: false, error: result.error, path: '' }
      downloadText(result.name, result.json)
      return { ok: true, error: null, path: result.name }
    },
  }
  if (!native) {
    overridden.soundsChoose = async () => {
      const file = await pickFile('.wav,.aif,.aiff,.au,audio/wav,audio/aiff,audio/basic')
      if (file === null) return { ok: false, error: null, path: '' }
      return asResult(async () => api.soundsUpload(file.name, await attachmentBase64(file)), { ok: false, error: null, path: '' })
    }
    overridden.shellOpenExternal = async (url: string): Promise<GitOpResult> => {
      if (typeof url !== 'string' || !/^(https?:\/\/|mailto:)/i.test(url.trim())) return { ok: false, error: 'Invalid url' }
      window.open(url.trim(), '_blank', 'noopener,noreferrer')
      return { ok: true, error: null }
    }
  }
  return overridden
}
