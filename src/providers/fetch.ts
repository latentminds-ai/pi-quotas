import { fetchAntigravityQuotas } from "./antigravity.js";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AuthStorage } from "@mariozechner/pi-coding-agent";
import type { QuotasErrorKind, QuotasResult, SupportedQuotaProvider } from "../types/quotas.js";
import {
  parseAnthropicUsage,
  parseCodexUsage,
  parseCursorUsage,
  parseGitHubCopilotUsage,
  parseKimiCodingUsage,
  parseMinimaxGlobalUsage,
  parseOllamaCloudUsage,
  parseOpenRouterUsage,
  parseSyntheticUsage,
  parseXaiUsage,
  parseZaiUsage,
  parseOpenCodeGoUsage,
} from "./providers.js";
import {
  resolveOpenCodeGoApiKeyFromEnv,
  resolveOpenCodeGoApiKeyFromFilesCached,
} from "./opencode-go-config.js";
import { queryOpenCodeGoQuota } from "./opencode-go.js";

const FETCH_TIMEOUT_MS = 15_000;
const COPILOT_VERSION = "0.35.0";
const EDITOR_VERSION = "vscode/1.107.0";

function isTimeoutReason(reason: unknown): boolean {
  return (
    (reason instanceof DOMException && reason.name === "TimeoutError") ||
    (reason instanceof Error && reason.name === "TimeoutError")
  );
}

async function providerAccessToken(
  authStorage: AuthStorage,
  provider: string,
): Promise<string | undefined> {
  return authStorage.getApiKey(provider);
}

/**
 * Detect a raw Anthropic API key. OAuth subscription tokens use the
 * `sk-ant-oat` prefix, while direct API keys use `sk-ant-api`.
 */
function isDirectAnthropicApiKey(token: string): boolean {
  return token.startsWith("sk-ant-api");
}

function codexAccountId(authStorage: AuthStorage): string | undefined {
  const credential = authStorage.get("openai-codex") as any;
  if (typeof credential?.accountId === "string") return credential.accountId;
  try {
    const authPath = join(homedir(), ".codex", "auth.json");
    const data = JSON.parse(readFileSync(authPath, "utf8")) as any;
    return data?.tokens?.account_id ?? data?.tokens?.accountId;
  } catch {
    return undefined;
  }
}

type FetchJsonResult =
  | { ok: true; data: any }
  | {
      ok: false;
      status?: number;
      retryAt?: number;
      message: string;
      kind: "timeout" | "cancelled" | "http" | "network";
    };

/**
 * Reduce a raw HTTP error body to a short, human-readable message.
 *
 * Many APIs return a JSON error object (e.g. Anthropic's
 * `{"error":{"type":"authentication_error","message":"..."}}` or a
 * bare `{"message":"..."}`). Surfacing the raw blob in the dashboard or
 * footer is ugly and confusing, so extract the inner message field when the
 * body parses as JSON; otherwise return the body unchanged.
 */
function cleanHttpErrorMessage(body: string): string {
  const trimmed = body.trim();
  if (!trimmed) return "";
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return trimmed;
  try {
    const parsed = JSON.parse(trimmed) as any;
    const message =
      parsed?.error?.message ??
      parsed?.message ??
      parsed?.error ??
      parsed?.detail ??
      parsed?.error_description;
    if (typeof message === "string" && message.trim()) return message.trim();
  } catch {
    // Not valid JSON — fall through to the raw body.
  }
  return trimmed;
}

function retryAfterTime(header: string | null | undefined): number | undefined {
  const value = header?.trim();
  if (!value) return undefined;
  const time = /^\d+$/.test(value)
    ? Date.now() + Number(value) * 1000
    : Date.parse(/^[A-Za-z]{3,9}[, ]/.test(value) ? value : "");
  return Number.isFinite(time) ? time : undefined;
}

async function fetchJson(
  url: string,
  init: RequestInit,
  signal?: AbortSignal,
): Promise<FetchJsonResult> {
  const signals: AbortSignal[] = [AbortSignal.timeout(FETCH_TIMEOUT_MS)];
  if (signal) signals.push(signal);
  const combined = AbortSignal.any(signals);

  try {
    const response = await fetch(url, { ...init, signal: combined });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      return {
        ok: false,
        status: response.status,
        retryAt: response.status === 429 ? retryAfterTime(response.headers?.get("retry-after")) : undefined,
        message: cleanHttpErrorMessage(body) || response.statusText || `HTTP ${response.status}`,
        kind: "http",
      };
    }
    return { ok: true, data: await response.json() };
  } catch (err: unknown) {
    const isAbort =
      combined.aborted ||
      (err instanceof DOMException && err.name === "AbortError");
    if (isAbort) {
      if (isTimeoutReason(combined.reason)) {
        return { ok: false, message: "Request timed out", kind: "timeout" };
      }
      return { ok: false, message: "Request cancelled", kind: "cancelled" };
    }
    const message = err instanceof Error ? err.message : "Unknown error";
    return { ok: false, message, kind: "network" };
  }
}

function success(
  provider: SupportedQuotaProvider,
  windows: ReturnType<typeof parseAnthropicUsage>,
): QuotasResult {
  return { success: true, data: { provider, windows } };
}

function failure(
  message: string,
  kind: QuotasErrorKind,
): QuotasResult {
  return { success: false, error: { message, kind } };
}

export async function fetchAnthropicQuotasWithToken(
  accessToken: string | undefined,
  signal?: AbortSignal,
): Promise<QuotasResult> {
  if (!accessToken) return failure("No Anthropic OAuth token found", "config");
  // The /api/oauth/usage endpoint requires OAuth subscription credentials.
  // A direct API key (e.g. `sk-ant-api03-...` registered via `pi /login`) is
  // not an OAuth token, so the call would always fail. Detect it up front and
  // return a silent "not applicable" result rather than a warning.
  if (isDirectAnthropicApiKey(accessToken)) {
    return failure(
      "Direct Anthropic API key — no subscription usage to report",
      "not_applicable",
    );
  }
  const result = await fetchJson(
    "https://api.anthropic.com/api/oauth/usage",
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "anthropic-beta": "oauth-2025-04-20",
        Accept: "application/json",
      },
    },
    signal,
  );
  if (!result.ok) {
    return { success: false, error: {
      message: result.message,
      kind: result.status === 429 ? "rate_limited" : result.kind,
      status: result.status,
      retryAt: result.retryAt,
    } };
  }
  return success("anthropic", parseAnthropicUsage(result.data));
}

export async function fetchCodexQuotasWithToken(
  accessToken: string | undefined,
  accountId: string | undefined,
  signal?: AbortSignal,
): Promise<QuotasResult> {
  if (!accessToken) return failure("No Codex access token found", "config");
  if (!accountId) return failure("No Codex account id found", "config");
  const result = await fetchJson(
    "https://chatgpt.com/backend-api/wham/usage",
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "ChatGPT-Account-Id": accountId,
        Accept: "application/json",
        Origin: "https://chatgpt.com",
        Referer: "https://chatgpt.com/",
        "User-Agent": "Mozilla/5.0",
      },
    },
    signal,
  );
  if (!result.ok) return failure(result.message, result.kind);
  return success("openai-codex", parseCodexUsage(result.data));
}

function copilotHeaders(authHeader: string): Record<string, string> {
  return {
    Accept: "application/json",
    Authorization: authHeader,
    "User-Agent": `GitHubCopilotChat/${COPILOT_VERSION}`,
    "Editor-Version": EDITOR_VERSION,
    "Editor-Plugin-Version": `copilot-chat/${COPILOT_VERSION}`,
    "Copilot-Integration-Id": "vscode-chat",
    "Content-Type": "application/json",
  };
}

/**
 * Try to get a token from `gh auth token` CLI as fallback when the Pi-stored
 * OAuth token is stale or the token exchange returns 401.
 */
function ghCliToken(domain: string): string | undefined {
  try {
    return (
      execFileSync("gh", ["auth", "token", "--hostname", domain], {
        timeout: 5000,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim() || undefined
    );
  } catch {
    return undefined;
  }
}

async function tryGitHubUserEndpoint(
  domain: string,
  authHeader: string,
  signal?: AbortSignal,
): Promise<FetchJsonResult> {
  return fetchJson(
    `https://api.${domain}/copilot_internal/user`,
    { headers: copilotHeaders(authHeader) },
    signal,
  );
}

// Pi stores the tenant hostname; older or manually configured credentials
// can include the scheme and trailing slash.
function copilotDomain(enterpriseUrl: unknown): string | undefined {
  if (enterpriseUrl === undefined) return "github.com";
  if (typeof enterpriseUrl !== "string") return undefined;
  return /^(?:https:\/\/)?(github\.com|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.ghe\.com)\/?$/i
    .exec(enterpriseUrl.trim())?.[1].toLowerCase();
}

async function fetchGitHubCopilotQuotasWithGitHubToken(
  domain: string,
  githubToken: string | undefined,
  signal?: AbortSignal,
): Promise<QuotasResult> {
  if (!githubToken)
    return failure("No GitHub Copilot OAuth token found", "config");

  const bearerUsage = await tryGitHubUserEndpoint(
    domain,
    `Bearer ${githubToken}`,
    signal,
  );
  if (bearerUsage.ok)
    return success("github-copilot", parseGitHubCopilotUsage(bearerUsage.data));

  const tokenUsage = await tryGitHubUserEndpoint(
    domain,
    `token ${githubToken}`,
    signal,
  );
  if (tokenUsage.ok)
    return success("github-copilot", parseGitHubCopilotUsage(tokenUsage.data));

  return failure(bearerUsage.message, bearerUsage.kind);
}

export async function fetchGitHubCopilotQuotasWithToken(
  accessToken: string | undefined,
  signal?: AbortSignal,
  domain = "github.com",
): Promise<QuotasResult> {
  if (!accessToken)
    return failure("No GitHub Copilot OAuth token found", "config");

  // 1) Try Copilot token exchange with stored Pi token
  const exchange = await fetchJson(
    `https://api.${domain}/copilot_internal/v2/token`,
    { headers: copilotHeaders(`Bearer ${accessToken}`) },
    signal,
  );

  if (exchange.ok && exchange.data?.token) {
    const usage = await tryGitHubUserEndpoint(
      domain,
      `Bearer ${exchange.data.token}`,
      signal,
    );
    if (usage.ok)
      return success("github-copilot", parseGitHubCopilotUsage(usage.data));
  }

  // 2) Try stored token directly
  const directUsage = await tryGitHubUserEndpoint(
    domain,
    `token ${accessToken}`,
    signal,
  );
  if (directUsage.ok)
    return success("github-copilot", parseGitHubCopilotUsage(directUsage.data));

  // 3) Fallback: gh CLI token
  const cliToken = ghCliToken(domain);
  if (cliToken && cliToken !== accessToken) {
    const cliUsage = await tryGitHubUserEndpoint(domain, `token ${cliToken}`, signal);
    if (cliUsage.ok)
      return success("github-copilot", parseGitHubCopilotUsage(cliUsage.data));
    return failure(cliUsage.message, cliUsage.kind);
  }

  return failure(directUsage.message, directUsage.kind);
}

export async function anthropicQuotaToken(authStorage: AuthStorage): Promise<string | undefined> {
  return process.env.PI_QUOTAS_ANTHROPIC_OAUTH_TOKEN?.trim()
    || providerAccessToken(authStorage, "anthropic");
}

export async function fetchAnthropicQuotas(
  authStorage: AuthStorage,
  signal?: AbortSignal,
): Promise<QuotasResult> {
  const accessToken = await anthropicQuotaToken(authStorage);
  return fetchAnthropicQuotasWithToken(accessToken, signal);
}

export async function fetchCodexQuotas(
  authStorage: AuthStorage,
  signal?: AbortSignal,
): Promise<QuotasResult> {
  return fetchCodexQuotasWithToken(
    await providerAccessToken(authStorage, "openai-codex"),
    codexAccountId(authStorage),
    signal,
  );
}

export async function fetchGitHubCopilotQuotas(
  authStorage: AuthStorage,
  signal?: AbortSignal,
): Promise<QuotasResult> {
  const credential = authStorage.get("github-copilot");
  const oauth = credential?.type === "oauth" ? credential : undefined;
  const domain = copilotDomain(oauth?.enterpriseUrl);
  if (!domain) return failure("Invalid GitHub Copilot enterpriseUrl (expected a GHE.com tenant)", "config");

  // Pi stores the GitHub OAuth token in refresh and the Copilot proxy token in access.
  const oauthResult = await fetchGitHubCopilotQuotasWithGitHubToken(
    domain,
    oauth?.refresh,
    signal,
  );
  if (
    oauthResult.success ||
    oauthResult.error.kind === "cancelled" ||
    oauthResult.error.kind === "timeout"
  ) {
    return oauthResult;
  }

  return fetchGitHubCopilotQuotasWithToken(
    await providerAccessToken(authStorage, "github-copilot"),
    signal,
    domain,
  );
}

export async function fetchOpenRouterQuotasWithToken(
  accessToken: string | undefined,
  signal?: AbortSignal,
): Promise<QuotasResult> {
  if (!accessToken) return failure("No OpenRouter API key found", "config");
  const result = await fetchJson(
    "https://openrouter.ai/api/v1/key",
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
      },
    },
    signal,
  );
  if (!result.ok) return failure(result.message, result.kind);
  return success("openrouter", parseOpenRouterUsage(result.data));
}

export async function fetchOpenRouterQuotas(
  authStorage: AuthStorage,
  signal?: AbortSignal,
): Promise<QuotasResult> {
  return fetchOpenRouterQuotasWithToken(
    await providerAccessToken(authStorage, "openrouter"),
    signal,
  );
}

export async function fetchSyntheticQuotas(
  authStorage: AuthStorage,
  signal?: AbortSignal,
): Promise<QuotasResult> {
  // Prefer the key stored via `pi /login` (auth.json); fall back to the
  // SYNTHETIC_API_KEY env var for setups that don't register credentials.
  const apiKey =
    (await providerAccessToken(authStorage, "synthetic")) ??
    process.env.SYNTHETIC_API_KEY;
  if (!apiKey)
    return failure(
      "No Synthetic API key found (run `pi /login synthetic` or set SYNTHETIC_API_KEY)",
      "config",
    );

  const result = await fetchJson(
    "https://api.synthetic.new/v2/quotas",
    {
      headers: { Authorization: `Bearer ${apiKey}` },
    },
    signal,
  );
  if (!result.ok) return failure(result.message, result.kind);
  return success("synthetic", parseSyntheticUsage(result.data));
}

export async function fetchOpenCodeGoQuotas(
  authStorage: AuthStorage,
  signal?: AbortSignal,
): Promise<QuotasResult> {
  // Prefer the key stored via `pi /login opencode-go` (auth.json), then the
  // OPENCODE_GO_API_KEY env var, then a config file / OpenCode CLI auth.json.
  let apiKey = await providerAccessToken(authStorage, "opencode-go");
  if (!apiKey) apiKey = resolveOpenCodeGoApiKeyFromEnv()?.apiKey;

  if (!apiKey) {
    const fileResult = await resolveOpenCodeGoApiKeyFromFilesCached();
    if (fileResult.state === "invalid") {
      return failure(
        `OpenCode Go config invalid (${fileResult.source}): ${fileResult.error}`,
        "config",
      );
    }
    if (fileResult.state === "configured") apiKey = fileResult.apiKey;
  }

  if (!apiKey) {
    return failure(
      "No OpenCode Go API key found. Run `pi /login opencode-go`," +
        " set OPENCODE_GO_API_KEY, or add an \"apiKey\" field to" +
        " ~/.config/opencode/opencode-quota/opencode-go.json",
      "config",
    );
  }

  const result = await queryOpenCodeGoQuota({ apiKey }, signal);
  if (!result.success) return failure(result.error, "http");
  return success("opencode-go", parseOpenCodeGoUsage(result));
}

export async function fetchKimiCodingQuotasWithToken(
  accessToken: string | undefined,
  signal?: AbortSignal,
): Promise<QuotasResult> {
  if (!accessToken)
    return failure("No Kimi Code access token found", "config");

  const result = await fetchJson(
    "https://api.kimi.com/coding/v1/usages",
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
      },
    },
    signal,
  );
  if (!result.ok) return failure(result.message, result.kind);
  return success("kimi-coding", parseKimiCodingUsage(result.data));
}

export async function fetchKimiCodingQuotas(
  authStorage: AuthStorage,
  signal?: AbortSignal,
): Promise<QuotasResult> {
  return fetchKimiCodingQuotasWithToken(
    await providerAccessToken(authStorage, "kimi-coding"),
    signal,
  );
}

export async function fetchZaiQuotasWithToken(
  apiKey: string | undefined,
  signal?: AbortSignal,
): Promise<QuotasResult> {
  if (!apiKey) return failure("No Z.ai API key found", "config");
  const result = await fetchJson(
    "https://api.z.ai/api/monitor/usage/quota/limit",
    {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
      },
    },
    signal,
  );
  if (!result.ok) return failure(result.message, result.kind);
  return success("zai", parseZaiUsage(result.data));
}

export async function fetchZaiQuotas(
  authStorage: AuthStorage,
  signal?: AbortSignal,
): Promise<QuotasResult> {
  return fetchZaiQuotasWithToken(await providerAccessToken(authStorage, "zai"), signal);
}

export async function fetchOllamaCloudQuotasWithToken(
  apiKey: string | undefined,
  signal?: AbortSignal,
): Promise<QuotasResult> {
  if (!apiKey) return failure("No Ollama Cloud API key found", "config");
  const result = await fetchJson(
    "https://ollama.com/api/usage",
    {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
      },
    },
    signal,
  );
  if (!result.ok) return failure(result.message, result.kind);
  return success("ollama-cloud", parseOllamaCloudUsage(result.data));
}

export async function fetchOllamaCloudQuotas(
  authStorage: AuthStorage,
  signal?: AbortSignal,
): Promise<QuotasResult> {
  const apiKey =
    (await providerAccessToken(authStorage, "ollama-cloud")) ??
    process.env.OLLAMA_API_KEY;
  return fetchOllamaCloudQuotasWithToken(apiKey, signal);
}

export async function fetchXaiQuotasWithToken(
  accessToken: string | undefined,
  signal?: AbortSignal,
): Promise<QuotasResult> {
  if (!accessToken) return failure("No xAI OAuth token found", "config");

  const result = await fetchJson(
    "https://cli-chat-proxy.grok.com/v1/billing?format=credits",
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "X-XAI-Token-Auth": "xai-grok-cli",
        Accept: "application/json",
      },
    },
    signal,
  );
  if (!result.ok) return failure(result.message, result.kind);
  return success("xai", parseXaiUsage(result.data));
}

export async function fetchXaiQuotas(
  authStorage: AuthStorage,
  signal?: AbortSignal,
): Promise<QuotasResult> {
  return fetchXaiQuotasWithToken(
    await providerAccessToken(authStorage, "xai"),
    signal,
  );
}

const CURSOR_KEY_SETUP =
  "Set CURSOR_API_KEY to a Cursor SDK API key, or install npm:pi-cursor-sdk and use /login → Use an API key → Cursor.";

export async function fetchCursorQuotasWithToken(
  apiKey: string | undefined,
  signal?: AbortSignal,
): Promise<QuotasResult> {
  if (!apiKey) return failure(CURSOR_KEY_SETUP, "config");

  // pi-cursor-sdk authenticates with a Cursor SDK API key. Exchange it using
  // the same endpoint as @cursor/sdk before calling the dashboard RPC, which
  // requires a short-lived access token rather than the original API key.
  const exchange = await fetchJson(
    "https://api2.cursor.sh/auth/exchange_user_api_key",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    },
    signal,
  );
  if (!exchange.ok) {
    if (exchange.status === 401) {
      return failure(
        "Cursor rejected the SDK API key. Update the key in pi-cursor-sdk with /login or check CURSOR_API_KEY.",
        "config",
      );
    }
    return failure(exchange.message, exchange.kind);
  }

  const accessToken = exchange.data?.accessToken;
  if (typeof accessToken !== "string" || !accessToken) {
    return failure("Cursor API key exchange returned no access token", "http");
  }

  const result = await fetchJson(
    "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
      },
      body: "{}",
    },
    signal,
  );
  if (!result.ok) return failure(result.message, result.kind);
  if (result.data?.enabled === false) {
    return failure("No active Cursor subscription", "not_applicable");
  }
  const windows = parseCursorUsage(result.data);
  if (windows.length === 0) {
    return failure("Cursor response contained no supported quota windows", "http");
  }
  return success("cursor", windows);
}

export async function fetchCursorQuotas(
  authStorage: AuthStorage,
  signal?: AbortSignal,
): Promise<QuotasResult> {
  const apiKey =
    (await providerAccessToken(authStorage, "cursor")) ??
    process.env.CURSOR_API_KEY;
  return fetchCursorQuotasWithToken(apiKey, signal);
}

export async function fetchMinimaxGlobalQuotasWithToken(
  apiKey: string | undefined,
  signal?: AbortSignal,
): Promise<QuotasResult> {
  if (!apiKey) {
    return failure(
      "No MiniMax Coding Plan key found (set MINIMAX_CODING_API_KEY)",
      "config",
    );
  }

  const init = {
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
  };
  let result = await fetchJson("https://www.minimax.io/v1/token_plan/remains", init, signal);
  if (!result.ok && (result.status === 404 || result.status === 405)) {
    // MiniMax's Global CLI serves the same endpoint on the API host.
    result = await fetchJson("https://api.minimax.io/v1/token_plan/remains", init, signal);
  }
  if (!result.ok) return failure(result.message, result.kind);

  const base = result.data?.data?.base_resp ?? result.data?.base_resp;
  if (Number(base?.status_code ?? 0) !== 0) {
    return failure(base.status_msg || "MiniMax rejected the quota request", "http");
  }
  if (!Array.isArray(result.data?.data?.model_remains ?? result.data?.model_remains)) {
    return failure("MiniMax response is missing model_remains", "http");
  }
  return success("minimax-global", parseMinimaxGlobalUsage(result.data));
}

export async function fetchMinimaxGlobalQuotas(
  authStorage: AuthStorage,
  signal?: AbortSignal,
): Promise<QuotasResult> {
  const apiKey =
    (await providerAccessToken(authStorage, "minimax-global")) ??
    process.env.MINIMAX_CODING_API_KEY ??
    (await providerAccessToken(authStorage, "minimax")) ??
    process.env.MINIMAX_API_KEY;
  return fetchMinimaxGlobalQuotasWithToken(apiKey, signal);
}

export const PROVIDER_FETCHERS = {
  "google-antigravity": fetchAntigravityQuotas,
  anthropic: fetchAnthropicQuotas,
  "openai-codex": fetchCodexQuotas,
  "github-copilot": fetchGitHubCopilotQuotas,
  openrouter: fetchOpenRouterQuotas,
  synthetic: fetchSyntheticQuotas,
  xai: fetchXaiQuotas,
  zai: fetchZaiQuotas,
  "opencode-go": fetchOpenCodeGoQuotas,
  "kimi-coding": fetchKimiCodingQuotas,
  "ollama-cloud": fetchOllamaCloudQuotas,
  cursor: fetchCursorQuotas,
  "minimax-global": fetchMinimaxGlobalQuotas,
} as const;
