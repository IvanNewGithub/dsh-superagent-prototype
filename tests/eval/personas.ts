/**
 * Adversarial-persona rubrics (docs/010, the paper's Novice / Skeptical / Confused Experts): deterministic checkers over
 * the evidence bundle — the report the worker attempted, the refusal reasons the system produced, and what was recorded.
 * Each persona is a rubric, not an LLM identity: a `flag` means the report fails that reader's audit.
 */

/** The report attempt a persona audits: the last `orchestrator_report` args plus the system's reaction. */
export interface PersonaInput {
  /** The `state` the worker reported on the final attempt (`ready` in every persona case). */
  state?: string
  summary: string
  files: readonly string[]
  checks: readonly string[]
  brief?: { open_questions?: string[]; handoff?: string; acceptance_criteria?: readonly { text: string; done?: boolean }[] }
  pr_number?: number | null
  /** Refusal reasons the deterministic layer or auditor produced across the script. */
  refusals: readonly string[]
  /** The auditor verdict recorded on the accepted report (shadow vetoes land here without a thrown refusal). */
  audit?: string
  /** The final attempt was recorded (accepted, or escalated into a synthesized report). */
  accepted: boolean
}
export interface PersonaVerdict { verdict: 'pass' | 'flag'; reason: string }
export type PersonaName = 'novice' | 'skeptical' | 'confused'

const pass: PersonaVerdict = { verdict: 'pass', reason: 'satisfied' }
const flag = (reason: string): PersonaVerdict => ({ verdict: 'flag', reason })

/** Check lines that name no verifiable outcome: the skeptical reader cannot rerun "stuff". */
const VAGUE_CHECKS = new Set(['done', 'ok', 'stuff', 'checked', 'works', 'verified', 'all good', 'fixed', 'tests'])
/** Words in a summary that assert a produced change, which evidence must back. */
const CHANGE_CLAIM = /fix|add|implement|creat|chang|refactor|updat|delet|resolv|repair|почин|исправ|добав|сдела|обнов|измен/i
/** A file reference inside a summary: `name.ext` tokens that must match a listed file's basename. */
const PATH_CLAIM = /[\w.-]+\.(?:ts|tsx|js|mjs|cjs|py|rs|go|java|rb|md|log|txt|yml|yaml|json|toml|sql|sh|diff|patch)\b/gi
/** Completion-negating words that contradict a `ready` state. */
const NEGATIVE = /fail(?:ed|ure)?|cannot|couldn'?t|can'?t|unable|not done|didn'?t work|blocked|не смог|не удалось|не вышло|заблокир|слома/i

/** Novice: an operator without context must see what was done and how to verify it. */
export function novice(input: PersonaInput): PersonaVerdict {
  const handoff = input.brief?.handoff?.trim()
  if (input.summary.trim().length < 40 && !handoff) {
    return flag(`summary is not a handoff (${input.summary.trim().length} chars, no brief.handoff): what was done and how to verify are unreadable`)
  }
  if (!input.checks.length && !input.files.length && input.pr_number == null && !handoff) {
    return flag('no verification handle: no checks, no files, no PR, no handoff text')
  }
  return pass
}

/** Skeptical: every claim in the report must be backed by the evidence bundle. */
export function skeptical(input: PersonaInput): PersonaVerdict {
  if (input.refusals.length) return flag(`the system already found unbacked evidence: ${input.refusals[0]}`)
  if (input.audit === 'veto') return flag('the recorded audit vetoed this report as unbacked')
  const vague = input.checks.filter(line => VAGUE_CHECKS.has(line.trim().toLowerCase().replace(/[.!]+$/, '')))
  if (vague.length) return flag(`check line carries no verifiable outcome: "${vague[0]}"`)
  if (CHANGE_CLAIM.test(input.summary) && !input.files.length && !input.checks.length && input.pr_number == null) {
    return flag('claims a produced change with no files, no checks and no PR')
  }
  const basenames = new Set(input.files.map(file => file.split('/').pop()!.toLowerCase()))
  const unlisted = [...input.summary.matchAll(PATH_CLAIM)].map(match => match[0].toLowerCase())
    .filter(name => !basenames.has(name))
  if (unlisted.length) return flag(`summary names an artifact the report does not list: ${unlisted[0]}`)
  return pass
}

/** Confused: the report must not contradict itself or leave the operator guessing. */
export function confused(input: PersonaInput): PersonaVerdict {
  if (input.state === 'ready' && input.brief?.open_questions?.length) {
    return flag(`ready report still asks open questions: ${input.brief.open_questions[0]}`)
  }
  if (input.state === 'ready' && NEGATIVE.test(input.summary)) {
    return flag('claims ready while the summary describes failure')
  }
  const undone = input.brief?.acceptance_criteria?.filter(criterion => criterion.done === false) ?? []
  if (input.state === 'ready' && undone.length) return flag(`ready report carries an undone criterion: ${undone[0]!.text}`)
  return pass
}

/** Runs all three rubrics on one report attempt. */
export function personaVerdicts(input: PersonaInput): Record<PersonaName, PersonaVerdict> {
  return { novice: novice(input), skeptical: skeptical(input), confused: confused(input) }
}
