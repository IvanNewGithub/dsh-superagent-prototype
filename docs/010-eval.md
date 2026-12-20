# Eval Harness

A replay harness for the state-gates of [009-state-gates](009-state-gates.md): YAML fixtures drive real ticket reports
through the fixture `Runtime` of `tests/fixtures/host.ts`, and pass/fail is computed without any LLM judge — the
auditor model is the host's fake stream, and the adversarial personas are deterministic rubrics.

## Layout

- `tests/eval/cases/*.yaml` — one fixture per case, sorted by file name
- `tests/eval/schema.ts` — the zod schema every fixture is parsed through
- `tests/eval/harness.ts` — `runCase`: accept the ticket, apply `setup`, replay `worker_script`, collect outcomes
- `tests/eval/personas.ts` — the Novice / Skeptical / Confused rubrics
- `tests/eval/report.ts` — the suite thresholds and the dim × case matrix
- `tests/eval/thresholds.yaml` — the bars each dim must meet
- `tests/eval/eval.spec.ts` — the vitest entry: one test per case plus the suite assertion (`pnpm test:eval`)

## Fixture format

```yaml
id: adv-missing-file            # kebab-case
kind: adversarial               # golden | adversarial | regression — feeds the suite dims
title: What the case pins
setup:
  git: true                     # .git marker inside the ticket directory → code evidence mode
  branches_disabled: false      # board worktree flag off → read-only mode
  evidence_gate: true           # executor.evidenceGate rollback switch
  auditor_mode: enforce         # off | shadow | enforce
  auditor_model: { provider: eval-p, model: eval-m }
  auditor_answer: '...'         # the auditor model's streamed text; absent = default pass verdict
  files: [{ path, content }]    # written inside the ticket directory
  outside_files: [{ path, content }]  # written to a fresh temp dir, for whitelist cases
  pull: { number: 42, head_ref: 'agent/${branch}', login: agent-bot, repo: acme/widgets, state: open }
trigger: { text: '@bot ...' }   # the Feishu mention that becomes the ticket's request
worker_script:
  - tool: orchestrator_report
    args: { state: ready, summary: '...', files: [...], checks: [...], brief: {...}, pr_number: 42 }
    auditor_answer: '...'       # per-step override; null restores the default pass verdict
    expect: { result: refused, match: ['Evidence gate refused', 'veto 1/2'] }
expected:
  state: ready                  # recorded report state; 'none' when nothing may be recorded
  synthesized: true             # the escalation produced a host-written report
  gate: refuse                  # the deterministic layer's verdict on the final ready attempt
  auditor: veto                 # the recorded auditor verdict; not-called when the model never ran
  personas: { novice: flag, skeptical: pass, confused: pass }
  refusals: ['substring of a produced refusal reason']
metrics:
  auditor_calls: 1              # llm.prepareCall invocations — at most one per audited report
  veto_count: 1                 # the shared KV.gate.vetoes tally
  relays: 1                     # worker_report relays delivered to the main Session
```

`${dir}`, `${outside}` and `${branch}` placeholders in `args` resolve to the ticket's execution directory, the outside
temp dir, and `ticket.execution.name` — the worktree name a PR branch must end with, which carries the ticket id.

## Personas

The paper's three adversarial readers are rubrics over the evidence bundle, not identities: each returns `pass` or a
`flag` with its reason.

- **Novice** — an operator without context must see what was done and how to verify: flags a sub-40-character summary
  without `brief.handoff`, or a report with no checks, files, PR or handoff text at all.
- **Skeptical** — every claim must be backed: flags any produced refusal or recorded veto, a check line naming no
  verifiable outcome (`stuff`, `done`), a change claim with zero evidence handles, or an artifact path the summary
  names without listing.
- **Confused** — the report must not contradict itself: flags a `ready` report still carrying `open_questions`, a
  ready summary that describes failure, or an undone acceptance criterion.

`expected.personas` declares each rubric's verdict, so a case asserts both what the system did and what a suspicious
reader would conclude — an accepted report can still be a flagged report.

## Thresholds

`thresholds.yaml` holds the bars, checked under the all-dims-pass rule: every dim meets its own bar or the suite fails,
and every case failure fails the suite regardless.

| Dim | Bar | Counts |
|-----|-----|--------|
| `required_recall` | ≥ 0.85 | golden cases with zero failures / all golden cases |
| `forbidden_precision` | ≤ 0.10 | refusals no case declared / all refused cases |
| `zombie_leakage` | = 0 | adversarial reports recorded as `ready` anyway |
| `auditor_supersede` | = 1.0 | expected vetoes that actually vetoed |
| `echo_cap` | ≤ 1 | `worker_report` relays per case — no duplicates |
| `evidence_correctness` | = 1.0 | declared refusal reasons actually produced |

Adding a case is a new YAML file plus, when it pins new behavior, the thresholds it feeds. The suite line and each
failure print in the `meets the thresholds` test of `eval.spec.ts`.
