import { beforeEach, describe, expect, it } from 'vitest';
import { HOLD_MS } from '../src/poller.js';
import { setup, type Runtime } from '../src/index.js';
import { call, FakeNotion, PRIYA, SAM, makeCtx, memDb, AVA, TOKEN, type TestCtx } from './helpers.js';

let n: FakeNotion;
let clock: number;
let db: ReturnType<typeof memDb>;

/** A fresh process over the same database (what a restart looks like). */
function boot(): { ctx: TestCtx; rt: Runtime } {
  const ctx = makeCtx({ db });
  const rt = setup(ctx, { fetch: n.fetch, startTimer: false, now: () => clock, sleep: async () => {} });
  return { ctx, rt };
}
const tick = (rt: Runtime) => rt.poller!.tick();
const types = (ctx: TestCtx) => ctx.events.map((e) => e.type);

beforeEach(() => {
  n = new FakeNotion();
  clock = 1_000_000;
  db = memDb();
});

describe('first run', () => {
  it('picks up open tasks nobody handled, baselines the rest and old comments', async () => {
    const fresh = n.addTask({ title: 'Fresh' });
    n.addComment(fresh, SAM, 'details', [AVA]);
    const handled = n.addTask({ title: 'Handled' });
    n.addComment(handled, AVA, 'on it');
    n.addTask({ title: 'Done', status: 'Done' });
    n.addTask({ title: 'Not mine', assignees: [SAM] });
    const { ctx, rt } = boot();
    await tick(rt);
    expect(types(ctx)).toEqual(['notion-tasks.task_assigned']);
    const p = ctx.events[0]!.payload as any;
    expect(p.task.title).toBe('Fresh');
    expect(p.new_mentions).toEqual([]); // existing comments are baseline, but visible in task.comments
    expect(p.task.comments).toHaveLength(1);
    expect(p.employee_user_id).toBe(AVA);
    await tick(rt);
    expect(ctx.events).toHaveLength(1);
  });
});

describe('after the first run', () => {
  let ctx: TestCtx;
  let rt: Runtime;
  beforeEach(async () => {
    ({ ctx, rt } = boot());
    await tick(rt); // empty board: initialised
  });

  it('a newly assigned task is one event, even if she commented on it before', async () => {
    const t = n.addTask({ title: 'Was Sam\'s', assignees: [SAM] });
    n.addComment(t, AVA, 'fyi');
    await tick(rt);
    expect(ctx.events).toHaveLength(0);
    n.setProp(t, 'Assignee', [AVA]);
    await tick(rt);
    expect(types(ctx)).toEqual(['notion-tasks.task_assigned']);
  });

  it('only comments that @mention her become events; her own never do', async () => {
    const t = n.addTask({ title: 'Page' });
    await tick(rt);
    await call(ctx, 'notion-tasks.comment', { task: t, text: 'Preview ready', mention: ['Sam'] });
    n.addComment(t, SAM, 'looks good but no @');
    await tick(rt);
    expect(types(ctx)).toEqual(['notion-tasks.task_assigned']);
    n.addComment(t, SAM, 'Approved, go ahead', [AVA]);
    await tick(rt);
    expect(types(ctx)).toEqual(['notion-tasks.task_assigned', 'notion-tasks.mentioned']);
    const p = ctx.events[1]!.payload as any;
    expect(p.new_mentions.map((m: any) => [m.author_id, m.author_name, m.text])).toEqual([[SAM, 'Sam Lee', '@Ava Reed Approved, go ahead']]);
  });

  it('several mentions in one tick are one event', async () => {
    const t = n.addTask({ title: 'Page' });
    await tick(rt);
    await call(ctx, 'notion-tasks.comment', { task: t, text: 'on it' });
    n.addComment(t, SAM, 'one', [AVA]);
    n.addComment(t, PRIYA, 'two', [AVA]);
    await tick(rt);
    expect(ctx.events).toHaveLength(2);
    expect((ctx.events[1]!.payload as any).new_mentions.map((m: any) => m.author_name)).toEqual(['Sam Lee', 'Priya Wu']);
  });

  it('holds new mentions while the last event is unanswered, then sends them after her comment', async () => {
    const t = n.addTask({ title: 'Page' });
    await tick(rt); // task_assigned, not answered yet
    n.addComment(t, SAM, 'also this', [AVA]);
    await tick(rt);
    expect(ctx.events).toHaveLength(1); // held
    n.addComment(t, AVA, 'Picked it up'); // she answers (seen by the poller via author id)
    await tick(rt);
    expect(types(ctx)).toEqual(['notion-tasks.task_assigned', 'notion-tasks.mentioned']);
  });

  it('sends held mentions anyway after an hour', async () => {
    const t = n.addTask({ title: 'Page' });
    await tick(rt);
    n.addComment(t, SAM, 'hello?', [AVA]);
    await tick(rt);
    expect(ctx.events).toHaveLength(1);
    clock += HOLD_MS + 1;
    await tick(rt);
    expect(ctx.events).toHaveLength(2);
  });

  it('done or unassigned tasks go inactive; reopening is a new assignment', async () => {
    const t = n.addTask({ title: 'Page' });
    await tick(rt);
    n.setProp(t, 'Status', 'Done');
    await tick(rt);
    n.addComment(t, SAM, 'ignored while done', [AVA]);
    await tick(rt);
    expect(ctx.events).toHaveLength(1);
    n.setProp(t, 'Status', 'In progress');
    await tick(rt);
    expect(types(ctx)).toEqual(['notion-tasks.task_assigned', 'notion-tasks.task_assigned']);
  });

  it('a poll failure is counted and changes nothing', async () => {
    n.addTask({ title: 'Page' });
    n.unauthorized = true;
    await tick(rt);
    expect(rt.poller!.failures).toBe(1);
    expect(rt.poller!.lastError).toMatch(/401/);
    expect(rt.poller!.lastError).not.toContain(TOKEN);
    expect(ctx.events).toHaveLength(0);
    n.unauthorized = false;
    await tick(rt);
    expect(rt.poller!.failures).toBe(0);
    expect(ctx.events).toHaveLength(1);
  });
});

describe('restarts', () => {
  it('re-sends an unanswered event after a restart, at most 3 times in all, then reports it', async () => {
    let { ctx, rt } = boot();
    await tick(rt);
    const t = n.addTask({ title: 'Page' });
    await tick(rt);
    expect(ctx.events).toHaveLength(1);
    await tick(rt); // same process: never re-sent
    expect(ctx.events).toHaveLength(1);
    for (const expected of [1, 1, 0]) {
      ({ ctx, rt } = boot()); // restart: the job was lost
      await tick(rt);
      await tick(rt);
      expect(ctx.events).toHaveLength(expected);
      if (expected) expect((ctx.events[0]!.payload as any).resent).toBe(true);
    }
    expect(await rt.health()).toMatch(/1 task event was never answered/);
    n.addComment(t, AVA, 'Sorry, picking this up');
    await tick(rt);
    expect(await rt.health()).toBeNull();
  });

  it('nothing is re-sent once she answered (even via the comment action)', async () => {
    let { ctx, rt } = boot();
    await tick(rt);
    const t = n.addTask({ title: 'Page' });
    await tick(rt);
    await call(ctx, 'notion-tasks.comment', { task: t, text: 'On it' });
    ({ ctx, rt } = boot());
    await tick(rt);
    expect(ctx.events).toHaveLength(0);
  });

  it('a mention that came in while down is sent once', async () => {
    let { ctx, rt } = boot();
    await tick(rt);
    const t = n.addTask({ title: 'Page' });
    await tick(rt);
    n.addComment(t, AVA, 'On it');
    await tick(rt);
    n.addComment(t, SAM, 'feedback', [AVA]);
    ({ ctx, rt } = boot());
    await tick(rt);
    await tick(rt);
    expect(types(ctx)).toEqual(['notion-tasks.mentioned']);
  });
});

describe('payload size', () => {
  it('stays under the budget with a huge body and many comments', async () => {
    const { ctx, rt } = boot();
    await tick(rt);
    const t = n.addTask({ title: 'Big', body: Array(400).fill('x'.repeat(100)).join('\n') });
    for (let i = 0; i < 60; i++) n.addComment(t, SAM, 'y'.repeat(800));
    await tick(rt);
    const s = JSON.stringify(ctx.events[0]!.payload);
    expect(s.length).toBeLessThanOrEqual(15_000);
    expect((ctx.events[0]!.payload as any).task.body_truncated).toBe(true);
  });
});
