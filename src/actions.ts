import type { z as Z } from 'zod';
import { Board, normId } from './board.js';
import type { ActionDef } from './sdk.js';

const JOB_TYPES: ActionDef['jobTypes'] = ['task', 'event'];

export interface ActionHooks {
  /** Called after a comment is posted (the poller records it as the employee's own). */
  onOwnComment(pageId: string, commentId: string): void;
}

export function buildActions(z: typeof Z, board: Board, hooks: ActionHooks): ActionDef[] {
  const task = z.string().min(1).max(500).describe('The task: its Notion page id or URL');

  const listTasks: ActionDef<{ assignee?: string; status?: string; include_done?: boolean; title_contains?: string; limit?: number }> = {
    name: 'notion-tasks.list_tasks',
    description:
      'List tasks on the team\'s Notion task board, most recently edited first. Defaults: open tasks (not done) of anyone. ' +
      'Filter by assignee ("me", a person\'s name or email), status and title text.',
    input: z.object({
      assignee: z.string().min(1).max(200).optional().describe('"me", or a person\'s name or email'),
      status: z.string().min(1).max(100).optional().describe('Only tasks with exactly this status'),
      include_done: z.boolean().optional().describe('Also include done tasks (default false)'),
      title_contains: z.string().min(1).max(200).optional(),
      limit: z.number().int().min(1).max(50).optional().describe('Default 25'),
    }),
    jobTypes: JOB_TYPES,
    async handler(input, ctx) {
      const s = await board.schema();
      const and: unknown[] = [];
      if (input.assignee) {
        const id = input.assignee.trim().toLowerCase() === 'me' ? await board.userId() : (await board.resolvePerson(input.assignee)).id;
        and.push({ property: board.config.assigneeProperty, people: { contains: id } });
      }
      if (input.status) {
        if (s.statusOptions.length && !s.statusOptions.includes(input.status)) {
          throw new Error(`"${input.status}" is not a status on the board; statuses are: ${s.statusOptions.join(', ')}`);
        }
        and.push({ property: board.config.statusProperty, [s.statusType]: { equals: input.status } });
      } else if (!input.include_done) {
        for (const d of board.config.doneStatuses) and.push({ property: board.config.statusProperty, [s.statusType]: { does_not_equal: d } });
      }
      if (input.title_contains) and.push({ property: s.titleProperty, title: { contains: input.title_contains } });
      const limit = input.limit ?? 25;
      const pages = await board.client.queryDataSource(
        board.config.dataSourceId!,
        { ...(and.length ? { filter: { and } } : {}), sorts: [{ timestamp: 'last_edited_time', direction: 'descending' }] },
        limit,
      );
      const tasks = await Promise.all(pages.map((p) => board.summary(p)));
      ctx.log(`listed ${tasks.length} task(s)`);
      return { tasks, statuses: s.statusOptions };
    },
  };

  const getTask: ActionDef<{ task: string }> = {
    name: 'notion-tasks.get_task',
    description: 'Read one task on the board: its properties, page body (as text) and comments, oldest first. by_me marks your own comments.',
    input: z.object({ task }),
    jobTypes: JOB_TYPES,
    async handler(input, ctx) {
      const page = await board.page(input.task);
      const d = await board.detail(page);
      ctx.log(`read task "${d.title}" (${d.id})`);
      return d;
    },
  };

  const comment: ActionDef<{ task: string; text: string; mention?: string[] }> = {
    name: 'notion-tasks.comment',
    description:
      'Post a comment on a task. Use it to talk to people about the task: @mention them with `mention` (names, emails or Notion user ids; ' +
      'they are notified). `text` may use simple Markdown (bold, italic, code, links, bullet lists).',
    input: z.object({
      task,
      text: z.string().min(1).max(8000),
      mention: z.array(z.string().min(1).max(200)).max(10).optional().describe('People to @mention at the start of the comment'),
    }),
    jobTypes: JOB_TYPES,
    async handler(input, ctx) {
      const page = await board.page(input.task);
      const people = [];
      for (const who of input.mention ?? []) people.push(await board.resolvePerson(who));
      const ids = [...new Set(people.map((p) => p.id))];
      if (!ctx.isLive()) throw new Error('job is no longer live; nothing was posted');
      const pageId = normId(page.id)!;
      const id = await board.comment(pageId, input.text, ids);
      if (id) hooks.onOwnComment(pageId, id);
      const sum = await board.summary(page);
      ctx.log(`commented on "${sum.title}" (${pageId})${people.length ? ` mentioning ${people.map((p) => p.name).join(', ')}` : ''}`);
      return { comment_id: id, mentioned: people.map((p) => p.name), task_url: sum.url };
    },
  };

  const setStatus: ActionDef<{ task: string; status: string }> = {
    name: 'notion-tasks.set_status',
    description: 'Change a task\'s status. The status must be one of the board\'s options (list_tasks returns them).',
    input: z.object({ task, status: z.string().min(1).max(100) }),
    jobTypes: JOB_TYPES,
    async handler(input, ctx) {
      const s = await board.schema(true);
      if (!s.statusOptions.includes(input.status)) {
        throw new Error(`"${input.status}" is not a status on the board; statuses are: ${s.statusOptions.join(', ')}`);
      }
      const page = await board.page(input.task);
      if (!ctx.isLive()) throw new Error('job is no longer live; nothing was changed');
      const before = await board.propText(page?.properties?.[board.config.statusProperty]);
      await board.client.updatePage(normId(page.id)!, { [board.config.statusProperty]: { [s.statusType]: { name: input.status } } });
      const sum = await board.summary(page);
      ctx.log(`status of "${sum.title}" (${sum.id}): ${before || '(none)'} → ${input.status}`);
      return { status: input.status, previous: before };
    },
  };

  return [listTasks, getTask, comment, setStatus];
}
