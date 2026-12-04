// WalletBudgetStore tests (option B follow-up). Hermetic node-env suite over
// the FakeBrowser local area — the SnapshotStore/QwenPlanStore validation pattern.
import { beforeEach, describe, expect, it } from 'vitest';
import { FakeBrowser } from '../testing/fake-browser';
import {
  WalletBudgetStore,
  WALLET_BUDGET_STORAGE_PREFIX,
} from './wallet-budget-store';

describe('WalletBudgetStore — qd:wallet-budget:{provider} round-trip', () => {
  let browser: FakeBrowser;
  let store: WalletBudgetStore;

  beforeEach(() => {
    browser = new FakeBrowser();
    store = new WalletBudgetStore(browser.local);
  });

  it('round-trips a positive amount under the provider-scoped key only', async () => {
    await store.write('deepseek', { amount: 12 });

    expect(await store.read('deepseek')).toEqual({ amount: 12 });
    expect(browser.local.snapshot()).toEqual({ [`${WALLET_BUDGET_STORAGE_PREFIX}deepseek`]: { amount: 12 } });
  });

  it('reads undefined when nothing is stored yet', async () => {
    expect(await store.read('deepseek')).toBeUndefined();
  });

  it('keeps providers independent', async () => {
    await store.write('deepseek', { amount: 12 });
    await store.write('zai', { amount: 100 });

    expect(await store.read('deepseek')).toEqual({ amount: 12 });
    expect(await store.read('zai')).toEqual({ amount: 100 });
    await store.clear('deepseek');
    expect(await store.read('deepseek')).toBeUndefined();
    expect(await store.read('zai')).toEqual({ amount: 100 });
  });

  it('clear removes the record', async () => {
    await store.write('deepseek', { amount: 8.5 });
    await store.clear('deepseek');
    expect(await store.read('deepseek')).toBeUndefined();
    expect(browser.local.snapshot()).toEqual({});
  });

  it.each([
    ['the record is not an object', 'budget-string'],
    ['the record is null', null],
    ['amount is a string', { amount: '12.00' }],
    ['amount is NaN', { amount: Number.NaN }],
    ['amount is Infinity', { amount: Number.POSITIVE_INFINITY }],
    ['amount is zero', { amount: 0 }],
    ['amount is negative', { amount: -5 }],
  ])('reads undefined when %s (never a broken denominator)', async (_label, value) => {
    await browser.local.set({ [`${WALLET_BUDGET_STORAGE_PREFIX}deepseek`]: value });
    expect(await store.read('deepseek')).toBeUndefined();
  });

  it.each([
    ['zero', 0],
    ['negative', -1],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
  ])('refuses to write a %s amount', async (_label, amount) => {
    await expect(store.write('deepseek', { amount })).rejects.toThrow(/non-positive wallet budget/);
    expect(await store.read('deepseek')).toBeUndefined();
  });
});
