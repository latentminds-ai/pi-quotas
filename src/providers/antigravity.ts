import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { promisify } from "node:util";
import type { AuthStorage } from "@mariozechner/pi-coding-agent";
import type { QuotaWindow, QuotasResult } from "../types/quotas.js";

const run = promisify(execFile);
const provider = "google-antigravity";
const windowSeconds = new Map([["weekly", 7 * 24 * 3600], ["5h", 5 * 3600]]);

function supportsUsage(version: string): boolean {
  const match = /\b(?:v)?(\d+)\.(\d+)\.(\d+)\b/.exec(version);
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return major > 1 || (major === 1 && (minor > 5 || (minor === 5 && patch >= 22)));
}

function parseReport(output: string): QuotaWindow[] {
  const report = JSON.parse(output);
  const groups = report?.command?.data?.groups;
  if (report?.status !== "SUCCESS" || report.command?.name !== "usage" || !Array.isArray(groups)) {
    throw new Error("Invalid Antigravity CLI usage report");
  }

  const windows: QuotaWindow[] = [];
  for (const group of groups) {
    if (typeof group?.name !== "string" || !group.name.trim() || !Array.isArray(group.buckets)) {
      continue;
    }
    for (const bucket of group.buckets) {
      const fraction = bucket?.remaining_fraction;
      if (bucket?.disabled || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) {
        continue;
      }
      const period = bucket.window || bucket.name;
      if (typeof period !== "string" || !period.trim()) continue;

      const used = (1 - fraction) * 100;
      const reset = typeof bucket.reset_time === "string" ? Date.parse(bucket.reset_time) : NaN;
      windows.push({
        provider,
        label: `${group.name.trim()} · ${period.trim()}`,
        usedPercent: used,
        usedValue: used,
        limitValue: 100,
        resetsAt: new Date(reset > 0 ? reset : 0),
        windowSeconds: windowSeconds.get(period) ?? 0,
        limited: fraction === 0,
        showPace: false,
      });
    }
  }
  return windows;
}

export async function fetchAntigravityQuotas(
  _authStorage: AuthStorage,
  signal?: AbortSignal,
): Promise<QuotasResult> {
  const timeout = AbortSignal.timeout(15_000);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const options = { signal: combined, cwd: homedir(), maxBuffer: 512 * 1024, killSignal: "SIGKILL" as const };
  let output: string;
  try {
    combined.throwIfAborted();
    const { stdout: version } = await run("agy", ["--version"], options);
    if (!supportsUsage(version)) {
      return { success: false, error: { kind: "config", message: "Antigravity CLI 1.5.22 or later is required." } };
    }
    const { stdout } = await run("agy", ["usage", "--json"], options);
    output = stdout;
  } catch (error) {
    if (signal?.aborted) {
      return { success: false, error: { kind: "cancelled", message: "Antigravity CLI quota check cancelled." } };
    }
    if (timeout.aborted) {
      return { success: false, error: { kind: "timeout", message: "Antigravity CLI quota check timed out." } };
    }
    const missing = (error as NodeJS.ErrnoException)?.code === "ENOENT";
    const message = missing ? "Install Antigravity CLI 1.5.22 or later and make agy available on PATH."
      : "Antigravity CLI could not report quota. Sign in to agy with your Google account and check agy usage --json.";
    return { success: false, error: { kind: "config", message } };
  }

  try {
    return { success: true, data: { provider, windows: parseReport(output) } };
  } catch {
    return { success: false, error: { kind: "network", message: "Unexpected Antigravity CLI quota response." } };
  }
}
