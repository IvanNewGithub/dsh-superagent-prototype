/** Clef System One classifier client and the admission gate it drives before LLM evaluation. */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'yaml'
import type { ClefConfig } from '../policy.ts'

export type { ClefConfig }

/** Fallback reader for `~/.dsh/.credentials.yaml` when the host scope does not inject `credentials`. */
export async function readDshCredential(name: string, file = join(homedir(), '.dsh', '.credentials.yaml')): Promise<string | undefined> {
  if (!name) return undefined
  try {
    const doc: unknown = parse(await readFile(file, 'utf8'))
    if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) return undefined
    const root = doc as Record<string, unknown>
    const refs = root.refs
    if (typeof refs === 'object' && refs !== null && !Array.isArray(refs) && Object.hasOwn(refs, name)) {
      const value = (refs as Record<string, unknown>)[name]
      return typeof value === 'string' && value.length > 0 ? value : undefined
    }
    if (name !== 'version' && name !== 'refs' && name !== 'records' && Object.hasOwn(root, name)) {
      const value = root[name]
      return typeof value === 'string' && value.length > 0 ? value : undefined
    }
    return undefined
  } catch { return undefined }
}

type ChoiceQuestion = { type: 'choice'; criteria: Record<string, string> }
type ScoreQuestion = { type: 'score'; criteria: string[] }
type NoulQuestion = { type: 'noul'; instructions: string }
export type ClefQuestion = ChoiceQuestion | ScoreQuestion | NoulQuestion
export interface ClefAnswer {
  type: string
  choice?: string
  confidence?: number
  probabilities?: Record<string, number>
  score?: number
  legend?: Record<string, string>
  noul?: number
}

/**
 * Ask `questions` against `state` in parallel and return answers by question id. The endpoint accepts a `questions` map
 * but stalls on more than one entry, so each question goes in its own request. Throws on the first failed question.
 */
export async function clefAsk(config: ClefConfig, apiKey: string, state: string, questions: Record<string, ClefQuestion>): Promise<Record<string, ClefAnswer>> {
  const entries = await Promise.all(Object.entries(questions).map(async ([id, question]) => {
    const response = await fetch(config.url, { method: 'POST', signal: AbortSignal.timeout(config.timeoutMs),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model: config.model, state, questions: { [id]: question } }) })
    if (!response.ok) throw new Error(`clef HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`)
    const data = await response.json() as { answers?: Record<string, ClefAnswer> }
    const answer = data.answers?.[id]
    if (!answer) throw new Error(`clef answer for ${id} missing`)
    return [id, answer] as const
  }))
  return Object.fromEntries(entries)
}

/** The admission classification criteria every candidate's text is judged against. */
export const KIND_CRITERIA: Record<string, string> = {
  task: 'a real work request: create, change, fix, build, investigate, or operate on something',
  question: 'a question to the agent or a status report, with no work requested',
  junk: 'noise: small talk, a duplicate, a test message, or anything that is not a real request',
}

/** Pick a project for a task: workspace titles plus `none`. */
export function projectQuestion(workspaces: { title: string; path: string }[]): ChoiceQuestion | undefined {
  const criteria: Record<string, string> = {}
  for (const workspace of workspaces.slice(0, 24)) criteria[workspace.title] = `the ${workspace.title} project at ${workspace.path}`
  if (!Object.keys(criteria).length) return undefined
  criteria.none = 'no listed project fits, or the task does not name a project'
  return { type: 'choice', criteria }
}

/** Classifier models (`clef`, `jev-*`) answer System One questions and cannot run a worker Session. */
const CLASSIFIER = /(?:^|\/|[-_])(clef|jev)(?:[-_.]|$)/i

/** Pick a worker model route for a task: `default` plus flattened `provider/model` routes from the catalog. */
export function modelQuestion(routes: string[]): ChoiceQuestion | undefined {
  const criteria: Record<string, string> = { default: 'the configured default worker model' }
  for (const route of routes.filter(route => !CLASSIFIER.test(route)).slice(0, 10)) criteria[route] = `the ${route} model`
  return Object.keys(criteria).length > 1 ? { type: 'choice', criteria } : undefined
}
