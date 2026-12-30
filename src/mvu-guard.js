/**
 * Weak-model MVU Guard (zero-cost local pre-screen -> secondary LLM leaf-patch audit -> safe apply/undo)
 * plus optional user-confirmed MVU completed-history archive-slim helper.
 */

import {
  getEffectivePrompt,
  MVU_GUARD_ALLOWED_EXACT_PATHS,
  MVU_GUARD_FORBIDDEN_PATHS,
  MVU_GUARD_FORBIDDEN_VALUE_KEYWORDS,
  MVU_GUARD_HAREM_LEAVES,
  MVU_GUARD_MAIN_CHAR_SCALAR_LEAVES,
  MVU_GUARD_MAIN_CHAR_STATE_LEAVES,
  SAFETY_LIMITS,
} from './constants.js';
import { callSecondaryLlmJson, isSecondaryLlmConfigured } from './llm-client.js';
import {
  extractStatDataFromMessage,
  formatCompactMvuSummary,
  getByPath,
  readMvuSnapshot,
} from './mvu-reader.js';
import { appendDiagnosticLog, normalizeEventCard, upsertEventCard } from './storage.js';
import { stripStoryNoise } from './summarizer.js';

const HARD_CHANGE_PATTERNS = [
  { key: 'money', regex: /(?:掏出|付了|花了|赏了|花掉|收下|赚了|递过|结账|银两|碎银|铜钱|文钱|\d+\s*两)/ },
  { key: 'location', regex: /(?:来到|踏入|走进|离开|回到|赶往|抵达|客栈|茶楼|码头|衙门|破庙|私宅|药铺|断剑骨坡|血河渡口)/ },
  { key: 'presence', regex: /(?:推门而入|现身|迎面走来|转身离去|告辞离开|飘然远去|同行|并肩|坐到身旁)/ },
  { key: 'stamina_or_combat', regex: /(?:精疲力竭|气喘吁吁|大汗淋漓|负伤|吐血|疗伤|睡了一夜|歇息|交手|厮杀|切磋)/ },
  { key: 'items', regex: /(?:拾起|捡到|收进怀中|揣进怀里|收进囊中|收入行囊|收入囊中|买下|购得|买了一|赠予|塞进手中|用掉|服下|喝下|饮下|消耗|用尽|用完|弄丢|遗失|摔碎|毁掉)/ },
  { key: 'intimacy', regex: /(?:相拥|解衣|宽衣|床榻|抵死缠绵|云雨|事后|避子汤|轻喘|情动)/ },
];

function findPreviousFloorStatData(chat, floorIndex) {
  if (!Array.isArray(chat)) return null;
  for (let i = floorIndex - 1; i >= 0; i -= 1) {
    const candidate = extractStatDataFromMessage(chat[i]);
    if (candidate) return candidate;
  }
  return null;
}

/**
 * Wait briefly for SillyTavern's MVU framework to finish asynchronously parsing
 * <UpdateVariable> and writing stat_data to the newly received floor.
 * Prevents false-positive MVU-missing alerts caused by racing MESSAGE_RECEIVED at 0ms.
 * Resolves early as soon as floor stat_data updates (or MVU emits VARIABLE_UPDATE_ENDED),
 * otherwise waits up to settleWaitMs (default 1500ms, capped at maxWaitMs 2000ms).
 */
export async function waitForFloorMvuSettlement({
  chat,
  floorIndex,
  tavernHelper = null,
  eventSource = null,
  mvuEvents = null,
  signal = null,
  settleWaitMs = 1500,
  maxWaitMs = 2000,
  pollIntervalMs = 200,
}) {
  if (signal?.aborted) return { settled: false, aborted: true, changed: false, waitedMs: 0 };
  if (!Array.isArray(chat) || floorIndex < 1 || floorIndex >= chat.length) {
    return { settled: false, aborted: false, changed: false, waitedMs: 0 };
  }

  // Only wait on Xiaoyao MVU cards (check current or previous floor)
  const snap = readMvuSnapshot(chat, { tavernHelper, maxIndex: floorIndex });
  if (!snap.isXiaoyaoCard) {
    return { settled: false, aborted: false, changed: false, waitedMs: 0, reason: 'not_xiaoyao' };
  }

  const prevStat = findPreviousFloorStatData(chat, floorIndex);
  const prevJson = prevStat ? JSON.stringify(prevStat) : null;

  const hasCurrentChanged = () => {
    const curr = extractStatDataFromMessage(chat[floorIndex]);
    if (!curr) return false;
    if (!prevJson) return true;
    try {
      return JSON.stringify(curr) !== prevJson;
    } catch {
      return true;
    }
  };

  if (hasCurrentChanged()) {
    return { settled: true, aborted: false, changed: true, waitedMs: 0 };
  }

  const budgetMs = Math.max(0, Math.min(maxWaitMs, settleWaitMs));
  if (budgetMs === 0) {
    return { settled: true, aborted: false, changed: false, waitedMs: 0 };
  }

  const startedAt = Date.now();
  return new Promise(resolve => {
    let finished = false;
    let pollTimer = null;
    let deadlineTimer = null;
    const endEventName = mvuEvents?.VARIABLE_UPDATE_ENDED || null;

    const finish = (result) => {
      if (finished) return;
      finished = true;
      if (pollTimer) clearInterval(pollTimer);
      if (deadlineTimer) clearTimeout(deadlineTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (endEventName && eventSource) {
        try {
          if (typeof eventSource.removeListener === 'function') {
            eventSource.removeListener(endEventName, onMvuEnded);
          } else if (typeof eventSource.off === 'function') {
            eventSource.off(endEventName, onMvuEnded);
          }
        } catch {
          // Ignore cleanup error
        }
      }
      resolve({ ...result, waitedMs: Date.now() - startedAt });
    };

    const onAbort = () => finish({ settled: false, aborted: true, changed: false });
    const onMvuEnded = () => {
      // Allow a tiny microtask/tick for message variables write to land
      setTimeout(() => finish({ settled: true, aborted: false, changed: hasCurrentChanged(), reason: 'mvu_event' }), 80);
    };

    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    if (endEventName && typeof eventSource?.on === 'function') {
      try {
        eventSource.on(endEventName, onMvuEnded);
      } catch {
        // Ignore unavailable listener
      }
    }

    pollTimer = setInterval(() => {
      if (hasCurrentChanged()) {
        finish({ settled: true, aborted: false, changed: true, reason: 'stat_changed' });
      }
    }, Math.max(50, pollIntervalMs));

    deadlineTimer = setTimeout(() => {
      finish({ settled: true, aborted: false, changed: hasCurrentChanged(), reason: 'timeout' });
    }, budgetMs);
  });
}

/**
 * Zero-cost local pre-screener to decide whether a newly received AI reply
 * likely missed or broke MVU variable updates.
 */
export function preScreenFloorForMvuGaps(chat, floorIndex) {
  if (!Array.isArray(chat) || floorIndex < 1 || floorIndex >= chat.length) {
    return { suspicious: false, reasons: [] };
  }
  const msg = chat[floorIndex];
  if (!msg || msg.is_user || msg.is_system) {
    return { suspicious: false, reasons: [] };
  }

  const rawText = String(msg.mes ?? '');
  const reasons = [];

  // 1. Check broken/unclosed UpdateVariable or JSONPatch tags
  const hasOpenUpdate = /<UpdateVariable\b/i.test(rawText);
  const hasCloseUpdate = /<\/UpdateVariable>/i.test(rawText);
  if (hasOpenUpdate && !hasCloseUpdate) {
    reasons.push('unclosed_UpdateVariable_tag');
  }

  const hasOpenPatch = /<JSONPatch\b/i.test(rawText);
  const hasClosePatch = /<\/JSONPatch>/i.test(rawText);
  if (hasOpenPatch && !hasClosePatch) {
    reasons.push('unclosed_JSONPatch_tag');
  }

  // Check if JSONPatch block exists but fails JSON parse
  const patchMatch = rawText.match(/<JSONPatch\b[^>]*>([\s\S]*?)<\/JSONPatch>/i);
  if (patchMatch) {
    try {
      JSON.parse(patchMatch[1].trim());
    } catch {
      reasons.push('invalid_JSONPatch_syntax');
    }
  }

  // 2. Compare current floor stat_data with previous AI floor stat_data
  const currStat = extractStatDataFromMessage(msg);
  let prevStat = null;
  for (let i = floorIndex - 1; i >= 0; i -= 1) {
    const candidate = extractStatDataFromMessage(chat[i]);
    if (candidate) {
      prevStat = candidate;
      break;
    }
  }

  if (!currStat && prevStat) {
    reasons.push('missing_floor_stat_data');
  }

  const cleanProse = stripStoryNoise(rawText);
  const matchedCues = HARD_CHANGE_PATTERNS
    .filter(item => item.regex.test(cleanProse))
    .map(item => item.key);

  if (currStat && prevStat && matchedCues.length > 0) {
    const unchanged = JSON.stringify(currStat) === JSON.stringify(prevStat);
    if (unchanged && !hasOpenUpdate && !hasOpenPatch) {
      reasons.push(`no_mvu_diff_despite_cues:${matchedCues.join(',')}`);
    }
  }

  return {
    suspicious: reasons.length > 0,
    reasons,
    matchedCues,
  };
}

/**
 * Strictly validate whether a slash-separated MVU path is an allowed leaf path.
 * FORBIDS overwriting /主要角色/{name}, /主要角色/{name}/状态, /主要角色/{name}/穿着,
 * touching /世界/超级帅比系统, or granting 天下无双 / 失传绝学.
 */
export function isPlayerInventoryLeafPath(path) {
  if (typeof path !== 'string' || !path.startsWith('/')) return false;
  const parts = path.trim().split('/').filter(Boolean);
  return parts.length === 3
    && parts[0] === '玩家'
    && parts[1] === '兵器与物品'
    && parts[2].trim().length > 0
    && parts[2] !== '$meta';
}

export function isAllowedMvuLeafPath(path) {
  if (typeof path !== 'string' || !path.startsWith('/')) return false;
  const trimmed = path.trim();
  if (MVU_GUARD_FORBIDDEN_PATHS.some(forbidden => trimmed === forbidden || trimmed.startsWith(`${forbidden}/`))) {
    return false;
  }
  if (MVU_GUARD_ALLOWED_EXACT_PATHS.has(trimmed)) return true;
  if (isPlayerInventoryLeafPath(trimmed)) return true;

  const parts = trimmed.split('/').filter(Boolean);
  // /主要角色/{name}/状态/{leaf}
  if (parts.length === 4 && parts[0] === '主要角色' && parts[2] === '状态') {
    return MVU_GUARD_MAIN_CHAR_STATE_LEAVES.has(parts[3]);
  }
  // /主要角色/{name}/{scalarLeaf}
  if (parts.length === 3 && parts[0] === '主要角色') {
    return MVU_GUARD_MAIN_CHAR_SCALAR_LEAVES.has(parts[2]);
  }
  // /群芳百花谱/{name}/{leaf}
  if (parts.length === 3 && parts[0] === '群芳百花谱') {
    return MVU_GUARD_HAREM_LEAVES.has(parts[2]);
  }
  return false;
}

/**
 * Filter and enrich proposed MVU patches against the security whitelist.
 */
export function validateGuardPatches(rawPatches, statData) {
  const accepted = [];
  const rejected = [];

  if (!Array.isArray(rawPatches)) {
    return { accepted, rejected };
  }

  for (const item of rawPatches) {
    if (!item || typeof item !== 'object') continue;
    const path = typeof item.path === 'string' ? item.path.trim() : '';
    const newValue = item.newValue;
    const reason = typeof item.reason === 'string' ? item.reason.trim() : '';

    if (!isAllowedMvuLeafPath(path)) {
      rejected.push({ path, reason: 'path_not_whitelisted_or_whole_block' });
      continue;
    }

    // Never allow whole-object or array values on scalar leaf paths
    if (newValue !== null && typeof newValue === 'object') {
      rejected.push({ path, reason: 'object_value_disallowed' });
      continue;
    }

    const valueText = `${path} ${String(newValue ?? '')}`;
    if (MVU_GUARD_FORBIDDEN_VALUE_KEYWORDS.some(kw => valueText.includes(kw))) {
      rejected.push({ path, reason: 'forbidden_power_grant_keyword' });
      continue;
    }

    const oldValue = getByPath(statData, path);
    // Reject creating brand-new main characters or harem records blindly via guard
    const parts = path.split('/').filter(Boolean);
    if ((parts[0] === '主要角色' || parts[0] === '群芳百花谱') && !getByPath(statData, `/${parts[0]}/${parts[1]}`)) {
      rejected.push({ path, reason: 'target_character_not_in_mvu' });
      continue;
    }

    if (isPlayerInventoryLeafPath(path)) {
      const normalizedItemVal = newValue === null || newValue === undefined || String(newValue).trim() === ''
        ? null
        : String(newValue).trim().slice(0, 120);
      if (normalizedItemVal === null && oldValue === undefined) {
        rejected.push({ path, reason: 'item_not_in_inventory' });
        continue;
      }
      if (oldValue === normalizedItemVal) {
        rejected.push({ path, reason: 'no_effective_change' });
        continue;
      }
      accepted.push({
        path,
        oldValue,
        newValue: normalizedItemVal,
        reason,
      });
      continue;
    }

    if (oldValue === newValue) {
      rejected.push({ path, reason: 'no_effective_change' });
      continue;
    }

    accepted.push({
      path,
      oldValue,
      newValue,
      reason,
    });
  }

  return { accepted, rejected };
}

/**
 * Pure helper: apply validated leaf patches onto a cloned stat_data object.
 */
export function applyLeafPatchesToStatData(statData, patches) {
  if (!statData || typeof statData !== 'object') return null;
  const cloned = structuredClone(statData);
  const applied = [];

  for (const patch of patches) {
    if (!isAllowedMvuLeafPath(patch.path)) continue;
    const parts = patch.path.split('/').filter(Boolean);
    const isInventoryLeaf = isPlayerInventoryLeafPath(patch.path);
    const isRemoval = isInventoryLeaf && (patch.newValue === null || patch.newValue === undefined || patch.newValue === '');

    if (isInventoryLeaf && cloned['玩家'] && typeof cloned['玩家'] === 'object') {
      if (!isRemoval && (!cloned['玩家']['兵器与物品'] || typeof cloned['玩家']['兵器与物品'] !== 'object' || Array.isArray(cloned['玩家']['兵器与物品']))) {
        cloned['玩家']['兵器与物品'] = {};
      }
    }

    let cursor = cloned;
    let reachable = true;
    for (let i = 0; i < parts.length - 1; i += 1) {
      if (!cursor || typeof cursor !== 'object' || !Object.prototype.hasOwnProperty.call(cursor, parts[i])) {
        reachable = false;
        break;
      }
      cursor = cursor[parts[i]];
    }
    if (!reachable || !cursor || typeof cursor !== 'object') continue;
    const leaf = parts[parts.length - 1];
    const previousValue = cursor[leaf];
    if (isRemoval) {
      delete cursor[leaf];
    } else {
      cursor[leaf] = patch.newValue;
    }
    applied.push({
      path: patch.path,
      oldValue: previousValue,
      newValue: isRemoval ? null : patch.newValue,
      reason: patch.reason || '',
    });
  }

  return { statData: cloned, applied };
}

/**
 * Audit a newly received floor with secondary LLM only if local pre-screen flagged a suspicion.
 */
export async function auditFloorMvuGaps({
  chat,
  floorIndex,
  store,
  settings,
  secrets,
  context = null,
  tavernHelper = null,
  signal = null,
  fetchImpl = null,
}) {
  if (!settings?.enabled || !settings?.mvuGuardEnabled) {
    return { status: 'disabled', patches: [], rejected: [] };
  }

  const mvu = readMvuSnapshot(chat, { tavernHelper, maxIndex: floorIndex });
  if (!mvu.isXiaoyaoCard || !mvu.statData) {
    return { status: 'not_xiaoyao_mvu', patches: [], rejected: [] };
  }

  const preScreen = preScreenFloorForMvuGaps(chat, floorIndex);
  if (!preScreen.suspicious) {
    return { status: 'clean', patches: [], rejected: [], preScreen };
  }

  if (!isSecondaryLlmConfigured(settings, secrets)) {
    return { status: 'not_configured', patches: [], rejected: [], preScreen };
  }

  const prose = stripStoryNoise(chat[floorIndex]?.mes ?? '');
  const systemPrompt = getEffectivePrompt(settings, 'mvuGuard');
  const userPrompt = [
    `【触发初筛原因】：${preScreen.reasons.join('；')}`,
    '',
    '【当前 MVU 精简快照】',
    formatCompactMvuSummary(mvu),
    '',
    '【当前玩家行囊（/玩家/兵器与物品）】',
    (mvu.playerItems || []).length > 0
      ? mvu.playerItems.map(it => `${it.name}: ${it.text}`).join('；')
      : '空',
    '【已登记的主要角色名】',
    Object.keys(mvu.statData['主要角色'] || {}).join('、') || '无',
    '【已登记的群芳百花谱角色名】',
    Object.keys(mvu.statData['群芳百花谱'] || {}).join('、') || '无',
    '',
    '【本楼最新正文】',
    prose.slice(0, 3200),
  ].join('\n');

  try {
    const { data } = await callSecondaryLlmJson({
      settings,
      secrets,
      context,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      timeoutMs: (settings.recallTimeoutSec || 35) * 1000,
      externalSignal: signal,
      temperature: 0.1,
      maxTokens: 900,
      fetchImpl,
      validate: parsed => Array.isArray(parsed?.patches),
    });

    const { accepted, rejected } = validateGuardPatches(data.patches, mvu.statData);
    appendDiagnosticLog(store, {
      type: 'mvu_guard_audit',
      message: `第 ${floorIndex} 楼 MVU 巡检完成：建议补录 ${accepted.length} 项（拦截不合规 ${rejected.length} 项）。`,
      detail: { reasons: preScreen.reasons, acceptedCount: accepted.length, rejected },
    }, secrets);

    return {
      status: accepted.length > 0 ? 'patches_found' : 'no_changes_needed',
      floorIndex,
      patches: accepted,
      rejected,
      preScreen,
    };
  } catch (error) {
    appendDiagnosticLog(store, {
      type: 'mvu_guard_error',
      message: `第 ${floorIndex} 楼 MVU 巡检失败：${error?.message || String(error)}`,
    }, secrets);
    return {
      status: 'error',
      error: error?.message || String(error),
      patches: [],
      rejected: [],
      preScreen,
    };
  }
}

/**
 * Apply validated MVU leaf patches to target message floor via official TavernHelper API
 * (or fallback to updating current message variables in memory + saveChat) and record undo snapshot.
 */
export async function applyMvuGuardPatchesRuntime({
  chat,
  floorIndex,
  patches,
  store,
  context = null,
  tavernHelper = null,
  secrets = null,
}) {
  if (!Array.isArray(patches) || patches.length === 0) {
    return { ok: false, error: 'no_patches' };
  }
  const mvu = readMvuSnapshot(chat, { tavernHelper, maxIndex: floorIndex });
  if (!mvu.statData) {
    return { ok: false, error: 'stat_data_not_found' };
  }

  const targetFloor = mvu.sourceFloor >= 0 ? mvu.sourceFloor : floorIndex;
  const result = applyLeafPatchesToStatData(mvu.statData, patches);
  if (!result || result.applied.length === 0) {
    return { ok: false, error: 'no_applicable_patches' };
  }

  const writeOk = await writeStatDataToFloor({
    chat,
    floorIndex: targetFloor,
    nextStatData: result.statData,
    context,
    tavernHelper,
  });
  if (!writeOk.ok) return writeOk;

  const auditEntry = {
    id: `guard_${Date.now().toString(36)}`,
    ts: Date.now(),
    floorIndex: targetFloor,
    applied: result.applied,
    undone: false,
  };
  store.guardAuditLog.unshift(auditEntry);
  if (store.guardAuditLog.length > SAFETY_LIMITS.maxGuardAudit) {
    store.guardAuditLog.length = SAFETY_LIMITS.maxGuardAudit;
  }

  appendDiagnosticLog(store, {
    type: 'mvu_guard_apply',
    message: `已向第 ${targetFloor} 楼安全写入 ${result.applied.length} 项 MVU 叶子补丁。`,
    detail: result.applied.map(p => `${p.path}: ${String(p.oldValue)} -> ${String(p.newValue)}`),
  }, secrets);

  return { ok: true, applied: result.applied, auditId: auditEntry.id, method: writeOk.method };
}

/**
 * Undo a previously applied MVU Guard patch batch.
 */
export async function undoMvuGuardPatch({
  auditId,
  chat,
  store,
  context = null,
  tavernHelper = null,
  secrets = null,
}) {
  const entry = store.guardAuditLog.find(item => item.id === auditId && !item.undone);
  if (!entry) return { ok: false, error: 'audit_entry_not_found' };

  const mvu = readMvuSnapshot(chat, { tavernHelper, maxIndex: entry.floorIndex });
  if (!mvu.statData) return { ok: false, error: 'stat_data_not_found' };

  const reversePatches = entry.applied.map(p => ({
    path: p.path,
    newValue: p.oldValue,
    reason: 'undo',
  }));
  const reverted = applyLeafPatchesToStatData(mvu.statData, reversePatches);
  if (!reverted) return { ok: false, error: 'revert_failed' };

  const writeOk = await writeStatDataToFloor({
    chat,
    floorIndex: entry.floorIndex,
    nextStatData: reverted.statData,
    context,
    tavernHelper,
  });
  if (!writeOk.ok) return writeOk;

  entry.undone = true;
  appendDiagnosticLog(store, {
    type: 'mvu_guard_undo',
    message: `已撤销第 ${entry.floorIndex} 楼的 ${entry.applied.length} 项 MVU 补录。`,
  }, secrets);

  return { ok: true, revertedCount: entry.applied.length };
}

/**
 * Optional user-confirmed MVU completed-history archive helper:
 * Moves finished /履历/已参与事件/* and completed /双界机制/心愿契约/* into pinned plugin event cards,
 * then removes those finished entries from the latest floor's live MVU snapshot so high-floor MVU stays slim.
 */
export async function archiveCompletedMvuItems({
  items,
  chat,
  store,
  context = null,
  tavernHelper = null,
  secrets = null,
}) {
  if (!Array.isArray(items) || items.length === 0) {
    return { ok: false, error: 'no_items_selected' };
  }
  const mvu = readMvuSnapshot(chat, { tavernHelper });
  if (!mvu.isXiaoyaoCard || !mvu.statData || mvu.sourceFloor < 0) {
    return { ok: false, error: 'stat_data_not_found' };
  }

  const nextStat = structuredClone(mvu.statData);
  const archivedCards = [];

  for (const item of items) {
    if (!item || typeof item.path !== 'string') continue;
    const isParticipated = item.path.startsWith('/履历/已参与事件/');
    const isCompletedWish = item.path.startsWith('/双界机制/心愿契约/');
    if (!isParticipated && !isCompletedWish) continue;

    const currentVal = getByPath(nextStat, item.path);
    if (currentVal === undefined) continue;

    const summaryText = typeof currentVal === 'string'
      ? `${item.key}：${currentVal}`
      : `${item.key}（${item.status || '已结案'}）：${Object.entries(currentVal).map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`).join('；')}`;

    const card = normalizeEventCard({
      id: `archive_${Date.now().toString(36)}_${archivedCards.length}`,
      floorStart: 0,
      floorEnd: mvu.sourceFloor,
      anchors: {},
      realm: mvu.realm || '梦世界',
      date: mvu.lunarDate || '',
      shichen: mvu.shichen || '',
      location: mvu.location || '',
      actors: [],
      tags: ['MVU归档', item.category || '履历', item.key],
      summary: summaryText.slice(0, 380),
      openThread: false,
      pinned: true,
      manual: true,
      archivedFromMvu: true,
    });
    upsertEventCard(store, card);
    archivedCards.push(card);

    // Delete only the confirmed finished key from cloned live MVU snapshot
    if (isParticipated && nextStat['履历']?.['已参与事件']) {
      delete nextStat['履历']['已参与事件'][item.key];
    } else if (isCompletedWish && nextStat['双界机制']?.['心愿契约']) {
      delete nextStat['双界机制']['心愿契约'][item.key];
    }
  }

  if (archivedCards.length === 0) {
    return { ok: false, error: 'no_matching_keys' };
  }

  const writeOk = await writeStatDataToFloor({
    chat,
    floorIndex: mvu.sourceFloor,
    nextStatData: nextStat,
    context,
    tavernHelper,
  });
  if (!writeOk.ok) return writeOk;

  appendDiagnosticLog(store, {
    type: 'mvu_archive_slim',
    message: `已将 ${archivedCards.length} 条已完结 MVU 历史无损归档至旧事录并从实时 MVU 瘦身移除。`,
    detail: archivedCards.map(c => c.id),
  }, secrets);

  return { ok: true, archivedCount: archivedCards.length, cards: archivedCards };
}

/**
 * Build a read-only inventory + archived keepsake snapshot for headless UIs (e.g. 逍遥玉匣).
 * Live items always come from MVU /玩家/兵器与物品; archived keepsake cards live in store.cards.
 */
export function getInventorySnapshot({ chat, store, tavernHelper = null }) {
  const mvu = readMvuSnapshot(chat, { tavernHelper });
  const cards = Array.isArray(store?.cards) ? store.cards : [];
  const archivedItems = cards
    .filter(c => c && c.archivedFromMvu && Array.isArray(c.tags) && c.tags.includes('旧物收藏'))
    .map(c => ({
      cardId: c.id,
      name: c.archivedItemName || c.tags.find(t => t !== 'MVU归档' && t !== '旧物收藏') || '',
      originalValue: c.archivedItemValue ?? '',
      summary: c.summary || '',
      date: c.date || '',
      location: c.location || '',
      createdAt: c.createdAt || 0,
    }));

  return {
    isXiaoyaoCard: Boolean(mvu.isXiaoyaoCard),
    sourceFloor: mvu.sourceFloor,
    location: mvu.location || '',
    silver: mvu.playerSilver,
    copper: mvu.playerCopper,
    items: (mvu.playerItems || []).map(it => ({
      name: it.name,
      text: it.text,
      path: `/玩家/兵器与物品/${it.name}`,
    })),
    properties: (mvu.playerProperties || []).map(prop => ({
      name: prop.name,
      text: prop.text,
      path: `/玩家/置办私宅/${prop.name}`,
    })),
    archivedItems,
    archivableHistory: mvu.archivableItems || [],
  };
}

/**
 * Move idle/consumed/keepsake items from live MVU /玩家/兵器与物品 into pinned plugin memory cards
 * ("旧物收藏") and remove them from the latest floor's live MVU snapshot to keep high-floor MVU slim.
 * Accepts string item names (e.g. ["旧玉佩"]) or { name / key / path, note } objects.
 */
export async function archiveInventoryItems({
  items,
  chat,
  store,
  context = null,
  tavernHelper = null,
  secrets = null,
  note = '',
}) {
  const inputList = Array.isArray(items) ? items : [];
  if (inputList.length === 0) {
    return { ok: false, error: 'no_items_selected', archivedCount: 0, archivedNames: [], missingNames: [], cards: [] };
  }
  const mvu = readMvuSnapshot(chat, { tavernHelper });
  if (!mvu.isXiaoyaoCard || !mvu.statData || mvu.sourceFloor < 0) {
    return { ok: false, error: 'stat_data_not_found', archivedCount: 0, archivedNames: [], missingNames: [], cards: [] };
  }

  const nextStat = structuredClone(mvu.statData);
  const bag = nextStat['玩家']?.['兵器与物品'];
  if (!bag || typeof bag !== 'object' || Array.isArray(bag)) {
    return { ok: false, error: 'inventory_not_found', archivedCount: 0, archivedNames: [], missingNames: [], cards: [] };
  }

  const archivedCards = [];
  const archivedNames = [];
  const missingNames = [];
  const seenNames = new Set();

  for (const rawEntry of inputList) {
    let itemName = '';
    let itemNote = typeof note === 'string' ? note.trim() : '';
    if (typeof rawEntry === 'string') {
      itemName = rawEntry.replace(/^\/玩家\/兵器与物品\//, '').trim();
    } else if (rawEntry && typeof rawEntry === 'object') {
      itemName = String(rawEntry.name || rawEntry.key || rawEntry.path || '')
        .replace(/^\/玩家\/兵器与物品\//, '')
        .trim();
      if (typeof rawEntry.note === 'string' && rawEntry.note.trim()) {
        itemNote = rawEntry.note.trim();
      }
    }
    if (!itemName || itemName === '$meta' || seenNames.has(itemName)) continue;
    seenNames.add(itemName);

    if (!Object.prototype.hasOwnProperty.call(bag, itemName)) {
      missingNames.push(itemName);
      continue;
    }

    const currentVal = bag[itemName];
    const descText = typeof currentVal === 'string'
      ? currentVal.trim()
      : JSON.stringify(currentVal);
    const noteSuffix = itemNote ? `（归档备注：${itemNote}）` : '';
    const summaryText = `【行囊旧物归档】${itemName}：${descText || '无额外说明'}${noteSuffix}`;

    const card = normalizeEventCard({
      id: `item_archive_${Date.now().toString(36)}_${archivedCards.length}`,
      floorStart: 0,
      floorEnd: mvu.sourceFloor,
      anchors: {},
      realm: mvu.realm || '梦世界',
      date: mvu.lunarDate || '',
      shichen: mvu.shichen || '',
      location: mvu.location || '',
      actors: [],
      tags: ['MVU归档', '旧物收藏', itemName],
      summary: summaryText.slice(0, 480),
      openThread: false,
      pinned: true,
      manual: true,
      archivedFromMvu: true,
    });
    card.archivedItemName = itemName;
    card.archivedItemValue = currentVal;

    upsertEventCard(store, card);
    archivedCards.push(card);
    archivedNames.push(itemName);
    delete bag[itemName];
  }

  if (archivedCards.length === 0) {
    return {
      ok: false,
      error: 'no_matching_inventory_items',
      archivedCount: 0,
      archivedNames: [],
      missingNames,
      cards: [],
    };
  }

  const writeOk = await writeStatDataToFloor({
    chat,
    floorIndex: mvu.sourceFloor,
    nextStatData: nextStat,
    context,
    tavernHelper,
  });
  if (!writeOk.ok) {
    return { ...writeOk, archivedCount: 0, archivedNames: [], missingNames, cards: [] };
  }

  appendDiagnosticLog(store, {
    type: 'mvu_archive_slim',
    message: `已将 ${archivedNames.length} 件行囊旧物（${archivedNames.join('、')}）归档至旧事录并从实时 MVU 行囊瘦身移除。`,
    detail: archivedCards.map(c => c.id),
  }, secrets);

  return {
    ok: true,
    archivedCount: archivedCards.length,
    archivedNames,
    missingNames,
    cards: archivedCards,
    method: writeOk.method,
  };
}

/**
 * Restore a previously archived keepsake item card back into live MVU /玩家/兵器与物品
 * and remove the archive card so nothing is ever lost.
 */
export async function restoreArchivedInventoryItem({
  cardId,
  chat,
  store,
  context = null,
  tavernHelper = null,
  secrets = null,
}) {
  const cards = Array.isArray(store?.cards) ? store.cards : [];
  const idx = cards.findIndex(c => c && c.id === cardId && c.archivedFromMvu && Array.isArray(c.tags) && c.tags.includes('旧物收藏'));
  if (idx < 0) {
    return { ok: false, error: 'archived_item_card_not_found' };
  }
  const mvu = readMvuSnapshot(chat, { tavernHelper });
  if (!mvu.isXiaoyaoCard || !mvu.statData || mvu.sourceFloor < 0) {
    return { ok: false, error: 'stat_data_not_found' };
  }

  const card = cards[idx];
  const itemName = String(card.archivedItemName || card.tags.find(t => t !== 'MVU归档' && t !== '旧物收藏') || '').trim();
  if (!itemName) {
    return { ok: false, error: 'archived_item_name_missing' };
  }
  const restoreVal = card.archivedItemValue !== undefined && card.archivedItemValue !== ''
    ? card.archivedItemValue
    : card.summary;

  const nextStat = structuredClone(mvu.statData);
  if (!nextStat['玩家'] || typeof nextStat['玩家'] !== 'object') nextStat['玩家'] = {};
  if (!nextStat['玩家']['兵器与物品'] || typeof nextStat['玩家']['兵器与物品'] !== 'object' || Array.isArray(nextStat['玩家']['兵器与物品'])) {
    nextStat['玩家']['兵器与物品'] = {};
  }
  nextStat['玩家']['兵器与物品'][itemName] = restoreVal;

  const writeOk = await writeStatDataToFloor({
    chat,
    floorIndex: mvu.sourceFloor,
    nextStatData: nextStat,
    context,
    tavernHelper,
  });
  if (!writeOk.ok) return writeOk;

  cards.splice(idx, 1);
  appendDiagnosticLog(store, {
    type: 'mvu_archive_slim',
    message: `已将旧物「${itemName}」从归档恢复回实时 MVU 行囊。`,
  }, secrets);

  return { ok: true, itemName, value: restoreVal, method: writeOk.method };
}

async function emitMessageUpdatedSafe(context, floorIndex) {
  try {
    const eventName = context?.event_types?.MESSAGE_UPDATED;
    if (eventName && typeof context?.eventSource?.emit === 'function') {
      await context.eventSource.emit(eventName, floorIndex);
      return true;
    }
  } catch {
    // Non-fatal UI refresh signal error
  }
  return false;
}

export async function writeStatDataToFloor({ chat, floorIndex, nextStatData, context, tavernHelper }) {
  // Prefer official TavernHelper.updateVariablesWith / replaceVariables if available
  if (typeof tavernHelper?.updateVariablesWith === 'function') {
    try {
      await tavernHelper.updateVariablesWith(
        vars => {
          const next = vars && typeof vars === 'object' ? { ...vars } : {};
          next.stat_data = nextStatData;
          return next;
        },
        { type: 'message', message_id: floorIndex }
      );
      const emitted = await emitMessageUpdatedSafe(context, floorIndex);
      return { ok: true, method: 'tavern_helper_updateVariablesWith', emittedMessageUpdated: emitted };
    } catch (error) {
      return { ok: false, error: `TavernHelper 写入失败: ${error?.message || String(error)}` };
    }
  }

  if (typeof tavernHelper?.replaceVariables === 'function') {
    try {
      const existing = typeof tavernHelper.getVariables === 'function'
        ? (tavernHelper.getVariables({ type: 'message', message_id: floorIndex }) || {})
        : {};
      await tavernHelper.replaceVariables(
        { ...existing, stat_data: nextStatData },
        { type: 'message', message_id: floorIndex }
      );
      const emitted = await emitMessageUpdatedSafe(context, floorIndex);
      return { ok: true, method: 'tavern_helper_replaceVariables', emittedMessageUpdated: emitted };
    } catch (error) {
      return { ok: false, error: `TavernHelper 替换失败: ${error?.message || String(error)}` };
    }
  }

  // Safe fallback: update chat[floorIndex].variables[swipe_id].stat_data, saveChat, and emit MESSAGE_UPDATED
  const msg = Array.isArray(chat) ? chat[floorIndex] : null;
  if (!msg) return { ok: false, error: 'floor_not_found' };
  const swipeId = Number.isInteger(msg.swipe_id) ? msg.swipe_id : 0;
  if (!Array.isArray(msg.variables)) msg.variables = [];
  if (!msg.variables[swipeId] || typeof msg.variables[swipeId] !== 'object') {
    msg.variables[swipeId] = {};
  }
  msg.variables[swipeId].stat_data = nextStatData;
  if (typeof context?.saveChat === 'function') {
    try {
      await context.saveChat();
    } catch {
      // Non-fatal in mock/unit environments
    }
  }
  const emitted = await emitMessageUpdatedSafe(context, floorIndex);
  return { ok: true, method: 'chat_variables_fallback', emittedMessageUpdated: emitted };
}
