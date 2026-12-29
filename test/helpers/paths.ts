/** Where the repo is and its version: no process, no I/O beyond reading package.json. */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";

export const REPO_ROOT = resolve(import.meta.dir, "..", "..");

export const PKG_VERSION = z
  .object({ version: z.string() })
  .parse(JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"))).version;
