// Deletes a branch on GitHub and on this Mac. Commits that would be lost stop it until the caller confirms them.
import { GIT_FETCH_TIMEOUT_MS, defaultGit, parseWorktrees, type GitRunner } from "./local.ts";
import type { PR } from "./merge.ts";

export type DeleteResult =
  | { ok: true; github: boolean; sha: string }
  | { ok: false; status: number; error: string; confirm?: string; reasons?: string[] };

function firstLine(text: string): string {
  return text.trim().split("\n")[0] || "git failed";
}

export async function deleteBranch(
  input: { localPath: string; bases: string[]; branch: string; prs: PR[]; confirm?: string },
  git: GitRunner = defaultGit(),
): Promise<DeleteResult> {
  const { localPath, bases, branch, prs } = input;
  const fail = (status: number, error: string): DeleteResult => ({ ok: false, status, error });
  if (bases.includes(branch)) return fail(400, "That branch is a base and was not deleted.");

  const listed = await git(["worktree", "list", "--porcelain"], localPath);
  if (listed.code !== 0) return fail(500, `Nothing was deleted: ${firstLine(listed.stderr)}`);
  const tree = parseWorktrees(listed.stdout).find((item) => item.branch === branch);
  if (tree) return fail(400, `That branch is checked out in ${tree.path}. Switch off it before deleting it.`);

  const shaOf = async (ref: string) => {
    const found = await git(["show-ref", "--verify", "--hash", ref], localPath);
    return found.code === 0 ? found.stdout.trim() : null;
  };
  const local = await shaOf(`refs/heads/${branch}`);
  const remote = await shaOf(`refs/remotes/origin/${branch}`);
  const sha = local ?? remote;
  if (!sha) return fail(404, "No branch with that name was found, so nothing was deleted.");

  // Kept somewhere else: reachable from a base, or from the commit a merged PR was merged at (covers squash merges).
  const kept: string[] = [];
  for (const base of bases) {
    for (const ref of [`refs/heads/${base}`, `refs/remotes/origin/${base}`]) if (await shaOf(ref)) kept.push(ref);
  }
  for (const pr of prs) {
    if (pr.state !== "MERGED" || !pr.headRefOid) continue;
    if ((await git(["cat-file", "-e", `${pr.headRefOid}^{commit}`], localPath)).code === 0) kept.push(pr.headRefOid);
  }
  const count = async (tips: string[], not: string[]) => {
    const result = await git(["rev-list", "--count", ...tips, "--not", ...not], localPath);
    return result.code === 0 ? Number(result.stdout.trim()) : NaN;
  };
  const lost = await count([local, remote].filter((tip) => tip !== null), kept);
  const onlyHere = local ? await count([local], remote ? [...kept, remote] : kept) : 0;
  if (Number.isNaN(lost) || Number.isNaN(onlyHere)) return fail(500, "Could not check for unmerged commits, so nothing was deleted.");

  const open = prs.filter((pr) => pr.state === "OPEN");
  const reasons: string[] = [];
  if (lost > 0) reasons.push(`${lost} ${lost === 1 ? "commit is" : "commits are"} not merged${onlyHere > 0 ? `, ${onlyHere} of them only on this Mac` : ""}.`);
  for (const pr of open) reasons.push(`PR #${pr.number} is open and will be closed.`);
  // Names the exact state the user agreed to lose. A new commit or PR makes it stale.
  const confirm = [local, remote, ...open.map((pr) => pr.number)].join(":");
  if (reasons.length > 0 && input.confirm !== confirm) return { ok: false, status: 409, error: reasons.join(" "), confirm, reasons };

  // GitHub first, and only if it still has the commit checked above. A refusal leaves both copies in place.
  if (remote) {
    const ref = `refs/heads/${branch}`;
    const pushed = await git(["push", `--force-with-lease=${ref}:${remote}`, "origin", `:${ref}`], localPath, GIT_FETCH_TIMEOUT_MS);
    if (pushed.code !== 0) {
      const detail = /stale info/.test(pushed.stderr) ? "the branch changed on GitHub. Refresh, then try again." : pushed.timedOut ? "the push timed out." : firstLine(pushed.stderr);
      return fail(500, `Nothing was deleted on this Mac: ${detail}`);
    }
  }
  if (local) {
    const deleted = await git(["branch", "-D", "--", branch], localPath);
    if (deleted.code !== 0) return fail(500, `${remote ? "Deleted on GitHub, but not" : "Not deleted"} on this Mac: ${firstLine(deleted.stderr)}`);
  }
  return { ok: true, github: Boolean(remote), sha };
}
