// DeepSeek (api.deepseek.com) pay-as-you-go wallet provider (hito-13 WU-A;
// live capture 2026-10-25, spike evidence in docs/spike/endpoints.md).
//
// Endpoint: GET /user/balance with a Bearer key. DeepSeek exposes no
// usage-history endpoint — the balance is the only account surface, and ALL
// its monetary figures are decimal STRINGS denominated per `balance_infos`
// entry (CNY or USD). Only the FIRST balance_infos entry is parsed;
// `is_available: false` is a STATE, not an error — the figures still render.
//
// Why this provider returns NO `wallet` (option B rework): the official
// contract is `total_balance = granted_balance + topped_up_balance`, where
// `granted_balance` / `topped_up_balance` are the REMAINING (not original)
// amounts. So `topped_up + granted − total_balance` is identically 0: a
// consumed/percentage derived here from a single response would ALWAYS render
// 0% and an empty bar — which is exactly the bug this rework fixes. The
// provider therefore reports only the raw remaining `value` + `currency`; the
// wallet percentage is built downstream by refresh/deepseek-baseline.ts against
// a locally persisted PEAK balance, the only denominator balance-only data can
// support.
import type { PageParse, Provider, ProviderState, UsageQuery } from '../core/provider';
import type { ProviderRequest } from '../network/request';
import { asFiniteNumber, asObject } from './parse-utils';

const BALANCE_URL = 'https://api.deepseek.com/user/balance';

export class DeepSeekProvider implements Provider {
  readonly id = 'deepseek' as const;
  readonly displayName = 'DeepSeek';
  readonly credentialType = 'bearer' as const;

  firstRequest(_query: UsageQuery): ProviderRequest {
    return { method: 'GET', url: BALANCE_URL };
  }

  parsePage(body: unknown, _state: ProviderState | null): PageParse {
    const root = asObject(body);
    const infos = root?.balance_infos;
    const entry = Array.isArray(infos) ? asObject(infos[0]) : null;
    const value = entry === null ? null : asFiniteNumber(entry.total_balance);
    if (entry === null || value === null) {
      throw new Error('DeepSeek user/balance response is missing balance_infos[0].total_balance.');
    }
    if (typeof entry.currency !== 'string') {
      throw new Error('DeepSeek user/balance response is missing balance_infos[0].currency.');
    }
    // Raw balance only — granted/topped_up are deliberately NOT read (they sum
    // to total_balance, yielding no usable denominator). The wallet is derived
    // against the persisted peak in refresh/deepseek-baseline.ts.
    return {
      done: true,
      usage: {
        providerId: 'deepseek',
        kind: 'balance',
        value,
        currency: entry.currency,
        // Placeholder: the refresh engine stamps the fold time from the injected Clock (AD-1).
        fetchedAt: 0,
      },
    };
  }
}
