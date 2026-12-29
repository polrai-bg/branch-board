import { test } from "node:test";
import assert from "node:assert/strict";
import { GitHubError, collectRepo, newGitHubState } from "../src/lib/github.ts";
import { statusOf } from "../src/lib/merge.ts";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

test("401 token throws GitHubError", async () => {
  const fetchImpl: typeof fetch = async () => json(401, { message: "Bad credentials" });
  await assert.rejects(() => collectRepo("token", "example-owner", "demo-repo", ["main"], { fetch: fetchImpl }), (error: unknown) => {
    assert.ok(error instanceof GitHubError);
    assert.equal(error.status, 401);
    return true;
  });
});

test("deleted PR base keeps the row with no counts, and UNKNOWN mergeable stays Open PR", async () => {
  const urls: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    urls.push(url);
    if (url.includes("/compare/")) return json(404, { message: "Not Found" });
    const query = JSON.parse(String(init?.body)).query as string;
    if (query.includes("issue(number:")) {
      return json(200, { data: { repository: { i_7: { number: 7, title: "Seven", state: "OPEN" } } } });
    }
    return json(200, {
      data: {
        repository: {
          refs: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                name: "main",
                target: { oid: "base", committedDate: "2026-01-01T00:00:00Z", message: "init", author: { name: "A", user: { login: "a" } } },
                associatedPullRequests: { nodes: [] },
              },
              {
                name: "cursor/7-slug",
                target: { oid: "abc", committedDate: "2026-01-02T00:00:00Z", message: "work", author: { name: "A", user: { login: "a" } } },
                associatedPullRequests: {
                  nodes: [
                    {
                      number: 3,
                      url: "https://example.test/pull/3",
                      state: "OPEN",
                      mergeable: "UNKNOWN",
                      baseRefName: "gone",
                      updatedAt: "2026-01-02T00:00:00Z",
                      closingIssuesReferences: { nodes: [{ number: 7, title: "Seven", state: "OPEN", repository: { nameWithOwner: "example-owner/demo-repo" } }] },
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    });
  };

  const { branches, issues } = await collectRepo("token", "example-owner", "demo-repo", ["main"], { fetch: fetchImpl });
  assert.equal(branches.length, 2);
  const feature = branches.find((branch) => branch.name === "cursor/7-slug");
  const main = branches.find((branch) => branch.name === "main");
  assert.ok(feature);
  assert.equal(feature.compare, null);
  assert.equal(feature.prs[0].mergeable, "UNKNOWN");
  assert.equal(statusOf(feature), "Open PR");
  assert.ok(main);
  assert.equal(main.compare, null);
  assert.equal(main.baseGuessed, false);
  assert.equal(main.prs.length, 0);
  assert.equal(urls.some((url) => url.includes("/compare/")), true);
  assert.equal(urls.some((url) => url.includes("/compare/main")), false);
  assert.equal(issues.find((issue) => issue.number === 7)?.title, "Seven");
});

function refsPage(message: string) {
  const author = { name: "A", user: { login: "a" } };
  return {
    data: {
      repository: {
        refs: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            { name: "main", target: { oid: "base", committedDate: "2026-01-01T00:00:00Z", message: "init", author }, associatedPullRequests: { nodes: [] } },
            { name: "7-topic", target: { oid: "abc", committedDate: "2026-01-02T00:00:00Z", message, author }, associatedPullRequests: { nodes: [] } },
          ],
        },
      },
    },
  };
}

function lookupReturning(body: unknown): typeof fetch {
  return async (input, init) => {
    if (String(input).includes("/compare/")) return json(200, { ahead_by: 1, behind_by: 0, merge_base_commit: { sha: "base" } });
    const query = JSON.parse(String(init?.body)).query as string;
    return json(200, query.includes("issue(number:") ? body : refsPage("Follow up to #21"));
  };
}

test("a #number that is not an issue does not fail the repo or drop the other issues", async () => {
  const fetchImpl = lookupReturning({
    data: { repository: { i_7: { number: 7, title: "Seven", state: "OPEN" }, i_21: null } },
    errors: [{ type: "NOT_FOUND", path: ["repository", "i_21"], message: "Could not resolve to an Issue with the number of 21." }],
  });
  const { branches, issues } = await collectRepo("token", "example-owner", "demo-repo", ["main"], { fetch: fetchImpl });
  assert.equal(branches.length, 2);
  assert.deepEqual(issues.map((issue) => issue.number), [7]);
});

test("any other issue lookup error still fails the repo", async () => {
  const fetchImpl = lookupReturning({
    data: { repository: { i_7: null, i_21: null } },
    errors: [
      { type: "NOT_FOUND", message: "Could not resolve to an Issue with the number of 21." },
      { type: "FORBIDDEN", message: "Resource not accessible" },
    ],
  });
  await assert.rejects(() => collectRepo("token", "example-owner", "demo-repo", ["main"], { fetch: fetchImpl }), /Resource not accessible/);
});

// A repo with `count` branches off main. `compare` answers each compare call; calls and the peak in flight are recorded.
function fakeRepo(count: number, compare: (call: number) => Response = () => json(200, { ahead_by: 2, behind_by: 1, merge_base_commit: { sha: "mb" } })) {
  const seen = { compares: 0, requests: 0, peak: 0, baseSha: "base1" };
  let active = 0;
  const fetchImpl: typeof fetch = async (input) => {
    seen.requests += 1;
    if (!String(input).includes("/compare/")) {
      const node = (name: string, oid: string) => ({ name, target: { oid, committedDate: "2026-01-01T00:00:00Z", message: "work", author: null }, associatedPullRequests: { nodes: [] } });
      const nodes = [node("main", seen.baseSha), ...Array.from({ length: count }, (_, i) => node(`topic-${i}`, `sha${i}`))];
      return json(200, { data: { repository: { refs: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } });
    }
    seen.compares += 1;
    const response = compare(seen.compares);
    active += 1;
    seen.peak = Math.max(seen.peak, active);
    await new Promise((resolve) => setTimeout(resolve, 1));
    active -= 1;
    return response;
  };
  const state = newGitHubState();
  return { seen, state, collect: () => collectRepo("token", "example-owner", "demo-repo", ["main"], { fetch: fetchImpl, state }) };
}

const secondaryLimit = (headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ message: "You have exceeded a secondary rate limit." }), { status: 403, headers });

test("an unchanged repo is not compared again", async () => {
  const repo = fakeRepo(5);
  const first = await repo.collect();
  const second = await repo.collect();
  assert.equal(repo.seen.compares, 5);
  assert.deepEqual(second, first);
  assert.equal(second.branches.find((branch) => branch.name === "topic-0")?.compare?.ahead, 2);
});

test("a new base commit is compared again, and the old results are dropped", async () => {
  const repo = fakeRepo(5);
  await repo.collect();
  repo.seen.baseSha = "base2";
  await repo.collect();
  assert.equal(repo.seen.compares, 10);
  assert.equal(repo.state.compares.size, 5);
});

test("a large repo is compared a few branches at a time", async () => {
  const repo = fakeRepo(30);
  await repo.collect();
  assert.equal(repo.seen.compares, 30);
  assert.ok(repo.seen.peak <= 4, `peak was ${repo.seen.peak}`);
});

test("a rate limit stops the rest of the calls until GitHub's retry-after passes", async () => {
  const repo = fakeRepo(30, () => secondaryLimit({ "retry-after": "120" }));
  const before = Date.now();
  await assert.rejects(repo.collect, (error: unknown) => {
    assert.ok(error instanceof GitHubError);
    assert.ok(error.retryAt && error.retryAt >= before + 120_000 && error.retryAt <= Date.now() + 120_000);
    return true;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(repo.seen.compares <= 4, `sent ${repo.seen.compares}`);

  const sent = repo.seen.requests;
  await assert.rejects(repo.collect, (error: unknown) => error instanceof GitHubError && error.retryAt !== undefined);
  assert.equal(repo.seen.requests, sent, "nothing is sent while paused");
});

test("a rate limit with no headers pauses for a minute", async () => {
  const repo = fakeRepo(1, () => secondaryLimit());
  const before = Date.now();
  await assert.rejects(repo.collect);
  assert.ok(repo.state.pausedUntil >= before + 60_000);
});

test("an exhausted hourly limit pauses until its reset time", async () => {
  const reset = Math.floor(Date.now() / 1000) + 900;
  const repo = fakeRepo(1, () => new Response(JSON.stringify({ message: "API rate limit exceeded" }), { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) } }));
  await assert.rejects(repo.collect);
  assert.equal(repo.state.pausedUntil, reset * 1000);
});

test("after a pause, finished comparisons are not repeated", async () => {
  const repo = fakeRepo(30, (call) => (call === 13 ? secondaryLimit() : json(200, { ahead_by: 1, behind_by: 0, merge_base_commit: null })));
  await assert.rejects(repo.collect);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const done = repo.state.compares.size;
  assert.ok(done >= 12);
  const sent = repo.seen.compares;
  repo.state.pausedUntil = 0;
  await repo.collect();
  assert.equal(repo.seen.compares - sent, 30 - done);
});

test("a permission error does not pause anything", async () => {
  const repo = fakeRepo(1, () => json(403, { message: "Resource not accessible by personal access token" }));
  await assert.rejects(repo.collect, /Resource not accessible/);
  assert.equal(repo.state.pausedUntil, 0);
});

test("a GraphQL rate limit pauses too", async () => {
  const state = newGitHubState();
  const fetchImpl: typeof fetch = async () => json(200, { errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] });
  await assert.rejects(() => collectRepo("token", "example-owner", "demo-repo", ["main"], { fetch: fetchImpl, state }));
  assert.ok(state.pausedUntil > Date.now());
});
