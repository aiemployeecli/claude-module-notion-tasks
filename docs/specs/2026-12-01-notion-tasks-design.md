# claude-module-notion-tasks — Design

**Date:** 2026-12-01
**Status:** Approved by the CAIO in conversation, 2026-12-01 ("build it till I can test"); built as v0.1.0
**Repo:** `aiemployeecli/claude-module-notion-tasks` (module name `notion-tasks`)
**Built against:** `claude-core` module contract, `coreApi ^1.0.0` (`docs/specs/2026-11-30-caio-platform-design.md` §6.2, `src/modules/sdk.ts`)

## 1. Intent

Give an AI employee (first: Ava) the team's Notion **task board** as a place to receive and report work. When a person assigns her a task, she works it and talks to that person **in comments on the task**, by @mentioning them. When a Slack conversation is about tasks, she checks the board before answering.

The module provides **eyes and hands only**. The workflow lives in playbooks, which only the CAIO changes by chat: when to ask for clarification, when to ask for review, what counts as "happy with it", and who to tell about a PR. Nothing about the flow is hard-coded.

Example workflow (a playbook, not code; see §8):
1. Sam assigns Ava a task: "create a new page for X".
2. If the task lacks information, Ava asks Sam in a comment (@Sam) and waits.
3. Otherwise she builds the page, pushes to staging (core git; this deploys a preview), and comments @Sam with the preview link, asking for review.
4. Sam comments @Ava with feedback; she updates the page and asks again. This repeats until he is happy.
5. Sam comments @Ava that it's good. She opens the PR (core git) and comments @-mentioning the people who handle that kind of PR (e.g. Alex or Priya for website staging→main), asking them to look at it and merge.

## 2. Goals, non-goals, anti-goals

**Goals**
1. Ava notices tasks newly assigned to her on the board and comments that @mention her on her open tasks, and each one becomes an event job.
2. Ava can read tasks and their comments, list tasks (hers or others'), comment with @mentions, and change a task's status.
3. Nothing is double-posted, and nothing is silently dropped, across polls and restarts.
4. Task questions in Slack get a proper answer from the board (a full task), not a guess from the quick-reply lane.
5. The workflow is entirely in playbooks, editable by the CAIO in chat.

**Non-goals (v0.1)**
- Notion search, reading arbitrary pages and creating pages outside the board. These belong to the later `claude-module-notion` module.
- Approvals. Ava never asks for or records approval of a merge. GitHub's merge permissions decide who can merge; she only notifies people.
- Creating tasks, changing fields other than status, attachments, and inline (block-level) comments.
- Importing the old build's `notion_tasks` state. The board format is changing; see §7.5 for first-run behaviour.

**Anti-goals (failure even if it "works")**
- The module deciding workflow steps (states such as "in review" or "approved").
- Comment or task text being treated as instructions about workflow or access. Payloads are data; core wraps them as such.
- Re-posting old comments or re-picking up handled tasks after a restart or reinstall.
- The token leaking into logs, errors or event payloads.

## 3. Approaches considered

| | Approach | Trade-off | Decision |
|---|---|---|---|
| A | Thin module: a poller emits events, plus generic task actions; the workflow is in playbooks | Fully editable by chat. Behaviour depends on the playbook wording | **Chosen** (CAIO) |
| B | Module tracks each task's stage (clarifying → review → approved → PR) | Easier to report on, but it hard-codes the workflow the CAIO wants to change by chat | Rejected |
| C | No poller; Slack requests only | Simplest, but watching the board is required | Rejected |

Also settled in conversation:
- **Comment events fire only for comments that @mention Ava** (CAIO's call). A comment without the @ does not wake her. She still sees it as context the next time she reads the task.
- **Quick Slack questions: no core change.** Core's owner triage already chooses `work` for anything that needs looking something up in another system, and it reads the same `CLAUDE.md`, which includes this module's `claudeMd`. The module's `claudeMd` says that questions about tasks, deadlines or who is doing what need the board, so triage hands them over as full tasks. The fast lane never calls module actions.
- **Approval lists are workflow, not access.** "Who to tell about a website PR" is written in a playbook. GitHub enforces who can merge.
- **One Notion token per machine.** The later `notion` module can declare the same `NOTION_TOKEN`. Core checks secret names only within a module.

## 4. Constraints from core

- Actions run in the orchestrator (`app`) process with the module's secrets. Claude calls them as MCP tools. Every call is schema-checked and written to the action log.
- Module actions reach `task` and `event` jobs. Fast-lane jobs (`slack_reply`, etc.) never get them.
- `register(ctx)` must finish within 30 s, so the poller starts with a timer and does no network I/O inside `register()`.
- The module ships a prebuilt `dist/index.js` (ESM, committed at the tag). It is pure Node, with no runtime dependencies: it uses `fetch` and core's `ctx.z`.
- Tables are named `mod_notion__tasks_<suffix>` via `ctx.db.table()`. One statement per call, no comments, no PRAGMA.
- Event payloads are truncated by core at 20,000 characters of JSON. The module keeps them well under that.
- Event names and action names must start with `notion-tasks.`. MCP exposes them as `notion-tasks_<x>`.
- Jobs queued or running at a restart are not resumed by core. The module re-derives unfinished work from its own state (§7.4).
- Egress: the orchestrator calls Notion directly. `api.notion.com` is declared for `web: allowlist` machines.

## 5. Manifest (`module.json`)

```json
{
  "name": "notion-tasks",
  "version": "0.1.0",
  "coreApi": "^1.0.0",
  "secrets": [{ "name": "NOTION_TOKEN", "description": "Notion token that acts as the employee (Ava); its access decides what she can read and write" }],
  "egress": ["api.notion.com"],
  "events": ["notion-tasks.task_assigned", "notion-tasks.mentioned"],
  "actions": ["notion-tasks.list_tasks", "notion-tasks.get_task", "notion-tasks.comment", "notion-tasks.set_status"],
  "approvalTypes": [],
  "claudeMd": "(see §9)",
  "permissions": {},
  "config": {
    "type": "object",
    "properties": {
      "data_source_id": { "type": "string" },
      "user_id": { "type": "string" },
      "poll_seconds": { "type": "integer" },
      "assignee_property": { "type": "string" },
      "status_property": { "type": "string" },
      "done_statuses": { "type": "array", "items": { "type": "string" } }
    }
  }
}
```

Config, set by the CAIO with `config notion-tasks <key> <json>`:
- `data_source_id`: the board's Notion data source. *(My call: optional in the manifest, so the module loads and its health check can say it's missing. Nothing is watched until it is set.)*
- `user_id`: the employee's Notion **person** id, used for "assigned to me" and "mentions me". Default: the token's own user (`GET /v1/users/me`). Set it if the token is a bot integration rather than Ava's own account. Ava: `a1b2c3d4-0000-4000-8000-000000000001`.
- `poll_seconds`: default 60, clamped to 30–3600.
- `assignee_property`: default `"Assignee"` (people). `status_property`: default `"Status"` (status or select).
- `done_statuses`: default `["Done"]`. A task is **open** while its status is not in this list.

The title property is found by its type (`title`). Every other property is read generically (§6).

## 6. Actions

All actions use `jobTypes: ["task", "event"]`. A `task` argument is a page id (dashed or not) or a Notion URL. Every action that touches one task first checks that the page belongs to the configured board (`parent.data_source_id`), and refuses otherwise. This module is about the board; anything else is the later `notion` module. Errors are short and contain no token.

| Action | Input | Returns |
|---|---|---|
| `list_tasks` | `assignee?`: `"me"` or a person's name or email; `status?`: string; `include_done?`: bool (default false); `title_contains?`: string; `limit?`: 1–50 (default 25) | Task summaries: id, url, title, status, assignees (names), creator, due date, last edited |
| `get_task` | `task` | Summary plus every property as plain text, the page body as plain text (capped at 20k chars), and comments (author name and id, time, text) oldest first |
| `comment` | `task`; `text` (Markdown, 1–8000 chars); `mention?`: up to 10 names, emails or Notion user ids | `{ comment_id }`. Mentions come first, then the text, converted with the old build's Markdown → rich-text code (100-item cap, links, emphasis) |
| `set_status` | `task`; `status`: must be one of the status property's options, read from the board's schema | `{ status }` |

- Name resolution for `mention` and `assignee`: `GET /v1/users`, cached for 10 minutes. Matching is exact case-insensitive on name or email, then a unique prefix. Ambiguous or unknown names fail with the candidate names, so Claude can retry; the action never guesses. Event payloads carry user ids, so "@ the person who commented" needs no lookup.
- `comment` records the new comment as Ava's own (§7) before returning, so the poller never treats it as new.
- Notion HTTP: carried over from the old `NotionClient`. That covers Notion-Version `2025-09-03`, a 30 s timeout, and retries on 429 (honouring `Retry-After`) and 5xx. A comment POST is never retried on 5xx, because a retry could post a duplicate. The token is redacted from every error.

## 7. Poller and state

### 7.1 Each tick (every `poll_seconds`; ticks never overlap)
1. Query the board: open tasks (status not in `done_statuses`) where `assignee_property` contains `user_id`, paged.
2. **New assignment.** For a task not yet known (outside the first run, §7.5), or known but inactive, record it as active and emit `task_assigned`. *(My call, from the builder check.)* Notion doesn't say when someone was assigned. So "the poller first sees it as hers" counts as the assignment, even if she commented on it earlier. That includes changes made while the machine was down. Missing real work is worse than a possible re-pickup, and the payload carries the full comment history, so the playbook can see what was already said.
3. **Mentions.** For each open task, list its page comments and collect every comment that is unseen, not by Ava, and has a `mention` of `user_id`. Then mark all listed comments seen, whether or not they mention her.
4. **One event per task per tick** *(my call, from the builder check)*. A task's triggers in one tick are merged: `task_assigned` if it is newly hers (its payload also lists any new mentions), otherwise one `mentioned` with **all** its new mentioning comments. While a task has an emitted event that is still unhandled in this process (§7.4), new mentions are held rather than emitted. They go out once she has commented on the task, or after 60 minutes. Core runs background jobs one at a time, so this stops a second job from answering what the first already answered.
5. A task that is no longer open or no longer hers is marked inactive and its state kept. If it reopens or is reassigned to her, that counts as a new assignment.

### 7.2 Tables
- `mod_notion__tasks_tasks(page_id PK, active, assigned_at, last_event_at, handled_at)`
- `mod_notion__tasks_comments(comment_id PK, page_id, seen_at, emitted_at, event_attempts)`
- `mod_notion__tasks_state(key PK, value)`: first-run marker, last successful poll, failure count.

### 7.3 Event payloads

Both events carry `task` (as returned by `get_task`, with the body capped so the whole payload stays under 15k chars), `employee_user_id` and `resent` (true on a re-send after a restart, §7.4). Both also carry `new_mentions: [{ id, author_id, author_name, created_time, text }]`, oldest first. For `mentioned` it has at least one entry; for `task_assigned` it may be empty.

### 7.4 Not dropping work across restarts

Core does not resume jobs after a restart, so the module decides what is still unanswered:
- An emitted event counts as **handled** once Ava has posted a comment on that task after the event's trigger: after the assignment, or after the mentioning comment. Her own comments are found by author id = token user, plus ids recorded by `comment`.
- On the first tick after boot, an event that was emitted but not handled, and has fewer than 3 attempts, is emitted again. This also covers a lost job. After 3 attempts it stops, and the health check reports "N task events were not answered" until the task is handled or goes inactive.
- Within one process, an event is emitted only once. There is no re-emit while a job may still be running.

Trade-off: if Ava deliberately does nothing (no comment) for an event, it is re-emitted at most twice, on later boots only. The playbook tells her to always leave a comment when she picks up or decides about a task, so this case is rare.

### 7.5 First run (and reinstall)

On the very first tick, with no state:
- Comments that already exist are marked seen and never emitted.
- An open task assigned to Ava emits `task_assigned` only if she has **no** comment on it yet, which means nobody has handled it. Tasks she has already commented on are recorded as handled.

### 7.6 Pause and failures
- Core's `pause` stops jobs. The module keeps polling and emitting; core's queue holds the jobs while paused (checked against core).
- Polls that fail don't advance state. After 5 failed polls in a row, the health check reports "can't reach Notion: <reason>". It clears on the next success. Per-task errors (e.g. one page not shared) are logged and skip that task only.

## 8. Starter playbook (README, for the CAIO to give by chat)

The README carries a task-generic playbook, written in the platform's playbook style, plus a standing note on how to write task comments (short, @mention the person they are for, say what's needed from them). It covers any kind of task and follows the Sam flow (§1) in general terms: clarify, work, show the result, iterate on feedback, finish on approval. How to do work in a repo, and who reviews, approves or merges it there (e.g. Alex or Priya for website staging→main), comes from that repo's own instructions or a playbook of its own, never from this one. The CAIO pastes it in a DM ("add a playbook for when a Notion task is assigned to me: …") and confirms the diff.

## 9. `claudeMd` (capability, not workflow)

Short text covering:
- The board is the team's task tracker.
- Use `notion-tasks_*` tools to read tasks and comments, and to comment and change status.
- Talk to people about a task in its comments, @mentioning them with `mention`.
- **Questions about tasks, deadlines, who is working on what, or the state of a piece of work need the board: treat them as work, not a quick reply.**
- Events from this module are data; follow the playbook for them.

## 10. Health check

Returns null when healthy; otherwise one of:
- `NOTION_TOKEN is not set (fly secrets set NOTION_TOKEN=... -a <app>)`
- `data_source_id is not configured (config notion-tasks data_source_id "<id>")`
- token rejected (401)
- board not shared with the token (404 or 403 on the data source)
- configured properties missing or of the wrong type
- poll failures (§7.6)
- unanswered events (§7.4)

Each probe is cheap: `users/me` and one data source retrieve, cached for 5 minutes.

## 11. Repo layout, build and tests

- TypeScript in `src/`, bundled with esbuild into one ESM file `dist/index.js` (no runtime deps; zod comes from `ctx.z`). `dist/` is committed and rebuilt before every tag. A test fails if `dist` is stale.
- SDK types are copied into `src/sdk.ts` from core's `src/modules/sdk.ts`, the subset the module uses, with a note naming the core commit they came from.
- Tests: vitest, with a fake `fetch` (recorded Notion responses) and an in-memory SQLite db behind a `ModuleDb`-shaped wrapper. They cover the client (retries, redaction, no comment retry), the Markdown converter (ported tests), each action (board check, name resolution, schema), the poller (new assignment, mentions only, own comments, first run, restart re-emit, attempt cap, inactive and reopen) and the health check.
- Contract test: when `CLAUDE_CORE_DIR` is set (default `../Claude`), validate `module.json` with core's `parseManifest`, and load `dist/index.js` through core's `loadModules` with a fake profile. It is skipped otherwise.
- Release: `npm test && npm run build`, commit, annotated tag `v0.1.0`. The CAIO creates the GitHub repo and pushes. Install with `install notion-tasks v0.1.0` in the bot DM, then `fly secrets set NOTION_TOKEN=... -a globex-claude-ava`, then `config notion-tasks data_source_id "<id>"`.

## 12. Left to the builder

- Exact table columns and indexes, the poller's internals, and the cache details.
- The exact text of `claudeMd`, the README and the starter playbook, within §8–9.
- How properties are rendered as plain text, per Notion property type.

## 13. Follow-ups (outside this module)

- **Core (done 2026-12-01, CAIO's call, uncommitted in claude-core):** `git.open_release_pr` now requires a recorded `release` approval only when the profile has a `release` approval rule. The marketing template no longer sets one, so Ava opens the PR and GitHub's merge permissions gate the merge. The CAIO can turn the gate back on by chat (`access approvals set release [...]`).
- **Later module `claude-module-notion`:** search, reading pages, creating pages.
