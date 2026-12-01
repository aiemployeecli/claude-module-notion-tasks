import { beforeEach, describe, expect, it } from 'vitest';
import { normId, parseConfig, parseTaskRef } from '../src/board.js';
import { setup } from '../src/index.js';
import { actionCtx, call, ALEX, DS, FakeNotion, PRISHA, PRIYA, SAM, makeCtx, OTHER_DS, AVA, TOKEN, type TestCtx } from './helpers.js';

let n: FakeNotion;
let ctx: TestCtx;
beforeEach(() => {
  n = new FakeNotion();
  ctx = makeCtx();
  setup(ctx, { fetch: n.fetch, startTimer: false, sleep: async () => {} });
});

describe('registration', () => {
  it('registers the four declared actions for task and event jobs', () => {
    expect([...ctx.actions.keys()]).toEqual(['notion-tasks.list_tasks', 'notion-tasks.get_task', 'notion-tasks.comment', 'notion-tasks.set_status']);
    for (const d of ctx.actions.values()) expect(d.jobTypes).toEqual(['task', 'event']);
    expect(ctx.checks).toHaveLength(1);
  });
});

describe('config and refs', () => {
  it('parses config with defaults and clamps', () => {
    expect(parseConfig({ data_source_id: DS.replace(/-/g, '') })).toEqual({
      dataSourceId: DS, userId: null, pollSeconds: 60, assigneeProperty: 'Assignee', statusProperty: 'Status', doneStatuses: ['Done'],
    });
    expect(parseConfig({ poll_seconds: 5 }).pollSeconds).toBe(30);
    expect(parseConfig({ poll_seconds: 99999 }).pollSeconds).toBe(3600);
    expect(parseConfig({ done_statuses: ['Done', 'Archived'], user_id: AVA }).doneStatuses).toEqual(['Done', 'Archived']);
  });
  it('accepts ids and notion URLs, nothing else', () => {
    const id = '1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f';
    expect(parseTaskRef(id)).toBe(normId(id));
    expect(parseTaskRef(`https://www.notion.so/team/Make-page-${id}?pvs=4`)).toBe(normId(id));
    expect(parseTaskRef(`https://evil.example/${id}`)).toBeNull();
    expect(parseTaskRef('hello')).toBeNull();
  });
});

describe('notion-tasks.list_tasks', () => {
  it('defaults to open tasks of anyone, newest edit first, with statuses', async () => {
    n.addTask({ title: 'Old done', status: 'Done' });
    n.addTask({ title: 'Sam thing', assignees: [SAM] });
    n.addTask({ title: 'Mine', status: 'In progress' });
    const r = await call(ctx, 'notion-tasks.list_tasks', {});
    expect(r.tasks.map((t: any) => t.title)).toEqual(['Mine', 'Sam thing']);
    expect(r.tasks[0]).toMatchObject({ status: 'In progress', assignees: ['Ava Reed'], created_by: 'Sam Lee' });
    expect(r.statuses).toEqual(['Not started', 'In progress', 'Review', 'Done']);
  });
  it('filters by "me", by a name, by status (incl. done) and title', async () => {
    n.addTask({ title: 'Mine' });
    n.addTask({ title: 'Priya site', assignees: [PRIYA] });
    n.addTask({ title: 'Priya done', assignees: [PRIYA], status: 'Done' });
    expect((await call(ctx, 'notion-tasks.list_tasks', { assignee: 'me' })).tasks.map((t: any) => t.title)).toEqual(['Mine']);
    expect((await call(ctx, 'notion-tasks.list_tasks', { assignee: 'priya' })).tasks.map((t: any) => t.title)).toEqual(['Priya site']);
    expect((await call(ctx, 'notion-tasks.list_tasks', { assignee: 'Priya', include_done: true })).tasks).toHaveLength(2);
    expect((await call(ctx, 'notion-tasks.list_tasks', { status: 'Done' })).tasks.map((t: any) => t.title)).toEqual(['Priya done']);
    expect((await call(ctx, 'notion-tasks.list_tasks', { title_contains: 'site' })).tasks.map((t: any) => t.title)).toEqual(['Priya site']);
  });
  it('refuses an unknown status and an ambiguous person', async () => {
    await expect(call(ctx, 'notion-tasks.list_tasks', { status: 'Blocked' })).rejects.toThrow(/statuses are: Not started/);
    await expect(call(ctx, 'notion-tasks.list_tasks', { assignee: 'Pri' })).rejects.toThrow(/several people: Priya Wu, Prisha Shah/);
    await expect(call(ctx, 'notion-tasks.list_tasks', { assignee: 'Zed' })).rejects.toThrow(/no one in Notion/);
  });
  it('says how to configure the board when data_source_id is missing', async () => {
    const c = makeCtx({ config: {} });
    setup(c, { fetch: n.fetch, startTimer: false });
    await expect(call(c, 'notion-tasks.list_tasks', {})).rejects.toThrow(/config notion-tasks data_source_id/);
  });
});

describe('notion-tasks.get_task', () => {
  it('returns properties, body and comments with by_me', async () => {
    const id = n.addTask({ title: 'Make page', body: 'Line one\nLine two' });
    n.addComment(id, SAM, 'Please do it', [AVA]);
    n.addComment(id, AVA, 'On it');
    const url = n.pages.get(id).url;
    const r = await call(ctx, 'notion-tasks.get_task', { task: url });
    expect(r).toMatchObject({ id, title: 'Make page', status: 'Not started', body: 'Line one\nLine two', body_truncated: false });
    expect(r.properties).toMatchObject({ Assignee: 'Ava Reed', Due: '2026-12-10', Status: 'Not started' });
    expect(r.comments.map((c: any) => [c.author_name, c.text, c.by_me])).toEqual([['Sam Lee', '@Ava Reed Please do it', false], ['Ava Reed', 'On it', true]]);
  });
  it('refuses pages that are not on the board', async () => {
    const id = n.addTask({ title: 'Elsewhere', ds: OTHER_DS });
    await expect(call(ctx, 'notion-tasks.get_task', { task: id })).rejects.toThrow(/not a task on the board/);
    await expect(call(ctx, 'notion-tasks.get_task', { task: 'nope' })).rejects.toThrow(/not a Notion page id or URL/);
  });
});

describe('notion-tasks.comment', () => {
  it('posts mentions first, then the Markdown as rich text, and records it as own', async () => {
    const id = n.addTask({ title: 'Make page' });
    const actx = actionCtx();
    const r = await call(ctx, 'notion-tasks.comment', { task: id, text: 'Preview is **ready**: [link](https://staging.example.com/x)', mention: ['Sam', 'alex@example.com'] }, actx);
    expect(r.mentioned).toEqual(['Sam Lee', 'Alex Kim']);
    const post = n.calls.find((c) => c.method === 'POST')!;
    expect(post.body.parent).toEqual({ page_id: id });
    expect(post.body.rich_text.slice(0, 3)).toEqual([
      { type: 'mention', mention: { user: { id: SAM } } },
      { type: 'mention', mention: { user: { id: ALEX } } },
      { type: 'text', text: { content: ' ' } },
    ]);
    expect(post.body.rich_text).toContainEqual({ type: 'text', text: { content: 'ready' }, annotations: { bold: true } });
    expect(post.body.rich_text).toContainEqual({ type: 'text', text: { content: 'link', link: { url: 'https://staging.example.com/x' } } });
    expect(actx.logs[0]).toMatch(/commented on "Make page".*mentioning Sam Lee, Alex Kim/);
  });
  it('accepts a user id (e.g. a comment author) and dedupes mentions', async () => {
    const id = n.addTask({ title: 'T' });
    await call(ctx, 'notion-tasks.comment', { task: id, text: 'hi', mention: [PRISHA, 'Prisha Shah'] });
    const post = n.calls.find((c) => c.method === 'POST')!;
    expect(post.body.rich_text.filter((r: any) => r.type === 'mention')).toHaveLength(1);
  });
  it('posts nothing when a name is ambiguous or the job is no longer live', async () => {
    const id = n.addTask({ title: 'T' });
    await expect(call(ctx, 'notion-tasks.comment', { task: id, text: 'x', mention: ['Pri'] })).rejects.toThrow(/several people/);
    await expect(call(ctx, 'notion-tasks.comment', { task: id, text: 'x' }, actionCtx({ live: false }))).rejects.toThrow(/no longer live/);
    expect(n.calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });
  it('validates the input', async () => {
    const id = n.addTask({ title: 'T' });
    await expect(call(ctx, 'notion-tasks.comment', { task: id, text: '' })).rejects.toThrow();
    await expect(call(ctx, 'notion-tasks.comment', { task: id, text: 'x', mention: Array(11).fill('Sam') })).rejects.toThrow();
  });
});

describe('notion-tasks.set_status', () => {
  it('sets a valid status', async () => {
    const id = n.addTask({ title: 'T' });
    const r = await call(ctx, 'notion-tasks.set_status', { task: id, status: 'Review' });
    expect(r).toEqual({ status: 'Review', previous: 'Not started' });
    expect(n.pages.get(id).properties.Status.status.name).toBe('Review');
  });
  it('refuses a status that is not an option, and off-board pages', async () => {
    const id = n.addTask({ title: 'T' });
    await expect(call(ctx, 'notion-tasks.set_status', { task: id, status: 'Shipped' })).rejects.toThrow(/statuses are/);
    const other = n.addTask({ title: 'O', ds: OTHER_DS });
    await expect(call(ctx, 'notion-tasks.set_status', { task: other, status: 'Done' })).rejects.toThrow(/not a task on the board/);
    expect(n.calls.filter((c) => c.method === 'PATCH')).toHaveLength(0);
  });
});

describe('no token leaks', () => {
  it('errors never contain the token', async () => {
    n.unauthorized = true;
    const err = await call(ctx, 'notion-tasks.list_tasks', {}).catch((e: Error) => e);
    expect(String(err)).toMatch(/401/);
    expect(String(err)).not.toContain(TOKEN);
  });
});
