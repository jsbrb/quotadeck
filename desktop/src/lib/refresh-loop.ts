// Desktop refresh loop — the composition root for the flyout webview.
//
// Desktop counterpart of the extension's background.ts tick (AD-1), composed
// from the SAME chrome-free pieces over the desktop platform adapters:
// registry → AllowlistNetworkClient over the plugin-http transport →
// RefreshEngine → qwen plan probe + token-plan quota steps → snapshot write.
//
// Why a local tick instead of importing background.ts: that module self-boots
// under `typeof chrome !== 'undefined'`, which is TRUE inside WebView2 (the
// Chromium runtime exposes a window.chrome global) and would crash the import
// constructing ChromeBrowserApi. Every piece imported here is chrome-free;
// buildDesktopTickQuery and the merge discipline below are pinned twins of
// the background.ts originals (same inputs, same outputs, same precedence).

import { SystemClock, type Clock } from "@shared/core/clock";
import type { ProviderId, UsageQuery } from "@shared/core/provider";
import type { ProviderRegistry } from "@shared/core/registry";
import type { QwenSite } from "@shared/core/qwen-sites";
import type { ZaiPlatform } from "@shared/core/zai-platforms";
import { AllowlistNetworkClient } from "@shared/network/client";
import type { Transport } from "@shared/network/transport";
import { createDefaultRegistry } from "@shared/providers";
import { DeepSeekWalletStep } from "@shared/refresh/deepseek-baseline";
import { classifyRefreshError } from "@shared/refresh/error-taxonomy";
import { RefreshEngine } from "@shared/refresh/engine";
import { QwenPlanStep } from "@shared/refresh/qwen-plan";
import { QwenQuotaStep } from "@shared/refresh/qwen-quota";
import { readBadgeProvider } from "@shared/storage/badge-provider-store";
import { DeepSeekBaselineStore } from "@shared/storage/deepseek-baseline-store";
import { KeyStore, type StorageArea } from "@shared/storage/key-store";
import { QwenPlanStore } from "@shared/storage/qwen-plan-store";
import { readQwenSite } from "@shared/storage/qwen-site-store";
import { SnapshotStore, type CycleSnapshot, type ProviderSnapshotEntry } from "@shared/storage/snapshot-store";
import { WalletBudgetStore } from "@shared/storage/wallet-budget-store";
import { readZaiPlatform } from "@shared/storage/zai-platform-store";

/**
 * OpenAI trailing cost window in seconds — pinned twin of the
 * background.ts product default (unused by the shipped registry today, kept
 * for parity so a future openai registration ticks identically).
 */
const OPENAI_WINDOW_SECONDS = 24 * 3_600;

/**
 * Pinned twin of background.buildTickQuery: the provider-agnostic tick query
 * from the injected clock and the stored platform/site selections (no
 * wall-clock reads inside provider logic).
 */
export function buildDesktopTickQuery(
  clock: Clock,
  zaiPlatform: ZaiPlatform,
  qwenSite: QwenSite,
): UsageQuery {
  const now = clock.now();
  const endTime = Math.floor(now / 1000);
  return {
    zaiPlatform,
    qwenSite,
    now,
    startTime: endTime - OPENAI_WINDOW_SECONDS,
    endTime,
  };
}

/** Injectable composition deps; production binds the desktop defaults. */
export interface DesktopTickDeps {
  /** Non-secret storage: preferences, plan cache, cycle snapshot. */
  readonly prefs: StorageArea;
  /** Secret storage: provider credentials (Windows Credential Manager). */
  readonly secrets: StorageArea;
  /** The desktop transport (plugin-http under the 7-host allowlist). */
  readonly transport: Transport;
  /** Time source for the query derivation and fetchedAt stamps. */
  readonly clock?: Clock;
  /** Override for tests; production uses createDefaultRegistry(). */
  readonly registry?: ProviderRegistry;
  /** Override for tests; production builds the steps over the same client. */
  readonly planStep?: QwenPlanStep;
  readonly quotaStep?: QwenQuotaStep;
  /**
   * Quarantine/backoff (post-incident rule): when true, the qwen plan probe
   * and token-plan quota steps are SKIPPED entirely — zero dispatches to
   * qwen hosts. The desktop must never again risk degrading the Chrome
   * extension through shared-account server-side rate control.
   */
  readonly qwenDisabled?: boolean;
}

export interface DesktopTickOutcome {
  readonly snapshot: CycleSnapshot;
  /** The badge-provider preference read this tick (tray icon render, WU-D). */
  readonly badgeProvider: ProviderId;
}

/**
 * One desktop tick: read the platform/site/badge preferences, derive the live
 * query, refresh every keyed provider sequentially (each outcome recorded),
 * merge the qwen plan probe and token-plan quota steps (error arm wins,
 * absent entry synthesizes — exact background.ts precedence), persist ONE
 * snapshot write, and return the fresh snapshot for the UI.
 */
export async function runDesktopRefreshTick(deps: DesktopTickDeps): Promise<DesktopTickOutcome> {
  const clock = deps.clock ?? new SystemClock();
  const prefs = deps.prefs;
  const registry = deps.registry ?? createDefaultRegistry();
  const client = () => new AllowlistNetworkClient(deps.transport);

  const zaiPlatform = await readZaiPlatform(prefs);
  const qwenSite = await readQwenSite(prefs);
  const badgeProvider = await readBadgeProvider(prefs);
  const query = buildDesktopTickQuery(clock, zaiPlatform, qwenSite);

  const engine = new RefreshEngine({
    registry,
    client: client(),
    keys: new KeyStore(deps.secrets),
    clock,
  });
  const planStep =
    deps.planStep ??
    new QwenPlanStep({
      client: client(),
      keys: new KeyStore(deps.secrets),
      store: new QwenPlanStore(prefs),
    });
  const quotaStep = deps.quotaStep ?? new QwenQuotaStep({ client: client(), keys: new KeyStore(deps.secrets) });

  const results: Partial<Record<ProviderId, ProviderSnapshotEntry>> = {};
  // DeepSeek wallet baseline (option B): the pure provider emits a raw balance
  // only; this step derives the wallet percentage against a locally persisted
  // PEAK (seeded once from the previous snapshot when no baseline exists) and
  // persists that peak. Composed OUTSIDE the engine, the exact plan/quota step
  // pattern; the snapshot store is shared with the cycle write so the seed reads
  // the PREVIOUS cycle before this tick overwrites it.
  const snapshots = new SnapshotStore(prefs);
  const walletStep = new DeepSeekWalletStep({ baseline: new DeepSeekBaselineStore(prefs), snapshots, budget: new WalletBudgetStore(prefs) });
  await engine.refreshAll(query, {
    onUsage: (usage) => {
      results[usage.providerId] = { status: "ok", usage };
    },
    onError: (providerId, error) => {
      console.error(
        `[quotadeck-desktop] ${providerId} refresh failed:`,
        error instanceof Error ? `${error.name}: ${error.message}` : error,
      );
      results[providerId] = { status: "error", errorClass: classifyRefreshError(error) };
    },
  });

  // DeepSeek wallet enrichment (option B): the registry leg already recorded a
  // raw balance entry for deepseek; fold it into a baseline-derived wallet here
  // so the strip segment / tray badge / persisted snapshot all carry the real
  // percentage. Runs BEFORE the qwenDisabled return so the quarantined cycle is
  // enriched too. A deepseek error entry is left untouched (the class wins).
  const deepseek = results.deepseek;
  if (deepseek !== undefined && deepseek.status === "ok") {
    results.deepseek = { status: "ok", usage: await walletStep.apply(deepseek.usage) };
  }

  // Quarantine (post-incident rule): with qwenDisabled, NEITHER qwen step
  // dispatches anything — the zai/deepseek registry legs already ran; the
  // cycle is persisted and returned so the strip stays honest.
  if (deps.qwenDisabled === true) {
    await snapshots.write({ results });
    const snapshot = await snapshots.read();
    return {
      snapshot: snapshot ?? { results },
      badgeProvider: badgeProvider,
    };
  }

  // Step failures degrade to a qwen error entry (absent arm only — a success
  // already recorded by refreshAll keeps winning), NEVER a whole-tick failure.
  try {
    const plan = await planStep.resolve(clock.now());
    if (plan !== undefined) {
      const entry = results.qwen;
      if (entry === undefined) {
        results.qwen = { status: "ok", usage: { providerId: "qwen", kind: "balance", plan, fetchedAt: clock.now() } };
      } else if (entry.status === "ok") {
        results.qwen = { status: "ok", usage: { ...entry.usage, plan } };
      }
    }
  } catch (error) {
    console.error("[quotadeck-desktop] qwen plan step failed:", error);
    if (results.qwen === undefined) {
      results.qwen = { status: "error", errorClass: classifyRefreshError(error) };
    }
  }

  try {
    const quota = await quotaStep.resolve(clock.now(), qwenSite);
    if (quota !== undefined) {
      const entry = results.qwen;
      if (entry === undefined) {
        results.qwen = { status: "ok", usage: { providerId: "qwen", kind: "balance", quota, fetchedAt: clock.now() } };
      } else if (entry.status === "ok") {
        results.qwen = { status: "ok", usage: { ...entry.usage, quota } };
      }
    }
  } catch (error) {
    console.error("[quotadeck-desktop] qwen quota step failed:", error);
    if (results.qwen === undefined) {
      results.qwen = { status: "error", errorClass: classifyRefreshError(error) };
    }
  }

  await snapshots.write({ results });
  const snapshot = await snapshots.read();
  return {
    snapshot: snapshot ?? { results },
    badgeProvider,
  };
}
