// Pure rules: agent detection, issue linking, status, flags, sort. No I/O.
import type { Config } from "./config.ts";

export const DEFAULT_ISSUE_PATTERN = String.raw`^(?:[^/]+/)?(\d+)-`;

export type ClosingIssue = { number: number; nameWithOwner: string };

export type PR = {
  number: number;
  url: string;
  state: "OPEN" | "MERGED" | "CLOSED";
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  baseRefName: string;
  // The branch tip the PR had, or was merged at. Missing in snapshots written before this field existed.
  headRefOid?: string;
  // Newest of this and the branch tip is "review activity" for Stalled review.
  // GitHub moves updatedAt on pushes, reviews, comments, and edits.
  updatedAt?: string | null;
  body?: string | null;
  closingIssues?: ClosingIssue[];
};

export type Comparison = { base: string; ahead: number; behind: number; mergeBase: string | null };

export type RemoteBranch = {
  repo: string;
  name: string;
  sha: string;
  committedDate: string;
  message: string;
  authorLogin: string | null;
  authorName: string | null;
  prs: PR[];
  compare: Comparison | null;
  baseGuessed: boolean;
};

export type LocalRecord = {
  repo: string;
  name: string;
  sha: string;
  committedDate: string;
  message: string;
  authorName: string | null;
  dirty: boolean;
  unpushed: number;
  neverPushed: boolean;
  detached: boolean;
  offBranch: boolean;
  localPath: string | null;
  compare: Comparison | null;
  baseGuessed: boolean;
};

export type IssueInfo = {
  repo: string;
  number: number;
  title: string;
  state: "OPEN" | "CLOSED";
  body?: string | null;
  updatedAt?: string | null;
};

export type IssueLink = { number: number; title: string | null; state: "OPEN" | "CLOSED" | null };

export type TaskItem = {
  source: "claude-code" | "issue" | "pr";
  listId: string;
  id: string;
  subject: string;
  status: "pending" | "in_progress" | "completed";
  activeForm: string | null;
  blockedBy: string[];
  owner: string | null;
  repo: string | null;
  branch: string | null;
  issue: number | null;
  updatedAt: string;
};

export type AgentSession = {
  sessionId: string;
  state: string;
  summary: string | null;
  cwd: string | null;
  prUrl: string | null;
  repo: string | null;
  branch: string | null;
  updatedAt: string;
};

export type Where = "GitHub" | "Local" | "Both";

export type Status = "Conflicts" | "Unsaved" | "Unpushed" | "Local only" | "WIP" | "Open PR" | "Empty" | "Merged" | "Base";

export const STATUS_ORDER: Status[] = ["Conflicts", "Unsaved", "Unpushed", "Local only", "WIP", "Open PR", "Empty", "Merged", "Base"];

export const FLAG_ORDER = ["Orphan", "Overlap", "Possible duplicate", "Stalled review", "Stale", "Issue closed", "Tasks open"] as const;

export type Flag = (typeof FLAG_ORDER)[number];

const UNFINISHED_LIST = ["Unsaved", "Unpushed", "Local only"] as const satisfies readonly Status[];

export const UNFINISHED_STATUSES: readonly Status[] = UNFINISHED_LIST;

// Metrics stored once per day. Chip totals are the sum across repos.
export const COUNT_METRICS = ["Orphan", "Overlap", "Stalled review", "Stale", "Issue closed", "Unfinished local", "Empty", "Tasks open"] as const;

export type StatusInput = {
  prs: PR[];
  compare: Comparison | null;
  dirty?: boolean;
  unpushed?: number;
  neverPushed?: boolean;
  detached?: boolean;
  offBranch?: boolean;
};

export type Row = RemoteBranch & {
  agent: string;
  status: Status;
  stale: boolean;
  pr: PR | null;
  daysAgo: number;
  where: Where;
  localPath: string | null;
  issue: IssueLink | null;
  flags: Flag[];
  attempt: string | null;
  dirty: boolean;
  unpushed: number;
  neverPushed: boolean;
  detached: boolean;
  tasks: TaskItem[];
  sessions: AgentSession[];
};

export function openTasks(tasks: readonly TaskItem[]): TaskItem[] {
  return tasks.filter((task) => task.status !== "completed");
}

export function taskColumnLabel(tasks: readonly TaskItem[]): string {
  const open = openTasks(tasks);
  if (open.length === 0) return "";
  const active = open.find((task) => task.status === "in_progress" && task.activeForm);
  if (active?.activeForm) return active.activeForm;
  return `${open.length} of ${tasks.length}`;
}

const AUTHOR_AGENTS: Record<string, string> = {
  "cursor-agent": "Cursor",
  claude: "Claude",
  codex: "Codex",
  "github-actions": "GitHub Actions",
};

export function detectAgent(cfg: Config, b: Pick<RemoteBranch, "repo" | "name" | "message" | "authorLogin" | "authorName">): string {
  const override = cfg.branchOverrides.find((o) => o.repo === b.repo && o.branch === b.name && o.agent);
  if (override?.agent) return override.agent;
  const rule = cfg.agents.find((a) => b.name.startsWith(a.prefix));
  if (rule) return rule.agent;
  if (/co-authored-by:\s*claude/i.test(b.message)) return "Claude";
  for (const who of [b.authorLogin, b.authorName]) {
    const key = who?.toLowerCase().replace(/\[bot\]$/, "");
    if (key && AUTHOR_AGENTS[key]) return AUTHOR_AGENTS[key];
  }
  return "Unknown";
}

// Open PR wins, then merged, then the newest one GitHub returned.
export function pickPR(prs: PR[]): PR | null {
  return prs.find((p) => p.state === "OPEN") ?? prs.find((p) => p.state === "MERGED") ?? prs[0] ?? null;
}

// No PR: the candidate base whose merge base is closest to the branch tip (fewest commits ahead) wins; ties keep config order.
export function pickBase(candidates: Comparison[]): Comparison | null {
  return candidates.reduce<Comparison | null>((best, c) => (!best || c.ahead < best.ahead ? c : best), null);
}

// GitHub's ahead count misses commits that were never pushed. Those are also "not in the base".
function commitsNotInBase(b: StatusInput): number | null {
  const ahead = b.compare?.ahead;
  if (ahead == null) return null;
  if (b.neverPushed) return ahead;
  return ahead + (b.unpushed ?? 0);
}

// The tip commit belongs to this branch only if the branch has commits of its own. An untouched branch's tip is a
// base commit, whose message ("Title (#21)", "Merge pull request #5") must not link the branch to an issue.
export function hasOwnCommits(b: StatusInput): boolean {
  if (b.detached) return Boolean(b.offBranch);
  const ahead = commitsNotInBase(b);
  return ahead != null && ahead > 0;
}

// First match wins. pickPR prefers an open PR, so a branch reused after a merge is judged by its new PR.
// Zero-ahead with no PR at all is Empty, not Merged: an untouched agent branch and a branch
// fast-forward merged by hand look identical by commit count, and the first is far more common. Zero-ahead with a PR is Merged.
export function statusOf(b: StatusInput): Status {
  const pr = pickPR(b.prs);
  const ahead = commitsNotInBase(b);
  if (pr && (pr.state === "MERGED" || ahead === 0)) return "Merged";
  if (pr?.state === "OPEN") return pr.mergeable === "CONFLICTING" ? "Conflicts" : "Open PR";
  if (b.dirty) return "Unsaved";
  if (!b.neverPushed && (b.unpushed ?? 0) > 0) return "Unpushed";
  if (b.neverPushed) return "Local only";
  if (b.detached && b.offBranch) return "WIP";
  if (ahead === 0) return "Empty";
  return "WIP";
}

export function attemptId(name: string): string | null {
  return /^(?:[^/]+\/)?\d+-(a\d+)(?:-|$)/.exec(name)?.[1] ?? null;
}

function patternFor(source: string): RegExp {
  try {
    return new RegExp(source);
  } catch {
    return new RegExp(DEFAULT_ISSUE_PATTERN);
  }
}

export function sameRepo(owner: string, repo: string, nameWithOwner: string): boolean {
  return nameWithOwner.toLowerCase() === `${owner}/${repo}`.toLowerCase();
}

// First source that yields a positive issue number wins.
export function linkIssue(cfg: Config, item: Pick<RemoteBranch, "repo" | "name" | "message" | "prs"> & StatusInput): number | null {
  const override = cfg.branchOverrides.find(
    (o) => o.repo === item.repo && o.branch === item.name && typeof o.issue === "number" && o.issue > 0,
  );
  if (override?.issue) return override.issue;

  const primary = pickPR(item.prs);
  const prs = primary ? [primary, ...item.prs.filter((p) => p !== primary)] : item.prs;
  for (const pr of prs) {
    for (const closing of pr.closingIssues ?? []) {
      if (closing.number > 0 && sameRepo(cfg.github.owner, item.repo, closing.nameWithOwner)) return closing.number;
    }
  }

  const fromName = patternFor(cfg.issuePattern).exec(item.name);
  if (fromName?.[1] && /^\d+$/.test(fromName[1])) return Number(fromName[1]);

  if (!hasOwnCommits(item)) return null;
  const fromMessage = /#(\d+)/.exec(item.message);
  return fromMessage ? Number(fromMessage[1]) : null;
}

function activityAt(committedDate: string, prs: PR[]): number {
  const pr = pickPR(prs);
  const times = [Date.parse(committedDate)];
  if (pr?.state === "OPEN" && pr.updatedAt) times.push(Date.parse(pr.updatedAt));
  const latest = Math.max(...times.filter((t) => !Number.isNaN(t)));
  return Number.isFinite(latest) ? latest : 0;
}

type Work = {
  repo: string;
  name: string;
  sha: string;
  committedDate: string;
  message: string;
  authorLogin: string | null;
  authorName: string | null;
  prs: PR[];
  compare: Comparison | null;
  baseGuessed: boolean;
  where: Where;
  localPath: string | null;
  dirty: boolean;
  unpushed: number;
  neverPushed: boolean;
  detached: boolean;
  offBranch: boolean;
};

function join(remotes: RemoteBranch[], locals: LocalRecord[]): Work[] {
  const remoteByKey = new Map(remotes.map((r) => [`${r.repo}\0${r.name}`, r]));
  const localByKey = new Map(locals.filter((l) => !l.detached).map((l) => [`${l.repo}\0${l.name}`, l]));
  const works: Work[] = [];
  for (const key of new Set([...remoteByKey.keys(), ...localByKey.keys()])) {
    const remote = remoteByKey.get(key);
    const local = localByKey.get(key);
    const source = local ?? remote;
    if (!source) continue;
    works.push({
      repo: source.repo,
      name: source.name,
      sha: local?.sha ?? remote!.sha,
      committedDate: local?.committedDate ?? remote!.committedDate,
      message: local?.message ?? remote!.message,
      authorLogin: remote?.authorLogin ?? null,
      authorName: local?.authorName ?? remote?.authorName ?? null,
      prs: remote?.prs ?? [],
      // A missing GitHub compare stays empty. Do not fill it from the local scan.
      compare: remote ? remote.compare : (local?.compare ?? null),
      baseGuessed: remote ? remote.baseGuessed : true,
      where: remote && local ? "Both" : remote ? "GitHub" : "Local",
      localPath: local?.localPath ?? null,
      dirty: local?.dirty ?? false,
      unpushed: local?.unpushed ?? 0,
      neverPushed: Boolean(local?.neverPushed) && !remote,
      detached: false,
      offBranch: false,
    });
  }
  for (const local of locals.filter((l) => l.detached)) {
    works.push({
      repo: local.repo,
      name: local.name,
      sha: local.sha,
      committedDate: local.committedDate,
      message: local.message,
      authorLogin: null,
      authorName: local.authorName,
      prs: [],
      compare: null,
      baseGuessed: true,
      where: "Local",
      localPath: local.localPath,
      dirty: local.dirty,
      unpushed: 0,
      neverPushed: false,
      detached: true,
      offBranch: local.offBranch,
    });
  }
  return works;
}

function overlapKeys(rows: { repo: string; status: Status; issue: IssueLink | null; attempt: string | null }[]): Set<string> {
  const groups = new Map<string, { attempt: string | null }[]>();
  for (const row of rows) {
    if (row.status === "Merged" || row.status === "Base" || !row.issue) continue;
    const key = `${row.repo}#${row.issue.number}`;
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }
  const keys = new Set<string>();
  for (const [key, list] of groups) {
    if (list.length < 2) continue;
    const attempts = list.map((r) => r.attempt);
    const eachDistinct = attempts.every(Boolean) && new Set(attempts).size === attempts.length;
    if (!eachDistinct) keys.add(key);
  }
  return keys;
}

function flagsFor(
  cfg: Config,
  row: { name: string; status: Status; issue: IssueLink | null; daysAgo: number; committedDate: string; prs: PR[]; tasks: TaskItem[] },
  overlap: boolean,
  now: number,
): Flag[] {
  if (row.status === "Base") return [];
  const flags: Flag[] = [];
  const exempt = (cfg.exemptPrefixes ?? []).filter(Boolean).some((prefix) => row.name.startsWith(prefix));
  if (row.status !== "Merged" && !row.issue && !exempt) flags.push("Orphan");
  if (overlap) flags.push("Overlap");
  if (row.status === "Open PR" || row.status === "Conflicts") {
    const days = Math.floor((now - activityAt(row.committedDate, row.prs)) / 86_400_000);
    if (days >= cfg.stalledReviewDays) flags.push("Stalled review");
  }
  if (row.status === "WIP" && row.daysAgo >= cfg.staleDays) flags.push("Stale");
  if (row.issue?.state === "CLOSED" && row.status !== "Merged") flags.push("Issue closed");
  if (openTasks(row.tasks).length > 0) flags.push("Tasks open");
  return flags;
}

// The checked-out branch is the copy on this Mac. A repo with a folder has one of these per worktree.
// Other local-only branches keep their own status section. They are not the checkout.
function placement(row: { status: Status; flags: readonly Flag[]; localPath?: string | null }): { rank: number; section: string } {
  if (row.status === "Conflicts") return { rank: 0, section: "Conflicts" };
  if (row.localPath) return { rank: 1, section: "On this Mac" };
  if (row.status === "Unsaved") return { rank: 2, section: "Unsaved" };
  if (row.status === "Unpushed") return { rank: 3, section: "Unpushed" };
  if (row.status === "Local only") return { rank: 4, section: "Local only" };
  if (row.flags.includes("Overlap")) return { rank: 5, section: "Overlapping" };
  if (row.flags.includes("Orphan")) return { rank: 6, section: "No issue" };
  if (row.flags.includes("Stalled review")) return { rank: 7, section: "Stalled" };
  if (row.flags.includes("Stale")) return { rank: 8, section: "Stale" };
  if (row.status === "WIP") return { rank: 9, section: "In progress" };
  if (row.status === "Open PR") return { rank: 10, section: "In review" };
  if (row.status === "Empty") return { rank: 11, section: "Empty" };
  if (row.status === "Merged") return { rank: 12, section: "Merged" };
  if (row.status === "Base") return { rank: 13, section: "Bases" };
  const unreachable: never = row.status;
  return unreachable;
}

function actionRank(row: Row): number {
  return placement(row).rank;
}

export function sectionOf(row: { status: Status; flags: readonly Flag[]; localPath?: string | null }): string {
  return placement(row).section;
}

function isConfiguredBase(cfg: Config, repo: string, name: string): boolean {
  return cfg.repos.some((item) => item.name === repo && item.bases.includes(name));
}

function tasksForRow(tasks: TaskItem[], repo: string, branch: string, issueNumber: number | null): TaskItem[] {
  const seen = new Set<string>();
  const matched: TaskItem[] = [];
  for (const task of tasks) {
    const byBranch = task.repo === repo && task.branch === branch;
    const byIssue = task.source === "issue" && issueNumber != null && task.repo === repo && task.issue === issueNumber;
    if (!byBranch && !byIssue) continue;
    const key = `${task.source}\0${task.listId}\0${task.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    matched.push(task);
  }
  return matched;
}

function sessionsForRow(sessions: AgentSession[], repo: string, branch: string): AgentSession[] {
  return sessions.filter((session) => session.repo === repo && session.branch === branch);
}

export function buildRows(
  cfg: Config,
  remotes: RemoteBranch[],
  now = Date.now(),
  locals: LocalRecord[] = [],
  issues: IssueInfo[] = [],
  tasks: TaskItem[] = [],
  sessions: AgentSession[] = [],
): Row[] {
  const known = new Map(issues.map((issue) => [`${issue.repo}#${issue.number}`, issue]));
  const draft = join(remotes, locals)
    .filter((item) => !cfg.branchOverrides.some((o) => o.repo === item.repo && o.branch === item.name && o.ignore))
    .map((item) => {
      // A configured base is the trunk, not unfinished work. statusOf would mark it Empty or Local only.
      const isBase = isConfiguredBase(cfg, item.repo, item.name);
      const source = isBase ? { ...item, compare: null, baseGuessed: false } : item;
      const parsed = Date.parse(source.committedDate);
      const daysAgo = Number.isNaN(parsed) ? 0 : Math.floor((now - parsed) / 86_400_000);
      const number = linkIssue(cfg, source);
      const hit = number == null ? undefined : known.get(`${source.repo}#${number}`);
      const issue: IssueLink | null = number == null ? null : { number, title: hit?.title ?? null, state: hit?.state ?? null };
      const status = isBase ? "Base" : statusOf(source);
      const rowTasks = isBase ? [] : tasksForRow(tasks, source.repo, source.name, number);
      const rowSessions = isBase ? [] : sessionsForRow(sessions, source.repo, source.name);
      return {
        ...source,
        agent: detectAgent(cfg, source),
        status,
        stale: status === "WIP" && daysAgo >= cfg.staleDays,
        pr: pickPR(item.prs),
        daysAgo,
        issue,
        attempt: attemptId(item.name),
        flags: [] as Flag[],
        tasks: rowTasks,
        sessions: rowSessions,
      };
    });
  const overlapped = overlapKeys(draft);
  const dupes = duplicateKeys(draft);
  const rows = draft.map((row) => {
    const flags = flagsFor(cfg, row, row.issue != null && overlapped.has(`${row.repo}#${row.issue.number}`), now);
    if (dupes.has(`${row.repo}\0${row.name}`)) flags.push("Possible duplicate");
    return { ...row, flags };
  });
  return rows.sort(
    (a, b) => actionRank(a) - actionRank(b) || b.committedDate.localeCompare(a.committedDate) || a.repo.localeCompare(b.repo) || a.name.localeCompare(b.name),
  );
}

// Slug after the agent prefix, without an issue number, so cursor/42-login and claude/login can match.
export function workKey(name: string): string {
  const slug = name.includes("/") ? name.slice(name.indexOf("/") + 1) : name;
  return slug.replace(/^\d+-(?:a\d+-)?/, "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

export function subjectKey(message: string): string {
  return message.split("\n")[0].toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
}

// Two unmerged branches in one repo, different agents, same work slug or the same commit subject.
export function duplicateKeys(rows: { repo: string; name: string; agent: string; status: Status; message: string }[]): Set<string> {
  const keys = new Set<string>();
  const byRepo = new Map<string, typeof rows>();
  for (const row of rows) {
    if (row.status === "Merged" || row.status === "Base") continue;
    const list = byRepo.get(row.repo) ?? [];
    list.push(row);
    byRepo.set(row.repo, list);
  }
  for (const list of byRepo.values()) {
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i];
        const b = list[j];
        if (!a || !b || a.agent === b.agent) continue;
        const wa = workKey(a.name);
        const wb = workKey(b.name);
        const sa = subjectKey(a.message);
        const sb = subjectKey(b.message);
        const nameHit = wa.length >= 8 && wa === wb;
        const subjectHit = sa.length >= 12 && sb.length >= 12 && (sa === sb || sa.includes(sb) || sb.includes(sa));
        if (!nameHit && !subjectHit) continue;
        keys.add(`${a.repo}\0${a.name}`);
        keys.add(`${b.repo}\0${b.name}`);
      }
    }
  }
  return keys;
}

export function sessionNeedsInput(sessions: readonly AgentSession[] | undefined): boolean {
  return (sessions ?? []).some((session) => session.state === "Needs input");
}

// Merged, with nothing left behind. A merged branch with unsaved or unpushed work, or open tasks, must stay visible.
export function mergedAndDone(row: { status: Status; dirty: boolean; unpushed?: number; tasks?: readonly TaskItem[] }): boolean {
  return row.status === "Merged" && !row.dirty && !row.unpushed && openTasks(row.tasks ?? []).length === 0;
}

export function inInbox(
  row: {
    status: Status;
    flags: readonly Flag[];
    dirty: boolean;
    unpushed?: number;
    localPath: string | null;
    daysAgo: number;
    tasks?: readonly TaskItem[];
    sessions?: readonly AgentSession[];
  },
  staleDays: number,
): boolean {
  // A dirty checkout is work on this Mac even when the branch is main.
  if (row.localPath && row.dirty) return true;
  if (row.status === "Merged") return !mergedAndDone(row);
  if (row.status === "Base") return false;
  if (row.status === "Conflicts" || row.status === "Local only" || row.status === "Unsaved" || row.status === "Unpushed") return true;
  if (row.localPath && row.dirty) return true;
  if (row.flags.includes("Possible duplicate")) return true;
  if (row.flags.includes("Tasks open")) return true;
  // An agent session waiting on input belongs in the inbox.
  if (sessionNeedsInput(row.sessions)) return true;
  return row.daysAgo >= staleDays;
}

export function summaryCounts(rows: Row[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const flag of FLAG_ORDER) {
    if (flag === "Tasks open") continue;
    counts[flag] = rows.filter((row) => row.flags.includes(flag)).length;
  }
  // Unique open tasks across rows (an issue checklist on two branches counts once).
  const seen = new Set<string>();
  for (const row of rows) {
    for (const task of openTasks(row.tasks)) seen.add(`${task.source}\0${task.listId}\0${task.id}`);
  }
  counts["Tasks open"] = seen.size;
  counts["Unfinished local"] = rows.filter((row) => UNFINISHED_STATUSES.includes(row.status)).length;
  for (const status of STATUS_ORDER) counts[status] = rows.filter((row) => row.status === status).length;
  return counts;
}

// Flat open tasks for the Tasks view, grouped later by the page.
export function openTaskIndex(tasks: TaskItem[]): TaskItem[] {
  return openTasks(tasks).slice().sort((a, b) => {
    const repoA = a.repo ?? "\uffff";
    const repoB = b.repo ?? "\uffff";
    if (repoA !== repoB) return repoA.localeCompare(repoB);
    const branchA = a.branch ?? "\uffff";
    const branchB = b.branch ?? "\uffff";
    if (branchA !== branchB) return branchA.localeCompare(branchB);
    return a.subject.localeCompare(b.subject);
  });
}

export function countsByRepo(rows: Row[], repos: string[]): { repo: string; metric: string; count: number }[] {
  return repos.flatMap((repo) => {
    const summary = summaryCounts(rows.filter((row) => row.repo === repo));
    return COUNT_METRICS.map((metric) => ({ repo, metric, count: summary[metric] ?? 0 }));
  });
}
