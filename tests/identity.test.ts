// Who "the employee" is when the Notion token belongs to an integration (a bot) rather than her own account.
import { beforeEach, describe, expect, it } from 'vitest';
import { setup, type Runtime } from '../src/index.js';
import { AVA, call, FakeNotion, makeCtx, memDb, SAM, type TestCtx } from './helpers.js';

const BOT = 'bbbbbbbb-0000-4000-8000-000000000001';
const WS_BOT = 'bbbbbbbb-0000-4000-8000-000000000002';

let n: FakeNotion;
let db: ReturnType<typeof memDb>;

function boot(config: Record<string, unknown> = {}): { ctx: TestCtx; rt: Runtime } {
  const ctx = makeCtx({ db, config: { data_source_id: '11111111-1111-1111-1111-111111111111', ...config } });
  const rt = setup(ctx, { fetch: n.fetch, startTimer: false, now: () => 1_000_000, sleep: async () => {} });
  return { ctx, rt };
}

beforeEach(() => {
  n = new FakeNotion();
  db = memDb();
  // A personal integration owned by Ava: the token acts as this bot, not as Ava.
  n.users.push({ object: 'user', id: BOT, type: 'bot', name: 'Ava Token', bot: { owner: { type: 'user', user: { object: 'user', id: AVA } } } });
  n.users.push({ object: 'user', id: WS_BOT, type: 'bot', name: 'Workspace Bot', bot: { owner: { type: 'workspace', workspace: true } } });
  n.meId = BOT;
});

describe('token owned by a person', () => {
  it('treats the owner as the employee when user_id is not set', async () => {
    const task = n.addTask({ title: 'For Ava' });
    const { ctx, rt } = boot();
    expect(await rt.board.userId()).toBe(AVA);
    await rt.poller!.tick();
    expect(ctx.events.map((e) => e.type)).toEqual(['notion-tasks.task_assigned']);
    expect((ctx.events[0]!.payload as any).employee_user_id).toBe(AVA);
    expect((ctx.events[0]!.payload as any).task.title).toBe('For Ava');
    expect(task).toBeTruthy();
  });

  it('counts both the bot and the owner as her own comments', async () => {
    const task = n.addTask({ title: 'Mine' });
    n.addComment(task, BOT, 'posted by the integration');
    n.addComment(task, AVA, 'posted by Ava in person');
    n.addComment(task, SAM, 'from Sam');
    const { ctx } = boot();
    const out = await call(ctx, 'notion-tasks.get_task', { task });
    expect(out.comments.map((c: any) => c.by_me)).toEqual([true, true, false]);
  });

  it('a configured user_id still wins', async () => {
    const { rt } = boot({ user_id: SAM });
    expect(await rt.board.userId()).toBe(SAM);
  });
});

describe('token owned by the workspace', () => {
  it('falls back to the bot itself and the health check asks for user_id', async () => {
    n.meId = WS_BOT;
    const { rt } = boot();
    expect(await rt.board.userId()).toBe(WS_BOT);
    expect(await rt.health()).toMatch(/config notion-tasks user_id/);
  });

  it('is healthy once user_id is set', async () => {
    n.meId = WS_BOT;
    const { rt } = boot({ user_id: AVA });
    expect(await rt.health()).toBeNull();
  });
});

describe('identity changes re-baseline instead of flooding', () => {
  it('an upgrade that starts resolving the owner only picks up tasks she never handled', async () => {
    // v0.1.0 state: initialized while watching the bot, no user_id recorded.
    db.run(`CREATE TABLE IF NOT EXISTS mod_notion__tasks_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
    db.run(`INSERT INTO mod_notion__tasks_state (key, value) VALUES ('initialized', '1')`);
    const handled = n.addTask({ title: 'Handled' });
    n.addComment(handled, AVA, 'done that');
    n.addComment(handled, SAM, 'thanks');
    n.addTask({ title: 'Fresh' });
    const { ctx, rt } = boot();
    await rt.poller!.tick();
    expect(ctx.events.map((e) => (e.payload as any).task.title)).toEqual(['Fresh']);
    expect((ctx.events[0]!.payload as any).new_mentions).toEqual([]);
    // Next poll: nothing new.
    await rt.poller!.tick();
    expect(ctx.events).toHaveLength(1);
  });

  it('changing user_id re-baselines for the new person', async () => {
    n.addTask({ title: 'Sam task', assignees: [SAM] });
    const first = boot({ user_id: AVA });
    await first.rt.poller!.tick();
    expect(first.ctx.events).toHaveLength(0);
    const handled = n.addTask({ title: 'Sam handled', assignees: [SAM] });
    n.addComment(handled, SAM, 'mine already');
    const second = boot({ user_id: SAM });
    await second.rt.poller!.tick();
    expect(second.ctx.events.map((e) => (e.payload as any).task.title)).toEqual(['Sam task']);
  });
});
