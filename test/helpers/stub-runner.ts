import { err, ok, type Result } from "../../src/core/result.ts";
import type { SessionBuckets, SessionUsage } from "../../src/core/store.ts";
import type {
  EndedPane,
  MachineSession,
  PaneReading,
  ScanReads,
  SessionError,
  SessionRef,
  SessionRunner,
  SessionSpec,
  SessionStatus,
  StopOutcome,
} from "../../src/sessions/runner.ts";
import type { GitRunner } from "../../src/vcs/git.ts";

/** A runner whose processes live in a map: tests end one by hand, as a crash would. */
export class StubRunner implements SessionRunner {
  readonly status_ = new Map<string, SessionStatus>();
  readonly stops: string[] = [];
  readonly resumes: string[] = [];
  readonly detached: (readonly string[])[] = [];

  async probeLive(): Promise<Result<boolean, SessionError>> {
    return ok(false);
  }

  async start(_spec?: SessionSpec): Promise<Result<SessionRef, SessionError>> {
    return err<SessionError>({ kind: "start-failed", detail: "not used" });
  }
  async stop(s: SessionRef): Promise<Result<StopOutcome, SessionError>> {
    this.stops.push(s.sessionId);
    const was = this.status_.get(s.sessionId);
    this.status_.set(s.sessionId, "stopped");
    return ok(was === "stopped" ? "already-ended" : "stopped");
  }
  async sweep(_s?: SessionRef): Promise<Result<number, SessionError>> {
    return ok(0);
  }
  async resume(s: SessionRef): Promise<Result<void, SessionError>> {
    this.resumes.push(s.sessionId);
    this.status_.set(s.sessionId, "running");
    return ok(undefined);
  }
  async status(s: SessionRef): Promise<Result<SessionStatus, SessionError>> {
    return ok(this.status_.get(s.sessionId) ?? "stopped");
  }
  async usage(_s?: SessionRef): Promise<Result<SessionUsage | null, SessionError>> {
    return ok(null);
  }
  async buckets(_s?: SessionRef): Promise<Result<SessionBuckets | null, SessionError>> {
    return ok(null);
  }
  async idle(_s?: SessionRef): Promise<Result<number | null, SessionError>> {
    return ok(null);
  }
  async activity(_s?: SessionRef): Promise<Result<PaneReading, SessionError>> {
    return err<SessionError>({ kind: "pane-failed", detail: "not used" });
  }
  async pane(_s?: SessionRef, _lines?: number): Promise<Result<string, SessionError>> {
    return err<SessionError>({ kind: "pane-failed", detail: "not used" });
  }
  async endedPane(_s?: SessionRef, _lines?: number): Promise<Result<EndedPane, SessionError>> {
    return err<SessionError>({ kind: "pane-failed", detail: "not used" });
  }
  async sendKeys(
    _s?: SessionRef,
    _keys?: { readonly text: string } | "Enter" | "Escape" | "Down" | "Up" | "Down" | "Up",
  ): Promise<Result<void, SessionError>> {
    return err<SessionError>({ kind: "keys-failed", detail: "not used" });
  }
  async scan(
    _s?: readonly SessionRef[],
    _lines?: number,
  ): Promise<Result<ScanReads[], SessionError>> {
    return ok([]);
  }
  /** The ids `loadedUnits` finds, or the reason it cannot list them. */
  units: string[] | string = [];
  loadedCalls = 0;
  async loadedUnits(): Promise<Result<string[], SessionError>> {
    this.loadedCalls += 1;
    return typeof this.units === "string"
      ? err<SessionError>({ kind: "list-failed", detail: this.units })
      : ok(this.units);
  }
  async attemptUnitAbsent(): Promise<boolean> {
    return false;
  }
  async machineSessions(): Promise<Result<MachineSession[], SessionError>> {
    return ok([]);
  }
  async machineSessionsStrict(): Promise<Result<MachineSession[], SessionError>> {
    return ok([]);
  }
  async outsideWork() {
    return ok({ foreign: [], load1: 0.1, cores: 4 });
  }
  async detach(argv: readonly string[]): Promise<Result<void, SessionError>> {
    this.detached.push(argv);
    return ok(undefined);
  }
  async once() {
    return err<SessionError>({ kind: "once-failed", detail: "not used" });
  }
}

export const NO_GIT: GitRunner = async () => {
  throw new Error("git is not used by the block form");
};
