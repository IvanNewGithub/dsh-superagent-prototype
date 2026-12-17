import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { kanbanKind, poll, SOURCE } from '../src/sources/kanban.ts'
import { key } from '../src/core/index.ts'
import { KV } from '../src/kv.ts'
import type { SourceContext } from '../src/sources/host.ts'
import type { Trigger } from '../src/core/index.ts'

const columns = [{ id: 'c1', title: 'Todo' }, { id: 'c2', title: 'In Progress' }, { id: 'c3', title: 'Done' }]
const write = (dir: string, cards: { id: string; columnId: string; title: string; note?: string; kind?: string; status?: string; project?: string | null; model?: string | null; effort?: string | null;
  brief?: { goal?: string; context?: string; acceptanceCriteria?: { id?: string; text?: string; done?: boolean }[]; decisions?: string[]; openQuestions?: string[]; handoff?: string } | null;
  recurrence?: { enabled?: boolean; runCount?: number; lastTriggeredAt?: string | null } | null }[],
  extra: { activities?: { cardId?: string | null; type?: string; source?: string; from?: string | null; to?: string | null }[] } = {}) =>
  writeFileSync(join(dir, '.dsh-kanban.json'), JSON.stringify({ columns, labels: [], cards, completedColumnId: 'c3', activities: [], ...extra }))

/** Minimal SourceContext: triggers are collected, KV is an in-memory map, reports and ticket stops recorded. */
function context(open: unknown[] = [], triggerRows: Record<string, Trigger> = {}) {
  const triggers: Trigger[] = []
  const kv = new Map<string, string>()
  const reports: { entry: string; state: string }[] = []
  const stopped: { id: string; reason?: string }[] = []
  const ctx = {
    receive: (trigger: Trigger) => { triggers.push(trigger) },
    state: { get: (name: string) => kv.get(name), set: (name: string, value: string) => { kv.set(name, value) }, keys: () => [] },
    tickets: { open: () => open, stop: (id: string, reason?: string) => { stopped.push({ id, reason }) } },
    triggers: { get: (id: string) => triggerRows[id] },
    report: (entry: string, health: { state: string }) => { reports.push({ entry, state: health.state }) },
  } as unknown as SourceContext
  return { ctx, triggers, kv, reports, stopped }
}

const openTicket = (id: string) => ({ id, title: id, decisionId: 'd', channels: [], assignments: [], inputs: [], undelivered: [],
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', origin: { triggerId: `trigger-${id}`, triggerIds: [`trigger-${id}`] } })

describe('kanban source', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'kanban-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })
  const config = () => kanbanKind.schema.parse({ path: dir })

  it('turns an untagged inbox card into a direct human Trigger', async () => {
    write(dir, [{ id: 'k1', columnId: 'c1', title: 'Fix the flaky test', note: 'It fails on retry' }])
    const { ctx, triggers } = context()
    await poll(ctx, config())
    expect(triggers).toHaveLength(1)
    expect(triggers[0]).toMatchObject({ id: key('kanban-card', 'k1'), source: SOURCE, human: true, addressed: 'direct' })
    expect(triggers[0]!.meta.cardId).toBe('k1')
    expect(triggers[0]!.text).toContain('Fix the flaky test')
  })

  it('skips mirrored cards, other columns and cards already seen', async () => {
    write(dir, [{ id: 'k1', columnId: 'c1', title: '[T-abcdef] mirrored' }, { id: 'k2', columnId: 'c2', title: 'not inbox' },
      { id: 'k3', columnId: 'c1', title: 'new task' }])
    const { ctx, triggers, kv } = context()
    await poll(ctx, config())
    expect(triggers.map(trigger => trigger.meta.cardId)).toEqual(['k3'])
    await poll(ctx, config())
    expect(triggers).toHaveLength(1)
    expect(kv.size).toBe(1)
  })

  it('folds project and model hint lines into the Trigger meta, stripping them from its text', async () => {
    write(dir, [{ id: 'k1', columnId: 'c1', title: 'Tune the parser', note: 'project: SyomaStore\nmodel: omnirouterv3/gemini-4-argon\n\nMake it fast' }])
    const { ctx, triggers } = context()
    await poll(ctx, config())
    expect(triggers[0]!.meta).toMatchObject({ cardId: 'k1', project: 'SyomaStore', model: 'omnirouterv3/gemini-4-argon' })
    expect(triggers[0]!.text).toBe('Tune the parser\n\nMake it fast')
  })

  it('carries the card\'s full note and Living Brief into the trigger text', async () => {
    const note = `Spec:\n\n${'detail '.repeat(400)}\nproject: hint-name`
    write(dir, [{ id: 'k1', columnId: 'c1', title: 'Big task', note,
      brief: { goal: 'Ship the thing', context: 'project: not-a-hint', handoff: 'Run pnpm check',
        acceptanceCriteria: [{ id: 'c1', text: 'Tests pass', done: true }, { id: 'c2', text: 'Docs updated' }],
        decisions: ['Use existing helper'], openQuestions: ['Which flag?'] } }])
    const { ctx, triggers } = context()
    await poll(ctx, config())
    const text = triggers[0]!.text
    expect(text).toContain('Big task')
    expect(text).toContain('detail '.repeat(400).trim())
    expect(text).toContain('Goal: Ship the thing')
    expect(text).toContain('Context: project: not-a-hint')
    expect(text).toContain('- [x] Tests pass')
    expect(text).toContain('- [ ] Docs updated')
    expect(text).toContain('Decisions:\n- Use existing helper')
    expect(text).toContain('Open questions:\n- Which flag?')
    expect(text).toContain('Handoff: Run pnpm check')
    // Brief content is appended after hint folding: its `project:` line stays text, never meta.
    expect(triggers[0]!.meta.project).toBe('hint-name')
  })

  it('folds the card\'s project and model fields into meta, outranking hint lines', async () => {
    write(dir, [{ id: 'k1', columnId: 'c1', title: 'Tune the parser', note: 'project: hint-name\n\nDo it',
      project: '/Users/me/Projects/app', model: 'deepseek-account/deepseek-v4-pro' }])
    const { ctx, triggers } = context()
    await poll(ctx, config())
    expect(triggers[0]!.meta).toMatchObject({ cardId: 'k1', project: '/Users/me/Projects/app', model: 'deepseek-account/deepseek-v4-pro' })
  })

  it('folds the card\'s effort field and an effort hint line into meta', async () => {
    write(dir, [{ id: 'k1', columnId: 'c1', title: 'Tune the parser', note: 'effort: medium\n\nDo it', effort: 'high' }])
    const { ctx, triggers } = context()
    await poll(ctx, config())
    // The card's explicit effort field outranks the hint line, mirroring the model field.
    expect(triggers[0]!.meta).toMatchObject({ cardId: 'k1', effort: 'high' })
  })

  it('keeps an effort hint line in meta when the card carries no effort field', async () => {
    write(dir, [{ id: 'k1', columnId: 'c1', title: 'Tune the parser', note: 'model: p/m\neffort: low\n\nDo it' }])
    const { ctx, triggers } = context()
    await poll(ctx, config())
    expect(triggers[0]!.meta).toMatchObject({ cardId: 'k1', model: 'p/m', effort: 'low' })
  })

  it('re-triggers a recurring card whose runCount bumped, overriding its stale mirror tag', async () => {
    const { ctx, triggers, kv } = context()
    write(dir, [{ id: 'k1', columnId: 'c1', title: 'Nightly report', recurrence: { enabled: true, runCount: 0 } }])
    await poll(ctx, config())
    expect(triggers).toHaveLength(1)
    expect(triggers[0]!.id).toBe(key('kanban-card', 'k1'))
    // Same card back in the inbox with a bumped run is a fresh cycle: new trigger id, new ticket.
    write(dir, [{ id: 'k1', columnId: 'c1', title: 'Nightly report [T-deadbeef]', recurrence: { enabled: true, runCount: 1, lastTriggeredAt: '2026-11-06T02:00:00.000Z' } }])
    await poll(ctx, config())
    expect(triggers).toHaveLength(2)
    expect(triggers[1]!.id).toBe(key('kanban-card', 'k1', '1'))
    expect(triggers[1]!.meta.run).toBe(1)
    expect(triggers[1]!.text).not.toContain('[T-')
    await poll(ctx, config())
    expect(triggers).toHaveLength(2)
    // A legacy seen mark (the card id itself) still covers only run 0.
    write(dir, [{ id: 'k2', columnId: 'c1', title: 'old' }, { id: 'k3', columnId: 'c1', title: 'new' }])
    kv.set('kanban-seen:k2', 'k2')
    await poll(ctx, config())
    expect(triggers.map(trigger => trigger.meta.cardId)).toContain('k3')
    expect(triggers.map(trigger => trigger.meta.cardId)).not.toContain('k2')
  })

  it('ignores draft, paused and observation cards, triggering only when active tasks', async () => {
    write(dir, [
      { id: 'k1', columnId: 'c1', title: 'Observation draft', kind: 'observation', status: 'draft' },
      { id: 'k2', columnId: 'c1', title: 'Paused task', kind: 'task', status: 'paused' },
      { id: 'k3', columnId: 'c1', title: 'Active task', kind: 'task', status: 'active' },
    ])
    const { ctx, triggers } = context()
    await poll(ctx, config())
    expect(triggers.map(trigger => trigger.meta.cardId)).toEqual(['k3'])

    // Promoting k1 to active task triggers it on the next poll
    write(dir, [
      { id: 'k1', columnId: 'c1', title: 'Promoted task', kind: 'task', status: 'active' },
      { id: 'k2', columnId: 'c1', title: 'Paused task', kind: 'task', status: 'paused' },
      { id: 'k3', columnId: 'c1', title: 'Active task', kind: 'task', status: 'active' },
    ])
    await poll(ctx, config())
    expect(triggers.map(trigger => trigger.meta.cardId)).toEqual(['k3', 'k1'])
  })

  it('stops the open ticket of a card a person moved to Done, even after the mirror dragged the card back', async () => {
    write(dir, [{ id: 'k1', columnId: 'c2', title: 'Close me' }], { activities: [
      { cardId: 'k1', type: 'card_moved', source: 'human', from: 'In Progress', to: 'Done' },
      { cardId: 'k1', type: 'card_moved', source: 'agent', from: 'Done', to: 'In Progress' },
    ] })
    const open = [openTicket('t1')]
    const { ctx, kv, stopped } = context(open)
    kv.set(KV.board.card('t1'), 'k1')
    await poll(ctx, config())
    expect(stopped).toEqual([{ id: 't1', reason: expect.stringContaining('k1') }])
  })

  it('does not stop a recurring card the mirror moved to Done, unless a person moved it there', async () => {
    write(dir, [{ id: 'k1', columnId: 'c3', title: 'Nightly [T-deadbeef]', recurrence: { enabled: true, runCount: 1 } }], { activities: [
      { cardId: 'k1', type: 'card_moved', source: 'agent', from: 'In Progress', to: 'Done' },
    ] })
    const open = [openTicket('t1')]
    const first = context(open)
    first.kv.set(KV.board.card('t1'), 'k1')
    await poll(first.ctx, config())
    expect(first.stopped).toEqual([])

    write(dir, [{ id: 'k1', columnId: 'c3', title: 'Nightly [T-deadbeef]', recurrence: { enabled: true, runCount: 1 } }], { activities: [
      { cardId: 'k1', type: 'card_moved', source: 'human', from: 'In Progress', to: 'Done' },
    ] })
    const second = context(open)
    second.kv.set(KV.board.card('t1'), 'k1')
    await poll(second.ctx, config())
    expect(second.stopped.map(stop => stop.id)).toEqual(['t1'])
  })

  it('stops tickets of deleted, paused, or completed origin cards', async () => {
    write(dir, [], { activities: [{ cardId: 'k1', type: 'card_deleted', source: 'human' }] })
    const open = [openTicket('t1')]
    const deleted = context(open)
    deleted.kv.set(KV.board.card('t1'), 'k1')
    await poll(deleted.ctx, config())
    expect(deleted.stopped.map(stop => stop.id)).toEqual(['t1'])

    write(dir, [{ id: 'k2', columnId: 'c2', title: 'Paused ticket', status: 'paused' }])
    const paused = context([openTicket('t2')])
    paused.kv.set(KV.board.card('t2'), 'k2')
    await poll(paused.ctx, config())
    expect(paused.stopped.map(stop => stop.id)).toEqual(['t2'])

    write(dir, [{ id: 'k3', columnId: 'c3', title: 'Completed origin' }])
    const trigger = { id: 'trigger-t3', source: SOURCE, threads: [], actor: { source: SOURCE, id: 'board' }, human: true, at: '', text: '', meta: { cardId: 'k3' } } as Trigger
    const completed = context([openTicket('t3')], { 'trigger-t3': trigger })
    await poll(completed.ctx, config())
    expect(completed.stopped.map(stop => stop.id)).toEqual(['t3'])
  })

  it('reports idle health instead of failing when the board file is absent', async () => {
    const { ctx, reports } = context()
    await poll(ctx, config())
    expect(reports[0]).toMatchObject({ entry: 'kanban', state: 'ready' })
  })

  it('defaults kanban path from DSH_KANBAN_WORKSPACE when unset in config', () => {
    vi.stubEnv('DSH_KANBAN_WORKSPACE', '/tmp/custom-kanban-board')
    try {
      expect(kanbanKind.schema.parse({}).path).toBe('/tmp/custom-kanban-board')
      expect(kanbanKind.schema.parse({ path: '/tmp/explicit-board' }).path).toBe('/tmp/explicit-board')
    } finally { vi.unstubAllEnvs() }
  })
})
