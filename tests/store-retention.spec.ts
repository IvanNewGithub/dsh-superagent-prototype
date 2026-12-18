import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import {
  ARCHIVE_AFTER_MS,
  archiveExpired,
  isInsideRoot,
  retiredTickets,
  retireTicketWorkspaces,
} from '../src/app/store-retention.ts'
import type { Decision, Thread, Ticket, Trigger } from '../src/core/index.ts'

const dirs: string[] = []
function makeStore(): Store {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-retention-'))
  dirs.push(dir)
  return new Store(join(dir, 'orchestrator.sqlite'))
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

const makeTrigger = (id: string, threadId: string, at: string): Trigger => ({
  id,
  source: 'kanban',
  at,
  text: 'work item',
  human: true,
  actor: { source: 'kanban', id: 'alice' },
  threads: [{ source: 'kanban', id: threadId }],
  meta: {},
})

const makeThread = (threadId: string, at: string, extra: Partial<Thread> = {}): Thread => ({
  key: `kanban:${threadId}`,
  ref: { source: 'kanban', id: threadId },
  createdAt: at,
  lastAt: at,
  subscriptions: [],
  correlated: [],
  pending: [],
  meta: {},
  ...extra,
})

const makeDecision = (id: string, threadKey: string, triggerId: string, at: string): Decision => ({
  id,
  evalId: `eval-${id}`,
  threadKey,
  triggerIds: [triggerId],
  at,
  policyVersion: 'v1',
  kind: 'ignore',
  strength: 'explicit',
  reason: { code: 'notRelevant' },
} as unknown as Decision)

const makeTicket = (id: string, originTriggerId: string, dir: string, endedAt?: string): Ticket => ({
  id,
  title: `Ticket ${id}`,
  origin: { triggerId: originTriggerId, thread: 'kanban:old', channel: { source: 'kanban', thread: 'old' } },
  createdAt: '2026-01-01T00:00:00.000Z',
  inputs: [],
  undelivered: [],
  assignments: [],
  follows: [],
  execution: { name: id, directory: dir, assignment: 'do it' },
  ...(endedAt ? { ended: { at: endedAt, by: 'person', reason: { code: 'done' } } } : {}),
} as unknown as Ticket)

describe('store-retention', () => {
  const NOW = Date.parse('2026-06-01T00:00:00.000Z')
  const OLD = new Date(NOW - ARCHIVE_AFTER_MS - 3600_000).toISOString()
  const RECENT = new Date(NOW - 3600_000).toISOString()

  it('archives expired conversation atomically into *_archive tables', () => {
    const store = makeStore()
    try {
      store.threads.save(makeThread('old', OLD))
      store.triggers.save(makeTrigger('tr-old', 'old', OLD))
      store.triggers.saveDisposition('tr-old', { state: 'decided', decisionId: 'dec-old' } as never)
      store.decisions.save(makeDecision('dec-old', 'kanban:old', 'tr-old', OLD))

      store.threads.save(makeThread('fresh', RECENT))
      store.triggers.save(makeTrigger('tr-fresh', 'fresh', RECENT))

      const res = archiveExpired(store, NOW)
      expect(res.archived).toBe(3)

      expect(store.threads.get('kanban:old')).toBeUndefined()
      expect(store.triggers.get('tr-old')).toBeUndefined()
      expect(store.decisions.get('dec-old')).toBeUndefined()
      expect(store.threads.get('kanban:fresh')).toBeDefined()
      expect(store.triggers.get('tr-fresh')).toBeDefined()

      expect(store.db.prepare('SELECT COUNT(*) AS n FROM thread_archive').get()?.n).toBe(1)
      expect(store.db.prepare('SELECT COUNT(*) AS n FROM trigger_archive').get()?.n).toBe(1)
      expect(store.db.prepare('SELECT COUNT(*) AS n FROM decision_archive').get()?.n).toBe(1)
    } finally {
      store.close()
    }
  })

  it('keeps an old conversation pinned when an open ticket subscribes to it', () => {
    const store = makeStore()
    try {
      store.tickets.save(makeTicket('t-open', 'tr-old', '/tmp/work/t-open'))
      store.threads.save(makeThread('old', OLD, { subscriptions: ['t-open'] }))
      store.triggers.save(makeTrigger('tr-old', 'old', OLD))
      store.decisions.save(makeDecision('dec-old', 'kanban:old', 'tr-old', OLD))

      const res = archiveExpired(store, NOW)
      expect(res.archived).toBe(0)
      expect(store.threads.get('kanban:old')).toBeDefined()
      expect(store.triggers.get('tr-old')).toBeDefined()
    } finally {
      store.close()
    }
  })

  it('identifies retired tickets and only unregisters workspaces strictly inside workRoot', async () => {
    const store = makeStore()
    try {
      store.tickets.save(makeTicket('t-retired', 'tr-1', '/state/work/t-retired', OLD))
      store.tickets.save(makeTicket('t-outside', 'tr-2', '/Users/alice/Projects/app', OLD))
      store.tickets.save(makeTicket('t-recent', 'tr-3', '/state/work/t-recent', RECENT))
      store.tickets.save(makeTicket('t-open', 'tr-4', '/state/work/t-open'))

      const retired = retiredTickets(store, NOW)
      expect(retired.map(t => t.id).sort()).toEqual(['t-outside', 't-retired'])

      expect(isInsideRoot('/state/work/t-retired', '/state/work')).toBe(true)
      expect(isInsideRoot('/state/work', '/state/work')).toBe(false)
      expect(isInsideRoot('/state/work2/t-retired', '/state/work')).toBe(false)
      expect(isInsideRoot('/state/work/../escape', '/state/work')).toBe(false)

      const deleted: unknown[] = []
      const registry = {
        resolveByPath: vi.fn(async (p: string) => ({ id: `ws:${p}` })),
        delete: vi.fn(async (id: unknown) => { deleted.push(id); return true }),
      }
      const seen = new Set<string>()
      const removed = await retireTicketWorkspaces(retired, '/state/work', registry, seen)
      expect(removed).toEqual(['/state/work/t-retired'])
      expect(deleted).toEqual(['ws:/state/work/t-retired'])

      // Second call skips already-seen dirs.
      const removedAgain = await retireTicketWorkspaces(retired, '/state/work', registry, seen)
      expect(removedAgain).toEqual([])
      expect(registry.resolveByPath).toHaveBeenCalledTimes(1)
    } finally {
      store.close()
    }
  })
})
