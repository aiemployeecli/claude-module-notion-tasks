// claude-module-notion-tasks: the team's Notion task board for an AI employee.
// Entry point loaded by claude-core: register(ctx) wires the actions, the poller and the health check.
import { buildActions } from './actions.js';
import { Board, parseConfig } from './board.js';
import { NotionClient, NotionError } from './client.js';
import { Poller, UNHEALTHY_AFTER } from './poller.js';
import type { ModuleCtx } from './sdk.js';
import { Store } from './store.js';

const HEALTH_TTL_MS = 5 * 60_000;
const FIRST_POLL_MS = 5_000;

export interface Runtime {
  board: Board;
  store: Store;
  poller: Poller | null;
  health(): Promise<string | null>;
  stop(): void;
}

export interface Seams {
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Default true: start the poll timer. Tests drive poller.tick() themselves. */
  startTimer?: boolean;
}

/** Build everything register() needs. Exported for tests; core only calls register(). */
export function setup(ctx: ModuleCtx, seams: Seams = {}): Runtime {
  const now = seams.now ?? Date.now;
  const token = ctx.secrets.NOTION_TOKEN ?? '';
  const config = parseConfig(ctx.config ?? {});
  const client = new NotionClient({ token, ...(seams.fetch ? { fetch: seams.fetch } : {}), ...(seams.sleep ? { sleep: seams.sleep } : {}) });
  const board = new Board(client, config, now);
  const store = new Store(ctx.db);

  for (const def of buildActions(ctx.z, board, { onOwnComment: (pageId, id) => store.addOwnComment(pageId, id, now()) })) {
    ctx.action(def);
  }

  const ready = !!token && !!config.dataSourceId;
  const poller = ready ? new Poller({ board, store, emit: (e) => ctx.emit(e), log: ctx.log, now }) : null;
  let timer: NodeJS.Timeout | undefined;
  let first: NodeJS.Timeout | undefined;
  if (poller && seams.startTimer !== false) {
    first = setTimeout(() => void poller.tick(), FIRST_POLL_MS);
    timer = setInterval(() => void poller.tick(), config.pollSeconds * 1000);
    first.unref?.();
    timer.unref?.();
    ctx.log.info(`watching the board every ${config.pollSeconds}s`);
  } else if (!ready) {
    ctx.log.warn(`not watching the board: ${!token ? 'NOTION_TOKEN is not set' : 'data_source_id is not configured'}`);
  }

  let cached: { at: number; value: string | null } | null = null;
  async function probe(): Promise<string | null> {
    if (!token) return 'NOTION_TOKEN is not set (fly secrets set NOTION_TOKEN=... -a <app>)';
    if (!config.dataSourceId) return 'the task board is not configured (config notion-tasks data_source_id "<data source id>")';
    try {
      await board.me();
    } catch (e) {
      if (e instanceof NotionError && e.status === 401) return 'Notion rejected NOTION_TOKEN (401): set a valid token';
      return `can't reach Notion: ${client.redact(e instanceof Error ? e.message : String(e))}`;
    }
    if (await board.needsUserId()) {
      return 'the Notion token is a workspace integration, so no task can be assigned to it: set the employee\'s Notion person id with config notion-tasks user_id "<id>"';
    }
    try {
      await board.schema(true);
    } catch (e) {
      if (e instanceof NotionError && (e.status === 404 || e.status === 403)) return 'the task board is not shared with the Notion token (or data_source_id is wrong)';
      return client.redact(e instanceof Error ? e.message : String(e));
    }
    return null;
  }

  async function health(): Promise<string | null> {
    if (!cached || now() - cached.at >= HEALTH_TTL_MS) cached = { at: now(), value: await probe() };
    const problems = cached.value ? [cached.value] : [];
    if (poller && poller.failures >= UNHEALTHY_AFTER) problems.push(`the last ${poller.failures} board polls failed: ${poller.lastError}`);
    const n = poller?.unanswered() ?? 0;
    if (n) problems.push(`${n} task event${n === 1 ? ' was' : 's were'} never answered with a comment`);
    return problems.length ? problems.join('; ') : null;
  }

  ctx.healthCheck(health);
  return {
    board, store, poller, health,
    stop() {
      clearTimeout(first);
      clearInterval(timer);
    },
  };
}

export async function register(ctx: ModuleCtx): Promise<void> {
  setup(ctx);
}
