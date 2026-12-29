import { GoogleAuth, JWT, UserRefreshClient, type AuthClient, type GoogleAuthOptions } from "google-auth-library";
import { encode } from "@toon-format/toon";
import { AxiError } from "axi-sdk-js";
import { runSetupCheck, setupGuide, type SetupCheck } from "./setup-check.js";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "./args.js";
import { resolveSite, validateSite } from "./site.js";

const SCOPES = ["https://www.googleapis.com/auth/webmasters.readonly"];
const NO_ADC_MESSAGE = "Could not load the default credentials";
const NO_CREDENTIALS_GUIDANCE =
  "No service-account key or user ADC is configured. Set SEARCH_CONSOLE_AXI_SA_KEY, SEARCH_CONSOLE_AXI_SA_KEY_FILE or SEARCH_CONSOLE_AXI_SA_KEY_COMMAND, or configure your own Desktop OAuth client.";
// Long enough to approve a password-manager prompt, short enough that an agent is not left hanging.
const COMMAND_TIMEOUT_MS = 30_000;
// A service-account key is a few KiB; the cap stops a wrong command from filling memory.
const COMMAND_OUTPUT_LIMIT = 64 * 1024;
const QUOTA_PROJECT_APIS = "Enable the Google Search Console API in the quota project.";
const configDir = () =>
  process.env["XDG_CONFIG_HOME"]
    ? join(process.env["XDG_CONFIG_HOME"], "search-console-axi")
    : join(homedir(), ".config", "search-console-axi");
const configFile = () => join(configDir(), "config.json");
const fail = (message: string): never => {
  throw new AxiError(message, "VALIDATION_ERROR", [
    "Run `search-console-axi setup --help` to see valid actions and options",
  ]);
};

const configError = (error: unknown, action: string): AxiError => {
  const detail = error instanceof Error ? error.message : String(error);
  return new AxiError(`Could not ${action} Search Console config at ${configFile()}: ${detail}`, "CONFIG_ERROR", [
    `Check that ${configDir()} is writable and the config file is readable, then retry`,
  ]);
};

type Config = { serviceAccountPath?: string; quotaProjectId?: string; defaultSite?: string };
type JsonFailure = "read" | "parse" | "shape";
type JsonFailureHandler = (failure: JsonFailure, error: unknown) => Error;
type AuthConfigErrorKind =
  | "missing-credentials"
  | "invalid-service-account"
  | "invalid-credential-file"
  | "invalid-credentials-path"
  | "failed-credential-command";
class AuthConfigError extends AxiError {
  constructor(
    readonly kind: AuthConfigErrorKind,
    message: string,
  ) {
    super(
      message,
      kind === "invalid-service-account" || kind === "invalid-credential-file"
        ? "VALIDATION_ERROR"
        : "AUTH_CONFIG_ERROR",
      [
        kind === "missing-credentials"
          ? NO_CREDENTIALS_GUIDANCE
          : kind === "invalid-credentials-path"
            ? "Check that the credential file exists and is readable"
            : kind === "failed-credential-command"
              ? "Run the command in your own shell to see why; it must print the key JSON to stdout and exit 0. Its output is never shown here."
              : "Provide valid authorized_user or service_account JSON credentials",
      ],
    );
  }
}
type CredentialMetadata = {
  private_key_id?: string;
  project_id?: string;
  quota_project_id?: string;
  universe_domain?: string;
};
type ServiceAccount = CredentialMetadata & {
  type: "service_account";
  client_email: string;
  private_key: string;
};
type CredentialFile =
  | ServiceAccount
  | (CredentialMetadata & {
      type: "authorized_user";
      client_id: string;
      client_secret: string;
      refresh_token: string;
    });
type CredentialKind = "authorized_user" | "service_account";
type AuthFactory = (options: GoogleAuthOptions) => Pick<GoogleAuth, "getApplicationDefault">;
type ProviderOptions = {
  quotaProject?: string;
  authFactory?: AuthFactory;
  scopes?: string[];
  commandTimeoutMs?: number;
};
export type AuthProvider = {
  client: AuthClient;
  type: CredentialKind;
  source:
    | "SEARCH_CONSOLE_AXI_SA_KEY"
    | "SEARCH_CONSOLE_AXI_SA_KEY_FILE"
    | "SEARCH_CONSOLE_AXI_SA_KEY_COMMAND"
    | "GOOGLE_APPLICATION_CREDENTIALS"
    | "service-account-path"
    | "ADC";
  email?: string;
  quotaProjectId?: string;
  projectId?: string;
};

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function readJsonFile<T>(
  path: string,
  isValid: (value: unknown) => value is T,
  onFailure: JsonFailureHandler,
  optional = false,
): T | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (optional && error && typeof error === "object" && "code" in error && error.code === "ENOENT") return undefined;
    throw onFailure("read", error);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw onFailure("parse", error);
  }
  if (!isValid(value)) throw onFailure("shape", new Error("JSON does not match the expected format"));
  return value;
}

function isConfig(value: unknown): value is Config {
  return (
    isObject(value) &&
    (!("serviceAccountPath" in value) || typeof value.serviceAccountPath === "string") &&
    (!("quotaProjectId" in value) || typeof value.quotaProjectId === "string") &&
    (!("defaultSite" in value) || typeof value.defaultSite === "string")
  );
}

function readConfig(): Config {
  const config = readJsonFile(
    configFile(),
    isConfig,
    (failure, error) => {
      if (failure === "read") return configError(error, "read");
      return new AxiError(
        `Config file ${configFile()} contains invalid ${failure === "parse" ? "JSON" : "format"}`,
        "VALIDATION_ERROR",
        ["Repair or remove the invalid config file"],
      );
    },
    true,
  );
  return config ?? {};
}

function saveConfig(config: Config): void {
  const path = configFile();
  const temporaryFile = `${path}.${randomUUID()}.tmp`;
  try {
    mkdirSync(configDir(), { recursive: true, mode: 0o700 });
    writeFileSync(temporaryFile, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(temporaryFile, path);
  } catch (error) {
    try {
      unlinkSync(temporaryFile);
    } catch (cleanupError) {
      if (!(cleanupError instanceof Error && "code" in cleanupError && cleanupError.code === "ENOENT"))
        throw configError(cleanupError, "clean up temporary");
    }
    throw configError(error, "write");
  }
}

function isCredentialFile(value: unknown): value is CredentialFile {
  if (!isObject(value)) return false;
  const required =
    value.type === "service_account"
      ? ["client_email", "private_key"]
      : value.type === "authorized_user"
        ? ["client_id", "client_secret", "refresh_token"]
        : undefined;
  if (!required) return false;
  return (
    required.every((field) => typeof value[field] === "string" && value[field].trim().length > 0) &&
    ["private_key_id", "project_id", "quota_project_id"].every(
      (field) => !(field in value) || (typeof value[field] === "string" && value[field].trim().length > 0),
    ) &&
    (!("universe_domain" in value) || value.universe_domain === "googleapis.com")
  );
}

function isServiceAccountFile(value: unknown): value is ServiceAccount {
  return isCredentialFile(value) && value.type === "service_account";
}

function readServiceAccount(path: string, source: string): ServiceAccount {
  const data = readJsonFile(path, isServiceAccountFile, (failure) =>
    failure === "read"
      ? new AuthConfigError(
          "invalid-credentials-path",
          `${source} at ${path} is unreadable; check that the file exists and is readable`,
        )
      : new AuthConfigError(
          "invalid-service-account",
          `${source} at ${path} is not a valid Google service-account key`,
        ),
  );
  if (!data) throw new AuthConfigError("invalid-service-account", `${source} at ${path} is invalid`);
  return data;
}

// Messages here name only the variable: its value, and anything the command prints, may be secret.
function parseKey(text: string, source: string): ServiceAccount {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new AuthConfigError("invalid-service-account", `${source} must contain valid service-account JSON`);
  }
  if (!isServiceAccountFile(value))
    throw new AuthConfigError(
      "invalid-service-account",
      `${source} does not contain a valid Google service-account key`,
    );
  return value;
}

function readKeyFile(path: string): ServiceAccount {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    // Not the path: a key pasted into this variable by mistake would be echoed back.
    throw new AuthConfigError(
      "invalid-credentials-path",
      "The file named by SEARCH_CONSOLE_AXI_SA_KEY_FILE is unreadable; check that the file exists and is readable",
    );
  }
  return parseKey(text, "The file named by SEARCH_CONSOLE_AXI_SA_KEY_FILE");
}

// stderr is dropped because a secret tool can print what it was asked for there.
function execCredentialCommand(command: string, timeoutMs: number): Promise<string> {
  return new Promise((done, reject) => {
    const failure = (reason: string) =>
      new AuthConfigError("failed-credential-command", `SEARCH_CONSOLE_AXI_SA_KEY_COMMAND ${reason}`);
    const child = spawn("/bin/sh", ["-c", command], { stdio: ["ignore", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    let size = 0;
    const abort = (reason: string) => {
      clearTimeout(timer);
      child.kill("SIGKILL");
      // A grandchild can outlive the shell and hold the pipe open, which would keep this process running.
      child.stdout.destroy();
      reject(failure(reason));
    };
    const timer = setTimeout(() => abort(`did not finish within ${timeoutMs / 1000} seconds`), timeoutMs);
    child.on("error", () => abort("could not be started"));
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > COMMAND_OUTPUT_LIMIT) abort("printed more than 64 KiB");
      else chunks.push(chunk);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      if (status === 0) done(Buffer.concat(chunks).toString("utf8"));
      else reject(failure(status === null ? "was stopped by a signal" : `exited with status ${status}`));
    });
  });
}

// The home view reads credentials again after a failure; a password manager must not prompt twice.
const commandResults = new Map<string, Promise<string>>();

function runCredentialCommand(command: string, timeoutMs: number): Promise<string> {
  const result = commandResults.get(command) ?? execCredentialCommand(command, timeoutMs);
  commandResults.set(command, result);
  return result;
}

export function savedDefaultSite(): string | undefined {
  return readConfig().defaultSite;
}

export function saveDefaultSite(site: string): void {
  saveConfig({ ...readConfig(), defaultSite: site });
}

export async function getAuthClient(options: ProviderOptions = {}): Promise<AuthProvider> {
  const config = readConfig();
  const serviceAccountJson = process.env["SEARCH_CONSOLE_AXI_SA_KEY"];
  const keyFile = process.env["SEARCH_CONSOLE_AXI_SA_KEY_FILE"];
  const keyCommand = process.env["SEARCH_CONSOLE_AXI_SA_KEY_COMMAND"];
  const credentialsPath =
    process.env["GOOGLE_APPLICATION_CREDENTIALS"] ?? process.env["google_application_credentials"];
  const configuredPath = config.serviceAccountPath;
  let fileCredentials: CredentialFile | undefined;
  let ownSource: AuthProvider["source"] | undefined;
  if (serviceAccountJson !== undefined) {
    ownSource = "SEARCH_CONSOLE_AXI_SA_KEY";
    fileCredentials = parseKey(serviceAccountJson, ownSource);
  } else if (keyFile !== undefined) {
    ownSource = "SEARCH_CONSOLE_AXI_SA_KEY_FILE";
    if (!keyFile) throw new AuthConfigError("invalid-credentials-path", `${ownSource} must not be empty`);
    fileCredentials = readKeyFile(keyFile);
  } else if (keyCommand !== undefined) {
    ownSource = "SEARCH_CONSOLE_AXI_SA_KEY_COMMAND";
    if (!keyCommand.trim()) throw new AuthConfigError("failed-credential-command", `${ownSource} must not be empty`);
    const output = await runCredentialCommand(keyCommand, options.commandTimeoutMs ?? COMMAND_TIMEOUT_MS);
    fileCredentials = parseKey(output, "The output of SEARCH_CONSOLE_AXI_SA_KEY_COMMAND");
  } else if (credentialsPath === undefined && configuredPath) {
    fileCredentials = readServiceAccount(configuredPath, "Configured service-account key file");
  } else {
    if (credentialsPath === "")
      throw new AuthConfigError("invalid-credentials-path", "GOOGLE_APPLICATION_CREDENTIALS must not be empty");
    const adcDir =
      process.env["CLOUDSDK_CONFIG"] ||
      (process.platform === "win32"
        ? process.env["APPDATA"] && join(process.env["APPDATA"], "gcloud")
        : process.env["HOME"] && join(process.env["HOME"], ".config", "gcloud"));
    const path = credentialsPath ?? (adcDir ? join(adcDir, "application_default_credentials.json") : undefined);
    if (path) {
      const source =
        credentialsPath === undefined ? "Application Default Credentials" : "GOOGLE_APPLICATION_CREDENTIALS";
      fileCredentials = readJsonFile(
        path,
        isCredentialFile,
        (failure) =>
          failure === "read"
            ? new AuthConfigError(
                "invalid-credentials-path",
                `Could not read ${source} at ${path}; check that the file exists and is readable`,
              )
            : new AuthConfigError(
                "invalid-credential-file",
                `${source} at ${path} contains invalid JSON or credential data; use authorized_user or service_account credentials`,
              ),
        credentialsPath === undefined,
      );
    }
  }
  const source =
    ownSource ?? (credentialsPath ? "GOOGLE_APPLICATION_CREDENTIALS" : configuredPath ? "service-account-path" : "ADC");
  const quotaOverride = options.quotaProject ?? process.env["GOOGLE_CLOUD_QUOTA_PROJECT"] ?? config.quotaProjectId;
  if (fileCredentials) {
    const credential =
      fileCredentials.type === "service_account"
        ? new JWT({
            email: fileCredentials.client_email,
            key: fileCredentials.private_key,
            keyId: fileCredentials.private_key_id,
            projectId: fileCredentials.project_id,
            universeDomain: fileCredentials.universe_domain,
            scopes: options.scopes ?? SCOPES,
          })
        : new UserRefreshClient({
            clientId: fileCredentials.client_id,
            clientSecret: fileCredentials.client_secret,
            refreshToken: fileCredentials.refresh_token,
            universeDomain: fileCredentials.universe_domain,
          });
    credential.quotaProjectId = quotaOverride ?? fileCredentials.quota_project_id;
    return {
      client: credential,
      type: fileCredentials.type,
      source,
      ...(fileCredentials.type === "service_account" ? { email: fileCredentials.client_email } : {}),
      ...(credential.quotaProjectId ? { quotaProjectId: credential.quotaProjectId } : {}),
      ...(fileCredentials.project_id ? { projectId: fileCredentials.project_id } : {}),
    };
  }
  const auth = (options.authFactory ?? ((opts) => new GoogleAuth(opts)))({
    scopes: options.scopes ?? SCOPES,
    ...(quotaOverride ? { clientOptions: { quotaProjectId: quotaOverride } } : {}),
  });
  let credential: AuthClient;
  let projectId: string | null;
  try {
    ({ credential, projectId } = await auth.getApplicationDefault());
  } catch (error) {
    if (error instanceof Error && error.message.includes(NO_ADC_MESSAGE))
      throw new AuthConfigError("missing-credentials", "Google Application Default Credentials are not configured");
    throw error;
  }
  if (quotaOverride) credential.quotaProjectId = quotaOverride;
  if (credential instanceof UserRefreshClient)
    return {
      client: credential,
      type: "authorized_user",
      source,
      ...((quotaOverride ?? credential.quotaProjectId)
        ? { quotaProjectId: quotaOverride ?? credential.quotaProjectId }
        : {}),
      ...(projectId ? { projectId } : {}),
    };
  if (credential instanceof JWT)
    return {
      client: credential,
      type: "service_account",
      source,
      ...(credential.email ? { email: credential.email } : {}),
      ...((quotaOverride ?? credential.quotaProjectId)
        ? { quotaProjectId: quotaOverride ?? credential.quotaProjectId }
        : {}),
      ...(projectId ? { projectId } : {}),
    };
  throw new AuthConfigError(
    "invalid-credential-file",
    "Unsupported Google credentials type; use authorized_user or service_account credentials",
  );
}

function setupGuideOutput(missing: string[]): string {
  return result({ auth: { status: "not configured" }, setup: { status: "incomplete", missing, guide: setupGuide } });
}

function invalidAuthOutput(message: string, type?: string): string {
  return result({
    auth: { status: "invalid", ...(type ? { type } : {}), error: message },
    setup: { status: "incomplete", missing: [message], guide: setupGuide },
  });
}

async function setupWithChecks(options: ProviderOptions): Promise<SetupCheck> {
  try {
    const auth = await getAuthClient(options);
    return await runSetupCheck(auth);
  } catch (error) {
    if (error instanceof AuthConfigError && error.kind === "missing-credentials")
      return { ready: false, output: setupGuideOutput([NO_CREDENTIALS_GUIDANCE]) };
    throw error;
  }
}

function result(data: object): string {
  return encode(data);
}

async function authStatus(quotaProject?: string, providerOptions: ProviderOptions = {}): Promise<string> {
  try {
    const auth = await getAuthClient({ ...providerOptions, quotaProject });
    const help =
      auth.type === "authorized_user" && !auth.quotaProjectId
        ? [
            "Set a quota project with `gcloud auth application-default set-quota-project <project>`.",
            QUOTA_PROJECT_APIS,
          ]
        : [];
    return result({
      auth: {
        status: "configured",
        type: auth.type,
        source: auth.source,
        ...(auth.email ? { account_email: auth.email } : {}),
        quota_project: auth.quotaProjectId ?? "none",
      },
      help,
    });
  } catch (error) {
    if (error instanceof AuthConfigError && error.kind === "missing-credentials")
      return setupGuideOutput([NO_CREDENTIALS_GUIDANCE]);
    if (error instanceof AuthConfigError)
      return invalidAuthOutput(error.message, error.kind === "invalid-service-account" ? "service_account" : undefined);
    if (error instanceof AxiError && error.code === "VALIDATION_ERROR") return invalidAuthOutput(error.message);
    throw error;
  }
}

export async function setupCommand(args: string[], providerOptions: ProviderOptions = {}): Promise<string> {
  const [first, ...rest] = args;
  const implicitSetup = !first || first.startsWith("-");
  const action = implicitSetup ? "setup" : first;
  const operands = implicitSetup ? args : rest;
  const parsed = parseArgs(operands, ["--quota-project"], []);
  const rawQuotaProject = parsed.flags.get("--quota-project");
  if (rawQuotaProject !== undefined && typeof rawQuotaProject !== "string")
    fail("--quota-project requires a project ID");
  const quotaProject = typeof rawQuotaProject === "string" ? rawQuotaProject : undefined;
  const positionals = parsed.positionals;

  if (action === "site") {
    if (quotaProject !== undefined) fail("setup site does not accept --quota-project");
    if (positionals.length !== 1) fail("usage: search-console-axi setup site <url>");
    const site = positionals[0] ?? fail("usage: search-console-axi setup site <url>");
    validateSite(site);
    const auth = await getAuthClient();
    const resolution = await resolveSite(auth, site);
    if (resolution.kind === "unavailable") return fail("No verified Search Console sites visible");
    saveDefaultSite(resolution.site);
    if (savedDefaultSite() !== resolution.site)
      throw configError(new Error("saved site does not match requested value"), "verify saved");
    return result({ site: resolution.site, status: "saved" });
  }
  if (action === "status") {
    if (positionals.length) fail("usage: search-console-axi setup status [--quota-project <project>]");
    return authStatus(quotaProject, providerOptions);
  }
  if (action === "uninstall") {
    if (positionals.length || quotaProject) fail("usage: search-console-axi setup uninstall");
    try {
      unlinkSync(configFile());
      const verified = readConfig();
      if (verified.serviceAccountPath || verified.quotaProjectId || verified.defaultSite)
        throw configError(new Error("saved registration remains after removal"), "verify removal of");
      return result({ auth: { status: "removed", config: "removed" } });
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT")
        return result({ auth: { status: "not configured", config: "already absent" } });
      throw error instanceof AxiError ? error : configError(error, "remove");
    }
  }
  if (action === "service-account") {
    const [path] = positionals;
    if (positionals.length !== 1 || !path)
      return fail("usage: search-console-axi setup service-account <key.json> [--quota-project <project>]");
    const key = readServiceAccount(path, "Service-account key file");
    const saved = {
      ...readConfig(),
      serviceAccountPath: resolve(path),
      ...(quotaProject ? { quotaProjectId: quotaProject } : {}),
    };
    saveConfig(saved);
    const verified = readConfig();
    if (verified.serviceAccountPath !== saved.serviceAccountPath || verified.quotaProjectId !== saved.quotaProjectId)
      throw configError(new Error("saved registration does not match requested values"), "verify saved");
    return result({ auth: { status: "configured", type: "service_account", account_email: key.client_email } });
  }
  if (action === "check") {
    if (positionals.length) fail("usage: search-console-axi setup check");
    const { ready, output } = await setupWithChecks({ ...providerOptions, ...(quotaProject ? { quotaProject } : {}) });
    if (!ready) process.exitCode = 1;
    return output;
  }
  if (action !== "setup")
    fail(`unknown setup action '${action}'; valid actions are setup, check, status, site, service-account, uninstall`);
  if (positionals.length) fail("usage: search-console-axi setup [--quota-project <project>]");
  if (quotaProject) {
    saveConfig({ ...readConfig(), quotaProjectId: quotaProject });
    if (readConfig().quotaProjectId !== quotaProject)
      throw configError(new Error("saved quota project does not match requested value"), "verify saved");
  }
  // Setup without `check` is the first-run guide, so unfinished setup is its normal answer, not a failure.
  return (await setupWithChecks({ ...providerOptions, ...(quotaProject ? { quotaProject } : {}) })).output;
}
