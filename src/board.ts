// The task board: config, schema and user caches, task rendering and resolution.
// Shared by the actions, the poller and the health check.
import { NotionClient, type Json } from './client.js';
import { commentItemCap, toNotionRichText } from './markdown.js';

export interface BoardConfig {
  dataSourceId: string | null;
  /** The employee's Notion person id; null = the token's own user. */
  userId: string | null;
  pollSeconds: number;
  assigneeProperty: string;
  statusProperty: string;
  doneStatuses: string[];
}

const UUID_RE = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

/** 32 hex digits (dashed or not) → canonical dashed lowercase uuid; null if not an id. */
export function normId(s: unknown): string | null {
  if (typeof s !== 'string' || !UUID_RE.test(s.trim())) return null;
  const h = s.trim().replace(/-/g, '').toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** A page id or a Notion URL (…/Title-<32 hex>?…) → canonical id. */
export function parseTaskRef(ref: string): string | null {
  const direct = normId(ref);
  if (direct) return direct;
  let path = ref.trim();
  try {
    const u = new URL(path);
    if (!/(^|\.)notion\.(so|site)$/i.test(u.hostname)) return null;
    path = u.pathname;
  } catch {
    return null;
  }
  const m = /([0-9a-f]{32})$/i.exec(path.replace(/\/+$/, ''));
  return m ? normId(m[1]) : null;
}

export function parseConfig(raw: Record<string, unknown>): BoardConfig {
  const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const poll = typeof raw.poll_seconds === 'number' && Number.isFinite(raw.poll_seconds) ? raw.poll_seconds : 60;
  const done = Array.isArray(raw.done_statuses) ? raw.done_statuses.filter((s): s is string => typeof s === 'string' && s.trim() !== '') : [];
  return {
    dataSourceId: str(raw.data_source_id) ? normId(raw.data_source_id) ?? str(raw.data_source_id) : null,
    userId: str(raw.user_id) ? normId(raw.user_id) ?? str(raw.user_id) : null,
    pollSeconds: Math.min(3600, Math.max(30, Math.round(poll))),
    assigneeProperty: str(raw.assignee_property) ?? 'Assignee',
    statusProperty: str(raw.status_property) ?? 'Status',
    doneStatuses: done.length ? done : ['Done'],
  };
}

const plain = (rt: Json): string => (Array.isArray(rt) ? rt.map((r: Json) => r?.plain_text ?? '').join('') : '');

export interface Person { id: string; name: string; email: string | null; type: string }

export interface TaskSummary {
  id: string;
  url: string;
  title: string;
  status: string;
  assignees: string[];
  created_by: string;
  last_edited: string;
}

export interface TaskComment {
  id: string;
  author_id: string;
  author_name: string;
  created_time: string;
  text: string;
  by_me: boolean;
}

export interface TaskDetail extends TaskSummary {
  properties: Record<string, string>;
  body: string;
  body_truncated: boolean;
  comments: TaskComment[];
}

interface Schema {
  titleProperty: string;
  statusType: 'status' | 'select';
  statusOptions: string[];
  properties: Record<string, Json>;
}

const SCHEMA_TTL_MS = 10 * 60_000;
const USERS_TTL_MS = 10 * 60_000;
export const BODY_MAX = 20_000;

export class Board {
  private schemaCache: { at: number; value: Schema } | null = null;
  private usersCache: { at: number; value: Person[] } | null = null;
  private meCache: { id: string; name: string; bot: boolean; ownerId: string | null } | null = null;
  /** Ids of comments this module posted (set by comment(); the poller also persists them). */
  readonly postedComments = new Set<string>();

  constructor(
    readonly client: NotionClient,
    readonly config: BoardConfig,
    private readonly now: () => number = Date.now,
  ) {}

  private requireDataSource(): string {
    if (!this.config.dataSourceId) throw new Error('the board is not configured: the CAIO sets it with `config notion-tasks data_source_id "<id>"`');
    return this.config.dataSourceId;
  }

  /**
   * The token's own Notion user. A token from an integration is a bot; when a person owns that integration
   * (a personal integration), `ownerId` is that person.
   */
  async me(): Promise<{ id: string; name: string; bot: boolean; ownerId: string | null }> {
    if (!this.meCache) {
      const m = await this.client.me();
      const owner = m?.type === 'bot' && m?.bot?.owner?.type === 'user' ? normId(m.bot.owner.user?.id) : null;
      this.meCache = { id: normId(m?.id) ?? String(m?.id ?? ''), name: String(m?.name ?? 'me'), bot: m?.type === 'bot', ownerId: owner ?? null };
    }
    return this.meCache;
  }

  /** The employee's Notion person id: config user_id, else the owner of a personal-integration token, else the token's user. */
  async userId(): Promise<string> {
    if (this.config.userId) return this.config.userId;
    const me = await this.me();
    return me.ownerId ?? me.id;
  }

  /** True when the token is a bot with no person behind it and user_id isn't set: nothing can be assigned to it. */
  async needsUserId(): Promise<boolean> {
    if (this.config.userId) return false;
    const me = await this.me();
    return me.bot && !me.ownerId;
  }

  /** Ids that count as "the employee": the token's own user and the employee's person id. */
  async selfIds(): Promise<Set<string>> {
    return new Set([(await this.me()).id, await this.userId()]);
  }

  async schema(force = false): Promise<Schema> {
    if (!force && this.schemaCache && this.now() - this.schemaCache.at < SCHEMA_TTL_MS) return this.schemaCache.value;
    const ds = await this.client.getDataSource(this.requireDataSource());
    const props: Record<string, Json> = ds?.properties ?? {};
    const titleProperty = Object.entries(props).find(([, p]) => p?.type === 'title')?.[0];
    if (!titleProperty) throw new Error('the board has no title property');
    const a = props[this.config.assigneeProperty];
    if (!a) throw new Error(`the board has no "${this.config.assigneeProperty}" property (config assignee_property)`);
    if (a.type !== 'people') throw new Error(`"${this.config.assigneeProperty}" is a ${a.type} property, not people (config assignee_property)`);
    const s = props[this.config.statusProperty];
    if (!s) throw new Error(`the board has no "${this.config.statusProperty}" property (config status_property)`);
    if (s.type !== 'status' && s.type !== 'select') throw new Error(`"${this.config.statusProperty}" is a ${s.type} property, not status or select (config status_property)`);
    const statusOptions = ((s[s.type]?.options ?? []) as Json[]).map((o) => String(o?.name ?? '')).filter(Boolean);
    const value: Schema = { titleProperty, statusType: s.type, statusOptions, properties: props };
    this.schemaCache = { at: this.now(), value };
    return value;
  }

  async users(): Promise<Person[]> {
    if (this.usersCache && this.now() - this.usersCache.at < USERS_TTL_MS) return this.usersCache.value;
    const list = await this.client.listUsers();
    const value = list.map((u: Json) => ({
      id: normId(u?.id) ?? String(u?.id ?? ''),
      name: String(u?.name ?? ''),
      email: typeof u?.person?.email === 'string' ? u.person.email : null,
      type: String(u?.type ?? ''),
    }));
    this.usersCache = { at: this.now(), value };
    return value;
  }

  async nameOf(id: string | null | undefined, hint?: unknown): Promise<string> {
    if (typeof hint === 'string' && hint) return hint;
    if (!id) return 'unknown';
    const n = normId(id) ?? id;
    try {
      const u = (await this.users()).find((p) => p.id === n);
      if (u?.name) return u.name;
    } catch { /* fall back to the id */ }
    return n;
  }

  /**
   * A person's name, email or id → their Notion user id. Exact (case-insensitive) name or email first,
   * then a unique prefix of the name (e.g. a first name). Never guesses: ambiguous or unknown names throw.
   */
  async resolvePerson(who: string): Promise<{ id: string; name: string }> {
    const q = who.trim().replace(/^@/, '');
    const asId = normId(q);
    if (asId) return { id: asId, name: await this.nameOf(asId) };
    const people = (await this.users()).filter((u) => u.type === 'person');
    const lc = q.toLowerCase();
    const exact = people.filter((u) => u.name.toLowerCase() === lc || (u.email ?? '').toLowerCase() === lc);
    if (exact.length === 1) return { id: exact[0]!.id, name: exact[0]!.name };
    const prefix = exact.length > 1 ? exact : people.filter((u) => u.name.toLowerCase().startsWith(lc));
    if (prefix.length === 1) return { id: prefix[0]!.id, name: prefix[0]!.name };
    if (prefix.length > 1) throw new Error(`"${q}" matches several people: ${prefix.map((u) => u.name).join(', ')}. Use the full name or email.`);
    throw new Error(`no one in Notion is called "${q}". Use a full name, an email or a Notion user id.`);
  }

  /** Render one property value as plain text. */
  async propText(p: Json): Promise<string> {
    if (!p || typeof p !== 'object') return '';
    const v = p[p.type];
    switch (p.type) {
      case 'title': case 'rich_text': return plain(v);
      case 'number': return v == null ? '' : String(v);
      case 'select': case 'status': return v?.name ?? '';
      case 'multi_select': return Array.isArray(v) ? v.map((o: Json) => o?.name).filter(Boolean).join(', ') : '';
      case 'date': return v ? (v.end ? `${v.start} → ${v.end}` : String(v.start ?? '')) : '';
      case 'people': return Array.isArray(v) ? (await Promise.all(v.map((u: Json) => this.nameOf(u?.id, u?.name)))).join(', ') : '';
      case 'checkbox': return v ? 'yes' : 'no';
      case 'url': case 'email': case 'phone_number': return v ?? '';
      case 'created_time': case 'last_edited_time': return v ?? '';
      case 'created_by': case 'last_edited_by': return this.nameOf(v?.id, v?.name);
      case 'unique_id': return v ? `${v.prefix ? `${v.prefix}-` : ''}${v.number}` : '';
      case 'formula': return v ? String(v[v.type] ?? (v.type === 'date' ? v.date?.start : '') ?? '') : '';
      case 'relation': return Array.isArray(v) ? `${v.length} linked page${v.length === 1 ? '' : 's'}` : '';
      case 'files': return Array.isArray(v) ? v.map((f: Json) => f?.name).filter(Boolean).join(', ') : '';
      case 'rollup': return v?.type === 'number' ? String(v.number ?? '') : v?.type === 'array' ? `${(v.array ?? []).length} items` : '';
      default: return '';
    }
  }

  async summary(page: Json): Promise<TaskSummary> {
    const s = await this.schema();
    const props = page?.properties ?? {};
    const people = props[this.config.assigneeProperty]?.people;
    return {
      id: normId(page?.id) ?? String(page?.id),
      url: String(page?.url ?? ''),
      title: plain(props[s.titleProperty]?.title) || '(untitled)',
      status: (await this.propText(props[this.config.statusProperty])) || '',
      assignees: Array.isArray(people) ? await Promise.all(people.map((u: Json) => this.nameOf(u?.id, u?.name))) : [],
      created_by: await this.nameOf(page?.created_by?.id),
      last_edited: String(page?.last_edited_time ?? ''),
    };
  }

  /** True when the page is a row of the configured board. */
  isOnBoard(page: Json): boolean {
    const p = page?.parent ?? {};
    const ds = normId(p.data_source_id);
    return !!ds && ds === normId(this.requireDataSource());
  }

  /** Fetch a task by id or URL; refuses pages that are not on the board. */
  async page(ref: string): Promise<Json> {
    const id = parseTaskRef(ref);
    if (!id) throw new Error(`"${ref}" is not a Notion page id or URL`);
    this.requireDataSource();
    const page = await this.client.getPage(id);
    if (!this.isOnBoard(page)) throw new Error('that page is not a task on the board; this tool only works on board tasks');
    if (page?.in_trash || page?.archived) throw new Error('that task is in the trash');
    return page;
  }

  async bodyText(pageId: string, max = BODY_MAX): Promise<{ text: string; truncated: boolean }> {
    const blocks = await this.client.blockChildren(pageId);
    const lines: string[] = [];
    let n = 0;
    for (const b of blocks) {
      const t = plain(b?.[b?.type]?.rich_text);
      let line: string;
      switch (b?.type) {
        case 'heading_1': line = `# ${t}`; break;
        case 'heading_2': line = `## ${t}`; break;
        case 'heading_3': line = `### ${t}`; break;
        case 'bulleted_list_item': line = `- ${t}`; break;
        case 'numbered_list_item': line = `${++n}. ${t}`; break;
        case 'to_do': line = `[${b.to_do?.checked ? 'x' : ' '}] ${t}`; break;
        case 'code': line = '```\n' + t + '\n```'; break;
        case 'quote': line = `> ${t}`; break;
        case 'divider': line = '---'; break;
        case 'bookmark': case 'embed': case 'link_preview': line = String(b[b.type]?.url ?? ''); break;
        case 'child_page': line = `(sub-page: ${b.child_page?.title ?? ''})`; break;
        default: line = t;
      }
      if (b?.type !== 'numbered_list_item') n = 0;
      if (line) lines.push(line);
    }
    const text = lines.join('\n');
    return text.length > max ? { text: text.slice(0, max), truncated: true } : { text, truncated: false };
  }

  async comments(pageId: string): Promise<TaskComment[]> {
    const self = await this.selfIds();
    const raw = await this.client.listComments(pageId);
    return Promise.all(raw.map(async (c: Json) => {
      const author = normId(c?.created_by?.id) ?? '';
      return {
        id: String(c?.id ?? ''),
        author_id: author,
        author_name: await this.nameOf(author),
        created_time: String(c?.created_time ?? ''),
        text: plain(c?.rich_text),
        by_me: self.has(author) || this.postedComments.has(String(c?.id)),
      };
    }));
  }

  async detail(page: Json, bodyMax = BODY_MAX): Promise<TaskDetail> {
    const sum = await this.summary(page);
    const properties: Record<string, string> = {};
    for (const [k, v] of Object.entries(page?.properties ?? {})) {
      const t = await this.propText(v);
      if (t) properties[k] = t;
    }
    const [body, comments] = await Promise.all([this.bodyText(sum.id, bodyMax), this.comments(sum.id)]);
    return { ...sum, properties, body: body.text, body_truncated: body.truncated, comments };
  }

  /** Post a comment: mentions first, then the Markdown text as Notion rich text. */
  async comment(pageId: string, text: string, mentionIds: string[]): Promise<string> {
    const rich: Json[] = [];
    if (mentionIds.length) {
      for (const id of mentionIds) rich.push({ type: 'mention', mention: { user: { id } } });
      rich.push({ type: 'text', text: { content: ' ' } });
    }
    for (const s of toNotionRichText(text, commentItemCap(mentionIds.length)).segments) {
      rich.push({
        type: 'text',
        text: { content: s.text, ...(s.link ? { link: { url: s.link } } : {}) },
        ...(s.annotations ? { annotations: s.annotations } : {}),
      });
    }
    const res = await this.client.createComment(pageId, rich);
    const id = typeof res?.id === 'string' ? res.id : '';
    if (id) this.postedComments.add(id);
    return id;
  }

  /** The board's open tasks assigned to `assigneeId` (status not in done_statuses), newest edit first. */
  async openTasksOf(assigneeId: string, limit = Infinity): Promise<Json[]> {
    const s = await this.schema();
    const filter = {
      and: [
        { property: this.config.assigneeProperty, people: { contains: assigneeId } },
        ...this.config.doneStatuses.map((d) => ({ property: this.config.statusProperty, [s.statusType]: { does_not_equal: d } })),
      ],
    };
    return this.client.queryDataSource(this.requireDataSource(), { filter, sorts: [{ timestamp: 'last_edited_time', direction: 'descending' }] }, limit);
  }

  /** True when a raw Notion comment @mentions one of `ids`. */
  static mentions(c: Json, ids: Set<string>): boolean {
    return Array.isArray(c?.rich_text) && c.rich_text.some((r: Json) => r?.type === 'mention' && r.mention?.type !== 'page' && ids.has(normId(r.mention?.user?.id) ?? ''));
  }
}
