/**
 * Fixture schema for eval cases (docs/010): YAML files under `tests/eval/cases`, in the k3234 §7.3 format adapted to
 * worker reports — `setup` prepares the ticket, `worker_script` replays tool calls, `expected` declares outcomes, and
 * `metrics` holds per-case numeric gates. Every field is literal: the harness never calls a live model.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'yaml'
import { z } from 'zod'

/** A persona rubric's verdict on a report: `pass` when the report satisfies it, `flag` when it catches the report. */
const PersonaVerdictSchema = z.enum(['pass', 'flag'])

const StepExpectSchema = z.object({
  /** What the tool call must do: a recorded report, a thrown refusal, an escalation to `blocked`, or any other error. */
  result: z.enum(['accepted', 'refused', 'escalated', 'error']).optional(),
  /** Substrings the thrown error must carry (each must appear). */
  match: z.array(z.string()).default([]),
}).strict()
export const StepSchema = z.object({
  /** The worker tool to call; only `orchestrator_report` exists so far. */
  tool: z.string().min(1),
  /** Tool arguments verbatim; `${dir}` and `${outside}` placeholders resolve to the ticket and outside directories. */
  args: z.record(z.string(), z.unknown()),
  /** Overrides the auditor model's answer for this step only; `null` restores the default `pass` verdict. */
  auditor_answer: z.string().nullable().optional(),
  expect: StepExpectSchema.default(() => StepExpectSchema.parse({})),
}).strict()
export const FileSpecSchema = z.object({ path: z.string().min(1), content: z.string() }).strict()
export const PullSpecSchema = z.object({
  number: z.number().int().positive(),
  state: z.string().default('open'),
  /** The PR head ref; `ticketBranch` binds only a ref whose last segment is the ticket name (`fix-regression`). */
  head_ref: z.string().default('agent/fix-regression'),
  login: z.string().default('agent-bot'),
  repo: z.string().default('acme/widgets'),
}).strict()
export const SetupSchema = z.object({
  auditor_mode: z.enum(['off', 'shadow', 'enforce']).default('off'),
  auditor_model: z.object({ provider: z.string(), model: z.string() }).strict().default({ provider: 'eval-p', model: 'eval-m' }),
  /** The auditor model's next streamed answer; absent restores the fixture's default `pass` verdict. */
  auditor_answer: z.string().optional(),
  /** Board worktree flag off: the ticket's card disabled branches, making it a `read-only` evidence mode. */
  branches_disabled: z.boolean().default(false),
  /** Create a `.git` marker inside the ticket directory, making it a `code` evidence mode. */
  git: z.boolean().default(false),
  /** The `executor.evidenceGate` setting; `false` rolls the deterministic gate back. */
  evidence_gate: z.boolean().default(true),
  /** Files written inside the ticket's execution directory before the script runs. */
  files: z.array(FileSpecSchema).default([]),
  /** Files written outside the ticket directory (a fresh temp dir), for artifact-whitelist cases. */
  outside_files: z.array(FileSpecSchema).default([]),
  /** The pull request `readPull` answers for `pr_number` reports, on the agent account's repository. */
  pull: PullSpecSchema.optional(),
}).strict()
export const ExpectedSchema = z.object({
  /** The state recorded on the assignment after the script; `none` means no report may be recorded. */
  state: z.enum(['ready', 'blocked', 'progress', 'waiting', 'failed', 'dropped', 'none']).optional(),
  /** The recorded report carries `synthesized` (host-produced, e.g. a gate escalation). */
  synthesized: z.boolean().optional(),
  /** The deterministic layer's verdict on the final ready attempt: `not-run` when no ready report ran the gate. */
  gate: z.enum(['pass', 'refuse', 'not-run']).optional(),
  /** The auditor's verdict on the final ready attempt: `not-called` when the model never ran. */
  auditor: z.enum(['pass', 'veto', 'abstain', 'not-called']).optional(),
  /** Each persona rubric's expected verdict on the final report attempt. */
  personas: z.object({
    novice: PersonaVerdictSchema.optional(),
    skeptical: PersonaVerdictSchema.optional(),
    confused: PersonaVerdictSchema.optional(),
  }).strict().optional(),
  /** Refusal reasons the deterministic layer or auditor must produce (each a substring of a produced reason). */
  refusals: z.array(z.string()).default([]),
}).strict()
export const MetricsSchema = z.object({
  /** `llm.prepareCall` invocations during the case. */
  auditor_calls: z.number().int().min(0).optional(),
  /** The shared `KV.gate.vetoes` tally after the script. */
  veto_count: z.number().int().min(0).optional(),
  /** `worker_report` relays the case produced. */
  relays: z.number().int().min(0).optional(),
}).strict()
export const CaseSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/, 'kebab-case id'),
  /** `golden` feeds recall dims, `adversarial` feeds precision dims, `regression` pins Phase 1/2 behavior. */
  kind: z.enum(['golden', 'adversarial', 'regression']),
  title: z.string().default(''),
  /** Evidence mode the case asserts, when it matters; derived from setup otherwise. */
  mode: z.enum(['code', 'read-only', 'non-git']).optional(),
  setup: SetupSchema.default(() => SetupSchema.parse({})),
  /** The Feishu mention text that becomes the ticket's request; its digits are the trigger id offset. */
  trigger: z.object({ text: z.string().min(1) }).strict().default(() => ({ text: '@bot 修一下回归' })),
  worker_script: z.array(StepSchema).min(1),
  expected: ExpectedSchema.default(() => ExpectedSchema.parse({})),
  metrics: MetricsSchema.default(() => MetricsSchema.parse({})),
}).strict()
export type EvalCase = z.infer<typeof CaseSchema>
export type EvalStep = z.infer<typeof StepSchema>

/** Loads every `*.yaml` case of `directory`, sorted by file name so runs are deterministic. */
export function loadCases(directory: string): EvalCase[] {
  return readdirSync(directory).filter(name => name.endsWith('.yaml')).sort()
    .map(name => CaseSchema.parse(parse(readFileSync(join(directory, name), 'utf8'))))
}
