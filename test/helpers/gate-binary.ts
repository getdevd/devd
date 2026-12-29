import { existsSync } from "node:fs";

/**
 * The devd binary the gate compiled once for the run: scripts/test-run.sh gives its path in
 * DEVD_TEST_BINARY, wherever that path is. This never builds one and never looks at a default
 * path: an unset variable or a missing file throws a message that names DEVD_TEST_BINARY.
 */
export function gateBinary(env: Readonly<Record<string, string | undefined>>): string {
  const path = env.DEVD_TEST_BINARY;
  if (path === undefined || path === "") {
    throw new Error("DEVD_TEST_BINARY is not set: run this test through scripts/test-run.sh");
  }
  if (!existsSync(path)) {
    throw new Error(`no devd binary at ${path}: DEVD_TEST_BINARY must hold the gate's build`);
  }
  return path;
}
