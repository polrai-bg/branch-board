import { readSnapshot } from "@/lib/cache.ts";
import { loadConfig } from "@/lib/config.ts";
import { deleteBranch } from "@/lib/delete-branch.ts";

// Deletes a non-base branch on GitHub and on this Mac. Answers 409 with a `confirm` value when work would be lost.
export async function POST(req: Request) {
  if (req.headers.get("content-type") !== "application/json") {
    return Response.json({ error: "Expected application/json" }, { status: 415 });
  }
  const body = (await req.json().catch(() => null)) as { repo?: unknown; branch?: unknown; confirm?: unknown } | null;
  const repoName = typeof body?.repo === "string" ? body.repo : "";
  const branch = typeof body?.branch === "string" ? body.branch : "";
  if (!repoName || !branch || branch.startsWith("-") || branch.includes("..")) {
    return Response.json({ error: "Missing repo or branch." }, { status: 400 });
  }
  const repo = loadConfig().repos.find((item) => item.name === repoName);
  if (!repo?.localPath) return Response.json({ error: "This repo has no local folder, so the branch was not deleted." }, { status: 400 });

  const prs = readSnapshot().branches.find((item) => item.repo === repoName && item.name === branch)?.prs ?? [];
  const confirm = typeof body?.confirm === "string" ? body.confirm : undefined;
  const result = await deleteBranch({ localPath: repo.localPath, bases: repo.bases, branch, prs, confirm });
  if (result.ok) return Response.json(result);
  const { status, ...rest } = result;
  return Response.json(rest, { status });
}
