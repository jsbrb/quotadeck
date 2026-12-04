// DeepSeek wallet baseline fold (option B) — turns a balance-only provider
// result into the derived `NormalizedUsage.wallet` the popup card, desktop
// segment and tray badge already consume.
//
// The problem this solves: DeepSeek `/user/balance` reports only REMAINING
// balances and no usage history, and `total_balance = granted + topped_up`, so
// no single response carries a denominator (see providers/deepseek.ts). The
// only honest gauge buildable from balance-only data measures consumption
// against the highest balance ever seen LOCALLY. `walletPeak` keeps that peak
// (a top-up raises it and resets consumption to 0), and `deriveWallet` renders
// `consumed = peak − remaining` as an uncapped share, omitted at a zero peak.
//
// The seed rule (migration friendliness): on the very first run after this
// change there is no persisted baseline, so `apply` falls back to the most
// recent known DeepSeek balance already in the cycle snapshot — `value` (the
// remaining figure) has always meant exactly that, under both the old and new
// schemas. That recovers a real prior reading (e.g. $2 before a $1.94 tick) so
// the bar can move on its first render instead of starting flat at 0%. A
// genuinely fresh install has nothing to seed and starts at 0%, which is honest.
//
// Providers stay pure (no I/O, provider-framework spec); this step is the
// storage-aware counterpart the composition roots run OUTSIDE the engine — the
// exact tick-level step pattern of QwenPlanStep / QwenQuotaStep (background.ts,
// refresh-loop.ts).
import type { NormalizedUsage, WalletUsage } from '../core/usage';
import { DeepSeekBaselineStore, type WalletBaseline } from '../storage/deepseek-baseline-store';
import { SnapshotStore } from '../storage/snapshot-store';
import type { WalletBudgetStore } from '../storage/wallet-budget-store';

/**
 * The persisted denominator for a balance reading: a same-currency peak is
 * monotonic non-decreasing (only a top-up, which lands as a HIGHER balance,
 * raises it); a missing baseline or a currency switch restarts it at the
 * current remaining figure.
 */
export function walletPeak(
  remaining: number,
  prev: WalletBaseline | undefined,
  currency: string,
): number {
  if (prev === undefined || prev.currency !== currency) {
    return remaining;
  }
  return Math.max(prev.peak, remaining);
}

/**
 * Renders the wallet block from the peak + current remaining balance. Pure and
 * deterministic: `total` is the peak denominator, `consumed` is never negative
 * (float drift below the peak clamps to 0), and `percentage` rides that consumed
 * share UNCAPPED — omitted when the peak is 0 (honest absence: an empty wallet
 * carries no meaningful share, the same rule the renderer already applies).
 */
export function deriveWallet(remaining: number, currency: string, peak: number): WalletUsage {
  const denominator = Math.max(peak, remaining); // the peak can never sit below what we still have
  const consumed = Math.max(0, denominator - remaining);
  return {
    currency,
    total: denominator,
    consumed,
    ...(denominator === 0 ? {} : { percentage: (consumed / denominator) * 100 }),
  };
}

/**
 * Renders the wallet block from a USER-DECLARED budget (option B follow-up).
 * This is the primary model when a budget is set: the denominator is the amount
 * the user loaded, so burn is exact and immediate and survives top-ups (the user
 * edits the budget when they reload). `consumed = budget − remaining`, clamped at
 * 0; if the balance sits at or above the budget (no burn yet, or a top-up the
 * user has not declared yet) it reads 0% with `total = max(budget, remaining)` so
 * the money line never lies. Pure and deterministic.
 */
export function deriveWalletFromBudget(remaining: number, currency: string, budget: number): WalletUsage {
  if (!Number.isFinite(budget) || budget <= 0) {
    // Defensive: the store refuses bad amounts; fall back to the peak builder.
    return deriveWallet(remaining, currency, remaining);
  }
  if (remaining >= budget) {
    return { currency, total: Math.max(budget, remaining), consumed: 0, percentage: 0 };
  }
  const consumed = budget - remaining;
  return { currency, total: budget, consumed, percentage: (consumed / budget) * 100 };
}

/** Storage ports the step reads/writes; both take the injected area in prod. */
export interface DeepSeekWalletStepDeps {
  readonly baseline: DeepSeekBaselineStore;
  /** Read-only here for the first-run seed; the root owns the cycle write. */
  readonly snapshots: SnapshotStore;
  /** User-declared wallet amount; when set it overrides the peak heuristic. */
  readonly budget: WalletBudgetStore;
}

/**
 * Enriches an ok DeepSeek usage with its baseline-derived wallet and persists
 * the (possibly raised) peak for the next tick. Non-deepseek entries, and any
 * entry without a monetary value + currency, pass through untouched — nothing
 * is synthesized where no figure exists.
 */
export class DeepSeekWalletStep {
  constructor(private readonly deps: DeepSeekWalletStepDeps) {}

  async apply(usage: NormalizedUsage): Promise<NormalizedUsage> {
    if (usage.providerId !== 'deepseek' || usage.value === undefined || usage.currency === undefined) {
      return usage;
    }
    const remaining = usage.value;
    const currency = usage.currency;

    // Baseline first; fall back to the snapshot seed only when nothing is
    // persisted yet, so the monotonic peak survives across ticks once seeded.
    let prev = await this.deps.baseline.read();
    if (prev === undefined) {
      prev = await this.seedBaseline(currency);
    }

    const peak = walletPeak(remaining, prev, currency);
    await this.deps.baseline.write({ currency, peak });

    // Budget precedence (option B follow-up): a user-declared amount is the
    // exact denominator; the peak heuristic is the automatic fallback.
    const budget = await this.deps.budget.read('deepseek');
    const wallet =
      budget !== undefined
        ? deriveWalletFromBudget(remaining, currency, budget.amount)
        : deriveWallet(remaining, currency, peak);
    return { ...usage, wallet };
  }

  /** Most recent known DeepSeek balance, used once to bootstrap the peak. */
  private async seedBaseline(currency: string): Promise<WalletBaseline | undefined> {
    const snapshot = await this.deps.snapshots.read();
    const seed = snapshot?.lastKnown?.deepseek?.usage;
    if (seed !== undefined && seed.value !== undefined && seed.currency === currency) {
      return { currency, peak: seed.value };
    }
    return undefined;
  }
}
