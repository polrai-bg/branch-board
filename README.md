# Branch Board

A local web page that lists every branch across your GitHub repos, which agent made it (Claude, Cursor, Codex, and others), its base, and whether it is merged, in review, or still in progress. Read-only, apart from `git fetch --prune` and the **Done** button. Runs on your Mac at `http://127.0.0.1:4747`.

Visual direction lives in `DESIGN.md`: warm paper chrome, Claude Desktop calm, GitKraken-style scannable status.

## Setup

Requirements: Node 20+, Git 2.40+, a GitHub fine-grained personal access token.

The port is set once, in `package.json` under `config.port` (default 4747). Change it there and everything else follows.

1. `npm install`
2. Copy `branchboard.config.example.json` to `branchboard.config.json` and fill in your GitHub owner and repos. Each repo lists the branches that count as a base, in order.
3. Create `.env.local` with one line: `GITHUB_TOKEN=github_pat_...`. The token needs read access to Contents, Pull requests, Issues, and Metadata on each listed repo.
4. `npm run dev` and open `http://127.0.0.1:4747`.

Comparisons are kept in memory by commit, so a refresh only asks GitHub about branches that moved. If GitHub rate limits the board, it stops calling until the time GitHub gives and shows the last good data.

The app refuses to start without `branchboard.config.json`. It refreshes from GitHub every `refreshMinutes` (default 2). The page shows the cached snapshot on load, then refreshes, and polls every 30 seconds.

## Statuses

First match wins:

| Status | Rule |
| --- | --- |
| Merged | A PR from the branch is merged and no newer PR is open, or it has a PR and zero commits not in its base |
| Conflicts | Open PR that GitHub says cannot merge cleanly |
| Open PR | Open PR that can merge, or GitHub has not decided yet |
| Unsaved | A local work copy has uncommitted edits |
| Unpushed | A local branch has commits that are not on its GitHub branch |
| Local only | The branch exists on this Mac and was never pushed |
| WIP | No open PR, at least one commit not in its base. Flagged Stale after `staleDays` without a commit |
| Empty | No PR and zero commits of its own |
| Base | A configured base branch, such as `main` or `development`. It is not unfinished work |

**Hide merged** keeps a merged branch visible while it has uncommitted edits, unpushed commits, or open tasks.

Unsaved, Unpushed, and Local only are the Unfinished local group. The Where column says GitHub, Local, or Both.

Click a row to see the last 5 commits, the merge base, and the raw record. Repo, agent, status, flag, search, and Hide merged are remembered in this browser.

**Done** deletes a branch on GitHub and on this Mac. If it has commits that are not in a base or a merged PR, or a PR is still open, the board lists what would be lost and asks again. It refuses when the branch is checked out in any worktree, or when it changed on GitHub since the last fetch.

## Repos

**Repos** lists what is configured. **Remove** drops one. The last remaining repo stays. **Add…** picks one git folder. **Scan…** lists the git repos directly inside a work folder so you can check the ones to add. A repo name comes from the GitHub `origin` remote when there is one, otherwise from the folder name. `bases` is whichever of `main` and `development` exist.

## Desktop icon

`Branch Board.app` opens `launcher/index.html` in Chrome. **Start** runs the board and then opens `http://127.0.0.1:4747`. If the board is already running, **Start** just opens it. Drag the app to the Desktop or the Dock.

The board answers only at `127.0.0.1`, `localhost`, or `[::1]`. A request sent to any other host name gets a 403.

## Stay running

`npm run install-service` writes `~/Library/LaunchAgents/local.branchboard.plist`. The board starts at login on `http://127.0.0.1:4747` and launchd starts it again if it exits. It still refreshes every `refreshMinutes` (default 2). `npm run uninstall-service` removes the agent.

Logs go to `.branchboard/logs/`.

## Flags

Flags sit next to the status and can stack.

| Flag | Rule |
| --- | --- |
| Orphan | Not merged, no linked issue, and the branch prefix is not in `exemptPrefixes` |
| Overlap | Two or more unmerged branches in the same repo link to the same issue and do not each carry a distinct attempt ID (`a1`, `a2`, right after the issue number) |
| Stalled review | Open PR with no new commit or PR activity in `stalledReviewDays` (default 3) |
| Stale | WIP with no commits in `staleDays` (default 7) |
| Issue closed | The linked issue is closed and the branch is not merged |
| Tasks open | The row has at least one incomplete task from Claude Code or a checklist |

A branch's issue is the first of: a `branchOverrides` entry with `issue`, the PR's closing reference in the same repo, `issuePattern` on the branch name, then `#123` in the newest commit message. The message counts only when the branch has commits of its own: an untouched branch's newest commit belongs to its base, so a squash message like `Title (#21)` there does not link it.

## Tasks

The board reads task lists that agents already write. It does not become a second tracker.

| Source | What it reads |
| --- | --- |
| Claude Code | Task files under `claudeConfigDir/tasks/` (default `~/.claude`). A session list is tied to a repo and branch through the session transcript's `cwd` and `gitBranch`. |
| Linked issues and PRs | Checkbox lines under `Acceptance criteria` or `Remaining work`. Checkboxes under `Reuse check` are ignored. The newest `## Handoff` comment is included for issues with an unmerged branch. |
| Claude sessions | When `claude` is on the PATH, each refresh runs `claude agents --json` (10s timeout). Row detail shows the session state and summary. A session in Needs input puts its row in the inbox. |

Cursor to-dos are not read from disk. Cursor work reaches the board through the issue checklist.

Optional config:

- `claudeConfigDir`: folder that contains `tasks/` and `projects/`. Defaults to `~/.claude`, or `CLAUDE_CONFIG_DIR`. Set to `null` to turn the Claude Code source off.
- `taskLists`: ties a named shared list (no transcript) to a repo and branch.

The table has a Tasks column (`2 of 5`, or the in-progress `activeForm`). Row detail lists each task with a source tag. View: Tasks groups open tasks by repo then branch. A Merged row with open tasks gets the Tasks open flag and stays in the inbox.

## Daily counts

Each refresh stores that day's flag counts, per repo, in `.branchboard/cache.db`. The last refresh of the day replaces that day's rows. Read them at `/api/counts` or with `npm run counts`. The Tasks open metric is the number of unique open tasks.

For branches with no PR, the base is guessed: the configured base with the fewest commits between it and the branch tip wins. Those rows say "guessed".

A branch squash-merged by hand without a PR shows as WIP. Hide it with a `branchOverrides` entry and `"ignore": true`. Use `"agent": "..."` in the same list to label a branch by hand, and `"issue": 12` to link a branch to an issue by hand.

`exemptPrefixes` lists branch prefixes that never get the Orphan flag. `issuePattern` is a regular expression whose first group is the issue number in a branch name. `stalledReviewDays` is how long an open PR can sit without activity before it is flagged. `repos[].localPath` is the folder on this Mac, or `null` when the repo is cloud-only. A missing folder is named in the error banner and that repo's local rows are skipped. `git fetch --prune` runs before the local scan. If the fetch fails, the banner says so and the scan continues with the remote-tracking refs already on disk.

## Keeping personal data out of the repo

`branchboard.config.json`, `.env.local`, and `.branchboard/` are git-ignored. `npm install` points Git at `.githooks/`, whose pre-commit hook runs `gitleaks` and blocks any staged file containing the owner, a repo name, or a local path from your real config.

## Tests

`npm test`

## Work-item workflow

`workflow/` is a generic kit another repository can copy: agent instructions, a GitHub issue template, a handoff comment, a `commit-msg` hook, and a pull request check. `workflow/README.md` says where each file goes.

## License

AGPL-3.0-only.
