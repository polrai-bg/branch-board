import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dirname, "../scripts/check-private.mjs");

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "bb-private-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "diff.renames=true", ...args], { cwd: dir });
  git("init", "-b", "main");
  writeFileSync(join(dir, "branchboard.config.json"), JSON.stringify({ github: { owner: "example-owner" }, repos: [{ name: "demo-repo" }] }));
  writeFileSync(join(dir, "a.txt"), Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\n"));
  git("add", "a.txt");
  git("commit", "-m", "init");
  return { dir, git, check: () => spawnSync(process.execPath, [script], { cwd: dir, encoding: "utf8" }) };
}

test("a renamed file that gains a private value is blocked", (t) => {
  const repo = setup(t);
  repo.git("mv", "a.txt", "b.txt");
  appendFileSync(join(repo.dir, "b.txt"), "\nexample-owner\n");
  repo.git("add", "b.txt");
  const result = repo.check();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /b\.txt/);
});

test("a clean rename passes", (t) => {
  const repo = setup(t);
  repo.git("mv", "a.txt", "b.txt");
  assert.equal(repo.check().status, 0);
});
