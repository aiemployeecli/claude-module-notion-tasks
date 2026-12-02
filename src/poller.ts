// Watches the board: tasks newly assigned to the employee, and comments that @mention her on her open
// tasks. One event per task per tick; unanswered events are re-sent (at most twice) after a restart.
import { Board, normId, type TaskDetail } from './board.js';
import type { Json } from './client.js';
import type { ModuleEvent, ModuleLog } from './sdk.js';
import { Store } from './store.js';

export const EVENT_ASSIGNED = 'notion-tasks.task_assigned';
export const EVENT_MENTIONED = 'notion-tasks.mentioned';
export const MAX_ATTEMPTS = 3;
export const HOLD_MS = 60 * 60_000;
export const UNHEALTHY_AFTER = 5;
/** Event payloads stay well under core's 20,000-character cap. */
const PAYLOAD_BUDGET = 15_000;

export interface MentionOut { id: string; author_id: string; author_name: string; created_time: string; text: string }

export interface PollerDeps {
  board: Board;
  store: Store;
  emit(e: ModuleEvent): void;
  log: ModuleLog;
  now?: () => number;
}

export class Poller {
  private running = false;
  private readonly now: () => number;
  /** Pages whose current event was emitted by this process (never re-sent while a job may still run). */
  private readonly emittedHere = new Set<string>();
  failures = 0;
  lastError = '';
  lastSuccess = 0;

  constructor(private readonly d: PollerDeps) {
    this.now = d.now ?? Date.now;
  }

  /** One poll. Never throws; failures are counted for the health check. Overlapping calls are skipped. */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.poll();
      this.failures = 0;
      this.lastError = '';
      this.lastSuccess = this.now();
    } catch (e) {
      this.failures++;
      this.lastError = this.d.board.client.redact(e instanceof Error ? e.message : String(e));
      this.d.log.warn(`poll failed (${this.failures} in a row): ${this.lastError}`);
    } finally {
      this.running = false;
    }
  }

  private async poll(): Promise<void> {
    const { board, store } = this.d;
    const userId = await board.userId();
    const self = await board.selfIds();
    const pages = await board.openTasksOf(userId);
    // A first run baselines: existing comments count as seen and tasks she already commented on are left alone.
    // It also happens when the employee's identity changes (user_id set or changed, or a module upgrade that resolves
    // a different person), so switching who "she" is never floods her with every open task as a new assignment.
    const firstRun = store.getState('initialized') !== '1' || store.getState('user_id') !== userId;
    const open = new Set<string>();
    for (const page of pages) {
      const id = normId(page?.id);
      if (!id) continue;
      open.add(id);
      try {
        await this.handleTask(page, id, self, firstRun);
      } catch (e) {
        this.d.log.warn(`task ${id} skipped this poll: ${board.client.redact(e instanceof Error ? e.message : String(e))}`);
      }
    }
    // No longer open or no longer hers: inactive (reopening or reassigning counts as a new assignment).
    for (const id of store.activeTaskIds()) if (!open.has(id)) store.setActive(id, false, this.now());
    if (firstRun) {
      store.setState('initialized', '1');
      store.setState('user_id', userId);
    }
  }

  private async handleTask(page: Json, pageId: string, self: Set<string>, firstRun: boolean): Promise<void> {
    const { board, store } = this.d;
    const now = this.now();
    const raw = await board.client.listComments(pageId);
    let hasOwn = false;
    for (const c of raw) {
      const cid = String(c?.id ?? '');
      if (!cid) continue;
      const own = self.has(normId(c?.created_by?.id) ?? '') || board.postedComments.has(cid) || store.isOwnComment(cid);
      hasOwn ||= own;
      // First run: existing comments are the baseline and never become events.
      store.addComment({ id: cid, pageId, own, mention: !own && Board.mentions(c, self), emitted: firstRun }, now);
    }

    const row = store.task(pageId);
    let assigned = false;
    if (!row) {
      store.setActive(pageId, true, now);
      // First run: only tasks nobody has handled yet (no comment from her) are picked up.
      assigned = !(firstRun && hasOwn);
    } else if (!row.active) {
      store.setActive(pageId, true, now);
      assigned = true;
    }

    const ev = store.event(pageId);
    if (ev && !ev.handled && store.ownCommentAfter(pageId, ev.after_rowid)) {
      store.markHandled(pageId);
      ev.handled = 1;
    }
    const pending = store.pendingMentions(pageId);

    if (assigned) {
      await this.send(page, pageId, 'task_assigned', pending);
      return;
    }
    if (pending.length) {
      const busy = ev && !ev.handled && this.emittedHere.has(pageId) && now - ev.emitted_at < HOLD_MS;
      if (!busy) await this.send(page, pageId, 'mentioned', pending);
      return;
    }
    // After a restart: an event that was never answered is sent again (the job may have been lost).
    if (ev && !ev.handled && !this.emittedHere.has(pageId) && ev.attempts < MAX_ATTEMPTS) {
      await this.send(page, pageId, ev.kind, parseIds(ev.mention_ids), true);
    }
  }

  private async send(page: Json, pageId: string, kind: 'task_assigned' | 'mentioned', mentionIds: string[], reemit = false): Promise<void> {
    const { board, store } = this.d;
    const type = kind === 'task_assigned' ? EVENT_ASSIGNED : EVENT_MENTIONED;
    const task = await board.detail(page);
    const byId = new Map(task.comments.map((c) => [c.id, c]));
    const mentions: MentionOut[] = mentionIds.flatMap((id) => {
      const c = byId.get(id);
      return c ? [{ id: c.id, author_id: c.author_id, author_name: c.author_name, created_time: c.created_time, text: c.text }] : [];
    });
    if (type === EVENT_MENTIONED && mentions.length === 0) {
      // The mentioning comments are gone (deleted or resolved): nothing to answer.
      store.markEmitted(mentionIds);
      if (reemit) store.markHandled(pageId);
      return;
    }
    const payload = fitPayload({ task, new_mentions: mentions, employee_user_id: await board.userId(), resent: reemit });
    this.d.emit({ type, payload });
    this.emittedHere.add(pageId);
    store.markEmitted(mentionIds);
    if (reemit) store.recordReemit(pageId, this.now());
    else store.recordEvent(pageId, kind, mentionIds, this.now());
    this.d.log.info(`${reemit ? 're-sent' : 'sent'} ${type} for "${task.title}" (${pageId}) with ${mentions.length} mention(s)`);
  }

  /** Tasks whose event went unanswered MAX_ATTEMPTS times (for the health check). */
  unanswered(): number {
    return this.d.store.unhandledActive().filter((e) => e.attempts >= MAX_ATTEMPTS && !this.emittedHere.has(e.page_id)).length;
  }
}

const parseIds = (s: string): string[] => {
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
};

/** Trim the task so the whole payload stays under budget: body first, then the oldest comments, then long texts. */
export function fitPayload<P extends { task: TaskDetail }>(p: P): P {
  const size = (): number => JSON.stringify(p).length;
  const t = p.task;
  if (size() <= PAYLOAD_BUDGET) return p;
  const over = size() - PAYLOAD_BUDGET;
  if (t.body.length > 0) {
    const keep = Math.max(1000, t.body.length - over - 50);
    if (keep < t.body.length) { t.body = t.body.slice(0, keep); t.body_truncated = true; }
  }
  while (size() > PAYLOAD_BUDGET && t.comments.length > 10) t.comments.shift();
  for (const c of t.comments) if (size() > PAYLOAD_BUDGET && c.text.length > 1000) c.text = `${c.text.slice(0, 1000)}…`;
  if (size() > PAYLOAD_BUDGET) { t.body = t.body.slice(0, 200); t.body_truncated = true; }
  for (const k of Object.keys(t.properties)) if (size() > PAYLOAD_BUDGET && t.properties[k]!.length > 300) t.properties[k] = `${t.properties[k]!.slice(0, 300)}…`;
  return p;
}
