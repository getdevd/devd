import type { NewSession } from "../../src/core/store.ts";
import { type engineerRepo, ID1 } from "./engineer-repo.ts";

export const as = (id: string) => ({ DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: id });

export const row = (t: Awaited<ReturnType<typeof engineerRepo>>, id = ID1) =>
  t.db((s) => s.getSession(id));

export function extra(t: Awaited<ReturnType<typeof engineerRepo>>, over: Partial<NewSession>) {
  const base: NewSession = {
    session_id: "x",
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: null,
    machine: "hq",
    runtime: "fake",
    handle: "x",
    cwd: t.repo.dir,
    status: "running",
    started_at: 1,
  };
  return { ...base, ...over };
}
