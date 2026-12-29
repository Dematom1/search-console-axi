import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { decode } from "@toon-format/toon";
import { requestFailure } from "../dist/src/setup-check.js";

// Intent of this file: setup check, report and sitemaps say in fixed words why a request failed,
// repeat none of Google's own words, and setup check exits non-zero when it fails.
const preload = fileURLToPath(new URL("./harness/preload.mjs", import.meta.url));
const bin = fileURLToPath(new URL("../dist/bin/search-console-axi.js", import.meta.url));
const PRIVATE = "private-owner@example.invalid";

// Token and 401 bodies are copies of Google's answers to a made-up sign-in. The others follow
// https://developers.google.com/webmaster-tools/v1/errors and google/api/error_reason.proto.
const invalidGrant = { error: "invalid_grant", error_description: `Bad Request ${PRIVATE}` };
const invalidClient = { error: "invalid_client", error_description: `The OAuth client was not found. ${PRIVATE}` };
const apiError = (code, status, reason, detail) => ({
  error: {
    code,
    message: `Request refused for ${PRIVATE}`,
    errors: [{ message: `Refused for ${PRIVATE}`, domain: "global", reason }],
    status,
    ...(detail
      ? {
          details: [
            {
              "@type": "type.googleapis.com/google.rpc.ErrorInfo",
              reason: detail,
              domain: "googleapis.com",
              metadata: { consumer: `projects/${PRIVATE}`, service: "searchconsole.googleapis.com" },
            },
          ],
        }
      : {}),
  },
});
const words = {
  grant: /grant is revoked or expired/,
  credentials: /did not accept the OAuth client or key/,
  throttled: /throttling requests: rate limit or quota exceeded/,
  billing: /refused the request over billing/,
  permission: /Search Console access denied/,
  network: /network connection failed or timed out/,
  other: /Search Console API request failed/,
};

test("setup check, report and sitemaps name why the request failed, and setup check exits 1", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gsc-request-failure-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const credentials = join(dir, "adc.json");
  writeFileSync(
    credentials,
    JSON.stringify({ type: "authorized_user", client_id: "made-up", client_secret: "made-up", refresh_token: PRIVATE }),
  );
  const env = {
    ...process.env,
    HOME: dir,
    XDG_CONFIG_HOME: dir,
    CLOUDSDK_CONFIG: dir,
    GOOGLE_APPLICATION_CREDENTIALS: credentials,
  };
  for (const name of ["SEARCH_CONSOLE_AXI_SA_KEY", "SEARCH_CONSOLE_AXI_SITE", "GOOGLE_CLOUD_QUOTA_PROJECT"])
    delete env[name];
  const sites = (response) => ({ responses: [{ method: "GET", path: "/webmasters/v3/sites", ...response }] });
  for (const [name, cause, scenario] of [
    ["revoked-grant", "grant", { token: invalidGrant, token_status: 400 }],
    ["rejected-access-token", "grant", sites({ status: 401, body: apiError(401, "UNAUTHENTICATED", "authError") })],
    ["unknown-client", "credentials", { token: invalidClient, token_status: 401 }],
    ["throttled", "throttled", sites({ status: 429, body: apiError(429, "RESOURCE_EXHAUSTED", "rateLimitExceeded") })],
    [
      "billing",
      "billing",
      sites({ status: 403, body: apiError(403, "PERMISSION_DENIED", "forbidden", "BILLING_DISABLED") }),
    ],
    ["permission", "permission", sites({ status: 403, body: apiError(403, "PERMISSION_DENIED", "forbidden") })],
    ["network", "network", sites({ network_error: "ECONNREFUSED" })],
    ["server-error", "other", sites({ status: 500, body: apiError(500, "INTERNAL", "backendError") })],
  ]) {
    const scenarioFile = join(dir, `${name}.json`);
    writeFileSync(scenarioFile, JSON.stringify(scenario));
    for (const [args, said, exit] of [
      [["setup", "check"], (output) => output.setup.missing[0], 1],
      // A denied report has always exited 0; harness.test.js owns that.
      [["report"], (output) => output.error, cause === "permission" ? 0 : 1],
      [["sitemaps", "list"], (output) => output.error.message, 1],
    ]) {
      const label = `${name}: ${args.join(" ")}`;
      const result = spawnSync(process.execPath, ["--import", preload, bin, ...args], {
        encoding: "utf8",
        env: { ...env, FAKE_GSC_SCENARIO: scenarioFile, FAKE_LOG: join(dir, "requests.jsonl") },
      });
      assert.equal(result.status, exit, `${label}: ${result.stdout}${result.stderr}`);
      const message = said(decode(result.stdout));
      assert.deepEqual(
        Object.keys(words).filter((key) => words[key].test(message)),
        [cause],
        `${label}: ${message}`,
      );
      assert.ok(!(result.stdout + result.stderr).includes(PRIVATE), label);
    }
  }
});

test("setup check without credentials exits 1", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gsc-no-credentials-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, HOME: dir, XDG_CONFIG_HOME: dir, CLOUDSDK_CONFIG: dir };
  for (const name of [
    "SEARCH_CONSOLE_AXI_SA_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "google_application_credentials",
    "GOOGLE_CLOUD_QUOTA_PROJECT",
  ])
    delete env[name];
  const result = spawnSync(process.execPath, [bin, "setup", "check"], { encoding: "utf8", env });
  assert.equal(result.status, 1, result.stdout);
  assert.equal(decode(result.stdout).auth.status, "not configured");
});

test("less common answers keep their cause apart", () => {
  for (const [status, data, kind] of [
    [402, apiError(402, "FAILED_PRECONDITION", "dailyLimitExceeded402"), "billing"],
    [403, apiError(403, "PERMISSION_DENIED", "userRateLimitExceeded"), "throttled"],
    [403, apiError(403, "PERMISSION_DENIED", "forbidden", "RATE_LIMIT_EXCEEDED"), "throttled"],
    [403, apiError(403, "PERMISSION_DENIED", "forbidden", "SERVICE_DISABLED"), "api-disabled"],
    [403, apiError(403, "PERMISSION_DENIED", "insufficientPermissions"), "scope"],
    [429, "<html>Too many requests</html>", "throttled"],
    [500, { error: "internal_failure" }, "other"],
  ])
    assert.equal(requestFailure({ response: { status, data } }).kind, kind, JSON.stringify(data));
  // A private key that cannot sign fails before anything is sent, so it is no network failure.
  assert.equal(requestFailure(new Error("error:1E08010C:DECODER routines::unsupported")).kind, "other");
});

test("no error answer has its own words repeated, for every status, documented reason and body shape", () => {
  // The disabled-API guidance names the API and project on purpose, so its two reasons are left out.
  const reasons = [
    PRIVATE,
    "authError",
    "backendError",
    "dailyLimitExceeded",
    "expired",
    "forbidden",
    "insufficientPermissions",
    "quotaExceeded",
    "rateLimitExceeded",
    "ACCESS_TOKEN_SCOPE_INSUFFICIENT",
    "BILLING_DISABLED",
    "CONSUMER_SUSPENDED",
    "RATE_LIMIT_EXCEEDED",
    "USER_PROJECT_DENIED",
  ];
  const oauthCodes = [PRIVATE, "invalid_grant", "invalid_client", "unauthorized_client", "access_denied"];
  const bodies = [
    ...reasons.flatMap((reason) => [apiError(403, PRIVATE, reason), apiError(403, PRIVATE, "forbidden", reason)]),
    ...oauthCodes.map((error) => ({ error, error_description: PRIVATE, error_uri: PRIVATE })),
    PRIVATE,
    { [PRIVATE]: PRIVATE },
    undefined,
  ];
  for (let status = 400; status <= 599; status++)
    for (const data of bodies) {
      const { message } = requestFailure(
        Object.assign(new Error(PRIVATE), { response: { status, statusText: PRIVATE, data } }),
      );
      assert.ok(message.length > 0 && !message.includes(PRIVATE), `${status} ${JSON.stringify(data)}: ${message}`);
    }
});
