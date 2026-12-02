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
    expect((ctx.events[0]!.payload as any).task.id ?? task).toBeTruthy();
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
