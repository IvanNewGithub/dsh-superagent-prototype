/**
 * Deliveries that keep waiting: a delivery effect waits (as `Later`, which counts no failure) while a worker
 * cannot yet accept a queued message. Such a wait can last indefinitely without any other sign, so once the
 * same message waits `STALLED_AFTER` times in a row its ticket is surfaced on the `deliveries` health entry.
 */
import type { HealthEntry } from '../infra/health.ts'

/** Consecutive `Later` waits of one message that raise the `deliveries` health error. */
export const STALLED_AFTER = 3

type Stall = { ticketId: string; messageId: string; count: number; since: string; reason: string }

/** Tracks repeated `Later` waits per ticket message and reports stalled tickets on the `deliveries` health entry. */
export class DeliveryStalls {
  private readonly stalls = new Map<string, Stall>()
  constructor(private readonly health?: HealthEntry) {}

  /** Records another `Later` wait for `messageId` on `ticketId` with `reason`. */
  waited(ticketId: string, messageId: string, reason: string): void {
    const key = `${ticketId}\0${messageId}`
    const before = this.stalls.get(key)
    const at = new Date().toISOString()
    this.stalls.set(key, {
      ticketId,
      messageId,
      count: (before?.count ?? 0) + 1,
      since: before?.since ?? at,
      reason,
    })
    this.report()
  }

  /** Clears all pending stall counters for `ticketId` once delivery succeeds or the ticket stops/ends. */
  settled(ticketId: string): void {
    let changed = false
    for (const [key, stall] of this.stalls) {
      if (stall.ticketId === ticketId) changed = this.stalls.delete(key) || changed
    }
    if (changed) this.report()
  }

  private report(): void {
    const at = new Date().toISOString()
    const stalled = [...this.stalls.values()].filter(stall => stall.count >= STALLED_AFTER)
    this.health?.set(
      stalled.length
        ? {
            state: 'error',
            detail: stalled
              .slice(0, 5)
              .map(
                stall =>
                  `Ticket ${stall.ticketId} waits to deliver ${stall.messageId}, ${stall.count} times since ${stall.since}: ${stall.reason.slice(0, 300)}`,
              )
              .join('; '),
            at,
          }
        : { state: 'ready', detail: 'No delivery waits to be confirmed', at },
    )
  }
}
