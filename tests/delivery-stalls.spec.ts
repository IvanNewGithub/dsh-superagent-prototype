import { describe, expect, it } from 'vitest'
import { DeliveryStalls, STALLED_AFTER } from '../src/executor/delivery-stalls.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { environmentOf } from '../src/app/execution-environment.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'

describe('DeliveryStalls', () => {
  it('raises health error on STALLED_AFTER consecutive waits and clears on settled', () => {
    const board = new HealthBoard()
    const entry = board.claim('deliveries', { state: 'ready', detail: 'No delivery waits to be confirmed' })
    const stalls = new DeliveryStalls(entry)

    for (let i = 1; i < STALLED_AFTER; i++) {
      stalls.waited('T-1', 'in-1', 'No worker slot is free')
      expect(entry.get()?.state).toBe('ready')
    }

    stalls.waited('T-1', 'in-1', 'No worker slot is free')
    expect(entry.get()?.state).toBe('error')
    expect(entry.get()?.detail).toContain('T-1')
    expect(entry.get()?.detail).toContain('in-1')
    expect(entry.get()?.detail).toContain('No worker slot is free')

    stalls.settled('T-1')
    expect(entry.get()?.state).toBe('ready')
  })

  it('tracks multiple tickets independently', () => {
    const board = new HealthBoard()
    const entry = board.claim('deliveries', { state: 'ready', detail: '' })
    const stalls = new DeliveryStalls(entry)

    for (let i = 0; i < STALLED_AFTER; i++) {
      stalls.waited('T-1', 'm-1', 'busy')
      stalls.waited('T-2', 'm-2', 'stopping')
    }
    expect(entry.get()?.state).toBe('error')
    expect(entry.get()?.detail).toContain('T-1')
    expect(entry.get()?.detail).toContain('T-2')

    stalls.settled('T-1')
    expect(entry.get()?.state).toBe('error')
    expect(entry.get()?.detail).not.toContain('T-1')
    expect(entry.get()?.detail).toContain('T-2')

    stalls.settled('T-2')
    expect(entry.get()?.state).toBe('ready')
  })
})

describe('execution environment DSH_KANBAN_WORKSPACE', () => {
  it('exposes configured Kanban path via DSH_KANBAN_WORKSPACE', () => {
    const settings = SettingsSchema.parse({ sources: { kanban: { enabled: true, config: { path: '/custom/Kanban' } } } })
    const registry = new SourceRegistry(() => settings, new HealthBoard())
    const vars = environmentOf({
      deployment: { repository: 'o/r', github: { login: 'bot', noreply: 'bot@noreply', cli: 'gh' } } as never,
      sources: registry,
      settings,
    })
    const kanbanVar = vars.find(v => v.key === 'DSH_KANBAN_WORKSPACE')
    expect(kanbanVar?.value).toBe('/custom/Kanban')
  })
})
