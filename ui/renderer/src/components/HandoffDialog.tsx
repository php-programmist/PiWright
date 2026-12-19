/** Модальное окно «Handoff»: что передавать (инструкция агенту), модель, уровень мышления, проект;
 *  при активном ходе — режим доставки (Steer — прервать после текущего шага, Follow up — после завершения хода). */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { ProjectEntry } from '../../../shared/ipc-contracts'
import type { PiModelInfo } from '../../../shared/protocol-types'
import { useT } from '../lib/i18n'

export interface HandoffSubmit {
  instructions: string
  model: string
  thinkingLevel: string | null
  project: ProjectEntry | null
  behavior: 'steer' | 'followUp'
}

export function projectKeyOf(project: ProjectEntry): string {
  return `${project.kind}\u0000${project.dir}`
}

function dirName(dir: string): string {
  const parts = dir.replace(/[\\/]+$/, '').split(/[\\/]/)
  return parts[parts.length - 1] || dir
}

export function projectLabel(project: ProjectEntry): string {
  const kind = project.kind === 'wsl' ? 'WSL' : project.kind === 'ssh' ? 'SSH' : 'Local'
  return `${project.name ?? dirName(project.dir)} (${kind})`
}

export function HandoffDialog(props: {
  models: PiModelInfo[]
  modelKey: string | null
  thinkingLevel: string | null
  projects: ProjectEntry[]
  currentProject: ProjectEntry
  streaming: boolean
  onCancel: () => void
  onSubmit: (submit: HandoffSubmit) => void
}): React.JSX.Element {
  const t = useT()
  const [instructions, setInstructions] = useState('')
  const [model, setModel] = useState(
    props.modelKey ?? (props.models[0] !== undefined ? `${props.models[0].provider}/${props.models[0].id}` : '')
  )
  const [thinking, setThinking] = useState<string | null>(props.thinkingLevel)
  const [projectKey, setProjectKey] = useState(projectKeyOf(props.currentProject))
  const [behavior, setBehavior] = useState<'steer' | 'followUp'>('followUp')
  const textRef = useRef<HTMLTextAreaElement | null>(null)

  useEffect(() => {
    textRef.current?.focus()
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') props.onCancel()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const selectedModel = useMemo(
    () => props.models.find((m) => `${m.provider}/${m.id}` === model) ?? null,
    [props.models, model]
  )
  const levels = selectedModel !== null ? selectedModel.thinkingLevels : []

  const changeModel = (key: string): void => {
    setModel(key)
    const next = props.models.find((m) => `${m.provider}/${m.id}` === key)
    if (next === undefined || !next.thinkingLevels.includes(thinking ?? '')) setThinking(null)
  }

  const submit = (): void => {
    const project = props.projects.find((p) => projectKeyOf(p) === projectKey) ?? null
    props.onSubmit({
      instructions,
      model,
      thinkingLevel: thinking !== null && levels.includes(thinking) ? thinking : null,
      project,
      behavior
    })
  }

  return (
    <div
      className="files-rename-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) props.onCancel()
      }}
    >
      <div className="handoff-box">
        <div className="files-rename-title">{t('Handoff to a new session')}</div>
        <textarea
          ref={textRef}
          className="handoff-prompt"
          rows={5}
          placeholder={t('What to transfer (optional) — the agent rewrites it into the prompt of the new session')}
          value={instructions}
          onChange={(e) => setInstructions(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault()
              submit()
            }
          }}
        />
        <div className="handoff-hint">{t('Text is an instruction to the current agent, not the prompt of the new session')}</div>
        <label className="handoff-field">
          <span>{t('Model')}</span>
          <select className="model-select" value={model} onChange={(e) => changeModel(e.target.value)}>
            {props.models.map((m) => (
              <option key={`${m.provider}/${m.id}`} value={`${m.provider}/${m.id}`}>
                {m.name}
              </option>
            ))}
          </select>
        </label>
        {levels.length > 0 && (
          <label className="handoff-field">
            <span>{t('Thinking level')}</span>
            <select className="model-select" value={thinking ?? ''} onChange={(e) => setThinking(e.target.value === '' ? null : e.target.value)}>
              <option value="">{t('Default for the model')}</option>
              {levels.map((level: string) => (
                <option key={level} value={level}>
                  {level}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="handoff-field">
          <span>{t('Project')}</span>
          <select className="model-select" value={projectKey} onChange={(e) => setProjectKey(e.target.value)}>
            {props.projects.map((p) => (
              <option key={projectKeyOf(p)} value={projectKeyOf(p)}>
                {projectLabel(p)}
              </option>
            ))}
          </select>
        </label>
        {props.streaming && (
          <div className="handoff-behavior" role="radiogroup">
            <label>
              <input type="radio" name="handoff-behavior" checked={behavior === 'steer'} onChange={() => setBehavior('steer')} />
              <span>{t('Steer')}: {t("interrupt after the current step and hand off")}</span>
            </label>
            <label>
              <input type="radio" name="handoff-behavior" checked={behavior === 'followUp'} onChange={() => setBehavior('followUp')} />
              <span>{t('Follow up')}: {t('wait for the current turn to finish, then hand off')}</span>
            </label>
          </div>
        )}
        <div className="files-rename-actions">
          <button onClick={props.onCancel}>{t('Cancel')}</button>
          <button className="primary" disabled={model.length === 0} onClick={submit}>
            {t('Handoff')}
          </button>
        </div>
      </div>
    </div>
  )
}
