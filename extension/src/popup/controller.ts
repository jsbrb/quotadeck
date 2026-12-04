// Popup controller (popup-ui spec §Settings Gear Surface, §Per-Model
// Consumption View, §Current Cycle Data on Open, §Key Addition with
// Validation, §Masked Key Display, §Revocation from the Popup, §Manual
// Refresh Control; AD-11/15/22/24) — owns state and DOM events over an
// injected document and browser port. The view stays pure; this module is
// the only popup code that touches the DOM.
//
// Manual refresh (hito-6): the main-view header's `data-action="refresh"`
// registers an idempotent storage.onChanged listener for `qd:snapshot`
// (local area only) and then creates the one-shot `refresh-now` alarm with
// an immediate `when` through the injected alarms port; the worker's tick
// rewrites the snapshot, and the change event re-reads + re-renders — the
// refresh flow introduces no other data path.
//
// Security invariants (AD-15, structural — not conventions):
// - Credential reads go through `KeyStore.readMaskedCredential` ONLY; no
//   full-credential read is imported here, so the controller cannot observe one.
// - The full key/pair lives exclusively in the password inputs while entering;
//   on a VALID submit the inputs are cleared before re-render, so the key
//   leaves the DOM. Invalid submissions keep the text (the user is still
//   editing), which stays within "during entry".
// - The controller logs nothing.
//
// Event wiring (AD-24): the save path runs on the submit-button click AND on
// a keydown Enter in a credential input — both are dispatchable in happy-dom,
// so the Enter path has a real test; the old real-browser-only `submit`
// backstop is gone. Provider metadata comes from PROVIDER_METADATA: no
// provider class, endpoint URL or parse code enters the popup bundle.
import { validateCredential } from '../core/credentials';
import type { Credential, CredentialType, ProviderId } from '../core/provider';
import { PROVIDER_METADATA, SHIPPED_PROVIDER_IDS } from '../core/provider-metadata';
import type { QwenSite } from '../core/qwen-sites';
import type { ZaiPlatform } from '../core/zai-platforms';
import type { BrowserApi } from '../platform/browser-api';
import { KeyStore, type CredentialSlot, type MaskedCredential } from '../storage/key-store';
import { DEFAULT_BADGE_PROVIDER, isBadgeProviderId, readBadgeProvider, writeBadgeProvider } from '../storage/badge-provider-store';
import { readQwenSite, writeQwenSite } from '../storage/qwen-site-store';
import { SnapshotStore, SNAPSHOT_STORAGE_KEY, type CycleSnapshot } from '../storage/snapshot-store';
import { WalletBudgetStore } from '../storage/wallet-budget-store';
import { readZaiPlatform, writeZaiPlatform } from '../storage/zai-platform-store';
import { renderMain, renderSettings, type PopupProvider, type PopupState } from './view';

export interface PopupDeps {
  readonly browser: BrowserApi;
  readonly document: Document;
  /** Countdown clock for display; defaults to Date.now — UI only, never provider logic. */
  readonly now?: () => number;
}

/**
 * Module-local copy of the one-shot refresh alarm name (hito-6 §Manual
 * Refresh Control; AD-24): importing background.ts would pull the entire
 * worker graph — registry, network client, providers — into the popup
 * bundle, so the popup owns its own literal; tests pin the two equal.
 */
const REFRESH_NOW_ALARM = 'refresh-now';

/** The input ids one credential slot's form owns (two for the qwen pair). */
function credentialInputIds(slot: CredentialSlot, type: CredentialType): readonly string[] {
  return type === 'ak-sk' ? [`key-input-${slot}-ak`, `key-input-${slot}-sk`] : [`key-input-${slot}`];
}

/** Attach-mode declaration per slot: providers come from metadata, the plan slot is fixed (hito-8). */
function slotCredentialType(slot: CredentialSlot): CredentialType {
  return slot === 'qwen-plan' ? 'qwen-plan' : PROVIDER_METADATA.find((metadata) => metadata.id === slot)!.credentialType;
}

export function startPopup(deps: PopupDeps): void {
  // Shipped-subset composition (hito-10): the card/settings list is the
  // SHIPPED_PROVIDER_IDS slice of the popup-safe metadata — keyed state for
  // unshipped providers never renders (AD-24 metadata, pinned order kept).
  const providers: readonly PopupProvider[] = PROVIDER_METADATA.filter((metadata) =>
    SHIPPED_PROVIDER_IDS.includes(metadata.id),
  );
  const metadataFor = (id: ProviderId) => PROVIDER_METADATA.find((metadata) => metadata.id === id)!;
  const keys = new KeyStore(deps.browser.storage.local);
  const snapshots = new SnapshotStore(deps.browser.storage.local);
  const walletBudgets = new WalletBudgetStore(deps.browser.storage.local);
  const now = deps.now ?? Date.now;

  const state: {
    view: 'main' | 'settings';
    snapshot: CycleSnapshot | undefined;
    keyStates: Partial<Record<ProviderId, MaskedCredential | undefined>>;
    guidance: Partial<Record<CredentialSlot, string>>;
    /** Selected ZAI monitor platform; read from and persisted to `qd:pref:zai-platform`. */
    zaiPlatform: ZaiPlatform;
    /** Selected Qwen BSS site; read from and persisted to `qd:pref:qwen-site`. */
    qwenSite: QwenSite;
    /** Chosen badge provider; read from and persisted to `qd:pref:badge-provider` (hito-12 WU-D2). */
    badgeProvider: ProviderId;
    /** Per-provider wallet amount (`qd:wallet-budget:{id}`); absent = no budget set. */
    walletBudgets: Partial<Record<ProviderId, number>>;
    /** Masked qwen plan key (`qd:key:qwen-plan`); `undefined` = none stored (hito-8). */
    planKeyState: MaskedCredential | undefined;
  } = {
    view: 'main',
    snapshot: undefined,
    keyStates: {},
    guidance: {},
    zaiPlatform: 'zai',
    qwenSite: 'international',
    badgeProvider: DEFAULT_BADGE_PROVIDER,
    walletBudgets: {},
    planKeyState: undefined,
  };

  const app = (): HTMLElement => deps.document.getElementById('app') as HTMLElement;
  const inputById = (inputId: string): HTMLInputElement => deps.document.getElementById(inputId) as HTMLInputElement;

  /**
   * Re-renders into #app. Typed-but-unsubmitted input values are carried over
   * via the DOM value property (never innerHTML), so an invalid submission can
   * keep the user's text without the full key entering the rendered markup.
   */
  function render(): void {
    const live: Record<string, string> = {};
    for (const input of Array.from(deps.document.querySelectorAll('#app input'))) {
      live[input.id] = (input as HTMLInputElement).value;
    }
    const popupState: PopupState = {
      view: state.view,
      providers,
      snapshot: state.snapshot,
      keyStates: state.keyStates,
      guidance: state.guidance,
      zaiPlatform: state.zaiPlatform,
      qwenSite: state.qwenSite,
      badgeProvider: state.badgeProvider,
      walletBudgets: state.walletBudgets,
      qwenPlanKey: state.planKeyState,
      nowMs: now(),
    };
    app().innerHTML = state.view === 'main' ? renderMain(popupState) : renderSettings(popupState);
    for (const [inputId, value] of Object.entries(live)) {
      const input = deps.document.getElementById(inputId);
      if (input !== null) {
        (input as HTMLInputElement).value = value;
      }
    }
  }

  /** Reads one credential slot's form inputs into a typed credential candidate. */
  function credentialFromInputs(slot: CredentialSlot): Credential {
    const type = slotCredentialType(slot);
    if (type === 'ak-sk') {
      return {
        type,
        accessKeyId: inputById(`key-input-${slot}-ak`).value,
        accessKeySecret: inputById(`key-input-${slot}-sk`).value,
      };
    }
    return { type, token: inputById(`key-input-${slot}`).value };
  }

  async function submitCredential(slot: CredentialSlot): Promise<void> {
    const type = slotCredentialType(slot);
    const credential = credentialFromInputs(slot);
    const result =
      credential.type === 'ak-sk'
        ? validateCredential('ak-sk', { accessKeyId: credential.accessKeyId, accessKeySecret: credential.accessKeySecret })
        : validateCredential(type, credential.token);
    if (!result.ok) {
      state.guidance[slot] = result.message;
      render(); // keeps the typed values (AD-15: still entering)
      return;
    }
    delete state.guidance[slot];
    await keys.saveCredential(slot, credential);
    if (slot === 'qwen-plan') {
      state.planKeyState = await keys.readMaskedCredential('qwen-plan', 'qwen-plan');
    } else {
      state.keyStates[slot] = await keys.readMaskedCredential(slot, type);
    }
    for (const inputId of credentialInputIds(slot, type)) {
      inputById(inputId).value = ''; // the full credential leaves the DOM on valid submit
    }
    render();
  }

  async function revokeCredential(slot: CredentialSlot): Promise<void> {
    await keys.revokeCredential(slot);
    if (slot === 'qwen-plan') {
      state.planKeyState = undefined;
    } else {
      state.keyStates[slot] = await keys.readMaskedCredential(slot, slotCredentialType(slot));
    }
    delete state.guidance[slot];
    render();
  }

  /**
   * Manual refresh (hito-6 §Manual Refresh Control): the storage-change
   * listener's single data path — re-read the snapshot through SnapshotStore
   * and re-render from it. No other refresh data path exists.
   */
  async function refreshFromSnapshot(): Promise<void> {
    state.snapshot = await snapshots.read();
    render();
  }
  /** Guards the one-time onChanged subscription — repeated clicks add no listeners. */
  let refreshListening = false;

  /**
   * Subscribes to snapshot writes once, then fires the one-shot refresh alarm.
   * Shared by the manual refresh control and the wallet-budget save/clear paths
   * (a budget change must recompute the wallet on the next worker tick).
   */
  function triggerRefresh(): void {
    if (!refreshListening) {
      refreshListening = true;
      deps.browser.storage.onChanged.listen((changes, area) => {
        if (area !== 'local' || changes[SNAPSHOT_STORAGE_KEY] === undefined) {
          return;
        }
        void refreshFromSnapshot();
      });
    }
    deps.browser.alarms.create(REFRESH_NOW_ALARM, { when: now() + 1 });
  }

  /** Persists the DeepSeek wallet amount typed in the settings field, then refreshes. */
  async function saveWalletBudget(providerId: ProviderId): Promise<void> {
    const amount = Number(inputById(`wallet-budget-input-${providerId}`).value);
    if (!Number.isFinite(amount) || amount <= 0) {
      state.guidance[providerId] = 'Wallet amount must be a positive number.';
      render();
      return;
    }
    delete state.guidance[providerId];
    await walletBudgets.write(providerId, { amount });
    state.walletBudgets[providerId] = amount;
    triggerRefresh(); // the worker recomputes the wallet against the new budget
    render();
  }

  /** Removes the budget; the wallet falls back to the automatic peak heuristic. */
  async function clearWalletBudget(providerId: ProviderId): Promise<void> {
    await walletBudgets.clear(providerId);
    delete state.walletBudgets[providerId];
    delete state.guidance[providerId];
    triggerRefresh();
    render();
  }

  const root = app();
  root.addEventListener('click', (event) => {
    const target = event.target as HTMLElement;
    const revoke = target.closest('[data-revoke]');
    if (revoke !== null) {
      void revokeCredential(revoke.getAttribute('data-revoke') as CredentialSlot);
      return;
    }
    const clearBudget = target.closest('[data-wallet-budget-clear]');
    if (clearBudget !== null) {
      void clearWalletBudget(clearBudget.getAttribute('data-wallet-budget-clear') as ProviderId);
      return;
    }
    const action = target.closest('[data-action]');
    if (action !== null) {
      const name = action.getAttribute('data-action');
      if (name === 'set-badge') {
        // Click-to-choose the toolbar badge (hito-12 WU-M2, user-ratified
        // Option B): the payload is DOM-sourced, so the enclosing card's
        // data-provider passes the store guard AND the shipped slice before
        // anything is persisted. The popup re-renders optimistically (the
        // indicator and the settings dropdown read the same state field);
        // the toolbar badge itself refreshes on the next background tick —
        // this path never touches the alarms port or the snapshot.
        const chosen = action.closest('section[data-provider]')?.getAttribute('data-provider') ?? null;
        if (chosen === null || !isBadgeProviderId(chosen) || !SHIPPED_PROVIDER_IDS.includes(chosen)) {
          return; // forged or unshipped data-provider payload: ignored, nothing written
        }
        void (async (): Promise<void> => {
          await writeBadgeProvider(deps.browser.storage.local, chosen);
          state.badgeProvider = chosen;
          render();
        })();
        return;
      }
      if (name === 'refresh') {
        triggerRefresh();
        return; // no immediate re-render: no data has changed yet
      }
      if (name === 'open-settings') {
        state.view = 'settings';
      } else if (name === 'back') {
        state.view = 'main';
      } else {
        return;
      }
      render();
      return;
    }
    const submit = target.closest('button[type="submit"]');
    if (submit !== null) {
      event.preventDefault(); // cancel native form submission
      const form = submit.closest('form');
      const budgetProvider = form?.getAttribute('data-wallet-budget');
      if (budgetProvider !== null && budgetProvider !== undefined) {
        void saveWalletBudget(budgetProvider as ProviderId);
        return;
      }
      const id = form?.getAttribute('data-provider');
      if (id !== null) {
        void submitCredential(id as CredentialSlot);
      }
    }
  });
  // Enter submits the focused provider's form (AD-24: replaces the untestable
  // real-browser submit backstop — this path is dispatchable in happy-dom).
  root.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') {
      return;
    }
    const input = (event.target as HTMLElement | null)?.closest('input');
    const form = input?.closest('form.key-form');
    if (form === null || form === undefined || input === null) {
      return;
    }
    event.preventDefault(); // one user action processes once
    const budgetProvider = form.getAttribute('data-wallet-budget');
    if (budgetProvider !== null) {
      void saveWalletBudget(budgetProvider as ProviderId);
      return;
    }
    const id = form.getAttribute('data-provider');
    if (id !== null) {
      void submitCredential(id as CredentialSlot);
    }
  });

  // Preference selectors (AD-28 + qwen-site mirror + badge-provider, hito-12
  // WU-D2): change-delegated
  // handlers on the same root — the selects only exist in the settings view,
  // and persistence goes through the non-secret `qd:pref:*` wrappers, never
  // the key namespace.
  root.addEventListener('change', (event) => {
    const target = event.target as HTMLElement | null;
    if (target === null) {
      return;
    }
    if (target.id === 'zai-platform-select') {
      const platform = (target as HTMLSelectElement).value;
      if (platform !== 'zai' && platform !== 'zhipu') {
        return; // the select offers exactly the union; anything else is ignored
      }
      void (async (): Promise<void> => {
        await writeZaiPlatform(deps.browser.storage.local, platform);
        state.zaiPlatform = platform;
        render();
      })();
      return;
    }
    if (target.id === 'qwen-site-select') {
      const site = (target as HTMLSelectElement).value;
      if (site !== 'international' && site !== 'china') {
        return; // the select offers exactly the union; anything else is ignored
      }
      void (async (): Promise<void> => {
        await writeQwenSite(deps.browser.storage.local, site);
        state.qwenSite = site;
        render();
      })();
      return;
    }
    if (target.id === 'badge-provider-select') {
      const providerId = (target as HTMLSelectElement).value;
      if (!isBadgeProviderId(providerId)) {
        return; // validation mirrors the store — ProviderId-wide; anything else is ignored
      }
      void (async (): Promise<void> => {
        await writeBadgeProvider(deps.browser.storage.local, providerId);
        state.badgeProvider = providerId;
        render();
      })();
    }
  });

  // Initial load: last completed cycle + masked key states (per provider AND
  // the qwen plan slot, hito-8) + all three preference selections, then
  // first render.
  void (async (): Promise<void> => {
    state.snapshot = await snapshots.read();
    state.zaiPlatform = await readZaiPlatform(deps.browser.storage.local);
    state.qwenSite = await readQwenSite(deps.browser.storage.local);
    state.badgeProvider = await readBadgeProvider(deps.browser.storage.local);
    for (const { id, credentialType } of providers) {
      state.keyStates[id] = await keys.readMaskedCredential(id, credentialType);
    }
    state.planKeyState = await keys.readMaskedCredential('qwen-plan', 'qwen-plan');
    for (const { id } of providers) {
      const budget = await walletBudgets.read(id);
      if (budget !== undefined) {
        state.walletBudgets[id] = budget.amount;
      }
    }
    render();
  })();
}
