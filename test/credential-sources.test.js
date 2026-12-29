// Intent: VISION.md's _FILE and _COMMAND credential sources, with the secret never echoed, never in argv and
// never written to disk.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { decode } from "@toon-format/toon";
import { getAuthClient } from "../dist/src/auth.js";

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const cli = at("../dist/bin/search-console-axi.js");
const VARIABLES = [
  "SEARCH_CONSOLE_AXI_SA_KEY",
  "SEARCH_CONSOLE_AXI_SA_KEY_FILE",
  "SEARCH_CONSOLE_AXI_SA_KEY_COMMAND",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "google_application_credentials",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "SEARCH_CONSOLE_AXI_SITE",
];
const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const keyFor = (email) => JSON.stringify({ type: "service_account", client_email: email, private_key: privateKey });
const tempDir = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gsc-sources-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const useEnv = (t, values) => {
  const names = [...VARIABLES, "HOME", "XDG_CONFIG_HOME", "CLOUDSDK_CONFIG", "METADATA_SERVER_DETECTION"];
  const before = names.map((name) => [name, process.env[name]]);
  t.after(() => {
    for (const [name, value] of before)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });
  for (const name of VARIABLES) delete process.env[name];
  Object.assign(process.env, { METADATA_SERVER_DETECTION: "none" }, values);
};

test("every combination of configured sources uses the first in the documented order", async (t) => {
  // The README's precedence list, first wins.
  const order = [
    "SEARCH_CONSOLE_AXI_SA_KEY",
    "SEARCH_CONSOLE_AXI_SA_KEY_FILE",
    "SEARCH_CONSOLE_AXI_SA_KEY_COMMAND",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "google_application_credentials",
    "service-account-path",
    "ADC",
  ];
  const dir = tempDir(t);
  const file = (name) => {
    // Numbered, because the two ADC variable names collide on a case-insensitive disk.
    const path = join(dir, `${order.indexOf(name)}.json`);
    writeFileSync(path, keyFor(`${name}@example.invalid`));
    return path;
  };
  const files = Object.fromEntries(order.map((name) => [name, file(name)]));
  useEnv(t, {});
  for (let mask = 0; mask < 2 ** order.length; mask++) {
    const set = order.filter((_, bit) => mask & (1 << bit));
    const home = join(dir, String(mask));
    const marker = join(home, "command-ran");
    mkdirSync(join(home, "search-console-axi"), { recursive: true });
    for (const name of VARIABLES) delete process.env[name];
    Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: home, CLOUDSDK_CONFIG: join(home, "gcloud") });
    for (const name of set)
      if (name === "SEARCH_CONSOLE_AXI_SA_KEY") process.env[name] = readFileSync(files[name], "utf8");
      else if (name === "SEARCH_CONSOLE_AXI_SA_KEY_COMMAND")
        process.env[name] = `touch '${marker}'; cat '${files[name]}'`;
      else if (name === "service-account-path")
        writeFileSync(
          join(home, "search-console-axi", "config.json"),
          JSON.stringify({ serviceAccountPath: files[name] }),
        );
      else if (name === "ADC") {
        mkdirSync(join(home, "gcloud"));
        writeFileSync(join(home, "gcloud", "application_default_credentials.json"), readFileSync(files[name]));
      } else process.env[name] = files[name];
    const winner = order.find((name) => set.includes(name));
    const label = `set: ${set.join(", ") || "nothing"}`;
    if (!winner) {
      await assert.rejects(getAuthClient(), { code: "AUTH_CONFIG_ERROR" }, label);
    } else {
      const auth = await getAuthClient();
      assert.equal(auth.email, `${winner}@example.invalid`, label);
      // Both spellings of the ADC variable report the canonical name.
      assert.equal(
        auth.source,
        winner === "google_application_credentials" ? "GOOGLE_APPLICATION_CREDENTIALS" : winner,
        label,
      );
    }
    assert.equal(existsSync(marker), winner === "SEARCH_CONSOLE_AXI_SA_KEY_COMMAND", `command ran, ${label}`);
  }
});

const filesUnder = (dir) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));

test("no secret from either source reaches output or disk, on success or failure, in any command", (t) => {
  const SECRET = "SENTINEL-SECRET";
  const keyLine = privateKey.split("\n")[1];
  const inputs = tempDir(t);
  const input = (name, text) => {
    const path = join(inputs, name);
    writeFileSync(path, text);
    return path;
  };
  const good = input("good.json", keyFor("sources@example.invalid"));
  const truncated = input("truncated.json", keyFor("sources@example.invalid").slice(0, -20));
  const wrongType = input("wrong.json", JSON.stringify({ type: "authorized_user", refresh_token: SECRET }));
  const outcomes = [
    { name: "valid key from a command", command: `: ${SECRET}; cat '${good}'; echo ${SECRET} >&2` },
    { name: "command fails", command: `cat '${good}'; echo ${SECRET} >&2; exit 3`, code: "AUTH_CONFIG_ERROR" },
    { name: "command is missing", command: `no-such-tool ${SECRET}`, code: "AUTH_CONFIG_ERROR" },
    { name: "command killed", command: `cat '${good}'; : ${SECRET}; kill -9 $$`, code: "AUTH_CONFIG_ERROR" },
    { name: "command floods", command: `: ${SECRET}; yes ${SECRET}`, code: "AUTH_CONFIG_ERROR" },
    { name: "command prints a bare secret", command: `echo ${SECRET}`, code: "VALIDATION_ERROR" },
    { name: "command prints a cut key", command: `cat '${truncated}'`, code: "VALIDATION_ERROR" },
    { name: "command prints another type", command: `cat '${wrongType}'`, code: "VALIDATION_ERROR" },
    { name: "command is blank", command: "  ", code: "AUTH_CONFIG_ERROR" },
    { name: "valid key from a file", file: good },
    { name: "key pasted as the file path", file: keyFor(`${SECRET}@example.invalid`), code: "AUTH_CONFIG_ERROR" },
    { name: "file holds a cut key", file: truncated, code: "VALIDATION_ERROR" },
    { name: "file holds another type", file: wrongType, code: "VALIDATION_ERROR" },
    { name: "file path is empty", file: "", code: "AUTH_CONFIG_ERROR" },
  ];
  const commands = [
    [],
    ["setup"],
    ["setup", "check"],
    ["setup", "status"],
    ["report"],
    ["inspect", "https://example.com/"],
    ["sitemaps", "list"],
    ["indexing", "status", "https://example.com/"],
    ["indexing", "publish", "https://example.com/jobs/1", "--type=updated", "--confirm"],
    ["coverage", "-"],
  ];
  for (const outcome of outcomes)
    for (const args of commands) {
      const home = tempDir(t);
      const env = { ...process.env };
      for (const name of VARIABLES) delete env[name];
      Object.assign(env, {
        HOME: home,
        XDG_CONFIG_HOME: join(home, "config"),
        XDG_STATE_HOME: join(home, "state"),
        CLOUDSDK_CONFIG: join(home, "gcloud"),
        METADATA_SERVER_DETECTION: "none",
        FAKE_GSC_SCENARIO: at("./harness/scenarios/home.json"),
        FAKE_LOG: join(home, "requests.jsonl"),
      });
      if (outcome.command !== undefined) env.SEARCH_CONSOLE_AXI_SA_KEY_COMMAND = outcome.command;
      else env.SEARCH_CONSOLE_AXI_SA_KEY_FILE = outcome.file;
      const result = spawnSync(process.execPath, ["--import", at("./harness/preload.mjs"), cli, ...args], {
        encoding: "utf8",
        env,
        input: "https://example.com/\n",
        // A leaked pipe would otherwise hang the suite instead of failing it.
        timeout: 20_000,
      });
      const label = `${outcome.name}: ${args.join(" ") || "home"}`;
      assert.equal(result.signal, null, `${label} did not exit`);
      const written = filesUnder(home).map((path) => readFileSync(path, "utf8"));
      for (const text of [result.stdout, result.stderr, ...written])
        for (const secret of [SECRET, keyLine]) assert.equal(text.includes(secret), false, label);
      // `setup status` and the home view report bad credentials as an answer rather than an error.
      const reportsInline = args.join(" ") === "setup status" || args.length === 0;
      if (outcome.code && !reportsInline) assert.equal(decode(result.stdout).error.code, outcome.code, label);
      if (!outcome.code && args.join(" ") === "setup status") {
        const source = outcome.command === undefined ? "FILE" : "COMMAND";
        assert.equal(decode(result.stdout).auth.source, `SEARCH_CONSOLE_AXI_SA_KEY_${source}`, label);
      }
      if (!outcome.code && args.join(" ") === "setup check")
        assert.equal(decode(result.stdout).setup.status, "ready", label);
    }
});

test("a failing command runs once even though the home view reads credentials twice", (t) => {
  const home = tempDir(t);
  const runs = join(home, "runs");
  const env = { ...process.env };
  for (const name of VARIABLES) delete env[name];
  const result = spawnSync(process.execPath, [cli], {
    encoding: "utf8",
    env: {
      ...env,
      HOME: home,
      XDG_CONFIG_HOME: home,
      SEARCH_CONSOLE_AXI_SA_KEY_COMMAND: `echo run >> '${runs}'; exit 1`,
    },
  });
  assert.equal(decode(result.stdout).auth.status, "invalid", result.stdout);
  assert.equal(readFileSync(runs, "utf8"), "run\n");
});

test("a command that hangs is given up on, even when a child of it keeps stdout open", (t) => {
  const home = tempDir(t);
  const env = { ...process.env };
  for (const name of VARIABLES) delete env[name];
  // A process of its own, so that a pipe left open shows up as a process that does not exit.
  const script = `import { getAuthClient } from ${JSON.stringify(new URL("../dist/src/auth.js", import.meta.url).href)};
    await getAuthClient({ commandTimeoutMs: 200 }).catch((error) => console.log(error.message));`;
  const started = Date.now();
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", script], {
    encoding: "utf8",
    env: { ...env, HOME: home, XDG_CONFIG_HOME: home, SEARCH_CONSOLE_AXI_SA_KEY_COMMAND: "sleep 8 & wait" },
  });
  assert.equal(result.stdout, "SEARCH_CONSOLE_AXI_SA_KEY_COMMAND did not finish within 0.2 seconds\n", result.stderr);
  assert.ok(Date.now() - started < 6000);
});
