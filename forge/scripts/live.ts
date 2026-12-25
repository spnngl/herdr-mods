// Runs an account's adapter against its live forge, read-only: the list,
// then the first PR's detail and its first job's log. Prints what it reads
// and every request, never a header (they carry the token).
// Run it with `just forge live <account> [config]`; the config defaults to
// forge.dev.json. `just forge forgejo` starts a local forge to aim it at.
import { parseConfig } from "../src/core/config";
import { createTokens } from "../src/core/auth";
import { mergeText } from "../src/core/blockers";
import { adapterFor } from "../src/core/forges/adapter";
import { authedHttp } from "../src/core/http";
import { logLines } from "../src/core/log";
import { ROLES, numberLabel } from "../src/core/model";
import type { ForgeError } from "../src/core/model";
import { describeError } from "../src/core/view";
import { exec, fetchThen } from "./ports";

const SHOWN_JOBS = 10;

const [id, path = "forge.dev.json"] = process.argv.slice(2);
if (id === undefined) throw new Error("usage: live.ts <account> [config]");
const config = parseConfig(await Bun.file(path).text());
if (!config.ok) throw new Error(config.error);
const account = config.value.accounts.find((each) => each.id === id);
if (account === undefined) throw new Error(`${path} has no account ${id}`);

const requests: string[] = [];
const fetch = fetchThen((request, status, text) => {
  requests.push(`${request.method} ${request.url} → ${status}, ${text.length} bytes`);
});
const http = authedHttp(fetch, createTokens(exec, Date.now), account);
const adapter = adapterFor(account.forge);
const failed = (what: string, error: ForgeError): never => {
  throw new Error(`${what}: ${describeError(error)}\n${requests.join("\n")}`);
};
const timed = async <T>(what: string, work: Promise<T>): Promise<T> => {
  const start = performance.now();
  const before = requests.length;
  const done = await work;
  const ms = Math.round(performance.now() - start);
  console.log(`\n${what}: ${requests.length - before} requests, ${ms} ms`);
  return done;
};

console.log(`${account.id}: ${account.forge} at ${account.api}`);
const listed = await timed("list", adapter.list(account, http, { roles: ROLES, inbox: true }));
if (!listed.ok) failed("list", listed.error);
else {
  const { prs, inbox } = listed.value;
  for (const pr of prs) {
    const ci = pr.ci.kind === "known" ? pr.ci.state : "none";
    console.log(
      `  ${pr.repo.path}${numberLabel(pr)} ${pr.title} | ${pr.roles.join(",")} | review ${pr.review}, merge ${pr.mergeable}, ci ${ci}, unread ${pr.unread}`,
    );
  }
  for (const item of inbox) console.log(`  inbox ${item.reason}: ${item.title}`);

  const [first] = prs;
  if (first !== undefined) {
    const detail = await timed(
      `detail ${first.repo.path}${numberLabel(first)}`,
      adapter.detail(account, http, first),
    );
    if (!detail.ok) failed("detail", detail.error);
    else {
      const { body, discussions, jobs, rules, changes } = detail.value;
      console.log(`  merge: ${mergeText(first, detail.value)}`);
      console.log(
        `  size ${JSON.stringify(first.size)}, rules ${JSON.stringify(rules)}, changes ${changes.join(" ")}`,
      );
      console.log(`  body ${body?.length ?? 0} chars, ${discussions.length} discussions`);
      for (const job of jobs.slice(0, SHOWN_JOBS))
        console.log(`  job ${job.group ?? "-"} / ${job.name}: ${job.state}`);
      if (jobs.length > SHOWN_JOBS) console.log(`  and ${jobs.length - SHOWN_JOBS} more jobs`);
      const [job] = jobs;
      if (job !== undefined) {
        const log = await timed(
          `log ${job.name}`,
          adapter.log(account, { http, fetch, exec }, job),
        );
        if (log.kind === "text") console.log(`  ${logLines(log.text).length} lines`);
        else
          console.log(
            `  browser ${log.url}${log.error === null ? "" : `: ${describeError(log.error)}`}`,
          );
      }
    }
  }
}
console.log(`\n${requests.join("\n")}`);
