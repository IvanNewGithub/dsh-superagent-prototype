/**
 * Eval suite entry (docs/010): replays every `cases/*.yaml` fixture through `runCase`, then checks per-case
 * expectations and the §7.1 suite thresholds. No LLM judge: the auditor model is the fixture host's fake stream,
 * and the personas are deterministic rubrics.
 */
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'
import { runCase, type CaseRun } from './harness.ts'
import { loadThresholds, render, scoreSuite } from './report.ts'
import { loadCases } from './schema.ts'

const here = dirname(fileURLToPath(import.meta.url))
const files = loadCases(join(here, 'cases'))

describe('eval harness', () => {
  let runs: CaseRun[]
  beforeAll(async () => {
    runs = []
    for (const [index, file] of files.entries()) runs.push(await runCase(file, index))
  }, 120_000)

  for (const [index, file] of files.entries()) {
    it(`${file.kind}/${file.id}`, () => {
      expect(runs[index]!.failures, runs[index]!.failures.join('\n')).toEqual([])
    })
  }

  it('meets the §7.1 thresholds (all-dims-pass)', () => {
    const suite = scoreSuite(runs, loadThresholds(join(here, 'thresholds.yaml')))
    console.log(`\n${render(suite)}\n`)
    expect(suite.dims.filter(item => !item.ok).map(item => item.name)).toEqual([])
    expect(suite.passed).toBe(true)
  })
})
