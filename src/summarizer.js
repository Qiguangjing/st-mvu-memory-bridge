/**
 * Background asynchronous event-card summarizer.
 * - Accumulates every N AI turns (1..20), deferring latest K turns (default 1) to protect swipes.
 * - Skips auto-summarization while MVU /世界/当前战况 !== "无".
 * - Dynamic event card count per batch + configurable summary char limit (120..400, default 220).
 * - Never advances lastSummarizedFloor if the secondary LLM fails or refuses.
 */

import { getEffectivePrompt } from './constants.js';
import { callSecondaryLlmJson, isSecondaryLlmConfigured } from './llm-client.js';
import { formatCompactMvuSummary, readMvuSnapshot } from './mvu-reader.js';
import {
  appendDiagnosticLog,
  buildAnchors,
  generateCardId,
  normalizeEventCard,
  reconcileStoreWithChat,
  upsertEventCard,
} from './storage.js';

/**
 * Strip MVU patch blocks, hidden analysis tags, and inline UI markup from chat messages
 * before sending to secondary LLM so tokens focus purely on story prose.
 */
export function stripStoryNoise(rawText) {
  let text = String(rawText ?? '');
  const tagPairs = [
    'UpdateVariable',
    'JSONPatch',
    'Analysis',
    'StatusPlaceHolderImpl',
    'disclaimer',
    'tucao',
    'script',
    'style',
    'details',
  ];
  for (const tag of tagPairs) {
    const regex = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, 'gi');
    text = text.replace(regex, '');
  }
  // Also strip unclosed trailing UpdateVariable / JSONPatch
  text = text.replace(/<(?:UpdateVariable|JSONPatch)\b[^>]*>[\s\S]*$/gi, '');
  return text.replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Collect eligible AI floor indices strictly after store.lastSummarizedFloor,
 * optionally deferring the latest `deferLatest` AI replies.
 */
export function computePendingBatch(chat, store, settings, options = {}) {
  const { forceIncludeLatest = false } = options;
  if (!Array.isArray(chat) || chat.length <= 1) {
    return { eligibleAiFloors: [], floorStart: -1, floorEnd: -1, ready: false };
  }

  const allAiFloors = [];
  for (let i = 1; i < chat.length; i += 1) {
    const msg = chat[i];
    if (!msg || msg.is_user || msg.is_system) continue;
    allAiFloors.push(i);
  }

  const deferCount = forceIncludeLatest ? 0 : (settings.deferLatest ?? 1);
  const cutoffLen = Math.max(0, allAiFloors.length - deferCount);
  const eligiblePool = allAiFloors.slice(0, cutoffLen);
  const pendingAiFloors = eligiblePool.filter(idx => idx > (store.lastSummarizedFloor || 0));

  if (pendingAiFloors.length === 0) {
    return { eligibleAiFloors: [], floorStart: -1, floorEnd: -1, ready: false };
  }

  const needed = forceIncludeLatest ? 1 : (settings.summarizeEvery ?? 3);
  const ready = pendingAiFloors.length >= needed;
  const floorStart = Math.max(1, (store.lastSummarizedFloor || 0) + 1);
  const floorEnd = pendingAiFloors[pendingAiFloors.length - 1];

  return {
    eligibleAiFloors: pendingAiFloors,
    floorStart,
    floorEnd,
    ready,
  };
}

function buildTranscriptForRange(chat, floorStart, floorEnd) {
  const parts = [];
  for (let i = floorStart; i <= floorEnd; i += 1) {
    const msg = chat[i];
    if (!msg || msg.is_system) continue;
    const roleLabel = msg.is_user ? '【玩家】' : `【${msg.name || '正文'}】`;
    const body = stripStoryNoise(msg.mes ?? '');
    if (!body) continue;
    parts.push(`[第${i}楼 ${roleLabel}]\n${body}`);
  }
  return parts.join('\n\n---\n\n');
}

function clampSummaryLength(summary, maxChars) {
  const clean = String(summary ?? '').replace(/\s+/g, ' ').trim();
  if (!clean || clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(40, maxChars - 1))}…`;
}

/**
 * Create a serialized background summarizer controller with abort support.
 */
export function createSummarizerController() {
  let running = false;
  let activeAbort = null;

  return {
    isRunning: () => running,
    abortActive() {
      if (activeAbort) {
        activeAbort.abort(new Error('manual_abort'));
        activeAbort = null;
      }
    },

    async runIfDue({
      chat,
      store,
      settings,
      secrets,
      context = null,
      tavernHelper = null,
      forceIncludeLatest = false,
      fetchImpl = null,
      onStatusChange = null,
    }) {
      if (!settings?.enabled) return { status: 'disabled', created: [] };
      if (running) return { status: 'busy', created: [] };
      if (!Array.isArray(chat) || chat.length <= 1) return { status: 'empty_chat', created: [] };

      reconcileStoreWithChat(store, chat);

      const mvu = readMvuSnapshot(chat, { tavernHelper });
      if (mvu.inBattle && !forceIncludeLatest) {
        appendDiagnosticLog(store, {
          type: 'summarize_skip',
          message: `检测到当前处于战况「${mvu.battleStatus}」，已自动推迟后台事件总结。`,
        }, secrets);
        return { status: 'deferred_in_battle', created: [] };
      }

      const batch = computePendingBatch(chat, store, settings, { forceIncludeLatest });
      if (!batch.ready) {
        return { status: 'not_due', pendingTurns: batch.eligibleAiFloors.length, created: [] };
      }

      if (!isSecondaryLlmConfigured(settings, secrets)) {
        appendDiagnosticLog(store, {
          type: 'summarize_skip',
          message: '副 API 未配置且未切换为酒馆静默模式，暂跳过后台事件总结。',
        }, secrets);
        return { status: 'not_configured', created: [] };
      }

      const transcript = buildTranscriptForRange(chat, batch.floorStart, batch.floorEnd);
      if (!transcript) {
        return { status: 'empty_transcript', created: [] };
      }

      const aiTurns = batch.eligibleAiFloors.length;
      const minCards = 1;
      const maxCards = Math.min(8, Math.max(2, aiTurns + 1));
      const maxSummaryChars = settings.maxSummaryChars || 220;

      const systemPrompt = getEffectivePrompt(settings, 'summarize');
      const userPrompt = [
        `【当前世界与角色参考（用于校对时间、地点、界域、人名拼写及知情边界）】`,
        formatCompactMvuSummary(mvu),
        '',
        `【本次待归档楼层范围】：第 ${batch.floorStart} 楼 ～ 第 ${batch.floorEnd} 楼（共 ${aiTurns} 轮 AI 正文）`,
        `【拆卡、字数与知情边界要求】：请按独立场景或独立事件提炼 ${minCards}～${maxCards} 张事件卡；单条 summary 不超过 ${maxSummaryChars} 字；每张卡须标明 visibility（public / witnessed / secret）与 knownBy（亲眼目睹或明确获知此事的角色全名）；若玩家戴易容马甲且未掉马，不得把未识破者列为知晓本尊身份。`,
        '',
        '【待整理历史剧情原文】',
        transcript,
      ].join('\n');

      running = true;
      activeAbort = new AbortController();
      onStatusChange?.({ phase: 'summarizing', floorStart: batch.floorStart, floorEnd: batch.floorEnd });

      try {
        const { data, retried } = await callSecondaryLlmJson({
          settings,
          secrets,
          context,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          externalSignal: activeAbort.signal,
          fetchImpl,
          validate: parsed => Array.isArray(parsed?.events),
        });

        const rawEvents = data.events.filter(ev => ev && typeof ev === 'object' && typeof ev.summary === 'string' && ev.summary.trim());
        if (rawEvents.length === 0) {
          throw Object.assign(new Error('副脑返回了空的 events 列表，待整理楼层已保留'), { code: 'empty_events' });
        }

        const anchors = buildAnchors(chat, batch.floorStart, batch.floorEnd);
        const created = [];
        const baseSeq = store.cards.length;

        rawEvents.slice(0, maxCards).forEach((ev, idx) => {
          const card = normalizeEventCard({
            ...ev,
            id: generateCardId(batch.floorStart, batch.floorEnd, idx > 0 ? idx : 0),
            floorStart: batch.floorStart,
            floorEnd: batch.floorEnd,
            anchors,
            summary: clampSummaryLength(ev.summary, maxSummaryChars),
            createdAt: Date.now() + idx,
          }, {
            floorStart: batch.floorStart,
            floorEnd: batch.floorEnd,
            seq: baseSeq + idx,
            anchors,
            realm: mvu.realm || '',
            date: mvu.lunarDate || '',
            shichen: mvu.shichen || '',
            location: mvu.location || '',
          });
          // Ensure unique ID if an earlier card shares floor range
          if (store.cards.some(existing => existing.id === card.id)) {
            card.id = `${card.id}_${Date.now().toString(36).slice(-4)}`;
          }
          upsertEventCard(store, card);
          created.push(card);
        });

        store.lastSummarizedFloor = batch.floorEnd;
        appendDiagnosticLog(store, {
          type: 'summarize_ok',
          message: `已归档第 ${batch.floorStart}～${batch.floorEnd} 楼，新增 ${created.length} 张事件卡${retried ? '（经格式纠错重试）' : ''}。`,
          detail: created.map(c => c.id),
        }, secrets);

        return { status: 'ok', created, floorStart: batch.floorStart, floorEnd: batch.floorEnd };
      } catch (error) {
        // CRITICAL: Never advance store.lastSummarizedFloor on failure!
        appendDiagnosticLog(store, {
          type: 'summarize_error',
          message: `第 ${batch.floorStart}～${batch.floorEnd} 楼总结失败（未推进进度，待下次重试）：${error?.message || String(error)}`,
          detail: error?.rawSnippet || error?.code || '',
        }, secrets);
        return {
          status: 'error',
          code: error?.code || 'unknown',
          error: error?.message || String(error),
          created: [],
        };
      } finally {
        running = false;
        activeAbort = null;
        onStatusChange?.({ phase: 'idle' });
      }
    },
  };
}
