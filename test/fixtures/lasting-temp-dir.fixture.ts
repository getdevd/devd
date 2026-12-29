/**
 * A child process for test/integration/helpers/lasting-temp-dir.test.ts. It makes one lasting
 * temp directory under $TMPDIR, prints its path, then ends the way its argument says:
 * `term` sends itself SIGTERM, `exit` ends normally.
 */
import { lastingTempDir } from "../helpers/tmp.ts";

const dir = lastingTempDir(process.argv[3] ?? "devd-mutate-", () => {});
console.log(dir);
if (process.argv[2] === "term") {
  // The SIGTERM handler ends the process with 143. A handler that did not would let the
  // process end with 0 (or by the signal), which the test sees as another exit code.
  process.kill(process.pid, "SIGTERM");
}
