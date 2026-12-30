/**
 * 逍遥忆录｜MVU 轻量记忆与弱模型护航 (st-mvu-memory-bridge)
 * SillyTavern native browser UI extension entry module (MIT License).
 *
 * - Prefers public SillyTavern.getContext() with capability checks and try/catch fallbacks.
 * - Idempotent initialization + deterministic dispose() teardown.
 * - Exposes globalThis.xyMemoryBridgeInterceptor for manifest.json generate_interceptor.
 */

import {
  DEFAULT_SETTINGS,
  EXTENSION_ID,
  normalizeSettings,
  PROMPT_KEY,
  SETTINGS_SCHEMA_VERSION,
} from './src/constants.js';
import {
  fetchAvailableModels,
  listTavernConnectionProfiles,
  testSecondaryLlmConnection,
} from './src/llm-client.js';
import {
  addActiveEffect,
  checkEffectMvuPlausibility,
  EFFECT_CATEGORIES,
  EFFECTS_PROMPT_KEY,
  ensureEffectsList,
  removeActiveEffect,
  tickActiveEffectsAfterTurn,
  WUXIA_EFFECT_PRESETS,
} from './src/effects.js';
import {
  clearGmHook,
  drawGmEvent,
  ensureGmState,
  generateGmBlindBoxItems,
  GM_DRIVERS,
  GM_PROMPT_KEY,
  GM_SCALES,
  GM_TABOO_TAGS,
  injectGmHook,
  saveInspirationToBlindBox,
  settleGmAfterTurn,
} from './src/gm-director.js';
import {
  applyMvuGuardPatchesRuntime,
  archiveCompletedMvuItems,
  archiveInventoryItems,
  auditFloorMvuGaps,
  getInventorySnapshot,
  restoreArchivedInventoryItem,
  undoMvuGuardPatch,
  waitForFloorMvuSettlement,
} from './src/mvu-guard.js';
import { readMvuSnapshot } from './src/mvu-reader.js';
import { executeGenerateInterceptor } from './src/recall.js';
import {
  deleteEventCard,
  ensureChatStore,
  exportMemoryBackup,
  exportSanitizedSettings,
  importMemoryBackup,
  normalizeEventCard,
  readLocalSecrets,
  reconcileStoreWithChat,
  restoreTrashCard,
  togglePinEventCard,
  upsertEventCard,
  writeLocalSecrets,
} from './src/storage.js';
import { createSummarizerController } from './src/summarizer.js';
import { createUiController } from './src/ui.js';
import { clearEmbeddingCache } from './src/vector-client.js';
import {
  applyWorldSimProposal,
  buildWorldSimPreview,
  runWorldSim,
  undoWorldSimHistoryEntry,
} from './src/world-sim.js';

let initialized = false;
let uiController = null;
let summarizer = createSummarizerController();
let activeInterceptorAbort = null;
let activeGuardAbort = null;
let activeWorldSimAbort = null;
let sessionWorldSimRuns = 0;
let pendingGuardProposal = null;
let pendingWorldSimProposal = null;
let bubbleSyncTimer = null;
const boundEventHandlers = [];

function scheduleBubbleBadgeSync(delayMs = 150) {
  if (bubbleSyncTimer) clearTimeout(bubbleSyncTimer);
  bubbleSyncTimer = setTimeout(() => {
    bubbleSyncTimer = null;
    uiController?.syncBubbleRecallBadges?.();
  }, delayMs);
}
const headlessListeners = new Set();

function notifyHeadlessSubscribers() {
  for (const fn of headlessListeners) {
    try { fn(); } catch { /* ignore subscriber error */ }
  }
}

function getStContext() {
  try {
    return globalThis.SillyTavern?.getContext?.() || null;
  } catch {
    return null;
  }
}

function getTavernHelper() {
  try {
    return globalThis.TavernHelper || null;
  } catch {
    return null;
  }
}

function getSettings() {
  const ctx = getStContext();
  if (!ctx?.extensionSettings) return normalizeSettings({});
  const raw = ctx.extensionSettings[EXTENSION_ID];
  const needsMigrationPersist = Boolean(
    raw && typeof raw === 'object' && (!Number.isInteger(raw.settingsSchemaVersion) || raw.settingsSchemaVersion < SETTINGS_SCHEMA_VERSION)
  );
  const normalized = normalizeSettings(raw);
  ctx.extensionSettings[EXTENSION_ID] = normalized;
  if (needsMigrationPersist) {
    try {
      ctx.saveSettingsDebounced?.();
    } catch {
      // Ignore unavailable save hook
    }
  }
  return normalized;
}

function updateSettings(patch) {
  const ctx = getStContext();
  const next = normalizeSettings({ ...getSettings(), ...patch });
  if (ctx?.extensionSettings) {
    ctx.extensionSettings[EXTENSION_ID] = next;
    try {
      ctx.saveSettingsDebounced?.();
    } catch {
      // Ignore unavailable save hook
    }
  }
  if (!next.enabled) {
    clearInjectedPrompt(ctx, next);
  }
  return next;
}

function getStore() {
  const ctx = getStContext();
  const meta = ctx?.chatMetadata || {};
  return ensureChatStore(meta);
}

async function persistChatMetadata() {
  const ctx = getStContext();
  try {
    if (typeof ctx?.saveMetadata === 'function') {
      await ctx.saveMetadata();
    } else if (typeof ctx?.saveChatDebounced === 'function') {
      ctx.saveChatDebounced();
    }
  } catch {
    // Non-fatal if metadata save hook is unavailable
  }
}

function clearInjectedPrompt(ctx = getStContext(), settings = getSettings()) {
  if (typeof ctx?.setExtensionPrompt === 'function') {
    try {
      ctx.setExtensionPrompt(PROMPT_KEY, '', settings.promptPosition ?? 1, settings.promptDepth ?? 2);
      ctx.setExtensionPrompt(GM_PROMPT_KEY, '', settings.promptPosition ?? 1, 1);
      ctx.setExtensionPrompt(EFFECTS_PROMPT_KEY, '', settings.promptPosition ?? 1, 1);
    } catch {
      // Ignore cleanup error
    }
  }
}

function abortActiveWork() {
  summarizer.abortActive();
  if (activeInterceptorAbort) {
    activeInterceptorAbort.abort(new Error('manual_abort'));
    activeInterceptorAbort = null;
  }
  if (activeGuardAbort) {
    activeGuardAbort.abort(new Error('manual_abort'));
    activeGuardAbort = null;
  }
  if (activeWorldSimAbort) {
    activeWorldSimAbort.abort(new Error('manual_abort'));
    activeWorldSimAbort = null;
  }
  uiController?.setBusyBanner(null);
}

function bindHostEvent(eventSource, eventName, handler) {
  if (!eventSource || !eventName || typeof eventSource.on !== 'function') return;
  eventSource.on(eventName, handler);
  boundEventHandlers.push({ eventSource, eventName, handler });
}

async function onMessageReceived(messageId) {
  const ctx = getStContext();
  const settings = getSettings();
  if (!ctx || !settings.enabled) return;

  const chat = Array.isArray(ctx.chat) ? ctx.chat : [];
  const floorIndex = Number.isInteger(messageId) ? messageId : chat.length - 1;
  const msg = chat[floorIndex];
  if (!msg || msg.is_user || msg.is_system) return;

  const store = getStore();
  const secrets = readLocalSecrets();

  // Wait for SillyTavern MVU framework (100~800ms async parse) to settle before auditing or reading MVU
  activeGuardAbort?.abort();
  activeGuardAbort = new AbortController();
  const settleSignal = activeGuardAbort.signal;

  const settlement = await waitForFloorMvuSettlement({
    chat,
    floorIndex,
    tavernHelper: getTavernHelper(),
    eventSource: ctx.eventSource,
    mvuEvents: globalThis.Mvu?.events || null,
    signal: settleSignal,
    settleWaitMs: settings.mvuSettleWaitMs ?? 1500,
    maxWaitMs: 2000,
  });
  if (settlement.aborted) {
    activeGuardAbort = null;
    return;
  }

  // 1. Weak-model MVU Guard (zero-cost local pre-screen -> secondary LLM only if suspicious)
  if (settings.mvuGuardEnabled) {
    try {
      const guardResult = await auditFloorMvuGaps({
        chat,
        floorIndex,
        store,
        settings,
        secrets,
        context: ctx,
        tavernHelper: getTavernHelper(),
        signal: settleSignal,
      });
      if (guardResult.status === 'patches_found' && guardResult.patches.length > 0) {
        if (settings.mvuGuardMode === 'auto') {
          await applyMvuGuardPatchesRuntime({
            chat,
            floorIndex,
            patches: guardResult.patches,
            store,
            context: ctx,
            tavernHelper: getTavernHelper(),
            secrets,
          });
        } else {
          pendingGuardProposal = { floorIndex, patches: guardResult.patches };
          uiController?.setPendingGuardProposal(pendingGuardProposal);
        }
      }
    } catch {
      // Non-fatal guard failure
    } finally {
      activeGuardAbort = null;
    }
  } else {
    activeGuardAbort = null;
  }

  // 2. Background asynchronous summarizer (every N turns, deferring latest K turns)
  const sumResult = await summarizer.runIfDue({
    chat,
    store,
    settings,
    secrets,
    context: ctx,
    tavernHelper: getTavernHelper(),
    forceIncludeLatest: false,
    onStatusChange: status => {
      if (status.phase === 'summarizing') {
        uiController?.setBusyBanner({
          text: `正在后台整理第 ${status.floorStart}～${status.floorEnd} 楼事件卡…`,
          canCancel: true,
        });
      } else {
        uiController?.setBusyBanner(null);
      }
    },
  });

  if (sumResult.status === 'ok' || sumResult.status === 'error') {
    if (sumResult.status === 'error' && sumResult.hint) {
      uiController?.setErrorAlert(sumResult.hint);
    } else if (sumResult.status === 'ok' && settings.recallMode === 'classic') {
      await summarizer.compressOldCardsIntoMegaSummary({
        store,
        settings,
        secrets,
        context: ctx,
      });
    }
    await persistChatMetadata();
    uiController?.refresh();
  }

  // 3. Background Living Jianghu World Sim (off-screen heroines & gazette, zero worldbook reads)
  const latestMvu = readMvuSnapshot(chat, { tavernHelper: getTavernHelper() });
  if (settings.worldSimEnabled) {
    activeWorldSimAbort?.abort();
    activeWorldSimAbort = new AbortController();
    try {
      const simResult = await runWorldSim({
        chat,
        store,
        settings,
        secrets,
        context: ctx,
        tavernHelper: getTavernHelper(),
        signal: activeWorldSimAbort.signal,
        force: false,
        sessionRunCount: sessionWorldSimRuns,
      });
      if (simResult.status === 'ok') {
        sessionWorldSimRuns += 1;
        if (simResult.proposal?.patches?.length > 0) {
          if (settings.worldSimApplyMode === 'auto') {
            await applyWorldSimProposal({
              proposal: simResult.proposal,
              chat,
              store,
              context: ctx,
              tavernHelper: getTavernHelper(),
              secrets,
            });
          } else {
            pendingWorldSimProposal = simResult.proposal;
            uiController?.setPendingWorldSimProposal(pendingWorldSimProposal);
          }
        }
        await persistChatMetadata();
        uiController?.refresh();
      }
    } catch {
      // Non-fatal world sim error
    } finally {
      activeWorldSimAbort = null;
    }
  }

  // 4. Settle single-turn GM hook & tick timed wuxia Effects after AI reply
  settleGmAfterTurn(store, floorIndex);
  tickActiveEffectsAfterTurn(store);

  // Track latest observed realm & baseline date for future realm-return / lunar-interval detection
  let metaDirty = true;
  if (latestMvu?.isXiaoyaoCard) {
    if (!store.worldSim.lastSimLunarDate && latestMvu.lunarDate) {
      store.worldSim.lastSimLunarDate = latestMvu.lunarDate;
      metaDirty = true;
    }
    if (latestMvu.realm && store.worldSim.lastKnownRealm !== latestMvu.realm) {
      store.worldSim.lastKnownRealm = latestMvu.realm;
      metaDirty = true;
    }
  }
  if (metaDirty) {
    await persistChatMetadata();
  }
  notifyHeadlessSubscribers();
}

async function onChatChanged() {
  abortActiveWork();
  clearEmbeddingCache();
  uiController?.setPendingGuardProposal(null);
  uiController?.setPendingWorldSimProposal(null);
  const ctx = getStContext();
  if (ctx) {
    const store = getStore();
    reconcileStoreWithChat(store, ctx.chat || []);
  }
  uiController?.refresh();
  scheduleBubbleBadgeSync(250);
}

async function onChatMutated() {
  const ctx = getStContext();
  if (!ctx) return;
  const store = getStore();
  const res = reconcileStoreWithChat(store, ctx.chat || []);
  if (res.invalidatedCount > 0) {
    await persistChatMetadata();
  }
  uiController?.refresh();
  scheduleBubbleBadgeSync(250);
}

/**
 * Official SillyTavern generate_interceptor entry point.
 * Awaited BEFORE the main LLM request is dispatched so recall + lunar time grouping
 * + lossless transient history trim finish in one clean pre-flight pass.
 */
globalThis.xyMemoryBridgeInterceptor = async function xyMemoryBridgeInterceptor(chat, _contextSize, _abort, type) {
  const ctx = getStContext();
  const settings = getSettings();
  if (!settings.enabled) {
    clearInjectedPrompt(ctx, settings);
    return;
  }

  const store = getStore();
  const secrets = readLocalSecrets();

  activeInterceptorAbort?.abort();
  activeInterceptorAbort = new AbortController();

  try {
    const interceptorRes = await executeGenerateInterceptor({
      chat,
      store,
      settings,
      secrets,
      type: type || 'normal',
      context: ctx,
      tavernHelper: getTavernHelper(),
      signal: activeInterceptorAbort.signal,
      onStatusChange: status => {
        if (status.phase === 'recalling' && status.mode === 'llm_logic') {
          const crossfireNote = status.totalCards >= settings.crossfireThreshold ? '（交火两步筛选）' : '';
          uiController?.setBusyBanner({
            text: `发车前 AI 时间逻辑召回中${crossfireNote}…`,
            canCancel: true,
          });
        } else {
          uiController?.setBusyBanner(null);
        }
      },
    });
    if (interceptorRes?.recallResult?.errorHint) {
      uiController?.setErrorAlert(interceptorRes.recallResult.errorHint);
    }
    await persistChatMetadata();
  } catch {
    // Never break main generation if interceptor encounters an unexpected runtime error
  } finally {
    activeInterceptorAbort = null;
    uiController?.setBusyBanner(null);
    uiController?.refresh();
    scheduleBubbleBadgeSync(180);
  }
};

export function init() {
  if (initialized) return;
  const ctx = getStContext();
  if (!ctx) return;

  initialized = true;
  const { eventSource, event_types } = ctx;

  uiController = createUiController({
    getSettings,
    updateSettings,
    getSecrets: () => readLocalSecrets(),
    updateSecrets: patch => {
      const merged = { ...readLocalSecrets(), ...patch };
      writeLocalSecrets(merged);
      uiController?.refresh();
    },
    getStore,
    getChat: () => (Array.isArray(getStContext()?.chat) ? getStContext().chat : []),
    getTavernHelper,
    abortActiveWork,
    async fetchModels() {
      const currentSettings = getSettings();
      const currentSecrets = readLocalSecrets();
      return fetchAvailableModels({
        baseUrl: currentSettings.llmBaseUrl,
        apiKey: currentSecrets.llmApiKey,
      });
    },
    listTavernProfiles() {
      return listTavernConnectionProfiles(getStContext());
    },
    async testConnection() {
      return testSecondaryLlmConnection({
        settings: getSettings(),
        secrets: readLocalSecrets(),
        context: getStContext(),
      });
    },
    async triggerManualSummarize() {
      const currentCtx = getStContext();
      if (!currentCtx) return { status: 'no_context' };
      const store = getStore();
      const res = await summarizer.runIfDue({
        chat: currentCtx.chat || [],
        store,
        settings: getSettings(),
        secrets: readLocalSecrets(),
        context: currentCtx,
        tavernHelper: getTavernHelper(),
        forceIncludeLatest: true,
        onStatusChange: status => {
          if (status.phase === 'summarizing') {
            uiController?.setBusyBanner({
              text: `正在手动整理第 ${status.floorStart}～${status.floorEnd} 楼…`,
              canCancel: true,
            });
          } else {
            uiController?.setBusyBanner(null);
          }
        },
      });
      if (res.status === 'ok' || res.status === 'error') {
        await persistChatMetadata();
      }
      return res;
    },
    async triggerRebuildAll({ preservePinned = true, onProgress = null } = {}) {
      const currentCtx = getStContext();
      if (!currentCtx) return { status: 'no_context' };
      const store = getStore();
      const res = await summarizer.rebuildAllFromScratch({
        chat: currentCtx.chat || [],
        store,
        settings: getSettings(),
        secrets: readLocalSecrets(),
        context: currentCtx,
        tavernHelper: getTavernHelper(),
        preservePinned,
        onProgress: prog => {
          if (prog.phase === 'rebuilding') {
            uiController?.setBusyBanner({
              text: `砍头重填中：第 ${prog.batchIndex}/${prog.totalBatches} 批…`,
              canCancel: true,
            });
          } else {
            uiController?.setBusyBanner(null);
          }
          onProgress?.(prog);
        },
      });
      await persistChatMetadata();
      return res;
    },
    async triggerMegaSummary() {
      const currentCtx = getStContext();
      if (!currentCtx) return { status: 'no_context' };
      const store = getStore();
      const res = await summarizer.compressOldCardsIntoMegaSummary({
        store,
        settings: getSettings(),
        secrets: readLocalSecrets(),
        context: currentCtx,
      });
      await persistChatMetadata();
      return res;
    },
    drawGmEvent(opts = {}) {
      const currentCtx = getStContext();
      const picked = drawGmEvent({
        chat: currentCtx?.chat || [],
        store: getStore(),
        settings: getSettings(),
        ...opts,
      });
      persistChatMetadata();
      return picked;
    },
    injectGmHook(hookInput, locked = false) {
      const hook = injectGmHook(getStore(), hookInput, locked);
      persistChatMetadata();
      return hook;
    },
    clearGmHook() {
      clearGmHook(getStore());
      persistChatMetadata();
    },
    addEffect(payload) {
      const ef = addActiveEffect(getStore(), payload);
      persistChatMetadata();
      return ef;
    },
    removeEffect(effectId) {
      const ok = removeActiveEffect(getStore(), effectId);
      persistChatMetadata();
      return ok;
    },
    exportMemoryBackupData() {
      return exportMemoryBackup(getStore());
    },
    importMemoryBackupData(payload) {
      const res = importMemoryBackup(getStore(), payload, 'replace');
      if (res.ok) persistChatMetadata();
      return res;
    },
    exportSettingsData() {
      return exportSanitizedSettings(getSettings());
    },
    togglePinCard(cardId) {
      togglePinEventCard(getStore(), cardId);
      persistChatMetadata();
    },
    deleteCard(cardId) {
      deleteEventCard(getStore(), cardId, true);
      persistChatMetadata();
    },
    saveManualCard(existingId, payload) {
      const store = getStore();
      const card = normalizeEventCard({
        ...(existingId ? store.cards.find(c => c.id === existingId) : {}),
        ...payload,
        id: existingId || `manual_${Date.now().toString(36)}`,
        manual: existingId ? Boolean(store.cards.find(c => c.id === existingId)?.manual) : true,
      });
      upsertEventCard(store, card);
      persistChatMetadata();
    },
    restoreTrash(cardId) {
      restoreTrashCard(getStore(), cardId);
      persistChatMetadata();
    },
    clearTrash() {
      getStore().trash = [];
      persistChatMetadata();
    },
    async confirmGuardPatches(floorIndex, patches) {
      const currentCtx = getStContext();
      if (!currentCtx) return;
      await applyMvuGuardPatchesRuntime({
        chat: currentCtx.chat || [],
        floorIndex,
        patches,
        store: getStore(),
        context: currentCtx,
        tavernHelper: getTavernHelper(),
        secrets: readLocalSecrets(),
      });
      await persistChatMetadata();
    },
    async undoGuardAudit(auditId) {
      const currentCtx = getStContext();
      if (!currentCtx) return;
      await undoMvuGuardPatch({
        auditId,
        chat: currentCtx.chat || [],
        store: getStore(),
        context: currentCtx,
        tavernHelper: getTavernHelper(),
        secrets: readLocalSecrets(),
      });
      await persistChatMetadata();
    },
    async archiveMvuHistory(items) {
      const currentCtx = getStContext();
      if (!currentCtx) return;
      await archiveCompletedMvuItems({
        items,
        chat: currentCtx.chat || [],
        store: getStore(),
        context: currentCtx,
        tavernHelper: getTavernHelper(),
        secrets: readLocalSecrets(),
      });
      await persistChatMetadata();
    },
    getSessionWorldSimRuns: () => sessionWorldSimRuns,
    async triggerManualWorldSim() {
      const currentCtx = getStContext();
      if (!currentCtx) return;
      const store = getStore();
      const currentSettings = getSettings();
      const currentSecrets = readLocalSecrets();
      activeWorldSimAbort?.abort();
      activeWorldSimAbort = new AbortController();
      uiController?.setBusyBanner({ text: '正在执行后台江湖沙盘推演…', canCancel: true });
      try {
        const res = await runWorldSim({
          chat: currentCtx.chat || [],
          store,
          settings: currentSettings,
          secrets: currentSecrets,
          context: currentCtx,
          tavernHelper: getTavernHelper(),
          signal: activeWorldSimAbort.signal,
          force: true,
          sessionRunCount: sessionWorldSimRuns,
        });
        if (res.status === 'ok') {
          sessionWorldSimRuns += 1;
          if (currentSettings.worldSimApplyMode === 'auto' && res.proposal?.patches?.length > 0) {
            await applyWorldSimProposal({
              proposal: res.proposal,
              chat: currentCtx.chat || [],
              store,
              context: currentCtx,
              tavernHelper: getTavernHelper(),
              secrets: currentSecrets,
            });
          } else {
            uiController?.setPendingWorldSimProposal(res.proposal);
          }
        }
        await persistChatMetadata();
        return res;
      } finally {
        activeWorldSimAbort = null;
        uiController?.setBusyBanner(null);
      }
    },
    async confirmWorldSimProposal(proposal) {
      const currentCtx = getStContext();
      if (!currentCtx) return;
      await applyWorldSimProposal({
        proposal,
        chat: currentCtx.chat || [],
        store: getStore(),
        context: currentCtx,
        tavernHelper: getTavernHelper(),
        secrets: readLocalSecrets(),
      });
      await persistChatMetadata();
    },
    async undoWorldSim(entryId) {
      const currentCtx = getStContext();
      if (!currentCtx) return;
      await undoWorldSimHistoryEntry({
        entryId,
        chat: currentCtx.chat || [],
        store: getStore(),
        context: currentCtx,
        tavernHelper: getTavernHelper(),
        secrets: readLocalSecrets(),
      });
      await persistChatMetadata();
    },
  });

  uiController.mount();

  if (eventSource && event_types) {
    bindHostEvent(eventSource, event_types.MESSAGE_RECEIVED, onMessageReceived);
    bindHostEvent(eventSource, event_types.CHAT_CHANGED, onChatChanged);
    bindHostEvent(eventSource, event_types.MESSAGE_DELETED, onChatMutated);
    bindHostEvent(eventSource, event_types.MESSAGE_SWIPED, onChatMutated);
    bindHostEvent(eventSource, event_types.MESSAGE_EDITED, onChatMutated);
    if (event_types.USER_MESSAGE_RENDERED) {
      bindHostEvent(eventSource, event_types.USER_MESSAGE_RENDERED, () => scheduleBubbleBadgeSync(60));
    }
    if (event_types.MESSAGE_SENT) {
      bindHostEvent(eventSource, event_types.MESSAGE_SENT, () => scheduleBubbleBadgeSync(120));
    }
  }
}

/**
 * Deterministic teardown: unbinds every event listener, aborts all in-flight requests,
 * clears injected extension prompt, removes UI DOM nodes, and resets caches.
 */
export function dispose() {
  abortActiveWork();
  if (bubbleSyncTimer) {
    clearTimeout(bubbleSyncTimer);
    bubbleSyncTimer = null;
  }
  while (boundEventHandlers.length > 0) {
    const { eventSource, eventName, handler } = boundEventHandlers.pop();
    try {
      if (typeof eventSource?.removeListener === 'function') {
        eventSource.removeListener(eventName, handler);
      } else if (typeof eventSource?.off === 'function') {
        eventSource.off(eventName, handler);
      }
    } catch {
      // Ignore teardown listener error
    }
  }
  clearInjectedPrompt();
  clearEmbeddingCache();
  uiController?.unmount();
  uiController = null;
  sessionWorldSimRuns = 0;
  initialized = false;
}

export function openPanel(tab = null) {
  if (!initialized) init();
  uiController?.openPanel(tab);
}

export function closePanel() {
  uiController?.closePanel();
}

export function togglePanel(tab = null) {
  if (!initialized) init();
  uiController?.toggleDrawer(undefined, tab);
}

export function setFloatingButtonHidden(hidden) {
  uiController?.setExternalFabHidden(Boolean(hidden));
}

export function isYuxiaDetected() {
  return Boolean(uiController?.isYuxiaDetected?.());
}

// Expose lifecycle, host-integration & headless API (for 逍遥玉匣 native liquid-glass takeover)
const headlessApi = Object.freeze({
  version: '2.2.2',
  constants: Object.freeze({
    GM_SCALES,
    GM_DRIVERS,
    GM_TABOO_TAGS,
    EFFECT_CATEGORIES,
    WUXIA_EFFECT_PRESETS,
  }),
  subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    headlessListeners.add(fn);
    return () => headlessListeners.delete(fn);
  },
  getSnapshot() {
    const ctx = getStContext();
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    const store = getStore();
    const settings = getSettings();
    const mvu = readMvuSnapshot(chat, { tavernHelper: getTavernHelper() });
    ensureGmState(store);
    ensureEffectsList(store);
    return {
      settings,
      hasApiKey: Boolean(readLocalSecrets().llmApiKey),
      store,
      mvu,
      sessionWorldSimRuns,
      pendingGuardProposal,
      pendingWorldSimProposal,
    };
  },
  updateSettings(patch) {
    const next = updateSettings(patch);
    uiController?.refresh();
    notifyHeadlessSubscribers();
    return next;
  },
  updateSecrets(patch) {
    const merged = { ...readLocalSecrets(), ...patch };
    writeLocalSecrets(merged);
    uiController?.refresh();
    notifyHeadlessSubscribers();
  },
  async triggerSummarize() {
    const ctx = getStContext();
    if (!ctx) return { status: 'no_context' };
    const store = getStore();
    const res = await summarizer.runIfDue({
      chat: ctx.chat || [],
      store,
      settings: getSettings(),
      secrets: readLocalSecrets(),
      context: ctx,
      tavernHelper: getTavernHelper(),
      forceIncludeLatest: true,
    });
    await persistChatMetadata();
    uiController?.refresh();
    notifyHeadlessSubscribers();
    return res;
  },
  togglePinCard(cardId) {
    togglePinEventCard(getStore(), cardId);
    persistChatMetadata();
    uiController?.refresh();
    notifyHeadlessSubscribers();
  },
  deleteCard(cardId) {
    deleteEventCard(getStore(), cardId, true);
    persistChatMetadata();
    uiController?.refresh();
    notifyHeadlessSubscribers();
  },
  saveCard(existingId, payload) {
    const store = getStore();
    const card = normalizeEventCard({
      ...(existingId ? store.cards.find(c => c.id === existingId) : {}),
      ...payload,
      id: existingId || `manual_${Date.now().toString(36)}`,
      manual: existingId ? Boolean(store.cards.find(c => c.id === existingId)?.manual) : true,
    });
    upsertEventCard(store, card);
    persistChatMetadata();
    uiController?.refresh();
    notifyHeadlessSubscribers();
    return card;
  },
  async confirmGuard() {
    if (!pendingGuardProposal) return { ok: false, error: 'no_pending_guard' };
    const ctx = getStContext();
    if (!ctx) return { ok: false, error: 'no_context' };
    const res = await applyMvuGuardPatchesRuntime({
      chat: ctx.chat || [],
      floorIndex: pendingGuardProposal.floorIndex,
      patches: pendingGuardProposal.patches,
      store: getStore(),
      context: ctx,
      tavernHelper: getTavernHelper(),
      secrets: readLocalSecrets(),
    });
    pendingGuardProposal = null;
    uiController?.setPendingGuardProposal(null);
    await persistChatMetadata();
    notifyHeadlessSubscribers();
    return res;
  },
  dismissGuard() {
    pendingGuardProposal = null;
    uiController?.setPendingGuardProposal(null);
    notifyHeadlessSubscribers();
  },
  async undoGuard(auditId) {
    const ctx = getStContext();
    if (!ctx) return { ok: false, error: 'no_context' };
    const res = await undoMvuGuardPatch({
      auditId,
      chat: ctx.chat || [],
      store: getStore(),
      context: ctx,
      tavernHelper: getTavernHelper(),
      secrets: readLocalSecrets(),
    });
    await persistChatMetadata();
    uiController?.refresh();
    notifyHeadlessSubscribers();
    return res;
  },
  previewWorldSim() {
    const ctx = getStContext();
    return buildWorldSimPreview({
      chat: ctx?.chat || [],
      store: getStore(),
      settings: getSettings(),
      tavernHelper: getTavernHelper(),
    });
  },
  async runWorldSimNow() {
    const ctx = getStContext();
    if (!ctx) return { status: 'no_context' };
    const store = getStore();
    const settings = getSettings();
    const secrets = readLocalSecrets();
    const res = await runWorldSim({
      chat: ctx.chat || [],
      store,
      settings,
      secrets,
      context: ctx,
      tavernHelper: getTavernHelper(),
      force: true,
      sessionRunCount: sessionWorldSimRuns,
    });
    if (res.status === 'ok') {
      sessionWorldSimRuns += 1;
      if (settings.worldSimApplyMode === 'auto' && res.proposal?.patches?.length > 0) {
        await applyWorldSimProposal({ proposal: res.proposal, chat: ctx.chat || [], store, context: ctx, tavernHelper: getTavernHelper(), secrets });
      } else {
        pendingWorldSimProposal = res.proposal;
        uiController?.setPendingWorldSimProposal(pendingWorldSimProposal);
      }
      await persistChatMetadata();
      uiController?.refresh();
      notifyHeadlessSubscribers();
    }
    return res;
  },
  async confirmWorldSim() {
    if (!pendingWorldSimProposal) return { ok: false, error: 'no_pending_sim' };
    const ctx = getStContext();
    if (!ctx) return { ok: false, error: 'no_context' };
    const res = await applyWorldSimProposal({
      proposal: pendingWorldSimProposal,
      chat: ctx.chat || [],
      store: getStore(),
      context: ctx,
      tavernHelper: getTavernHelper(),
      secrets: readLocalSecrets(),
    });
    pendingWorldSimProposal = null;
    uiController?.setPendingWorldSimProposal(null);
    await persistChatMetadata();
    uiController?.refresh();
    notifyHeadlessSubscribers();
    return res;
  },
  dismissWorldSim() {
    pendingWorldSimProposal = null;
    uiController?.setPendingWorldSimProposal(null);
    notifyHeadlessSubscribers();
  },
  async undoWorldSim(entryId) {
    const ctx = getStContext();
    if (!ctx) return { ok: false, error: 'no_context' };
    const res = await undoWorldSimHistoryEntry({
      entryId,
      chat: ctx.chat || [],
      store: getStore(),
      context: ctx,
      tavernHelper: getTavernHelper(),
      secrets: readLocalSecrets(),
    });
    await persistChatMetadata();
    uiController?.refresh();
    notifyHeadlessSubscribers();
    return res;
  },
  // GM Event Director headless actions
  drawGmEvent(opts = {}) {
    const ctx = getStContext();
    const picked = drawGmEvent({
      chat: ctx?.chat || [],
      store: getStore(),
      settings: getSettings(),
      ...opts,
    });
    persistChatMetadata();
    notifyHeadlessSubscribers();
    return picked;
  },
  injectGmHook(hookInput, locked = false) {
    const hook = injectGmHook(getStore(), hookInput, locked);
    persistChatMetadata();
    notifyHeadlessSubscribers();
    return hook;
  },
  clearGmHook() {
    clearGmHook(getStore());
    persistChatMetadata();
    notifyHeadlessSubscribers();
  },
  saveGmInspiration(text, meta = {}) {
    const item = saveInspirationToBlindBox(getStore(), text, meta);
    persistChatMetadata();
    notifyHeadlessSubscribers();
    return item;
  },
  async restockGmBlindBox(count = 3) {
    const ctx = getStContext();
    if (!ctx) return { ok: false, error: 'no_context', items: [] };
    const res = await generateGmBlindBoxItems({
      chat: ctx.chat || [],
      store: getStore(),
      settings: getSettings(),
      secrets: readLocalSecrets(),
      count,
      context: ctx,
      tavernHelper: getTavernHelper(),
    });
    await persistChatMetadata();
    notifyHeadlessSubscribers();
    return res;
  },
  // Single-item Active Effects headless actions
  addEffect(payload) {
    const ef = addActiveEffect(getStore(), payload);
    persistChatMetadata();
    notifyHeadlessSubscribers();
    return ef;
  },
  removeEffect(effectId) {
    const ok = removeActiveEffect(getStore(), effectId);
    persistChatMetadata();
    notifyHeadlessSubscribers();
    return ok;
  },
  checkEffectPlausibility(presetOrId) {
    const ctx = getStContext();
    const mvu = readMvuSnapshot(Array.isArray(ctx?.chat) ? ctx.chat : [], { tavernHelper: getTavernHelper() });
    const preset = typeof presetOrId === 'string'
      ? WUXIA_EFFECT_PRESETS.find(p => p.id === presetOrId || p.name === presetOrId)
      : presetOrId;
    return checkEffectMvuPlausibility(preset || { name: String(presetOrId || '') }, mvu);
  },
  // MVU Inventory & Slim-Archive headless actions (UI rendered natively by 逍遥玉匣)
  getInventorySnapshot() {
    const ctx = getStContext();
    return getInventorySnapshot({
      chat: Array.isArray(ctx?.chat) ? ctx.chat : [],
      store: getStore(),
      tavernHelper: getTavernHelper(),
    });
  },
  async archiveInventoryItems(items, options = {}) {
    const ctx = getStContext();
    if (!ctx) return { ok: false, error: 'no_context', archivedCount: 0, archivedNames: [], missingNames: [], cards: [] };
    const res = await archiveInventoryItems({
      items,
      note: options?.note || '',
      chat: ctx.chat || [],
      store: getStore(),
      context: ctx,
      tavernHelper: getTavernHelper(),
      secrets: readLocalSecrets(),
    });
    if (res.ok) {
      await persistChatMetadata();
      uiController?.refresh();
      notifyHeadlessSubscribers();
    }
    return res;
  },
  async restoreArchivedInventoryItem(cardId) {
    const ctx = getStContext();
    if (!ctx) return { ok: false, error: 'no_context' };
    const res = await restoreArchivedInventoryItem({
      cardId,
      chat: ctx.chat || [],
      store: getStore(),
      context: ctx,
      tavernHelper: getTavernHelper(),
      secrets: readLocalSecrets(),
    });
    if (res.ok) {
      await persistChatMetadata();
      uiController?.refresh();
      notifyHeadlessSubscribers();
    }
    return res;
  },
  async archiveMvuHistory(items) {
    const ctx = getStContext();
    if (!ctx) return { ok: false, error: 'no_context' };
    const res = await archiveCompletedMvuItems({
      items,
      chat: ctx.chat || [],
      store: getStore(),
      context: ctx,
      tavernHelper: getTavernHelper(),
      secrets: readLocalSecrets(),
    });
    if (res.ok) {
      await persistChatMetadata();
      uiController?.refresh();
      notifyHeadlessSubscribers();
    }
    return res;
  },
  resetApiDefaults() {
    const next = updateSettings({
      llmTemperature: DEFAULT_SETTINGS.llmTemperature,
      llmMaxTokens: DEFAULT_SETTINGS.llmMaxTokens,
      llmTimeoutSec: DEFAULT_SETTINGS.llmTimeoutSec,
      llmRetries: DEFAULT_SETTINGS.llmRetries,
    });
    uiController?.refresh();
    notifyHeadlessSubscribers();
    return next;
  },
});

globalThis.xyMemoryBridge = Object.freeze({
  init,
  dispose,
  isInitialized: () => initialized,
  openPanel,
  closePanel,
  togglePanel,
  setFloatingButtonHidden,
  isYuxiaDetected,
  headless: headlessApi,
});

// Idempotent browser auto-bootstrap (compatible with ST 1.14+ through 1.19+)
if (typeof document !== 'undefined') {
  const tryBoot = () => {
    const ctx = getStContext();
    if (!ctx) return false;
    init();
    return true;
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      if (!tryBoot()) {
        const ctx = getStContext();
        ctx?.eventSource?.once?.(ctx?.event_types?.APP_READY, () => init());
      }
    }, { once: true });
  } else if (!tryBoot()) {
    const ctx = getStContext();
    ctx?.eventSource?.once?.(ctx?.event_types?.APP_READY, () => init());
  }
}
