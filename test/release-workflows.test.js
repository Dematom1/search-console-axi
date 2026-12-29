import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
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

// Enough of the Actions expression language for these conditions.
const evaluate = (condition, context) =>
  Boolean(
    runInNewContext(condition.replace(/^\$\{\{|\}\}$/g, "").replace(/(inputs|needs)\.([\w-]+)/g, '$1["$2"]'), {
      toJSON: JSON.stringify,
      always: () => true,
      ...context,
    }),
  );

function gate(ref) {
  const scratch = mkdtempSync(join(tmpdir(), "release-gate-"));
  const output = join(scratch, "output");
  try {
    execFileSync("bash", ["-e", "-c", weekly.jobs.gate.steps[0].run], {
      env: { PATH: process.env.PATH, GITHUB_REF: ref, GITHUB_OUTPUT: output },
    });
    return readFileSync(output, "utf8").match(/^run=(.*)$/m)[1];
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

test("only main reaches a release merge job, and only a real merge the keyed one", () => {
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

test("the weekly merge keeps its schedule, safe default and one-at-a-time queue", () => {
  assert.deepEqual(weekly.on.schedule, [{ cron: "0 8 * * 1" }]);
  assert.equal(weekly.on.workflow_dispatch.inputs["dry-run"].default, true);
  for (const job of [weekly.jobs.preview, weekly.jobs.release])
    assert.deepEqual(job.concurrency, {
      group: "merge-release-${{ github.repository }}",
      "cancel-in-progress": false,
    });
});

test("the key reaches only pinned token steps of protected jobs on trusted events", () => {
  const readers = [];
  for (const [file, workflow] of workflows) {
    for (const [id, job] of Object.entries(workflow.jobs)) {
      assert.notEqual(job.secrets, "inherit", `${file} ${id}`);
      const mint = (job.steps ?? []).filter(
        (step) => MINT.test(step.uses) && step.with["private-key"] === "${{ secrets.RELEASE_APP_PRIVATE_KEY }}",
      );
      const reads = JSON.stringify(job).match(/secrets[^}]*RELEASE_APP_PRIVATE_KEY/g);
      assert.equal(reads?.length ?? 0, mint.length, `${file} ${id}`);
      if (!mint.length) continue;
      assert.equal(job.environment, "trusted-main-automation", `${file} ${id}`);
      for (const event of Object.keys(workflow.on)) assert.match(event, /^(push|schedule|workflow_dispatch)$/, file);
      readers.push(`${file} ${id}`);
    }
    assert.doesNotMatch(JSON.stringify(workflow.env ?? {}), /secrets/, file);
  }
  assert.deepEqual(readers.sort(), ["release-please.yml release-please", "weekly-release.yml release"]);
});

test("each keyed job hands its own App token to the step that releases", () => {
  const please = release.jobs["release-please"].steps;
  assert.deepEqual(
    please.map((step) => step.name),
    ["Mint release App token", "Open or publish the release"],
  );
  assert.equal(please[1].with.token, `\${{ steps.${please[0].id}.outputs.token }}`);

  const [, mint, merge] = weekly.jobs.release.steps;
  assert.match(mint.uses, MINT);
  assert.equal(merge.with["release-token"], `\${{ steps.${mint.id}.outputs.token }}`);
  assert.equal(merge.with["dry-run"], "false");
  const [preview] = weekly.jobs.preview.steps;
  assert.deepEqual(Object.keys(preview.with).sort(), ["dry-run", "release-author"]);
  assert.equal(preview.with["dry-run"], "true");
  assert.equal(preview.uses, merge.uses);
  assert.match(merge.uses, /^Dematom1\/argocd-axi\/\.github\/actions\/merge-release@[0-9a-f]{40}$/);
  for (const step of [...please, ...weekly.jobs.release.steps]) assert.equal(step["continue-on-error"], undefined);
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
