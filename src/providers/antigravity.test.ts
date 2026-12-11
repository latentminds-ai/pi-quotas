import { promisify } from "node:util";
import { AuthStorage } from "@mariozechner/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROVIDER_FETCHERS } from "./fetch.js";

const run = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (load) => {
  const actual = await load<typeof import("node:child_process")>();
  return { ...actual, execFile: Object.assign(vi.fn(), { [promisify.custom]: run }) };
});

const auth = AuthStorage.inMemory({});
const fetchQuotas = (signal?: AbortSignal) => PROVIDER_FETCHERS["google-antigravity"](auth, signal);

function respond(groups: unknown[]) {
  run.mockResolvedValueOnce({ stdout: "agy version 1.5.22\n" });
  run.mockResolvedValueOnce({ stdout: JSON.stringify({
    status: "SUCCESS", command: { name: "usage", data: { groups } },
  }) });
}

beforeEach(() => {
  vi.spyOn(auth, "getApiKey").mockRejectedValue(new Error("Unexpected Pi token access"));
  vi.spyOn(auth, "get").mockImplementation(() => { throw new Error("Unexpected Pi credential access"); });
});
afterEach(() => {
  run.mockReset();
  vi.restoreAllMocks();
});

describe("Antigravity CLI account quotas", () => {
  it("requests the official usage report and preserves each shared group and window", async () => {
    respond([
      { name: "Gemini Models", buckets: [
        { window: "weekly", name: "Weekly Limit Remaining", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
      ] },
      { name: "Claude and GPT models", buckets: [
        { window: "5h", name: "5-Hour Limit Remaining", remaining_fraction: 0, reset_time: "2026-12-12T12:00:00Z" },
        { window: "weekly", name: "Weekly Limit Remaining", remaining_fraction: 0.75 },
      ] },
    ]);
    const result = await fetchQuotas();
    expect(run.mock.calls.map(([file, args]) => [file, args])).toEqual([
      ["agy", ["--version"]], ["agy", ["usage", "--json"]],
    ]);
    expect(result).toMatchObject({ success: true, data: { provider: "google-antigravity", windows: [
      { label: "Gemini Models · weekly", windowSeconds: 604800, usedPercent: 0, resetsAt: new Date(0) },
      { label: "Claude and GPT models · 5h", windowSeconds: 18000, usedPercent: 100, limited: true, resetsAt: new Date("2026-12-12T12:00:00Z") },
      { label: "Claude and GPT models · weekly", usedPercent: 25, resetsAt: new Date(0) },
    ] } });
    expect(auth.getApiKey).not.toHaveBeenCalled();
    expect(auth.get).not.toHaveBeenCalled();
  });

  it("ignores disabled, missing, amount-only, and out-of-range fractions", async () => {
    respond([{ name: "Gemini Models", buckets: [
      { window: "5h", disabled: true, remaining_fraction: 0.5 },
      ...[undefined, null, "", "0.5", -1, 1.01].map((remaining_fraction) => ({
        window: "weekly", remaining_fraction, remaining_amount: 20,
      })),
    ] }]);
    expect(await fetchQuotas()).toMatchObject({ success: true, data: { windows: [] } });
  });

  it("returns a setup hint for absent and older CLIs without trying a prompt", async () => {
    run.mockRejectedValueOnce(Object.assign(new Error(), { code: "ENOENT" }));
    run.mockResolvedValueOnce({ stdout: "1.5.21" });
    for (let i = 0; i < 2; i++) {
      expect(await fetchQuotas()).toMatchObject({ success: false, error: { kind: "config" } });
    }
    expect(run.mock.calls.map(([, args]) => args)).toEqual([["--version"], ["--version"]]);
  });

  it.each(["cancelled", "timeout"])("aborts an in-flight CLI process on %s", async (kind) => {
    const caller = new AbortController();
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    run.mockImplementationOnce((_file, _args, { signal }) =>
      new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
    );

    const pending = fetchQuotas(caller.signal);
    if (kind === "timeout") deadline.abort();
    else caller.abort();
    expect(await pending).toMatchObject({ success: false, error: { kind } });
    expect(timeout).toHaveBeenCalledWith(15_000);
  });

  it("reports invalid output and distinguishes cancellation from CLI setup errors", async () => {
    run.mockResolvedValueOnce({ stdout: "1.5.23" }).mockResolvedValueOnce({ stdout: "invalid" });
    expect(await fetchQuotas()).toMatchObject({ success: false, error: { kind: "network" } });
    run.mockRejectedValueOnce(new Error("Sensitive diagnostic"));
    expect(await fetchQuotas(AbortSignal.abort())).toMatchObject({ success: false, error: { kind: "cancelled" } });
  });
});
