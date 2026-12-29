import { join } from "node:path";
import { inCliContext } from "../core/call-context.ts";
import { devdHome, loadConfig } from "../core/config.ts";
import { useGitHooksFolder } from "../core/run.ts";
import { LATEST_SCHEMA_VERSION } from "../core/store.ts";
import { HQ_PROTOCOL, versionLine } from "../core/version.ts";
import { gitHooksFolderOf } from "../sessions/git-hooks.ts";
import { isHelpRequest } from "./args.ts";
import { askWorkerCommand } from "./ask-worker.ts";
import { blockDeciderCommand } from "./block-decider.ts";
import { blockerCommand } from "./blocker.ts";
import { blocksCommand } from "./blocks.ts";
import { captureCommand } from "./capture.ts";
import { cardCommand, refreshSessionCard } from "./card.ts";
import { resolveGateCard } from "./card-arg.ts";
import { reproduceCommand } from "./card-reproduce.ts";
import { codexPublishCommand } from "./codex-publish.ts";
import { codexRelayCommand } from "./codex-relay.ts";
import { runRecorded } from "./command-record.ts";
import { configCommand } from "./config.ts";
import { decisionCommand } from "./decision.ts";
import { deployExecCommand } from "./deploy-exec.ts";
import { type CliDeps, EXIT_FAIL, EXIT_HQ_MISMATCH, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { designCommand } from "./design.ts";
import { digestCommand } from "./digest.ts";
import { doctorCommand } from "./doctor.ts";
import {
  codexBlockCommand,
  codexDoneCommand,
  doneCommand,
  doneHandoffCommand,
  stuckCommand,
} from "./done.ts";
import { doneCleanupCommand } from "./done-cleanup.ts";
import { emCommand } from "./em.ts";
import { evalRoleCommand } from "./eval.ts";
import { evalAnswererReplayCommand } from "./eval-answerer-replay.ts";
import { evalEngineerCommand, evalEngineerSuiteCommand } from "./eval-engineer.ts";
import { evalExtractCommand } from "./eval-extract.ts";
import { evalReleaseCommand } from "./eval-release.ts";
import {
  evalReplayExtractCommand,
  evalReplayGateCommand,
  evalReplayJudgeCommand,
} from "./eval-replay.ts";
import { REVIEW_EVALS } from "./eval-review.ts";
import { evalRoadmapCommand, evalRoadmapReplayCommand } from "./eval-roadmap.ts";
import { evalTlCommand, evalTlSuiteCommand } from "./eval-tl.ts";
import { evalVerifierCommand } from "./eval-verifier.ts";
import { eventsCommand } from "./events.ts";
import { followupCommand } from "./followup.ts";
import { gapCommand } from "./gap.ts";
import { groomExecCommand } from "./groom-exec.ts";
import { handoffCommand } from "./handoff.ts";
import { hookCommand } from "./hook.ts";
import { EXIT_HQ_AHEAD_BEFORE_RUN, inSession } from "./hq-ahead.ts";
import { hqCallOf, hqStore } from "./hq-call.ts";
import { hqForwardCommand } from "./hq-forward.ts";
import { HQ_OPS, hqCommand } from "./hq-ops.ts";
import { hqStoreCommand } from "./hq-store.ts";
import { improveCommand } from "./improve.ts";
import { initCommand } from "./init.ts";
import { kitCommand } from "./kit.ts";
import { limitCommand } from "./limit.ts";
import { machineCommand } from "./machine.ts";
import { machinesCommand } from "./machines-capabilities.ts";
import { matrixCommand } from "./matrix.ts";
import { recoverMessageCommand } from "./message-delivery.ts";
import {
  ackCommand,
  answerCommand,
  askCommand,
  inboxCommand,
  messagesCommand,
  ownerCommand,
  tellCommand,
} from "./messages.ts";
import { metricsCommand } from "./metrics.ts";
import { metricsBlockersCommand } from "./metrics-blockers.ts";
import { escalationsCommand } from "./metrics-escalations.ts";
import { metricsFleetCommand } from "./metrics-fleet.ts";
import { metricsLandedCommand } from "./metrics-landed.ts";
import { metricsMessagesCommand } from "./metrics-messages.ts";
import { metricsModelsCommand } from "./metrics-models.ts";
import { metricsOpenStuckCommand } from "./metrics-open-stuck.ts";
import { metricsSlowLoopCommand } from "./metrics-slow-loop.ts";
import { metricsStuckCommand } from "./metrics-stuck.ts";
import { metricsTargetsCommand } from "./metrics-targets.ts";
import { metricsTimeCommand } from "./metrics-time.ts";
import { metricsTimelineCommand } from "./metrics-timeline.ts";
import { metricsTopCommand } from "./metrics-top.ts";
import { milestoneCommand } from "./milestone.ts";
import { needsCommand } from "./needs.ts";
import { operatorCommand } from "./operator.ts";
import { ownerNeedCommand } from "./owner-need.ts";
import { paneCommand } from "./pane.ts";
import { pmvCommand } from "./pmv.ts";
import { pollCommand } from "./poll.ts";
import { pricesCommand } from "./prices.ts";
import { projectCommand } from "./project-repo.ts";
import { promptsCommand } from "./prompts.ts";
import { proofCommand } from "./proof-record.ts";
import { redMainCommand } from "./red-main.ts";
import { relayCommand, relays, relayThrough } from "./relay.ts";
import { releaseCommand } from "./release.ts";
import { replayCommand } from "./replay.ts";
import { repoCommand } from "./repo-add.ts";
import { retroCommand } from "./retro.ts";
import { retroRefusal } from "./retro-gate.ts";
import { reviewCommand } from "./review.ts";
import { reviewSpecCommand } from "./review-spec.ts";
import { roadmapCommand } from "./roadmap.ts";
import { runCardCommand } from "./run-card.ts";
import { scanCommand } from "./scan.ts";
import { sessionCommand } from "./session.ts";
import { resumeCommand, sessionsCommand, stopCommand } from "./sessions.ts";
import { setupCommand } from "./setup.ts";
import { shipCommand } from "./ship.ts";
import { sourceCommand } from "./source.ts";
import { spawnCommand } from "./spawn.ts";
import { spendCommand } from "./spend.ts";
import { stagingCommand } from "./staging.ts";
import { stagingLogsCommand } from "./staging-logs.ts";
import { stagingSigninCommand } from "./staging-signin.ts";
import { sweepSelfcheckCommand } from "./sweep-selfcheck.ts";
import { symptomCommand } from "./symptom.ts";
import { tapJunitCommand } from "./tap-junit.ts";
import { tickCommand } from "./tick.ts";
import { timezoneCommand } from "./timezone.ts";
import { trackerCommand } from "./tracker.ts";
import { verifyCommand } from "./verify.ts";
import { waitingCommand } from "./waiting.ts";
import { wakesCommand } from "./wakes.ts";
import { workerCommand } from "./worker.ts";
import { EXIT_WORKER_KEY_REFUSED, workerKeyRefusal } from "./worker-key-gate.ts";
import { worktreeCommand } from "./worktree.ts";

const USAGE = `usage: devd <command> [options]

commands:
  doctor [--json]                                  check devd and the tools it needs
  init                                             check git, tmux, gh, bun and claude; print install commands
  prices update --file <path> [--from <date>] [--source <text>] [--yes]  the dated price table
  metrics [--since <time>] [--card <id>] [--json] [--buckets]  per-card wall time and tokens
  spend [--since <time>] [--json]                  cost per card and role at list prices, highest first, and the total
  digest [--json]                                  the owner digest, built from live state; send it unchanged
  metrics cards landed [--since <time>] [--prefix <text>] [--json]  per landed card: minutes, USD, owner touches; P50, P90, P99
  metrics escalations --db <snapshot> --export <file> --start <UTC> --end <UTC> --cutoff <UTC> --snapshot-at <UTC>  offline local observations
  metrics fleet [--start <UTC> --end <UTC> | --compare <from>..<to> <from>..<to>] [--slots <n>] [--json]  verified issues, preventable empty slot-minutes, stage waits, tokens and cost per UTC day; reads stores only, no model call
    extra store copies in <home>/stores/*.db are read too; capacity comes from capacity.set events (machine, slots), else --slots, else unknown; preventable needs a passed spec review and a free slot on a machine whose config holds the issue repo
  metrics top [--days <n>] [--end <UTC day>] [--json] | --compare <day>..<day> <day>..<day>  throughput, autonomy, tokens per verified card and speed per UTC day, with the guards; --compare prints PASS (exit 0) or FLIP BACK (exit 1)
  metrics timeline [--hours <n>] [--json]  per-card timeline, landed per slot-day, idle-slot minutes
    idle_slot_minutes: minutes with a waiting card and any free slot under the current global
    cap (fallback 4), based on active marks; not unused slot-minutes, occupancy, or machine availability.
    landed_per_slot_day divides landing events by that cap and window, not historical capacity.
    The cap is assumed across the window; activity history may be incomplete.
  metrics messages --since <UTC> --until <UTC> [--json]  messages devd sent by kind and recipient role; messages with no kind by sender role (a copy of a reply counts under the original sender)
  metrics slow-loop [--end <UTC>] [--json]  the nine measures of the slow loop over the 24 hours that end at --end: tokens, messages, hops, chains, turn starts, owner decisions
  metrics models [--json]  per cost tier: cards run, average review rounds, cards stepped up, cost
  metrics open-stuck [--days <n>] [--json]  stuck open cards and owner asks per UTC day
  metrics stuck [--days <n>] [--threshold-hours <n>] [--json]  stuck landed cards and owner pings per UTC day
  metrics targets <card> [--project <name>] [--json]  the Targets of a parent card, each computed over its window; exit 0 only when every target with a limit is met
  metrics time [--since <time>] [--role <role>] [--json]  Engineer time: working, idle, blocked, down
  events --kind <kind> --since <dur> [--until <dur>] [--count] [--json]  read store events in a time window
  machine add <alias> --ssh <user@host> --key <path> [--port <n>]  register a plain SSH machine, checked over SSH
  machine add <alias> --gce <instance> ...         register a cloud VM, checked through its provider and SSH
  machine slots <alias> <n>                        set a machine's slots
  machine remove <alias> [--force]                 remove a machine; refused while sessions run unless forced
  card list|show|move|comment|create [--project <name>]   read, create and change tracker cards
  tracker projects|milestones [--project <name>]   read the workspace's projects and a project's milestones
  config set [--project <name>] <key> <value>      change an allowlisted HQ config key (TL or EM)
  em set name|pronouns|voice <value> | undo       change or undo the EM persona
  capture [on|off]                                 show or set owner prompt text capture (HQ only)
  prompts list | purge [--session <id>] [--before <date>] [--all]  list or delete stored owner prompts (HQ only)
  milestone show|add <name>|drop <name>|move <name> <position>  the milestones a project works (change: owner or EM)
  decision add "<text>" [--until <when>] [--replaces <id>]... | remove <id>  record or withdraw an owner decision (owner or EM)
  design show [<section>] [--all] [--json]         print the approved design, or one section of it
  followup add|list|file|drop [--project <name>]   record, list, file or drop a deferred step
  symptom replace --card <id> --query <sql> --reason <text>   replace the symptom query of a Done card
  needs add|list|install|wait [--repo <key>]       repo recipes: a check, an install, and the status
  roadmap check-base <card-file>...                run each replayable check here; exit 1 naming each that passes
  eval extract --out <dir> [--db <path>] [--since <ms>]  write eval case files from the message store
  eval role em|tl --cases <dir> --model <id> [--budget-usd <n>] [--arm old|new] [--repeat <n>] [--role-file <path>]  run role cases against a fake devd; print JSON per run
  eval replay-extract --out <dir> [--db <path>] [--decisions <path>]  write EM replay cases from the store (read-only)
  eval replay-gate --cases <dir> --old <jsonl> --new <jsonl> [--trials <n>] [--out <file>]  compare the two arms of a replay run
  eval replay-judge --cases <dir> --controls <json> --out <json> [--budget-usd <n>]  run the replay judge on its controls
  eval review --cases <dir> --arm old|new --out <jsonl> [--repeat <n>] [--budget-usd <n>] [--trial-limit <s>] [--model <m>] [--tool <t>]  run review cases; one JSON line per trial
  eval review-gate --cases <dir> --old <jsonl> --new <jsonl> [--trials <n>] [--out <file>]  compare the two arms of a review run
  eval review-extract --repo <clone> --out <dir> [--db <path>]  write clean and fix-round review cases from the store (read-only)
  eval review-plant --cases <dir> --out <dir> --test-cmd <cmd>  plant one test-caught defect in each clean case
  eval review-partial --cases <dir> --out <dir>|--grade <records.jsonl>  build partial and control cases, or grade the records of a run
  eval review-trend [--db <path>] [--days <n>]     review numbers per UTC day (read-only)
  eval tl-suite --cases <dir> --out <dir> --model <model> [--budget-usd <n>]  compare isolated TL trials
  eval em-suite --cases <dir> --out <dir> --model <model> [--budget-usd <n>]  compare isolated EM trials
  eval em --case <json> --out <dir> --model <model> [--budget-usd <n>]  run an isolated EM turn
  eval tl --case <json> --out <dir> --model <model> [--budget-usd <n>]  run an isolated TL turn
  eval release --case <json> --role-file <file> --model <id>  run a release role file against shimmed git, gh and curl; grade by code
  eval roadmap --case <json> --plugin <dir>  run the roadmap skill on a case with a devd shim; grade by code
  eval roadmap-replay --set <id> --role-file <file> [--case <name>]  replay the checks the Planner writes for shipped goals
  eval engineer --case <json> --out <dir> --model <model> --image <image> [--budget-usd <n>]  run an isolated Engineer task
  eval engineer-suite --cases <dir> --out <dir> --model <model> --image <image> [--budget-usd <n>]  run or compare role trials
  improve add|approve|attach-report|apply|show         keep improvement proposals
  replay set create --name <n> --size <k> | show <n>  freeze or read a set of replayable manifests
  owner-need add <card> "<what>" --kind <kind> --resource <name> [--env NAME] [--machine NAME]
             met <id> | list                      an input only the owner can give holds the card
  blocker escalate <id> --reason <text> | missing <id> --capability <text> | answer <id> --text <text>
                                                   end the TL part of a blocker, or the EM answers it
  gap list | approve <id> | decline <id> --reason <text> | fix <id> <card>
      resource add <kind> <name>                   a cause that blocks several cards, reported to the owner once
      resource merge <kind> <from> <into> [--reason <text>] | unmerge <kind> <from>  two names for one cause count as one
      measures [--days <n>]                        the slow loop's three target measures
  retro measures [--days <n>] [--at <time>] [--json]  autonomy, throughput, efficiency and token use, over 7 days and per day
  retro patterns [--days <n>] [--at <time>] [--json]  repeated losses of the week with their cost, ordered by cost in each unit
  retro finding add <name> --shapes <id,id> --cause "<text>" --fix "<text>"  a retro session stores one finding
  retro solve --once  run the slow loop of one queued retro period: files at most one Todo card a day
  retro propose --problem <id> --file <path> --type tactical|structural  a solver session of the retro hands in one fix
  blocks [--card <id>] [--limit <n>] [--json]      why cards were blocked, newest first
  wakes                                            TL wakes of the last 24 hours, counted by cause
  handoff --card <id> --file <path>                Engineer: give the phase notes that a held devd review asked for
  review --card <id> | raise-cap <id>              adversarial code review of a card
  ship <card> [--project <name>]                   move the card one step towards landing
  run <card> --project <name>                      advance one card on this machine
  spawn <role> [--card <id>] [--project <name>]    start an em, tl or engineer session
  stop <session>                                   stop a session (reason stop)
  resume <session> [--message <text>]              continue a stopped session's conversation
                   [--clear-inbox [--keep <ids>]]  ack its pending messages first, keep the named ids
  session rehome <session> --machine <m>           point a gone session's row at the machine that holds its work
  session clear-input <session>                    clear the draft in another session's input box
  sessions [--all] [--json]                        check sessions; show state and exit reason
  sessions --audit <session-id> [--json]           show how a session's token total is counted
  sessions --buckets <session-id> [--json]         show a session's tokens by what each turn did
  pane <session> [--lines <n>]                     print the last lines of a session's terminal
  scan --tl <project> [--json]                     one row per Engineer with an attention word
  done --card <id>                                 finish a landed card
  stuck "<reason>" --cause "<text>" --tried "<text>" [--card <id>]  Engineer cannot go on: record a block, ask the TL
  done --card <id> --blocked <reason>              deprecated alias of stuck
  worktree list [--json] | remove <card> [--machine <alias>] [--yes] | sweep --once   show or delete card worktrees
  timezone propose [--lookup]                      propose the owner's time zone; writes nothing
  project repo add <project> <key> <path> [--dry-run] [--reason TEXT]  add a repo key to a project (EM, TL, ops)
  setup [--repo <dir>]                             write the verify targeted keys to the repo config
  repo add <path> [--default-branch <b>] [--overwrite]  write the repo config of a bun repo and run the gate once
  tap-junit --out <file> -- <command...>           run a command, turn its TAP output into a JUnit report
  tell <to> <text>                                 send a message to a role, the owner or a session
  ask <to> <question>                              send a question; follow the queued guidance
  answer <msg-id> <text>                           answer a question (the first answer wins)
  inbox [--json | --wait]                          list your messages that are not acked; --wait returns when one is due
  ack <id>...                                      mark messages as taken
  messages <session> [--json]                      list a session's sent and received messages
  owner [--count] | close <id> [--note <text>]     list, count or close the open requests to the owner
  hook <event>                                  entry point for the plugin's hooks
  verify --card <id> --check <file>                lint, test and prove the fix on HEAD
  verify queue [--project <p>] [--json]            list finished cards in the order the EM verifies them
  verify --reset <id>                              clear the failed-verify count and block of a card
  staging failed|observe|receipt ...               record and check evidence of staging failures
  staging-logs --post <id> [--since 1h] [--limit 200]  read-only staging log lines of one post, secrets redacted
  staging-signin --email <plus-address> (--cdp URL | --launch)  sign a Chrome in to staging; prints no secret or token
  proof record --card <id> --criterion <n> --verdict PASS|FAIL --evidence <text>
                                                   store your proof of a criterion on the checked-out commit
  pmv report|waive|reopen ...                      the verifier's verdict of a landed card; a TL's waiver or reopen
  matrix run <version> --attempt <id>              run the live TL exit matrix from a release tag
  poll                                             tell each tl once about its newly ready cards
  source show <path> [--project <p>]               print a file at the default branch, after a fetch
  tick                                             run the lead's loop once: resume, raise caps, flag
  --version                                        print the version
`;

type Command = (args: readonly string[], deps: CliDeps) => number | Promise<number>;

/**
 * A command and its read predicate. `read` is true only when that argv writes nothing: no
 * store write, no process stop, no worktree change, no tracker write, no message. Under
 * `DEVD_READ_ONLY=1` the router runs the command only then. `readForm` names the read
 * form of a command that has one, for the refusal text.
 */
export type Entry = {
  readonly run: Command;
  readonly read: (args: readonly string[]) => boolean;
  readonly readForm?: string;
};

const READ = (): boolean => true;
const WRITE = (): boolean => false;
/** A read when the first argument is one of the named subcommands. */
const first =
  (...names: string[]) =>
  (args: readonly string[]): boolean =>
    args[0] !== undefined && names.includes(args[0]);

/** A Map, so only registered names resolve: never an inherited key such as `toString`. */
const METRICS_SUBCOMMANDS: ReadonlyMap<
  string,
  (args: readonly string[], deps: CliDeps) => number | Promise<number>
> = new Map<string, (args: readonly string[], deps: CliDeps) => number | Promise<number>>([
  ["blockers", metricsBlockersCommand],
  ["escalations", escalationsCommand],
  ["fleet", metricsFleetCommand],
  ["messages", metricsMessagesCommand],
  ["models", metricsModelsCommand],
  ["open-stuck", metricsOpenStuckCommand],
  ["slow-loop", metricsSlowLoopCommand],
  ["stuck", metricsStuckCommand],
  ["targets", metricsTargetsCommand],
  ["time", metricsTimeCommand],
  ["timeline", metricsTimelineCommand],
  ["top", metricsTopCommand],
]);

export const COMMANDS: ReadonlyMap<string, Entry> = new Map<string, Entry>([
  ["doctor", { run: doctorCommand, read: READ }],
  ["init", { run: initCommand, read: READ }],
  [
    "metrics",
    {
      read: (a) => !a.includes("--export"),
      run: (args, deps) => {
        if (args[0] === "cards" && args[1] === "landed")
          return metricsLandedCommand(args.slice(2), deps);
        const sub = METRICS_SUBCOMMANDS.get(args[0] ?? "");
        return sub === undefined ? metricsCommand(args, deps) : sub(args.slice(1), deps);
      },
    },
  ],
  ["events", { run: eventsCommand, read: READ }],
  [
    "eval",
    {
      read: WRITE,
      run: (args, deps) => {
        if (args[0] === "extract") return evalExtractCommand(args.slice(1), deps);
        if (args[0] === "role") return evalRoleCommand(args.slice(1), deps);
        if (args[0] === "replay-extract") return evalReplayExtractCommand(args.slice(1), deps);
        if (args[0] === "replay-gate") return evalReplayGateCommand(args.slice(1), deps);
        if (args[0] === "replay-judge") return evalReplayJudgeCommand(args.slice(1), deps);
        const review = REVIEW_EVALS.get(args[0] ?? "");
        if (review !== undefined) return review(args.slice(1), deps);
        if (args[0] === "tl-suite") return evalTlSuiteCommand(args.slice(1), deps);
        if (args[0] === "em-suite") return evalTlSuiteCommand(args.slice(1), deps, "em");
        if (args[0] === "tl") return evalTlCommand(args.slice(1), deps);
        if (args[0] === "em") return evalTlCommand(args.slice(1), deps, "em");
        const plan = PLAN_EVALS.get(args[0] ?? "");
        if (plan !== undefined) return plan(args.slice(1), deps);
        if (args[0] === "engineer") return evalEngineerCommand(args.slice(1), deps);
        if (args[0] === "engineer-suite") return evalEngineerSuiteCommand(args.slice(1), deps);
        deps.err(
          "usage: devd eval extract --out <dir> [--db <path>] [--since <epoch ms>]\n       devd eval role em|tl --cases <dir> --model <id>\n",
        );
        return EXIT_USAGE;
      },
    },
  ],
  ["prices", { run: pricesCommand, read: WRITE }],
  ["machine", { run: machineCommand, read: first("list") }],
  ["machines", { run: machinesCommand, read: first("capabilities") }],
  [
    "card",
    {
      run: (args, deps) =>
        args[0] === "reproduce"
          ? reproduceCommand(args.slice(1), deps)
          : cardCommand(args, deps, (review, config, home, shell, onStoredVerdict) =>
              reviewSpecCommand(review, config, home, shell, undefined, onStoredVerdict),
            ),
      read: first("show", "list"),
    },
  ],
  ["config", { run: configCommand, read: WRITE }],
  ["em", { run: emCommand, read: WRITE }],
  ["operator", { run: operatorCommand, read: WRITE }],
  ["capture", { run: captureCommand, read: (a) => a.length === 0 }],
  ["prompts", { run: promptsCommand, read: first("list") }],
  ["decision", { run: decisionCommand, read: WRITE }],
  ["milestone", { run: milestoneCommand, read: first("show") }],
  ["tracker", { run: trackerCommand, read: first("projects", "milestones", "whoami") }],
  ["design", { run: designCommand, read: first("show") }],
  ["followup", { run: followupCommand, read: first("list") }],
  ["symptom", { run: symptomCommand, read: WRITE }],
  ["needs", { run: needsCommand, read: first("list") }],
  ["source", { run: sourceCommand, read: first("show") }],
  ["improve", { run: improveCommand, read: first("show") }],
  ["replay", { run: replayCommand, read: (a) => a[0] === "set" && a[1] === "show" }],
  ["blocks", { run: blocksCommand, read: READ }],
  ["limit", { run: limitCommand, read: (a) => a.length === 0 }],
  ["wakes", { run: wakesCommand, read: READ }],
  ["spend", { run: spendCommand, read: READ }],
  ["digest", { run: digestCommand, read: READ }],
  ["review", { run: reviewCommand, read: first("report") }],
  ["handoff", { run: handoffCommand, read: WRITE }],
  ["ship", { run: shipCommand, read: WRITE }],
  ["run", { run: (args, deps) => runCardCommand(args, deps, main), read: WRITE }],
  ["spawn", { run: spawnCommand, read: WRITE }],
  ["stop", { run: stopCommand, read: WRITE }],
  ["resume", { run: resumeCommand, read: WRITE }],
  [
    "sessions",
    {
      run: sessionsCommand,
      read: (a) => ["--cached", "--audit", "--buckets"].some((f) => a.includes(f)),
      readForm: "devd sessions --cached --json",
    },
  ],
  ["session", { run: sessionCommand, read: WRITE }],
  ["pane", { run: paneCommand, read: READ }],
  ["scan", { run: scanCommand, read: READ }],
  ["roadmap", { run: roadmapCommand, read: WRITE }],
  ["done", { run: doneCommand, read: WRITE }],
  ["stuck", { run: stuckCommand, read: WRITE }],
  // Internal: started by an Engineer's own devd done, outside its session. Not listed.
  ["done-cleanup", { run: doneCleanupCommand, read: WRITE }],
  ["done-handoff", { run: doneHandoffCommand, read: WRITE }],
  // Internal: started by an HQ tick, outside it, to run one staging deploy. Not listed.
  ["deploy-exec", { run: deployExecCommand, read: WRITE }],
  ["groom-exec", { run: groomExecCommand, read: WRITE }],
  // The shadow decider of new blocks: `run` is started by a tick, `report` is read by the owner.
  ["block-decider", { run: blockDeciderCommand, read: WRITE }],
  // Internal: the post-deploy idle-stop check runs the sweep of this build on fakes. Not listed.
  ["sweep-selfcheck", { run: sweepSelfcheckCommand, read: READ }],
  ["release", { run: releaseCommand, read: first("status", "due") }],
  // `release exec` is internal: started detached by `release run`.
  ["worktree", { run: worktreeCommand, read: first("list") }],
  ["setup", { run: setupCommand, read: WRITE }],
  ["project", { run: projectCommand, read: WRITE }],
  ["repo", { run: repoCommand, read: WRITE }],
  ["tap-junit", { run: tapJunitCommand, read: WRITE }],
  ["timezone", { run: timezoneCommand, read: READ }],
  // Internal: retry recovery only for the stored, unacknowledged message.
  ["tell-recover", { run: recoverMessageCommand, read: WRITE }],
  ["tell", { run: tellCommand, read: WRITE }],
  ["ask", { run: askCommand, read: WRITE }],
  ["kit", { run: kitCommand, read: first("check") }],
  ["owner-need", { run: ownerNeedCommand, read: first("list") }],
  ["blocker", { run: blockerCommand, read: WRITE }],
  ["red-main", { run: redMainCommand, read: WRITE }],
  ["gap", { run: gapCommand, read: first("list", "measures") }],
  ["retro", { run: retroCommand, read: first("measures", "patterns") }],
  ["ask-worker", { run: askWorkerCommand, read: WRITE }],
  ["waiting", { run: waitingCommand, read: WRITE }],
  ["answer", { run: answerCommand, read: WRITE }],
  ["inbox", { run: inboxCommand, read: WRITE }],
  ["ack", { run: ackCommand, read: WRITE }],
  ["messages", { run: messagesCommand, read: READ }],
  ["owner", { run: ownerCommand, read: (args) => args[0] !== "close" && args[0] !== "withdraw" }],
  ["hook", { run: hookCommand, read: READ }],
  ["verify", { run: verifyCommand, read: first("queue") }],
  ["pmv", { run: pmvCommand, read: WRITE }],
  ["proof", { run: proofCommand, read: WRITE }],
  ["staging", { run: stagingCommand, read: WRITE }],
  ["staging-logs", { run: stagingLogsCommand, read: READ }],
  ["staging-signin", { run: stagingSigninCommand, read: WRITE }],
  ["matrix", { run: matrixCommand, read: WRITE }],
  ["poll", { run: (args, deps) => pollCommand(args, deps, main), read: WRITE }],
  ["tick", { run: (args, deps) => tickCommand(args, deps, main), read: WRITE }],
  // Internal: the machine side of a remote session start, run by devd itself. Not listed.
  ["worker", { run: workerCommand, read: WRITE }],
  // Internal: runs one HQ-owned op on HQ's store; a worker calls it over ssh. Not listed.
  ["hq-store", { run: hqStoreCommand, read: WRITE }],
  // Internal: runs one HQ verb whose text arrives on stdin; a worker calls it over ssh. Not listed.
  [
    "hq",
    {
      run: (args, deps) =>
        args[0] === "codex-publish"
          ? codexPublishCommand(args.slice(1), deps)
          : args[0] === "codex-block"
            ? codexBlockCommand(args.slice(1), deps)
            : args[0] === "codex-done"
              ? codexDoneCommand(args.slice(1), deps)
              : hqCommand(args, deps),
      read: WRITE,
    },
  ],
  // Internal: sends one kept event to HQ from a worker, after a schema update. Not listed.
  ["hq-forward", { run: hqForwardCommand, read: WRITE }],
]);

/** True, after saying why, when this read-only devd must not run the argv. */
function refusedAsWrite(
  name: string,
  entry: Entry,
  args: readonly string[],
  deps: CliDeps,
): boolean {
  // The variable comes from this call's own env, never from process.env.
  if (deps.env.DEVD_READ_ONLY !== "1" || entry.read(args)) return false;
  const use = entry.readForm === undefined ? "" : `; use: ${entry.readForm}`;
  deps.err(`devd: refused: ${name} writes; this devd runs read-only${use}\n`);
  return true;
}

/** The commands whose result depends on the text of the session's card. */
const JUDGES_CARD: ReadonlySet<string> = new Set(["review", "ship", "pmv", "verify"]);

/** The refusal text when the caller speaks another protocol or schema than this HQ; else null. */
function protocolMismatch(deps: CliDeps): string | null {
  const sentProtocol = deps.env.DEVD_HQ_PROTOCOL;
  const sentSchema = deps.env.DEVD_HQ_SCHEMA;
  if (
    (sentProtocol === undefined || sentProtocol === String(HQ_PROTOCOL)) &&
    (sentSchema === undefined || sentSchema === String(LATEST_SCHEMA_VERSION))
  )
    return null;
  return `devd: refused: HQ speaks protocol ${HQ_PROTOCOL} schema ${LATEST_SCHEMA_VERSION}; this caller sent protocol ${sentProtocol ?? "none"} schema ${sentSchema ?? "none"}; update devd on the older machine\n`;
}

/**
 * True when HQ runs a newer schema than this binary: one `ping` to HQ for a command in a
 * session on a worker. A hook does not ask, and a process without the state never asks.
 */
async function hqAheadBeforeRun(deps: CliDeps): Promise<boolean> {
  const box = deps.hqAhead;
  if (box === undefined || !inSession(deps.env)) return false;
  const call = hqCallOf(deps);
  if (call === null) return false;
  await hqStore(call, deps.clock, HQ_OPS, "ping", {});
  return box.ahead !== null;
}

/** D4: a bare card id of a gate command becomes its key before the command runs. */
function gateCardArgs(
  name: string,
  rest: readonly string[],
  deps: CliDeps,
): readonly string[] | string {
  const config = loadConfig(join(devdHome(deps.env), "config.json"));
  return config.ok ? resolveGateCard(name, rest, config.value, deps) : rest;
}

/**
 * On macOS with a standalone install, every git request of this command gets the hooks
 * folder of devd, so a hook runs in `srt`. An error line when the folder cannot be written:
 * git must not start a hook outside the sandbox.
 */
function startGitHooks(deps: CliDeps): string | null {
  const config = loadConfig(join(devdHome(deps.env), "config.json"));
  if (!config.ok) return null;
  try {
    useGitHooksFolder(
      gitHooksFolderOf({
        config: config.value,
        env: deps.env,
        platform: deps.platform ?? process.platform,
      }),
    );
    return null;
  } catch (e) {
    return `devd: the git hooks folder could not be written: ${e instanceof Error ? e.message : String(e)}\n`;
  }
}

/** The two relays start a program and serve its mailbox: they run before any command step. */
const RELAYS = new Map([
  ["codex-relay", codexRelayCommand],
  ["relay", relayCommand],
]);

const NO_WAIT: ReadonlySet<string> = new Set(["hook", "hq-forward"]);

/** A hook, and a send for a waiting process, keep each HQ reply as it is: neither waits. */
function withoutWait(name: string | undefined, deps: CliDeps): CliDeps {
  return NO_WAIT.has(name ?? "") ? { ...deps, hqAhead: undefined } : deps;
}

/**
 * The HQ steps before a command runs; null when there is none. The commands that judge the
 * session's card read its text after a fresh read on HQ. A process with the state box first
 * pings HQ. The result is true when HQ turned out newer, so the command must not run.
 */
function beforeRun(name: string, deps: CliDeps): Promise<boolean> | null {
  if (deps.hqAhead !== undefined) return hqAheadStop(name, deps);
  return JUDGES_CARD.has(name) ? refreshSessionCard(deps).then(() => false) : null;
}

async function hqAheadStop(name: string, deps: CliDeps): Promise<boolean> {
  // A session command on a worker first asks HQ once: a newer HQ stops it before it does anything.
  if (await hqAheadBeforeRun(deps)) return true;
  if (JUDGES_CARD.has(name)) await refreshSessionCard(deps);
  return deps.hqAhead?.ahead != null;
}

/** The `devd eval` subcommands of the Planner, the release worker and the verifier. */
const PLAN_EVALS = new Map([
  ["answerer-replay", evalAnswererReplayCommand],
  ["release", evalReleaseCommand],
  ["roadmap", evalRoadmapCommand],
  ["roadmap-replay", evalRoadmapReplayCommand],
  ["verifier", evalVerifierCommand],
]);

export function main(argv: readonly string[], given: CliDeps): Promise<number> {
  return inCliContext(argv[0] ?? "", async () => {
    // In a sandboxed session a listed command goes to the relay before any step of this process.
    // With no relay variable nothing is awaited, so the step adds no turn to the command.
    if (relays(argv, given)) return (await relayThrough(argv, given)) ?? EXIT_FAIL;
    // The setting is the command's own. A command inside another one gives the outer
    // setting back when it ends.
    const outer = useGitHooksFolder(null);
    try {
      const hooks = startGitHooks(given);
      if (hooks !== null) {
        given.err(hooks);
        return EXIT_FAIL;
      }
      return await mainIn(argv, given);
    } finally {
      useGitHooksFolder(outer);
    }
  });
}

async function mainIn(argv: readonly string[], given: CliDeps): Promise<number> {
  const [name, ...rest] = argv;
  const deps = withoutWait(name, given);
  if (name === "--version" || name === "-v") {
    deps.out(`${versionLine()}\n`);
    return EXIT_OK;
  }
  if (name === undefined || name === "--help" || name === "-h" || name === "help") {
    deps.out(USAGE);
    return name === undefined ? EXIT_USAGE : EXIT_OK;
  }
  const mismatch = protocolMismatch(deps);
  if (mismatch !== null) {
    deps.err(mismatch);
    return EXIT_HQ_MISMATCH;
  }
  const gated = workerKeyRefusal(argv, deps);
  if (gated !== null) {
    deps.err(gated);
    return EXIT_WORKER_KEY_REFUSED;
  }
  const retro = retroRefusal(argv, deps);
  if (retro !== null) {
    deps.err(retro);
    return EXIT_FAIL;
  }
  const relay = RELAYS.get(name);
  if (relay !== undefined) return relay(rest, deps);
  const entry = COMMANDS.get(name);
  if (entry === undefined) {
    deps.err(`devd: unknown command "${name}"\n${USAGE}`);
    return EXIT_USAGE;
  }
  if (refusedAsWrite(name, entry, rest, deps)) return EXIT_FAIL;
  const gateArgs = gateCardArgs(name, rest, deps);
  if (typeof gateArgs === "string") {
    deps.err(`devd ${name}: ${gateArgs}\n`);
    return EXIT_USAGE;
  }
  const before = beforeRun(name, deps);
  if (before !== null && (await before)) return EXIT_HQ_AHEAD_BEFORE_RUN;
  return withHelp(name, rest, deps, (h) =>
    runRecorded(name, gateArgs, h, (d) => entry.run(gateArgs, d)),
  );
}

/**
 * The `USAGE` lines of one command: each line whose first word is the name, with the more
 * deeply indented lines that continue it.
 */
function usageOf(name: string): string {
  const indent = (line: string) => line.length - line.trimStart().length;
  const out: string[] = [];
  let open = false;
  for (const line of USAGE.split("\n")) {
    const head = indent(line) === 2 && line.trim().split(" ")[0] === name;
    open = head || (open && indent(line) > 2);
    if (open) out.push(line);
  }
  return `usage: devd <command> [options]\n${out.join("\n")}\n`;
}

/**
 * Runs a command. When the line is a help request (`isHelpRequest`), the usage the command
 * prints after its error goes to stdout without the error line, and the usage exit becomes a
 * pass. A command that prints no usage of its own gets its `USAGE` lines.
 */
async function withHelp(
  name: string,
  args: readonly string[],
  deps: CliDeps,
  run: (deps: CliDeps) => number | Promise<number>,
): Promise<number> {
  let helped = false;
  const err = (text: string) => {
    const end = text.indexOf("\n");
    const first = end === -1 ? text : text.slice(0, end);
    if (!isHelpRequest(args, first)) return deps.err(text);
    helped = true;
    const own = end === -1 ? "" : text.slice(end + 1).trimStart();
    deps.out(own === "" ? usageOf(name) : own);
  };
  const exit = await run({ ...deps, err });
  return helped && exit === EXIT_USAGE ? EXIT_OK : exit;
}
