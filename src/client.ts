// Notion REST client: retries, timeouts and token redaction carried over from the old Ava build.

const BASE = 'https://api.notion.com';
export const NOTION_VERSION = '2025-09-03';
const MAX_RETRIES = 3;
const REQUEST_TIMEOUT_MS = 30_000;

export type Json = any;

export class NotionError extends Error {
  constructor(message: string, readonly status: number, readonly code: string) {
    super(message);
  }
}

export interface ClientOpts {
  token: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export class NotionClient {
  private readonly token: string;
  private readonly fetchFn: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly timeoutMs: number;

  constructor(o: ClientOpts) {
    this.token = o.token;
    this.fetchFn = o.fetch ?? globalThis.fetch;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.timeoutMs = o.timeoutMs ?? REQUEST_TIMEOUT_MS;
  }

  /** Remove the token from any text that might reach a log, an error or Claude. */
  redact(text: string): string {
    return this.token ? text.split(this.token).join('***') : text;
  }

  async request(method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown): Promise<Json> {
    for (let attempt = 0; ; attempt++) {
      const fail = (err: unknown): never => {
        const name = (err as { name?: unknown } | null)?.name;
        const why = name === 'TimeoutError' || name === 'AbortError' ? `timed out after ${this.timeoutMs}ms` : errText(err);
        throw new NotionError(this.redact(`notion ${method} ${path.split('?')[0]}: ${why}`), 0, 'network');
      };
      let res: Response;
      try {
        res = await this.fetchFn(BASE + path, {
          method,
          headers: {
            Authorization: `Bearer ${this.token}`,
            'Notion-Version': NOTION_VERSION,
            'Content-Type': 'application/json',
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeoutMs), // also bounds reading the body
        });
      } catch (err) {
        return fail(err);
      }
      if (res.ok) return res.json().catch(fail);
      // A comment POST that fails with a 5xx may still have been saved: retrying would post a duplicate.
      const idempotent = !(method === 'POST' && path.startsWith('/v1/comments'));
      const retryable = res.status === 429 || (res.status >= 500 && idempotent);
      if (retryable && attempt < MAX_RETRIES) {
        const ra = Number(res.headers.get('Retry-After'));
        await this.sleep(res.status === 429 ? (Number.isFinite(ra) && ra > 0 ? ra : 1) * 1000 : 1000 * 2 ** attempt);
        continue;
      }
      let code = '';
      let message = '';
      try {
        const j = (await res.json()) as Json;
        code = String(j?.code ?? '');
        message = typeof j?.message === 'string' ? j.message.slice(0, 300) : '';
      } catch { /* body not JSON */ }
      throw new NotionError(this.redact(`notion ${method} ${path.split('?')[0]}: ${res.status} ${code}${message ? ` (${message})` : ''}`.trim()), res.status, code);
    }
  }

  /** Follow next_cursor. `limit` stops early once that many results are collected. */
  async paged(method: 'GET' | 'POST', path: string, body?: Record<string, unknown>, limit = Infinity): Promise<Json[]> {
    const out: Json[] = [];
    let cursor: string | undefined;
    do {
      let res: Json;
      if (method === 'POST') res = await this.request('POST', path, { ...body, ...(cursor ? { start_cursor: cursor } : {}) });
      else res = await this.request('GET', path + (cursor ? `${path.includes('?') ? '&' : '?'}start_cursor=${encodeURIComponent(cursor)}` : ''));
      out.push(...(Array.isArray(res?.results) ? res.results : []));
      cursor = res?.has_more ? res.next_cursor ?? undefined : undefined;
    } while (cursor && out.length < limit);
    return out.slice(0, limit);
  }

  me(): Promise<Json> {
    return this.request('GET', '/v1/users/me');
  }

  listUsers(): Promise<Json[]> {
    return this.paged('GET', '/v1/users?page_size=100');
  }

  getDataSource(id: string): Promise<Json> {
    return this.request('GET', `/v1/data_sources/${id}`);
  }

  queryDataSource(id: string, body: Record<string, unknown>, limit = Infinity): Promise<Json[]> {
    return this.paged('POST', `/v1/data_sources/${id}/query`, { page_size: Math.min(100, limit), ...body }, limit);
  }

  getPage(id: string): Promise<Json> {
    return this.request('GET', `/v1/pages/${id}`);
  }

  updatePage(id: string, properties: Record<string, unknown>): Promise<Json> {
    return this.request('PATCH', `/v1/pages/${id}`, { properties });
  }

  blockChildren(id: string): Promise<Json[]> {
    return this.paged('GET', `/v1/blocks/${id}/children?page_size=100`, undefined, 500);
  }

  /** Page-level comments, oldest first. */
  listComments(pageId: string): Promise<Json[]> {
    return this.paged('GET', `/v1/comments?block_id=${pageId}&page_size=100`);
  }

  createComment(pageId: string, richText: Json[]): Promise<Json> {
    return this.request('POST', '/v1/comments', { parent: { page_id: pageId }, rich_text: richText });
  }
}
