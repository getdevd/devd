import { exec } from "./cli.ts";
import { gitIn } from "./git-in.ts";

/**
 * Tags `commit` of the repo as the release of the devd on PATH, as a post-deploy verifier
 * start reads it: the tag `v<version>` must hold the landed commit. Returns the tag name.
 */
export async function tagInstalledRelease(repo: string, commit: string): Promise<string> {
  const res = await exec({
    cmd: "devd",
    args: ["--version"],
    purpose: "test: read the installed devd version",
    timeoutMs: 10_000,
  });
  const version = res.stdout.trim().split("\n")[0]?.trim() ?? "";
  if (res.exitCode !== 0 || version === "") throw new Error("no devd version on PATH");
  const tag = `v${version}`;
  await gitIn(repo, "tag", "-f", tag, commit);
  return tag;
}
