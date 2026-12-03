import { home, notify, openOverlay, run, spaces } from "herdr";
import type { Action } from "../core/actions";
import { checkout, checkoutPlan, cloneDir } from "../core/checkout";
import type { CheckoutError, Landing } from "../core/checkout";
import { adapterFor } from "../core/forges/adapter";
import { createGitReader } from "../core/git";
import { keepTail } from "../core/log";
import { branchKey } from "../core/model";
import type { Account } from "../core/model";
import { buildPrompt, failingJobs } from "../core/prompts";
import { err, ok } from "../core/result";
import type { Result } from "../core/result";
import { shownValue } from "../core/store";
import { logKey, sharedDetails } from "./detail";
import { sharedForge } from "./forge";
import { herdrExec, herdrFetch } from "./herdr";

type Handoff = Extract<Action, { kind: "handoff" }>;

/** The tab the agent starts in. */
const AGENT_TAB = "agent";

const sameFolder = (a: string, b: string): boolean =>
  a.replace(/\/+$/, "") === b.replace(/\/+$/, "");

/**
 * Logs of the failing jobs by job id: those read ahead, the others read at
 * once. An unreadable one is left out.
 */
async function failingLogs(account: Account, handoff: Handoff): Promise<Map<string, string>> {
  if (handoff.prompt !== "fix_ci") return new Map();
  const adapter = adapterFor(account.forge);
  const ports = { http: sharedForge().http(account), fetch: herdrFetch, exec: herdrExec };
  const { subject } = handoff;
  const key = subject.kind === "pr" ? subject.pr.key : branchKey(subject.branch.ref);
  const read = await Promise.all(
    failingJobs(handoff.detail).map(async (job) => {
      const ahead = shownValue(sharedDetails().logs.state(logKey(key, job)));
      // Cut like a log read ahead: the prompt is built in one step Herdr may stop.
      const log = ahead ?? keepTail(await adapter.log(account, ports, job));
      return log.kind === "text" ? [{ id: job.id, text: log.text }] : [];
    }),
  );
  return new Map(read.flat().map(({ id, text }): [string, string] => [id, text]));
}

/** Shows the landing: its space, with the agent in a new tab, or Herdr's worktree dialog. */
function land(landing: Landing, argv: readonly string[] | null): void {
  const agent = argv === null ? {} : { tab: AGENT_TAB, argv };
  if (landing.kind === "new") {
    if (landing.kept)
      notify({
        title: `${landing.branch} not updated`,
        body: "It has commits of its own, so forge left it as it is: pull or rebase it yourself.",
        level: "warning",
      });
    openOverlay({
      mod: "worktree",
      kind: "dialog",
      width: 440,
      height: 260,
      props: {
        folder: landing.main,
        machine: landing.machine,
        branch: landing.branch,
        ...agent,
      },
    });
    return;
  }
  const { folder, machine } = landing;
  const space = spaces().find(
    (candidate) => sameFolder(candidate.folder, folder) && candidate.machine === machine,
  );
  if (space === undefined) {
    run("space.new", { folder, machine: machine ?? "", ...agent });
    return;
  }
  run("space.select", { id: space.id });
  if (argv !== null) run("tab.new", { space: space.id, folder, name: AGENT_TAB, argv });
}

/** Checks the subject out, then starts the agent on the prompt, if any. */
export async function runHandoff(
  account: Account,
  handoff: Handoff,
): Promise<Result<void, CheckoutError>> {
  const forge = sharedForge();
  const config = forge.config();
  if (config.kind !== "ok") return err({ kind: "local", message: "forge.json is not valid" });
  const { agent, clones, accounts } = config.config;
  if (handoff.prompt !== null && agent === null)
    return err({ kind: "local", message: "forge.json names no agent" });

  const adapter = adapterFor(account.forge);
  const plan = checkoutPlan(handoff.subject, (number) => adapter.pullRef(number));
  // Read while git works; a failed checkout leaves the reads to finish unheard.
  const reading = failingLogs(account, handoff);
  const landing = await checkout(
    { exec: herdrExec, readGit: createGitReader(herdrExec), accounts },
    {
      plan,
      candidates: forge.clonesOf(plan.repo),
      dir: cloneDir(clones, plan.repo, home()),
      clone: handoff.clone !== null,
    },
  );
  if (!landing.ok) return landing;
  const logs = await reading;
  const { prompt, subject, detail, stack } = handoff;
  const argv =
    prompt === null || agent === null
      ? null
      : [
          ...agent.argv,
          buildPrompt(prompt, {
            subject,
            detail,
            stack,
            logs,
            branch: plan.source.branch,
            readOnly: plan.source.kind === "pull",
          }),
        ];
  land(landing.value, argv);
  return ok(undefined);
}
