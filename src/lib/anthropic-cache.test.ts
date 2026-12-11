import { AuthStorage } from "@mariozechner/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearQuotaCache, fetchProviderQuotas } from "./quotas.js";

const minute = 60_000;
const http = vi.fn<typeof fetch>();
let token: string | undefined;
const auth = AuthStorage.inMemory();
const load = (force = false) => fetchProviderQuotas(auth, "anthropic", { force });
const snapshot = (used: number) => Response.json({ five_hour: { utilization: used } });
const limited = (retryAfter: string) => new Response("", {
  status: 429, headers: { "Retry-After": retryAfter },
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  vi.stubEnv("PI_QUOTAS_ANTHROPIC_OAUTH_TOKEN", "");
  vi.stubGlobal("fetch", http);
  token = "account-a";
  vi.spyOn(auth, "getApiKey").mockImplementation(async () => token);
});

afterEach(() => {
  clearQuotaCache();
  http.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("Anthropic quota refresh", () => {
  it("isolates fresh and stale results across logout, direct keys and quota-token overrides", async () => {
    http.mockResolvedValueOnce(snapshot(12));
    expect((await load()).success).toBe(true);
    token = undefined;
    expect(await load()).toMatchObject({ error: { kind: "config" } });
    token = "sk-ant-api03-direct";
    expect(await load(true)).toMatchObject({ error: { kind: "not_applicable" } });
    vi.stubEnv("PI_QUOTAS_ANTHROPIC_OAUTH_TOKEN", "account-b");
    http.mockResolvedValueOnce(limited("30"));
    expect(await load()).toMatchObject({ error: { kind: "rate_limited" } });
    expect(http).toHaveBeenCalledTimes(2);
  });

  it("keeps five-minute freshness and bounds stale data during a longer cooldown", async () => {
    http.mockResolvedValueOnce(snapshot(8)).mockResolvedValueOnce(limited("3600"));
    const first = await load();
    vi.advanceTimersByTime(4 * minute);
    expect(await load()).toBe(first);
    vi.advanceTimersByTime(minute);
    expect(await load()).toBe(first);
    expect(await load(true)).toBe(first);
    vi.advanceTimersByTime(10 * minute);
    expect(await load(true)).toMatchObject({ error: { kind: "rate_limited" } });
    expect(http).toHaveBeenCalledTimes(2);
  });

  it.each(["20", "Thu, 01 Jan 2026 00:00:20 GMT"])("honors Retry-After %s for manual and automatic refresh", async header => {
    http.mockResolvedValueOnce(limited(header)).mockResolvedValueOnce(snapshot(10));
    const first = await load();
    expect(first).toMatchObject({ error: { kind: "rate_limited" } });
    vi.advanceTimersByTime(19_999);
    expect(await load(true)).toBe(first);
    expect(http).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect((await load()).success).toBe(true);
  });

  it("backs off for five minutes when Retry-After is unusable and lets other accounts refresh", async () => {
    http.mockResolvedValueOnce(limited("unknown")).mockResolvedValueOnce(snapshot(9))
      .mockResolvedValueOnce(snapshot(14));
    const a = await load();
    token = "account-b";
    expect((await load()).success).toBe(true);
    token = "account-a";
    vi.advanceTimersByTime(5 * minute - 1);
    expect(await load(true)).toBe(a);
    vi.advanceTimersByTime(1);
    expect((await load()).success).toBe(true);
  });

  it("only falls back for transient errors and discards the snapshot after rejection", async () => {
    http.mockResolvedValueOnce(snapshot(10)).mockResolvedValueOnce(new Response("", { status: 503 }))
      .mockResolvedValueOnce(new Response("", { status: 401 })).mockRejectedValueOnce(Error("offline"));
    const first = await load();
    expect(await load(true)).toBe(first);
    expect(await load(true)).toMatchObject({ error: { kind: "http" } });
    expect(await load(true)).toMatchObject({ error: { kind: "network" } });
  });

  it("shares concurrent refreshes and keeps late completions isolated", async () => {
    let finish!: (response: Response) => void;
    http.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce(snapshot(22));
    const a = load();
    const alsoA = load(true);
    await vi.waitFor(() => expect(http).toHaveBeenCalledTimes(1));
    token = "account-b";
    const b = await load();
    finish(snapshot(11));
    expect(await a).toBe(await alsoA);
    expect(await load()).toBe(b);
    expect(b).toMatchObject({ data: { windows: [{ usedPercent: 22 }] } });
  });
});
