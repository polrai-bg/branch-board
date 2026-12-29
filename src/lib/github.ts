import { mapPool } from "./local.ts";
import { DEFAULT_ISSUE_PATTERN, hasOwnCommits, pickBase, pickPR, sameRepo, type Comparison, type IssueInfo, type PR, type RemoteBranch } from "./merge.ts";

const API = "https://api.github.com";

// One call is capped so a hung API cannot stall the refresh.
export const GITHUB_FETCH_TIMEOUT_MS = 45_000;

// GitHub limits bursts as well as hourly totals, and asks for few calls at once.
const COMPARES_AT_ONCE = 4;
// ponytail: a fixed minute, GitHub's stated minimum when it names no time. Double it per failure if limits repeat.
const RATE_LIMIT_PAUSE_MS = 60_000;

export class GitHubError extends Error {
  status: number;
  // Set when GitHub is rate limiting. No call is sent before this time.
  retryAt?: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// Kept between refreshes. A comparison of two commits never changes, so `compares` is keyed by their SHAs.
export type GitHubState = { compares: Map<string, Comparison>; pausedUntil: number };

export function newGitHubState(): GitHubState {
  return { compares: new Map(), pausedUntil: 0 };
}

export type CollectOptions = {
  state?: GitHubState;
  fetch?: typeof fetch;
  issuePattern?: string;
  extraIssueNumbers?: number[];
};

type Client = { fetch: typeof fetch; token: string; state: GitHubState };

function rateLimited(state: GitHubState): GitHubError {
  const error = new GitHubError(429, "GitHub rate limit reached.");
  error.retryAt = state.pausedUntil;
  return error;
}

// When to try again, or null if this response is not a rate limit. A 403 can also be a plain permission error.
function pauseUntil(res: Response, message: string, limited: boolean): number | null {
  const retryAfter = Number(res.headers.get("retry-after"));
  if (retryAfter > 0) return Date.now() + retryAfter * 1000;
  const reset = Number(res.headers.get("x-ratelimit-reset"));
  if (res.headers.get("x-ratelimit-remaining") === "0" && reset > 0) return reset * 1000;
  return limited || res.status === 429 || /rate limit/i.test(message) ? Date.now() + RATE_LIMIT_PAUSE_MS : null;
}

async function gh<T>({ fetch: fetchImpl, token, state }: Client, path: string, init?: RequestInit, allowNotFound = false): Promise<T> {
  if (Date.now() < state.pausedUntil) throw rateLimited(state);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GITHUB_FETCH_TIMEOUT_MS);
  try {
    const res = await fetchImpl(`${API}${path}`, {
      ...init,
      signal: controller.signal,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        ...(init?.headers ?? {}),
      },
      cache: "no-store",
    });
    const body = await res.json().catch(() => ({}));
    const limited = ((body.errors ?? []) as { type?: string }[]).some((error) => error.type === "RATE_LIMITED");
    if (limited || res.status === 403 || res.status === 429) {
      const until = pauseUntil(res, String(body.message ?? ""), limited);
      if (until !== null) {
        state.pausedUntil = Math.max(state.pausedUntil, until);
        throw rateLimited(state);
      }
    }
    if (!res.ok) throw new GitHubError(res.status, `GitHub ${res.status}: ${body.message ?? res.statusText}`);
    const errors = ((body.errors ?? []) as { type?: string; message: string }[]).filter((error) => !(allowNotFound && error.type === "NOT_FOUND"));
    if (errors.length) throw new GitHubError(res.status, `GitHub GraphQL: ${errors[0].message}`);
    return body;
  } finally {
    clearTimeout(timer);
  }
}

const QUERY = `query($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    refs(refPrefix: "refs/heads/", first: 100, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        name
        target { ... on Commit { oid committedDate message author { name user { login } } } }
        associatedPullRequests(first: 5, orderBy: { field: CREATED_AT, direction: DESC }) {
          nodes {
            number url state mergeable baseRefName headRefOid updatedAt body
            closingIssuesReferences(first: 20) {
              nodes { number title state repository { nameWithOwner } }
            }
          }
        }
      }
    }
  }
}`;

type RefNode = {
  name: string;
  target: { oid: string; committedDate: string; message: string; author: { name: string | null; user: { login: string } | null } | null } | null;
  associatedPullRequests: {
    nodes: {
      number: number;
      url: string;
      state: PR["state"];
      mergeable: PR["mergeable"];
      baseRefName: string;
      headRefOid?: string;
      updatedAt?: string | null;
      body?: string | null;
      closingIssuesReferences?: { nodes: { number: number; title?: string; state?: IssueInfo["state"]; repository?: { nameWithOwner?: string } }[] };
    }[];
  } | null;
};

type CompareResponse = { ahead_by: number; behind_by: number; merge_base_commit: { sha: string } | null };

async function compare(client: Client, owner: string, repo: string, base: string, baseSha: string | undefined, head: string, headSha: string): Promise<Comparison> {
  // A base that is not a branch in this repo has no known SHA. GitHub usually answers 404 for it.
  const range = baseSha ? `${baseSha}...${headSha}` : `${encodeURIComponent(base)}...${encodeURIComponent(head)}`;
  const c = await gh<CompareResponse>(client, `/repos/${owner}/${repo}/compare/${range}?per_page=1`);
  return { base, ahead: c.ahead_by, behind: c.behind_by, mergeBase: c.merge_base_commit?.sha ?? null };
}

function mapPR(node: NonNullable<RefNode["associatedPullRequests"]>["nodes"][number]): PR {
  return {
    number: node.number,
    url: node.url,
    state: node.state,
    mergeable: node.mergeable,
    baseRefName: node.baseRefName,
    headRefOid: node.headRefOid,
    updatedAt: node.updatedAt ?? null,
    body: node.body ?? null,
    closingIssues: (node.closingIssuesReferences?.nodes ?? []).filter(Boolean).map((issue) => ({
      number: issue.number,
      nameWithOwner: issue.repository?.nameWithOwner ?? "",
    })),
  };
}

function closingIssueInfo(owner: string, repo: string, nodes: RefNode[]): IssueInfo[] {
  const found = new Map<number, IssueInfo>();
  for (const node of nodes) {
    for (const pr of node.associatedPullRequests?.nodes ?? []) {
      for (const issue of pr.closingIssuesReferences?.nodes ?? []) {
        if (!issue?.number || !issue.state || !issue.title) continue;
        if (!sameRepo(owner, repo, issue.repository?.nameWithOwner ?? "")) continue;
        found.set(issue.number, { repo, number: issue.number, title: issue.title, state: issue.state });
      }
    }
  }
  return [...found.values()];
}

function candidateNumbers(owner: string, repo: string, branches: RemoteBranch[], pattern: string, extra: number[]): number[] {
  const found = new Set(extra.filter((number) => number > 0));
  let re: RegExp;
  try {
    re = new RegExp(pattern);
  } catch {
    re = new RegExp(DEFAULT_ISSUE_PATTERN);
  }
  for (const branch of branches) {
    re.lastIndex = 0;
    const fromName = re.exec(branch.name);
    if (fromName?.[1] && /^\d+$/.test(fromName[1])) found.add(Number(fromName[1]));
    const fromMessage = hasOwnCommits(branch) ? /#(\d+)/.exec(branch.message) : null;
    if (fromMessage) found.add(Number(fromMessage[1]));
    for (const pr of branch.prs) {
      for (const closing of pr.closingIssues ?? []) {
        if (closing.number > 0 && sameRepo(owner, repo, closing.nameWithOwner)) found.add(closing.number);
      }
    }
  }
  return [...found];
}

type IssueNode = {
  number: number;
  title: string;
  state: IssueInfo["state"];
  body?: string | null;
  updatedAt?: string | null;
  comments?: { nodes: { body: string; createdAt: string }[] };
};

async function lookupIssues(
  client: Client,
  owner: string,
  repo: string,
  numbers: number[],
  withHandoff: Set<number>,
): Promise<IssueInfo[]> {
  const issues: IssueInfo[] = [];
  for (let start = 0; start < numbers.length; start += 40) {
    const chunk = numbers.slice(start, start + 40);
    const fields = chunk
      .map((number) => {
        const handoff = withHandoff.has(number)
          ? ` comments(last: 20) { nodes { body createdAt } }`
          : "";
        return `i_${number}: issue(number: ${number}) { number title state body updatedAt${handoff} }`;
      })
      .join("\n");
    const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`;
    const page = await gh<{ data: { repository: Record<string, IssueNode | null> | null } }>(
      client,
      "/graphql",
      { method: "POST", body: JSON.stringify({ query, variables: { owner, name: repo } }) },
      true, // A "#21" in a commit message is often a PR or a typo. GitHub answers null for it and still returns the rest.
    );
    const repository = page.data?.repository;
    if (!repository) continue;
    for (const number of chunk) {
      const issue = repository[`i_${number}`];
      if (!issue?.number || !issue.title || !issue.state) continue;
      let body = issue.body ?? null;
      if (withHandoff.has(number) && issue.comments?.nodes?.length) {
        const handoff = [...issue.comments.nodes].reverse().find((comment) => /^\s*##\s+Handoff\b/i.test(comment.body ?? ""));
        if (handoff?.body) {
          body = `${body ?? ""}\n\n${handoff.body}`;
        }
      }
      issues.push({
        repo,
        number: issue.number,
        title: issue.title,
        state: issue.state,
        body,
        updatedAt: issue.updatedAt ?? null,
      });
    }
  }
  return issues;
}

export async function collectRepo(token: string, owner: string, repo: string, bases: string[], opts: CollectOptions = {}): Promise<{ branches: RemoteBranch[]; issues: IssueInfo[] }> {
  const state = opts.state ?? newGitHubState();
  const client: Client = { fetch: opts.fetch ?? fetch, token, state };
  const nodes: RefNode[] = [];
  for (let cursor: string | null = null; ; ) {
    const page: { data: { repository: { refs: { pageInfo: { hasNextPage: boolean; endCursor: string }; nodes: RefNode[] } } | null } } = await gh(
      client,
      "/graphql",
      { method: "POST", body: JSON.stringify({ query: QUERY, variables: { owner, name: repo, cursor } }) },
    );
    if (!page.data?.repository) throw new GitHubError(404, "GitHub GraphQL: repository was not found.");
    const refs = page.data.repository.refs;
    nodes.push(...(refs.nodes ?? []).filter(Boolean));
    if (!refs.pageInfo.hasNextPage) break;
    cursor = refs.pageInfo.endCursor;
  }

  const fromClosings = closingIssueInfo(owner, repo, nodes);
  const existingBases = bases.filter((base) => nodes.some((node) => node.name === base));
  const shaByName = new Map(nodes.map((node) => [node.name, node.target?.oid]));
  const cachePrefix = `${owner}/${repo}:`;
  const used = new Set<string>();
  const cachedCompare = async (base: string, node: RefNode): Promise<Comparison | null> => {
    const baseSha = shaByName.get(base);
    const headSha = node.target!.oid;
    const key = `${cachePrefix}${baseSha}...${headSha}`;
    used.add(key);
    const hit = baseSha ? state.compares.get(key) : undefined;
    // Two bases can sit on the same commit, so the name comes from this call.
    if (hit) return { ...hit, base };
    try {
      const fresh = await compare(client, owner, repo, base, baseSha, node.name, headSha);
      if (baseSha) state.compares.set(key, fresh);
      return fresh;
    } catch (error) {
      if (error instanceof GitHubError && [404, 422].includes(error.status)) return null;
      throw error;
    }
  };
  const branches = await mapPool(
    nodes.filter((node) => node.target?.oid),
    COMPARES_AT_ONCE,
    async (node): Promise<RemoteBranch> => {
      const prs = (node.associatedPullRequests?.nodes ?? []).filter(Boolean).map(mapPR);
      const isBase = bases.includes(node.name);
      let chosen: Comparison | null = null;
      let baseGuessed = false;
      if (!isBase) {
        const pr = pickPR(prs);
        const candidates = pr ? [pr.baseRefName] : existingBases;
        const comparisons: Comparison[] = [];
        for (const base of candidates) {
          const comparison = await cachedCompare(base, node);
          if (comparison) comparisons.push(comparison);
        }
        chosen = pickBase(comparisons);
        baseGuessed = !pr;
      }
      return {
        repo,
        name: node.name,
        sha: node.target!.oid,
        committedDate: node.target!.committedDate,
        message: node.target!.message,
        authorLogin: node.target!.author?.user?.login ?? null,
        authorName: node.target!.author?.name ?? null,
        prs,
        compare: chosen,
        baseGuessed,
      };
    },
  );
  for (const key of state.compares.keys()) if (key.startsWith(cachePrefix) && !used.has(key)) state.compares.delete(key);

  const numbers = candidateNumbers(owner, repo, branches, opts.issuePattern ?? DEFAULT_ISSUE_PATTERN, opts.extraIssueNumbers ?? []);
  // Handoff Remaining work lives in a comment. Fetch comments only for issues tied to an unmerged branch.
  const withHandoff = new Set<number>();
  for (const branch of branches) {
    const open = branch.prs.some((pr) => pr.state === "OPEN") || (branch.compare?.ahead ?? 0) > 0;
    if (!open) continue;
    // Numbers are resolved after lookup; use name/message/closing refs here.
    for (const pr of branch.prs) {
      for (const closing of pr.closingIssues ?? []) {
        if (closing.number > 0 && sameRepo(owner, repo, closing.nameWithOwner)) withHandoff.add(closing.number);
      }
    }
  }
  for (const number of numbers) {
    // Prefer comments for every candidate linked to any branch that is not clearly merged-only.
    const linked = branches.some((branch) => {
      const merged = branch.prs.some((pr) => pr.state === "MERGED") && !branch.prs.some((pr) => pr.state === "OPEN");
      if (merged && (branch.compare?.ahead ?? 0) === 0) return false;
      return branch.prs.some((pr) => pr.closingIssues?.some((closing) => closing.number === number));
    });
    if (linked) withHandoff.add(number);
  }
  const lookedUp = numbers.length ? await lookupIssues(client, owner, repo, numbers, withHandoff) : [];
  const issues = new Map<number, IssueInfo>();
  for (const issue of fromClosings) issues.set(issue.number, issue);
  for (const issue of lookedUp) issues.set(issue.number, issue);
  return { branches, issues: [...issues.values()] };
}
