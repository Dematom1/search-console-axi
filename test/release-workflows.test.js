import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { parse } from "yaml";

// Intent: the move of the release App key to the trusted-main-automation
// Environment. Only main may reach the key, a dry run uses none, and builds,
// manual publishing and the weekly schedule stay as they were.

const directory = new URL("../.github/workflows/", import.meta.url);
const workflows = new Map(
  readdirSync(directory)
    .filter((file) => /\.ya?ml$/.test(file))
    .map((file) => [file, parse(readFileSync(new URL(file, directory), "utf8"))]),
);
const weekly = workflows.get("weekly-release.yml");
const release = workflows.get("release-please.yml");
const MINT = /^actions\/create-github-app-token@[0-9a-f]{40}$/;
const PLEASE = /^googleapis\/release-please-action@[0-9a-f]{40}$/;
const MERGE = /^Dematom1\/argocd-axi\/\.github\/actions\/merge-release@[0-9a-f]{40}$/;
// Actions resolves secret names without regard to case.
const KEY_READ = /secrets\s*\.\s*RELEASE_APP_PRIVATE_KEY(?![\w-])/gi;
// An indexed or whole-context read carries the key without spelling its name.
const UNNAMED_READ = /(?<![\w.-])secrets(?![\w-])(?!\s*\.\s*[A-Za-z_])/i;
// A string literal may hold "}}", so it is consumed whole.
const EXPRESSION = /\$\{\{((?:'(?:[^']|'')*'|\}(?!\})|[^'}])*)\}\}/g;

// The code of every expression in the parsed YAML, with string literals
// emptied: their text reads nothing.
function expressions(value) {
  if (typeof value === "string")
    return [...value.matchAll(EXPRESSION)].map(([, code]) => code.replace(/'(?:[^']|'')*'/g, "''"));
  return Object.entries(value ?? {})
    .flat()
    .flatMap(expressions);
}
const keyReads = (value) => expressions(value).join(";").match(KEY_READ)?.length ?? 0;

function only(job, uses) {
  const found = job.steps.filter((step) => uses.test(step.uses));
  assert.equal(found.length, 1, String(uses));
  return found[0];
}

// Enough of the Actions expression language for these conditions.
const evaluate = (condition, context) =>
  Boolean(
    runInNewContext(condition.replace(/^\$\{\{|\}\}$/g, "").replace(/(inputs|needs)\.([\w-]+)/g, '$1["$2"]'), {
      toJSON: JSON.stringify,
      always: () => true,
      ...context,
    }),
  );

const gateStep = weekly.jobs.gate.steps.find((step) => step.id === "gate");

// day, when given, is the stand-in clock's day of the month, as date +%d prints it.
function gate(ref, { event, day } = {}) {
  const scratch = mkdtempSync(join(tmpdir(), "release-gate-"));
  const output = join(scratch, "output");
  try {
    let path = process.env.PATH;
    if (day !== undefined) {
      const bin = join(scratch, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "date"), `#!/bin/sh\necho ${day}\n`, { mode: 0o755 });
      path = `${bin}:${path}`;
    }
    execFileSync("bash", ["--noprofile", "--norc", "-e", "-c", gateStep.run], {
      env: {
        PATH: path,
        HOME: scratch,
        GITHUB_REF: ref,
        GITHUB_OUTPUT: output,
        ...(event === undefined ? {} : { GITHUB_EVENT_NAME: event }),
      },
    });
    return readFileSync(output, "utf8").match(/^run=(.*)$/m)[1];
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

test("only main reaches a release merge job, and only a real merge the keyed one", () => {
  assert.equal(weekly.jobs.gate.outputs.run, "${{ steps.gate.outputs.run }}");
  for (const job of [weekly.jobs.preview, weekly.jobs.release]) assert.equal(job.needs, "gate");
  const reached = [];
  for (const ref of [
    "refs/heads/main",
    "refs/heads/Main",
    "refs/heads/next",
    "refs/tags/v1.0.0",
    "refs/pull/7/merge",
  ]) {
    const run = gate(ref);
    for (const event of ["schedule", "workflow_dispatch", "push"])
      for (const dryRun of [true, false, null]) {
        const context = {
          needs: { gate: { outputs: { run } } },
          // Actions ignores case in ==, and every literal here is lower case.
          github: { ref: ref.toLowerCase(), event_name: event },
          inputs: { "dry-run": dryRun },
        };
        for (const job of ["preview", "release"])
          if (evaluate(weekly.jobs[job].if, context)) reached.push([job, ref, event, dryRun]);
      }
  }
  assert.deepEqual(reached, [
    ["release", "refs/heads/main", "schedule", true],
    ["release", "refs/heads/main", "schedule", false],
    ["release", "refs/heads/main", "schedule", null],
    ["preview", "refs/heads/main", "workflow_dispatch", true],
    ["release", "refs/heads/main", "workflow_dispatch", false],
  ]);
});

test("a scheduled merge runs only in the first week of the month, a manual one any day", () => {
  // Intent: the monthly release cadence approved in SCR-160 question 2. Every day
  // of the month is checked, so the base-10 read of days 08 and 09 is covered too.
  for (let day = 1; day <= 31; day++) {
    const label = String(day).padStart(2, "0");
    assert.equal(gate("refs/heads/main", { event: "schedule", day: label }), day <= 7 ? "true" : "false", label);
    assert.equal(gate("refs/heads/main", { event: "workflow_dispatch", day: label }), "true", label);
  }
});

test("the weekly merge keeps its schedule, safe default and one-at-a-time queue", () => {
  assert.deepEqual(weekly.on.schedule, [{ cron: "0 8 * * 1" }]);
  assert.equal(weekly.on.workflow_dispatch.inputs["dry-run"].default, true);
  assert.deepEqual(weekly.jobs.release.concurrency, {
    group: "merge-release-${{ github.repository }}",
    "cancel-in-progress": false,
  });
  // A group holds one pending run, so a preview in it would cancel a queued merge.
  for (const scope of [weekly, weekly.jobs.gate, weekly.jobs.preview]) assert.equal(scope.concurrency, undefined);
});

test("the key reaches only pinned token steps of protected jobs on trusted events", () => {
  const readers = [];
  for (const [file, workflow] of workflows) {
    const { jobs, ...rest } = workflow;
    assert.equal(keyReads(rest), 0, file);
    for (const expression of expressions(workflow)) assert.doesNotMatch(expression, UNNAMED_READ, file);
    for (const [id, job] of Object.entries(jobs)) {
      assert.notEqual(job.secrets, "inherit", `${file} ${id}`);
      const mint = (job.steps ?? []).filter((step) => MINT.test(step.uses) && keyReads(step.with["private-key"]) === 1);
      assert.equal(keyReads(job), mint.length, `${file} ${id}`);
      if (!mint.length) continue;
      assert.equal(job.environment, "trusted-main-automation", `${file} ${id}`);
      for (const event of Object.keys(workflow.on)) assert.match(event, /^(push|schedule|workflow_dispatch)$/, file);
      readers.push(`${file} ${id}`);
    }
  }
  assert.deepEqual(readers.sort(), ["release-please.yml release-please", "weekly-release.yml release"]);
});

test("each keyed job hands its own App token to the step that releases", () => {
  const keyed = [release.jobs["release-please"], weekly.jobs.release];
  const [, merge] = [PLEASE, MERGE].map((uses, index) => {
    const mint = only(keyed[index], MINT);
    const user = only(keyed[index], uses);
    assert.ok(mint.name && user.name);
    const token = `\${{ steps.${mint.id}.outputs.token }}`;
    assert.equal(user.with[index ? "release-token" : "token"], token);
    return user;
  });
  assert.equal(merge.with["dry-run"], "false");
  const preview = only(weekly.jobs.preview, MERGE);
  assert.deepEqual(Object.keys(preview.with).sort(), ["dry-run", "release-author"]);
  assert.equal(preview.with["dry-run"], "true");
  assert.equal(preview.uses, merge.uses);
  for (const step of keyed.flatMap((job) => job.steps)) assert.equal(step["continue-on-error"], undefined);
});

test("a manual publish skips the keyed job and still builds without a key", () => {
  const { jobs } = release;
  for (const [event, publishCurrent, created, keyed, builds] of [
    ["push", undefined, "", true, false],
    ["push", undefined, "true", true, true],
    ["workflow_dispatch", true, "", false, true],
    ["workflow_dispatch", false, "", false, false],
  ]) {
    const context = {
      github: { event_name: event },
      inputs: { publish_current: publishCurrent },
      needs: { "release-please": { outputs: { release_created: created } } },
    };
    assert.equal(evaluate(jobs["release-please"].if, context), keyed, event);
    assert.equal(evaluate(jobs.build.if, context), builds, event);
  }
  for (const job of [jobs.build, jobs.publish])
    assert.doesNotMatch(JSON.stringify(job), /secrets|create-github-app-token/);
});
