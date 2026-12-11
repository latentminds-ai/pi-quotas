import { describe, expect, it } from "vitest";
import { parseAnthropicUsage } from "./providers.js";
import { parseCodexUsage } from "./providers.js";
import { parseCursorUsage } from "./providers.js";
import { parseGitHubCopilotUsage } from "./providers.js";
import { parseKimiCodingUsage } from "./providers.js";
import { parseMinimaxGlobalUsage } from "./providers.js";
import { parseOllamaCloudUsage } from "./providers.js";
import { parseOpenRouterUsage } from "./providers.js";
import { parseSyntheticUsage } from "./providers.js";
import { parseXaiUsage } from "./providers.js";
import { parseZaiUsage } from "./providers.js";
import { parseOpenCodeGoUsage } from "./providers.js";

describe("parseMinimaxGlobalUsage", () => {
  it.each([null, "", "  ", false, {}, "unknown"])(
    "skips an invalid remaining percentage (%j) and preserves zero",
    (invalid) => {
      expect(parseMinimaxGlobalUsage({ model_remains: [{
        model_name: "general",
        current_interval_remaining_percent: invalid,
        current_interval_total_count: 100,
        current_interval_usage_count: 0,
        current_weekly_remaining_percent: "0",
      }] })).toMatchObject([{ label: "Weekly", usedPercent: 100, limited: true }]);
    },
  );

  it.each(["video", "MiniMax-Hailuo-2.3", "MiniMax-H3", "speech-hd", "music-3.0", "image-01", "", "future-bucket"])(
    "ignores the non-coding or unknown bucket %j",
    (model_name) => {
      expect(parseMinimaxGlobalUsage({ model_remains: [{
        model_name,
        current_interval_remaining_percent: 0,
        current_weekly_remaining_percent: 1,
      }] })).toEqual([]);
    },
  );

  it("reads legacy count-only quotas from MiniMax's published CLI fixture", () => {
    // Credential-free excerpt from MiniMax-AI/cli/test/fixtures/quota-response.json
    // at 95de8fee916b1f1ae1d96069b31b9d7be05ed391.
    const windows = parseMinimaxGlobalUsage({
      base_resp: { status_code: 0, status_msg: "success" },
      model_remains: [{
        model_name: "MiniMax-M*",
        start_time: 1776355200000,
        end_time: 1776373200000,
        current_interval_total_count: 1500,
        current_interval_usage_count: 228,
        current_weekly_total_count: 0,
        current_weekly_usage_count: 0,
      }],
    });
    expect(windows).toMatchObject([{
      label: "5h", usedPercent: 84.8, usedValue: 1272, limitValue: 1500,
      resetsAt: new Date(1776373200000), windowSeconds: 18000,
    }]);
  });

  it.each([
    [50, 150, 200], [150, 150, 200], [110, 75, 100], [null, 75, 100],
  ])("uses only counts consistent with the reported remaining percentage (%s)", (count, used, limit) => {
    expect(parseMinimaxGlobalUsage({ model_remains: [{
      model_name: "MiniMax-M2.7-highspeed",
      current_weekly_remaining_percent: 25,
      current_weekly_usage_count: count,
      current_weekly_total_count: 200,
    }] })).toMatchObject([{ usedPercent: 75, usedValue: used, limitValue: limit }]);
  });

  it("skips unlimited windows even if the service includes a placeholder percentage", () => {
    expect(parseMinimaxGlobalUsage({ model_remains: [{
      model_name: "general", current_interval_remaining_percent: 100,
      current_weekly_status: 3, current_weekly_remaining_percent: 0,
    }] })).toMatchObject([{ label: "5h", usedPercent: 0 }]);
  });

  it("uses the standard window length when the API only supplies an end time", () => {
    const [window] = parseMinimaxGlobalUsage({ model_remains: [{
      model_name: "general", current_interval_remaining_percent: 20,
      start_time: null, end_time: 1776373200000,
    }] });
    expect(window.windowSeconds).toEqual(18000);
  });

  it("interprets small remaining durations in milliseconds", () => {
    const now = Date.now();
    const [window] = parseMinimaxGlobalUsage({ model_remains: [{
      model_name: "general", current_interval_remaining_percent: 20, remains_time: 15000,
    }] });
    expect(window.resetsAt.getTime()).toBeGreaterThanOrEqual(now + 15000);
    expect(window.resetsAt.getTime()).toBeLessThanOrEqual(Date.now() + 15000);
  });
  it("uses the most-consumed model and converts remaining to used", () => {
    const windows = parseMinimaxGlobalUsage({
      data: {
        model_remains: [
          {
            model_name: "video",
            current_interval_remaining_percent: 1,
            current_weekly_remaining_percent: 1,
          },
          {
            model_name: "MiniMax-M2",
            current_interval_remaining_percent: 60,
            current_weekly_remaining_percent: 80,
          },
          {
            model_name: "MiniMax-M2.5",
            current_interval_remaining_percent: 10,
            current_weekly_remaining_percent: 50,
          },
        ],
      },
    });

    expect(windows).toHaveLength(2);
    expect(windows[0]).toMatchObject({ provider: "minimax-global", label: "5h", usedPercent: 90 });
    expect(windows[1]).toMatchObject({ provider: "minimax-global", label: "Weekly", usedPercent: 50 });
  });
});

describe("parseCursorUsage", () => {
  it.each([
    {},
    { limit: 5000 },
    { limit: 0, totalSpend: 100 },
    { totalPercentUsed: null, limit: 5000, remaining: "" },
  ])("omits a plan without measurable usage (%j)", (planUsage) => {
    expect(parseCursorUsage({ planUsage })).toEqual([]);
  });

  it("preserves explicit zero percentages and ignores missing model usage", () => {
    expect(parseCursorUsage({
      planUsage: { totalPercentUsed: 0, autoPercentUsed: "0", apiPercentUsed: null },
    })).toMatchObject([
      { label: "Plan", usedPercent: 0 },
      { label: "Cursor Models", usedPercent: 0 },
    ]);
  });

  it.each([{}, { planUsage: {} }])("keeps a zero-spend budget without a measurable plan", (plan) => {
    expect(parseCursorUsage({
      ...plan,
      spendLimitUsage: { individualLimit: 5000, individualUsed: 0 },
    })).toMatchObject([{ label: "On-demand", usedValue: 0, limitValue: 50, usedPercent: 0 }]);
  });

  it("omits a spending limit with no spend or remaining amount", () => {
    expect(parseCursorUsage({ spendLimitUsage: { individualLimit: 5000 } })).toEqual([]);
  });

  it("uses pooled spending with a pooled limit", () => {
    expect(parseCursorUsage({
      spendLimitUsage: { pooledLimit: "10000", pooledUsed: 1250, individualUsed: 0 },
    })).toMatchObject([{ label: "On-demand", usedValue: 12.5, limitValue: 100 }]);
  });

  it("derives plan usage from the remaining allowance when total spend includes bonuses", () => {
    expect(parseCursorUsage({
      planUsage: { limit: 5000, remaining: 4000, totalSpend: 2500 },
    })).toMatchObject([{ label: "Plan", usedPercent: 20 }]);
  });

  it("reads protobuf JSON millisecond timestamps for the billing cycle", () => {
    const [window] = parseCursorUsage({
      billingCycleStart: "1769904000000",
      billingCycleEnd: "1772323200000",
      planUsage: { totalPercentUsed: 0 },
    });
    expect(window.resetsAt.toISOString()).toBe("2026-03-01T00:00:00.000Z");
    expect(window.windowSeconds).toBe(28 * 86400);
  });

  it("maps plan, model, and on-demand allowances", () => {
    const windows = parseCursorUsage({
      billingCycleStart: "2026-02-01T00:00:00Z",
      billingCycleEnd: "2026-03-01T00:00:00Z",
      planUsage: {
        limit: 40000,
        remaining: 32000,
        totalPercentUsed: 20,
        autoPercentUsed: 12.5,
        apiPercentUsed: 7.5,
      },
      spendLimitUsage: { individualLimit: 5000, individualRemaining: 1000 },
    });

    expect(windows.map(({ label, usedPercent }) => ({ label, usedPercent }))).toEqual([
      { label: "Plan", usedPercent: 20 },
      { label: "Cursor Models", usedPercent: 12.5 },
      { label: "Other Models", usedPercent: 7.5 },
      { label: "On-demand", usedPercent: 80 },
    ]);
    expect(windows[0].resetsAt.toISOString()).toBe("2026-03-01T00:00:00.000Z");
    expect(windows[3]).toMatchObject({ isCurrency: true, usedValue: 40, limitValue: 50 });
  });
});

describe("parseAnthropicUsage", () => {
  it("maps oauth usage response into quota windows", () => {
    const windows = parseAnthropicUsage({
      five_hour: {
        utilization: 23.4,
        resets_at: "2026-04-22T18:30:00Z",
      },
      seven_day: {
        utilization: 14.1,
        resets_at: "2026-04-25T08:30:00Z",
      },
    });

    expect(windows).toHaveLength(2);
    expect(windows[0]).toMatchObject({
      provider: "anthropic",
      label: "5h",
      usedPercent: 23.4,
      windowSeconds: 5 * 60 * 60,
    });
    expect(windows[1]).toMatchObject({
      provider: "anthropic",
      label: "7d",
      usedPercent: 14.1,
      windowSeconds: 7 * 24 * 60 * 60,
    });
  });

  it("includes extra_usage as a currency window", () => {
    const windows = parseAnthropicUsage({
      five_hour: { utilization: 9, resets_at: "2026-04-22T09:00:00Z" },
      seven_day: { utilization: 31, resets_at: "2026-04-23T23:00:00Z" },
      extra_usage: {
        is_enabled: true,
        monthly_limit: 30000,
        used_credits: 21548,
        utilization: 71.83,
        currency: "AUD",
      },
    });

    const extra = windows.find((w) => w.label === "Extra (AUD)");
    expect(extra).toBeDefined();
    expect(extra).toMatchObject({
      provider: "anthropic",
      label: "Extra (AUD)",
      isCurrency: true,
      usedPercent: 71.83,
      usedValue: 215.48,
      limitValue: 300,
    });
  });

  it("names per-model 7d windows from limits[] so unlisted models still show", () => {
    const windows = parseAnthropicUsage({
      five_hour: { utilization: 7, resets_at: "2026-04-22T09:00:00Z" },
      seven_day: { utilization: 10, resets_at: "2026-04-25T08:30:00Z" },
      limits: [
        { kind: "session", percent: 7, resets_at: "2026-04-22T09:00:00Z" },
        { kind: "weekly_all", percent: 10, resets_at: "2026-04-25T08:30:00Z" },
        {
          kind: "weekly_scoped",
          percent: 15,
          resets_at: "2026-04-25T08:30:00Z",
          scope: { model: { id: null, display_name: "Fable" } },
        },
      ],
    });

    const scoped = windows.find((w) => w.label === "7d Fable");
    expect(scoped).toMatchObject({
      provider: "anthropic",
      usedPercent: 15,
      windowSeconds: 7 * 24 * 60 * 60,
    });
  });

  it("ignores scoped limits without a display name", () => {
    const windows = parseAnthropicUsage({
      five_hour: { utilization: 7, resets_at: "2026-04-22T09:00:00Z" },
      limits: [
        { kind: "weekly_scoped", percent: 15, resets_at: "2026-04-25T08:30:00Z" },
      ],
    });

    expect(windows.filter((w) => w.label.startsWith("7d "))).toHaveLength(0);
  });

  it("reads model_scoped when a reply omits limits", () => {
    const resets_at = "2026-10-28T06:00:00.266765+00:00";
    const windows = parseAnthropicUsage({
      model_scoped: [{ display_name: "Fable", utilization: 99, resets_at }],
    });
    expect(windows).toHaveLength(1);
    expect(windows[0]).toMatchObject({ label: "7d Fable", usedPercent: 99, resetsAt: new Date(resets_at) });
  });

  it("prefers limits for shared models and retains other model_scoped entries", () => {
    const windows = parseAnthropicUsage({
      limits: [{ kind: "weekly_scoped", percent: 0, scope: { model: { display_name: "Fable" } } }],
      model_scoped: [
        { display_name: "Fable", utilization: 99 },
        { display_name: "Sonnet", utilization: 12 },
      ],
    });
    expect(windows.map(w => [w.label, w.usedPercent])).toEqual([["7d Fable", 0], ["7d Sonnet", 12]]);
  });

  it("falls back to legacy keys when newer entries are malformed", () => {
    const windows = parseAnthropicUsage({
      limits: [{ kind: "weekly_scoped", percent: "invalid", scope: { model: { display_name: "Fable" } } }],
      model_scoped: [{ display_name: " ", utilization: 70 }],
      seven_day_sonnet: { utilization: 9 },
    });
    expect(windows.map(w => w.label)).toEqual(["7d Sonnet"]);
  });

  it("falls back to the top-level model keys when limits[] is absent", () => {
    const windows = parseAnthropicUsage({
      five_hour: { utilization: 9, resets_at: "2026-04-22T09:00:00Z" },
      seven_day: { utilization: 31, resets_at: "2026-04-23T23:00:00Z" },
      seven_day_sonnet: { utilization: 8, resets_at: "2026-04-23T23:00:00Z" },
      seven_day_omelette: {
        utilization: 23,
        resets_at: "2026-04-26T23:00:00Z",
      },
      seven_day_opus: null,
    });

    const sonnet = windows.find((w) => w.label === "7d Sonnet");
    const opus = windows.find((w) => w.label === "7d Opus");
    expect(sonnet).toMatchObject({ usedPercent: 8 });
    expect(opus).toMatchObject({ usedPercent: 23 });
  });

  it("skips extra_usage when disabled", () => {
    const windows = parseAnthropicUsage({
      five_hour: { utilization: 5, resets_at: "2026-04-22T09:00:00Z" },
      seven_day: { utilization: 10, resets_at: "2026-04-23T23:00:00Z" },
      extra_usage: { is_enabled: false },
    });
    expect(windows.find((w) => w.label.startsWith("Extra"))).toBeUndefined();
  });
});

describe("parseCodexUsage", () => {
  it("maps primary and secondary windows from wham usage", () => {
    const windows = parseCodexUsage({
      plan_type: "plus",
      rate_limit: {
        primary_window: {
          used_percent: 27,
          reset_at: 1776880800,
          limit_window_seconds: 18000,
        },
        secondary_window: {
          used_percent: 11,
          reset_at: 1777485600,
          limit_window_seconds: 604800,
        },
      },
    });

    expect(windows).toHaveLength(2);
    expect(windows[0]).toMatchObject({
      provider: "openai-codex",
      label: "5h",
      usedPercent: 27,
      windowSeconds: 18000,
    });
    expect(windows[1]).toMatchObject({
      provider: "openai-codex",
      label: "7d",
      usedPercent: 11,
      windowSeconds: 604800,
    });
  });

  it("derives the primary label from the server window duration", () => {
    const windows = parseCodexUsage({
      rate_limit: {
        primary_window: {
          used_percent: 7,
          reset_at: 1786186041,
          limit_window_seconds: 604800,
        },
        secondary_window: null,
      },
      spend_control: { reached: false },
    });

    expect(windows[0]).toMatchObject({
      provider: "openai-codex",
      label: "7d",
      usedPercent: 7,
      windowSeconds: 604800,
    });
  });

  it("falls back to standard labels for invalid durations", () => {
    const windows = parseCodexUsage({
      rate_limit: {
        primary_window: {
          used_percent: 1,
          limit_window_seconds: "invalid",
        },
        secondary_window: {
          used_percent: 2,
          limit_window_seconds: 0,
        },
      },
    });

    expect(windows[0]).toMatchObject({ label: "5h", windowSeconds: 18000 });
    expect(windows[1]).toMatchObject({ label: "7d", windowSeconds: 604800 });
  });

  it("handles alternate field names", () => {
    const windows = parseCodexUsage({
      rate_limits: {
        five_hour_limit: {
          percent_left: 61,
          reset_time_ms: 1776880800000,
          limit_window_seconds: 18000,
        },
        weekly_limit: {
          percent_left: 83,
          reset_time_ms: 1777485600000,
          limit_window_seconds: 604800,
        },
      },
    });

    expect(windows[0]).toMatchObject({ usedPercent: 39, label: "5h" });
    expect(windows[1]).toMatchObject({ usedPercent: 17, label: "7d" });
  });

  it("includes credits window when balance is present", () => {
    const windows = parseCodexUsage({
      plan_type: "team",
      rate_limit: {
        primary_window: {
          used_percent: 10,
          reset_at: 1776880800,
          limit_window_seconds: 18000,
        },
      },
      credits: {
        has_credits: true,
        unlimited: false,
        balance: 4200,
        approx_local_messages: 840,
        approx_cloud_messages: 168,
      },
    });

    const credit = windows.find((w) => w.label === "Credits");
    expect(credit).toBeDefined();
    expect(credit).toMatchObject({ isCurrency: true, usedValue: 4200 });
  });

  it("includes spend control status", () => {
    const windows = parseCodexUsage({
      plan_type: "team",
      rate_limit: {
        primary_window: {
          used_percent: 10,
          reset_at: 1776880800,
          limit_window_seconds: 18000,
        },
      },
      spend_control: { reached: true },
    });

    const sc = windows.find((w) => w.label === "Spend cap");
    expect(sc).toBeDefined();
    expect(sc).toMatchObject({ limited: true, usedPercent: 100 });
  });

  it("skips credits when no balance", () => {
    const windows = parseCodexUsage({
      rate_limit: {
        primary_window: {
          used_percent: 10,
          reset_at: 1776880800,
          limit_window_seconds: 18000,
        },
      },
      credits: { has_credits: false, balance: null },
    });
    expect(windows.find((w) => w.label === "Credits")).toBeUndefined();
  });
});

describe("parseGitHubCopilotUsage", () => {
  it("maps premium interaction quota snapshot", () => {
    const windows = parseGitHubCopilotUsage({
      copilot_plan: "pro",
      quota_reset_date: "2026-05-01T00:00:00Z",
      quota_snapshots: {
        premium_interactions: {
          entitlement: 300,
          remaining: 240,
          percent_remaining: 80,
          quota_id: "premium",
        },
        chat: {
          entitlement: 1000,
          remaining: 950,
          percent_remaining: 95,
          quota_id: "chat",
        },
      },
    });

    expect(windows).toHaveLength(2);
    expect(windows[0]).toMatchObject({
      provider: "github-copilot",
      label: "Premium / month",
      usedPercent: 20,
      usedValue: 60,
      limitValue: 300,
    });
    expect(windows[1]).toMatchObject({
      provider: "github-copilot",
      label: "Chat / month",
      usedPercent: 5,
      usedValue: 50,
      limitValue: 1000,
    });
  });

  it("includes overage info on premium interactions", () => {
    const windows = parseGitHubCopilotUsage({
      copilot_plan: "business",
      quota_reset_date: "2026-05-01T00:00:00Z",
      quota_snapshots: {
        premium_interactions: {
          entitlement: 300,
          remaining: 293,
          percent_remaining: 97.8,
          overage_count: 5,
          overage_permitted: true,
        },
      },
    });

    const premium = windows.find((w) => w.label === "Premium / month");
    expect(premium).toBeDefined();
    expect(premium!.nextAmount).toBe("+5 overage");
  });

  it("handles free-tier completions data", () => {
    const windows = parseGitHubCopilotUsage({
      access_type_sku: "free_limited_copilot",
      limited_user_reset_date: "2026-05-01",
      monthly_quotas: {
        chat: 500,
        completions: 4000,
      },
      limited_user_quotas: {
        chat: 410,
        completions: 4000,
      },
    });

    expect(windows).toHaveLength(2);
    expect(windows[0]).toMatchObject({
      label: "Chat / month",
      usedPercent: 18,
    });
    expect(windows[1]).toMatchObject({
      label: "Completions / month",
      usedPercent: 0,
    });
  });
});

describe("parseOpenRouterUsage", () => {
  it("maps API response with monthly budget limit", () => {
    const windows = parseOpenRouterUsage({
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
        creator_user_id: "user123",
        include_byok_in_limit: false,
        is_free_tier: false,
        is_management_key: false,
        is_provisioning_key: false,
      },
    });

    // When limit is set, we get: Monthly Budget + Daily + Weekly + Monthly = 4 windows
    expect(windows).toHaveLength(4);

    // Monthly Budget window
    const budget = windows.find((w) => w.label === "Monthly Budget");
    expect(budget).toBeDefined();
    expect(budget).toMatchObject({
      provider: "openrouter",
      label: "Monthly Budget",
      usedPercent: 30, // 15/50 = 30%
      isCurrency: true,
      usedValue: 15,
      limitValue: 50,
      showPace: true,
    });

    // Daily, Weekly, Monthly usage windows
    expect(windows.find((w) => w.label === "Daily")).toBeDefined();
    expect(windows.find((w) => w.label === "Weekly")).toBeDefined();
    expect(windows.find((w) => w.label === "Monthly")).toBeDefined();
  });

  it("maps unlimited key with remaining credits", () => {
    const windows = parseOpenRouterUsage({
      data: {
        label: "Unlimited Key",
        limit: null,
        limit_remaining: 100,
        limit_reset: null,
        usage: 50,
        usage_daily: 5,
        usage_weekly: 20,
        usage_monthly: 50,
        byok_usage: 0,
        byok_usage_daily: 0,
        byok_usage_weekly: 0,
        byok_usage_monthly: 0,
        creator_user_id: "user123",
        include_byok_in_limit: false,
        is_free_tier: false,
        is_management_key: false,
        is_provisioning_key: false,
      },
    });

    // When unlimited with limit_remaining: Credits Remaining + Daily + Weekly + Monthly = 4 windows
    expect(windows).toHaveLength(4);

    // Credits Remaining window
    const remaining = windows.find((w) => w.label === "Credits Remaining");
    expect(remaining).toBeDefined();
    expect(remaining).toMatchObject({
      provider: "openrouter",
      label: "Credits Remaining",
      usedPercent: 0,
      isCurrency: true,
      usedValue: 100,
      limitValue: 100,
      showPace: false,
    });
  });

  it("handles zero usage", () => {
    const windows = parseOpenRouterUsage({
      data: {
        label: "Test Key",
        limit: 100,
        limit_remaining: 100,
        limit_reset: "monthly",
        usage: 0,
        usage_daily: 0,
        usage_weekly: 0,
        usage_monthly: 0,
        byok_usage: 0,
        byok_usage_daily: 0,
        byok_usage_weekly: 0,
        byok_usage_monthly: 0,
        creator_user_id: "user123",
        include_byok_in_limit: false,
        is_free_tier: false,
        is_management_key: false,
        is_provisioning_key: false,
      },
    });

    const budget = windows.find((w) => w.label === "Monthly Budget");
    expect(budget).toBeDefined();
    expect(budget!.usedPercent).toBe(0);
  });

  it("returns empty array when no data", () => {
    const windows = parseOpenRouterUsage({});
    expect(windows).toHaveLength(0);
  });

  it("handles missing limit_remaining for unlimited keys", () => {
    const windows = parseOpenRouterUsage({
      data: {
        label: "Test Key",
        limit: null,
        limit_remaining: null,
        limit_reset: null,
        usage: 25,
        usage_daily: 3,
        usage_weekly: 10,
        usage_monthly: 25,
        byok_usage: 0,
        byok_usage_daily: 0,
        byok_usage_weekly: 0,
        byok_usage_monthly: 0,
        creator_user_id: "user123",
        include_byok_in_limit: false,
        is_free_tier: false,
        is_management_key: false,
        is_provisioning_key: false,
      },
    });

    // Should not have "Credits Remaining" window if limit_remaining is null
    const remaining = windows.find((w) => w.label === "Credits Remaining");
    expect(remaining).toBeUndefined();

    // But should still have usage tracking windows
    expect(windows.find((w) => w.label === "Daily")).toBeDefined();
    expect(windows.find((w) => w.label === "Weekly")).toBeDefined();
    expect(windows.find((w) => w.label === "Monthly")).toBeDefined();
  });
});

describe("parseSyntheticUsage", () => {
  it("parses a full API response with all windows", () => {
    const windows = parseSyntheticUsage({
      subscription: {
        limit: 500,
        requests: 0,
        renewsAt: "2026-05-06T12:27:17.097Z",
      },
      search: {
        hourly: {
          limit: 250,
          requests: 30,
          renewsAt: "2026-05-06T08:27:17.097Z",
        },
      },
      freeToolCalls: {
        limit: 0,
        requests: 0,
        renewsAt: "2026-05-07T07:27:17.102Z",
      },
      weeklyTokenLimit: {
        nextRegenAt: "2026-05-06T09:44:14.000Z",
        percentRemaining: 96.39,
        maxCredits: "$24.00",
        remainingCredits: "$23.13",
        nextRegenCredits: "$0.48",
      },
      rollingFiveHourLimit: {
        nextTickAt: "2026-05-06T07:27:51.000Z",
        tickPercent: 0.05,
        remaining: 420,
        max: 500,
        limited: false,
      },
    });

    // subscription is NOT a window (matching pi-synthetic extension)
    expect(windows.find((w) => w.label === "Subscription")).toBeUndefined();

    // weeklyTokenLimit: 100 - 96.39 = ~3.61%
    const credits = windows.find((w) => w.label === "Credits / week");
    expect(credits).toBeDefined();
    expect(credits!.usedPercent).toBeCloseTo(3.61, 1);
    expect(credits!.isCurrency).toBe(true);
    expect(credits!.limitValue).toBe(24);
    expect(credits!.usedValue).toBeCloseTo(0.87, 1);
    expect(credits!.paceScale).toBe(1 / 7);
    expect(credits!.nextAmount).toBe("+$0.48");

    // rollingFiveHourLimit: (500-420)/500 = 16%
    const fiveHour = windows.find((w) => w.label === "Requests / 5h");
    expect(fiveHour).toBeDefined();
    expect(fiveHour!.usedPercent).toBe(16);
    expect(fiveHour!.usedValue).toBe(80);
    expect(fiveHour!.limitValue).toBe(500);
    expect(fiveHour!.limited).toBe(false);

    // search hourly
    const search = windows.find((w) => w.label === "Search / hour");
    expect(search).toBeDefined();
    expect(search!.usedPercent).toBeCloseTo(12, 0);
    expect(search!.usedValue).toBe(30);
    expect(search!.limitValue).toBe(250);

    // freeToolCalls with limit=0 is NOT shown
    expect(
      windows.find((w) => w.label === "Free Tool Calls / day"),
    ).toBeUndefined();
  });

  it("shows freeToolCalls when limit > 0", () => {
    const windows = parseSyntheticUsage({
      weeklyTokenLimit: {
        nextRegenAt: "2026-05-06T09:44:14.000Z",
        percentRemaining: 50,
        maxCredits: "$10.00",
        remainingCredits: "$5.00",
        nextRegenCredits: "$0.50",
      },
      freeToolCalls: {
        limit: 100,
        requests: 25,
        renewsAt: "2026-05-07T07:27:17.102Z",
      },
    });

    const tools = windows.find((w) => w.label === "Free Tool Calls / day");
    expect(tools).toBeDefined();
    expect(tools!.usedPercent).toBe(25);
  });

  it("parses currency strings like $24.00 correctly", () => {
    const windows = parseSyntheticUsage({
      weeklyTokenLimit: {
        nextRegenAt: "2026-05-06T09:44:14.000Z",
        percentRemaining: 75,
        maxCredits: "$1,234.56",
        remainingCredits: "$925.92",
        nextRegenCredits: "$12.34",
      },
    });

    const credits = windows.find((w) => w.label === "Credits / week");
    expect(credits).toBeDefined();
    expect(credits!.limitValue).toBe(1234.56);
    expect(credits!.usedValue).toBeCloseTo(308.64, 1);
    expect(credits!.usedPercent).toBe(25); // 100 - 75
  });

  it("handles limited state", () => {
    const windows = parseSyntheticUsage({
      rollingFiveHourLimit: {
        nextTickAt: "2026-05-06T07:27:51.000Z",
        tickPercent: 100,
        remaining: 0,
        max: 500,
        limited: true,
      },
    });

    const fiveHour = windows.find((w) => w.label === "Requests / 5h");
    expect(fiveHour).toBeDefined();
    expect(fiveHour!.usedPercent).toBe(100);
    expect(fiveHour!.limited).toBe(true);
  });

  it("returns empty array when no data", () => {
    const windows = parseSyntheticUsage({});
    expect(windows).toHaveLength(0);
  });
});

describe("parseOpenCodeGoUsage", () => {
  it("parses rolling, weekly, and monthly windows", () => {
    const windows = parseOpenCodeGoUsage({
      rolling: {
        usagePercent: 35,
        resetInSec: 12000,
        percentRemaining: 65,
        resetTimeIso: "2026-05-18T22:00:00Z",
      },
      weekly: {
        usagePercent: 62,
        resetInSec: 500000,
        percentRemaining: 38,
        resetTimeIso: "2026-05-25T00:00:00Z",
      },
      monthly: {
        usagePercent: 28,
        resetInSec: 1200000,
        percentRemaining: 72,
        resetTimeIso: "2026-06-01T00:00:00Z",
      },
    });

    expect(windows).toHaveLength(3);

    expect(windows[0]).toMatchObject({
      provider: "opencode-go",
      label: "5h Rolling",
      usedPercent: 35,
      windowSeconds: 5 * 60 * 60,
    });

    expect(windows[1]).toMatchObject({
      provider: "opencode-go",
      label: "Weekly",
      usedPercent: 62,
      windowSeconds: 7 * 24 * 60 * 60,
      showPace: true,
    });

    expect(windows[2]).toMatchObject({
      provider: "opencode-go",
      label: "Monthly",
      usedPercent: 28,
      windowSeconds: 30 * 24 * 60 * 60,
      showPace: true,
    });
  });

  it("handles partial windows", () => {
    const windows = parseOpenCodeGoUsage({
      rolling: {
        usagePercent: 10,
        resetInSec: 15000,
        percentRemaining: 90,
        resetTimeIso: "2026-05-18T21:00:00Z",
      },
    });

    expect(windows).toHaveLength(1);
    expect(windows[0].label).toBe("5h Rolling");
  });

  it("returns empty for no data", () => {
    const windows = parseOpenCodeGoUsage({});
    expect(windows).toHaveLength(0);
  });

  it("marks rate-limited windows as limited", () => {
    const windows = parseOpenCodeGoUsage({
      rolling: {
        usagePercent: 100,
        resetInSec: 12000,
        percentRemaining: 0,
        resetTimeIso: "2026-05-18T22:00:00Z",
        limited: true,
      },
      weekly: {
        usagePercent: 62,
        resetInSec: 500000,
        percentRemaining: 38,
        resetTimeIso: "2026-05-25T00:00:00Z",
      },
    });

    expect(windows[0]).toMatchObject({
      label: "5h Rolling",
      limited: true,
      nextLabel: "Limited",
    });
    expect(windows[1].limited).toBeUndefined();
    expect(windows[1].nextLabel).toBe("Resets");
  });
});

describe("parseKimiCodingUsage", () => {
  it("maps weekly and five-hour subscription windows", () => {
    const windows = parseKimiCodingUsage({
      limited: true,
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
    });

    expect(windows).toHaveLength(2);
    expect(windows[0]).toMatchObject({
      provider: "kimi-coding",
      label: "5h",
      usedPercent: 45,
      usedValue: 45,
      limitValue: 100,
      windowSeconds: 5 * 60 * 60,
      limited: false,
    });
    expect(windows[1]).toMatchObject({
      provider: "kimi-coding",
      label: "Weekly",
      usedPercent: 20,
      usedValue: 20,
      limitValue: 100,
      windowSeconds: 7 * 24 * 60 * 60,
      limited: false,
    });
  });

  it("marks an exhausted rolling window as limited", () => {
    const windows = parseKimiCodingUsage({
      limits: [
        {
          window: { duration: 60, timeUnit: "TIME_UNIT_MINUTE" },
          detail: {
            limit: "10",
            used: "10",
            resetTime: "2026-08-03T11:00:00Z",
          },
        },
      ],
    });

    expect(windows[0]).toMatchObject({ label: "1h", limited: true });
  });

  it("maps non-minute window units without mislabeling them", () => {
    const windows = parseKimiCodingUsage({
      limits: [
        {
          window: { duration: 90, timeUnit: "TIME_UNIT_SECOND" },
          detail: { limit: "10", used: "1", resetTime: "2026-08-03T11:00:00Z" },
        },
        {
          window: { duration: 2, timeUnit: "TIME_UNIT_DAY" },
          detail: { limit: "20", used: "2", resetTime: "2026-08-05T11:00:00Z" },
        },
      ],
    });

    expect(windows.map(({ label, windowSeconds }) => ({ label, windowSeconds }))).toEqual([
      { label: "90s", windowSeconds: 90 },
      { label: "2d", windowSeconds: 2 * 24 * 60 * 60 },
    ]);
  });

  it("ignores missing, malformed, unknown, and zero-valued limits", () => {
    expect(parseKimiCodingUsage({})).toHaveLength(0);
    expect(
      parseKimiCodingUsage({
        usage: { limit: "invalid", used: "invalid" },
        limits: [
          { window: { duration: 0 }, detail: { limit: "0" } },
          {
            window: { duration: 5, timeUnit: "TIME_UNIT_UNKNOWN" },
            detail: { limit: "10", used: "1" },
          },
          {
            window: { duration: "invalid", timeUnit: "TIME_UNIT_MINUTE" },
            detail: { limit: "10", used: "invalid" },
          },
        ],
      }),
    ).toHaveLength(0);
  });
});

describe("parseZaiUsage", () => {
  it("maps token windows (5h/7d) and the monthly web-search count", () => {
    const windows = parseZaiUsage({
      data: {
        level: "lite",
        limits: [
          {
            type: "TIME_LIMIT",
            unit: 5,
            number: 1,
            usage: 100,
            currentValue: 25,
            remaining: 75,
            percentage: 25,
            nextResetTime: 1785048370995,
            usageDetails: [
              { modelCode: "search-prime", usage: 20 },
              { modelCode: "web-reader", usage: 5 },
            ],
          },
          {
            type: "TOKENS_LIMIT",
            unit: 3,
            number: 5,
            percentage: 8,
            nextResetTime: 1782932874304,
          },
          {
            type: "TOKENS_LIMIT",
            unit: 6,
            number: 1,
            percentage: 52,
            nextResetTime: 1783061170994,
          },
        ],
      },
    });

    // Shortest window first: 5h → 7d → month
    expect(windows).toHaveLength(3);
    expect(windows[0]).toMatchObject({
      provider: "zai",
      label: "5h",
      usedPercent: 8,
      windowSeconds: 5 * 60 * 60,
      usedValue: 8,
      limitValue: 100,
    });
    expect(windows[1]).toMatchObject({
      provider: "zai",
      label: "7d",
      usedPercent: 52,
      windowSeconds: 7 * 24 * 60 * 60,
    });
    expect(windows[2]).toMatchObject({
      provider: "zai",
      label: "Web / month",
      usedPercent: 25,
      usedValue: 25,
      limitValue: 100,
      windowSeconds: 30 * 24 * 60 * 60,
    });
  });

  it("skips the monthly window when the entitlement is zero", () => {
    const windows = parseZaiUsage({
      data: {
        limits: [
          { type: "TIME_LIMIT", unit: 5, number: 1, usage: 0, currentValue: 0, nextResetTime: 1785048370995 },
          { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 0, nextResetTime: 1782932874304 },
        ],
      },
    });
    expect(windows).toHaveLength(1);
    expect(windows[0].label).toBe("5h");
  });

  it("maps CREDIT_LIMIT windows from credit-based plans with real counts", () => {
    // Observed on a `level: "lite"` GLM Coding Plan, which returns
    // CREDIT_LIMIT entries instead of TOKENS_LIMIT.
    const windows = parseZaiUsage({
      data: {
        level: "lite",
        limits: [
          {
            type: "CREDIT_LIMIT",
            unit: 6,
            number: 1,
            usage: 10000,
            currentValue: 740,
            remaining: 9259,
            percentage: 7,
            nextResetTime: 1789128084993,
          },
          {
            type: "CREDIT_LIMIT",
            unit: 3,
            number: 5,
            usage: 2000,
            currentValue: 740,
            remaining: 1259,
            percentage: 37,
            nextResetTime: 1788541838272,
          },
        ],
      },
    });

    // Shortest window first: 5h → 7d
    expect(windows).toHaveLength(2);
    expect(windows[0]).toMatchObject({
      provider: "zai",
      label: "5h",
      usedPercent: 37,
      usedValue: 740,
      limitValue: 2000,
      windowSeconds: 5 * 60 * 60,
    });
    expect(windows[1]).toMatchObject({
      provider: "zai",
      label: "7d",
      usedValue: 740,
      limitValue: 10000,
      windowSeconds: 7 * 24 * 60 * 60,
    });
    expect(windows[1].usedPercent).toBeCloseTo(7.4, 2);
  });

  it("falls back to the reported percentage when a credit window has no allowance", () => {
    const windows = parseZaiUsage({
      data: {
        limits: [
          {
            type: "CREDIT_LIMIT",
            unit: 3,
            number: 5,
            percentage: 42,
            nextResetTime: 1788541838272,
          },
        ],
      },
    });
    expect(windows).toHaveLength(1);
    expect(windows[0]).toMatchObject({
      label: "5h",
      usedPercent: 42,
      usedValue: 42,
      limitValue: 100,
    });
  });

  it("surfaces credit windows with an unknown unit instead of dropping them", () => {
    const windows = parseZaiUsage({
      data: {
        limits: [
          {
            type: "CREDIT_LIMIT",
            unit: 99,
            number: 1,
            usage: 500,
            currentValue: 250,
            percentage: 50,
          },
        ],
      },
    });
    expect(windows).toHaveLength(1);
    expect(windows[0]).toMatchObject({
      label: "Credits",
      usedPercent: 50,
      usedValue: 250,
      limitValue: 500,
      windowSeconds: 0,
    });
  });

  it("returns empty array when there are no limits", () => {
    expect(parseZaiUsage({})).toHaveLength(0);
    expect(parseZaiUsage({ data: {} })).toHaveLength(0);
    expect(parseZaiUsage({ data: { limits: [] } })).toHaveLength(0);
  });
});

describe("parseOllamaCloudUsage", () => {
  it("maps session and weekly usage fractions into quota windows", () => {
    const windows = parseOllamaCloudUsage({
      limits: {
        session: {
          usage: 0.022,
          models: [{ name: "deepseek-v4-pro:0813", request_count: 15 }],
        },
        weekly: {
          usage: 0.004,
          models: [{ name: "deepseek-v4-pro:0813", request_count: 15 }],
        },
      },
      activity: { cost: "0.00000" },
    });

    expect(windows).toHaveLength(2);
    expect(windows[0]).toMatchObject({
      provider: "ollama-cloud",
      label: "5h",
      usedPercent: 2,
      windowSeconds: 5 * 60 * 60,
      usedValue: 2,
      limitValue: 100,
    });
    expect(windows[1]).toMatchObject({
      provider: "ollama-cloud",
      label: "7d",
      usedPercent: 0,
      windowSeconds: 7 * 24 * 60 * 60,
    });
  });

  it("clamps usage fractions above 1 to 100%", () => {
    const windows = parseOllamaCloudUsage({
      limits: {
        session: { usage: 1.5, models: [] },
        weekly: { usage: 0.5, models: [] },
      },
    });

    expect(windows[0].usedPercent).toBe(100);
    expect(windows[1].usedPercent).toBe(50);
  });

  it("returns empty array when limits are missing", () => {
    expect(parseOllamaCloudUsage({})).toHaveLength(0);
    expect(parseOllamaCloudUsage({ limits: {} })).toHaveLength(0);
  });
});

describe("parseXaiUsage", () => {
  it("maps weekly credits, product usage, and on-demand spend", () => {
    const windows = parseXaiUsage({
      config: {
        currentPeriod: {
          type: "USAGE_PERIOD_TYPE_WEEKLY",
          start: "2026-08-25T17:13:55.543809+00:00",
          end: "2026-09-01T17:13:55.543809+00:00",
        },
        creditUsagePercent: 17,
        productUsage: [
          { product: "GrokBuild", usagePercent: 10 },
          { product: "GrokImagine", usagePercent: 6 },
          { product: "GrokChat", usagePercent: 1 },
          { product: "GrokTasks", usagePercent: null },
        ],
        onDemandCap: { val: 100 },
        onDemandUsed: { val: 25 },
      },
    });

    expect(windows).toHaveLength(5);
    expect(windows[0]).toMatchObject({
      provider: "xai",
      label: "Week (credits)",
      usedPercent: 17,
      windowSeconds: 7 * 24 * 60 * 60,
      usedValue: 17,
      limitValue: 100,
    });
    expect(windows[0].resetsAt.toISOString()).toBe(
      "2026-09-01T17:13:55.543Z",
    );
    expect(windows.slice(1, 4).map((window) => window.label)).toEqual([
      "Build",
      "Imagine",
      "Chat",
    ]);
    expect(windows[4]).toMatchObject({
      provider: "xai",
      label: "On-demand",
      usedPercent: 25,
      usedValue: 25,
      limitValue: 100,
      isCurrency: true,
    });
  });

  it("treats an omitted zero credit percentage as unused quota", () => {
    const windows = parseXaiUsage({
      config: {
        currentPeriod: {
          type: "USAGE_PERIOD_TYPE_WEEKLY",
          start: "2026-09-01T17:13:55Z",
          end: "2026-09-08T17:13:55Z",
        },
      },
    });

    expect(windows).toHaveLength(1);
    expect(windows[0]).toMatchObject({
      provider: "xai",
      label: "Week (credits)",
      usedPercent: 0,
      usedValue: 0,
      limitValue: 100,
    });
  });

  it("does not manufacture windows from missing or invalid limits", () => {
    expect(parseXaiUsage({})).toEqual([]);
    expect(
      parseXaiUsage({
        config: {
          creditUsagePercent: "invalid",
          productUsage: [{ product: "GrokBuild", usagePercent: null }],
          onDemandCap: { val: 0 },
          onDemandUsed: { val: 4 },
        },
      }),
    ).toEqual([]);
  });
});
