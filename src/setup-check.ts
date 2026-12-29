import { encode } from "@toon-format/toon";
import { AxiError } from "axi-sdk-js";
import { gaxios } from "google-auth-library";
import type { AuthProvider } from "./auth.js";
import { setupGuide } from "./setup-guide.js";
import { searchDateRange } from "./period.js";
import { isValidSite, type SiteResolution } from "./site.js";
export { setupGuide } from "./setup-guide.js";

const API = "https://searchconsole.googleapis.com/webmasters/v3/sites";
const verifiedPermissions = new Set(["siteOwner", "siteFullUser", "siteRestrictedUser"]);

type Site = { siteUrl: string; permissionLevel?: string };

function errorReasons(body: unknown): unknown[] {
  const googleError = body && typeof body === "object" && "error" in body ? body.error : undefined;
  if (!googleError || typeof googleError !== "object") return [];
  return [
    ...("details" in googleError && Array.isArray(googleError.details) ? googleError.details : []),
    ...("errors" in googleError && Array.isArray(googleError.errors) ? googleError.errors : []),
  ].flatMap((detail) => (detail && typeof detail === "object" && "reason" in detail ? [detail.reason] : []));
}

export function apiDisabledMessage(error: unknown): string | undefined {
  if (
    !error ||
    typeof error !== "object" ||
    !("response" in error) ||
    !error.response ||
    typeof error.response !== "object"
  )
    return undefined;
  const response = error.response;
  if (!("status" in response) || response.status !== 403 || !("data" in response)) return undefined;
  const body = response.data;
  if (!body || typeof body !== "object" || !("error" in body) || !body.error || typeof body.error !== "object")
    return undefined;
  const googleError = body.error;
  const details = "details" in googleError && Array.isArray(googleError.details) ? googleError.details : [];
  if (!errorReasons(body).some((reason) => reason === "SERVICE_DISABLED" || reason === "accessNotConfigured"))
    return undefined;
  const metadata = details.find(
    (detail) =>
      detail &&
      typeof detail === "object" &&
      "metadata" in detail &&
      detail.metadata &&
      typeof detail.metadata === "object",
  );
  const service =
    metadata && "metadata" in metadata && metadata.metadata && "service" in metadata.metadata
      ? metadata.metadata.service
      : undefined;
  const consumer =
    metadata && "metadata" in metadata && metadata.metadata && "consumer" in metadata.metadata
      ? metadata.metadata.consumer
      : undefined;
  const message = "message" in googleError && typeof googleError.message === "string" ? googleError.message : "";
  const api =
    typeof service === "string"
      ? service
      : (message.match(/[\w.-]+\.googleapis\.com/)?.[0] ?? "Google Search Console API");
  const project =
    (typeof consumer === "string" ? consumer.match(/projects\/([^/]+)/)?.[1] : undefined) ??
    message.match(/project\s+([\w.-]+)/i)?.[1] ??
    "your Google Cloud project";
  return `Enable ${api} in ${project} to use Search Console.`;
}

export type FailureKind =
  "grant" | "credentials" | "throttled" | "billing" | "api-disabled" | "scope" | "permission" | "network" | "other";

// Google's own words never go in the message: they can name accounts, projects and properties.
// The disabled-API guidance is the exception, since it must say which API and project to enable.
export class RequestFailure extends Error {
  constructor(
    readonly kind: FailureKind,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "RequestFailure";
  }
}

const QUOTA_REASONS =
  /quotaExceeded|dailyLimitExceeded|rateLimitExceeded|userRateLimitExceeded|RESOURCE_EXHAUSTED|RATE_LIMIT_EXCEEDED|QUOTA_EXCEEDED/;

export function requestFailure(error: unknown): RequestFailure {
  if (error instanceof RequestFailure) return error;
  const response = error && typeof error === "object" && "response" in error ? error.response : undefined;
  if (!response || typeof response !== "object") {
    // The transport wraps every connection failure in a GaxiosError without a response. Other
    // errors without one, such as an unusable private key, happen before anything is sent.
    return error instanceof gaxios.GaxiosError
      ? new RequestFailure(
          "network",
          "Could not reach Google: the network connection failed or timed out. Check connectivity, DNS and proxy settings.",
        )
      : new RequestFailure("other", "Search Console API request failed. Check API access and network connectivity.");
  }
  const status = "status" in response && typeof response.status === "number" ? response.status : undefined;
  const http = `(HTTP ${status ?? "unknown"})`;
  const body = "data" in response ? response.data : undefined;
  const reasons = errorReasons(body);
  // The token endpoint answers with a string code in `error`, the APIs with an object.
  const oauthError = body && typeof body === "object" && "error" in body && typeof body.error === "string";

  // A billing or quota refusal is often also a 403, so both come ahead of missing permission.
  if (status === 402 || reasons.some((reason) => typeof reason === "string" && /^billing/i.test(reason)))
    return new RequestFailure(
      "billing",
      `Google refused the request over billing ${http}. Check that billing is enabled for the quota project.`,
      status,
    );
  if (status === 429 || (status === 403 && QUOTA_REASONS.test(JSON.stringify(body))))
    return new RequestFailure(
      "throttled",
      `Google is throttling requests: rate limit or quota exceeded ${http}. Wait before retrying.`,
      status,
    );
  if (oauthError && body.error !== "invalid_grant" && status !== undefined && status >= 400 && status < 500)
    return new RequestFailure(
      "credentials",
      `Google did not accept the OAuth client or key in the stored credentials ${http}. It may be wrong, disabled or deleted; run search-console-axi setup for the credential steps.`,
      status,
    );
  if (status === 401 || (oauthError && body.error === "invalid_grant"))
    return new RequestFailure(
      "grant",
      `Google rejected the stored sign-in ${oauthError ? "(invalid_grant)" : http}: the grant is revoked or expired. Sign in again with your OAuth client, or replace the service-account key.`,
      status,
    );
  if (status === 403) {
    const disabled = apiDisabledMessage(error);
    if (disabled) return new RequestFailure("api-disabled", `${disabled} ${http}`, status);
    if (reasons.includes("ACCESS_TOKEN_SCOPE_INSUFFICIENT") || reasons.includes("insufficientPermissions"))
      return new RequestFailure(
        "scope",
        `Search Console access denied: the stored sign-in lacks the required OAuth scope ${http}. Sign in again with the scopes in search-console-axi setup.`,
        status,
      );
    return new RequestFailure(
      "permission",
      `Search Console access denied ${http}. Add the authenticated account in Search Console Settings > Users and permissions.`,
      status,
    );
  }
  return new RequestFailure("other", `Search Console API request failed ${http}.`, status);
}

export async function request(auth: AuthProvider, url: string, method = "GET", data?: object): Promise<unknown> {
  try {
    const response = await auth.client.request({ url, method, ...(data ? { data } : {}) });
    return response.data;
  } catch (error) {
    throw requestFailure(error);
  }
}

export async function sites(auth: AuthProvider): Promise<Site[]> {
  const data = await request(auth, API);
  if (!data || typeof data !== "object" || !("siteEntry" in data) || !Array.isArray(data.siteEntry)) return [];
  return data.siteEntry.flatMap((site) =>
    site &&
    typeof site === "object" &&
    "siteUrl" in site &&
    typeof site.siteUrl === "string" &&
    isValidSite(site.siteUrl)
      ? [
          {
            siteUrl: site.siteUrl,
            ...("permissionLevel" in site && typeof site.permissionLevel === "string"
              ? { permissionLevel: site.permissionLevel }
              : {}),
          },
        ]
      : [],
  );
}

export type SetupCheck = { ready: boolean; output: string };

export async function runSetupCheck(auth: AuthProvider): Promise<SetupCheck> {
  try {
    const accessible = await sites(auth);
    const reportable = accessible.filter((site) => verifiedPermissions.has(site.permissionLevel ?? ""));
    const missing = reportable.length
      ? []
      : ["No verified Search Console sites visible to this account - grant access as in step 4, or none exist."];
    const output = encode({
      auth: { type: auth.type, source: auth.source, ...(auth.email ? { account_email: auth.email } : {}) },
      setup: { status: missing.length ? "incomplete" : "ready", missing, guide: setupGuide },
      sites: accessible
        .slice(0, 100)
        .map(({ siteUrl, permissionLevel }) => ({ site_url: siteUrl, permission: permissionLevel ?? "" })),
      truncated: accessible.length > 100,
    });
    return { ready: missing.length === 0, output };
  } catch (error) {
    const output = encode({
      auth: { type: auth.type, source: auth.source },
      setup: { status: "incomplete", missing: [requestFailure(error).message], guide: setupGuide },
    });
    return { ready: false, output };
  }
}

export async function runHome(auth: AuthProvider, selection: Promise<SiteResolution>, days = 7): Promise<string> {
  try {
    const resolution = await selection;
    if (resolution.kind === "unavailable")
      return encode({
        tool: "search-console-axi",
        sites: resolution.visibleSiteCount
          ? "No verified Search Console sites visible to this account - grant access as in step 4, or none exist."
          : "No Search Console sites visible to this account - grant access as in step 4, or none exist.",
        help: ["Run search-console-axi setup for access instructions."],
      });
    const { site, site_source, verifiedSiteCount } = resolution;
    const range = searchDateRange();
    const dateRange =
      days === 7
        ? range
        : {
            ...range,
            startDate: new Date(Date.parse(range.endDate) - (days - 1) * 86_400_000).toISOString().slice(0, 10),
          };
    const query = async (dimension: "query" | "page", orderBy: string) => {
      const result = await request(auth, `${API}/${encodeURIComponent(site)}/searchAnalytics/query`, "POST", {
        ...dateRange,
        dimensions: [dimension],
        rowLimit: 10,
        orderBy: [{ field: orderBy, direction: "descending" }],
      });
      return result && typeof result === "object" && "rows" in result && Array.isArray(result.rows) ? result.rows : [];
    };
    const [summaryRows, queries, pages] = await Promise.all([
      request(auth, `${API}/${encodeURIComponent(site)}/searchAnalytics/query`, "POST", {
        ...dateRange,
      }).then((result) =>
        result && typeof result === "object" && "rows" in result && Array.isArray(result.rows) ? result.rows : [],
      ),
      query("query", "clicks"),
      query("page", "clicks"),
    ]);
    const opportunityRows = await request(auth, `${API}/${encodeURIComponent(site)}/searchAnalytics/query`, "POST", {
      ...dateRange,
      dimensions: ["page"],
      rowLimit: 1000,
      orderBy: [{ field: "impressions", direction: "descending" }],
    });
    const rows =
      opportunityRows &&
      typeof opportunityRows === "object" &&
      "rows" in opportunityRows &&
      Array.isArray(opportunityRows.rows)
        ? opportunityRows.rows
        : [];
    const opportunities = rows
      .filter(
        (row) =>
          row &&
          typeof row === "object" &&
          "ctr" in row &&
          typeof row.ctr === "number" &&
          row.ctr < 0.02 &&
          "impressions" in row &&
          typeof row.impressions === "number" &&
          row.impressions > 100,
      )
      .slice(0, 10);
    const formatRows = (items: unknown[]) =>
      items.map((item) =>
        item && typeof item === "object"
          ? {
              ...item,
              ...("ctr" in item && typeof item.ctr === "number" ? { ctr: `${(item.ctr * 100).toFixed(1)}%` } : {}),
              ...("position" in item && typeof item.position === "number"
                ? { position: Number(item.position.toFixed(1)) }
                : {}),
            }
          : item,
      );
    return encode({
      tool: "search-console-axi",
      site,
      site_source,
      sites: verifiedSiteCount,
      period: `last ${days} complete days`,
      totals: formatRows([summaryRows[0] ?? { clicks: 0, impressions: 0, ctr: 0, position: 0 }])[0],
      top_queries: formatRows(queries),
      top_pages: formatRows(pages),
      low_ctr_opportunities: formatRows(opportunities),
      help: [
        "Run search-console-axi setup check to verify access.",
        "Run search-console-axi inspect <url> --site <site> to check indexing.",
      ],
    });
  } catch (error) {
    if (error instanceof AxiError && error.code === "VALIDATION_ERROR") throw error;
    const failure = error instanceof RequestFailure ? error : undefined;
    if (failure?.kind !== "permission" && failure?.kind !== "scope") process.exitCode = 1;
    return encode({
      tool: "search-console-axi",
      status: "error",
      ...(failure ? { error: failure.message } : {}),
      help: ["Run search-console-axi setup check for access guidance."],
    });
  }
}

export async function inspectUrl(auth: AuthProvider, url: string, siteUrl: string): Promise<string> {
  const data = await request(auth, "https://searchconsole.googleapis.com/v1/urlInspection/index:inspect", "POST", {
    inspectionUrl: url,
    siteUrl,
    languageCode: "en-US",
  });
  return encode(data && typeof data === "object" && "inspectionResult" in data ? data.inspectionResult : data);
}
