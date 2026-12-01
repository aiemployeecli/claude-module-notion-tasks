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

## Install (CAIO)

1. **Token.** Use a Notion token that acts as the employee: her own integration or access token. Share the task board with it. Then, in your own terminal, never in Slack:
   ```sh
   fly secrets set NOTION_TOKEN=... -a globex-claude-ava
   ```
2. **Install.** In the machine's bot DM:
   ```text
   install notion-tasks v0.1.0
   ```
   Check the summary (commit, egress `api.notion.com`, the four actions, secret `NOTION_TOKEN`), then confirm. The machine restarts.
3. **Configure.** In the bot DM, each command shows a diff to confirm:
   ```text
   config notion-tasks data_source_id "<the board's data source id>"
   config notion-tasks user_id "a1b2c3d4-0000-4000-8000-000000000001"
   ```
   - `user_id` is the employee's Notion **person** id (above: Ava). It is needed when the token is a bot integration; when the token is her own account it defaults to the token's user, so setting it is harmless.
   - The old "Tasks Tracker" board's data source id was `a1b2c3d4-0000-4000-8000-000000000002`. Use the new board's id if you made a new one: in Notion, open the database's ⋯ menu → *Manage data sources* → copy the data source ID.
4. **Check.** Send `modules` (or `status`). The module reports healthy, or says exactly what's missing: the token, the config, a rejected token, an unshared board, or a missing property.
5. **Playbook.** Give her the [starter playbook](#starter-playbook) by chat, and edit it to taste.

### Config

| Key | Default | Meaning |
|---|---|---|
| `data_source_id` | (none) | The board's Notion data source. Nothing is watched until it is set |
| `user_id` | the token's user | The employee's Notion person id ("assigned to me", "mentions me") |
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

Give this to her in the bot DM, for example: "add a playbook *When a Notion task is assigned to me*: …" followed by the text. Then confirm the diff. Change the people and wording to fit the team; only the CAIO can.

```markdown
# When a Notion task is assigned to me, or someone @mentions me on one

Applies to notion-tasks.task_assigned and notion-tasks.mentioned events.

1. Read the whole task first (title, body, properties and every comment) so I never repeat
   what was already said. If the event says `resent: true`, check whether I already answered.
2. Who I work with on the task: the person who asked for it. That is usually the task's creator,
   or whoever is giving me feedback in the comments. I @mention that person in every comment.
3. New task:
   - If I don't have enough information to do it well, I ask for exactly what's missing, in one
     comment, and stop until they answer.
   - Otherwise I comment briefly that I'm on it, set the status to "In progress" and do the work.
4. Website work: I make the change on a branch and publish it to `staging`. That deploys the
   preview. Then I comment with the preview link, say what I changed, and ask them to review it.
   I set the status to "Review".
5. Feedback (a mention with changes): I make the changes, publish to staging again, and comment
   with what changed and the preview link, asking them to check again.
6. When they say it's good (a mention saying it's approved, "looks good", "go ahead"): I open
   the release PR from staging to main. Then I comment with the PR link, @mentioning the people
   who handle that kind of PR, and ask them to look at it and merge it:
   - Website (staging → main): Alex or Priya.
   I don't merge anything myself. I set the status to "Done" only once the PR is merged, or if they
   tell me to.
7. If I can't do something (no access, an error, unclear), I say so in a comment, @mentioning the
   person, rather than going quiet.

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
