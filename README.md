# claude-module-notion-tasks

A CAIO platform module (`claude-core`, `coreApi ^1.0.0`) that gives an AI employee the team's **Notion task board**:

- **Watches the board.** When a task is assigned to her, or someone @mentions her in a comment on one of her open tasks, she gets an event job.
- **Reads and reports.** She can list and read tasks, comment with @mentions, and change a task's status.
- **Answers task questions properly.** When a Slack conversation is about tasks, she looks at the board, as a full task, instead of answering from memory.

The module has no workflow of its own. When to ask for clarification, when to ask for review, and who to tell about a PR all live in the machine's **playbooks**, which only the CAIO changes by chat. A starter playbook is [below](#starter-playbook).

Design: [docs/specs/2026-12-01-notion-tasks-design.md](docs/specs/2026-12-01-notion-tasks-design.md).

## What it adds

| | |
|---|---|
| Actions (task and event jobs) | `notion-tasks.list_tasks`, `notion-tasks.get_task`, `notion-tasks.comment`, `notion-tasks.set_status` |
| Events | `notion-tasks.task_assigned`: a task became hers (newly assigned, or reopened). `notion-tasks.mentioned`: new comments that @mention her on one of her open tasks |
| Secret | `NOTION_TOKEN` |
| Egress | `api.notion.com` |
| Approval types | none (GitHub's merge permissions decide who merges; she only notifies people) |

Event payloads hold `task` (title, status, properties, body, every comment with `by_me`), `new_mentions` (`id`, `author_id`, `author_name`, `created_time`, `text`), `employee_user_id`, and `resent` (true when the event is sent again after a restart because it was never answered).

### How the watching works

- The board is polled every `poll_seconds` (default 60).
- **Each task produces at most one event per poll.** Several mentions in one poll arrive together. While her last event on a task is unanswered, new mentions are held until she comments on the task, or for up to an hour.
- **Comments without an @mention of her don't wake her.** She still sees them when she reads the task.
- **What counts as handled.** An event counts as handled once she has commented on the task. If the machine restarts before that, the event is sent again, at most 3 times in all. After that, the health check reports it.
- **First run.** Existing comments are taken as already seen. Open tasks of hers that she has never commented on are picked up. Tasks she has already commented on are left alone.
- **Ownership changes.** A task that is done or no longer hers stops being watched. Reopening or reassigning it to her is a new assignment.
- **Changing who she is.** Setting or changing `user_id` (or an upgrade that resolves a different person) is treated like a first run: open tasks she never commented on are picked up, everything else is baseline.
- **Her own account counts as her.** Comments written in person from the employee's own Notion account count as hers, so they mark a task as handled just like the module's comments do.

## Install (CAIO)

1. **Token.** Use a Notion token that acts as the employee: her own integration or access token. Share the task board with it. Then, in your own terminal, never in Slack:
   ```sh
   fly secrets set NOTION_TOKEN=... -a globex-claude-ava
   ```
2. **Install.** In the machine's bot DM:
   ```text
   install notion-tasks v0.1.1
   ```
   Check the summary (commit, egress `api.notion.com`, the four actions, secret `NOTION_TOKEN`), then confirm. The machine restarts.
3. **Configure.** In the bot DM, each command shows a diff to confirm:
   ```text
   config notion-tasks data_source_id "<the board's data source id>"
   config notion-tasks user_id "a1b2c3d4-0000-4000-8000-000000000001"
   ```
   - `user_id` is the employee's Notion **person** id (above: Ava). If it isn't set, the module works it out: for a personal integration (an integration owned by a person) it's the owner; for her own account's token it's that account. Only a workspace integration needs it set, and the health check says so. Setting it is always safe.
   - The old "Tasks Tracker" board's data source id was `a1b2c3d4-0000-4000-8000-000000000002`. Use the new board's id if you made a new one: in Notion, open the database's ⋯ menu → *Manage data sources* → copy the data source ID.
4. **Check.** Send `modules` (or `status`). The module reports healthy, or says exactly what's missing: the token, the config, a rejected token, an unshared board, or a missing property.
5. **Playbook.** Give her the [starter playbook](#starter-playbook) by chat, and edit it to taste.

### Config

| Key | Default | Meaning |
|---|---|---|
| `data_source_id` | (none) | The board's Notion data source. Nothing is watched until it is set |
| `user_id` | the integration's owner, else the token's user | The employee's Notion person id ("assigned to me", "mentions me"). Needed only for a workspace integration |
| `poll_seconds` | `60` | Poll interval, 30–3600 |
| `assignee_property` | `"Assignee"` | People property holding who the task is for |
| `status_property` | `"Status"` | Status (or select) property |
| `done_statuses` | `["Done"]` | Statuses that mean the task is closed, e.g. `config notion-tasks done_statuses ["Done","Cancelled"]` |

The board needs a title property, a people property (`assignee_property`) and a status or select property (`status_property`). Any other columns are fine and are shown to her as text.

## Testing it on Ava

- **Stop the old machine's Notion work first** if it still runs (`virtual-employee-ava`). It polls the same Tasks Tracker and would pick up the same tasks.
- **Make a throwaway task.** Create one assigned to Ava with a clear request. Within a minute or so, she should comment on it.
- **Mention her.** @mention her in a comment with feedback. A comment without the @ should be ignored.
- **Ask in Slack.** Ask her "what tasks do I have open on the board?". She should treat it as work, look at the board, and answer in the thread.
- **Check the record.** `log what did you do on Notion today?` shows each action from the action log.

## Starter playbook

Give this to her in the bot DM as a plain message (not a command), for example "add a playbook *When a Notion task is assigned to me*: …" followed by the text. Then apply the diff she proposes. Only the CAIO can change it.

It covers any kind of task. It says nothing about how to do a particular kind of work: for work in a repo, she follows that repo's own instructions. Rules for one kind of work, such as who to notify about a website release PR, go in that repo's instructions or in a playbook of their own.

```markdown
# When a Notion task is assigned to me, or someone @mentions me on one

Applies to notion-tasks.task_assigned and notion-tasks.mentioned events.

The board has three statuses: Not started, In progress, Done. Questions, progress, reviews and
approvals all happen in the task's comments.

1. Read the whole task first: title, body, properties and every comment, so I never repeat what
   was already said. If the event says `resent: true`, check whether I already answered.
2. The person I work with is whoever asked for the task: usually its creator, or whoever is giving
   me feedback in the comments. I @mention them in every comment I write.
3. A new task:
   - If I don't have what I need to do it well, I ask for exactly what's missing in one comment,
     and wait for their answer.
   - Otherwise I comment briefly that I'm on it, set the status to "In progress", and start.
4. Doing the work: I use whatever the task needs. When the work is in a repository, I follow that
   repository's own instructions (its CLAUDE.md, README or contributing guide) for how to make,
   check, preview and publish changes, and for who reviews, approves or merges them. If the
   instructions don't cover something I need, I ask in a comment rather than guess.
5. Showing the result: when there is something to look at, I comment with what I did and where
   to see it (a link to the preview, document, pull request or file), and ask them to review it.
   The status stays "In progress" while I wait.
6. Feedback: a mention asking for changes means I make them and comment again with what changed
   and where to see it, asking them to check again. This repeats until they are happy.
7. Approval: when they say it's good ("approved", "looks good", "go ahead"), I do the remaining
   steps the task or the repository's instructions call for. When a step needs someone else (a
   merge, an approval, access I don't have), I @mention the people who handle it, as the
   repository's instructions or the task name them, and say what I need from them. I never merge,
   approve or sign off on anything myself on someone else's behalf.
8. Quick tasks: if the task is only a question or a lookup, I answer it in a comment.
9. Finishing: I set the status to "Done" once nothing is left for me or waiting on someone else
   (for example, the pull request is merged), or when they tell me to. I leave a short closing
   comment saying what was done.
10. If I can't do something (no access, an error, an unclear request), I say so in a comment,
    @mentioning the person, rather than going quiet.

Comments: short, plain language, one clear ask, and always @mention the person the comment is for.
```

## Develop

```sh
npm install
npm test          # unit tests, plus the contract tests against ../Claude (CLAUDE_CORE_DIR) when present
npm run typecheck
npm run build     # bundles src/ into dist/index.js (committed; core loads it as-is)
```

- **Prebuilt bundle.** Core installs a module from the tag's commit and runs the committed `dist/index.js`. It never runs `npm install`, so there are no runtime dependencies; zod comes from core as `ctx.z`.
- **Stale bundle check.** A test fails if `dist/` is out of date with `src/`.
- **SDK types.** `src/sdk.ts` copies the SDK types from claude-core (`coreApi 1.0.0`).

**Release:** `npm test && npm run build`, bump `version` in both `module.json` and `package.json`, commit, then `git tag -a vX.Y.Z -m vX.Y.Z` and push the tag. Install by chat with `install notion-tasks vX.Y.Z`, or `upgrade notion-tasks vX.Y.Z`.
