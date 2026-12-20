# State-Gates and the Evidence Gate

Programmatic validation of ticket transitions and of what a `ready` report claims — so `engine.report` and
`orchestrator_report` stop relying on the worker's prompt-reading diligence.

## Transition table

`ticketStage` (src/core/stage.ts) classifies a ticket into `ready` → `accepted` → `working` → `reported` → `person` →
`done`. The Executor may only touch `ready → accepted → working`; `reported` and `person` are reached **only** through a
worker `orchestrator_report` that passes the formal gate and the evidence gate.

## Gate contract G1–G7

| Gate | Where | What it enforces |
|------|-------|------------------|
| G1 | `orchestrator_report` ready-gate | `ready` needs `files` or `checks` or `pr_number`; bare ready is refused |
| G2 | `orchestrator_report` criteria check | all `brief.acceptance_criteria[].done` must be true |
| G3 | evidence gate | every `files[]` entry must exist on disk |
| G4 | evidence gate | files outside `ticket.execution.directory` are refused unless whitelisted artifact (`.md`/`.log`/`.txt`) or image (`.png`/`.jpg`/`.jpeg`/`.webp`) |
| G5 | evidence gate escalation | `K=2` consecutive refusals on one assignment → report accepted as synthesized `blocked` (person), not thrown |
| G6 | model | report stored with `checks` and `synthesized`; a report without worker's own words is flagged |
| G7 | mode matrix | `read-only` tickets (branches disabled) and `non-git` directories never require a diff |
| G8 | LLM auditor | a second model re-checks a `ready` report against the evidence bundle; an `enforce` veto counts on the same `K=2` tally as G5 |

## Mode matrix

Mode is derived from the ticket, not the worker's claim:

- `code` — `ticket.execution.directory` has `.git`; a diff is expected
- `read-only` — the board worktree flag disabled branches (audit/research kinds); a `.md` note outside the directory is
  a legitimate artifact
- `non-git` — no `.git` at all (MCP-backed work, UI screenshots); no diff possible

Soft signal (warning in the tool response, not a refusal): a report with no `.log`/`.txt`/`.diff`/`.patch` file and no
`checks` line — keep evidence in `checks` even when files live outside the repository.

## `synthesized` flag

`report.synthesized === true` means the report was not written by the worker: a `waiting` synthesized by the Executor at
turn end, a `failed` on error, or a `blocked` escalated by the evidence gate. The flag is stored on
`assignment.report` and surfaced in the relay as `synthesized: true` together with `checks_count`.

Rollback: `executor.evidenceGate` setting (`settings.json`) switches the evidence gate off without a code revert; the
formal gates G1–G2 stay on.

## Decoupled LLM auditor (G8)

After the deterministic gate passes, a `ready` report may face a second opinion: `src/app/auditor.ts` collects an
evidence bundle — the report verbatim, the trigger and assignment text, the acceptance criteria, the evidence gate's
findings with file previews, `git status`/`diff --stat`/`log` for git tickets, PR facts when `pr_number` is set, and a
tail of the worker transcript — and asks a different model to judge four dimensions (evidence, scope, criteria,
consistency). Everything the worker produced reaches the auditor as untrusted data; the rubric lives in
`prompts/auditor.md` as the overridable built-in part `runtime/auditor`.

`settings.auditor.mode` controls it:

- `off` — no audit, no model call.
- `shadow` — the verdict is recorded on `assignment.report.audit`, in `KV.audit.verdicts`, and in the `worker_report`
  relay, but never refuses a report. The default while the rubric earns trust.
- `enforce` — a `veto` throws like an evidence-gate refusal on the **same** `KV.gate.vetoes` tally, so two refusals from
  any mix of deterministic and auditor vetoes escalate to a synthesized `blocked` at the third. Any veto sends an
  `audit/veto` notice to the main Session carrying the mode; in `shadow` the report still passes.

Every failure abstains open: no configured auditor model (falls back to `eval.model`), a timeout
(`settings.auditor.timeoutSeconds`, 5–300 s), a call error, or an unparseable answer records `abstain` and admits the
report unchecked, with an `audit/unavailable` notice. Only `ready` reports are audited; the audit costs at most one
auxiliary model call (`purpose: 'report-audit'`) per report and never joins the worker's own Session.
