"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { Flag, Row, TaskItem } from "@/lib/merge.ts";
import { FLAG_ORDER, STATUS_ORDER, UNFINISHED_STATUSES, inInbox, openTasks, sectionOf, taskColumnLabel } from "@/lib/merge.ts";

type Data = {
  owner: string;
  takenAt: string | null;
  errors: { message: string; setup?: boolean }[];
  hideMergedByDefault: boolean;
  staleDays: number;
  rows: Row[];
};

function ago(iso: string | null) {
  if (!iso) return "never";
  const min = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  return min < 1 ? "just now" : min < 60 ? `${min} min ago` : `${Math.round(min / 60)} h ago`;
}

const days = (d: number) => (d <= 0 ? "today" : d === 1 ? "1 day" : `${d} days`);

// Browsers block file:// links, so the server opens the folder. If that fails, copy the path instead.
async function openFolder(path: string) {
  const res = await fetch("/api/open", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path }) }).catch(() => null);
  if (res?.ok) return;
  await navigator.clipboard.writeText(path).catch(() => {});
  alert(`Could not open the folder. Path copied:\n${path}`);
}

function displayPath(path: string) {
  const home = /^\/Users\/[^/]+/.exec(path);
  return home ? `~${path.slice(home[0].length)}` : path;
}

type ScanHit = { name: string; path: string; added: boolean };

function isScanHit(value: unknown): value is ScanHit {
  if (!value || typeof value !== "object") return false;
  const hit = value as ScanHit;
  return typeof hit.name === "string" && typeof hit.path === "string" && typeof hit.added === "boolean";
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.length > 0) : [];
}

function skipErrors(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const errors: string[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const error = (item as { error?: unknown }).error;
    if (typeof error === "string" && error) errors.push(error);
  }
  return errors;
}

function branchLabel(row: Row) {
  if (!row.detached) return row.name;
  const path = row.localPath ?? row.name;
  return path.split("/").filter(Boolean).pop() || path;
}

function matchesFlag(row: Row, flag: string) {
  if (!flag) return true;
  if (flag === "Unfinished local") return UNFINISHED_STATUSES.includes(row.status);
  if (flag === "Tasks open") return openTasks(row.tasks).length > 0;
  return row.flags.includes(flag as Flag);
}

type GroupBy = "attention" | "repo" | "status" | "agent";
type BoardView = "inbox" | "cards" | "graph" | "all" | "tasks";

type TaskGroup = {
  repo: string | null;
  branch: string | null;
  status: string | null;
  branchGone: boolean;
  tasks: TaskItem[];
};

function taskSourceLabel(task: TaskItem): string {
  if (task.source === "claude-code") return "Claude Code";
  if (task.source === "issue") return task.issue != null ? `#${task.issue}` : "Issue";
  return task.listId.startsWith("pr:") ? `!#${task.listId.slice(3)}` : "PR";
}

function taskStatusLabel(task: TaskItem): string {
  if (task.status === "in_progress") return task.activeForm || "In progress";
  if (task.status === "completed") return "Done";
  return "Pending";
}

function TasksList({
  groups,
  openKeys,
  onToggle,
  owner,
}: {
  groups: TaskGroup[];
  openKeys: Set<string>;
  onToggle: (key: string) => void;
  owner: string | undefined;
}) {
  const byRepo = new Map<string, TaskGroup[]>();
  for (const group of groups) {
    const name = group.repo ?? "Not tied to a branch";
    const list = byRepo.get(name) ?? [];
    list.push(group);
    byRepo.set(name, list);
  }

  return (
    <div className="tasks-list">
      {[...byRepo.entries()].map(([repoName, repoGroups]) => {
        const sectionKey = `tasks:${repoName}`;
        const sectionOpen = openKeys.has(sectionKey);
        const openCount = repoGroups.reduce((n, group) => n + group.tasks.filter((task) => task.status !== "completed").length, 0);
        return (
          <section key={sectionKey} className="tasks-section">
            <button type="button" className="tasks-section-head" onClick={() => onToggle(sectionKey)}>
              <span className="twist" aria-hidden="true">
                {sectionOpen ? "▾" : "▸"}
              </span>
              <span className="tasks-section-name">{repoName}</span>
              <span className="tasks-count">{openCount}</span>
            </button>
            {sectionOpen &&
              repoGroups.map((group) => {
                const branchKey = `tasks:${repoName}\0${group.branch ?? ""}`;
                const branchOpen = openKeys.has(branchKey);
                const done = group.tasks.filter((task) => task.status === "completed").length;
                const total = group.tasks.length;
                const open = total - done;
                const issue = group.tasks.find((task) => task.issue != null)?.issue;
                const prTask = group.tasks.find((task) => task.source === "pr");
                const prNumber = prTask?.listId.startsWith("pr:") ? prTask.listId.slice(3) : null;
                return (
                  <div key={branchKey} className="tasks-branch">
                    <button type="button" className="tasks-parent" onClick={() => onToggle(branchKey)}>
                      <span className="twist" aria-hidden="true">
                        {branchOpen ? "▾" : "▸"}
                      </span>
                      <span className="task-mark" data-s={open === 0 ? "completed" : "pending"} aria-hidden="true">
                        {open === 0 ? "✓" : ""}
                      </span>
                      <span className="tasks-parent-body">
                        <span className="tasks-parent-title">
                          <span className="branch">{group.branch ?? "untied"}</span>
                          {group.branchGone && <span className="meta"> gone</span>}
                        </span>
                        <span className="meta">{open} of {total}</span>
                      </span>
                      <span className="tasks-badges">
                        {group.status && (
                          <span className="status" data-s={group.status}>
                            <i />
                            {group.status}
                          </span>
                        )}
                        {prNumber && owner && group.repo ? (
                          <a className="task-badge is-pr" href={`https://github.com/${owner}/${group.repo}/pull/${prNumber}`} target="_blank" rel="noreferrer" onClick={(event) => event.stopPropagation()}>
                            !#{prNumber}
                          </a>
                        ) : null}
                        {issue != null && owner && group.repo ? (
                          <a className="task-badge is-issue" href={`https://github.com/${owner}/${group.repo}/issues/${issue}`} target="_blank" rel="noreferrer" onClick={(event) => event.stopPropagation()}>
                            #{issue}
                          </a>
                        ) : null}
                      </span>
                    </button>
                    {branchOpen && (
                      <ul className="tasks-children">
                        {group.tasks.map((task, index) => (
                          <li key={`${task.source}-${task.listId}-${task.id}`} className="tasks-child" data-s={task.status} data-last={index === group.tasks.length - 1 ? "1" : "0"}>
                            <span className="task-mark" data-s={task.status} title={taskStatusLabel(task)} aria-hidden="true">
                              {task.status === "completed" ? "✓" : task.status === "in_progress" ? "●" : ""}
                            </span>
                            <span className="tasks-child-body">
                              <span className="tasks-child-title">{task.subject}</span>
                              {task.blockedBy.length > 0 && <span className="meta">Blocked by {task.blockedBy.join(", ")}</span>}
                            </span>
                            <span className="task-badge">{taskSourceLabel(task)}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                );
              })}
          </section>
        );
      })}
    </div>
  );
}

function groupName(row: Row, by: GroupBy): string {
  if (by === "repo") return row.repo;
  if (by === "agent") return row.agent;
  if (by === "status") return row.status;
  return sectionOf(row);
}

function groupedRows(rows: Row[], by: GroupBy): Row[] {
  const newest = (a: Row, b: Row) => b.committedDate.localeCompare(a.committedDate) || a.name.localeCompare(b.name);
  if (by === "repo") return [...rows].sort((a, b) => a.repo.localeCompare(b.repo) || newest(a, b));
  if (by === "agent") return [...rows].sort((a, b) => a.agent.localeCompare(b.agent) || a.repo.localeCompare(b.repo) || newest(a, b));
  if (by === "status") {
    const rank = (status: string) => STATUS_ORDER.indexOf(status as (typeof STATUS_ORDER)[number]);
    return [...rows].sort((a, b) => rank(a.status) - rank(b.status) || newest(a, b));
  }
  return rows;
}

const LANE: Record<string, string> = {
  Cursor: "var(--blue)",
  Claude: "var(--orange)",
  "Claude (cloud)": "var(--orange)",
  Codex: "var(--teal)",
  "Grok Bot": "var(--purple)",
  "Grok Build": "var(--purple)",
  Copilot: "var(--green)",
};

function laneColor(agent: string) {
  return LANE[agent] ?? "var(--gray)";
}

function Graph({ rows, repo, agent, search, onOpen }: { rows: Row[]; repo: string; agent: string; search: string; onOpen: (repo: string) => void }) {
  const shown = rows.filter(
    (row) =>
      (!repo || row.repo === repo) &&
      (!agent || row.agent === agent) &&
      (!search || row.name.toLowerCase().includes(search.toLowerCase())) &&
      (row.status === "Base" || row.status !== "Merged"),
  );
  const names = [...new Set(shown.map((row) => row.repo))].sort();
  if (names.length === 0) return <p className="empty">No open branches.</p>;
  return (
    <div className="graph">
      {names.map((name) => {
        const mine = shown.filter((row) => row.repo === name);
        const bases = mine.filter((row) => row.status === "Base");
        const open = mine.filter((row) => row.status !== "Base").sort((a, b) => b.committedDate.localeCompare(a.committedDate));
        return (
          <section key={name} className="graph-repo">
            <button type="button" className="graph-title" onClick={() => onOpen(name)}>
              {name}
              <span className="n">{open.length}</span>
            </button>
            <div className="lanes">
              {bases.map((row) => (
                <Lane key={row.name} row={row} trunk />
              ))}
              {open.map((row) => (
                <Lane key={row.name} row={row} />
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
}

function Lane({ row, trunk }: { row: Row; trunk?: boolean }) {
  const color = trunk ? "var(--tertiary)" : laneColor(row.agent);
  const subject = row.message.split("\n")[0];
  return (
    <div className={trunk ? "lane is-trunk" : "lane"}>
      <svg className="lane-mark" viewBox="0 0 72 36" aria-hidden="true">
        {trunk ? <line x1="8" y1="0" x2="8" y2="36" stroke={color} strokeWidth="2" /> : <path d="M8 0 V18 H58" fill="none" stroke={color} strokeWidth="2" />}
        <circle cx={trunk ? 8 : 58} cy="18" r="5" fill={color} />
      </svg>
      <div className="lane-body">
        <div className="lane-title">
          <span className="branch">{row.name}</span>
          {row.localPath && <span className="pill">On this Mac{row.dirty ? ", unsaved" : ""}</span>}
          {row.pr && <span className="pill">#{row.pr.number}</span>}
        </div>
        {subject && <div className="blurb">{subject}</div>}
        <div className="meta">
          {row.agent} · {row.status}
          {row.compare ? ` · ${row.compare.ahead} ahead, ${row.compare.behind} behind` : ""}
        </div>
      </div>
    </div>
  );
}

export default function Board() {
  const [data, setData] = useState<Data | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [repo, setRepo] = useState("");
  const [agent, setAgent] = useState("");
  const [status, setStatus] = useState("");
  const [flag, setFlag] = useState("");
  const [groupBy, setGroupBy] = useState<GroupBy>("attention");
  const [view, setView] = useState<BoardView>("inbox");
  const [search, setSearch] = useState("");
  const [hideMerged, setHideMerged] = useState<boolean | null>(null);
  const [picking, setPicking] = useState<"add" | "scan" | null>(null);
  const [adding, setAdding] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [reposOpen, setReposOpen] = useState(false);
  const [configured, setConfigured] = useState<{ name: string; localPath: string | null; bases: string[] }[]>([]);
  const [scanOpen, setScanOpen] = useState(false);
  const [hits, setHits] = useState<ScanHit[]>([]);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [filtersReady, setFiltersReady] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [furled, setFurled] = useState<Set<string>>(() => new Set());
  const [taskOpen, setTaskOpen] = useState<Set<string>>(() => new Set());
  const [commitsByKey, setCommitsByKey] = useState<Record<string, { sha: string; author: string; date: string; subject: string }[] | "error">>({});
  const [taskGroups, setTaskGroups] = useState<TaskGroup[] | null>(null);
  const [counts, setCounts] = useState<Record<string, number>>({});

  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem("branchboard.filters") ?? "null") as {
        repo?: string;
        agent?: string;
        status?: string;
        flag?: string;
        search?: string;
        hideMerged?: boolean;
        groupBy?: GroupBy;
        view?: BoardView;
      } | null;
      if (saved) {
        if (typeof saved.repo === "string") setRepo(saved.repo);
        if (typeof saved.agent === "string") setAgent(saved.agent);
        if (typeof saved.status === "string") setStatus(saved.status);
        if (typeof saved.flag === "string") setFlag(saved.flag);
        if (typeof saved.search === "string") setSearch(saved.search);
        if (typeof saved.hideMerged === "boolean") setHideMerged(saved.hideMerged);
        if (saved.groupBy === "attention" || saved.groupBy === "repo" || saved.groupBy === "status" || saved.groupBy === "agent") setGroupBy(saved.groupBy);
        if (saved.view === "inbox" || saved.view === "cards" || saved.view === "graph" || saved.view === "all" || saved.view === "tasks") setView(saved.view);
      }
    } catch {
      // Ignore a broken saved filter.
    }
    setFiltersReady(true);
    try {
      const names = JSON.parse(localStorage.getItem("branchboard.furled") ?? "[]") as unknown;
      if (Array.isArray(names)) setFurled(new Set(names.filter((name): name is string => typeof name === "string")));
    } catch {
      // Ignore a broken saved list.
    }
    try {
      const names = JSON.parse(localStorage.getItem("branchboard.taskOpen") ?? "[]") as unknown;
      if (Array.isArray(names)) setTaskOpen(new Set(names.filter((name): name is string => typeof name === "string")));
    } catch {
      // Ignore a broken saved list. Tasks default closed.
    }
  }, []);

  useEffect(() => {
    if (!filtersReady) return;
    localStorage.setItem("branchboard.filters", JSON.stringify({ repo, agent, status, flag, search, hideMerged, groupBy, view }));
  }, [filtersReady, repo, agent, status, flag, search, hideMerged, groupBy, view]);

  useEffect(() => {
    if (!filtersReady) return;
    localStorage.setItem("branchboard.furled", JSON.stringify([...furled]));
  }, [filtersReady, furled]);

  useEffect(() => {
    if (!filtersReady) return;
    localStorage.setItem("branchboard.taskOpen", JSON.stringify([...taskOpen]));
  }, [filtersReady, taskOpen]);

  function said(error: unknown) {
    const message = error instanceof Error ? error.message : "Request failed";
    if (message === "Failed to fetch" || message === "Load failed" || message.includes("NetworkError")) {
      return "The board server is not running. Open the Branch Board icon and click Start.";
    }
    return message;
  }

  function toggleRow(row: Row) {
    const key = `${row.repo}/${row.name}`;
    setOpenKey((current) => (current === key ? null : key));
    if (commitsByKey[key]) return;
    const params = new URLSearchParams({ repo: row.repo, branch: row.name });
    fetch(`/api/commits?${params}`)
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(String(res.status)))))
      .then((body: { commits?: { sha: string; author: string; date: string; subject: string }[] }) => {
        setCommitsByKey((current) => ({ ...current, [key]: body.commits ?? [] }));
      })
      .catch(() => setCommitsByKey((current) => ({ ...current, [key]: "error" })));
  }

  const load = useCallback(async () => {
    try {
      const [branchesRes, countsRes] = await Promise.all([
        fetch("/api/branches", { cache: "no-store" }),
        fetch("/api/counts", { cache: "no-store" }),
      ]);
      if (!branchesRes.ok) throw new Error(`/api/branches returned ${branchesRes.status}`);
      const next: Data = await branchesRes.json();
      setData(next);
      setHideMerged((current) => current ?? next.hideMergedByDefault);
      if (countsRes.ok) {
        const body = (await countsRes.json()) as { totals?: Record<string, number> };
        setCounts(body.totals ?? {});
      }
      setLoadError(null);
    } catch (error) {
      setLoadError(said(error));
    }
  }, []);

  useEffect(() => {
    if (view !== "tasks") return;
    let cancel = false;
    (async () => {
      try {
        const res = await fetch("/api/tasks", { cache: "no-store" });
        if (!res.ok) throw new Error(`/api/tasks returned ${res.status}`);
        const body = (await res.json()) as { groups?: TaskGroup[] };
        if (!cancel) setTaskGroups(body.groups ?? []);
      } catch (error) {
        if (!cancel) setLoadError(said(error));
      }
    })();
    return () => {
      cancel = true;
    };
  }, [view, data?.takenAt]);

  const refreshNow = useCallback(async () => {
    setBusy(true);
    setNote(null);
    try {
      const res = await fetch("/api/refresh", { method: "POST" });
      if (!res.ok) throw new Error(`Refresh failed (${res.status})`);
      await load();
    } catch (error) {
      setLoadError(said(error));
    } finally {
      setBusy(false);
    }
  }, [load]);

  const loadConfigured = useCallback(async () => {
    const res = await fetch("/api/repos", { cache: "no-store" });
    const body = (await res.json()) as { repos?: { name: string; localPath: string | null; bases: string[] }[]; error?: string };
    if (!res.ok) throw new Error(body.error || `Repos failed (${res.status})`);
    setConfigured(body.repos ?? []);
  }, []);

  const showRepos = useCallback(async () => {
    setReposOpen(true);
    try {
      await loadConfigured();
    } catch (error) {
      setLoadError(said(error));
    }
  }, [loadConfigured]);

  const removeRepo = useCallback(
    async (name: string) => {
      setNote(null);
      try {
        const res = await fetch("/api/repos", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name }),
        });
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        if (!res.ok) throw new Error(body?.error || `Remove failed (${res.status})`);
        await loadConfigured();
        await refreshNow();
      } catch (error) {
        setLoadError(said(error));
      }
    },
    [loadConfigured, refreshNow],
  );

  const addFolder = useCallback(async () => {
    setPicking("add");
    setNote(null);
    try {
      const res = await fetch("/api/add-folder", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      const body = (await res.json().catch(() => null)) as { error?: unknown; notice?: unknown; cancelled?: unknown } | null;
      if (body?.cancelled === true) return;
      if (!res.ok) {
        const message = typeof body?.error === "string" ? body.error : `Add folder failed (${res.status})`;
        throw new Error(message);
      }
      setPicking(null);
      await refreshNow();
      await loadConfigured();
      if (typeof body?.notice === "string" && body.notice) setNote(body.notice);
    } catch (error) {
      setLoadError(said(error));
    } finally {
      setPicking(null);
    }
  }, [loadConfigured, refreshNow]);

  const scanFolder = useCallback(async () => {
    setPicking("scan");
    try {
      const res = await fetch("/api/scan-folder", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      const body = (await res.json().catch(() => null)) as { error?: unknown; cancelled?: unknown; hits?: unknown } | null;
      if (body?.cancelled === true) return;
      if (!res.ok) {
        const message = typeof body?.error === "string" ? body.error : `Scan folder failed (${res.status})`;
        throw new Error(message);
      }
      setNote(null);
      setLoadError(null);
      setHits(Array.isArray(body?.hits) ? body.hits.filter(isScanHit) : []);
      setSelected(new Set());
      setScanOpen(true);
    } catch (error) {
      setLoadError(said(error));
    } finally {
      setPicking(null);
    }
  }, []);

  const addSelected = useCallback(async () => {
    const paths = hits.filter((hit) => !hit.added && selected.has(hit.path)).map((hit) => hit.path);
    if (paths.length === 0) return;
    setAdding(true);
    setNote(null);
    try {
      const res = await fetch("/api/add-repos", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ paths }),
      });
      const body = (await res.json().catch(() => null)) as { error?: unknown; notices?: unknown; skipped?: unknown; added?: unknown } | null;
      if (!res.ok) {
        const message = typeof body?.error === "string" ? body.error : `Add repos failed (${res.status})`;
        throw new Error(message);
      }
      const added = Array.isArray(body?.added) ? body.added : [];
      const followup = [...stringList(body?.notices), ...skipErrors(body?.skipped)];
      if (added.length === 0) {
        setLoadError(followup.join(" ") || "Nothing was added.");
        return;
      }
      setScanOpen(false);
      setHits([]);
      setSelected(new Set());
      await refreshNow();
      await loadConfigured();
      if (followup.length > 0) setNote(followup.join(" "));
    } catch (error) {
      setLoadError(said(error));
    } finally {
      setAdding(false);
    }
  }, [hits, loadConfigured, refreshNow, selected]);

  useEffect(() => {
    let cancel = false;
    (async () => {
      await load();
      if (!cancel) await refreshNow();
    })();
    const timer = setInterval(() => void load(), 30_000);
    return () => {
      cancel = true;
      clearInterval(timer);
    };
  }, [load, refreshNow]);

  const rows = data?.rows ?? [];
  const repos = useMemo(() => [...new Set(rows.map((row) => row.repo))].sort(), [rows]);
  const agents = useMemo(() => [...new Set(rows.map((row) => row.agent))].sort(), [rows]);
  const visible = rows.filter(
    (row) =>
      (!repo || row.repo === repo) &&
      (!agent || row.agent === agent) &&
      (!status || row.status === status) &&
      matchesFlag(row, flag) &&
      (!search || row.name.toLowerCase().includes(search.toLowerCase()) || (row.localPath?.toLowerCase().includes(search.toLowerCase()) ?? false)) &&
      (!hideMerged || status === "Merged" || row.status !== "Merged" || openTasks(row.tasks).length > 0) &&
      (view !== "inbox" || inInbox(row, data?.staleDays ?? 7)),
  );

  const markDone = useCallback(
    async (row: Row) => {
      const remote = row.where !== "Local" ? " and on GitHub" : "";
      if (!window.confirm(`Delete ${row.name} from ${row.repo}${remote}? This cannot be undone.`)) return;
      try {
        const send = async (confirm?: string) => {
          const res = await fetch("/api/done", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ repo: row.repo, branch: row.name, confirm }),
          });
          const body = (await res.json().catch(() => null)) as { error?: string; github?: boolean; sha?: string; confirm?: string; reasons?: string[] } | null;
          return { res, body };
        };
        let { res, body } = await send();
        if (res.status === 409 && body?.confirm) {
          if (!window.confirm(`${row.name} still has work in it:\n\n${(body.reasons ?? []).join("\n")}\n\nDelete it anyway?`)) return;
          ({ res, body } = await send(body.confirm));
        }
        if (!res.ok) throw new Error(body?.error || `Delete failed (${res.status})`);
        // refreshNow clears the note, so set it after.
        await refreshNow();
        setNote(`Deleted ${row.name}${body?.github ? " and its GitHub branch" : " on this Mac"}. Its last commit was ${body?.sha}.`);
      } catch (error) {
        setLoadError(said(error));
      }
    },
    [refreshNow],
  );
  const locked = busy || picking !== null || adding;
  const selectable = hits.filter((hit) => !hit.added);
  const failures: { message: string; setup?: boolean }[] = [...(data?.errors ?? []), ...(loadError ? [{ message: loadError }] : [])];
  const errors: { message: string; setup?: boolean }[] = [...failures, ...(note ? [{ message: note }] : [])];
  const gh = `https://github.com/${data?.owner}`;
  const groups: { name: string; rows: Row[] }[] = [];
  for (const row of groupedRows(visible, groupBy)) {
    const name = groupName(row, groupBy);
    const last = groups.at(-1);
    if (last?.name === name) last.rows.push(row);
    else groups.push({ name, rows: [row] });
  }

  return (
    <main className="app">
      <header className="toolbar">
        <div className="brand">
          <span className="title">Branch Board</span>
          <span className="sub">Updated {ago(data?.takenAt ?? null)}</span>
        </div>
        <input className="search" type="search" placeholder="Search" value={search} onChange={(event) => setSearch(event.target.value)} />
        <label className="check">
          <input type="checkbox" checked={!!hideMerged} onChange={(event) => setHideMerged(event.target.checked)} />
          Hide merged
        </label>
        <div className="actions">
          <button className="push" type="button" aria-expanded={menuOpen} onClick={() => setMenuOpen((open) => !open)}>
            {picking === "add" ? "Choosing…" : picking === "scan" ? "Scanning…" : busy ? "Refreshing…" : "Menu"}
          </button>
          {menuOpen && (
            <div className="menu" role="menu">
              <button className="push" type="button" role="menuitem" onClick={() => { setMenuOpen(false); void showRepos(); }}>
                Repos
              </button>
              <button className="push" type="button" role="menuitem" title="Add Folder" disabled={locked} onClick={() => { setMenuOpen(false); void addFolder(); }}>
                Add folder
              </button>
              <button className="push" type="button" role="menuitem" title="Scan Folder" disabled={locked} onClick={() => { setMenuOpen(false); void scanFolder(); }}>
                Scan folder
              </button>
              <button className="push" type="button" role="menuitem" disabled={locked} onClick={() => { setMenuOpen(false); void refreshNow(); }}>
                Refresh
              </button>
            </div>
          )}
        </div>
      </header>

      {reposOpen && (
        <section className="scan" aria-label="Configured repositories">
          <ul className="scan-list">
            {configured.map((item) => (
              <li key={item.name} className="scan-row">
                <div className="check">
                  <span className="scan-name">{item.name}</span>
                  <span className="scan-path" title={item.localPath ?? ""}>
                    {item.localPath ? displayPath(item.localPath) : "No local folder"}
                  </span>
                  <span className="sub">{item.bases.join(", ")}</span>
                  <button className="push" type="button" disabled={locked || configured.length < 2} onClick={() => void removeRepo(item.name)}>
                    Remove
                  </button>
                </div>
              </li>
            ))}
          </ul>
          <div className="scan-actions">
            <button className="push" type="button" onClick={() => void addFolder()} disabled={locked}>
              Add…
            </button>
            <button className="push" type="button" onClick={() => void scanFolder()} disabled={locked}>
              Scan…
            </button>
            <button className="push" type="button" onClick={() => setReposOpen(false)}>
              Dismiss
            </button>
          </div>
        </section>
      )}

      {scanOpen && (
        <section className="scan" aria-label="Repositories in this folder">
          {hits.length === 0 ? (
            <p className="empty">No git repos were in that folder.</p>
          ) : (
            <ul className="scan-list">
              {hits.map((hit) => (
                <li key={hit.path} className={hit.added ? "scan-row is-added" : "scan-row"}>
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={!hit.added && selected.has(hit.path)}
                      disabled={hit.added || locked}
                      onChange={() => {
                        setSelected((current) => {
                          const next = new Set(current);
                          if (next.has(hit.path)) next.delete(hit.path);
                          else next.add(hit.path);
                          return next;
                        });
                      }}
                    />
                    <span className="scan-name">{hit.name}</span>
                    <span className="scan-path" title={hit.path}>
                      {displayPath(hit.path)}
                    </span>
                    {hit.added && <span className="sub">added</span>}
                  </label>
                </li>
              ))}
            </ul>
          )}
          <div className="scan-actions">
            {hits.length > 0 && (
              <>
                <button
                  className="push"
                  type="button"
                  disabled={locked || selectable.length === 0}
                  onClick={() => setSelected(new Set(selectable.map((hit) => hit.path)))}
                >
                  Select all
                </button>
                <button className="push" type="button" disabled={locked || selected.size === 0} onClick={() => void addSelected()}>
                  {adding ? "Adding…" : "Add selected"}
                </button>
              </>
            )}
            <button className="push" type="button" disabled={adding || picking === "scan"} onClick={() => { setScanOpen(false); setHits([]); setSelected(new Set()); }}>
              Dismiss
            </button>
          </div>
        </section>
      )}

      {errors.length > 0 && (
        <div role="alert" className="alert">
          {errors.map((error, index) => (
            <div key={index}>
              {error.message}
              {error.setup && <span> See the Setup section of README.md.</span>}
            </div>
          ))}
          {data && failures.length > 0 && <div>Showing the last good data.</div>}
        </div>
      )}

      <div className="scope">
        <select aria-label="Repo" value={repo} onChange={(event) => setRepo(event.target.value)}>
          <option value="">All repos</option>
          {repos.map((name) => (
            <option key={name}>{name}</option>
          ))}
        </select>
        <select aria-label="Agent" value={agent} onChange={(event) => setAgent(event.target.value)}>
          <option value="">All agents</option>
          {agents.map((name) => (
            <option key={name}>{name}</option>
          ))}
        </select>
        <select aria-label="Status" value={status} onChange={(event) => setStatus(event.target.value)}>
          <option value="">All statuses</option>
          {STATUS_ORDER.map((name) => (
            <option key={name}>{name}</option>
          ))}
        </select>
        <select aria-label="View" value={view} onChange={(event) => setView(event.target.value as BoardView)}>
          <option value="inbox">View: Inbox</option>
          <option value="tasks">View: Tasks</option>
          <option value="graph">View: Graph</option>
          <option value="cards">View: Repos</option>
          <option value="all">View: All</option>
        </select>
        <select aria-label="Group" value={groupBy} onChange={(event) => setGroupBy(event.target.value as GroupBy)}>
          <option value="attention">Group: Needs attention</option>
          <option value="repo">Group: Repo</option>
          <option value="agent">Group: Agent</option>
          <option value="status">Group: Status</option>
        </select>
        <select aria-label="Flag" value={flag} onChange={(event) => setFlag(event.target.value)}>
          <option value="">All flags</option>
          {[...FLAG_ORDER, "Unfinished local"].map((name) => (
            <option key={name}>{name}</option>
          ))}
        </select>
        <span className="sub grow">
          {view === "tasks"
            ? `${taskGroups?.reduce((n, g) => n + g.tasks.filter((task) => task.status !== "completed").length, 0) ?? 0} open`
            : `${visible.length} of ${rows.length}`}
        </span>
      </div>

      <div className="chips" role="toolbar" aria-label="Flag chips">
        {[...FLAG_ORDER, "Unfinished local"].map((name) => {
          const count = counts[name] ?? 0;
          if (name !== "Tasks open" && count === 0 && flag !== name) return null;
          return (
            <button
              key={name}
              type="button"
              className={flag === name ? "chip is-on" : "chip"}
              onClick={() => {
                setFlag((current) => (current === name ? "" : name));
                if (name === "Tasks open") setView((current) => (current === "tasks" ? current : "inbox"));
              }}
            >
              {name}
              <span className="n">{count}</span>
            </button>
          );
        })}
      </div>

      <div className="sheet">
        {view === "tasks" ? (
          !taskGroups ? (
            <p className="empty">Loading tasks…</p>
          ) : taskGroups.length === 0 ? (
            <p className="empty">No open tasks.</p>
          ) : (
            <TasksList
              groups={taskGroups}
              openKeys={taskOpen}
              owner={data?.owner}
              onToggle={(key) =>
                setTaskOpen((current) => {
                  const next = new Set(current);
                  if (next.has(key)) next.delete(key);
                  else next.add(key);
                  return next;
                })
              }
            />
          )
        ) : view === "graph" ? (
          <Graph rows={rows} repo={repo} agent={agent} search={search} onOpen={(name) => { setRepo(name); setView("all"); }} />
        ) : view === "cards" ? (
          <div className="cards">
            {repos.map((name) => {
              const mine = rows.filter((row) => row.repo === name);
              const checkout = mine.find((row) => row.localPath);
              const open = mine.filter((row) => row.status !== "Merged" && row.status !== "Base").length;
              return (
                <button key={name} type="button" className="card" onClick={() => { setRepo(name); setView("all"); }}>
                  <span className="scan-name">{name}</span>
                  <span>{checkout ? checkout.name : "Not checked out"}</span>
                  <span className="meta">{checkout?.dirty ? "Unsaved changes" : checkout ? "Clean" : "No local folder"}</span>
                  <span className="meta">{open} open</span>
                </button>
              );
            })}
          </div>
        ) : (
          <>
        <table>
          <thead>
            <tr>
              {["Repo", "Branch", "Issue", "Agent", "Status", "Tasks", "Flags", "Base", "Ahead", "Behind", "Last commit", "Where", "PR", "Local path"].map((heading) => (
                <th key={heading} className={heading === "Ahead" || heading === "Behind" ? "num" : undefined}>
                  {heading}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {groups.flatMap((group) => {
              const closed = furled.has(group.name);
              return [
              <tr
                key={group.name}
                className={closed ? "group is-furled" : "group"}
                onClick={() =>
                  setFurled((current) => {
                    const next = new Set(current);
                    if (next.has(group.name)) next.delete(group.name);
                    else next.add(group.name);
                    return next;
                  })
                }
              >
                <td colSpan={14}>
                  <span className="twist" aria-hidden="true">
                    {closed ? "▸" : "▾"}
                  </span>
                  {group.name}
                  <span className="n">{group.rows.length}</span>
                </td>
              </tr>,
              ...(closed ? [] : group.rows.flatMap((row) => {
                const key = `${row.repo}/${row.name}`;
                const opened = openKey === key;
                const loaded = commitsByKey[key];
                const taskLabel = taskColumnLabel(row.tasks);
                return [
                <tr key={key} className={opened ? "is-open" : undefined} onClick={(event) => { if ((event.target as HTMLElement).closest("a,button")) return; toggleRow(row); }}>
                  <td className="meta">{row.repo}</td>
                  <td className="branch">
                    {row.where === "Local" ? (
                      <span title={row.detached ? row.localPath ?? undefined : undefined}>{branchLabel(row)}</span>
                    ) : (
                      <a className="go" href={`${gh}/${row.repo}/tree/${row.name.split("/").map(encodeURIComponent).join("/")}`} title="Open this branch on GitHub" target="_blank" rel="noreferrer">
                        {row.name}
                      </a>
                    )}
                    {row.attempt && <span className="meta"> {row.attempt}</span>}
                    {row.message.split("\n")[0] && <div className="blurb">{row.message.split("\n")[0]}</div>}
                  </td>
                  <td>
                    {row.issue && (
                      <a className="go" title={row.issue.title ?? undefined} href={`${gh}/${row.repo}/issues/${row.issue.number}`} target="_blank" rel="noreferrer">
                        #{row.issue.number}
                      </a>
                    )}
                  </td>
                  <td>{row.agent}</td>
                  <td>
                    <span className="status" data-s={row.status}>
                      <i />
                      {row.status}
                    </span>
                  </td>
                  <td className="meta">{taskLabel}</td>
                  <td className="meta">{row.flags.join(", ")}</td>
                  <td className="branch">
                    {row.compare?.base ?? ""}
                    {row.baseGuessed && row.compare && (
                      <span className="meta" title="No PR: base guessed by merge base">
                        {" "}
                        guessed
                      </span>
                    )}
                  </td>
                  <td className={row.compare && row.compare.ahead > 0 ? "num pos" : "num"}>{row.compare?.ahead ?? ""}</td>
                  <td className={row.compare && row.compare.behind > 0 ? "num neg" : "num"}>{row.compare?.behind ?? ""}</td>
                  <td className="meta" title={row.committedDate}>
                    {days(row.daysAgo)}
                  </td>
                  <td className="meta">{row.where}</td>
                  <td>
                    {row.pr && (
                      <a className="go" href={row.pr.url} target="_blank" rel="noreferrer">
                        #{row.pr.number}
                      </a>
                    )}
                  </td>
                  <td>
                    {row.localPath && (
                      <button type="button" className="path" title={`Open in Finder: ${row.localPath}`} onClick={() => openFolder(row.localPath!)}>
                        {displayPath(row.localPath)}
                      </button>
                    )}
                    {row.status !== "Base" && !row.detached && (
                      <button type="button" className="push done" onClick={() => void markDone(row)}>
                        Done
                      </button>
                    )}
                  </td>
                </tr>,
                ...(opened
                  ? [
                      <tr key={`${key}/detail`} className="detail">
                        <td colSpan={14}>
                          <p>Merge base {row.compare?.mergeBase ?? "none"}</p>
                          {loaded === "error" ? (
                            <p>Could not load commits.</p>
                          ) : !loaded ? (
                            <p>Loading commits…</p>
                          ) : (
                            <ul>
                              {loaded.map((commit) => (
                                <li key={commit.sha}>
                                  <span className="branch">{commit.sha.slice(0, 7)}</span> {commit.subject}
                                  <span className="meta">
                                    {" "}
                                    {commit.author} {commit.date.slice(0, 10)}
                                  </span>
                                </li>
                              ))}
                            </ul>
                          )}
                          {row.tasks.length > 0 && (
                            <>
                              <p>Tasks</p>
                              <ul>
                                {row.tasks.map((task) => (
                                  <li key={`${task.source}-${task.listId}-${task.id}`}>
                                    <span className="branch">{task.subject}</span>
                                    <span className="meta">
                                      {" "}
                                      {taskStatusLabel(task)} · {taskSourceLabel(task)}
                                      {task.blockedBy.length > 0 ? ` · blocked by ${task.blockedBy.join(", ")}` : ""}
                                    </span>
                                  </li>
                                ))}
                              </ul>
                            </>
                          )}
                          {row.sessions.length > 0 && (
                            <>
                              <p>Claude sessions</p>
                              <ul>
                                {row.sessions.map((session) => (
                                  <li key={session.sessionId}>
                                    <span className="branch">{session.state}</span>
                                    {session.summary ? ` ${session.summary}` : ""}
                                    <span className="meta">
                                      {session.prUrl ? (
                                        <>
                                          {" "}
                                          <a className="go" href={session.prUrl} target="_blank" rel="noreferrer">
                                            PR
                                          </a>
                                        </>
                                      ) : null}
                                    </span>
                                  </li>
                                ))}
                              </ul>
                            </>
                          )}
                          <pre>{JSON.stringify(row, null, 2)}</pre>
                        </td>
                      </tr>,
                    ]
                  : []),
                ];
              })),
              ];
            })}
          </tbody>
        </table>
        {data && visible.length === 0 && <p className="empty">No branches match.</p>}
          </>
        )}
      </div>
    </main>
  );
}
