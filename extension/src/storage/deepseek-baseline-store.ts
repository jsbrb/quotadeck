// DeepSeekBaselineStore (option B) — the persisted PEAK balance that turns
// DeepSeek's balance-only `/user/balance` surface into a meaningful wallet
// percentage.
//
// Why this exists (see providers/deepseek.ts): DeepSeek reports only REMAINING
// balances and no usage history, and `total_balance = granted + topped_up`, so
// nothing in a single response carries a denominator. The only honest way to
// build a "% of my money burned" gauge from balance-only data is to remember
// the highest balance ever observed locally and measure consumption against it.
//
// Persistence contract (SnapshotStore/QwenPlanStore validation pattern, AD-12):
// - The record `{currency, peak}` lives exclusively in the injected area under
//   `qd:deepseek-baseline`. ONE `write` keeps it atomic.
// - `currency` is the denomination the peak belongs to; a top-up in a different
//   currency is a different wallet, so the step restarts the peak for it rather
//   than mixing denominations.
// - `read` shape-validates stored bytes: anything that is not a valid record
//   reads as `undefined` ("no baseline yet"), never as garbage. `peak` must be
//   a finite, non-negative number.
// - This key is cycle state, not credentials: it sits OUTSIDE `qd:key:*`,
//   carries no secret, and the popup/desktop/tray never read it directly (the
//   refresh step folds it into `NormalizedUsage.wallet`).
//
// The area is injected (AD-1): production passes `BrowserApi.storage.local`
// (extension) / the desktop prefs area; tests pass the in-memory fake.
import type { StorageArea } from './key-store';

/** Storage key for the persisted DeepSeek peak-balance baseline. */
export const DEEPSEEK_BASELINE_STORAGE_KEY = 'qd:deepseek-baseline';

/** The persisted wallet denominator: highest `total_balance` seen, per currency. */
export interface WalletBaseline {
  /** ISO currency code of the peak (CNY or USD) — guards against mixing. */
  readonly currency: string;
  /** The peak remaining balance ever observed for that currency (>= 0, finite). */
  readonly peak: number;
}

function isWalletBaseline(value: unknown): value is WalletBaseline {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record.currency === 'string' &&
    typeof record.peak === 'number' &&
    Number.isFinite(record.peak) &&
    record.peak >= 0
  );
}

/** Typed wrapper over `qd:deepseek-baseline` — the KeyStore wrapper pattern. */
export class DeepSeekBaselineStore {
  constructor(private readonly local: StorageArea) {}

  /** Persists the baseline; one set() keeps the record atomic. */
  async write(record: WalletBaseline): Promise<void> {
    await this.local.set({ [DEEPSEEK_BASELINE_STORAGE_KEY]: record });
  }

  /** Reads the persisted baseline; `undefined` = no valid baseline yet. */
  async read(): Promise<WalletBaseline | undefined> {
    const value = (await this.local.get(DEEPSEEK_BASELINE_STORAGE_KEY))[DEEPSEEK_BASELINE_STORAGE_KEY];
    return isWalletBaseline(value) ? value : undefined;
  }
}
