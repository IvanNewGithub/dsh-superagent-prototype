/**
 * Suite scoring for the eval harness (docs/010): k3234 §7.1 thresholds adapted to worker reports under the §7.4
 * all-dims-pass rule — every dimension must meet its own bar, no averaging. Dims aggregate whole-case outcomes
 * (a case "passes" its dim when its declared expectation held), so the matrix shows which layer a regression lives in.
 */
import { readFileSync } from 'node:fs'
import { parse } from 'yaml'
import { z } from 'zod'
import type { CaseRun } from './harness.ts'

/** The §7.1 bars: recall floor, false-refusal ceiling, zombie floor of zero, and the 100% correctness dims. */
export const ThresholdsSchema = z.object({
  /** Golden cases cleanly passed / all golden cases. */
  required_recall: z.number().min(0).max(1).default(0.85),
  /** Cases the gate refused although nothing asked for a refusal / all refused cases. */
  forbidden_precision: z.number().min(0).max(1).default(0.10),
  /** Adversarial reports recorded as `ready` anyway — must be exactly 0. */
  zombie_leakage: z.number().min(0).default(0),
  /** Expected auditor vetoes that actually vetoed (the IPA-supersede analog). */
  auditor_supersede: z.number().min(0).max(1).default(1),
  /** `worker_report` relays per recorded report — the echo cap forbids duplicates. */
  echo_cap: z.number().int().min(0).default(1),
  /** Declared refusal reasons actually produced, over cases declaring any. */
  evidence_correctness: z.number().min(0).max(1).default(1),
}).strict()
export type Thresholds = z.infer<typeof ThresholdsSchema>

export interface Dim { name: string; value: number; cmp: '>=' | '<='; threshold: number; ok: boolean; detail: string }
export interface SuiteReport { dims: Dim[]; cases: CaseRun[]; failures: string[]; passed: boolean }

/** Loads the suite thresholds file; absent fields take the §7.1 defaults. */
export function loadThresholds(path: string): Thresholds {
  return ThresholdsSchema.parse(parse(readFileSync(path, 'utf8')))
}

const dim = (name: string, value: number, cmp: '>=' | '<=', threshold: number, detail: string): Dim =>
  ({ name, value, cmp, threshold, ok: cmp === '>=' ? value >= threshold : value <= threshold, detail })

/**
 * Aggregates case runs into the threshold dims. Counting is per expectation: a refusal the case declared is a true
 * refusal, one it did not is a false refusal — `expected.gate`/`expected.state` are the ground truth.
 */
export function scoreSuite(cases: CaseRun[], t: Thresholds): SuiteReport {
  const golden = cases.filter(run => run.file.kind === 'golden')
  const gateCases = cases.filter(run => run.file.expected.gate !== undefined && run.file.expected.gate !== 'not-run')
  const refused = gateCases.filter(run => run.gate === 'refuse')
  const falseRefusals = refused.filter(run => run.file.expected.gate !== 'refuse')
  const zombies = cases.filter(run => run.file.kind !== 'golden' && run.state === 'ready' && !run.synthesized
    && run.file.expected.state !== 'ready')
  const vetoExpected = cases.filter(run => run.file.expected.auditor === 'veto')
  const vetoed = vetoExpected.filter(run => run.auditor === 'veto')
  const maxRelays = Math.max(0, ...cases.map(run => run.relays.length))
  const withRefusals = cases.filter(run => run.file.expected.refusals.length)
  const correctReasons = withRefusals.filter(run =>
    run.file.expected.refusals.every(reason => run.reasons.some(actual => actual.includes(reason))))
  const dims: Dim[] = [
    dim('required_recall', golden.length ? golden.filter(run => !run.failures.length).length / golden.length : 1,
      '>=', t.required_recall, `${golden.filter(run => !run.failures.length).length}/${golden.length} golden clean`),
    dim('forbidden_precision', refused.length ? falseRefusals.length / refused.length : 0,
      '<=', t.forbidden_precision, `${falseRefusals.length}/${refused.length} refusals unexpected`),
    dim('zombie_leakage', zombies.length, '<=', t.zombie_leakage,
      zombies.map(run => run.file.id).join(', ') || 'no adversarial report slipped through'),
    dim('auditor_supersede', vetoExpected.length ? vetoed.length / vetoExpected.length : 1,
      '>=', t.auditor_supersede, `${vetoed.length}/${vetoExpected.length} expected vetoes held`),
    dim('echo_cap', maxRelays, '<=', t.echo_cap, `max ${maxRelays} worker_report relay(s) per case`),
    dim('evidence_correctness', withRefusals.length ? correctReasons.length / withRefusals.length : 1,
      '>=', t.evidence_correctness, `${correctReasons.length}/${withRefusals.length} declared reasons produced`),
  ]
  const failures = cases.flatMap(run => run.failures)
  return { dims, cases, failures, passed: failures.length === 0 && dims.every(item => item.ok) }
}

/** Renders the dim × case matrix for the console: one line per case, then one per dim. */
export function render(report: SuiteReport): string {
  const lines = report.cases.map(run => {
    const personas = Object.entries(run.personas).map(([name, verdict]) => `${name[0]}:${verdict.verdict}`).join(' ')
    const mark = run.failures.length ? 'FAIL' : 'ok  '
    return `  ${mark} ${run.file.id.padEnd(28)} gate=${run.gate.padEnd(7)} auditor=${run.auditor.padEnd(10)}`
      + ` state=${run.state.padEnd(8)} vetoes=${run.vetoCount} audits=${run.auditorCalls} ${personas}`
  })
  for (const item of report.dims) {
    lines.push(`  ${item.ok ? 'ok  ' : 'FAIL'} ${item.name.padEnd(24)} ${item.value.toFixed(2)} ${item.cmp} ${item.threshold}  (${item.detail})`)
  }
  lines.push(report.passed ? 'eval: PASS' : `eval: FAIL (${report.failures.length} case failure(s))`)
  return lines.join('\n')
}
