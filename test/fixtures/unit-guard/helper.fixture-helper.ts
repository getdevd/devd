/** A helper module that starts a process: the indirect route of routes.fixture.ts. */
// biome-ignore lint/style/noRestrictedImports: the route under test.
import { execFileSync } from "node:child_process";

export function startViaHelper(): unknown {
  return execFileSync("true");
}
