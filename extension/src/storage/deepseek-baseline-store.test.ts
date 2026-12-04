// DeepSeekBaselineStore tests (option B). Hermetic node-env suite over the
// FakeBrowser local area — the SnapshotStore/QwenPlanStore validation pattern:
// reads are shape-validated, invalid bytes read as undefined ("no baseline").
import { beforeEach, describe, expect, it } from 'vitest';
import { FakeBrowser } from '../testing/fake-browser';
import {
  DEEPSEEK_BASELINE_STORAGE_KEY,
  DeepSeekBaselineStore,
  type WalletBaseline,
} from './deepseek-baseline-store';

describe('DeepSeekBaselineStore — qd:deepseek-baseline round-trip', () => {
  let browser: FakeBrowser;
  let store: DeepSeekBaselineStore;

  beforeEach(() => {
    browser = new FakeBrowser();
    store = new DeepSeekBaselineStore(browser.local);
  });

  it('round-trips {currency, peak} under qd:deepseek-baseline only', async () => {
    const record: WalletBaseline = { currency: 'USD', peak: 2 };
    await store.write(record);

    expect(await store.read()).toEqual(record);
    expect(browser.local.snapshot()).toEqual({ [DEEPSEEK_BASELINE_STORAGE_KEY]: record });
  });

  it('reads undefined when nothing is stored yet', async () => {
    expect(await store.read()).toBeUndefined();
  });

  it('a later write overwrites the single peak record (currency switch, top-up)', async () => {
    await store.write({ currency: 'USD', peak: 2 });
    await store.write({ currency: 'CNY', peak: 50 });

    expect(await store.read()).toEqual({ currency: 'CNY', peak: 50 });
    expect(Object.keys(browser.local.snapshot())).toEqual([DEEPSEEK_BASELINE_STORAGE_KEY]);
  });

  it.each([
    ['the record is not an object', 'baseline-string'],
    ['the record is null', null],
    ['currency is not a string', { currency: 840, peak: 2 }],
    ['peak is a string', { currency: 'USD', peak: '2.00' }],
    ['peak is NaN', { currency: 'USD', peak: Number.NaN }],
    ['peak is Infinity', { currency: 'USD', peak: Number.POSITIVE_INFINITY }],
    ['peak is negative', { currency: 'USD', peak: -1 }],
  ])('reads undefined when %s (never garbage into the tick)', async (_label, value) => {
    await browser.local.set({ [DEEPSEEK_BASELINE_STORAGE_KEY]: value });
    expect(await store.read()).toBeUndefined();
  });

  it('a zero peak is a VALID baseline (fully-burned wallet denominator)', async () => {
    await store.write({ currency: 'USD', peak: 0 });
    expect(await store.read()).toEqual({ currency: 'USD', peak: 0 });
  });
});
