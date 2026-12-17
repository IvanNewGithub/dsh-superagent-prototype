import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BOARD_WORKSPACE, BoardMirror, boardCall, defaultBoardWorkspace, type BoardStore, type BoardTools } from '../src/app/board.ts'
import type { Assignment, Ticket } from '../src/core/index.ts'
import { KV } from '../src/kv.ts'
import { SettingsSchema } from '../src/policy.ts'

const assignment = (overrides: Partial<Assignment> = {}): Assignment => ({ id: 'a', state: 'running', createdAt: '', ...overrides })
const ticket = (overrides: Partial<Ticket> = {}): Ticket => ({ id: 't-1', title: 'Fix it', decisionId: 'd', mandate: { strength: 'explicit', policyVersion: 'v', basis: { via: 'listed' }, actor: { source: 'github', id: 'u' }, scope: '' },
  channels: [], assignments: [assignment()], inputs: [], undelivered: [], createdAt: '', updatedAt: '', origin: { triggerId: 'x', triggerIds: ['x'] }, ...overrides })

interface Call { tool: string; args: Record<string, unknown> }
/** In-memory kanban tool surface recording every call; `kanban_get` answers with the evolving board. */
function fakeBoard() {
  const calls: Call[] = []
  let seq = 0
  const board = { columns: [{ id: 'c1', title: 'Todo' }, { id: 'c2', title: 'In Progress' }, { id: 'c3', title: 'Review' }, { id: 'c4', title: 'Done' }],
    labels: [] as { name: string }[],
    cards: [] as { id: string; columnId: string; title: string; label: string | null; project: string | null; model: string | null;
      brief?: Record<string, unknown> | null; recurrence?: { enabled?: boolean } | null }[] }
  const tools: BoardTools = { get: name => {
    if (name === 'kanban_get') return { execute: async () => ({ board }) }
    if (name === 'kanban_add_label') return { execute: async (args) => { calls.push({ tool: name, args }); board.labels.push({ name: String(args.name) }); return { ok: true } } }
    if (name === 'kanban_add_card') return { execute: async (args) => { calls.push({ tool: name, args });
      const card = { id: `k${++seq}`, columnId: String(args.columnId ?? 'c1'), title: String(args.title), label: (args.label as string) ?? null,
        project: (args.project as string) ?? null, model: (args.model as string) ?? null, brief: (args.brief as Record<string, unknown>) ?? null }
      board.cards.push(card); return { cardId: card.id, board } } }
    if (name === 'kanban_move_card') return { execute: async (args) => { calls.push({ tool: name, args });
      board.cards.find(card => card.id === args.id)!.columnId = String(args.columnId); return { board } } }
    if (name === 'kanban_update_card') return { execute: async (args) => { calls.push({ tool: name, args });
      const card = board.cards.find(card => card.id === args.id)!; if (args.title !== undefined) card.title = String(args.title)
      card.label = (args.label as string) ?? card.label
      if (args.project !== undefined) card.project = args.project as string | null
      if (args.model !== undefined) card.model = args.model as string | null
      if (args.brief !== undefined) card.brief = args.brief as Record<string, unknown>
      return { board } } }
    if (name === 'kanban_add_comment') return { execute: async (args) => { calls.push({ tool: name, args }); return { board } } }
    if (name === 'kanban_add_image') return { execute: async (args) => { calls.push({ tool: name, args }); return { ok: true, board } } }
    if (name === 'kanban_attach_proof') return { execute: async (args) => { calls.push({ tool: name, args }); return { ok: true, board } } }
    return undefined
  } }
  return { calls, board, tools }
}

const stubStore = (current: Ticket): BoardStore & { saved: Ticket[] } => ({
  saved: [],
  tickets: { get: () => current, save: () => {}, list: () => [current], open: () => [current], active: () => [current] },
  triggers: { get: () => ({ id: 'x', source: 'github', threads: [], actor: { source: 'github', id: 'u' }, human: true, at: '', text: '', meta: {} }) },
  settings: () => ({ ...SettingsSchema.parse({}), sources: { github: { enabled: true, config: { repository: 'owner/parserrust' } } },
    executor: { ...SettingsSchema.parse({}).executor, model: { provider: 'omnirouterv3', model: 'gemini-4-argon' } } }),
  get: () => undefined, set: () => {}, delete: () => {}, keys: () => [],
})

const settled = () => new Promise(resolve => setTimeout(resolve, 0))

describe('BoardMirror', () => {
  it('does nothing when the kanban tools are absent', async () => {
    const store = stubStore(ticket())
    const mirror = new BoardMirror(() => undefined, store, () => { throw new Error('warn') })
    mirror.sync('t-1')
    mirror.syncAll()
    await settled()
  })

  it('creates a labeled card in the working column for a running ticket', async () => {
    const { calls, board, tools } = fakeBoard()
    const mirror = new BoardMirror(() => tools, stubStore(ticket()), () => {})
    mirror.sync('t-1')
    await settled()
    expect(board.cards).toHaveLength(1)
    expect(board.cards[0]!.title).toContain('Fix it')
    expect(board.cards[0]!.columnId).toBe('c2')
    expect(board.labels).toEqual([{ name: 'parserrust' }])
    expect(calls.every(call => call.args.workspace === BOARD_WORKSPACE)).toBe(true)
  })

  it('moves an existing mirrored card instead of duplicating it', async () => {
    const { calls, board, tools } = fakeBoard()
    const open = ticket()
    const store = stubStore(open)
    const mirror = new BoardMirror(() => tools, store, () => {})
    mirror.attach(store)
    store.tickets.save(open)
    await settled()
    const ended = ticket({ ended: { at: '1', by: 'executor', outcome: 'closed' } })
    store.tickets.get = () => ended
    store.tickets.save(ended)
    await settled()
    expect(board.cards).toHaveLength(1)
    expect(board.cards[0]!.columnId).toBe('c4')
    expect(calls.filter(call => call.tool === 'kanban_add_card')).toHaveLength(1)
    expect(calls.some(call => call.tool === 'kanban_move_card' && call.args.columnId === 'c4')).toBe(true)
  })

  it('does not recreate a linked card that disappeared from the board', async () => {
    const { calls, board, tools } = fakeBoard()
    const store = stubStore(ticket())
    const deleted: string[] = []
    store.get = (name => name === KV.board.card('t-1') ? 'k9' : undefined) as BoardStore['get']
    store.delete = name => { deleted.push(name) }
    const mirror = new BoardMirror(() => tools, store, () => {})
    mirror.sync('t-1')
    await settled()
    expect(board.cards).toHaveLength(0)
    expect(calls.some(call => call.tool === 'kanban_add_card')).toBe(false)
    expect(deleted).toEqual([])
  })

  it('rests a recurring card in the completion column while its ticket idles between runs', async () => {
    const { calls, board, tools } = fakeBoard()
    board.cards.push({ id: 'k9', columnId: 'c2', title: 'Nightly audit', label: null, project: null, model: null, recurrence: { enabled: true } })
    board.cards.push({ id: 'k10', columnId: 'c2', title: 'Plain task', label: null, project: null, model: null })
    const idle = (id: string) => ticket({ id, title: 'Nightly audit',
      assignments: [assignment({ report: { state: 'waiting', summary: 'done for now', at: '1' } })] })
    const kanbanTrigger = (cardId: string) => ({ id: 'x', source: 'kanban', threads: [], actor: { source: 'kanban', id: 'board' },
      human: true, at: '', text: '', meta: { cardId } })
    // The recurring card's idle ticket reads as a finished run and parks in Done.
    const first = stubStore(idle('t-1'))
    first.triggers.get = () => kanbanTrigger('k9')
    const mirror = new BoardMirror(() => tools, first, () => {})
    mirror.sync('t-1')
    await settled()
    expect(board.cards.find(card => card.id === 'k9')!.columnId).toBe('c4')
    expect(calls.some(call => call.tool === 'kanban_move_card' && call.args.id === 'k9' && call.args.columnId === 'c4')).toBe(true)
    // A non-recurring card keeps the ordinary idle mapping to In Progress.
    const second = stubStore(idle('t-2'))
    second.triggers.get = () => kanbanTrigger('k10')
    const other = new BoardMirror(() => tools, second, () => {})
    other.sync('t-2')
    await settled()
    expect(board.cards.find(card => card.id === 'k10')!.columnId).toBe('c2')
  })

  it('adopts the inbox card a kanban trigger came from, labeling and retitling it', async () => {
    const { calls, board, tools } = fakeBoard()
    board.cards.push({ id: 'k9', columnId: 'c1', title: 'Smoke task', label: null, project: null, model: null })
    const open = ticket({ title: 'Filed on the board' })
    const store = stubStore(open)
    store.triggers.get = () => ({ id: 'x', source: 'kanban', threads: [], actor: { source: 'kanban', id: 'board' },
      human: true, at: '', text: '', meta: { cardId: 'k9' } })
    const mirror = new BoardMirror(() => tools, store, () => {})
    mirror.sync('t-1')
    await settled()
    expect(board.cards).toHaveLength(1)
    expect(board.cards[0]!.columnId).toBe('c2')
    expect(board.cards[0]!.title).toMatch(/^Filed on the board \[T-[0-9a-f]{10}\]$/)
    expect(board.cards[0]!.label).toBe('kanban')
    expect(board.labels).toEqual([{ name: 'kanban' }])
    expect(calls.find(call => call.tool === 'kanban_add_comment')?.args).toMatchObject({ id: 'k9', content: expect.stringContaining('worker-t-1') })
    expect(calls.some(call => call.tool === 'kanban_add_card')).toBe(false)
  })

  it('writes the run directory and worker model onto the card', async () => {
    const { board, tools } = fakeBoard()
    const open = ticket({ execution: { name: 'wt-x', directory: '/Users/me/Projects/app', assignment: '' } })
    const store = stubStore(open)
    const mirror = new BoardMirror(() => tools, store, () => {})
    mirror.sync('t-1')
    await settled()
    expect(board.cards[0]!.project).toBe('/Users/me/Projects/app')
    expect(board.cards[0]!.model).toBe('omnirouterv3/gemini-4-argon')
  })

  it('keeps a generated worktree directory off the card\'s project field', async () => {
    const { board, tools } = fakeBoard()
    const open = ticket({ execution: { name: 'wt-x', directory: '/state/work/wt-x', assignment: '' } })
    const store = stubStore(open)
    const mirror = new BoardMirror(() => tools, store, () => {})
    mirror.sync('t-1')
    await settled()
    expect(board.cards[0]!.project).toBeNull()
  })

  it('lists a report\'s files on the card and attaches image ones', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'board-'))
    try {
      writeFileSync(join(dir, 'shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
      const { calls, board, tools } = fakeBoard()
      const open = ticket({ execution: { name: 'wt-x', directory: dir, assignment: '' },
        assignments: [assignment({ report: { state: 'ready', summary: 'Done', at: '1', files: ['shot.png', join(dir, 'out.txt')] } })] })
      const mirror = new BoardMirror(() => tools, stubStore(open), () => {}, dir)
      await mirror.sync('t-1')
      const comment = calls.find(call => call.tool === 'kanban_add_comment' && String(call.args.content).includes('Files:'))
      expect(String(comment?.args.content)).toContain('out.txt')
      const image = calls.find(call => call.tool === 'kanban_add_image')
      expect(image?.args.source).toMatchObject({ kind: 'workspace_file', path: expect.stringContaining('shot.png') })
      expect(calls.filter(call => call.tool === 'kanban_add_image')).toHaveLength(1)
    }
    finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('creates card with initial Living Brief and updates it from report', async () => {
    const { calls, board, tools } = fakeBoard()
    const open = ticket({
      title: 'Implement OAuth Login',
      execution: { name: 'wt-oauth', directory: '/state/wt-oauth', assignment: 'Add OAuth 2.0 PKCE flow' },
      assignments: [assignment({
        report: {
          state: 'progress',
          summary: 'TDD red phase complete',
          at: '1',
          brief: {
            goal: 'Implement OAuth Login with PKCE',
            context: 'Auth module in src/auth',
            acceptanceCriteria: [
              { id: 'crit-red', text: 'Write failing reproduction test', done: true },
              { id: 'crit-green', text: 'Implement PKCE flow', done: false },
            ],
            decisions: ['Use standard crypto.subtle for SHA-256 challenge'],
            openQuestions: [],
            handoff: '',
          },
        },
      })],
    })
    const mirror = new BoardMirror(() => tools, stubStore(open), () => {})
    await mirror.sync('t-1')

    // Initial card creation should include title as goal and assignment as context
    const addCardCall = calls.find(call => call.tool === 'kanban_add_card')
    expect(addCardCall?.args.brief).toMatchObject({
      goal: 'Implement OAuth Login',
      context: 'Add OAuth 2.0 PKCE flow',
    })

    // Report sync should call kanban_update_card with the worker brief
    const updateCardCall = calls.find(call => call.tool === 'kanban_update_card' && call.args.brief)
    expect(updateCardCall?.args.brief).toMatchObject({
      goal: 'Implement OAuth Login with PKCE',
      context: 'Auth module in src/auth',
      acceptanceCriteria: [
        { id: 'crit-red', text: 'Write failing reproduction test', done: true },
        { id: 'crit-green', text: 'Implement PKCE flow', done: false },
      ],
      decisions: ['Use standard crypto.subtle for SHA-256 challenge'],
    })
    expect(board.cards[0]!.brief).toMatchObject({
      goal: 'Implement OAuth Login with PKCE',
    })
  })

  it('attaches verification proof artifacts (logs, PRs, handoff, diffs, code files) to the card', async () => {
    const { calls, tools } = fakeBoard()
    const open = ticket({
      title: 'Add BigGeek competitor',
      execution: { name: 'wt-bg', directory: '/state/wt-bg', assignment: '' },
      assignments: [assignment({
        report: {
          state: 'ready',
          summary: 'PR #8 ready: https://github.com/IvanNewGithub/parserrust/pull/8. All tests passed.',
          at: '1',
          files: ['cargo_test.log', 'patch.diff', 'config/suppliers.yaml'],
          brief: {
            goal: 'Add BigGeek',
            context: '',
            acceptanceCriteria: [{ id: 'c1', text: 'All green', done: true }],
            decisions: [],
            openQuestions: [],
            handoff: 'Verify with cargo test -p http-parser',
          },
        },
      })],
    })
    const mirror = new BoardMirror(() => tools, stubStore(open), () => {})
    await mirror.sync('t-1')

    const proofCalls = calls.filter(call => call.tool === 'kanban_attach_proof')
    // test_log for .log file
    expect(proofCalls.some(c => c.args.name === 'cargo_test.log' && c.args.type === 'test_log')).toBe(true)
    // diff for .diff file
    expect(proofCalls.some(c => c.args.name === 'patch.diff' && c.args.type === 'diff')).toBe(true)
    // custom for code/config files
    expect(proofCalls.some(c => c.args.name === 'suppliers.yaml' && c.args.type === 'custom')).toBe(true)
    // diff for Pull Request URL in summary
    expect(proofCalls.some(c => String(c.args.name).includes('Pull Request') && c.args.type === 'diff' && c.args.uri === 'https://github.com/IvanNewGithub/parserrust/pull/8')).toBe(true)
    // test_log for handoff verification
    expect(proofCalls.some(c => c.args.name === 'Verification Handoff' && c.args.type === 'test_log' && c.args.description === 'Verify with cargo test -p http-parser')).toBe(true)
  })

  it('resolves board workspace from config path or DSH_KANBAN_WORKSPACE env before default', async () => {
    vi.stubEnv('DSH_KANBAN_WORKSPACE', '/tmp/env-kanban')
    try {
      expect(defaultBoardWorkspace()).toBe('/tmp/env-kanban')
      expect(defaultBoardWorkspace('/tmp/config-kanban')).toBe('/tmp/config-kanban')

      const { calls, tools } = fakeBoard()
      await boardCall(tools, 'kanban_add_label', { name: 'env' })
      expect(calls[0]?.args.workspace).toBe('/tmp/env-kanban')

      const store = stubStore(ticket())
      const base = store.settings()
      store.settings = () => ({ ...base, sources: { ...base.sources, kanban: { enabled: true, config: { path: '/tmp/config-kanban' } } } })
      const mirror = new BoardMirror(() => tools, store, () => {})
      await mirror.sync('t-1')
      expect(calls.filter(c => c.tool === 'kanban_add_card').every(c => c.args.workspace === '/tmp/config-kanban')).toBe(true)
    } finally { vi.unstubAllEnvs() }
  })
})
