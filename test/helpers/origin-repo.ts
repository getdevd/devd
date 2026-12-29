import { join } from "node:path";
import { gitIn } from "./git-in.ts";
import { tempDir } from "./tmp.ts";

/** Makes `dir` a git repo with one commit and a bare `origin` that holds it (integration tests only). */
export async function withOrigin(dir: string): Promise<void> {
  const origin = join(tempDir(), "origin.git");
  await gitIn(dir, "init", "-q", "-b", "main");
  await gitIn(dir, "commit", "-q", "--allow-empty", "-m", "base");
  await gitIn(dir, "clone", "-q", "--bare", dir, origin);
  await gitIn(dir, "remote", "add", "origin", origin);
}
