/** Shared settings context, block draft hook, form controls, Source schema field renderer, and configuration history. */
import { cloneElement, createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState,
  type KeyboardEvent, type ReactElement, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { ApiResponse } from '../app/api.ts'
import type { FieldSpec, Localized } from '../sources/kind.ts'
import { usePoll, type HistoryView, type Settings, type SettingsView, type SourceView } from './api.ts'
import { Button, DisclosureRow, Icon, InfoTip, Input, SegmentedControl, Switch, Tag } from './controls.tsx'
import { useDraft } from './draft.tsx'
import { useAction, usePanel, usePanelData } from './provider.tsx'
import { settingsRoute } from './route.ts'
import { errorText, localized, valueLabel, when, type T } from './text.ts'
import { Hint, LoadState } from './widgets.tsx'

/** Parse a numeric input string, returning `null` when empty so the server rejects blank required numbers instead of coercing to 0. */
export const numberOf = (text: string): number | null => text.trim() ? Number(text) : null
interface SettingsData { settings: SettingsView; reload: () => Promise<void> }
const SettingsContext = createContext<SettingsData | undefined>(undefined)
export function useSettings(): SettingsData {
  const value = useContext(SettingsContext)
  if (!value) throw new Error('A settings block rendered outside the settings')
  return value
}
export function SettingsProvider({ children }: { children: ReactNode }) {
  const { call } = usePanel()
  const { restarts } = usePanelData()
  const { data, error, reload } = usePoll(() => call('GET settings'), [call, restarts])
  if (!data) return <LoadState error={error} loading />
  return <SettingsContext.Provider value={{ settings: data, reload }}>
    {error && <LoadState error={error} loading={false} />}
    {children}
  </SettingsContext.Provider>
}
export function useBlockDraft<V>(block: string, saved: V, revision: number, toValue: (draft: V) => unknown = draft => draft) {
  const { t, call, notify } = usePanel()
  const { state } = usePanelData()
  const { reload } = useSettings()
  return useDraft({ key: `dsh-superagent/draft/${state?.masterId ?? ''}/${block}`, saved, revision, reload, save: async (value, from) => {
    const result = await call('PUT settings/:block', { block, body: { value: toValue(value), revision: from } })
    notify(t(result.restarting ? 'savedRestarting' : 'saved'))
    return result
  } })
}

/** Fieldset wrapper that restores focus to the previously active input after a save completes and re-enables the form. */
export function Fields({ disabled, children }: { disabled: boolean; children: ReactNode }) {
  const set = useRef<HTMLFieldSetElement>(null)
  const focused = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => {
    const active = document.activeElement
    if (disabled) focused.current = active instanceof HTMLElement && set.current?.contains(active) ? active : null
    else if (focused.current && (!active
      || active === document.body)) { focused.current.focus({ preventScroll: true }); focused.current = null }
  }, [disabled])
  return <fieldset ref={set} className="dt-fieldset" disabled={disabled}>{children}</fieldset>
}
export function Field({ label, hint, note,
  children }: { label: string; hint?: string | undefined; note?: ReactNode; children: ReactElement<{ id?: string }> }) {
  const id = useId()
  return <div className="dt-field">
    <span className="dt-field-head"><label htmlFor={id}>{label}</label>{hint && <InfoTip text={hint} />}</span>{cloneElement(children,
      { id })}{note && <small>{note}</small>}
  </div>
}
function SwitchRow({ label, hint, checked,
  onChange }: { label: string; hint?: string | undefined; checked: boolean; onChange: (next: boolean) => void }) {
  return <div className="dt-switch-row">
    <div className="dt-field-head">{label}{hint && <InfoTip text={hint} />}</div><Switch checked={checked} onChange={onChange}
      label={label} />
  </div>
}
type RoleModel = Settings['eval']['model']

/** One rich option in a `Combobox` list: searchable `label`, styled `title`, second-line `note`, right-side `tags`. */
interface ComboOption {
  value: string
  label: string
  title?: ReactNode
  note?: string
  tags?: ReactNode
  group?: string
  disabled?: boolean
  /** Custom selection handler; defaults to committing `value`. */
  pick?: () => void
}

/**
 * Editable combobox: the input stays a free text field (catalog membership is not a restriction), the portaled listbox
 * filters by it and offers rich options. Escape reverts nothing — edits commit live per keystroke like the old datalist.
 */
function Combobox({ id, popId, value, placeholder, options, disabled, onCommit }: {
  id?: string; popId: string; value: string; placeholder: string; options: readonly ComboOption[]; disabled?: boolean
  onCommit: (text: string) => void
}) {
  const { t } = usePanel()
  const root = useRef<HTMLSpanElement>(null)
  const pop = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const suppress = useRef(false)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(-1)
  const [pos, setPos] = useState<{ top: number; left: number; width: number }>()
  const close = () => { setOpen(false); setQuery(''); setActive(-1) }
  const needle = query.trim().toLowerCase()
  const filtered = needle ? options.filter(option => option.label.toLowerCase().includes(needle)
    || option.value.toLowerCase().includes(needle)) : [...options]

  const pick = (option: ComboOption) => {
    if (option.disabled) return
    if (option.pick) option.pick(); else onCommit(option.value)
    close()
    suppress.current = true
    input.current?.focus()
  }

  useLayoutEffect(() => {
    if (!open || !root.current) return
    const rect = root.current.getBoundingClientRect()
    const width = Math.max(rect.width, Math.min(400, window.innerWidth - 24))
    const left = Math.max(12, Math.min(rect.left, window.innerWidth - 12 - width))
    const top = rect.bottom + 4 + 320 > window.innerHeight && rect.top - 324 > 12 ? rect.top - 324 : rect.bottom + 4
    setPos({ top, left, width })
  }, [open])
  useEffect(() => {
    if (!open) return
    const away = (event: Event) => {
      const target = event.target as Node
      if (!root.current?.contains(target) && !pop.current?.contains(target)) close()
    }
    const reflow = () => close()
    document.addEventListener('mousedown', away)
    window.addEventListener('scroll', reflow, true)
    window.addEventListener('resize', reflow)
    return () => { document.removeEventListener('mousedown', away)
      window.removeEventListener('scroll', reflow, true); window.removeEventListener('resize', reflow) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])
  useEffect(() => {
    if (active >= 0) pop.current?.querySelector('[data-active]')?.scrollIntoView?.({ block: 'nearest' })
  }, [active])

  const keyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (!open) { setOpen(true); return }
      const step = event.key === 'ArrowDown' ? 1 : -1
      setActive(current => {
        let next = current
        for (let guard = 0; guard < filtered.length; guard++) {
          next = (next + step + filtered.length) % filtered.length
          if (!filtered[next]!.disabled) return next
        }
        return current
      })
    } else if (event.key === 'Enter' && open && active >= 0 && filtered[active] && !filtered[active]!.disabled) {
      event.preventDefault(); event.stopPropagation(); pick(filtered[active]!)
    } else if (event.key === 'Enter' && open) close()
    else if (event.key === 'Escape' && open) {
      event.stopPropagation(); close()
    } else if (event.key === 'Tab') close()
  }

  const rows: ReactNode[] = []
  let group: string | undefined
  filtered.forEach((option, index) => {
    if (option.group !== undefined && option.group !== group) {
      group = option.group
      rows.push(<div key={`g-${group}`} className="dt-combo-group">{group}</div>)
    }
    const chosen = option.value === value
    rows.push(<div key={`${option.value}-${index}`} role="option" aria-selected={chosen} data-value={option.value}
      data-active={index === active || undefined} data-disabled={option.disabled || undefined}
      className="dt-combo-option" onMouseDown={event => event.preventDefault()} onClick={() => pick(option)}>
      <span className="dt-combo-option-top">
        <span className="dt-combo-option-name">{option.title ?? option.label}</span>
        <span className="dt-combo-option-side">{option.tags}{chosen && <Icon name="check" size={14} />}</span>
      </span>
      {option.note && <span className="dt-combo-option-note">{option.note}</span>}
    </div>)
  })

  return <span ref={root} className={`dt-input dt-combo`} data-open={open || undefined} data-disabled={disabled || undefined}>
    <input ref={input} id={id} role="combobox" aria-expanded={open} aria-controls={open ? `${popId}-pop` : undefined}
      aria-autocomplete="list"
      value={value} placeholder={placeholder} disabled={disabled} spellCheck={false}
      onChange={event => { onCommit(event.target.value); setQuery(event.target.value); setOpen(true) }}
      onFocus={() => { if (suppress.current) { suppress.current = false; return } if (!disabled) setOpen(true) }}
      onKeyDown={keyDown} />
    <button type="button" className="dt-combo-toggle" tabIndex={-1} aria-hidden="true"
      onMouseDown={event => event.preventDefault()}
      onClick={() => { if (disabled) return; open ? close() : (setOpen(true), setQuery(''), input.current?.focus()) }}>
      <Icon name="chevron-down" size={14} />
    </button>
    {open && pos && createPortal(<div ref={pop} id={`${popId}-pop`} role="listbox" className="dt-combo-pop"
      style={{ top: pos.top, left: pos.left, width: pos.width }}>
      {rows.length ? rows : <div className="dt-combo-empty">{t('modelNoOptions')}</div>}
    </div>, document.body)}
  </span>
}

export function ModelField({ id, value, onChange }: { id: string; value: RoleModel; onChange: (next: RoleModel) => void }) {
  const { t, call } = usePanel()
  const [catalog, setCatalog] = useState<ApiResponse<'GET models'>>()
  const [error, setError] = useState<string>()
  useEffect(() => { call('GET models').then(setCatalog, failure => setError(errorText(failure))) }, [call])
  const current = { provider: value?.provider ?? '', model: value?.model ?? '', effort: value?.reasoningEffort ?? '' }
  const set = (next: Partial<typeof current>) => {
    const { provider, model, effort } = { ...current, ...next }
    onChange(provider.trim() || model.trim() || effort.trim() ? { provider, model, ...effort ? { reasoningEffort: effort } : {} } : null)
  }
  const providerId = current.provider.trim(), modelId = current.model.trim()
  const group = catalog?.groups.find(item => item.id === providerId)
  const groups = providerId && group ? [group] : catalog?.groups ?? []
  const exact = groups.flatMap(item => item.models).find(item => item.id === modelId)
  const efforts = exact?.reasoning?.efforts ?? []
  const effortDisabled = !!exact && !efforts.length
  const fallback = catalog?.default

  const providerOptions: ComboOption[] = [
    { value: '', label: t('modelInherit'), title: <em>{t('modelInherit')}</em> },
    ...(catalog?.groups ?? []).map(item => ({ value: item.id, label: item.name, note: item.id })),
    ...(catalog?.failures ?? []).map(item => ({ value: item.id, label: item.name, note: item.message, disabled: true })),
  ]
  const modelOptions: ComboOption[] = [
    { value: '', label: t('modelInherit'), title: <em>{t('modelInherit')}</em> },
    ...groups.flatMap(item => item.models.map(model => ({
      value: model.id, label: model.name, note: model.description, group: item.name,
      tags: model.reasoning?.efforts.length ? <Tag tone="info">{t('modelReasoning')}</Tag> : undefined,
      pick: () => set({ provider: item.id, model: model.id }),
    }))),
  ]
  const effortOptions: ComboOption[] = [
    { value: '', label: t('modelEffortDefault'), title: <em>{t('modelEffortDefault')}</em> },
    ...efforts.map(effort => ({
      value: effort.id, label: effort.name, note: effort.description,
      tags: exact?.reasoning?.defaultEffort === effort.id ? <Tag tone="neutral">{t('modelDefaultTag')}</Tag> : undefined,
    })),
  ]

  return <div className="dt-model">
    <Hint>{fallback ? t('defaultModel', { model: `${fallback.provider} / ${fallback.model}${fallback.reasoningEffort
      ? ` · ${fallback.reasoningEffort}` : ''}` }) : t('defaultModelUnavailable')}</Hint>
    {error && <p className="dt-error">{t('modelCatalogError', { error })}</p>}
    <div className="dt-grid3">
      <Field label={t('modelProvider')}>
        <Combobox popId={`${id}-provider`} value={current.provider} placeholder={t('modelInherit')}
          options={providerOptions} onCommit={provider => set({ provider })} />
      </Field>
      <Field label={t('modelName')}>
        <Combobox popId={`${id}-model`} value={current.model} placeholder={t('modelInherit')}
          options={modelOptions} onCommit={model => set({ model })} />
      </Field>
      <Field label={t('modelEffort')} note={effortDisabled ? t('modelEffortUnsupported') : undefined}>
        <Combobox popId={`${id}-effort`} value={current.effort} placeholder={t('modelEffortDefault')}
          options={effortOptions} disabled={effortDisabled} onCommit={effort => set({ effort })} />
      </Field>
    </div>
    {exact && <div className="dt-model-summary">{group ? `${group.name} / ` : ''}{exact.name}{exact.description
      ? ` — ${exact.description}` : ''}</div>}
  </div>
}

type HistoryChange = NonNullable<HistoryView['items'][number]['changes']>[number]
function changeText(t: T, change: HistoryChange, sources: SourceView[]): string {
  const source = sources.find(item => item.id === change.source)
  const field = (change.part ? source?.policy?.fields : source?.fields)?.find(item => item.key === change.field)
  const shown = (value: unknown) => value === undefined || value === null || value === '' ? t('unsetValue') : typeof value === 'boolean'
    ? t(value ? 'yes' : 'no')
    : change.code === 'mode' ? valueLabel(t, 'mode', String(value)) : String(value)
  return t(`change.${change.code}`,
    { items: (change.items ?? []).map(item => source?.labels[item] ?? item).join(t('listSeparator')),
    from: shown(change.from), to: shown(change.to), name: change.name ?? '', source: source ? localized(t, source.title)
      : change.source ?? '',
    field: field ? localized(t, field.label) : change.field ?? '' })
}
/**
 * Collapsible revision history for the specified settings blocks, optionally including all Policy-changing saves.
 * Revisions saved before per-block tracking existed have no `block` and appear under `policy`.
 */
export function ConfigHistory({ blocks, versions, focus }: { blocks: string[]; versions?: boolean; focus?: string }) {
  const { t, call } = usePanel()
  const { settings } = useSettings()
  const { sources } = settings
  const [open, setOpen] = useState(!!focus)
  const [data, setData] = useState<HistoryView>()
  const [error, setError] = useState<string>()
  const revisions = JSON.stringify([Object.values(settings.blocks).map(block => block.revision), sources.map(source => source.revision)])
  useEffect(() => { if (open) call('GET policy/history').then(setData, failure => setError(errorText(failure))) }, [open, call, revisions])
  const listed = (block: string | undefined) => block ? blocks.some(item => item === block || (item.endsWith(':')
    && block.startsWith(item))) : blocks.includes('policy')
  const items = data?.items.filter(item => (versions && item.policyChanged) || listed(item.block)) ?? []
  // Match the oldest save that produced the focused Policy version (where that version originated).
  const target = focus ? items.filter(item => item.policyChanged && item.policyVersion.startsWith(focus)).at(-1) : undefined
  const scroll = (element: HTMLLIElement | null) => { if (element
    && !element.dataset.scrolled) { element.dataset.scrolled = '1'; element.scrollIntoView?.({ block: 'center' }) } }
  return <DisclosureRow icon={<Icon name="history" />} title={t('configHistory')} open={open} onToggle={() => setOpen(!open)}>
    <div className="dt-disclosure-body">
      {error && <p className="dt-error">{error}</p>}
      {data && <>
        <Hint>{t('historyIntro')}</Hint>
        {focus && !target && <Hint>{t('policyVersionUnrecorded', { version: focus.slice(0, 8) })}</Hint>}
        {items.length ? <ul className="dt-timeline">{items.map(item => <li key={item.revision} className={item === target
          ? 'dt-event dt-highlight' : 'dt-event'}
          ref={item === target ? scroll : undefined}>
          <div className="dt-row-title">{t('historyItem', { revision: item.revision, source: valueLabel(t, 'historySource',
            item.source) })}</div>
          <div className="dt-event-foot">{when(item.savedAt, t('lang'))}{item.policyChanged && <> · {t('historyPolicyChanged',
            { version: item.policyVersion.slice(0, 8) })}</>}</div>
          {item.changes === null ? <Hint>{t('historyNoBaseline')}</Hint> : item.changes.length
            ? <ul className="dt-changes">{item.changes.map((change, index) => <li key={index}>{changeText(t, change, sources)}</li>)}</ul>
              : <Hint>{t('historyNoChanges')}</Hint>}
          {item.notified.length > 0 && <Hint>{t('historyNotified', { count: item.notified.length,
            titles: item.notified.map(ticket => ticket.title).join(t('listSeparator')) })}</Hint>}
        </li>)}</ul> : <Hint>{t('historyEmpty')}</Hint>}
      </>}
    </div>
  </DisclosureRow>
}

type Row = Record<string, string>
type Column = Extract<FieldSpec, { type: 'rows' }>['columns'][number]
const ROWS_SHOWN = 6
const byName = ([, a]: [string, string], [, b]: [string, string]) => a.localeCompare(b)
function RowsField({ field, value, saved, onChange, labels, refreshLabels }: {
  field: Extract<FieldSpec, { type: 'rows' }>; value: unknown; saved: unknown; onChange: (next: unknown) => void; labels: Record<string,
    string>
  refreshLabels: (() => Promise<string[]>) | undefined
}) {
  const { t, notify } = usePanel()
  const [open, setOpen] = useState(false)
  const refresh = useAction(async () => {
    try {
      const added = await refreshLabels!()
      notify(added.length ? t('labelsAdded', { names: added.join(t('listSeparator')) }) : t('labelsCurrent'))
    } catch (failure) { notify(t('labelsFailed', { error: errorText(failure) })) }
  })
  const label = localized(t, field.label), hint = localized(t, field.hint)
  const rows = Array.isArray(value) ? value as Row[] : []
  const set = (index: number, row: Row) => onChange(rows.map((item, position) => position === index ? row : item))
  const key = field.columns[0]!
  const savedKeys = new Set((Array.isArray(saved) ? saved as Row[] : []).map(row => row[key.key]))
  const choose = key.type === 'text' && key.choose && Object.keys(labels).length ? localized(t, key.choose) : ''
  // Exclude options already selected in another row.
  const choices = (id: string) => Object.entries(labels).filter(([option]) => option === id
    || !rows.some(other => other[key.key] === option)).sort(byName)
  const blank = Object.fromEntries(field.columns.map(column => [column.key, column.type === 'select' ? column.options[0]!.value : '']))
  // Summarize a row by its second column only when that column is free text (e.g., a display name), not a select option.
  const named = field.columns[1]?.type === 'text' ? field.columns[1] : undefined
  const rowName = (row: Row) => (named && row[named.key]) || labels[row[key.key] ?? ''] || row[key.key] || ''
  const cell = (row: Row, index: number, column: Column) => {
    const id = row[key.key] ?? '', change = (next: string) => set(index, { ...row, [column.key]: next })
    if (column === key && (savedKeys.has(id) || (!choose && labels[id]))) {
      return <span key={column.key} className={labels[id] ? 'dt-row-label' : 'dt-row-label dt-mono'} title={id}>{labels[id] ?? id}</span>
    }
    if (column === key && choose) {
      return <select key={column.key} className="dt-select" aria-label={choose} required value={id}
        onChange={event => change(event.target.value)}>
        <option value="" disabled>{choose}</option>
        {choices(id).map(([option, name]) => <option key={option} value={option}>{name}</option>)}
      </select>
    }
    if (column.type === 'select') {
      return <select key={column.key} className="dt-select" aria-label={localized(t, column.label)} value={row[column.key] ?? ''}
        onChange={event => change(event.target.value)}>
        {column.options.map(option => <option key={option.value} value={option.value}>{localized(t, option.label)}</option>)}
      </select>
    }
    return <Input key={column.key} className={column.optional ? undefined : 'dt-mono'} aria-label={localized(t, column.label)}
      placeholder={localized(t, column.label)}
      required={!column.optional} pattern={column.pattern} spellCheck={false} value={row[column.key] ?? ''}
        onChange={event => change(event.target.value)} />
  }
  return <div className="dt-field">
    <div className="dt-subhead">
      <span className="dt-field-head">{label}{hint && <InfoTip text={hint} />}<span className="dt-count">{rows.length || ''}</span></span>
      <span className="dt-subhead-actions">
        {key.type === 'text' && key.refresh && refreshLabels && <Button variant="ghost" size="sm" className={refresh.busy ? 'dt-btn-busy'
          : undefined} icon={<Icon name="refresh" />}
          disabled={refresh.busy} aria-busy={refresh.busy} onClick={() => { void refresh.run() }}>{localized(t, key.refresh)}</Button>}
        <Button variant="ghost" size="sm" icon={<Icon name="plus" />} onClick={() => { setOpen(true); onChange([...rows,
          blank]) }}>{t('addRow')}</Button>
      </span>
    </div>
    {rows.length > ROWS_SHOWN && <button type="button" className="dt-textlink dt-rows-summary" aria-expanded={open}
      onClick={() => setOpen(!open)}>
      {open ? t('collapse') : rows.map(rowName).join(t('listSeparator'))}
    </button>}
    {(rows.length <= ROWS_SHOWN || open) && <ul className="dt-rows"
      style={{ ['--dt-columns' as string]: field.columns.length }}>{rows.map((row, index) => <li key={index} className="dt-rows-item">
      {field.columns.map(column => cell(row, index, column))}
      <Button variant="ghost" size="sm" icon={<Icon name="trash" />} aria-label={t('removeRow', { name: labels[row[key.key] ?? '']
        || row[key.key] || label })}
        onClick={() => onChange(rows.filter((_, position) => position !== index))} />
    </li>)}</ul>}
  </div>
}
export function SourceField({ field, value, saved, fact, onChange, labels, refreshLabels }: {
  field: FieldSpec; value: unknown; saved: unknown; fact: Localized | string | undefined; onChange: (next: unknown) => void
  labels: Record<string, string>
  refreshLabels?: () => Promise<string[]>
}) {
  const { t, navigate } = usePanel()
  const label = localized(t, field.label), hint = localized(t, field.hint)
  switch (field.type) {
    case 'switch': return <SwitchRow label={label} hint={hint} checked={value === true} onChange={onChange} />
    case 'select': return <Field label={label} hint={hint}>
      <SegmentedControl className="dt-segmented dt-field-segmented" label={label} value={String(value ?? field.options[0]!.value)}
        options={field.options.map(option => ({ value: option.value, label: localized(t, option.label) }))} onChange={onChange} />
    </Field>
    case 'number': return <Field label={label} hint={hint}>
      <Input type="number" min={field.min} max={field.max} required value={String(value ?? '')}
        onChange={event => onChange(event.target.value === '' ? '' : Number(event.target.value))} />
    </Field>
    case 'text': return <Field label={label} hint={hint} note={localized(t, fact)}>
      {field.choose && Object.keys(labels).length
        ? <select className="dt-select" value={String(value ?? '')} onChange={event => onChange(event.target.value)}>
          <option value="">{localized(t, field.choose)}</option>
          {value && !labels[String(value)] ? <option value={String(value)}>{String(value)}</option> : null}
          {Object.entries(labels).sort(byName).map(([option, name]) => <option key={option} value={option}>{name}</option>)}
        </select>
        : <Input value={String(value ?? '')} readOnly={field.readonly} pattern={field.pattern} spellCheck={false}
          onChange={event => onChange(event.target.value)} />}
    </Field>
    case 'fact': return <div className="dt-field">
      <span className="dt-field-head">{label}{hint && <InfoTip text={hint} />}</span>
      <span className="dt-mono">{localized(t, fact) || t('empty')}</span>
      {field.settings && <small>
        <button type="button" className="dt-textlink"
          onClick={() => navigate(settingsRoute(field.settings!))}>{t(`openSettingsOf.${field.settings}`)}</button>
      </small>}
    </div>
    case 'rows': return <RowsField field={field} value={value} saved={saved} onChange={onChange} labels={labels}
      refreshLabels={refreshLabels} />
  }
}
