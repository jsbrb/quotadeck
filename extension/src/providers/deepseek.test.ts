import { describe, expect, it } from 'vitest';
import { DeepSeekProvider } from './deepseek';

// hito-13 WU-A (reworked, option B) — DeepSeek pay-as-you-go parsing.
//
// DeepSeek exposes ONLY the current balance on /user/balance: per the official
// contract `total_balance = granted_balance + topped_up_balance` (both figures
// are REMAINING amounts, not what was ever loaded). So `topped_up + granted −
// total_balance` is identically 0 — a consumed/percentage derived inside this
// pure provider would ALWAYS read 0% and draw an empty bar. The provider now
// parses the raw remaining balance + currency only; the wallet percentage is
// computed later by refresh/deepseek-baseline.ts against a locally persisted
// PEAK (the only way to build a meaningful denominator from balance-only data).
// Bodies mirror the live capture (2026-10-25, docs/spike/endpoints.md): ALL
// monetary figures arrive as decimal STRINGS.
const liveCapture = {
  is_available: true,
  balance_infos: [
    { currency: 'USD', total_balance: '2.00', granted_balance: '0.00', topped_up_balance: '2.00' },
  ],
};

describe('DeepSeekProvider (option B — raw balance, no derived wallet)', () => {
  it('parses the live-captured USD body into a bare balance — NO wallet', () => {
    const parse = new DeepSeekProvider().parsePage(liveCapture, null);
    expect(parse.done).toBe(true);
    if (parse.done) {
      expect(parse.usage.providerId).toBe('deepseek');
      expect(parse.usage.kind).toBe('balance');
      expect(parse.usage.value).toBe(2);
      expect(parse.usage.currency).toBe('USD');
      expect(parse.usage.fetchedAt).toBe(0); // engine stamps the fold time (AD-1)
      // The provider can never know the wallet denominator — the baseline step
      // owns it. The parsed usage carries no wallet at all.
      expect(parse.usage.wallet).toBeUndefined();
    }
  });

  it('parses the CNY variant with its own denomination', () => {
    const parse = new DeepSeekProvider().parsePage(
      {
        is_available: true,
        balance_infos: [
          { currency: 'CNY', total_balance: '9.00', granted_balance: '1.00', topped_up_balance: '8.00' },
        ],
      },
      null,
    );
    expect(parse.done).toBe(true);
    if (parse.done) {
      expect(parse.usage.value).toBe(9);
      expect(parse.usage.currency).toBe('CNY');
      expect(parse.usage.wallet).toBeUndefined();
    }
  });

  it('converts the decimal-STRING balance to a number', () => {
    const parse = new DeepSeekProvider().parsePage(
      {
        is_available: true,
        balance_infos: [{ currency: 'USD', total_balance: '123.45', granted_balance: '0.55', topped_up_balance: '122.90' }],
      },
      null,
    );
    expect(parse.done).toBe(true);
    if (parse.done) {
      expect(parse.usage.value).toBe(123.45);
    }
  });

  it('ignores granted/topped_up fields entirely — present, absent, or garbage', () => {
    // total_balance is the ONLY monetary figure the provider consumes; granted
    // and topped_up cannot yield a denominator (they sum to total_balance), so
    // the parser never reads them. A body missing both still parses.
    const parse = new DeepSeekProvider().parsePage(
      { is_available: true, balance_infos: [{ currency: 'USD', total_balance: '5.00' }] },
      null,
    );
    expect(parse.done).toBe(true);
    if (parse.done) {
      expect(parse.usage.value).toBe(5);
      expect(parse.usage.wallet).toBeUndefined();
    }
  });

  it('parses only the FIRST balance_infos entry', () => {
    const parse = new DeepSeekProvider().parsePage(
      {
        is_available: true,
        balance_infos: [
          { currency: 'USD', total_balance: '2.00', granted_balance: '0.00', topped_up_balance: '2.00' },
          { currency: 'CNY', total_balance: '999.00', granted_balance: '0.00', topped_up_balance: '999.00' },
        ],
      },
      null,
    );
    expect(parse.done).toBe(true);
    if (parse.done) {
      expect(parse.usage.currency).toBe('USD');
      expect(parse.usage.value).toBe(2);
    }
  });

  it('renders is_available: false as a STATE, not an error — the balance still parses', () => {
    const parse = new DeepSeekProvider().parsePage({ ...liveCapture, is_available: false }, null);
    expect(parse.done).toBe(true);
    if (parse.done) {
      expect(parse.usage.value).toBe(2);
    }
  });

  it.each([
    ['the body is not an object', 'garbage'],
    ['balance_infos is missing', { is_available: true }],
    ['balance_infos is not an array', { is_available: true, balance_infos: 'none' }],
    ['balance_infos is empty', { is_available: true, balance_infos: [] }],
    ['the first entry is not an object', { is_available: true, balance_infos: [42] }],
    [
      'the first entry misses total_balance',
      { is_available: true, balance_infos: [{ currency: 'USD', granted_balance: '0.00' }] },
    ],
    [
      'the first entry misses currency',
      { is_available: true, balance_infos: [{ total_balance: '2.00', granted_balance: '0.00' }] },
    ],
    [
      'total_balance is non-string garbage',
      { is_available: true, balance_infos: [{ currency: 'USD', total_balance: { cents: 200 } }] },
    ],
    [
      'total_balance is an unparseable string',
      { is_available: true, balance_infos: [{ currency: 'USD', total_balance: 'many' }] },
    ],
  ])('throws an explicit endpoint+field error when %s', (_label, body) => {
    expect(() => new DeepSeekProvider().parsePage(body, null)).toThrow(/user\/balance/);
  });

  it('builds the documented GET /user/balance request with no query', () => {
    const request = new DeepSeekProvider().firstRequest({});
    expect(request.method).toBe('GET');
    expect(request.url).toBe('https://api.deepseek.com/user/balance');
    expect(request.query).toBeUndefined();
  });
});
