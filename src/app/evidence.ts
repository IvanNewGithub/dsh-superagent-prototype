/**
 * Deterministic evidence gate for a worker's `ready` report (docs/009): checks that reported files exist and stay inside
 * the ticket's execution directory, with a whitelist for read-only artifacts, before the report is recorded.
 */
import { existsSync } from 'node:fs'
import { extname, isAbsolute, join, resolve, sep } from 'node:path'

/**
 * Read-only artifact extensions a report may legitimately point at outside its ticket directory: audit notes, RFCs and
 * logs produced by research or read-only tickets (docs/009, RFC risk R2). Anything else outside the directory is refused.
 */
const OUTSIDE_ARTIFACTS = new Set(['.md', '.log', '.txt'])
/** Image extensions the board mirrors as attachments; UI tickets keep before/after screenshots outside the repository. */
const OUTSIDE_IMAGES = new Set(['.png', '.jpg', '.jpeg', '.webp'])
/** Extensions that count as a verification log for the soft warning when a report names neither one nor `checks`. */
const LOG_ARTIFACTS = new Set(['.log', '.txt', '.diff', '.patch'])

/**
 * The ticket's evidence class (docs/009): `code` tickets work a git checkout, `read-only` ones must not produce a diff
 * (branches/PRs are disabled on their card), and `non-git` ones have no `.git` at all, so no diff can be required of them.
 */
export type EvidenceMode = 'code' | 'read-only' | 'non-git'

export interface EvidenceFile { /** The path as the worker reported it. */ input: string; /** The resolved absolute path verified. */ path: string; /** It lies outside the ticket directory. */ outside: boolean }
export interface EvidenceResult { mode: EvidenceMode; refusals: string[]; warnings: string[]; files: EvidenceFile[] }

/** The evidence mode of a ticket's directory: `read-only` when its card disabled branches, `code` on a git checkout, else `non-git`. */
export function evidenceMode(directory: string | undefined, branchesDisabled: boolean, stat: (path: string) => boolean = existsSync): EvidenceMode {
  if (branchesDisabled) return 'read-only'
  return directory && stat(join(directory, '.git')) ? 'code' : 'non-git'
}

const outside = (resolved: string, directory: string | undefined): boolean =>
  !directory || !(resolved === directory || resolved.startsWith(directory.endsWith(sep) ? directory : `${directory}${sep}`))

/**
 * Checks a `ready` report's declared evidence before it is recorded. Every listed file must exist; relative paths resolve
 * against the ticket's execution directory, and paths outside it are allowed only for whitelisted read-only artifacts and
 * images (a warning, not a refusal). A report without a verification log file and without `checks` earns a warning, not a
 * refusal. Refusals are deterministic and explainable: the worker reads them and fixes the report in the same turn.
 *
 * No git state is inspected: `read-only` and `non-git` tickets legitimately have no diff (docs/009 mode matrix).
 */
export function evidenceGate(input: { files?: readonly string[]; checks?: readonly string[]; directory?: string; branchesDisabled?: boolean },
  stat: (path: string) => boolean = existsSync): EvidenceResult {
  const { files = [], checks = [], directory, branchesDisabled = false } = input
  const mode = evidenceMode(directory, branchesDisabled, stat)
  const refusals: string[] = [], warnings: string[] = []
  const verified: EvidenceFile[] = []
  for (const file of files) {
    if (!isAbsolute(file) && !directory) {
      warnings.push(`cannot verify relative evidence file without a ticket directory: ${file}`)
      continue
    }
    const resolved = isAbsolute(file) ? resolve(file) : resolve(directory!, file)
    if (!stat(resolved)) {
      refusals.push(`evidence file not found: ${file}`)
      continue
    }
    const out = outside(resolved, directory ? resolve(directory) : undefined)
    if (out && !OUTSIDE_ARTIFACTS.has(extname(resolved).toLowerCase()) && !OUTSIDE_IMAGES.has(extname(resolved).toLowerCase())) {
      refusals.push(`evidence file outside ticket directory: ${file}`)
      continue
    }
    if (out) warnings.push(`evidence file outside ticket directory (allowed artifact): ${file}`)
    verified.push({ input: file, path: resolved, outside: out })
  }
  if (!checks.length && !verified.some(file => LOG_ARTIFACTS.has(extname(file.path).toLowerCase()))) {
    warnings.push('no verification log (.log/.txt/.diff/.patch) among files and no checks; keep a test or build log in files')
  }
  return { mode, refusals, warnings, files: verified }
}
