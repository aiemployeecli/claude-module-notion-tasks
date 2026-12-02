// Built from src/ by `npm run build`. Do not edit by hand.

// src/markdown.ts
var MAX_SEGMENT = 2e3;
var MAX_RICH_TEXT_ITEMS = 100;
var commentItemCap = (mentionCount) => Math.max(1, MAX_RICH_TEXT_ITEMS - (mentionCount ? mentionCount + 1 : 0));
var HR_TEXT = "\u2014\u2014\u2014";
function inline(line, base = {}) {
  const out = [];
  let buf = "";
  const flush = () => {
    if (buf) out.push({ text: buf, ...Object.keys(base).length ? { annotations: { ...base } } : {} });
    buf = "";
  };
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === "\\" && i + 1 < line.length && /[\\`*_[\]()#]/.test(line[i + 1]) && !/(^|[^A-Za-z0-9])[A-Za-z]:$/.test(buf)) {
      buf += line[i + 1];
      i += 2;
      continue;
    }
    if (ch === "`") {
      const end = line.indexOf("`", i + 1);
      if (end > i + 1) {
        flush();
        out.push({ text: line.slice(i + 1, end), annotations: { ...base, code: true } });
        i = end + 1;
        continue;
      }
    }
    if (line.startsWith("**", i)) {
      const end = line.indexOf("**", i + 2);
      if (end > i + 2) {
        flush();
        out.push(...inline(line.slice(i + 2, end), { ...base, bold: true }));
        i = end + 2;
        continue;
      }
    }
    if (ch === "*" && line[i + 1] !== void 0 && !/[\s*]/.test(line[i + 1]) && !(i > 0 && /[\w/]/.test(line[i - 1]))) {
      let end = line.indexOf("*", i + 1);
      while (end !== -1 && !(end > i + 1 && !/\s/.test(line[end - 1]) && !/\w/.test(line[end + 1] ?? ""))) end = line.indexOf("*", end + 1);
      if (end !== -1) {
        flush();
        out.push(...inline(line.slice(i + 1, end), { ...base, italic: true }));
        i = end + 1;
        continue;
      }
    }
    if (ch === "[") {
      const m = /^\[([^\]\n]+)\]\((https?:\/\/(?:[^\s()]|\([^\s()]*\))+)\)/.exec(line.slice(i));
      if (m) {
        flush();
        for (const s of inline(m[1], base)) out.push({ ...s, link: m[2] });
        i += m[0].length;
        continue;
      }
    }
    buf += ch;
    i++;
  }
  flush();
  return out;
}
function chunk(text) {
  const out = [];
  let i = 0;
  while (i < text.length) {
    let end = Math.min(i + MAX_SEGMENT, text.length);
    if (end < text.length) {
      const c = text.charCodeAt(end - 1);
      if (c >= 55296 && c <= 56319) end--;
    }
    out.push(text.slice(i, end));
    i = end;
  }
  return out;
}
function toNotionRichText(md, maxItems = MAX_RICH_TEXT_ITEMS) {
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  const segs = [];
  let inFence = false;
  lines.forEach((raw, idx) => {
    if (idx > 0) segs.push({ text: "\n" });
    if (/^\s*```[\w+#.-]*\s*$/.test(raw)) {
      inFence = !inFence;
      return;
    }
    if (inFence) {
      if (raw) segs.push({ text: raw, annotations: { code: true } });
      return;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(raw)) {
      segs.push({ text: HR_TEXT });
      return;
    }
    const h = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(raw);
    if (h) {
      segs.push(...inline(h[1], { bold: true }));
      return;
    }
    const b = /^(\s*)[-*+]\s+(.*)$/.exec(raw);
    if (b) {
      segs.push({ text: `${b[1]}\u2022 ` }, ...inline(b[2]));
      return;
    }
    segs.push(...inline(raw));
  });
  const merged = [];
  for (const s of segs) {
    if (!s.text) continue;
    const prev = merged[merged.length - 1];
    if (prev && !prev.annotations && !prev.link && !s.annotations && !s.link) prev.text += s.text;
    else merged.push({ ...s });
  }
  if (merged.length === 0) merged.push({ text: "\u2014" });
  const cap = Math.max(1, Math.floor(maxItems));
  const est = (len) => Math.ceil(len / (MAX_SEGMENT - 1));
  const suffixLen = new Array(merged.length + 1).fill(0);
  for (let k = merged.length - 1; k >= 0; k--) suffixLen[k] = suffixLen[k + 1] + merged[k].text.length;
  let headCount = 0;
  let best = -1;
  for (let k = 0; k <= merged.length; k++) {
    if (headCount + est(suffixLen[k]) <= cap) best = k;
    if (k < merged.length) {
      headCount += est(merged[k].text.length);
      if (headCount > cap) break;
    }
  }
  let finalSegs;
  if (best >= 0) {
    const head = merged.slice(0, best);
    const tailText = merged.slice(best).map((s) => s.text).join("");
    finalSegs = [...head, ...tailText ? [{ text: tailText }] : []];
  } else {
    let all = merged.map((s) => s.text).join("").slice(0, cap * (MAX_SEGMENT - 1) - 1);
    const c = all.charCodeAt(all.length - 1);
    if (c >= 55296 && c <= 56319) all = all.slice(0, -1);
    finalSegs = [{ text: all + "\u2026" }];
  }
  const segments = [];
  for (const s of finalSegs) for (const t of chunk(s.text)) segments.push({ ...s, text: t });
  return { segments, plain: segments.map((s) => s.text).join("") };
}

// src/board.ts
var UUID_RE = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;
function normId(s) {
  if (typeof s !== "string" || !UUID_RE.test(s.trim())) return null;
  const h = s.trim().replace(/-/g, "").toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
function parseTaskRef(ref) {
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
  const m = /([0-9a-f]{32})$/i.exec(path.replace(/\/+$/, ""));
  return m ? normId(m[1]) : null;
}
function parseConfig(raw) {
  const str = (v) => typeof v === "string" && v.trim() ? v.trim() : null;
  const poll = typeof raw.poll_seconds === "number" && Number.isFinite(raw.poll_seconds) ? raw.poll_seconds : 60;
  const done = Array.isArray(raw.done_statuses) ? raw.done_statuses.filter((s) => typeof s === "string" && s.trim() !== "") : [];
  return {
    dataSourceId: str(raw.data_source_id) ? normId(raw.data_source_id) ?? str(raw.data_source_id) : null,
    userId: str(raw.user_id) ? normId(raw.user_id) ?? str(raw.user_id) : null,
    pollSeconds: Math.min(3600, Math.max(30, Math.round(poll))),
    assigneeProperty: str(raw.assignee_property) ?? "Assignee",
    statusProperty: str(raw.status_property) ?? "Status",
    doneStatuses: done.length ? done : ["Done"]
  };
}
var plain = (rt) => Array.isArray(rt) ? rt.map((r) => r?.plain_text ?? "").join("") : "";
var SCHEMA_TTL_MS = 10 * 6e4;
var USERS_TTL_MS = 10 * 6e4;
var BODY_MAX = 2e4;
var Board = class {
  constructor(client, config, now = Date.now) {
    this.client = client;
    this.config = config;
    this.now = now;
  }
  client;
  config;
  now;
  schemaCache = null;
  usersCache = null;
  meCache = null;
  /** Ids of comments this module posted (set by comment(); the poller also persists them). */
  postedComments = /* @__PURE__ */ new Set();
  requireDataSource() {
    if (!this.config.dataSourceId) throw new Error('the board is not configured: the CAIO sets it with `config notion-tasks data_source_id "<id>"`');
    return this.config.dataSourceId;
  }
  /**
   * The token's own Notion user. A token from an integration is a bot; when a person owns that integration
   * (a personal integration), `ownerId` is that person.
   */
  async me() {
    if (!this.meCache) {
      const m = await this.client.me();
      const owner = m?.type === "bot" && m?.bot?.owner?.type === "user" ? normId(m.bot.owner.user?.id) : null;
      this.meCache = { id: normId(m?.id) ?? String(m?.id ?? ""), name: String(m?.name ?? "me"), bot: m?.type === "bot", ownerId: owner ?? null };
    }
    return this.meCache;
  }
  /** The employee's Notion person id: config user_id, else the owner of a personal-integration token, else the token's user. */
  async userId() {
    if (this.config.userId) return this.config.userId;
    const me = await this.me();
    return me.ownerId ?? me.id;
  }
  /** True when the token is a bot with no person behind it and user_id isn't set: nothing can be assigned to it. */
  async needsUserId() {
    if (this.config.userId) return false;
    const me = await this.me();
    return me.bot && !me.ownerId;
  }
  /** Ids that count as "the employee": the token's own user and the employee's person id. */
  async selfIds() {
    return /* @__PURE__ */ new Set([(await this.me()).id, await this.userId()]);
  }
  async schema(force = false) {
    if (!force && this.schemaCache && this.now() - this.schemaCache.at < SCHEMA_TTL_MS) return this.schemaCache.value;
    const ds = await this.client.getDataSource(this.requireDataSource());
    const props = ds?.properties ?? {};
    const titleProperty = Object.entries(props).find(([, p]) => p?.type === "title")?.[0];
    if (!titleProperty) throw new Error("the board has no title property");
    const a = props[this.config.assigneeProperty];
    if (!a) throw new Error(`the board has no "${this.config.assigneeProperty}" property (config assignee_property)`);
    if (a.type !== "people") throw new Error(`"${this.config.assigneeProperty}" is a ${a.type} property, not people (config assignee_property)`);
    const s = props[this.config.statusProperty];
    if (!s) throw new Error(`the board has no "${this.config.statusProperty}" property (config status_property)`);
    if (s.type !== "status" && s.type !== "select") throw new Error(`"${this.config.statusProperty}" is a ${s.type} property, not status or select (config status_property)`);
    const statusOptions = (s[s.type]?.options ?? []).map((o) => String(o?.name ?? "")).filter(Boolean);
    const value = { titleProperty, statusType: s.type, statusOptions, properties: props };
    this.schemaCache = { at: this.now(), value };
    return value;
  }
  async users() {
    if (this.usersCache && this.now() - this.usersCache.at < USERS_TTL_MS) return this.usersCache.value;
    const list = await this.client.listUsers();
    const value = list.map((u) => ({
      id: normId(u?.id) ?? String(u?.id ?? ""),
      name: String(u?.name ?? ""),
      email: typeof u?.person?.email === "string" ? u.person.email : null,
      type: String(u?.type ?? "")
    }));
    this.usersCache = { at: this.now(), value };
    return value;
  }
  async nameOf(id, hint) {
    if (typeof hint === "string" && hint) return hint;
    if (!id) return "unknown";
    const n = normId(id) ?? id;
    try {
      const u = (await this.users()).find((p) => p.id === n);
      if (u?.name) return u.name;
    } catch {
    }
    return n;
  }
  /**
   * A person's name, email or id → their Notion user id. Exact (case-insensitive) name or email first,
   * then a unique prefix of the name (e.g. a first name). Never guesses: ambiguous or unknown names throw.
   */
  async resolvePerson(who) {
    const q = who.trim().replace(/^@/, "");
    const asId = normId(q);
    if (asId) return { id: asId, name: await this.nameOf(asId) };
    const people = (await this.users()).filter((u) => u.type === "person");
    const lc = q.toLowerCase();
    const exact = people.filter((u) => u.name.toLowerCase() === lc || (u.email ?? "").toLowerCase() === lc);
    if (exact.length === 1) return { id: exact[0].id, name: exact[0].name };
    const prefix = exact.length > 1 ? exact : people.filter((u) => u.name.toLowerCase().startsWith(lc));
    if (prefix.length === 1) return { id: prefix[0].id, name: prefix[0].name };
    if (prefix.length > 1) throw new Error(`"${q}" matches several people: ${prefix.map((u) => u.name).join(", ")}. Use the full name or email.`);
    throw new Error(`no one in Notion is called "${q}". Use a full name, an email or a Notion user id.`);
  }
  /** Render one property value as plain text. */
  async propText(p) {
    if (!p || typeof p !== "object") return "";
    const v = p[p.type];
    switch (p.type) {
      case "title":
      case "rich_text":
        return plain(v);
      case "number":
        return v == null ? "" : String(v);
      case "select":
      case "status":
        return v?.name ?? "";
      case "multi_select":
        return Array.isArray(v) ? v.map((o) => o?.name).filter(Boolean).join(", ") : "";
      case "date":
        return v ? v.end ? `${v.start} \u2192 ${v.end}` : String(v.start ?? "") : "";
      case "people":
        return Array.isArray(v) ? (await Promise.all(v.map((u) => this.nameOf(u?.id, u?.name)))).join(", ") : "";
      case "checkbox":
        return v ? "yes" : "no";
      case "url":
      case "email":
      case "phone_number":
        return v ?? "";
      case "created_time":
      case "last_edited_time":
        return v ?? "";
      case "created_by":
      case "last_edited_by":
        return this.nameOf(v?.id, v?.name);
      case "unique_id":
        return v ? `${v.prefix ? `${v.prefix}-` : ""}${v.number}` : "";
      case "formula":
        return v ? String(v[v.type] ?? (v.type === "date" ? v.date?.start : "") ?? "") : "";
      case "relation":
        return Array.isArray(v) ? `${v.length} linked page${v.length === 1 ? "" : "s"}` : "";
      case "files":
        return Array.isArray(v) ? v.map((f) => f?.name).filter(Boolean).join(", ") : "";
      case "rollup":
        return v?.type === "number" ? String(v.number ?? "") : v?.type === "array" ? `${(v.array ?? []).length} items` : "";
      default:
        return "";
    }
  }
  async summary(page) {
    const s = await this.schema();
    const props = page?.properties ?? {};
    const people = props[this.config.assigneeProperty]?.people;
    return {
      id: normId(page?.id) ?? String(page?.id),
      url: String(page?.url ?? ""),
      title: plain(props[s.titleProperty]?.title) || "(untitled)",
      status: await this.propText(props[this.config.statusProperty]) || "",
      assignees: Array.isArray(people) ? await Promise.all(people.map((u) => this.nameOf(u?.id, u?.name))) : [],
      created_by: await this.nameOf(page?.created_by?.id),
      last_edited: String(page?.last_edited_time ?? "")
    };
  }
  /** True when the page is a row of the configured board. */
  isOnBoard(page) {
    const p = page?.parent ?? {};
    const ds = normId(p.data_source_id);
    return !!ds && ds === normId(this.requireDataSource());
  }
  /** Fetch a task by id or URL; refuses pages that are not on the board. */
  async page(ref) {
    const id = parseTaskRef(ref);
    if (!id) throw new Error(`"${ref}" is not a Notion page id or URL`);
    this.requireDataSource();
    const page = await this.client.getPage(id);
    if (!this.isOnBoard(page)) throw new Error("that page is not a task on the board; this tool only works on board tasks");
    if (page?.in_trash || page?.archived) throw new Error("that task is in the trash");
    return page;
  }
  async bodyText(pageId, max = BODY_MAX) {
    const blocks = await this.client.blockChildren(pageId);
    const lines = [];
    let n = 0;
    for (const b of blocks) {
      const t = plain(b?.[b?.type]?.rich_text);
      let line;
      switch (b?.type) {
        case "heading_1":
          line = `# ${t}`;
          break;
        case "heading_2":
          line = `## ${t}`;
          break;
        case "heading_3":
          line = `### ${t}`;
          break;
        case "bulleted_list_item":
          line = `- ${t}`;
          break;
        case "numbered_list_item":
          line = `${++n}. ${t}`;
          break;
        case "to_do":
          line = `[${b.to_do?.checked ? "x" : " "}] ${t}`;
          break;
        case "code":
          line = "```\n" + t + "\n```";
          break;
        case "quote":
          line = `> ${t}`;
          break;
        case "divider":
          line = "---";
          break;
        case "bookmark":
        case "embed":
        case "link_preview":
          line = String(b[b.type]?.url ?? "");
          break;
        case "child_page":
          line = `(sub-page: ${b.child_page?.title ?? ""})`;
          break;
        default:
          line = t;
      }
      if (b?.type !== "numbered_list_item") n = 0;
      if (line) lines.push(line);
    }
    const text = lines.join("\n");
    return text.length > max ? { text: text.slice(0, max), truncated: true } : { text, truncated: false };
  }
  async comments(pageId) {
    const self = await this.selfIds();
    const raw = await this.client.listComments(pageId);
    return Promise.all(raw.map(async (c) => {
      const author = normId(c?.created_by?.id) ?? "";
      return {
        id: String(c?.id ?? ""),
        author_id: author,
        author_name: await this.nameOf(author),
        created_time: String(c?.created_time ?? ""),
        text: plain(c?.rich_text),
        by_me: self.has(author) || this.postedComments.has(String(c?.id))
      };
    }));
  }
  async detail(page, bodyMax = BODY_MAX) {
    const sum = await this.summary(page);
    const properties = {};
    for (const [k, v] of Object.entries(page?.properties ?? {})) {
      const t = await this.propText(v);
      if (t) properties[k] = t;
    }
    const [body, comments] = await Promise.all([this.bodyText(sum.id, bodyMax), this.comments(sum.id)]);
    return { ...sum, properties, body: body.text, body_truncated: body.truncated, comments };
  }
  /** Post a comment: mentions first, then the Markdown text as Notion rich text. */
  async comment(pageId, text, mentionIds) {
    const rich = [];
    if (mentionIds.length) {
      for (const id2 of mentionIds) rich.push({ type: "mention", mention: { user: { id: id2 } } });
      rich.push({ type: "text", text: { content: " " } });
    }
    for (const s of toNotionRichText(text, commentItemCap(mentionIds.length)).segments) {
      rich.push({
        type: "text",
        text: { content: s.text, ...s.link ? { link: { url: s.link } } : {} },
        ...s.annotations ? { annotations: s.annotations } : {}
      });
    }
    const res = await this.client.createComment(pageId, rich);
    const id = typeof res?.id === "string" ? res.id : "";
    if (id) this.postedComments.add(id);
    return id;
  }
  /** The board's open tasks assigned to `assigneeId` (status not in done_statuses), newest edit first. */
  async openTasksOf(assigneeId, limit = Infinity) {
    const s = await this.schema();
    const filter = {
      and: [
        { property: this.config.assigneeProperty, people: { contains: assigneeId } },
        ...this.config.doneStatuses.map((d) => ({ property: this.config.statusProperty, [s.statusType]: { does_not_equal: d } }))
      ]
    };
    return this.client.queryDataSource(this.requireDataSource(), { filter, sorts: [{ timestamp: "last_edited_time", direction: "descending" }] }, limit);
  }
  /** True when a raw Notion comment @mentions one of `ids`. */
  static mentions(c, ids) {
    return Array.isArray(c?.rich_text) && c.rich_text.some((r) => r?.type === "mention" && r.mention?.type !== "page" && ids.has(normId(r.mention?.user?.id) ?? ""));
  }
};

// src/actions.ts
var JOB_TYPES = ["task", "event"];
function buildActions(z, board, hooks) {
  const task = z.string().min(1).max(500).describe("The task: its Notion page id or URL");
  const listTasks = {
    name: "notion-tasks.list_tasks",
    description: `List tasks on the team's Notion task board, most recently edited first. Defaults: open tasks (not done) of anyone. Filter by assignee ("me", a person's name or email), status and title text.`,
    input: z.object({
      assignee: z.string().min(1).max(200).optional().describe(`"me", or a person's name or email`),
      status: z.string().min(1).max(100).optional().describe("Only tasks with exactly this status"),
      include_done: z.boolean().optional().describe("Also include done tasks (default false)"),
      title_contains: z.string().min(1).max(200).optional(),
      limit: z.number().int().min(1).max(50).optional().describe("Default 25")
    }),
    jobTypes: JOB_TYPES,
    async handler(input, ctx) {
      const s = await board.schema();
      const and = [];
      if (input.assignee) {
        const id = input.assignee.trim().toLowerCase() === "me" ? await board.userId() : (await board.resolvePerson(input.assignee)).id;
        and.push({ property: board.config.assigneeProperty, people: { contains: id } });
      }
      if (input.status) {
        if (s.statusOptions.length && !s.statusOptions.includes(input.status)) {
          throw new Error(`"${input.status}" is not a status on the board; statuses are: ${s.statusOptions.join(", ")}`);
        }
        and.push({ property: board.config.statusProperty, [s.statusType]: { equals: input.status } });
      } else if (!input.include_done) {
        for (const d of board.config.doneStatuses) and.push({ property: board.config.statusProperty, [s.statusType]: { does_not_equal: d } });
      }
      if (input.title_contains) and.push({ property: s.titleProperty, title: { contains: input.title_contains } });
      const limit = input.limit ?? 25;
      const pages = await board.client.queryDataSource(
        board.config.dataSourceId,
        { ...and.length ? { filter: { and } } : {}, sorts: [{ timestamp: "last_edited_time", direction: "descending" }] },
        limit
      );
      const tasks = await Promise.all(pages.map((p) => board.summary(p)));
      ctx.log(`listed ${tasks.length} task(s)`);
      return { tasks, statuses: s.statusOptions };
    }
  };
  const getTask = {
    name: "notion-tasks.get_task",
    description: "Read one task on the board: its properties, page body (as text) and comments, oldest first. by_me marks your own comments.",
    input: z.object({ task }),
    jobTypes: JOB_TYPES,
    async handler(input, ctx) {
      const page = await board.page(input.task);
      const d = await board.detail(page);
      ctx.log(`read task "${d.title}" (${d.id})`);
      return d;
    }
  };
  const comment = {
    name: "notion-tasks.comment",
    description: "Post a comment on a task. Use it to talk to people about the task: @mention them with `mention` (names, emails or Notion user ids; they are notified). `text` may use simple Markdown (bold, italic, code, links, bullet lists).",
    input: z.object({
      task,
      text: z.string().min(1).max(8e3),
      mention: z.array(z.string().min(1).max(200)).max(10).optional().describe("People to @mention at the start of the comment")
    }),
    jobTypes: JOB_TYPES,
    async handler(input, ctx) {
      const page = await board.page(input.task);
      const people = [];
      for (const who of input.mention ?? []) people.push(await board.resolvePerson(who));
      const ids = [...new Set(people.map((p) => p.id))];
      if (!ctx.isLive()) throw new Error("job is no longer live; nothing was posted");
      const pageId = normId(page.id);
      const id = await board.comment(pageId, input.text, ids);
      if (id) hooks.onOwnComment(pageId, id);
      const sum = await board.summary(page);
      ctx.log(`commented on "${sum.title}" (${pageId})${people.length ? ` mentioning ${people.map((p) => p.name).join(", ")}` : ""}`);
      return { comment_id: id, mentioned: people.map((p) => p.name), task_url: sum.url };
    }
  };
  const setStatus = {
    name: "notion-tasks.set_status",
    description: "Change a task's status. The status must be one of the board's options (list_tasks returns them).",
    input: z.object({ task, status: z.string().min(1).max(100) }),
    jobTypes: JOB_TYPES,
    async handler(input, ctx) {
      const s = await board.schema(true);
      if (!s.statusOptions.includes(input.status)) {
        throw new Error(`"${input.status}" is not a status on the board; statuses are: ${s.statusOptions.join(", ")}`);
      }
      const page = await board.page(input.task);
      if (!ctx.isLive()) throw new Error("job is no longer live; nothing was changed");
      const before = await board.propText(page?.properties?.[board.config.statusProperty]);
      await board.client.updatePage(normId(page.id), { [board.config.statusProperty]: { [s.statusType]: { name: input.status } } });
      const sum = await board.summary(page);
      ctx.log(`status of "${sum.title}" (${sum.id}): ${before || "(none)"} \u2192 ${input.status}`);
      return { status: input.status, previous: before };
    }
  };
  return [listTasks, getTask, comment, setStatus];
}

// src/client.ts
var BASE = "https://api.notion.com";
var NOTION_VERSION = "2025-09-03";
var MAX_RETRIES = 3;
var REQUEST_TIMEOUT_MS = 3e4;
var NotionError = class extends Error {
  constructor(message, status, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
  status;
  code;
};
var errText = (e) => e instanceof Error ? e.message : String(e);
var NotionClient = class {
  token;
  fetchFn;
  sleep;
  timeoutMs;
  constructor(o) {
    this.token = o.token;
    this.fetchFn = o.fetch ?? globalThis.fetch;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.timeoutMs = o.timeoutMs ?? REQUEST_TIMEOUT_MS;
  }
  /** Remove the token from any text that might reach a log, an error or Claude. */
  redact(text) {
    return this.token ? text.split(this.token).join("***") : text;
  }
  async request(method, path, body) {
    for (let attempt = 0; ; attempt++) {
      const fail = (err) => {
        const name = err?.name;
        const why = name === "TimeoutError" || name === "AbortError" ? `timed out after ${this.timeoutMs}ms` : errText(err);
        throw new NotionError(this.redact(`notion ${method} ${path.split("?")[0]}: ${why}`), 0, "network");
      };
      let res;
      try {
        res = await this.fetchFn(BASE + path, {
          method,
          headers: {
            Authorization: `Bearer ${this.token}`,
            "Notion-Version": NOTION_VERSION,
            "Content-Type": "application/json"
          },
          body: body === void 0 ? void 0 : JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeoutMs)
          // also bounds reading the body
        });
      } catch (err) {
        return fail(err);
      }
      if (res.ok) return res.json().catch(fail);
      const idempotent = !(method === "POST" && path.startsWith("/v1/comments"));
      const retryable = res.status === 429 || res.status >= 500 && idempotent;
      if (retryable && attempt < MAX_RETRIES) {
        const ra = Number(res.headers.get("Retry-After"));
        await this.sleep(res.status === 429 ? (Number.isFinite(ra) && ra > 0 ? ra : 1) * 1e3 : 1e3 * 2 ** attempt);
        continue;
      }
      let code = "";
      let message = "";
      try {
        const j = await res.json();
        code = String(j?.code ?? "");
        message = typeof j?.message === "string" ? j.message.slice(0, 300) : "";
      } catch {
      }
      throw new NotionError(this.redact(`notion ${method} ${path.split("?")[0]}: ${res.status} ${code}${message ? ` (${message})` : ""}`.trim()), res.status, code);
    }
  }
  /** Follow next_cursor. `limit` stops early once that many results are collected. */
  async paged(method, path, body, limit = Infinity) {
    const out = [];
    let cursor;
    do {
      let res;
      if (method === "POST") res = await this.request("POST", path, { ...body, ...cursor ? { start_cursor: cursor } : {} });
      else res = await this.request("GET", path + (cursor ? `${path.includes("?") ? "&" : "?"}start_cursor=${encodeURIComponent(cursor)}` : ""));
      out.push(...Array.isArray(res?.results) ? res.results : []);
      cursor = res?.has_more ? res.next_cursor ?? void 0 : void 0;
    } while (cursor && out.length < limit);
    return out.slice(0, limit);
  }
  me() {
    return this.request("GET", "/v1/users/me");
  }
  listUsers() {
    return this.paged("GET", "/v1/users?page_size=100");
  }
  getDataSource(id) {
    return this.request("GET", `/v1/data_sources/${id}`);
  }
  queryDataSource(id, body, limit = Infinity) {
    return this.paged("POST", `/v1/data_sources/${id}/query`, { page_size: Math.min(100, limit), ...body }, limit);
  }
  getPage(id) {
    return this.request("GET", `/v1/pages/${id}`);
  }
  updatePage(id, properties) {
    return this.request("PATCH", `/v1/pages/${id}`, { properties });
  }
  blockChildren(id) {
    return this.paged("GET", `/v1/blocks/${id}/children?page_size=100`, void 0, 500);
  }
  /** Page-level comments, oldest first. */
  listComments(pageId) {
    return this.paged("GET", `/v1/comments?block_id=${pageId}&page_size=100`);
  }
  createComment(pageId, richText) {
    return this.request("POST", "/v1/comments", { parent: { page_id: pageId }, rich_text: richText });
  }
};

// src/poller.ts
var EVENT_ASSIGNED = "notion-tasks.task_assigned";
var EVENT_MENTIONED = "notion-tasks.mentioned";
var MAX_ATTEMPTS = 3;
var HOLD_MS = 60 * 6e4;
var UNHEALTHY_AFTER = 5;
var PAYLOAD_BUDGET = 15e3;
var Poller = class {
  constructor(d) {
    this.d = d;
    this.now = d.now ?? Date.now;
  }
  d;
  running = false;
  now;
  /** Pages whose current event was emitted by this process (never re-sent while a job may still run). */
  emittedHere = /* @__PURE__ */ new Set();
  failures = 0;
  lastError = "";
  lastSuccess = 0;
  /** One poll. Never throws; failures are counted for the health check. Overlapping calls are skipped. */
  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      await this.poll();
      this.failures = 0;
      this.lastError = "";
      this.lastSuccess = this.now();
    } catch (e) {
      this.failures++;
      this.lastError = this.d.board.client.redact(e instanceof Error ? e.message : String(e));
      this.d.log.warn(`poll failed (${this.failures} in a row): ${this.lastError}`);
    } finally {
      this.running = false;
    }
  }
  async poll() {
    const { board, store } = this.d;
    const userId = await board.userId();
    const self = await board.selfIds();
    const pages = await board.openTasksOf(userId);
    const firstRun = store.getState("initialized") !== "1" || store.getState("user_id") !== userId;
    const open = /* @__PURE__ */ new Set();
    for (const page of pages) {
      const id = normId(page?.id);
      if (!id) continue;
      open.add(id);
      try {
        await this.handleTask(page, id, self, firstRun);
      } catch (e) {
        this.d.log.warn(`task ${id} skipped this poll: ${board.client.redact(e instanceof Error ? e.message : String(e))}`);
      }
    }
    for (const id of store.activeTaskIds()) if (!open.has(id)) store.setActive(id, false, this.now());
    if (firstRun) {
      store.setState("initialized", "1");
      store.setState("user_id", userId);
    }
  }
  async handleTask(page, pageId, self, firstRun) {
    const { board, store } = this.d;
    const now = this.now();
    const raw = await board.client.listComments(pageId);
    let hasOwn = false;
    for (const c of raw) {
      const cid = String(c?.id ?? "");
      if (!cid) continue;
      const own = self.has(normId(c?.created_by?.id) ?? "") || board.postedComments.has(cid) || store.isOwnComment(cid);
      hasOwn ||= own;
      store.addComment({ id: cid, pageId, own, mention: !own && Board.mentions(c, self), emitted: firstRun }, now);
    }
    const row = store.task(pageId);
    let assigned = false;
    if (!row) {
      store.setActive(pageId, true, now);
      assigned = !(firstRun && hasOwn);
    } else if (!row.active) {
      store.setActive(pageId, true, now);
      assigned = true;
    }
    const ev = store.event(pageId);
    if (ev && !ev.handled && store.ownCommentAfter(pageId, ev.after_rowid)) {
      store.markHandled(pageId);
      ev.handled = 1;
    }
    const pending = store.pendingMentions(pageId);
    if (assigned) {
      await this.send(page, pageId, "task_assigned", pending);
      return;
    }
    if (pending.length) {
      const busy = ev && !ev.handled && this.emittedHere.has(pageId) && now - ev.emitted_at < HOLD_MS;
      if (!busy) await this.send(page, pageId, "mentioned", pending);
      return;
    }
    if (ev && !ev.handled && !this.emittedHere.has(pageId) && ev.attempts < MAX_ATTEMPTS) {
      await this.send(page, pageId, ev.kind, parseIds(ev.mention_ids), true);
    }
  }
  async send(page, pageId, kind, mentionIds, reemit = false) {
    const { board, store } = this.d;
    const type = kind === "task_assigned" ? EVENT_ASSIGNED : EVENT_MENTIONED;
    const task = await board.detail(page);
    const byId = new Map(task.comments.map((c) => [c.id, c]));
    const mentions = mentionIds.flatMap((id) => {
      const c = byId.get(id);
      return c ? [{ id: c.id, author_id: c.author_id, author_name: c.author_name, created_time: c.created_time, text: c.text }] : [];
    });
    if (type === EVENT_MENTIONED && mentions.length === 0) {
      store.markEmitted(mentionIds);
      if (reemit) store.markHandled(pageId);
      return;
    }
    const payload = fitPayload({ task, new_mentions: mentions, employee_user_id: await board.userId(), resent: reemit });
    this.d.emit({ type, payload });
    this.emittedHere.add(pageId);
    store.markEmitted(mentionIds);
    if (reemit) store.recordReemit(pageId, this.now());
    else store.recordEvent(pageId, kind, mentionIds, this.now());
    this.d.log.info(`${reemit ? "re-sent" : "sent"} ${type} for "${task.title}" (${pageId}) with ${mentions.length} mention(s)`);
  }
  /** Tasks whose event went unanswered MAX_ATTEMPTS times (for the health check). */
  unanswered() {
    return this.d.store.unhandledActive().filter((e) => e.attempts >= MAX_ATTEMPTS && !this.emittedHere.has(e.page_id)).length;
  }
};
var parseIds = (s) => {
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
};
function fitPayload(p) {
  const size = () => JSON.stringify(p).length;
  const t = p.task;
  if (size() <= PAYLOAD_BUDGET) return p;
  const over = size() - PAYLOAD_BUDGET;
  if (t.body.length > 0) {
    const keep = Math.max(1e3, t.body.length - over - 50);
    if (keep < t.body.length) {
      t.body = t.body.slice(0, keep);
      t.body_truncated = true;
    }
  }
  while (size() > PAYLOAD_BUDGET && t.comments.length > 10) t.comments.shift();
  for (const c of t.comments) if (size() > PAYLOAD_BUDGET && c.text.length > 1e3) c.text = `${c.text.slice(0, 1e3)}\u2026`;
  if (size() > PAYLOAD_BUDGET) {
    t.body = t.body.slice(0, 200);
    t.body_truncated = true;
  }
  for (const k of Object.keys(t.properties)) if (size() > PAYLOAD_BUDGET && t.properties[k].length > 300) t.properties[k] = `${t.properties[k].slice(0, 300)}\u2026`;
  return p;
}

// src/store.ts
var Store = class {
  constructor(db) {
    this.db = db;
    this.t = { tasks: db.table("tasks"), comments: db.table("comments"), events: db.table("events"), state: db.table("state") };
    const { tasks, comments, events, state } = this.t;
    db.run(`CREATE TABLE IF NOT EXISTS ${tasks} (page_id TEXT PRIMARY KEY, active INTEGER NOT NULL, assigned_at INTEGER NOT NULL)`);
    db.run(`CREATE TABLE IF NOT EXISTS ${comments} (comment_id TEXT PRIMARY KEY, page_id TEXT NOT NULL, seen_at INTEGER NOT NULL, own INTEGER NOT NULL, mention INTEGER NOT NULL, emitted INTEGER NOT NULL)`);
    db.run(`CREATE INDEX IF NOT EXISTS ${comments}_page ON ${comments} (page_id)`);
    db.run(`CREATE TABLE IF NOT EXISTS ${events} (page_id TEXT PRIMARY KEY, kind TEXT NOT NULL, after_rowid INTEGER NOT NULL, emitted_at INTEGER NOT NULL, attempts INTEGER NOT NULL, handled INTEGER NOT NULL, mention_ids TEXT NOT NULL)`);
    db.run(`CREATE TABLE IF NOT EXISTS ${state} (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  }
  db;
  t;
  getState(key) {
    const r = this.db.get(`SELECT value FROM ${this.t.state} WHERE key = ?`, [key]);
    return r ? r.value : null;
  }
  setState(key, value) {
    this.db.run(`INSERT INTO ${this.t.state} (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [key, value]);
  }
  task(pageId) {
    return this.db.get(`SELECT * FROM ${this.t.tasks} WHERE page_id = ?`, [pageId]);
  }
  activeTaskIds() {
    return this.db.all(`SELECT page_id FROM ${this.t.tasks} WHERE active = 1`).map((r) => r.page_id);
  }
  setActive(pageId, active, now) {
    this.db.run(
      `INSERT INTO ${this.t.tasks} (page_id, active, assigned_at) VALUES (?, ?, ?) ON CONFLICT(page_id) DO UPDATE SET active = excluded.active, assigned_at = CASE WHEN excluded.active = 1 THEN excluded.assigned_at ELSE assigned_at END`,
      [pageId, active ? 1 : 0, now]
    );
  }
  hasComment(commentId) {
    return !!this.db.get(`SELECT 1 AS x FROM ${this.t.comments} WHERE comment_id = ?`, [commentId]);
  }
  /** Record a comment the first time it is seen. Returns false when it was already known. */
  addComment(c, now) {
    const r = this.db.run(
      `INSERT OR IGNORE INTO ${this.t.comments} (comment_id, page_id, seen_at, own, mention, emitted) VALUES (?, ?, ?, ?, ?, ?)`,
      [c.id, c.pageId, now, c.own ? 1 : 0, c.mention ? 1 : 0, c.emitted ? 1 : 0]
    );
    return r.changes > 0;
  }
  /** A comment the employee posted through the comment action (counts as own even before the poller sees it). */
  addOwnComment(pageId, commentId, now) {
    this.db.run(
      `INSERT INTO ${this.t.comments} (comment_id, page_id, seen_at, own, mention, emitted) VALUES (?, ?, ?, 1, 0, 1) ON CONFLICT(comment_id) DO UPDATE SET own = 1`,
      [commentId, pageId, now]
    );
  }
  isOwnComment(commentId) {
    return !!this.db.get(`SELECT 1 AS x FROM ${this.t.comments} WHERE comment_id = ? AND own = 1`, [commentId]);
  }
  /** Mentions of the employee not yet sent in an event, in the order they were first seen. */
  pendingMentions(pageId) {
    return this.db.all(`SELECT comment_id FROM ${this.t.comments} WHERE page_id = ? AND mention = 1 AND emitted = 0 ORDER BY rowid`, [pageId]).map((r) => r.comment_id);
  }
  markEmitted(ids) {
    for (const id of ids) this.db.run(`UPDATE ${this.t.comments} SET emitted = 1 WHERE comment_id = ?`, [id]);
  }
  /** Mark every known comment on the page as already emitted (no events for them). */
  markAllEmitted(pageId) {
    this.db.run(`UPDATE ${this.t.comments} SET emitted = 1 WHERE page_id = ?`, [pageId]);
  }
  maxCommentRowid() {
    const r = this.db.get(`SELECT MAX(rowid) AS m FROM ${this.t.comments}`);
    return r?.m ?? 0;
  }
  /** True when the employee posted a comment on the page that was first seen after `afterRowid`. */
  ownCommentAfter(pageId, afterRowid) {
    return !!this.db.get(`SELECT 1 AS x FROM ${this.t.comments} WHERE page_id = ? AND own = 1 AND rowid > ?`, [pageId, afterRowid]);
  }
  event(pageId) {
    return this.db.get(`SELECT * FROM ${this.t.events} WHERE page_id = ?`, [pageId]);
  }
  /** A new event for the page (replaces any earlier one): attempts = 1, unhandled. */
  recordEvent(pageId, kind, mentionIds, now) {
    this.db.run(
      `INSERT INTO ${this.t.events} (page_id, kind, after_rowid, emitted_at, attempts, handled, mention_ids) VALUES (?, ?, ?, ?, 1, 0, ?)
       ON CONFLICT(page_id) DO UPDATE SET kind = excluded.kind, after_rowid = excluded.after_rowid, emitted_at = excluded.emitted_at, attempts = 1, handled = 0, mention_ids = excluded.mention_ids`,
      [pageId, kind, this.maxCommentRowid(), now, JSON.stringify(mentionIds)]
    );
  }
  /** The same event sent again after a restart. */
  recordReemit(pageId, now) {
    this.db.run(`UPDATE ${this.t.events} SET attempts = attempts + 1, emitted_at = ?, after_rowid = ? WHERE page_id = ?`, [now, this.maxCommentRowid(), pageId]);
  }
  markHandled(pageId) {
    this.db.run(`UPDATE ${this.t.events} SET handled = 1 WHERE page_id = ?`, [pageId]);
  }
  /** Unhandled events on tasks that are still the employee's and open. */
  unhandledActive() {
    return this.db.all(
      `SELECT e.* FROM ${this.t.events} e JOIN ${this.t.tasks} t ON t.page_id = e.page_id WHERE e.handled = 0 AND t.active = 1`
    );
  }
};

// src/index.ts
var HEALTH_TTL_MS = 5 * 6e4;
var FIRST_POLL_MS = 5e3;
function setup(ctx, seams = {}) {
  const now = seams.now ?? Date.now;
  const token = ctx.secrets.NOTION_TOKEN ?? "";
  const config = parseConfig(ctx.config ?? {});
  const client = new NotionClient({ token, ...seams.fetch ? { fetch: seams.fetch } : {}, ...seams.sleep ? { sleep: seams.sleep } : {} });
  const board = new Board(client, config, now);
  const store = new Store(ctx.db);
  for (const def of buildActions(ctx.z, board, { onOwnComment: (pageId, id) => store.addOwnComment(pageId, id, now()) })) {
    ctx.action(def);
  }
  const ready = !!token && !!config.dataSourceId;
  const poller = ready ? new Poller({ board, store, emit: (e) => ctx.emit(e), log: ctx.log, now }) : null;
  let timer;
  let first;
  if (poller && seams.startTimer !== false) {
    first = setTimeout(() => void poller.tick(), FIRST_POLL_MS);
    timer = setInterval(() => void poller.tick(), config.pollSeconds * 1e3);
    first.unref?.();
    timer.unref?.();
    ctx.log.info(`watching the board every ${config.pollSeconds}s`);
  } else if (!ready) {
    ctx.log.warn(`not watching the board: ${!token ? "NOTION_TOKEN is not set" : "data_source_id is not configured"}`);
  }
  let cached = null;
  async function probe() {
    if (!token) return "NOTION_TOKEN is not set (fly secrets set NOTION_TOKEN=... -a <app>)";
    if (!config.dataSourceId) return 'the task board is not configured (config notion-tasks data_source_id "<data source id>")';
    try {
      await board.me();
    } catch (e) {
      if (e instanceof NotionError && e.status === 401) return "Notion rejected NOTION_TOKEN (401): set a valid token";
      return `can't reach Notion: ${client.redact(e instanceof Error ? e.message : String(e))}`;
    }
    if (await board.needsUserId()) {
      return `the Notion token is a workspace integration, so no task can be assigned to it: set the employee's Notion person id with config notion-tasks user_id "<id>"`;
    }
    try {
      await board.schema(true);
    } catch (e) {
      if (e instanceof NotionError && (e.status === 404 || e.status === 403)) return "the task board is not shared with the Notion token (or data_source_id is wrong)";
      return client.redact(e instanceof Error ? e.message : String(e));
    }
    return null;
  }
  async function health() {
    if (!cached || now() - cached.at >= HEALTH_TTL_MS) cached = { at: now(), value: await probe() };
    const problems = cached.value ? [cached.value] : [];
    if (poller && poller.failures >= UNHEALTHY_AFTER) problems.push(`the last ${poller.failures} board polls failed: ${poller.lastError}`);
    const n = poller?.unanswered() ?? 0;
    if (n) problems.push(`${n} task event${n === 1 ? " was" : "s were"} never answered with a comment`);
    return problems.length ? problems.join("; ") : null;
  }
  ctx.healthCheck(health);
  return {
    board,
    store,
    poller,
    health,
    stop() {
      clearTimeout(first);
      clearInterval(timer);
    }
  };
}
async function register(ctx) {
  setup(ctx);
}
export {
  register,
  setup
};
