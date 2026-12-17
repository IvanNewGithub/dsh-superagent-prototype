import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { kanbanKind, poll, SOURCE } from '../src/sources/kanban.ts'
import { key } from '../src/core/index.ts'
import type { SourceContext } from '../src/sources/host.ts'
import type { Trigger } from '../src/core/index.ts'

const columns = [{ id: 'c1', title: 'Todo' }, { id: 'c2', title: 'In Progress' }]
const write = (dir: string, cards: { id: string; columnId: string; title: string; note?: string; project?: string | null; model?: string | null;
  brief?: { goal?: string; context?: string; acceptanceCriteria?: { id?: string; text?: string; done?: boolean }[]; decisions?: string[]; openQuestions?: string[]; handoff?: string } | null;
  recurrence?: { enabled?: boolean; runCount?: number; lastTriggeredAt?: string | null } | null }[]) =>
  writeFileSync(join(dir, '.dsh-kanban.json'), JSON.stringify({ columns, labels: [], cards }))

/** Minimal SourceContext: triggers are collected, KV is an in-memory map, reports recorded. */
function context() {
  const triggers: Trigger[] = []
  const kv = new Map<string, string>()
  const reports: { entry: string; state: string }[] = []
  const ctx = {
    receive: (trigger: Trigger) => { triggers.push(trigger) },
    state: { get: (name: string) => kv.get(name), set: (name: string, value: string) => { kv.set(name, value) }, keys: () => [] },
    report: (entry: string, health: { state: string }) => { reports.push({ entry, state: health.state }) },
  } as unknown as SourceContext
  return { ctx, triggers, kv, reports }
}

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

  it('reports idle health instead of failing when the board file is absent', async () => {
    const { ctx, reports } = context()
    await poll(ctx, config())
    expect(reports[0]).toMatchObject({ entry: 'kanban', state: 'ready' })
  })
})
