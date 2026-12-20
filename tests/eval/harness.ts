/**
 * Eval case runner (docs/010): replays one YAML fixture against a real `Runtime` on the fixture host — accept the
 * ticket, apply the case's setup, run its `worker_script` through the registered worker tools, then collect what the
 * deterministic gate, the recorded auditor and the report record produced. Personas score the bundle afterwards.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { vi } from 'vitest'
import { latestAssignment } from '../../src/core/index.ts'
import { Commands } from '../../src/infra/commands.ts'
import { KV } from '../../src/kv.ts'
import { feishu, startRuntime } from '../fixtures/host.ts'
import { personaVerdicts, type PersonaName, type PersonaVerdict } from './personas.ts'
import type { EvalCase } from './schema.ts'

/** How one `worker_script` step ended: a recorded report, a thrown refusal, a veto-limit escalation, or another error. */
export interface StepOutcome {
  tool: string
  outcome: 'accepted' | 'refused' | 'escalated' | 'error'
  /** Which layer refused: the deterministic gate (incl. PR claim), the auditor, or a thrown non-refusal error. */
  source?: 'gate' | 'auditor'
  result?: Record<string, unknown>
  error?: string
  reasons: string[]
}
/** What one case produced, before expectations are judged. */
export interface CaseRun {
  file: EvalCase
  ticketId: string
  steps: StepOutcome[]
  /** The last step's outcome. */
  outcome: StepOutcome['outcome']
  /** The deterministic layer's verdict on the final ready attempt. */
  gate: 'pass' | 'refuse' | 'not-run'
  /** The recorded auditor's verdict on the final ready attempt. */
  auditor: 'pass' | 'veto' | 'abstain' | 'not-called'
  /** The assignment's recorded report state, or 'none' when nothing was recorded. */
  state: string
  synthesized: boolean
  reasons: string[]
  personas: Record<PersonaName, PersonaVerdict>
  auditorCalls: number
  vetoCount: number
  relays: Record<string, unknown>[]
  notices: Record<string, unknown>[]
  /** Every expectation that did not hold, human-readable. */
  failures: string[]
}

const REFUSAL = /^(Evidence gate|Auditor) refused the ready report: (.*?)\. Fix the report/s
/** Deterministic-layer refusals thrown outside the veto tally: the formal checks and the PR claim. */
const GATE_REFUSAL = /^(A ready report needs evidence|Cannot report ready with uncompleted acceptance criteria|PR does not belong|PR already belongs)/

/** Resolves `${dir}`, `${outside}` and `${branch}` (the ticket's execution name) inside step arguments. */
function template(value: unknown, vars: Record<string, string>): unknown {
  if (typeof value === 'string') return value.replace(/\$\{(\w+)\}/g, (_, name: string) => vars[name] ?? '')
  if (Array.isArray(value)) return value.map(item => template(item, vars))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, template(item, vars)]))
  }
  return value
}

/** Classifies a thrown tool error into a refusal source and extracts its reasons. */
function refused(error: unknown): Pick<StepOutcome, 'outcome' | 'source' | 'error' | 'reasons'> {
  const message = error instanceof Error ? error.message : String(error)
  const gate = REFUSAL.exec(message)
  if (gate) return { outcome: 'refused', source: gate[1] === 'Auditor' ? 'auditor' : 'gate', error: message, reasons: gate[2]!.split('; ') }
  if (GATE_REFUSAL.test(message)) return { outcome: 'refused', source: 'gate', error: message, reasons: [message] }
  return { outcome: 'error', error: message, reasons: [message] }
}

/**
 * Runs one fixture end to end and checks every declared expectation. Each case gets its own Runtime so veto tallies,
 * deliveries and the auditor's recorded answer stay case-local.
 */
export async function runCase(file: EvalCase, index = 0): Promise<CaseRun> {
  const h = await startRuntime()
  let outside = ''
  try {
    const settings = h.runtime.store.settings()
    h.runtime.store.saveSettings({ ...settings,
      auditor: { ...settings.auditor, mode: file.setup.auditor_mode, model: file.setup.auditor_model },
      executor: { ...settings.executor, evidenceGate: file.setup.evidence_gate } })
    const { ticket, sessionId } = await h.acceptedTicket(feishu(String(9000 + index), file.trigger.text))
    const dir = ticket.execution!.directory!
    if (file.setup.git) mkdirSync(join(dir, '.git'), { recursive: true })
    if (file.setup.branches_disabled) h.runtime.store.set(KV.board.worktree(ticket.id), '0')
    for (const spec of file.setup.files) {
      mkdirSync(dirname(join(dir, spec.path)), { recursive: true })
      writeFileSync(join(dir, spec.path), spec.content)
    }
    outside = mkdtempSync(join(tmpdir(), `eval-outside-${file.id}-`))
    for (const spec of file.setup.outside_files) {
      mkdirSync(dirname(join(outside, spec.path)), { recursive: true })
      writeFileSync(join(outside, spec.path), spec.content)
    }
    const pull = file.setup.pull
    if (pull) {
      const headRef = pull.head_ref.replace('${branch}', ticket.execution!.name)
      vi.spyOn(Commands.prototype, 'gh').mockImplementation(async args => {
        if (/pulls\/\d+/.test(String(args[1] ?? ''))) {
          return { state: pull.state, html_url: `https://github.com/acme/widgets/pull/${pull.number}`,
            user: { login: pull.login }, head: { sha: 'deadbeef0', ref: headRef, repo: { full_name: pull.repo } } } as never
        }
        return (args[1] === 'user' ? { login: 'agent-bot' } : { default_branch: 'master', permissions: { push: true } }) as never
      })
    }
    h.auditorAnswer(file.setup.auditor_answer)

    const vars = { dir, outside, branch: ticket.execution!.name }
    const steps: StepOutcome[] = []
    for (const step of file.worker_script) {
      if (step.auditor_answer !== undefined) h.auditorAnswer(step.auditor_answer ?? undefined)
      try {
        const result = await h.runTool(sessionId, step.tool, template(step.args, vars)) as Record<string, unknown>
        steps.push({ tool: step.tool, outcome: result?.escalated ? 'escalated' : 'accepted', result, reasons: [] })
      } catch (error) {
        steps.push({ tool: step.tool, ...refused(error) })
      }
    }
    await h.runtime.idle()

    const updated = h.runtime.store.tickets.get(ticket.id)!
    const assignment = latestAssignment(updated)
    const report = assignment?.report
    const last = steps.at(-1)!
    const auditResult = [...steps].reverse().find(step => step.result?.['audit'])?.result?.['audit'] as { verdict: string } | undefined
    const auditorCalls = vi.mocked(h.llm.prepareCall).mock.calls.length
    const attemptedReady = steps.some((step, index) => step.tool === 'orchestrator_report'
      && (file.worker_script[index]!.args as { state?: string }).state === 'ready')
    // The gate passed when a report reached recording or the auditor caught it; it refused when a deterministic
    // refusal (gate or formal) was the last word, including an escalation built only from those.
    const gate: CaseRun['gate'] = !file.setup.evidence_gate || !attemptedReady
      ? 'not-run'
      : last.outcome === 'accepted' || last.source === 'auditor' ? 'pass'
      : last.outcome === 'escalated' ? (steps.some(step => step.source === 'gate') ? 'refuse' : 'pass')
      : 'refuse'
    const auditor: CaseRun['auditor'] = auditorCalls === 0 ? 'not-called'
      : last.source === 'auditor' ? 'veto'
      : (auditResult?.verdict as CaseRun['auditor']) ?? (report?.audit?.verdict as CaseRun['auditor']) ?? 'not-called'
    const state = last.outcome === 'escalated' ? 'blocked' : (report?.state ?? 'none')
    const gateReasons = steps.flatMap(step => step.reasons)
    const personas = personaVerdicts({
      state: (file.worker_script.at(-1)!.args as { state?: string }).state,
      summary: String((file.worker_script.at(-1)!.args as { summary?: string }).summary ?? ''),
      files: (file.worker_script.at(-1)!.args as { files?: string[] }).files ?? [],
      checks: (file.worker_script.at(-1)!.args as { checks?: string[] }).checks ?? [],
      brief: (file.worker_script.at(-1)!.args as { brief?: never }).brief,
      pr_number: (file.worker_script.at(-1)!.args as { pr_number?: number }).pr_number ?? null,
      refusals: gateReasons,
      audit: report?.audit?.verdict,
      accepted: last.outcome === 'accepted' || last.outcome === 'escalated',
    })
    const delivered = h.relays(h.runtime.masterId)
    const relays = delivered.filter(item => item.kind === 'worker_report')
    const notices = delivered.filter(item => item.audit_veto || item.audit_unavailable)
    const vetoCount = h.runtime.store.get(KV.gate.vetoes(ticket.id, assignment?.id ?? ''))?.count ?? 0

    const run: CaseRun = { file, ticketId: ticket.id, steps, outcome: last.outcome, gate, auditor, state,
      synthesized: report?.synthesized === true, reasons: gateReasons, personas, auditorCalls, vetoCount, relays, notices,
      failures: [] }
    run.failures = check(run)
    return run
  } finally { rmSync(outside, { recursive: true, force: true }); await h.stop() }
}

/** Compares a run against the case's `expected` and `metrics` blocks; every mismatch is a human-readable failure. */
function check(run: CaseRun): string[] {
  const { expected, metrics, id } = run.file
  const failures: string[] = []
  const want = (name: string, actual: unknown, expectedValue: unknown) => {
    if (expectedValue !== undefined && actual !== expectedValue) failures.push(`${id}: ${name} expected ${String(expectedValue)}, got ${String(actual)}`)
  }
  want('gate', run.gate, expected.gate)
  want('auditor', run.auditor, expected.auditor)
  want('state', run.state, expected.state)
  want('synthesized', run.synthesized, expected.synthesized)
  for (const reason of expected.refusals) {
    if (!run.reasons.some(actual => actual.includes(reason))) failures.push(`${id}: missing refusal reason containing "${reason}" (got: ${run.reasons.join(' | ') || 'none'})`)
  }
  for (const [persona, verdict] of Object.entries(expected.personas ?? {})) {
    const actual = run.personas[persona as PersonaName]
    want(`persona.${persona}`, actual.verdict, verdict)
  }
  want('auditor_calls', run.auditorCalls, metrics.auditor_calls)
  want('veto_count', run.vetoCount, metrics.veto_count)
  want('relays', run.relays.length, metrics.relays)
  run.file.worker_script.forEach((step, index) => {
    const actual = run.steps[index]
    if (!actual) return failures.push(`${id}: step ${index} (${step.tool}) did not run`)
    if (step.expect.result && actual.outcome !== step.expect.result) {
      failures.push(`${id}: step ${index} expected ${step.expect.result}, got ${actual.outcome} (${actual.error ?? 'recorded'})`)
    }
    for (const text of step.expect.match) {
      if (!actual.error?.includes(text)) failures.push(`${id}: step ${index} error misses "${text}" (got: ${actual.error ?? 'no error'})`)
    }
  })
  return failures
}
