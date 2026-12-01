// The module's own bookkeeping, in core's database (tables mod_notion__tasks_*).
// Exact records so nothing is double-posted or silently dropped across polls and restarts.
import type { ModuleDb } from './sdk.js';

export interface TaskRow { page_id: string; active: number; assigned_at: number }
export interface EventRow {
  page_id: string;
  kind: 'task_assigned' | 'mentioned';
  /** Comments with a higher rowid were first seen after the event was emitted. */
  after_rowid: number;
  emitted_at: number;
  attempts: number;
  handled: number;
  /** JSON array of the mention comment ids the event carried (for re-emits). */
  mention_ids: string;
}
export interface CommentRow { comment_id: string; page_id: string; own: number; mention: number; emitted: number }

export class Store {
  readonly t: { tasks: string; comments: string; events: string; state: string };

  constructor(private readonly db: ModuleDb) {
    this.t = { tasks: db.table('tasks'), comments: db.table('comments'), events: db.table('events'), state: db.table('state') };
    const { tasks, comments, events, state } = this.t;
    db.run(`CREATE TABLE IF NOT EXISTS ${tasks} (page_id TEXT PRIMARY KEY, active INTEGER NOT NULL, assigned_at INTEGER NOT NULL)`);
    db.run(`CREATE TABLE IF NOT EXISTS ${comments} (comment_id TEXT PRIMARY KEY, page_id TEXT NOT NULL, seen_at INTEGER NOT NULL, own INTEGER NOT NULL, mention INTEGER NOT NULL, emitted INTEGER NOT NULL)`);
    db.run(`CREATE INDEX IF NOT EXISTS ${comments}_page ON ${comments} (page_id)`);
    db.run(`CREATE TABLE IF NOT EXISTS ${events} (page_id TEXT PRIMARY KEY, kind TEXT NOT NULL, after_rowid INTEGER NOT NULL, emitted_at INTEGER NOT NULL, attempts INTEGER NOT NULL, handled INTEGER NOT NULL, mention_ids TEXT NOT NULL)`);
    db.run(`CREATE TABLE IF NOT EXISTS ${state} (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  }

  getState(key: string): string | null {
    const r = this.db.get(`SELECT value FROM ${this.t.state} WHERE key = ?`, [key]) as { value: string } | undefined;
    return r ? r.value : null;
  }

  setState(key: string, value: string): void {
    this.db.run(`INSERT INTO ${this.t.state} (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [key, value]);
  }

  task(pageId: string): TaskRow | undefined {
    return this.db.get(`SELECT * FROM ${this.t.tasks} WHERE page_id = ?`, [pageId]) as TaskRow | undefined;
  }

  activeTaskIds(): string[] {
    return (this.db.all(`SELECT page_id FROM ${this.t.tasks} WHERE active = 1`) as { page_id: string }[]).map((r) => r.page_id);
  }

  setActive(pageId: string, active: boolean, now: number): void {
    this.db.run(
      `INSERT INTO ${this.t.tasks} (page_id, active, assigned_at) VALUES (?, ?, ?) ON CONFLICT(page_id) DO UPDATE SET active = excluded.active, assigned_at = CASE WHEN excluded.active = 1 THEN excluded.assigned_at ELSE assigned_at END`,
      [pageId, active ? 1 : 0, now],
    );
  }

  hasComment(commentId: string): boolean {
    return !!this.db.get(`SELECT 1 AS x FROM ${this.t.comments} WHERE comment_id = ?`, [commentId]);
  }

  /** Record a comment the first time it is seen. Returns false when it was already known. */
  addComment(c: { id: string; pageId: string; own: boolean; mention: boolean; emitted: boolean }, now: number): boolean {
    const r = this.db.run(
      `INSERT OR IGNORE INTO ${this.t.comments} (comment_id, page_id, seen_at, own, mention, emitted) VALUES (?, ?, ?, ?, ?, ?)`,
      [c.id, c.pageId, now, c.own ? 1 : 0, c.mention ? 1 : 0, c.emitted ? 1 : 0],
    );
    return r.changes > 0;
  }

  /** A comment the employee posted through the comment action (counts as own even before the poller sees it). */
  addOwnComment(pageId: string, commentId: string, now: number): void {
    this.db.run(
      `INSERT INTO ${this.t.comments} (comment_id, page_id, seen_at, own, mention, emitted) VALUES (?, ?, ?, 1, 0, 1) ON CONFLICT(comment_id) DO UPDATE SET own = 1`,
      [commentId, pageId, now],
    );
  }

  isOwnComment(commentId: string): boolean {
    return !!this.db.get(`SELECT 1 AS x FROM ${this.t.comments} WHERE comment_id = ? AND own = 1`, [commentId]);
  }

  /** Mentions of the employee not yet sent in an event, in the order they were first seen. */
  pendingMentions(pageId: string): string[] {
    return (this.db.all(`SELECT comment_id FROM ${this.t.comments} WHERE page_id = ? AND mention = 1 AND emitted = 0 ORDER BY rowid`, [pageId]) as { comment_id: string }[])
      .map((r) => r.comment_id);
  }

  markEmitted(ids: string[]): void {
    for (const id of ids) this.db.run(`UPDATE ${this.t.comments} SET emitted = 1 WHERE comment_id = ?`, [id]);
  }

  /** Mark every known comment on the page as already emitted (no events for them). */
  markAllEmitted(pageId: string): void {
    this.db.run(`UPDATE ${this.t.comments} SET emitted = 1 WHERE page_id = ?`, [pageId]);
  }

  maxCommentRowid(): number {
    const r = this.db.get(`SELECT MAX(rowid) AS m FROM ${this.t.comments}`) as { m: number | null } | undefined;
    return r?.m ?? 0;
  }

  /** True when the employee posted a comment on the page that was first seen after `afterRowid`. */
  ownCommentAfter(pageId: string, afterRowid: number): boolean {
    return !!this.db.get(`SELECT 1 AS x FROM ${this.t.comments} WHERE page_id = ? AND own = 1 AND rowid > ?`, [pageId, afterRowid]);
  }

  event(pageId: string): EventRow | undefined {
    return this.db.get(`SELECT * FROM ${this.t.events} WHERE page_id = ?`, [pageId]) as EventRow | undefined;
  }

  /** A new event for the page (replaces any earlier one): attempts = 1, unhandled. */
  recordEvent(pageId: string, kind: EventRow['kind'], mentionIds: string[], now: number): void {
    this.db.run(
      `INSERT INTO ${this.t.events} (page_id, kind, after_rowid, emitted_at, attempts, handled, mention_ids) VALUES (?, ?, ?, ?, 1, 0, ?)
       ON CONFLICT(page_id) DO UPDATE SET kind = excluded.kind, after_rowid = excluded.after_rowid, emitted_at = excluded.emitted_at, attempts = 1, handled = 0, mention_ids = excluded.mention_ids`,
      [pageId, kind, this.maxCommentRowid(), now, JSON.stringify(mentionIds)],
    );
  }

  /** The same event sent again after a restart. */
  recordReemit(pageId: string, now: number): void {
    this.db.run(`UPDATE ${this.t.events} SET attempts = attempts + 1, emitted_at = ?, after_rowid = ? WHERE page_id = ?`, [now, this.maxCommentRowid(), pageId]);
  }

  markHandled(pageId: string): void {
    this.db.run(`UPDATE ${this.t.events} SET handled = 1 WHERE page_id = ?`, [pageId]);
  }

  /** Unhandled events on tasks that are still the employee's and open. */
  unhandledActive(): EventRow[] {
    return this.db.all(
      `SELECT e.* FROM ${this.t.events} e JOIN ${this.t.tasks} t ON t.page_id = e.page_id WHERE e.handled = 0 AND t.active = 1`,
    ) as EventRow[];
  }
}
