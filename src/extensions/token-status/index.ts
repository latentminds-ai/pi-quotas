import type {
  ExtensionAPI,
  ExtensionContext,
  ThemeColor,
} from "@mariozechner/pi-coding-agent";
import {
  QUOTAS_CONFIG_UPDATED_EVENT,
  QUOTAS_EXTENSIONS_REGISTER_EVENT,
  QUOTAS_EXTENSIONS_REQUEST_EVENT,
  type QuotasConfigUpdatedPayload,
  configLoader,
} from "../../config.js";
import { aggregateAllSessions, formatCost } from "../../lib/session-tokens.js";

const EXTENSION_ID = "pi-quotas-token-status";
const REFRESH_INTERVAL_MS = 60_000;

/** Go tier limits (approximate, from docs) */
const GO_LIMITS = {
  rolling5h: 12, // $12 per 5 hours
  weekly: 30, // $30 per week
  monthly: 60, // $60 per month
} as const;

interface RollingWindowCosts {
  rolling5h: number;
  weekly: number;
  monthly: number;
}

function computeWindowTimestamps(now: Date): {
  since5h: Date;
  sinceWeekly: Date;
  sinceMonthly: Date;
} {
  return {
    since5h: new Date(now.getTime() - 5 * 60 * 60 * 1000),
    sinceWeekly: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000),
    sinceMonthly: new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000),
  };
}

async function computeRollingCosts(cwd?: string): Promise<RollingWindowCosts> {
  const now = new Date();
  const { since5h, sinceWeekly, sinceMonthly } = computeWindowTimestamps(now);

  // One pass over the widest window; the narrower windows are subsets of it.
  const monthly = await aggregateAllSessions({ cwd, since: sinceMonthly });
  const costSince = (since: Date): number =>
    monthly.bySession
      .filter((session) => session.created >= since)
      .reduce((total, session) => total + session.tokens.costTotal, 0);

  return {
    rolling5h: costSince(since5h),
    weekly: costSince(sinceWeekly),
    monthly: monthly.totals.costTotal,
  };
}

function formatWindowForStatus(
  theme: ExtensionContext["ui"]["theme"],
  label: string,
  cost: number,
  limit: number,
): string {
  const percent = limit > 0 ? Math.round((cost / limit) * 100) : 0;
  const costStr = formatCost(cost);

  // Color by usage level
  let color: ThemeColor;
  if (percent >= 90) {
    color = "error";
  } else if (percent >= 70) {
    color = "warning";
  } else {
    color = "dim";
  }

  return `${theme.fg(color, `${label}:`)}${theme.fg("accent", costStr)}`;
}

function formatTokenStatus(
  theme: ExtensionContext["ui"]["theme"],
  costs: RollingWindowCosts,
): string {
  const parts = [
    formatWindowForStatus(theme, "5h", costs.rolling5h, GO_LIMITS.rolling5h),
    formatWindowForStatus(theme, "wk", costs.weekly, GO_LIMITS.weekly),
    formatWindowForStatus(theme, "mo", costs.monthly, GO_LIMITS.monthly),
  ];
  return parts.join(" · ");
}

function isGoProvider(provider: string | undefined): boolean {
  if (!provider) return false;
  return provider === "opencode-go" || provider.startsWith("opencode-go/");
}

export default async function (pi: ExtensionAPI) {
  await configLoader.load();
  let enabled = configLoader.getConfig().tokenStatus;
  let currentContext: ExtensionContext | undefined;
  let refreshTimer: ReturnType<typeof setInterval> | undefined;
  let inFlight = false;
  let queued = false;
  let generation = 0;

  function stop(): void {
    clearInterval(refreshTimer);
    refreshTimer = undefined;
    queued = false;
    generation++;
  }

  // Pi's context getters and UI methods can throw after a session replacement.
  function retireContext(ctx: ExtensionContext): void {
    if (ctx !== currentContext) return;
    currentContext = undefined;
    stop();
  }

  async function refresh(): Promise<void> {
    const ctx = currentContext;
    if (!ctx || !refreshTimer) return;
    if (inFlight) {
      queued = true;
      return;
    }

    inFlight = true;
    const requestGeneration = generation;
    try {
      if (!ctx.hasUI) return;
      const costs = await computeRollingCosts(ctx.cwd).catch(() => undefined);
      if (requestGeneration !== generation || ctx !== currentContext || !ctx.hasUI) return;
      const ui = ctx.ui;
      const status = costs
        ? formatTokenStatus(ui.theme, costs)
        : ui.theme.fg("warning", "token tracking unavailable");
      ui.setStatus(EXTENSION_ID, status);
    } catch {
      retireContext(ctx);
    } finally {
      inFlight = false;
      if (queued) {
        queued = false;
        void refresh();
      }
    }
  }

  function configure(ctx: ExtensionContext): void {
    currentContext = ctx;
    try {
      if (!enabled || !isGoProvider(ctx.model?.provider) || !ctx.hasUI) {
        stop();
        if (ctx.hasUI) ctx.ui.setStatus(EXTENSION_ID, undefined);
        return;
      }
      if (!refreshTimer) {
        refreshTimer = setInterval(() => void refresh(), REFRESH_INTERVAL_MS);
        refreshTimer.unref?.();
      }
      void refresh();
    } catch {
      retireContext(ctx);
    }
  }

  pi.events.on(QUOTAS_CONFIG_UPDATED_EVENT, (data: unknown) => {
    enabled = (data as QuotasConfigUpdatedPayload).config.tokenStatus;
    if (currentContext) configure(currentContext);
  });

  pi.on("session_start", (_event, ctx) => {
    stop();
    configure(ctx);
  });
  pi.on("model_select", (_event, ctx) => configure(ctx));
  pi.on("turn_end", (_event, ctx) => configure(ctx));

  pi.on("session_shutdown", (_event, ctx) => {
    currentContext = undefined;
    stop();
    try {
      if (ctx.hasUI) ctx.ui.setStatus(EXTENSION_ID, undefined);
    } catch {
      // Pi may already have retired this session's UI.
    }
  });

  pi.events.on(QUOTAS_EXTENSIONS_REQUEST_EVENT, () => {
    if (configLoader.getConfig().tokenStatus) {
      pi.events.emit(QUOTAS_EXTENSIONS_REGISTER_EVENT, {
        feature: "tokenStatus",
      });
    }
  });
}
