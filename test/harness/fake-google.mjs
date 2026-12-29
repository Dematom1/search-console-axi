import { appendFileSync, readFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
const scenario = JSON.parse(readFileSync(process.env.FAKE_GSC_SCENARIO, "utf8"));
const log = process.env.FAKE_LOG;
let active = 0;
let maximum = 0;
const usedOnce = new Set();
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === "string" || input instanceof URL ? String(input) : input.url;
  const method = init.method ?? "GET";
  const body =
    typeof init.body === "string" ? init.body : init.body instanceof URLSearchParams ? init.body.toString() : "";
  const target = new URL(url);
  if (
    !new Set([
      "oauth2.googleapis.com",
      "searchconsole.googleapis.com",
      "indexing.googleapis.com",
      "serviceusage.googleapis.com",
      "monitoring.googleapis.com",
    ]).has(target.hostname)
  )
    throw new Error(`Fake Google rejected unknown host: ${target.hostname}`);
  appendFileSync(log, `${JSON.stringify({ method, url, body })}\n`);
  active++;
  maximum = Math.max(maximum, active);
  try {
    await setImmediate();
    const responseIndex = scenario.responses?.findIndex(
      (item, index) =>
        (!item.once || !usedOnce.has(index)) &&
        item.method === method &&
        url.includes(item.path) &&
        Object.entries(item.query ?? {}).every(([name, value]) =>
          value === null ? !target.searchParams.has(name) : target.searchParams.get(name) === String(value),
        ),
    );
    const entry = responseIndex === undefined || responseIndex < 0 ? undefined : scenario.responses[responseIndex];
    if (entry?.once) usedOnce.add(responseIndex);
    if (target.hostname === "oauth2.googleapis.com")
      return Response.json(scenario.token ?? { access_token: "fake-token", expires_in: 3600, token_type: "Bearer" }, {
        status: scenario.token_status ?? 200,
      });
    // node-fetch rejects a failed connection with an error of this shape.
    if (entry?.network_error)
      throw Object.assign(new Error(`request to ${url} failed, reason: ${entry.network_error}`), {
        type: "system",
        code: entry.network_error,
      });
    if (!entry) throw new Error(`No fake response for ${method} ${url}`);
    return new Response(entry.raw ?? JSON.stringify(entry.body ?? {}), {
      status: entry.status ?? 200,
      headers: entry.headers ?? { "content-type": "application/json" },
    });
  } finally {
    active--;
  }
};
process.on("exit", () => appendFileSync(log, `${JSON.stringify({ max_concurrency: maximum })}\n`));
