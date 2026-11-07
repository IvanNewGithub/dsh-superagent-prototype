/** Mirrors ticket lifecycle onto the shared dsh-kanban board through that plugin's tools when it is installed. */
import { copyFile, mkdir } from 'node:fs/promises'
import { basename, extname, isAbsolute, join, resolve } from 'node:path'
import { key, latestReport, ticketStage, type Ticket } from '../core/index.ts'
import { KV, type Key } from '../kv.ts'
import type { Store } from './store.ts'

/** The dedicated workspace holding the shared board; the orchestrator prompt passes the same path as `workspace`. */
export const BOARD_WORKSPACE = '/Users/ivannazarov/Kanban'
/** Image extensions a card's Images section accepts; other reported files are listed, not attached. */
const IMAGE = new Set(['.png', '.jpg', '.jpeg', '.webp'])
/** Board-workspace directory mirrored image attachments are copied into, since kanban_add_image requires workspace-relative paths. */
const ASSETS = '.dsh-assets'

interface BoardCard { id: string; columnId: string; title: string; label?: string | null; project?: string | null; model?: string | null;
  recurrence?: { enabled?: boolean; runCount?: number } | null }
interface BoardView {
  columns?: { id: string; title: string }[]
  labels?: { name: string }[]
  cards?: BoardCard[]
}
interface BoardTool {
  execute(args: Record<string, unknown>, exec: { agent?: unknown }): Promise<{ ok?: boolean; cardId?: string; board?: BoardView }>
}
/** The slice of the DSH `tools` service the mirror uses; absent when dsh-kanban is not installed. */
export interface BoardTools { get(name: string): BoardTool | undefined }
/** The Store members the mirror reads and writes. */
export interface BoardStore {
  tickets: Pick<Store['tickets'], 'get' | 'save' | 'list' | 'open' | 'active'>
  triggers: Pick<Store['triggers'], 'get'>
  settings(): { sources: Record<string, { enabled: boolean; config: Record<string, unknown> }>
    executor?: { model?: { provider: string; model: string } | null } }
  get: Store['get']
  set: Store['set']
  delete: Store['delete']
  keys: Store['keys']
}

/** Calls one kanban tool against the shared board workspace; undefined when dsh-kanban is not installed. */
export function boardCall(tools: BoardTools | undefined, name: string, args: Record<string, unknown>) {
  return tools?.get(name)?.execute({ workspace: BOARD_WORKSPACE, ...args }, { agent: undefined })
}

const COLUMN: Record<ReturnType<typeof ticketStage>['stage'], string> = {
  person: 'Review', working: 'In Progress', idle: 'In Progress', ended: 'Done' }

/**
 * Mirrors every persisted ticket change onto the shared kanban board: one card per ticket, keyed by a `[T-<key>]` tag in its
 * title, moved across the stage columns as the ticket's stage changes and labeled with its project. Syncs are queued and
 * coalesced, run off the save path, and degrade to a no-op when dsh-kanban's tools are not installed.
 */
export class BoardMirror {
  private readonly pending = new Set<string>()
  private queue: Promise<void> = Promise.resolve()
  /** The tools service is resolved lazily so a kanban plugin loaded after this runtime still works. */
  constructor(private readonly tools: () => BoardTools | undefined, private readonly store: BoardStore,
    private readonly warn: (error: unknown) => void, private readonly workspace = BOARD_WORKSPACE) {}

  /** Wraps `tickets.save` so every persisted ticket change queues an idempotent board sync. */
  attach(store: BoardStore) {
    const save = store.tickets.save.bind(store.tickets)
    store.tickets.save = ticket => { save(ticket); this.sync(ticket.id) }
  }

  /** Queues a sync of the ticket's latest stored state; saves in flight coalesce. */
  sync(ticketId: string): Promise<void> {
    if (!this.tools()?.get('kanban_get')) return Promise.resolve()
    this.pending.add(ticketId)
    return this.queue = this.queue.then(() => this.drain()).catch(error => this.warn(error))
  }

  /** Re-syncs every ticket, e.g. to catch up transitions and formatting missed while the runtime was down. */
  syncAll() { for (const ticket of this.store.tickets.list()) this.sync(ticket.id) }

  private async drain() {
    const ids = [...this.pending]
    this.pending.clear()
    for (const id of ids) {
      const ticket = this.store.tickets.get(id)
      if (ticket) await this.mirror(ticket)
    }
  }

  private call(name: string, args: Record<string, unknown>) {
    return boardCall(this.tools(), name, { workspace: this.workspace, ...args })
  }

  private projectOf(ticket: Ticket): string | undefined {
    const directory = ticket.execution?.directory
    // A generated worktree name is not a project; an explicit directory the trigger chose is.
    if (directory && basename(directory) !== ticket.execution?.name) return basename(directory)
    const source = this.store.triggers.get(ticket.origin.triggerId)?.source
    if (source !== 'github') return source
    const repository = (this.store.settings().sources as Record<string, { config?: { repository?: string } }>)
      .github?.config?.repository
    return repository?.split('/').pop()
  }

  /** The identifying text a mirrored card gets: the ticket, its worker Session, and the workspace directory once known. */
  private link(ticket: Ticket): string {
    const directory = ticket.execution?.directory
    return `ticket: ${ticket.id} · session: worker-${ticket.id}` + (directory ? ` · dir: ${directory}` : '')
  }

  /** The directory field a card's Project select shows: only an explicit directory, never a generated worktree name. */
  private projectPath(ticket: Ticket): string | undefined {
    const directory = ticket.execution?.directory
    return directory && basename(directory) !== ticket.execution?.name ? directory : undefined
  }

  /** The model the ticket's worker runs, as the card's `provider/model` field: its override, else the configured default. */
  private modelOf(ticket: Ticket): string | undefined {
    const override = this.store.triggers.get(ticket.origin.triggerId)?.meta?.model
    if (typeof override === 'string' && override.trim()) return override.trim()
    const model = this.store.settings().executor?.model
    return model ? `${model.provider}/${model.model}` : undefined
  }

  /** Comments the ticket's milestones on its card once each: the latest worker report with its files, then its ending outcome. */
  private async note(ticket: Ticket, cardId: string) {
    let seen = this.store.get(KV.board.note(ticket.id)) ?? ''
    const report = latestReport(ticket)
    if (report && !seen.includes(`report:${report.at}`)) {
      const files = (report.files ?? [])
        .map(file => isAbsolute(file) ? file : ticket.execution?.directory ? resolve(ticket.execution.directory, file) : file)
      const listing = files.length ? `\n\n**Files:**\n${files.map(file => `- \`${file}\``).join('\n')}` : ''
      await this.call('kanban_add_comment', { id: cardId, content: `${report.state}: ${report.summary}${listing}`.slice(0, 1900) })
      await this.attachImages(cardId, files)
      seen = `${seen}|report:${report.at}`
      this.store.set(KV.board.note(ticket.id), seen)
    }
    if (ticket.ended && !seen.includes('ended:')) {
      await this.call('kanban_add_comment', { id: cardId, content: `${ticket.ended.outcome}${ticket.ended.reason ? ` — ${ticket.ended.reason}` : ''}` })
      this.store.set(KV.board.note(ticket.id), `${seen}|ended:${ticket.ended.at}`)
    }
  }

  /** Attaches a report's image files to its card: copied under the board workspace, which the image tool requires. */
  private async attachImages(cardId: string, files: string[]) {
    const images = files.filter(file => IMAGE.has(extname(file).toLowerCase())).slice(0, 10)
    for (const file of images) {
      const target = join(ASSETS, `${cardId}-${basename(file)}`)
      try {
        await mkdir(join(this.workspace, ASSETS), { recursive: true })
        await copyFile(file, join(this.workspace, target))
        await this.call('kanban_add_image', { id: cardId, source: { kind: 'workspace_file', path: target } })
      }
      catch (error) { this.warn(error) }
    }
  }

  /** The board card a kanban-board Trigger came from; tickets from other sources have none. */
  private originCard(ticket: Ticket): string | undefined {
    const cardId = this.store.triggers.get(ticket.origin.triggerId)?.meta?.cardId
    return typeof cardId === 'string' ? cardId : undefined
  }

  /** The recurring run a ticket works: its origin Trigger's run number, or 0 for the card's first cycle. */
  private runOf(ticket: Ticket): number {
    const run = this.store.triggers.get(ticket.origin.triggerId)?.meta?.run
    return typeof run === 'number' ? run : 0
  }

  private async mirror(ticket: Ticket) {
    const view = (await this.call('kanban_get', {}))?.board
    if (!view?.columns?.length) return
    const tag = `[T-${key(ticket.id).slice(0, 10)}]`
    const title = `${ticket.title} ${tag}`
    const label = this.projectOf(ticket)
    const project = this.projectPath(ticket)
    const model = this.modelOf(ticket)
    const linked = this.store.get(KV.board.card(ticket.id))
    const card = view.cards?.find(card => card.id === linked)
      ?? view.cards?.find(card => card.id === this.originCard(ticket))
      ?? view.cards?.find(card => card.title.includes(tag))
    // A card no longer carrying this ticket's tag has left its ownership: another ticket's tag means it was
    // adopted, and a card sitting in the inbox means a new cycle started — an ended ticket's always, and a
    // recurring card's while its earlier ticket is still live until the re-run trigger supersedes it, which
    // the ticket's older run number marks. Release the link instead of dragging the card back to its column.
    if (card && !card.title.includes(tag)) {
      const foreignTicket = /\[T-[0-9a-f]{6,}\]/i.test(card.title)
      const staleRun = !!card.recurrence?.enabled && (card.recurrence.runCount ?? 0) > this.runOf(ticket)
      const requeued = card.columnId === view.columns[0]?.id && (!!ticket.ended || staleRun)
      if (foreignTicket || requeued) {
        if (linked === card.id) this.store.delete(KV.board.card(ticket.id))
        return
      }
    }
    // A recurring card's run counts as done once its ticket went idle, report or not: between scheduled
    // runs the card rests in the completion column, which is also where the board's own tick expects it.
    const idleDone = ticketStage(ticket).stage === 'idle' && !!card?.recurrence?.enabled
    const columnId = view.columns.find(column => column.title === COLUMN[idleDone ? 'ended' : ticketStage(ticket).stage])?.id
    // The label must exist before any card call references it, whether the card is created or adopted.
    if (label && !view.labels?.some(item => item.name === label)) await this.call('kanban_add_label', { name: label })
    if (!card) {
      const created = await this.call('kanban_add_card', { title, note: this.link(ticket),
        ...(label ? { label } : {}), ...(project ? { project } : {}), ...(model ? { model } : {}), ...(columnId ? { columnId } : {}) })
      const id = created?.cardId ?? created?.board?.cards?.find(card => card.title === title)?.id
      if (id) { this.store.set(KV.board.card(ticket.id), id); await this.note(ticket, id) }
      return
    }
    // A card the ticket did not create (one a person or the main Session filed on the board) is adopted once, noting the ticket and its Session.
    if (!linked) {
      this.store.set(KV.board.card(ticket.id), card.id)
      // A recurring card's previous ticket keeps a stale link to the same card; adoption clears it so the
      // old mirror can never fight the new cycle for the column or the title.
      for (const name of this.store.keys(KV.board.card.prefix)) {
        if (name === KV.board.card(ticket.id)) continue
        if (this.store.get(name as Key<string>) === card.id) this.store.delete(name)
      }
      await this.call('kanban_add_comment', { id: card.id, content: this.link(ticket) })
    }
    if (columnId && card.columnId !== columnId) await this.call('kanban_move_card', { id: card.id, columnId })
    // Fields the mirror owns follow the ticket; a project or model the person picked is kept when the ticket leaves it unset.
    const diff = {
      ...(card.title === title ? {} : { title }), ...(label ? { label } : {}),
      ...(project && card.project !== project ? { project } : {}), ...(model && card.model !== model ? { model } : {}) }
    if (card.title !== title || (label && card.label !== label) || diff.project !== undefined || diff.model !== undefined)
      await this.call('kanban_update_card', { id: card.id, ...diff })
    await this.note(ticket, card.id)
  }
}
