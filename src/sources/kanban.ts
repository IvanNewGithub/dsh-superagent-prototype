/** Kanban board source kind, inbox polling loop, and Cordis plugin entry. */
import type { Context } from '@deepseek-ai/cordis'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { key, type Trigger } from '../core/index.ts'
import { BOARD_WORKSPACE } from '../app/board.ts'
import { KV } from '../kv.ts'
import { pause } from './poll.ts'
import { sourceContext, type SourceContext } from './host.ts'
import type { SourceKind } from './kind.ts'

export const SOURCE = 'kanban'
/** Cards a Ticket mirrors carry its `[T-<key>]` tag and never become new Triggers. */
const MIRROR_TAG = /\[T-[0-9a-f]{6,}\]/i
const BOARD_FILE = '.dsh-kanban.json'

const KanbanConfigSchema = z.object({
  /** Path of the workspace holding the shared board file. */
  path: z.string().min(1).default(BOARD_WORKSPACE),
  /** Title of the column whose untagged cards become Triggers. */
  inbox: z.string().min(1).default('Todo'),
  pollSeconds: z.number().int().min(2).max(300).default(10) }).strict()
export type KanbanConfig = z.infer<typeof KanbanConfigSchema>

interface BoardCardBrief { goal?: string; context?: string;
  acceptanceCriteria?: { id?: string; text?: string; done?: boolean }[] | null;
  decisions?: string[]; openQuestions?: string[]; handoff?: string }
interface BoardCardFile { id: string; columnId: string; title: string; note?: string; createdAt?: string; project?: string | null; model?: string | null;
  brief?: BoardCardBrief | null;
  recurrence?: { enabled?: boolean; runCount?: number; lastTriggeredAt?: string | null } | null }
interface BoardFile { columns?: { id: string; title: string }[]; cards?: BoardCardFile[] }

/** A `key: value` line in a card's title or note, folded into the Trigger's `meta`; `dir:` and `path:` mean `project:`. */
const HINT = /^\s*(project|dir|path|model)\s*[:=]\s*(\S[^\n]*)$/gim
const HINT_KEY: Record<string, string> = { dir: 'project', path: 'project' }

/** Renders a card's Living Brief for trigger delivery; empty when no field carries text. */
const briefText = (brief: BoardCardBrief | null | undefined): string => {
  if (!brief) return ''
  const lines: string[] = []
  if (brief.goal?.trim()) lines.push(`Goal: ${brief.goal.trim()}`)
  if (brief.context?.trim()) lines.push(`Context: ${brief.context.trim()}`)
  const criteria = (brief.acceptanceCriteria ?? [])
    .map(item => ({ done: item?.done === true, text: typeof item?.text === 'string' ? item.text.trim() : '' }))
    .filter(item => item.text)
  if (criteria.length) lines.push('Acceptance criteria:', ...criteria.map(item => `- [${item.done ? 'x' : ' '}] ${item.text}`))
  const list = (label: string, items?: string[]) => {
    const entries = (items ?? []).filter(item => typeof item === 'string' && item.trim())
    if (entries.length) lines.push(`${label}:`, ...entries.map(item => `- ${item.trim()}`))
  }
  list('Decisions', brief.decisions)
  list('Open questions', brief.openQuestions)
  if (brief.handoff?.trim()) lines.push(`Handoff: ${brief.handoff.trim()}`)
  return lines.length ? `Living brief:\n${lines.join('\n')}` : ''
}

/** A card filed in the inbox by a person or the main Session reads as a direct request to the agent. */
const cardTrigger = (card: BoardCardFile, run = 0): Trigger => {
  const meta: Record<string, unknown> = { cardId: card.id }
  // A re-queued recurring card can still carry a stale [T-] mirror tag; it marks the previous cycle.
  const title = run > 0 ? card.title.replace(MIRROR_TAG, '').trim() : card.title
  const raw = card.note ? `${title}\n\n${card.note}` : title
  const base = raw.replace(HINT, (_line, name: string, value: string) => {
    meta[HINT_KEY[name.toLowerCase()] ?? name.toLowerCase()] = value.trim()
    return ''
  }).replace(/\n{3,}/g, '\n\n').trim()
  // The card's Living Brief rides the trigger text so the worker reads the whole spec; it is appended
  // after hint folding so its `key:` lines cannot be stripped into meta or override the card fields.
  const brief = briefText(card.brief)
  const text = brief ? `${base}\n\n${brief}` : base
  // The dialog's Project and Model selects are explicit choices and outrank `key:` lines in the text.
  if (typeof card.project === 'string' && card.project.trim()) meta.project = card.project.trim()
  if (typeof card.model === 'string' && card.model.trim()) meta.model = card.model.trim()
  if (run > 0) meta.run = run
  return { id: run > 0 ? key('kanban-card', card.id, String(run)) : key('kanban-card', card.id), source: SOURCE,
    threads: [{ source: SOURCE, id: `card:${card.id}` }], actor: { source: SOURCE, id: 'board' }, human: true,
    addressed: 'direct', at: (run > 0 ? card.recurrence?.lastTriggeredAt : undefined) ?? card.createdAt ?? new Date().toISOString(), text, meta }
}

export const kanbanKind: SourceKind<KanbanConfig> = {
  kind: SOURCE,
  title: { zh: '看板', en: 'Kanban' },
  description: { zh: '共享看板的收件列：里面的新卡片成为工作项，工单随后自己移动卡片。', en: 'The shared board\'s inbox column: new cards filed there become work items; Tickets then move their cards across the board.' },
  schema: KanbanConfigSchema,
  fields: [
    { key: 'path', type: 'text', label: { zh: '看板工作区路径', en: 'Board workspace path' },
      hint: { zh: 'dsh-kanban 插件保存 .dsh-kanban.json 的工作区目录。', en: 'The workspace directory where the dsh-kanban plugin keeps .dsh-kanban.json.' } },
    { key: 'inbox', type: 'text', label: { zh: '收件列', en: 'Inbox column' },
      hint: { zh: '这一列里没有工单标记的卡片会成为候选任务；找不到这一列时使用第一列。', en: 'Untagged cards in this column become work candidates; when absent, the first column is used.' } },
    { key: 'pollSeconds', type: 'number', advanced: true, min: 2, max: 300, label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' } }],
  health: ['kanban'],
  policy: {
    schema: z.object({ allowed: z.array(z.object({ id: z.string().min(1) }).strict()).default([]) }).strict(),
    fields: [{ key: 'allowed', type: 'rows', label: { zh: '能发起工作的看板参与者', en: 'Board actors that may originate work' },
      hint: { zh: '名单里的参与者把卡片放入收件列时发出明确请求；`board` 是所有看板卡片的参与者。', en: 'A listed actor makes an explicit request by filing a card into the inbox column; `board` is the actor of every board card.' },
      columns: [{ key: 'id', type: 'text', label: { zh: '参与者', en: 'Actor' } }] }],
    explicit: { zh: '名单里的参与者把卡片放入收件列。', en: 'A listed actor files a card into the inbox column.' },
  },
}

/** Reads the board file and receives every unseen untagged inbox card once; a missing file is not an error. */
export async function poll(ctx: SourceContext, config: KanbanConfig): Promise<void> {
  const raw = await readFile(join(config.path, BOARD_FILE), 'utf8').catch((error: { code?: string }) => {
    if (error?.code === 'ENOENT') return undefined
    throw error
  })
  if (!raw) { ctx.report('kanban', { state: 'ready', detail: 'No board file yet' }); return }
  const board = JSON.parse(raw) as BoardFile
  const inboxId = board.columns?.find(column => column.title === config.inbox)?.id ?? board.columns?.[0]?.id
  if (!inboxId) { ctx.report('kanban', { state: 'ready', detail: 'Board has no columns' }); return }
  let received = 0
  for (const card of board.cards ?? []) {
    // A bumped runCount starts a new cycle: it outranks both the seen mark and a stale [T-] mirror tag.
    const run = card.recurrence?.enabled ? card.recurrence.runCount ?? 0 : 0
    if (card.columnId !== inboxId || (run === 0 && MIRROR_TAG.test(card.title))) continue
    const mark = ctx.state.get(KV.kanban.seen(card.id))
    // Legacy marks store the card id and cover only its first (run 0) receipt.
    if (mark === String(run) || (run === 0 && mark === card.id)) continue
    await ctx.receive(cardTrigger(card, run))
    ctx.state.set(KV.kanban.seen(card.id), String(run))
    received++
  }
  ctx.report('kanban', { state: 'ready', detail: `Watching ${board.cards?.length ?? 0} cards` + (received ? `, ${received} new` : '') })
}

async function watch(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  for (;;) {
    if (signal.aborted) return
    const config = ctx.config<KanbanConfig>(SOURCE)
    if (!config) ctx.report('kanban', { state: 'paused', detail: 'Source disabled' })
    else {
      try { await poll(ctx, config) }
      catch (error) { if (!signal.aborted) ctx.report('kanban', { state: 'error', detail: String(error) }) }
    }
    await pause(config?.pollSeconds ? config.pollSeconds * 1000 : 10_000, signal)
  }
}

export const name = 'dsh-superagent-kanban'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(kanbanKind), 'kanban: source kind')
  ctx.effect(() => {
    const source = sourceContext(ctx.orchestrator, kanbanKind)
    const controller = new AbortController()
    // Unhandled rejections terminate the DSH process, so a failure escaping the polling loop is reported as source health instead.
    const running = watch(source, controller.signal)
      .catch((error: unknown) => { source.report('kanban', { state: 'error', detail: String(error) }) })
    return async () => { controller.abort(); await running }
  })
}
