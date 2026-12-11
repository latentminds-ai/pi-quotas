import { AuthStorage } from "@mariozechner/pi-coding-agent";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fetchAnthropicQuotas,
  fetchAnthropicQuotasWithToken,
  fetchCodexQuotasWithToken,
  fetchCursorQuotas,
  fetchCursorQuotasWithToken,
  fetchGitHubCopilotQuotas,
  fetchGitHubCopilotQuotasWithToken,
  fetchKimiCodingQuotasWithToken,
  fetchMinimaxGlobalQuotasWithToken,
  fetchOllamaCloudQuotasWithToken,
  fetchOpenCodeGoQuotas,
  fetchOpenRouterQuotasWithToken,
  fetchSyntheticQuotas,
  fetchXaiQuotas,
  fetchXaiQuotasWithToken,
} from "./fetch.js";
import { resetOpenCodeGoApiKeyCache } from "./opencode-go-config.js";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe("fetchMinimaxGlobalQuotasWithToken", () => {
  const quotaResponse = {
    base_resp: { status_code: 0 },
    model_remains: [{
      model_name: "general", current_interval_remaining_percent: 25, current_weekly_remaining_percent: 80,
    }],
  };

  it("uses the documented Global token-plan endpoint with a bearer key", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(Response.json(quotaResponse));
    const result = await fetchMinimaxGlobalQuotasWithToken("sk-cp-test");
    expect(result).toMatchObject({
      success: true, data: { provider: "minimax-global", windows: [{ usedPercent: 75 }, { usedPercent: 20 }] },
    });
    expect(globalThis.fetch).toHaveBeenCalledExactlyOnceWith(
      "https://www.minimax.io/v1/token_plan/remains",
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer sk-cp-test" }) }),
    );
  });

  it("uses the Global CLI endpoint if the documented route is missing", async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json(quotaResponse));
    const result = await fetchMinimaxGlobalQuotasWithToken("sk-cp-test");
    expect(result.success).toBe(true);
    expect(globalThis.fetch).toHaveBeenNthCalledWith(2, "https://api.minimax.io/v1/token_plan/remains", expect.anything());
  });

  it("preserves the API error without retrying rejected credentials", async () => {
    globalThis.fetch = vi.fn().mockImplementation(async () => Response.json({
      base_resp: { status_code: 1004, status_msg: "invalid key" },
    }));
    const result = await fetchMinimaxGlobalQuotasWithToken("sk-cp-test");
    expect(result).toMatchObject({ success: false, error: { message: "invalid key", kind: "http" } });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it("returns empty windows for a valid media-only response", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(Response.json({
      model_remains: [{ model_name: "video", current_interval_remaining_percent: 0 }],
    }));
    expect(await fetchMinimaxGlobalQuotasWithToken("sk-cp-test")).toMatchObject({
      success: true, data: { windows: [] },
    });
  });

  it("reports a successful HTTP response with no model list as malformed", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(Response.json({ base_resp: { status_code: 0 } }));
    expect(await fetchMinimaxGlobalQuotasWithToken("sk-cp-test")).toMatchObject({
      success: false, error: { kind: "http", message: expect.stringContaining("model_remains") },
    });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it("returns config error when the Coding Plan key is missing", async () => {
    const result = await fetchMinimaxGlobalQuotasWithToken(undefined);
    expect(result).toMatchObject({ success: false, error: { kind: "config" } });
  });
});

describe("fetchCursorQuotasWithToken", () => {
  it("exchanges the SDK key, posts to Cursor's Connect endpoint, and parses usage", async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        accessToken: "cursor-access-token",
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        enabled: true,
        billingCycleStart: 1769904000000,
        billingCycleEnd: 1772323200000,
        planUsage: { limit: 40000, remaining: 32000, totalPercentUsed: 20 },
      }), { status: 200 })) as any;

    const result = await fetchCursorQuotasWithToken("cursor-sdk-key");
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.provider).toBe("cursor");
      expect(result.data.windows[0]).toMatchObject({ label: "Plan", usedPercent: 20 });
    }
    expect(globalThis.fetch).toHaveBeenNthCalledWith(
      1,
      "https://api2.cursor.sh/auth/exchange_user_api_key",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer cursor-sdk-key" }),
      }),
    );
    expect(globalThis.fetch).toHaveBeenNthCalledWith(
      2,
      "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage",
      expect.objectContaining({
        method: "POST",
        body: "{}",
        headers: expect.objectContaining({
          Authorization: "Bearer cursor-access-token",
          "Connect-Protocol-Version": "1",
          "Content-Type": "application/json",
        }),
      }),
    );
  });

  it.each([
    ["stored-key", "stored-key"],
    [undefined, "env-key"],
  ])("resolves the Pi credential or CURSOR_API_KEY", async (storedKey, expectedKey) => {
    vi.stubEnv("CURSOR_API_KEY", "env-key");
    try {
      const authStorage = AuthStorage.inMemory();
      if (storedKey) authStorage.set("cursor", { type: "api_key", key: storedKey });
      const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 401 }));
      globalThis.fetch = fetch;
      await fetchCursorQuotas(authStorage);
      expect(fetch).toHaveBeenCalledExactlyOnceWith(
        "https://api2.cursor.sh/auth/exchange_user_api_key",
        expect.objectContaining({
          headers: expect.objectContaining({ Authorization: `Bearer ${expectedKey}` }),
        }),
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("explains how to configure an SDK key when no key is available", async () => {
    const result = await fetchCursorQuotasWithToken(undefined);
    expect(result).toMatchObject({
      success: false,
      error: {
        kind: "config",
        message: expect.stringContaining("Set CURSOR_API_KEY"),
      },
    });
  });

  it("returns a clear config error when the Cursor SDK key is rejected", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      error: { code: "unauthenticated", message: "Error" },
    }), { status: 401 })) as any;

    const result = await fetchCursorQuotasWithToken("invalid-token");
    expect(result).toMatchObject({
      success: false,
      error: {
        kind: "config",
        message: expect.stringContaining("pi-cursor-sdk"),
      },
    });
  });
});

describe("fetchAnthropicQuotasWithToken", () => {
  it("returns config error when token missing", async () => {
    const result = await fetchAnthropicQuotasWithToken(undefined);
    expect(result).toMatchObject({
      success: false,
      error: { kind: "config" },
    });
  });

  it("skips the OAuth usage call for a direct API key and returns not_applicable", async () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as any;

    const result = await fetchAnthropicQuotasWithToken("sk-ant-api03-direct-key");

    expect(result).toMatchObject({
      success: false,
      error: { kind: "not_applicable" },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("accepts OAuth tokens and parses quota windows", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          five_hour: { utilization: 21, resets_at: "2026-04-22T18:30:00Z" },
          seven_day: { utilization: 9, resets_at: "2026-04-25T08:30:00Z" },
        }),
        { status: 200 },
      ),
    ) as any;

    const result = await fetchAnthropicQuotasWithToken("sk-ant-oat01-oauth-token");
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.provider).toBe("anthropic");
      expect(result.data.windows).toHaveLength(2);
    }
  });
});

describe("Anthropic quota credentials", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("uses a quota-only OAuth token alongside a Pi inference key", async () => {
    vi.stubEnv("PI_QUOTAS_ANTHROPIC_OAUTH_TOKEN", "sk-ant-oat01-quota-only");
    const auth = AuthStorage.inMemory({ anthropic: { type: "api_key", key: "sk-ant-api03-inference" } });
    const resolveInferenceKey = vi.spyOn(auth, "getApiKey");
    const fetch = vi.fn().mockResolvedValue(Response.json({ five_hour: { utilization: 21 } }));
    globalThis.fetch = fetch;

    expect((await fetchAnthropicQuotas(auth)).success).toBe(true);
    expect(resolveInferenceKey).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledWith("https://api.anthropic.com/api/oauth/usage",
      expect.objectContaining({ headers: expect.objectContaining({
        Authorization: "Bearer sk-ant-oat01-quota-only",
      }) }));
  });

  it("keeps direct API keys inapplicable when the override is blank", async () => {
    vi.stubEnv("PI_QUOTAS_ANTHROPIC_OAUTH_TOKEN", " ");
    const auth = AuthStorage.inMemory({ anthropic: { type: "api_key", key: "sk-ant-api03-inference" } });
    globalThis.fetch = vi.fn();
    expect(await fetchAnthropicQuotas(auth)).toMatchObject({ error: { kind: "not_applicable" } });
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});

describe("fetchCodexQuotasWithToken", () => {
  it("returns config error when account id missing", async () => {
    const result = await fetchCodexQuotasWithToken("token", undefined);
    expect(result).toMatchObject({
      success: false,
      error: { kind: "config" },
    });
  });

  it("fetches and parses codex windows", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          rate_limit: {
            primary_window: {
              used_percent: 44,
              reset_at: 1776880800,
              limit_window_seconds: 18000,
            },
            secondary_window: {
              used_percent: 12,
              reset_at: 1777485600,
              limit_window_seconds: 604800,
            },
          },
        }),
        { status: 200 },
      ),
    ) as any;

    const result = await fetchCodexQuotasWithToken("token", "acct_123");
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.provider).toBe("openai-codex");
      expect(result.data.windows).toHaveLength(2);
    }
  });
});

describe("fetchGitHubCopilotQuotasWithToken", () => {
  it("exchanges token then fetches usage on happy path", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ token: "copilot-token" }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            quota_reset_date: "2026-05-01T00:00:00Z",
            quota_snapshots: {
              premium_interactions: {
                entitlement: 300,
                remaining: 240,
                percent_remaining: 80,
              },
            },
          }),
          { status: 200 },
        ),
      ) as any;

    const result = await fetchGitHubCopilotQuotasWithToken("gh-token");
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.provider).toBe("github-copilot");
      expect(result.data.windows).toHaveLength(1);
    }
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  });

  it("falls back to direct token when exchange returns 401", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            quota_reset_date: "2026-05-01T00:00:00Z",
            quota_snapshots: {
              premium_interactions: { entitlement: 300, remaining: 293 },
            },
          }),
          { status: 200 },
        ),
      ) as any;

    const result = await fetchGitHubCopilotQuotasWithToken("gh-token");
    expect(result.success).toBe(true);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  });

  it.each(["acme.ghe.com", "https://acme.ghe.com/"])(
    "keeps Copilot quota requests and token exchange on %s",
    async (enterpriseUrl) => {
      const auth = AuthStorage.inMemory({
        "github-copilot": {
          type: "oauth", enterpriseUrl, refresh: "oauth-token", access: "proxy-token",
          expires: Date.now() + 60_000,
        },
      });
      vi.spyOn(auth, "getApiKey").mockResolvedValue("proxy-token");
      const fetch = vi.fn()
        .mockResolvedValueOnce(Response.json({}, { status: 401 }))
        .mockResolvedValueOnce(Response.json({}, { status: 401 }))
        .mockResolvedValueOnce(Response.json({ token: "exchanged" }))
        .mockResolvedValueOnce(Response.json({ quota_snapshots: {} }));
      globalThis.fetch = fetch;

      expect((await fetchGitHubCopilotQuotas(auth)).success).toBe(true);
      const api = "https://api.acme.ghe.com/copilot_internal";
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([
        `${api}/user`, `${api}/user`, `${api}/v2/token`, `${api}/user`,
      ]);
    },
  );

  it("uses the stored GitHub OAuth refresh token for Pi 0.74 Copilot quota checks", async () => {
    const auth = AuthStorage.inMemory({
      "github-copilot": {
        type: "oauth",
        refresh: "ghu-refresh-token",
        access: "tid=abc;proxy-ep=proxy.individual.githubcopilot.com;exp=1778611280",
        expires: Date.now() + 60_000,
      },
    });

    globalThis.fetch = vi.fn(async (_url, init) => {
      const authorization = new Headers(init?.headers).get("authorization");
      if (authorization === "Bearer ghu-refresh-token") {
        return new Response(
          JSON.stringify({
            quota_reset_date: "2026-05-01T00:00:00Z",
            quota_snapshots: {
              premium_interactions: { entitlement: 300, remaining: 210 },
            },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 });
    }) as any;

    const result = await fetchGitHubCopilotQuotas(auth);

    expect(result.success).toBe(true);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(globalThis.fetch).toHaveBeenCalledWith(
      "https://api.github.com/copilot_internal/user",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer ghu-refresh-token" }),
      }),
    );
  });
});

describe("fetchKimiCodingQuotasWithToken", () => {
  it("returns config error when token missing", async () => {
    const result = await fetchKimiCodingQuotasWithToken(undefined);
    expect(result).toMatchObject({
      success: false,
      error: { kind: "config" },
    });
  });

  it("fetches and parses Kimi Code subscription windows", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          usage: {
            limit: "100",
            used: "20",
            remaining: "80",
            resetTime: "2026-08-10T10:01:47.875212Z",
          },
          limits: [
            {
              window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
              detail: {
                limit: "100",
                used: "45",
                resetTime: "2026-08-03T15:01:47.875212Z",
              },
            },
          ],
        }),
        { status: 200 },
      ),
    ) as any;

    const result = await fetchKimiCodingQuotasWithToken("kimi-token");

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.provider).toBe("kimi-coding");
      expect(result.data.windows).toHaveLength(2);
    }
    expect(globalThis.fetch).toHaveBeenCalledWith(
      "https://api.kimi.com/coding/v1/usages",
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: "Bearer kimi-token",
        }),
      }),
    );
  });
});

describe("fetchOpenRouterQuotasWithToken", () => {
  it("returns config error when token missing", async () => {
    const result = await fetchOpenRouterQuotasWithToken(undefined);
    expect(result).toMatchObject({
      success: false,
      error: { kind: "config" },
    });
  });

  it("fetches and parses OpenRouter key info with budget", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            label: "Test Key",
            limit: 50,
            limit_remaining: 35,
            limit_reset: "monthly",
            usage: 15,
            usage_daily: 2.5,
            usage_weekly: 12,
            usage_monthly: 15,
            byok_usage: 0,
            byok_usage_daily: 0,
            byok_usage_weekly: 0,
            byok_usage_monthly: 0,
            is_free_tier: false,
          },
        }),
        { status: 200 },
      ),
    ) as any;

    const result = await fetchOpenRouterQuotasWithToken("sk-or-test");
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.provider).toBe("openrouter");
      expect(result.data.windows).toHaveLength(4);
      expect(result.data.windows[0]).toMatchObject({
        label: "Monthly Budget",
        usedValue: 15,
        limitValue: 50,
      });
    }
  });

  it("handles HTTP error", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response("Unauthorized", { status: 401 }),
    ) as any;

    const result = await fetchOpenRouterQuotasWithToken("bad-key");
    expect(result).toMatchObject({
      success: false,
      error: { kind: "http" },
    });
  });

  it("extracts a clean message from a JSON error body instead of raw JSON", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: { type: "authentication_error", message: "invalid x-api-key" },
        }),
        { status: 401 },
      ),
    ) as any;

    const result = await fetchOpenRouterQuotasWithToken("bad-key");
    expect(result).toMatchObject({ success: false, error: { kind: "http" } });
    if (!result.success) {
      expect(result.error.message).toBe("invalid x-api-key");
      expect(result.error.message).not.toContain("{");
    }
  });
});

describe("fetchSyntheticQuotas", () => {
  const authStorageWithKey = (key: string | undefined) =>
    ({
      getApiKey: vi.fn().mockResolvedValue(key),
    }) as unknown as AuthStorage;

  const quotasResponse = () =>
    new Response(
      JSON.stringify({
        weeklyTokenLimit: {
          nextRegenAt: "2026-01-08T00:00:00.000Z",
          percentRemaining: 90,
          maxCredits: "$24.00",
          remainingCredits: "$21.60",
          nextRegenCredits: "$0.48",
        },
        rollingFiveHourLimit: {
          nextTickAt: "2026-01-01T01:00:00.000Z",
          tickPercent: 0.05,
          remaining: 490,
          max: 500,
          limited: false,
        },
      }),
      { status: 200 },
    );

  afterEach(() => {
    delete process.env.SYNTHETIC_API_KEY;
  });

  it("prefers the auth.json key over SYNTHETIC_API_KEY", async () => {
    process.env.SYNTHETIC_API_KEY = "env-key";
    const fetchSpy = vi.fn().mockResolvedValue(quotasResponse());
    globalThis.fetch = fetchSpy as any;

    const result = await fetchSyntheticQuotas(authStorageWithKey("syn_stored"));
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.provider).toBe("synthetic");
      expect(result.data.windows.length).toBeGreaterThan(0);
    }
    const [, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>).Authorization).toBe(
      "Bearer syn_stored",
    );
  });

  it("falls back to SYNTHETIC_API_KEY when no stored credential exists", async () => {
    process.env.SYNTHETIC_API_KEY = "env-key";
    const fetchSpy = vi.fn().mockResolvedValue(quotasResponse());
    globalThis.fetch = fetchSpy as any;

    const result = await fetchSyntheticQuotas(authStorageWithKey(undefined));
    expect(result.success).toBe(true);
    const [, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>).Authorization).toBe(
      "Bearer env-key",
    );
  });

  it("returns config error when neither auth.json nor env var provides a key", async () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as any;

    const result = await fetchSyntheticQuotas(authStorageWithKey(undefined));
    expect(result).toMatchObject({
      success: false,
      error: { kind: "config" },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("fetchOllamaCloudQuotasWithToken", () => {
  it("returns config error when token missing", async () => {
    const result = await fetchOllamaCloudQuotasWithToken(undefined);
    expect(result).toMatchObject({
      success: false,
      error: { kind: "config" },
    });
  });

  it("fetches and parses Ollama Cloud usage", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          limits: {
            session: { usage: 0.34, models: [] },
            weekly: { usage: 0.45, models: [] },
          },
        }),
        { status: 200 },
      ),
    ) as any;

    const result = await fetchOllamaCloudQuotasWithToken("ollama-key");
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.provider).toBe("ollama-cloud");
      expect(result.data.windows).toHaveLength(2);
    }
    expect(globalThis.fetch).toHaveBeenCalledWith(
      "https://ollama.com/api/usage",
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: "Bearer ollama-key",
        }),
      }),
    );
  });
});

describe("fetchXaiQuotasWithToken", () => {
  it("returns config error when token missing", async () => {
    const result = await fetchXaiQuotasWithToken(undefined);
    expect(result).toMatchObject({
      success: false,
      error: { kind: "config" },
    });
  });

  it("fetches and parses Grok subscription quotas", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          config: {
            currentPeriod: {
              type: "USAGE_PERIOD_TYPE_WEEKLY",
              start: "2026-08-25T17:13:55Z",
              end: "2026-09-01T17:13:55Z",
            },
            creditUsagePercent: 17,
            productUsage: [{ product: "GrokBuild", usagePercent: 10 }],
          },
        }),
        { status: 200 },
      ),
    ) as any;

    const result = await fetchXaiQuotasWithToken("xai-token");

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.provider).toBe("xai");
      expect(result.data.windows).toHaveLength(2);
    }
    expect(globalThis.fetch).toHaveBeenCalledWith(
      "https://cli-chat-proxy.grok.com/v1/billing?format=credits",
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: "Bearer xai-token",
          "X-XAI-Token-Auth": "xai-grok-cli",
        }),
      }),
    );
  });

  it("resolves the native xAI credential from Pi auth storage", async () => {
    const getApiKey = vi.fn(async (provider: string) =>
      provider === "xai" ? "xai-access-token" : undefined,
    );
    const auth = { getApiKey } as unknown as AuthStorage;
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          config: {
            currentPeriod: {
              type: "USAGE_PERIOD_TYPE_WEEKLY",
              start: "2026-09-01T17:13:55Z",
              end: "2026-09-08T17:13:55Z",
            },
          },
        }),
        { status: 200 },
      ),
    ) as any;

    const result = await fetchXaiQuotas(auth);

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.windows).toHaveLength(1);
      expect(result.data.windows[0].usedPercent).toBe(0);
    }
    expect(getApiKey).toHaveBeenCalledOnce();
    expect(getApiKey).toHaveBeenCalledWith("xai");
  });

  it("reports Grok billing HTTP failures", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ message: "token rejected" }), {
        status: 401,
      }),
    ) as any;

    const result = await fetchXaiQuotasWithToken("bad-token");

    expect(result).toMatchObject({
      success: false,
      error: { kind: "http", message: "token rejected" },
    });
  });
});

describe("fetchOpenCodeGoQuotas", () => {
  const realHomedir = process.env.HOME;

  afterEach(async () => {
    process.env.HOME = realHomedir;
    resetOpenCodeGoApiKeyCache();
    await rm(homeDir, { recursive: true, force: true });
  });

  let homeDir = "";

  async function stubEmptyHome() {
    homeDir = await mkdtemp(join(tmpdir(), "pi-quotas-go-home-"));
    process.env.HOME = homeDir;
    resetOpenCodeGoApiKeyCache();
    return homeDir;
  }

  it("uses the stored auth.json key and converts windows", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          usage: {
            rolling: { status: "ok", percent: 12, resetsAt: "2026-09-17T19:29:31.391Z" },
            weekly: { status: "ok", percent: 34, resetsAt: "2026-09-21T00:00:00.000Z" },
            monthly: { status: "rate-limited", percent: 100, resetsAt: "2026-10-16T13:49:43.000Z" },
          },
        }),
        { status: 200 },
      ),
    ) as unknown as typeof fetch;

    const result = await fetchOpenCodeGoQuotas(
      AuthStorage.inMemory({ "opencode-go": { type: "api_key", key: "sk-stored" } }),
    );

    expect(result).toMatchObject({ success: true });
    if (!result.success) throw new Error("expected success");
    expect(result.data.windows.map((w) => w.label)).toEqual([
      "5h Rolling",
      "Weekly",
      "Monthly",
    ]);
    expect(result.data.windows[2]).toMatchObject({ usedPercent: 100, limited: true });
  });

  it("reports a config error when no key exists anywhere", async () => {
    await stubEmptyHome();
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const result = await fetchOpenCodeGoQuotas(AuthStorage.inMemory({}));

    expect(result).toMatchObject({ success: false, error: { kind: "config" } });
    if (result.success) throw new Error("expected failure");
    expect(result.error.message).toContain("pi /login opencode-go");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("prefers OPENCODE_GO_API_KEY over credential files", async () => {
    const home = await stubEmptyHome();
    await mkdir(join(home, ".config", "opencode", "opencode-quota"), { recursive: true });
    await writeFile(
      join(home, ".config", "opencode", "opencode-quota", "opencode-go.json"),
      JSON.stringify({ apiKey: "sk-from-file" }),
    );
    process.env.OPENCODE_GO_API_KEY = "sk-from-env";
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ usage: { rolling: { percent: 1 } } }), { status: 200 }),
    ) as unknown as typeof fetch;

    try {
      await fetchOpenCodeGoQuotas(AuthStorage.inMemory({}));
      const [url, init] = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock
        .calls[0] as [string, RequestInit];
      expect(url).toBe("https://opencode.ai/zen/go/v1/usage");
      expect((init.headers as Record<string, string>).Authorization).toBe("Bearer sk-from-env");
    } finally {
      delete process.env.OPENCODE_GO_API_KEY;
    }
  });

  it("explains the migration for a legacy workspaceId/authCookie config", async () => {
    const home = await stubEmptyHome();
    await mkdir(join(home, ".config", "opencode", "opencode-quota"), { recursive: true });
    await writeFile(
      join(home, ".config", "opencode", "opencode-quota", "opencode-go.json"),
      JSON.stringify({ workspaceId: "wrk_1", authCookie: "Fe26.2**abc" }),
    );

    const result = await fetchOpenCodeGoQuotas(AuthStorage.inMemory({}));

    expect(result).toMatchObject({ success: false, error: { kind: "config" } });
    if (result.success) throw new Error("expected failure");
    expect(result.error.message).toContain("no longer supported");
  });

  it("reads the OpenCode CLI auth.json as a fallback", async () => {
    const home = await stubEmptyHome();
    await mkdir(join(home, ".local", "share", "opencode"), { recursive: true });
    await writeFile(
      join(home, ".local", "share", "opencode", "auth.json"),
      JSON.stringify({ "opencode-go": { type: "api_key", key: "sk-cli" } }),
    );
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ usage: { rolling: { percent: 2 } } }), { status: 200 }),
    ) as unknown as typeof fetch;

    const result = await fetchOpenCodeGoQuotas(AuthStorage.inMemory({}));

    expect(result).toMatchObject({ success: true });
    const [, init] = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock
      .calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer sk-cli");
  });
});
