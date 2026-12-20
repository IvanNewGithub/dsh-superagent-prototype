/** Unit tests of the deterministic evidence gate (src/app/evidence.ts, docs/009). */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { evidenceGate, evidenceMode } from '../src/app/evidence.ts'

const root = mkdtempSync(join(tmpdir(), 'evidence-gate-'))
const touch = (path: string) => writeFileSync(path, 'x')
afterAll(() => rmSync(root, { recursive: true, force: true }))

describe('evidenceMode', () => {
  it('classifies a ticket directory: branches disabled → read-only, .git → code, otherwise non-git', () => {
    const dir = join(root, 'ticket-a'); mkdirSync(dir)
    const git = join(root, 'ticket-b'); mkdirSync(join(git, '.git'), { recursive: true })
    expect(evidenceMode(dir, false)).toBe('non-git')
    expect(evidenceMode(git, false)).toBe('code')
    expect(evidenceMode(git, true)).toBe('read-only')
    expect(evidenceMode(undefined, false)).toBe('non-git')
  })
})

describe('evidenceGate', () => {
  const directory = join(root, 'ticket')
  mkdirSync(join(directory, 'src'), { recursive: true })
  touch(join(directory, 'src', 'fix.ts')); touch(join(directory, 'test.log'))

  it('passes declared files that exist inside the ticket directory, relative or absolute', () => {
    const result = evidenceGate({ files: ['src/fix.ts', join(directory, 'test.log')], checks: ['pnpm test'], directory })
    expect(result.refusals).toEqual([])
    expect(result.files.map(file => file.path)).toEqual([join(directory, 'src', 'fix.ts'), join(directory, 'test.log')])
  })

  it('refuses a file that does not exist, naming the declared path', () => {
    const result = evidenceGate({ files: ['src/missing.ts'], checks: ['ran tests'], directory })
    expect(result.refusals).toEqual(['evidence file not found: src/missing.ts'])
  })

  it('refuses a non-artifact file outside the ticket directory', () => {
    const outside = join(root, 'other', 'stolen.ts'); mkdirSync(join(root, 'other'), { recursive: true }); touch(outside)
    expect(evidenceGate({ files: [outside], checks: ['done'], directory }).refusals)
      .toEqual([`evidence file outside ticket directory: ${outside}`])
  })

  it('allows whitelisted artifacts and images outside the directory with a warning', () => {
    const note = join(root, 'audit.md'); touch(note)
    const shot = join(root, 'screen.png'); touch(shot)
    const result = evidenceGate({ files: [note, shot], checks: ['reviewed'], directory })
    expect(result.refusals).toEqual([])
    expect(result.warnings).toHaveLength(2)
  })

  it('warns when the report carries neither a verification log nor checks', () => {
    const result = evidenceGate({ files: ['src/fix.ts'], directory })
    expect(result.refusals).toEqual([])
    expect(result.warnings).toEqual([expect.stringContaining('no verification log')])
  })

  it('warns, not refuses, a relative path when the ticket has no directory', () => {
    const result = evidenceGate({ files: ['src/fix.ts'], checks: ['done'] })
    expect(result.refusals).toEqual([])
    expect(result.warnings).toEqual([expect.stringContaining('cannot verify relative evidence file')])
  })

  it('keeps a check-only report clean of file warnings', () => {
    expect(evidenceGate({ checks: ['pnpm test: 42 passed'], directory })).toMatchObject({ refusals: [], warnings: [] })
  })
})
