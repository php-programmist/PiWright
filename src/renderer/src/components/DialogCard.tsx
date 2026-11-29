import { useState } from 'react'
import type { DialogAnswer, ExtensionDialog } from '../../../shared/agent-events'
import { AskQuestionCard } from './AskQuestionCard'
import { useT } from '../lib/i18n'

const RECEIPT_TEXT: Record<string, string> = {
  answered: 'answered',
  cancelled: 'cancelled',
  expired: 'expired — pi applied the default answer'
}

/** Черновики value input/editor по dialogId (вне reactive-стора): ChatView размонтируется при смене
 *  вкладки, локальный state карточки сбросился бы — переживаем размонтирование, как draftMap. */
const dialogValuesMap = new Map<string, string>()

/** Инлайн-карточка диалога расширения pi (`confirm`/`select`/`input`/`editor`/`ask`).
 *  После ответа — квитанция вместо кнопок; первый ответ выигрывает (main-сторона). */
export function DialogCard({
  dialog,
  dialogId,
  receipt,
  onAnswer
}: {
  dialog: ExtensionDialog
  dialogId: string
  receipt: string | null
  onAnswer: (answer: DialogAnswer) => void
}): React.JSX.Element {
  const [value, setValue] = useState(
    () => dialogValuesMap.get(dialogId) ?? (dialog.kind === 'editor' ? (dialog.prefill ?? '') : '')
  )
  const t = useT()

  const changeValue = (v: string): void => {
    dialogValuesMap.set(dialogId, v)
    setValue(v)
  }

  if (dialog.kind === 'ask') {
    return <AskQuestionCard request={dialog.request} dialogId={dialogId} receipt={receipt} onAnswer={onAnswer} />
  }

  if (receipt !== null) {
    return <div className="dialog-card receipt">{t(RECEIPT_TEXT[receipt] ?? receipt)}</div>
  }

  const answer = (a: DialogAnswer): void => onAnswer(a)

  return (
    <div className="dialog-card">
      <div className="dialog-title">{dialog.title.length > 0 ? dialog.title : t('pi asks')}</div>
      {dialog.kind === 'confirm' && (
        <>
          {dialog.message !== null && <div className="dialog-body">{dialog.message}</div>}
          <div className="dialog-buttons">
            <button onClick={() => answer({ kind: 'confirmed', confirmed: true })}>{t('Yes')}</button>
            <button onClick={() => answer({ kind: 'confirmed', confirmed: false })}>{t('No')}</button>
          </div>
        </>
      )}
      {dialog.kind === 'select' && (
        <>
          {dialog.body !== null && <div className="dialog-body">{dialog.body}</div>}
          <div className="dialog-buttons">
            {dialog.options.map((option) => (
              <button key={option} onClick={() => answer({ kind: 'value', value: option })}>
                {option}
              </button>
            ))}
            <button onClick={() => answer({ kind: 'cancelled' })}>{t('Cancel')}</button>
          </div>
        </>
      )}
      {dialog.kind === 'input' && (
        <>
          <input
            value={value}
            placeholder={dialog.placeholder ?? ''}
            onChange={(e) => changeValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') answer({ kind: 'value', value })
            }}
          />
          <div className="dialog-buttons">
            <button onClick={() => answer({ kind: 'value', value })}>{t('OK')}</button>
            <button onClick={() => answer({ kind: 'cancelled' })}>{t('Cancel')}</button>
          </div>
        </>
      )}
      {dialog.kind === 'editor' && (
        <>
          <textarea value={value} rows={6} onChange={(e) => changeValue(e.target.value)} />
          <div className="dialog-buttons">
            <button onClick={() => answer({ kind: 'value', value })}>{t('OK')}</button>
            <button onClick={() => answer({ kind: 'cancelled' })}>{t('Cancel')}</button>
          </div>
        </>
      )}
    </div>
  )
}
