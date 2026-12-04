// DeepSeekWalletStep tests (option B). The fold that turns a raw DeepSeek
// balance into the wallet the UI already renders, against a persisted (or
// snapshot-seeded) peak. Hermetic over the FakeBrowser local area.
import { beforeEach, describe, expect, it } from 'vitest';
import type { NormalizedUsage } from '../core/usage';
import { FakeBrowser } from '../testing/fake-browser';
import { DeepSeekBaselineStore } from '../storage/deepseek-baseline-store';
import { SnapshotStore } from '../storage/snapshot-store';
import { WalletBudgetStore } from '../storage/wallet-budget-store';
import { deriveWallet, DeepSeekWalletStep, walletPeak } from './deepseek-baseline';

function deepseekUsage(partial: Partial<NormalizedUsage> & { value?: number; currency?: string }): NormalizedUsage {
  return {
    providerId: 'deepseek',
    kind: 'balance',
    fetchedAt: 0,
    ...partial,
  } as NormalizedUsage;
}

describe('walletPeak (pure denominator rule)', () => {
  it('restarts at the current balance when there is no baseline', () => {
    expect(walletPeak(1.94, undefined, 'USD')).toBe(1.94);
  });

  it('restarts at the current balance when the currency switched', () => {
    expect(walletPeak(8, { currency: 'USD', peak: 2 }, 'CNY')).toBe(8);
  });

  it('is monotonic non-decreasing for a same-currency drop', () => {
    expect(walletPeak(1, { currency: 'USD', peak: 2 }, 'USD')).toBe(2);
  });

  it('a higher balance (top-up) raises the peak', () => {
    expect(walletPeak(5, { currency: 'USD', peak: 2 }, 'USD')).toBe(5);
  });
});

describe('deriveWallet (pure wallet block)', () => {
  it('measures consumed against the peak with the percentage share', () => {
    expect(deriveWallet(1.94, 'USD', 2)).toEqual({
      currency: 'USD',
      total: 2,
      consumed: expect.closeTo(0.06, 10),
      percentage: expect.closeTo(3, 10),
    });
  });

  it('never reports a negative consumed even if the peak sits below remaining', () => {
    // Defensive: the caller passes the peak from walletPeak (>= remaining), but
    // the pure builder clamps regardless — no signed money, no signed percent.
    const wallet = deriveWallet(3, 'USD', 2);
    expect(wallet.consumed).toBe(0);
    expect(wallet.percentage).toBe(0);
    expect(wallet.total).toBe(3); // the denominator never sits below what we have
  });

  it('omits percentage at a zero peak (honest absence, no division by zero)', () => {
    const wallet = deriveWallet(0, 'USD', 0);
    expect(wallet).toEqual({ currency: 'USD', total: 0, consumed: 0 });
    expect('percentage' in wallet).toBe(false);
  });
});

describe('DeepSeekWalletStep.apply', () => {
  let browser: FakeBrowser;
  let baseline: DeepSeekBaselineStore;
  let snapshots: SnapshotStore;
  let budget: WalletBudgetStore;
  let step: DeepSeekWalletStep;

  beforeEach(() => {
    browser = new FakeBrowser();
    baseline = new DeepSeekBaselineStore(browser.local);
    snapshots = new SnapshotStore(browser.local);
    budget = new WalletBudgetStore(browser.local);
    step = new DeepSeekWalletStep({ baseline, snapshots, budget });
  });

  it('first run with no baseline and no seed starts flat at 0% (peak = current)', async () => {
    const usage = await step.apply(deepseekUsage({ value: 1.94, currency: 'USD' }));

    expect(usage.wallet).toEqual({
      currency: 'USD',
      total: 1.94,
      consumed: 0,
      percentage: 0,
    });
    expect(await baseline.read()).toEqual({ currency: 'USD', peak: 1.94 });
  });

  it('seeds the peak from the previous snapshot balance so the bar moves on tick one', async () => {
    // A prior cycle already recorded a $2 remaining balance (lastKnown) — the
    // pre-change snapshot still carries it under `value`.
    await snapshots.write({
      results: { deepseek: { status: 'ok', usage: deepseekUsage({ value: 2, currency: 'USD' }) } },
    });

    const usage = await step.apply(deepseekUsage({ value: 1.94, currency: 'USD' }));

    expect(usage.wallet).toEqual({
      currency: 'USD',
      total: 2,
      consumed: expect.closeTo(0.06, 10),
      percentage: expect.closeTo(3, 10),
    });
    expect(await baseline.read()).toEqual({ currency: 'USD', peak: 2 });
  });

  it('a later drop keeps the seeded peak (consumed grows, baseline holds)', async () => {
    await baseline.write({ currency: 'USD', peak: 2 });
    await snapshots.write({
      results: { deepseek: { status: 'ok', usage: deepseekUsage({ value: 1.94, currency: 'USD' }) } },
    });

    const usage = await step.apply(deepseekUsage({ value: 1, currency: 'USD' }));

    expect(usage.wallet).toEqual({
      currency: 'USD',
      total: 2,
      consumed: 1,
      percentage: 50,
    });
    expect(await baseline.read()).toEqual({ currency: 'USD', peak: 2 });
  });

  it('a top-up raises the peak and resets consumption to 0%', async () => {
    await baseline.write({ currency: 'USD', peak: 2 });

    const usage = await step.apply(deepseekUsage({ value: 5, currency: 'USD' }));

    expect(usage.wallet).toEqual({ currency: 'USD', total: 5, consumed: 0, percentage: 0 });
    expect(await baseline.read()).toEqual({ currency: 'USD', peak: 5 });
  });

  it('a currency switch restarts the peak in the new denomination (no mixing)', async () => {
    await baseline.write({ currency: 'USD', peak: 2 });

    const usage = await step.apply(deepseekUsage({ value: 8, currency: 'CNY' }));

    expect(usage.wallet).toEqual({ currency: 'CNY', total: 8, consumed: 0, percentage: 0 });
    expect(await baseline.read()).toEqual({ currency: 'CNY', peak: 8 });
  });

  it('a user budget overrides the peak and gives the exact burn immediately', async () => {
    await budget.write('deepseek', { amount: 12 });

    const usage = await step.apply(deepseekUsage({ value: 11.8, currency: 'USD' }));

    expect(usage.wallet).toEqual({
      currency: 'USD',
      total: 12,
      consumed: expect.closeTo(0.2, 10),
      percentage: expect.closeTo(1.6666666667, 6),
    });
  });

  it('a budget beats a lower recorded peak (exact denominator wins)', async () => {
    await baseline.write({ currency: 'USD', peak: 2 });
    await budget.write('deepseek', { amount: 12 });

    const usage = await step.apply(deepseekUsage({ value: 11, currency: 'USD' }));

    // Peak would clamp to 0 here (remaining > peak); the budget gives 1/12.
    expect(usage.wallet).toEqual({
      currency: 'USD',
      total: 12,
      consumed: 1,
      percentage: expect.closeTo(8.3333333333, 6),
    });
  });

  it('balance at or above the budget reads 0% with an honest total', async () => {
    await budget.write('deepseek', { amount: 12 });

    const atBudget = await step.apply(deepseekUsage({ value: 12, currency: 'USD' }));
    expect(atBudget.wallet).toEqual({ currency: 'USD', total: 12, consumed: 0, percentage: 0 });

    const overBudget = await step.apply(deepseekUsage({ value: 13, currency: 'USD' }));
    // Top-up beyond the declared budget: 0% and total tracks the real balance.
    expect(overBudget.wallet).toEqual({ currency: 'USD', total: 13, consumed: 0, percentage: 0 });
  });

  it('clearing the budget falls back to the peak heuristic', async () => {
    await baseline.write({ currency: 'USD', peak: 2 });
    await budget.write('deepseek', { amount: 12 });
    await budget.clear('deepseek');

    const usage = await step.apply(deepseekUsage({ value: 1, currency: 'USD' }));

    expect(usage.wallet).toEqual({ currency: 'USD', total: 2, consumed: 1, percentage: 50 });
  });

  it('passes a non-deepseek usage through untouched (same reference)', async () => {
    const zai: NormalizedUsage = { providerId: 'zai', kind: 'balance', value: 5, currency: 'USD', fetchedAt: 0 };
    const out = await step.apply(zai);
    expect(out).toBe(zai);
    expect(await baseline.read()).toBeUndefined();
  });

  it('passes a deepseek usage with no monetary value through — nothing synthesized', async () => {
    const bare = deepseekUsage({});
    const out = await step.apply(bare);
    expect(out).toBe(bare);
    expect(out.wallet).toBeUndefined();
    expect(await baseline.read()).toBeUndefined();
  });
});
