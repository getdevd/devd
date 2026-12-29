import { z } from "zod";
import { err, ok, type Result } from "../core/result.ts";
import type { OpenConnection } from "../trackers/cards.ts";
import type { TrackerError } from "../trackers/tracker.ts";
import { parseCommand } from "./args.ts";

type Output = { readonly json: unknown; readonly text: string };

/**
 * `devd tracker whoami`: reads the Linear viewer through the project's connection and prints
 * its name and the credential kind (`app` or `api-key`). It never prints a key or a token.
 */
export function parseWhoami(
  args: readonly string[],
  options: Parameters<typeof parseCommand>[1],
  flags: z.ZodType<{ project?: string | undefined; json?: boolean | undefined }>,
) {
  const res = parseCommand(args, options, flags, z.tuple([]));
  if (!res.ok) return res.error;
  return {
    project: res.value.flags.project,
    json: res.value.flags.json === true,
    action: whoami,
  };
}

async function whoami(open: OpenConnection): Promise<Result<Output, TrackerError>> {
  if (open.tracker.viewer === undefined) {
    return err({ kind: "request-failed", detail: "this connection has no viewer to read" });
  }
  const viewer = await open.tracker.viewer();
  if (!viewer.ok) return viewer;
  const { name, credential } = viewer.value;
  return ok({ json: { name, credential }, text: `${name}  ${credential}` });
}
