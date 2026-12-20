/** Executor Session tools for reading ticket context, acknowledging requests, managing threads, handing back out-of-scope triggers, and reporting status. */
import { z } from 'zod'
import { latestAssignment, liveTicket, runningAssignment, type EngineForExecutor, type Ticket } from '../../core/index.ts'
import { IM_WORDS } from '../../infra/text.ts'
import { KV } from '../../kv.ts'
import { claimPull, readPull } from '../../sources/github-pull.ts'
import type { SourceContext } from '../../sources/host.ts'
import type { AuditVerdict, ReportAuditor } from '../auditor.ts'
import { evidenceGate, type EvidenceResult } from '../evidence.ts'
import { readResource, type ResourceHost } from '../resources.ts'
import type { Store } from '../store.ts'
import { reportRelay, threadFollowedNotice } from '../notices.ts'
import type { Sessions } from '../sessions.ts'
import { AcknowledgementSchema, readTool, tool, type Tool } from './tool.ts'

export interface ExecutorToolsHost {
  readonly engine: Pick<EngineForExecutor, 'report' | 'reply' | 'markUnrelated' | 'handback' | 'followForContext'>
  readonly store: Pick<Store, 'tickets' | 'replyStatus' | 'atomic' | 'get' | 'set' | 'settings'>
  readonly sessions: Pick<Sessions, 'relay' | 'notify'>
  readonly resources: ResourceHost
  /** GitHub Source context whose pull-request rules govern claiming a reported PR. */
  readonly github: SourceContext
  /** The decoupled report auditor (docs/009); when absent or `settings.auditor.mode === 'off'`, `ready` reports are not audited. */
  readonly auditor?: ReportAuditor
  sendReplies(): Promise<void>
}

/** Consecutive evidence-gate refusals allowed before a `ready` report is accepted as a synthesized `blocked` escalation (docs/009). */
const EVIDENCE_VETO_LIMIT = 2

export function executorTools(host: ExecutorToolsHost, ticket: Ticket): Tool[] {
  const ticketId = ticket.id
  return [
    readTool('Read one page of a resource of this ticket that the resource parameter lists. Follow next_offset, and next_resource where a page names one.',
      true, (resource, offset, limit, signal) => readResource(host.resources, resource, offset, limit, ticketId, signal)),
    tool({
      name: 'orchestrator_ack',
      description: 'Acknowledge one original human request before substantial work, as the replies section says; it posts as a reply to that message.',
      schema: z.object({
        trigger_id: z.string(),
        text: AcknowledgementSchema.describe(`At most ${IM_WORDS} words; Markdown is supported.`),
      }).strict(),
      execute: async args => {
        const reply = host.engine.reply({ purpose: 'acknowledgement', ticketId, triggerId: args.trigger_id, text: args.text })
        if (reply.status !== 'sent') await host.sendReplies()
        return { trigger_id: args.trigger_id, acknowledgement: host.store.replyStatus(reply.id)!, reused: reply.reused }
      },
    }),
    tool({
      name: 'orchestrator_thread_unrelated',
      description: 'Stop following an attached thread that is not about this ticket, as the work section says; its own threads cannot be dropped.',
      schema: z.object({
        thread: z.string().min(1).describe('The thread key, which trigger/<id> of one of its messages shows as thread, such as feishu:<chat>:<root> or github:<number>.'),
        reason: z.string().trim().min(1).max(300).describe('One sentence on why the thread is not about this ticket.'),
      }).strict(),
      execute: async args => { host.engine.markUnrelated(ticketId, args.thread, args.reason); return { removed: true, thread: args.thread } },
    }),
    tool({
      name: 'orchestrator_thread_follow',
      description: 'Follow a related thread, such as an Issue or another PR, for context only.',
      schema: z.object({
        thread: z.string().describe('Thread key, such as github:<number>.'),
        reason: z.string().trim().min(1).max(300).describe('How it relates, in one sentence.'),
      }).strict(),
      execute: async args => host.store.atomic(() => {
        const at = args.thread.indexOf(':')
        if (at < 1 || at === args.thread.length - 1) throw new Error('A thread key is <source>:<id>, such as github:<number>')
        const followed = host.engine.followForContext(ticketId, { source: args.thread.slice(0, at), id: args.thread.slice(at + 1) })
        if (followed) host.sessions.notify(...threadFollowedNotice(ticketId, args.thread, args.reason))
        return { followed, thread: args.thread }
      }),
    }),
    tool({
      name: 'orchestrator_trigger_handback',
      description: 'Hand back a message that asks for work beyond this ticket or for another one, for a fresh assessment; once per message. queued is false while another ticket still decides it, and for a message that was never this ticket\'s to decide, such as a bot\'s, which is assessed without it.',
      schema: z.object({
        trigger_id: z.string().min(1),
        reason: z.string().trim().min(1).max(300).describe('One sentence on what it asks for beyond this ticket.'),
      }).strict(),
      execute: async args => ({ trigger_id: args.trigger_id, queued: host.engine.handback(ticketId, args.trigger_id, args.reason) }),
    }),
    tool({
      name: 'orchestrator_report',
      description: 'Report progress, ready, blocked, failed or dropped, as the work and handoff sections say.',
      schema: z.object({
        state: z.enum(['progress', 'ready', 'blocked', 'failed', 'dropped']),
        summary: z.string().min(1),
        files: z.array(z.string()).optional(),
        checks: z.array(z.string().min(1)).optional().describe('Verification lines run before ready, each naming a check and its outcome; ready requires files, checks, or a PR.'),
        human_action: z.string().trim().min(1).max(1000).nullish().describe('One concrete question for a person, also with state=progress; omit to keep the pending one, null to clear it.'),
        question_for_trigger_id: z.string().optional().describe('With human_action: the human message that raised the question, which is asked where that person wrote.'),
        pr_number: z.number().int().positive().nullish().describe(`The ticket's PR: its source PR, or one by ${host.github.deployment.github.login} from a branch named after this ticket (DSH_SUPERAGENT_NAME).`),
        reply_to_trigger_id: z.string().optional().describe('The explicit human question this report answers; never for ordinary progress.'),
        brief: z.object({
          goal: z.string().optional().describe('Clear 1-2 sentence engineering goal.'),
          context: z.string().optional().describe('Key files, context, and constraints.'),
          acceptance_criteria: z.array(z.object({
            id: z.string().optional(),
            text: z.string(),
            done: z.boolean().optional(),
          })).optional().describe('Concrete acceptance criteria with completion status.'),
          decisions: z.array(z.string()).optional().describe('Technical decisions made.'),
          open_questions: z.array(z.string()).optional().describe('Open questions needing clarification.'),
          handoff: z.string().optional().describe('How to verify, where tests ran, demo steps.'),
        }).optional().describe('Living Brief for the task card.'),
      }).strict(),
      execute: async (args, signal) => {
        const current = host.store.tickets.get(ticketId)
        if (!current || !liveTicket(current)) throw new Error('Ticket ended (PR was closed or work finished); do not resume it')
        let state = args.state, summary = args.summary, synthesized = false
        let warnings: string[] = [], vetoCount = 0
        let evidence: EvidenceResult | undefined, audit: AuditVerdict | undefined
        // A gate refusal (deterministic or auditor) throws before anything is recorded; after EVIDENCE_VETO_LIMIT
        // refusals on one assignment's shared tally the report escalates to a synthesized `blocked` (docs/009).
        const refuse = (refusals: string[], source: string): void => {
          const assignment = runningAssignment(current) ?? latestAssignment(current)
          const vetoKey = KV.gate.vetoes(ticketId, assignment?.id ?? '')
          const veto = { count: (host.store.get(vetoKey)?.count ?? 0) + 1, reasons: refusals, at: new Date().toISOString() }
          host.store.set(vetoKey, veto)
          vetoCount = veto.count
          if (veto.count <= EVIDENCE_VETO_LIMIT) {
            throw new Error(`${source} refused the ready report: ${refusals.join('; ')}. `
              + `Fix the report and report again; a further refusal escalates the ticket to blocked (veto ${veto.count}/${EVIDENCE_VETO_LIMIT}).`)
          }
          state = 'blocked'; synthesized = true
          summary = `${source} escalated after ${veto.count} refusals: ${refusals.join('; ')}\n\nOriginal ready summary: ${args.summary}`
        }
        let criteria: { id?: string; text: string; done?: boolean }[] = []
        if (args.state === 'ready') {
          if (!(args.files?.length || args.checks?.length || args.pr_number != null)) {
            throw new Error('A ready report needs evidence: name the checks that verified the work in checks, list produced files in files, or pass pr_number; otherwise report progress')
          }
          criteria = args.brief?.acceptance_criteria
            ? args.brief.acceptance_criteria
            : (latestAssignment(current)?.report?.brief?.acceptanceCriteria ?? [])
          if (criteria.some(c => !c.done)) {
            throw new Error('Cannot report ready with uncompleted acceptance criteria. Mark all criteria as done or resolve remaining items.')
          }
          // Deterministic evidence gate (docs/009): the declared files must exist and belong to this ticket's directory.
          if (host.store.settings().executor.evidenceGate) {
            evidence = evidenceGate({ files: args.files, checks: args.checks, directory: current.execution?.directory,
              branchesDisabled: host.store.get(KV.board.worktree(ticketId)) === '0' })
            warnings = evidence.warnings
            if (evidence.refusals.length) refuse(evidence.refusals, 'Evidence gate')
          }
        }
        const pull = args.pr_number != null ? await readPull(host.github, args.pr_number, signal) : undefined
        // Decoupled LLM auditor (docs/009): a second model re-checks the surviving `ready` report against the evidence
        // bundle before it is recorded. `shadow` only records the verdict; `enforce` vetoes share the gate tally, and
        // every failure (no model, timeout, unparseable answer) abstains open. `dropped` stays un-audited.
        if (state === 'ready' && host.auditor && host.store.settings().auditor.mode !== 'off') {
          evidence ??= evidenceGate({ files: args.files, checks: args.checks, directory: current.execution?.directory,
            branchesDisabled: host.store.get(KV.board.worktree(ticketId)) === '0' })
          audit = await host.auditor.review({ ticket: current,
            report: { summary: args.summary, files: args.files, checks: args.checks, brief: args.brief, pr_number: args.pr_number ?? undefined },
            evidence, pull, criteria, signal })
          if (audit.verdict === 'veto' && audit.mode === 'enforce') {
            const failed = audit.dims ? Object.entries(audit.dims).filter(([, dim]) => dim.result === 'fail').map(([name]) => name).join(', ') : ''
            refuse([`${audit.reason}${failed ? ` (failed dimensions: ${failed})` : ''}`], 'Auditor')
          }
        }
        // Claim the PR, record the report, and queue the relay atomically so a rejected PR claim or invalid report leaves no partial state, and a recorded report always reaches the main Session.
        return host.store.atomic(() => {
          const refused = pull && claimPull(host.github, ticketId, pull)
          if (refused) throw new Error(refused)
          const brief = args.brief ? {
            ...(args.brief.goal !== undefined ? { goal: args.brief.goal } : {}),
            ...(args.brief.context !== undefined ? { context: args.brief.context } : {}),
            ...(args.brief.acceptance_criteria !== undefined ? {
              acceptanceCriteria: args.brief.acceptance_criteria.map((c, i) => ({
                id: c.id || `crit-${i + 1}`,
                text: c.text,
                done: Boolean(c.done),
              })),
            } : {}),
            ...(args.brief.decisions !== undefined ? { decisions: args.brief.decisions } : {}),
            ...(args.brief.open_questions !== undefined ? { openQuestions: args.brief.open_questions } : {}),
            ...(args.brief.handoff !== undefined ? { handoff: args.brief.handoff } : {}),
          } : undefined
          const report = { state, summary, ...(args.files?.length ? { files: args.files } : {}),
            ...(args.checks?.length ? { checks: args.checks } : {}),
            ...(synthesized ? { synthesized: true as const } : {}),
            ...(audit ? { audit: { verdict: audit.verdict, mode: audit.mode, reason: audit.reason } } : {}),
            ...(args.human_action !== undefined ? { question: args.human_action } : {}),
            ...(args.question_for_trigger_id ? { askedBy: args.question_for_trigger_id } : {}),
            ...(args.reply_to_trigger_id ? { answers: args.reply_to_trigger_id } : {}),
            ...(brief ? { brief } : {}) }
          const updated = host.engine.report(ticketId, report)
          const relay = reportRelay(updated, report)
          if (relay) host.sessions.relay(relay.id, relay.text)
          const notification = relay ? 'orchestrator' : 'internal_only'
          return { reported: true, notification, ...(warnings.length ? { warnings } : {}),
            ...(audit ? { audit: { verdict: audit.verdict, mode: audit.mode, reason: audit.reason } } : {}),
            ...(synthesized ? { escalated: 'blocked', veto_count: vetoCount } : {}),
            ...(updated.attention ? { attention: updated.attention } : {}) }
        })
      },
    }),
  ]
}
