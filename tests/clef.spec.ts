/** Tests for the Clef admission gate ahead of candidate delivery in `MasterAssessor`. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Candidate, Trigger, Thread } from '../src/core/index.ts'
import { MasterAssessor, type AssessorHost } from '../src/app/assessment.ts'
import { SettingsSchema } from '../src/policy.ts'
import { modelQuestion, readDshCredential } from '../src/app/clef.ts'

const trigger = (meta: Record<string, unknown> = {}): Trigger => ({ id: 't-1', source: 'kanban',
  threads: [{ source: 'kanban', id: 'card:k1' }], actor: { source: 'kanban', id: 'board' }, human: true, addressed: 'direct',
  at: '2026-11-01T00:00:00.000Z', text: 'fix the flaky billing test', meta })
const thread: Thread = { key: 'kanban:card:k1', ref: { source: 'kanban', id: 'card:k1' }, createdAt: '2026-11-01T00:00:00.000Z', meta: {},
  subscriptions: [], pending: [], correlated: [] }
const candidate = (item: Trigger): Candidate => ({ evalId: 'eval-1', thread, triggers: [item], strength: 'explicit', policyVersion: 'v', tickets: [] })

type ClefMode = 'off' | 'shadow' | 'enforce'
function setup(mode: ClefMode, item = trigger(), answers: Record<string, unknown> = {}, apiKey: string | undefined = 'test-key') {
  const cand = candidate(item)
  const calls = { deliver: vi.fn(async () => {}), decide: vi.fn(), candidateDelivered: vi.fn(), annotate: vi.fn((id: string, meta: Record<string, unknown>) => Object.assign(item.meta, meta)),
    warn: vi.fn(), candidate: vi.fn(() => cand) }
  const handlers: Record<string, (payload: { triggerId: string }, requestId: string) => Promise<void>> = {}
  const host: AssessorHost = {
    engine: calls as unknown as AssessorHost['engine'],
    commands: {} as AssessorHost['commands'], deployment: { admissionContextTimeoutMs: { get: () => 5000 }, admissionContextMaxPages: { get: () => 1 }, stateDir: '/tmp' } as unknown as AssessorHost['deployment'],
    effects: { enqueue: () => {}, handle: (_kind: string, fn: never) => { handlers.assessment = fn } } as unknown as AssessorHost['effects'],
    settings: () => SettingsSchema.parse({ clef: { mode } }), paused: () => false,
    threadContext: () => undefined, deliver: calls.deliver, candidateCard: async () => ({}),
    workspaces: () => [{ title: 'Board', path: '/w/board' }, { title: 'Store', path: '/w/store' }],
    modelRoutes: async () => ['omnirouterv3/jev-1.13-free', 'deepseek-account/deepseek-flash', 'deepseek-account/deepseek-v4-pro'],
    credential: async () => apiKey,
    warn: calls.warn,
  }
  const answer = (id: string, question: { type: string }) => {
    if (answers[id] !== undefined) return answers[id]
    if (id === 'kind') return { type: 'choice', choice: 'task', confidence: 0.97 }
    if (id === 'project') return { type: 'choice', choice: 'Board', confidence: 0.9 }
    if (id === 'model') return { type: 'choice', choice: 'default', confidence: 0.8 }
    if (question.type === 'score') return { type: 'score', score: 2.1, legend: { 0: 'trivial', 3: 'large' } }
    return { type: question.type }
  }
  const fetchMock = vi.fn(async (_url: string, init: { body: string }) => {
    const { questions } = JSON.parse(init.body) as { questions: Record<string, { type: string }> }
    const id = Object.keys(questions)[0]!
    return { ok: true, json: async () => ({ answers: { [id]: answer(id, questions[id]!) } }) }
  })
  vi.stubGlobal('fetch', fetchMock)
  vi.stubEnv('OMNIROUTERV3_API_KEY', 'test-key')
  new MasterAssessor(host)
  const run = () => handlers.assessment!({ triggerId: item.id }, 'eval-1')
  return { calls, fetchMock, run, item }
}

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

it('never offers classifier models as worker routes', () => {
  const question = modelQuestion(['omnirouterv3/jev-1.13-free', 'Clef', 'deepseek-account/deepseek-flash'])
  expect(Object.keys((question as { criteria: Record<string, string> }).criteria)).toEqual(['default', 'deepseek-account/deepseek-flash'])
})

describe('clef admission gate', () => {
  it('is fully inert when the mode is off', async () => {
    const s = setup('off')
    await s.run()
    expect(s.fetchMock).not.toHaveBeenCalled()
    expect(s.calls.deliver).toHaveBeenCalled()
    expect(s.calls.annotate).not.toHaveBeenCalled()
  })

  it('annotates the verdict in shadow mode and still delivers the candidate', async () => {
    const s = setup('shadow', trigger(), { kind: { type: 'choice', choice: 'junk', confidence: 0.99 } })
    await s.run()
    expect(s.item.meta.clef).toMatchObject({ mode: 'shadow', kind: 'junk', confidence: 0.99 })
    expect(s.calls.deliver).toHaveBeenCalled()
    expect(s.calls.decide).not.toHaveBeenCalled()
  })

  it('ignores a confident junk candidate in enforce mode without an LLM eval', async () => {
    const s = setup('enforce', trigger(), { kind: { type: 'choice', choice: 'junk', confidence: 0.99 } })
    await s.run()
    expect(s.calls.decide).toHaveBeenCalledWith('t-1', expect.objectContaining({ kind: 'ignore', evalId: 'eval-1' }))
    expect(s.calls.deliver).not.toHaveBeenCalled()
  })

  it('delivers a junk candidate that is not confident enough', async () => {
    const s = setup('enforce', trigger(), { kind: { type: 'choice', choice: 'junk', confidence: 0.5 } })
    await s.run()
    expect(s.calls.decide).not.toHaveBeenCalled()
    expect(s.calls.deliver).toHaveBeenCalled()
  })

  it('fills absent project and model meta in enforce mode and records triage in shadow', async () => {
    const shadow = setup('shadow')
    await shadow.run()
    expect(shadow.item.meta.project).toBeUndefined()
    expect(shadow.item.meta.clef).toMatchObject({ project: 'Board', complexity: { score: 2.1 } })

    const enforce = setup('enforce', trigger(), { model: { type: 'choice', choice: 'deepseek-account/deepseek-flash', confidence: 0.9 } })
    await enforce.run()
    expect(enforce.item.meta.project).toBe('Board')
    expect(enforce.item.meta.model).toBe('deepseek-account/deepseek-flash')
    expect(enforce.calls.deliver).toHaveBeenCalled()
  })

  it('never overrides project or model already on the card', async () => {
    const s = setup('enforce', trigger({ project: 'Store', model: 'x/y' }))
    await s.run()
    expect(s.item.meta.project).toBe('Store')
    expect(s.item.meta.model).toBe('x/y')
  })

  it('delivers normally when the classifier call fails', async () => {
    const s = setup('enforce')
    s.fetchMock.mockRejectedValueOnce(new Error('router down'))
    await s.run()
    expect(s.calls.warn).toHaveBeenCalled()
    expect(s.calls.deliver).toHaveBeenCalled()
    expect(s.calls.decide).not.toHaveBeenCalled()
  })

  it('is idle when the configured env var carries no key', async () => {
    const s = setup('enforce', trigger(), {}, '')
    await s.run()
    expect(s.fetchMock).not.toHaveBeenCalled()
    expect(s.calls.warn).toHaveBeenCalled()
    expect(s.calls.deliver).toHaveBeenCalled()
  })
})

describe('readDshCredential', () => {
  const dirs: string[] = []
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
  const writeYaml = (content: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'clef-cred-'))
    dirs.push(dir)
    const file = join(dir, '.credentials.yaml')
    writeFileSync(file, content, 'utf8')
    return file
  }

  it('reads quoted, unquoted, escaped, and commented values from DSH v1 refs layout', async () => {
    const file = writeYaml([
      'version: 1',
      'refs:',
      '  PLAIN_KEY: sk-plain-123 # trailing comment',
      '  DOUBLE_QUOTED: "sk-with # hash and spaces \\"quoted\\"" # comment',
      "  SINGLE_QUOTED: 'sk-single''quote # kept'",
      '  EMPTY_KEY: ""',
      'records:',
      '  provider/other:',
      '    PLAIN_KEY: wrong-nested-record',
      '    RECORD_ONLY: secret-in-record',
    ].join('\n'))
    expect(await readDshCredential('PLAIN_KEY', file)).toBe('sk-plain-123')
    expect(await readDshCredential('DOUBLE_QUOTED', file)).toBe('sk-with # hash and spaces "quoted"')
    expect(await readDshCredential('SINGLE_QUOTED', file)).toBe("sk-single'quote # kept")
    expect(await readDshCredential('EMPTY_KEY', file)).toBeUndefined()
    expect(await readDshCredential('RECORD_ONLY', file)).toBeUndefined()
    expect(await readDshCredential('MISSING', file)).toBeUndefined()
  })

  it('reads flat legacy layout and returns undefined on invalid or missing files', async () => {
    const flat = writeYaml('OMNIROUTERV3_API_KEY: "sk-flat-value"\n')
    expect(await readDshCredential('OMNIROUTERV3_API_KEY', flat)).toBe('sk-flat-value')
    const broken = writeYaml('refs:\n  BAD: [unterminated\n')
    expect(await readDshCredential('BAD', broken)).toBeUndefined()
    expect(await readDshCredential('ANY', join(tmpdir(), 'definitely-missing-credentials-file.yaml'))).toBeUndefined()
  })
})
