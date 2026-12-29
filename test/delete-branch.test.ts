import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deleteBranch } from "../src/lib/delete-branch.ts";
import type { PR } from "../src/lib/merge.ts";

const env = {
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

// A real bare origin and a clone on main, with main pushed.
function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "bb-delete-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const origin = join(dir, "origin.git");
  const work = join(dir, "work");
  const run = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const git = (...args: string[]) => run(work, ...args);
  run(dir, "init", "--bare", "-b", "main", origin);
  run(dir, "init", "-b", "main", work);
  git("remote", "add", "origin", origin);
  git("commit", "--allow-empty", "-m", "init");
  git("push", "origin", "main");
  const commitOn = (branch: string, message: string) => {
    git("switch", branch);
    git("commit", "--allow-empty", "-m", message);
    git("switch", "main");
    return git("rev-parse", branch);
  };
  const has = (cwd: string, branch: string) => run(cwd, "for-each-ref", "--format=%(refname)", `refs/heads/${branch}`) !== "";
  const remove = (branch: string, prs: PR[] = [], confirm?: string) => deleteBranch({ localPath: work, bases: ["main"], branch, prs, confirm });
  return { dir, origin, work, run, git, commitOn, remove, onMac: (b: string) => has(work, b), onGitHub: (b: string) => has(origin, b) };
}

const pr = (number: number, state: PR["state"], headRefOid?: string): PR => ({ number, state, headRefOid, url: "", mergeable: "UNKNOWN", baseRefName: "main" });

test("a branch with nothing of its own is deleted in both places and returns its commit", async (t) => {
  const repo = setup(t);
  repo.git("branch", "topic");
  repo.git("push", "origin", "topic");
  const sha = repo.git("rev-parse", "topic");
  assert.deepEqual(await repo.remove("topic"), { ok: true, github: true, sha });
  assert.equal(repo.onMac("topic"), false);
  assert.equal(repo.onGitHub("topic"), false);
});

test("unpushed commits stop the delete until the caller confirms them", async (t) => {
  const repo = setup(t);
  repo.git("branch", "topic");
  repo.git("push", "origin", "topic");
  repo.commitOn("topic", "only here");

  const asked = await repo.remove("topic");
  assert.ok(!asked.ok);
  assert.equal(asked.status, 409);
  assert.match(asked.reasons?.join(" ") ?? "", /1 commit .*only on this Mac/);
  assert.equal(repo.onMac("topic"), true);
  assert.equal(repo.onGitHub("topic"), true);

  const done = await repo.remove("topic", [], asked.confirm);
  assert.equal(done.ok, true);
  assert.equal(repo.onMac("topic"), false);
  assert.equal(repo.onGitHub("topic"), false);
});

test("a confirmation does not cover commits made after it", async (t) => {
  const repo = setup(t);
  repo.git("branch", "topic");
  repo.commitOn("topic", "first");
  const asked = await repo.remove("topic");
  assert.ok(!asked.ok);
  repo.commitOn("topic", "second");
  const again = await repo.remove("topic", [], asked.confirm);
  assert.ok(!again.ok);
  assert.equal(again.status, 409);
  assert.equal(repo.onMac("topic"), true);
});

test("unmerged commits on a GitHub-only branch need a confirmation", async (t) => {
  const repo = setup(t);
  repo.git("branch", "topic");
  repo.commitOn("topic", "pushed work");
  repo.git("push", "origin", "topic");
  repo.git("branch", "-D", "topic");
  const asked = await repo.remove("topic");
  assert.ok(!asked.ok);
  assert.equal(asked.status, 409);
  assert.match(asked.reasons?.join(" ") ?? "", /1 commit .*not merged/);
  assert.equal(repo.onGitHub("topic"), true);
});

test("a squash-merged branch needs no confirmation, but later commits do", async (t) => {
  const repo = setup(t);
  repo.git("branch", "topic");
  const merged = repo.commitOn("topic", "squashed by the PR");
  repo.git("push", "origin", "topic");
  repo.commitOn("topic", "after the merge");
  const asked = await repo.remove("topic", [pr(1, "MERGED", merged)]);
  assert.ok(!asked.ok);
  assert.equal(asked.status, 409);

  repo.git("branch", "-f", "topic", merged);
  assert.equal((await repo.remove("topic", [pr(1, "MERGED", merged)])).ok, true);
});

test("an open PR needs a confirmation", async (t) => {
  const repo = setup(t);
  repo.git("branch", "topic");
  repo.git("push", "origin", "topic");
  const asked = await repo.remove("topic", [pr(12, "OPEN")]);
  assert.ok(!asked.ok);
  assert.equal(asked.status, 409);
  assert.match(asked.reasons?.join(" ") ?? "", /#12/);
});

test("commits on GitHub that were never fetched stop the delete, and the local branch stays", async (t) => {
  const repo = setup(t);
  repo.git("branch", "topic");
  repo.git("push", "origin", "topic");
  const other = join(repo.dir, "other");
  repo.run(repo.dir, "clone", "-b", "topic", repo.origin, other);
  repo.run(other, "commit", "--allow-empty", "-m", "someone else");
  repo.run(other, "push", "origin", "topic");

  const result = await repo.remove("topic");
  assert.ok(!result.ok);
  assert.equal(repo.onGitHub("topic"), true);
  assert.equal(repo.onMac("topic"), true);
});

test("a name that is not a branch is an error, not a success", async (t) => {
  const repo = setup(t);
  const result = await repo.remove("/tmp/some/worktree");
  assert.ok(!result.ok);
  assert.equal(result.status, 404);
});

test("a branch checked out in another worktree is kept everywhere", async (t) => {
  const repo = setup(t);
  repo.git("branch", "topic");
  repo.git("push", "origin", "topic");
  repo.git("worktree", "add", join(repo.dir, "tree"), "topic");
  const result = await repo.remove("topic");
  assert.ok(!result.ok);
  assert.equal(result.status, 400);
  assert.match(result.error, /checked out/);
  assert.equal(repo.onGitHub("topic"), true);
});

test("a base is never deleted", async (t) => {
  const repo = setup(t);
  repo.git("switch", "-c", "elsewhere");
  const result = await repo.remove("main");
  assert.ok(!result.ok);
  assert.equal(result.status, 400);
  assert.equal(repo.onMac("main"), true);
});
