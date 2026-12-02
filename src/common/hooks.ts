/** Tiny in-process hook bus so modules can react to each other without circular imports (e.g. batch closed -> refunds). */
type Handler = (id: string) => Promise<unknown> | unknown;
type Event = 'batch.closed' | 'booking.cancelled' | 'account.deletion_requested' | 'consent.withdrawn';
const handlers = new Map<string, Handler>();
export const Hooks = {
  /** One handler per (event, owner): re-registering (e.g. a second Nest app in tests) replaces the old one. */
  on(event: Event, owner: string, fn: Handler) { handlers.set(`${event}|${owner}`, fn); },
  async emit(event: Event, id: string) {
    for (const [k, fn] of handlers) {
      if (!k.startsWith(`${event}|`)) continue;
      try { await fn(id); } catch (e) { console.error(`hook ${k} failed`, e); }
    }
  },
};
