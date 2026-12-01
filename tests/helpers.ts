import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { ActionCtx, ActionDef, ModuleCtx, ModuleDb, ModuleEvent } from '../src/sdk.js';

export const DS = '11111111-1111-1111-1111-111111111111';
export const OTHER_DS = '99999999-9999-9999-9999-999999999999';
export const AVA = 'a1b2c3d4-0000-4000-8000-000000000001';
export const SAM = 'aaaaaaaa-0000-0000-0000-000000000001';
export const PRIYA = 'aaaaaaaa-0000-0000-0000-000000000002';
export const PRISHA = 'aaaaaaaa-0000-0000-0000-000000000003';
export const ALEX = 'aaaaaaaa-0000-0000-0000-000000000004';
export const TOKEN = 'ntn_secret_token_value';

type Json = any;
const rt = (text: string): Json[] => [{ type: 'text', plain_text: text, text: { content: text } }];
const mentionRt = (id: string, name: string): Json => ({ type: 'mention', plain_text: `@${name}`, mention: { type: 'user', user: { id } } });

let seq = 0;
const nextId = (): string => `bbbbbbbb-0000-0000-0000-${String(++seq).padStart(12, '0')}`;

/** An in-memory Notion: just enough of the REST API for this module. */
export class FakeNotion {
  meId = AVA;
  users: Json[] = [
    { object: 'user', id: AVA, type: 'person', name: 'Ava Reed', person: { email: 'ava@example.com' } },
    { object: 'user', id: SAM, type: 'person', name: 'Sam Lee', person: { email: 'sam@example.com' } },
    { object: 'user', id: PRIYA, type: 'person', name: 'Priya Wu', person: { email: 'priya@example.com' } },
    { object: 'user', id: PRISHA, type: 'person', name: 'Prisha Shah', person: { email: 'prisha@example.com' } },
    { object: 'user', id: ALEX, type: 'person', name: 'Alex Kim', person: { email: 'alex@example.com' } },
    { object: 'user', id: 'cccccccc-0000-0000-0000-000000000001', type: 'bot', name: 'Some Bot', bot: {} },
  ];
  statusOptions = ['Not started', 'In progress', 'Review', 'Done'];
  pages = new Map<string, Json>();
  comments = new Map<string, Json[]>();
  blocks = new Map<string, Json[]>();
  calls: { method: string; path: string; body?: Json }[] = [];
  /** Respond to the next matching request with this status (once each). */
  failures: { method: string; prefix: string; status: number; headers?: Record<string, string> }[] = [];
  unauthorized = false;
  sharedDataSource = true;

  dataSource(): Json {
    return {
      object: 'data_source', id: DS,
      properties: {
        'Task name': { id: 'title', name: 'Task name', type: 'title', title: {} },
        Assignee: { id: 'a', name: 'Assignee', type: 'people', people: {} },
        Status: { id: 's', name: 'Status', type: 'status', status: { options: this.statusOptions.map((name) => ({ name })) } },
        Due: { id: 'd', name: 'Due', type: 'date', date: {} },
      },
    };
  }

  addTask(o: { title: string; assignees?: string[]; status?: string; creator?: string; body?: string; ds?: string }): string {
    const id = nextId();
    this.pages.set(id, {
      object: 'page', id, url: `https://www.notion.so/${o.title.replace(/\W+/g, '-')}-${id.replace(/-/g, '')}`,
      parent: { type: 'data_source_id', data_source_id: o.ds ?? DS, database_id: 'dddddddd-0000-0000-0000-000000000000' },
      created_by: { object: 'user', id: o.creator ?? SAM },
      last_edited_time: new Date(1_700_000_000_000 + seq * 1000).toISOString(),
      in_trash: false,
      properties: {
        'Task name': { type: 'title', title: rt(o.title) },
        Assignee: { type: 'people', people: (o.assignees ?? [AVA]).map((id) => ({ object: 'user', id })) },
        Status: { type: 'status', status: { name: o.status ?? 'Not started' } },
        Due: { type: 'date', date: { start: '2026-12-10', end: null } },
      },
    });
    this.comments.set(id, []);
    this.blocks.set(id, o.body ? o.body.split('\n').map((l) => ({ type: 'paragraph', paragraph: { rich_text: rt(l) } })) : []);
    return id;
  }

  /** A comment as Notion would store it; mentions come first. */
  addComment(pageId: string, author: string, text: string, mentions: string[] = []): string {
    const id = nextId();
    const name = (uid: string) => this.users.find((u) => u.id === uid)?.name ?? uid;
    this.comments.get(pageId)!.push({
      object: 'comment', id, created_by: { object: 'user', id: author }, created_time: new Date().toISOString(),
      rich_text: [...mentions.map((m) => mentionRt(m, name(m))), ...(mentions.length ? rt(' ') : []), ...rt(text)],
    });
    return id;
  }

  setProp(pageId: string, prop: 'Assignee' | 'Status', value: string[] | string): void {
    const p = this.pages.get(pageId)!;
    if (prop === 'Assignee') p.properties.Assignee.people = (value as string[]).map((id) => ({ object: 'user', id }));
    else p.properties.Status.status = { name: value as string };
  }

  private matches(page: Json, f: Json): boolean {
    if (!f) return true;
    if (f.and) return f.and.every((x: Json) => this.matches(page, x));
    const prop = page.properties[f.property];
    if (f.people) return prop.people.some((u: Json) => u.id === f.people.contains);
    const cond = f.status ?? f.select;
    if (cond) return 'equals' in cond ? prop.status.name === cond.equals : prop.status.name !== cond.does_not_equal;
    if (f.title) return prop.title.map((r: Json) => r.plain_text).join('').includes(f.title.contains);
    return true;
  }

  fetch = (async (url: string, init: Json) => {
    const u = new URL(url);
    const method = init.method as string;
    const path = u.pathname;
    const body = init.body ? JSON.parse(init.body) : undefined;
    this.calls.push({ method, path: path + u.search, body });
    const json = (v: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(v), { status, headers });
    const fi = this.failures.findIndex((f) => f.method === method && path.startsWith(f.prefix));
    if (fi >= 0) {
      const f = this.failures.splice(fi, 1)[0]!;
      return json({ object: 'error', code: 'injected', message: 'injected failure' }, f.status, f.headers);
    }
    if (init.headers.Authorization !== `Bearer ${TOKEN}` || this.unauthorized) return json({ code: 'unauthorized' }, 401);
    if (init.headers['Notion-Version'] !== '2025-09-03') return json({ code: 'bad_version' }, 400);
    let m: RegExpExecArray | null;
    if (method === 'GET' && path === '/v1/users/me') return json(this.users.find((x) => x.id === this.meId));
    if (method === 'GET' && path === '/v1/users') return json({ results: this.users, has_more: false });
    if ((m = /^\/v1\/data_sources\/([^/]+)$/.exec(path)) && method === 'GET') {
      return m[1] === DS && this.sharedDataSource ? json(this.dataSource()) : json({ code: 'object_not_found' }, 404);
    }
    if ((m = /^\/v1\/data_sources\/([^/]+)\/query$/.exec(path)) && method === 'POST') {
      if (m[1] !== DS || !this.sharedDataSource) return json({ code: 'object_not_found' }, 404);
      const all = [...this.pages.values()].filter((p) => p.parent.data_source_id === DS && this.matches(p, body.filter));
      all.sort((a, b) => b.last_edited_time.localeCompare(a.last_edited_time));
      const start = body.start_cursor ? Number(body.start_cursor) : 0;
      const size = body.page_size ?? 100;
      const slice = all.slice(start, start + size);
      const more = start + size < all.length;
      return json({ results: slice, has_more: more, next_cursor: more ? String(start + size) : null });
    }
    if ((m = /^\/v1\/pages\/([^/]+)$/.exec(path))) {
      const p = this.pages.get(m[1]!);
      if (!p) return json({ code: 'object_not_found' }, 404);
      if (method === 'PATCH') {
        for (const [k, v] of Object.entries(body.properties as Record<string, Json>)) p.properties[k] = { type: Object.keys(v)[0], ...v };
      }
      return json(p);
    }
    if ((m = /^\/v1\/blocks\/([^/]+)\/children$/.exec(path)) && method === 'GET') return json({ results: this.blocks.get(m[1]!) ?? [], has_more: false });
    if (path === '/v1/comments' && method === 'GET') return json({ results: this.comments.get(u.searchParams.get('block_id')!) ?? [], has_more: false });
    if (path === '/v1/comments' && method === 'POST') {
      const list = this.comments.get(body.parent.page_id);
      if (!list) return json({ code: 'object_not_found' }, 404);
      const id = nextId();
      list.push({ object: 'comment', id, created_by: { object: 'user', id: this.meId }, created_time: new Date().toISOString(),
        rich_text: body.rich_text.map((r: Json) => (r.type === 'mention' ? { ...r, plain_text: '@x', mention: { type: 'user', ...r.mention } } : { ...r, plain_text: r.text.content })) });
      return json({ object: 'comment', id });
    }
    return json({ code: 'not_handled', path }, 400);
  }) as unknown as typeof fetch;
}

/** A ModuleDb over an in-memory SQLite (core uses the same prefix: mod_notion__tasks_). */
export function memDb(file = ':memory:'): ModuleDb & { raw: DatabaseSync } {
  const raw = new DatabaseSync(file);
  return {
    raw,
    table: (s) => `mod_notion__tasks_${s}`,
    run: (sql, p = []) => ({ changes: Number(raw.prepare(sql).run(...(p as never[])).changes) }),
    get: (sql, p = []) => raw.prepare(sql).get(...(p as never[])),
    all: (sql, p = []) => raw.prepare(sql).all(...(p as never[])),
  };
}

export interface TestCtx extends ModuleCtx {
  actions: Map<string, ActionDef>;
  events: ModuleEvent[];
  checks: (() => Promise<string | null>)[];
  logs: string[];
}

export function makeCtx(o: { config?: Record<string, unknown>; secrets?: Record<string, string>; db?: ModuleDb } = {}): TestCtx {
  const actions = new Map<string, ActionDef>();
  const events: ModuleEvent[] = [];
  const checks: (() => Promise<string | null>)[] = [];
  const logs: string[] = [];
  return {
    config: o.config ?? { data_source_id: DS },
    secrets: o.secrets ?? { NOTION_TOKEN: TOKEN },
    db: o.db ?? memDb(),
    log: { info: (m) => logs.push(`info ${m}`), warn: (m) => logs.push(`warn ${m}`), error: (m) => logs.push(`error ${m}`) },
    z,
    emit: (e) => events.push(e),
    action: (d) => { actions.set(d.name, d); },
    healthCheck: (fn) => checks.push(fn),
    actions, events, checks, logs,
  };
}

export function actionCtx(o: { live?: boolean; type?: 'task' | 'event' } = {}): ActionCtx & { logs: string[] } {
  const logs: string[] = [];
  return { job: { id: 'job-1', type: o.type ?? 'task' }, log: (s) => logs.push(s), isLive: () => o.live ?? true, logs };
}

/** Run an action the way core does: validate the input with its schema first. */
export async function call(ctx: TestCtx, name: string, input: unknown, actx = actionCtx()): Promise<any> {
  const def = ctx.actions.get(name);
  if (!def) throw new Error(`no action ${name}`);
  return def.handler(def.input.parse(input), actx);
}
