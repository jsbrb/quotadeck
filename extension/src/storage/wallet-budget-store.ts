// WalletBudgetStore (option B follow-up) — the user-declared wallet amount
// (loaded / budget) that gives DeepSeek's balance-only endpoint a stable,
// meaningful denominator.
//
// Why it exists: DeepSeek `/user/balance` reports only the REMAINING balance and
// no usage history, and `total_balance = granted + topped_up`, so there is no
// API-supplied denominator (see providers/deepseek.ts and refresh/deepseek-baseline.ts).
// The automatic peak heuristic starts flat at the current balance and resets on
// every top-up, so it can never show burn retroactively ("I loaded $12, spent
// $0.20" still reads 0%). A budget the user enters once (updated on top-up)
// makes `% = (budget − remaining) / budget` exact and immediate.
//
// Persistence contract (the KeyStore/SnapshotStore wrapper pattern, AD-12):
// - ONE `{amount}` record per provider under `qd:wallet-budget:{providerId}`,
//   in the injected area. `amount` must be a finite number > 0.
// - `read` shape-validates stored bytes: anything not a valid record reads as
//   `undefined` ("no budget"), never garbage. `write` refuses a non-positive /
//   non-finite amount so storage can never hold a broken denominator.
// - Cycle/preference state, not credentials: sits OUTSIDE `qd:key:*`.
import type { ProviderId } from '../core/provider';
import type { StorageArea } from './key-store';

/** Storage namespace for per-provider wallet budgets: `qd:wallet-budget:{id}`. */
export const WALLET_BUDGET_STORAGE_PREFIX = 'qd:wallet-budget:';

/** The user-declared denominator for a pay-as-you-go wallet, in its currency. */
export interface WalletBudget {
  readonly amount: number;
}

function isWalletBudget(value: unknown): value is WalletBudget {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return typeof record.amount === 'number' && Number.isFinite(record.amount) && record.amount > 0;
}

/** Typed wrapper over `qd:wallet-budget:{providerId}` — the KeyStore pattern. */
export class WalletBudgetStore {
  constructor(private readonly local: StorageArea) {}

  private storageKey(providerId: ProviderId): string {
    return `${WALLET_BUDGET_STORAGE_PREFIX}${providerId}`;
  }

  /** Reads a provider's budget; `undefined` = no valid budget stored. */
  async read(providerId: ProviderId): Promise<WalletBudget | undefined> {
    const key = this.storageKey(providerId);
    const value = (await this.local.get(key))[key];
    return isWalletBudget(value) ? value : undefined;
  }

  /** Persists a budget; refuses a non-positive/non-finite amount (bad denominator). */
  async write(providerId: ProviderId, budget: WalletBudget): Promise<void> {
    if (!Number.isFinite(budget.amount) || budget.amount <= 0) {
      throw new Error(`Refusing to store a non-positive wallet budget for ${providerId}`);
    }
    await this.local.set({ [this.storageKey(providerId)]: { amount: budget.amount } });
  }

  /** Removes a provider's budget — the wallet falls back to the peak heuristic. */
  async clear(providerId: ProviderId): Promise<void> {
    await this.local.remove(this.storageKey(providerId));
  }
}
