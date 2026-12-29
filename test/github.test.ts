import { test } from "node:test";
import assert from "node:assert/strict";
import { GitHubError, collectRepo } from "../src/lib/github.ts";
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
