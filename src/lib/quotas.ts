import type { AuthStorage } from "@mariozechner/pi-coding-agent";
import { createHash } from "node:crypto";
import { anthropicQuotaToken, fetchAnthropicQuotasWithToken, PROVIDER_FETCHERS } from "../providers/fetch.js";
import type { QuotasResult, SupportedQuotaProvider } from "../types/quotas.js";

export const SUPPORTED_PROVIDERS: SupportedQuotaProvider[] = [
  "google-antigravity",
  "anthropic",
  "openai-codex",
  "github-copilot",
  "openrouter",
  "synthetic",
  "xai",
  "zai",
  "opencode-go",
  "kimi-coding",
  "ollama-cloud",
  "minimax-global",
  "cursor",
];

export const PROVIDER_LABELS: Record<SupportedQuotaProvider, string> = {
  "google-antigravity": "Antigravity CLI",
  anthropic: "Anthropic",
  "openai-codex": "OpenAI Codex",
  "github-copilot": "GitHub Copilot",
  openrouter: "OpenRouter",
  synthetic: "Synthetic",
  xai: "Grok",
  zai: "Z.ai",
  "opencode-go": "OpenCode Go",
  "kimi-coding": "Kimi Code",
  "ollama-cloud": "Ollama Cloud",
  "minimax-global": "MiniMax Global",
  cursor: "Cursor",
};

const PROVIDER_TTLS_MS: Record<SupportedQuotaProvider, number> = {
  "google-antigravity": 60_000,
  anthropic: 5 * 60_000,
  "openai-codex": 60_000,
  "github-copilot": 5 * 60_000,
  openrouter: 60_000,
  synthetic: 60_000,
  xai: 60_000,
  zai: 60_000,
  "opencode-go": 60_000,
  "kimi-coding": 60_000,
  "ollama-cloud": 60_000,
  "minimax-global": 60_000,
  cursor: 60_000,
};

type CacheEntry = {
  result?: QuotasResult;
  nextFetchAt: number;
  snapshot?: { result: QuotasResult; expiresAt: number };
  inFlight?: Promise<QuotasResult>;
};

const ANTHROPIC_MAX_SNAPSHOT_AGE_MS = 15 * 60_000;
const cache = new Map<SupportedQuotaProvider, CacheEntry>();
let anthropicCache = new Map<string, CacheEntry>();

/**
 * Convert an unexpected throw from a provider fetcher into a failure result.
 *
 * The most common cause is pi's auth layer throwing a ModelsError when an
 * OAuth token refresh fails (e.g. an expired Anthropic refresh token). If we
 * let that rejection escape, it surfaces as an uncaughtException and crashes
 * pi, so it must be contained here.
 */
function toFailureResult(
  provider: SupportedQuotaProvider,
  err: unknown,
): QuotasResult {
  const message = err instanceof Error ? err.message : String(err);
  const isOAuthError =
    (err as { code?: string } | null)?.code === "oauth" ||
    /oauth|refresh token|token refresh/i.test(message);
  if (isOAuthError) {
    return {
      success: false,
      error: {
        message: `${PROVIDER_LABELS[provider]} OAuth token refresh failed — re-authenticate with /login`,
        kind: "config",
      },
    };
  }
  return {
    success: false,
    error: {
      message: message.split("\n")[0].slice(0, 200) || "Unknown error",
      kind: "network",
    },
  };
}

export function isSupportedProvider(
  provider: string | undefined,
): provider is SupportedQuotaProvider {
  return SUPPORTED_PROVIDERS.includes(provider as SupportedQuotaProvider);
}

/** Pi uses minimax for Global and a separate minimax-cn provider for China. */
export function resolveQuotaProvider(
  provider: string | undefined,
): SupportedQuotaProvider | undefined {
  if (provider === "minimax") return "minimax-global";
  if (provider === "antigravity") return "google-antigravity";
  return isSupportedProvider(provider) ? provider : undefined;
}

export function clearQuotaCache(provider?: SupportedQuotaProvider): void {
  if (!provider || provider === "anthropic") anthropicCache = new Map();
  if (provider) cache.delete(provider);
  else cache.clear();
}

export async function fetchProviderQuotas(
  authStorage: AuthStorage,
  provider: SupportedQuotaProvider,
  options?: { force?: boolean; signal?: AbortSignal },
): Promise<QuotasResult> {
  let entry: CacheEntry;
  let fetchQuotas: () => Promise<QuotasResult>;
  const ttl = PROVIDER_TTLS_MS[provider];
  if (provider === "anthropic") {
    const accounts = anthropicCache;
    let token: string | undefined;
    try {
      token = await anthropicQuotaToken(authStorage);
    } catch (error) {
      return toFailureResult(provider, error);
    }
    if (!token) return fetchAnthropicQuotasWithToken(undefined);
    const now = Date.now();
    for (const [key, account] of accounts) {
      if (!account.inFlight && account.nextFetchAt <= now && (account.snapshot?.expiresAt ?? 0) <= now) {
        accounts.delete(key);
      }
    }
    const key = createHash("sha256").update(token).digest("hex");
    entry = accounts.get(key) ?? { nextFetchAt: 0 };
    accounts.set(key, entry);
    fetchQuotas = () => fetchAnthropicQuotasWithToken(token, options?.signal);
  } else {
    entry = cache.get(provider) ?? { nextFetchAt: 0 };
    cache.set(provider, entry);
    fetchQuotas = () => PROVIDER_FETCHERS[provider](authStorage, options?.signal);
  }

  function visibleResult(result: QuotasResult): QuotasResult {
    if (!result.success && entry.snapshot && Date.now() < entry.snapshot.expiresAt) {
      return entry.snapshot.result;
    }
    return result;
  }

  if (entry.inFlight) return entry.inFlight;
  const limited = entry.result?.success === false && entry.result.error.kind === "rate_limited";
  if (entry.result && Date.now() < entry.nextFetchAt && (limited || !options?.force)) {
    return visibleResult(entry.result);
  }

  entry.inFlight = fetchQuotas()
    .catch((err: unknown) => toFailureResult(provider, err))
    .then(result => {
      const now = Date.now();
      entry.result = result;
      entry.nextFetchAt = now + ttl;
      if (provider === "anthropic") {
        if (result.success) {
          entry.snapshot = { result, expiresAt: now + ANTHROPIC_MAX_SNAPSHOT_AGE_MS };
        } else {
          const { kind, retryAt, status } = result.error;
          if (kind === "rate_limited") {
            entry.nextFetchAt = retryAt ?? now + ttl;
          } else if (kind !== "timeout" && kind !== "network" && !(status && status >= 500)) {
            delete entry.snapshot;
          }
          if (kind === "cancelled") entry.nextFetchAt = now;
        }
      }
      return visibleResult(result);
    })
    .finally(() => { delete entry.inFlight; });
  return entry.inFlight;
}

export async function fetchAllProviderQuotas(
  authStorage: AuthStorage,
  options?: { force?: boolean; signal?: AbortSignal },
): Promise<Array<{ provider: SupportedQuotaProvider; result: QuotasResult }>> {
  return Promise.all(
    SUPPORTED_PROVIDERS.map(async (provider) => ({
      provider,
      result: await fetchProviderQuotas(authStorage, provider, options),
    })),
  );
}

export function formatResetTime(renewsAt: string): string {
  const date = new Date(renewsAt);
  const now = new Date();
  const diffMs = date.getTime() - now.getTime();

  if (diffMs <= 0) return "soon";

  const diffHours = Math.ceil(diffMs / (1000 * 60 * 60));
  const diffDays = Math.ceil(diffMs / (1000 * 60 * 60 * 24));

  if (diffHours < 24) return `in ${diffHours}h`;
  if (diffDays < 7) return `in ${diffDays}d`;
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}
