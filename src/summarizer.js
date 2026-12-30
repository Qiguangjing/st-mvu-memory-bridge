/**
 * Background asynchronous event-card summarizer.
 * - Accumulates every N AI turns (1..20), deferring latest K turns (default 1) to protect swipes.
 * - Skips auto-summarization while MVU /世界/当前战况 !== "无".
 * - Dynamic event card count per batch + configurable summary char limit (120..400, default 220).
 * - Never advances lastSummarizedFloor if the secondary LLM fails or refuses.
 */

import { getEffectivePrompt } from './constants.js';
import { diagnoseError } from './error-hints.js';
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
        `【拆卡、字数、时间流逝与原话要求】：请按独立场景或独立事件提炼 ${minCards}～${maxCards} 张事件卡；单条 summary 不超过 ${maxSummaryChars} 字；必须填写 timeSpan（本段耗时/时间流逝）与 keyQuotes（0～3 句关键台词/承诺原句，带说话人），并标明 visibility（public / witnessed / secret）与 knownBy（亲眼目睹或明确获知此事的角色全名）；若玩家戴易容马甲且未掉马，不得把未识破者列为知晓本尊身份。`,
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
          hint: error?.hint || diagnoseError(error, error?.code),
          created: [],
        };
      } finally {
        running = false;
        activeAbort = null;
        onStatusChange?.({ phase: 'idle' });
      }
    },

    /**
     * Full-chat rebuild ("砍头重填"): clears auto-generated event cards (optionally preserving
     * pinned/manual cards), resets progress to floor 0, and re-summarizes the entire chat in batches.
     */
    async rebuildAllFromScratch({
      chat,
      store,
      settings,
      secrets,
      context = null,
      tavernHelper = null,
      preservePinned = true,
      fetchImpl = null,
      onProgress = null,
    }) {
      if (running) return { status: 'busy', completedBatches: 0, totalBatches: 0, createdCount: 0 };
      const preview = previewRebuildAll(chat, settings);
      if (preview.batches.length === 0) {
        return { status: 'empty_chat', completedBatches: 0, totalBatches: 0, createdCount: 0 };
      }
      if (!isSecondaryLlmConfigured(settings, secrets)) {
        const hint = diagnoseError('独立副 API 尚未配置', 'not_configured');
        return { status: 'not_configured', error: hint.summary, hint, completedBatches: 0, totalBatches: preview.batches.length, createdCount: 0 };
      }

      running = true;
      activeAbort = new AbortController();

      // Backup removed cards into trash so nothing is irretrievably lost
      const removed = [];
      const kept = [];
      const now = Date.now();
      for (const card of store.cards || []) {
        if (preservePinned && (card.pinned || card.manual)) {
          kept.push(card);
        } else {
          removed.push({ ...card, invalidatedReason: 'rebuild_all_reset', invalidatedAt: now });
        }
      }
      store.cards = kept;
      if (removed.length > 0) {
        store.trash = [...removed, ...(store.trash || [])].slice(0, 200);
      }
      store.megaSummaries = [];
      store.lastSummarizedFloor = 0;

      const systemPrompt = getEffectivePrompt(settings, 'summarize');
      const maxSummaryChars = settings.maxSummaryChars || 220;
      let completedBatches = 0;
      let createdCount = 0;

      try {
        for (let bIdx = 0; bIdx < preview.batches.length; bIdx += 1) {
          if (activeAbort.signal.aborted) {
            return { status: 'aborted', completedBatches, totalBatches: preview.batches.length, createdCount };
          }
          const batch = preview.batches[bIdx];
          onProgress?.({
            phase: 'rebuilding',
            batchIndex: bIdx + 1,
            totalBatches: preview.batches.length,
            floorStart: batch.floorStart,
            floorEnd: batch.floorEnd,
            createdCount,
          });

          const mvu = readMvuSnapshot(chat, { tavernHelper, maxIndex: batch.floorEnd });
          const transcript = buildTranscriptForRange(chat, batch.floorStart, batch.floorEnd);
          if (!transcript) {
            store.lastSummarizedFloor = batch.floorEnd;
            completedBatches += 1;
            continue;
          }

          const maxCards = Math.min(8, Math.max(2, batch.aiTurns + 1));
          const userPrompt = [
            '【当前世界与角色参考（用于校对时间、地点、界域、人名拼写及知情边界）】',
            formatCompactMvuSummary(mvu),
            '',
            `【全量重建第 ${bIdx + 1}/${preview.batches.length} 批】：第 ${batch.floorStart} 楼 ～ 第 ${batch.floorEnd} 楼（共 ${batch.aiTurns} 轮 AI 正文）`,
            `【拆卡、字数、时间流逝与原话要求】：请按独立场景或独立事件提炼 1～${maxCards} 张事件卡；单条 summary 不超过 ${maxSummaryChars} 字；必须填写 timeSpan（耗时/时间流逝）与 keyQuotes（0～3 句关键原话，带说话人），并标明 visibility 与 knownBy。`,
            '',
            '【待整理历史剧情原文】',
            transcript,
          ].join('\n');

          const { data } = await callSecondaryLlmJson({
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
          const anchors = buildAnchors(chat, batch.floorStart, batch.floorEnd);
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
              seq: store.cards.length + idx,
              anchors,
              realm: mvu.realm || '',
              date: mvu.lunarDate || '',
              shichen: mvu.shichen || '',
              location: mvu.location || '',
            });
            if (store.cards.some(existing => existing.id === card.id)) {
              card.id = `${card.id}_${Date.now().toString(36).slice(-4)}`;
            }
            upsertEventCard(store, card);
            createdCount += 1;
          });

          store.lastSummarizedFloor = batch.floorEnd;
          completedBatches += 1;
        }

        appendDiagnosticLog(store, {
          type: 'summarize_ok',
          message: `全量重建（砍头重填）完成：共 ${completedBatches} 批，新生成 ${createdCount} 张事件卡。`,
        }, secrets);

        return { status: 'ok', completedBatches, totalBatches: preview.batches.length, createdCount };
      } catch (error) {
        const hint = error?.hint || diagnoseError(error, error?.code);
        appendDiagnosticLog(store, {
          type: 'summarize_error',
          message: `全量重建在第 ${completedBatches + 1}/${preview.batches.length} 批中断（已完成部分已保留）：${error?.message || String(error)}`,
        }, secrets);
        return {
          status: error?.code === 'aborted' ? 'aborted' : 'error',
          code: error?.code || 'unknown',
          error: error?.message || String(error),
          hint,
          completedBatches,
          totalBatches: preview.batches.length,
          createdCount,
        };
      } finally {
        running = false;
        activeAbort = null;
        onProgress?.({ phase: 'idle' });
      }
    },

    /**
     * Classic mode helper: fold older cards outside classicRecentCount into a concise mega-summary.
     */
    async compressOldCardsIntoMegaSummary({
      store,
      settings,
      secrets,
      context = null,
      fetchImpl = null,
    }) {
      if (running) return { status: 'busy' };
      const recentKeep = Math.max(4, settings.classicRecentCount ?? 15);
      const sorted = [...(store.cards || [])]
        .filter(c => c && !c.pinned && !c.manual && c.summary)
        .sort((a, b) => (a.floorEnd || 0) - (b.floorEnd || 0));

      const alreadyCoveredFloor = (store.megaSummaries || []).reduce((m, item) => Math.max(m, item.floorEnd || 0), 0);
      const candidates = sorted.slice(0, Math.max(0, sorted.length - recentKeep))
        .filter(c => (c.floorEnd || 0) > alreadyCoveredFloor);

      if (candidates.length < 3) {
        return { status: 'not_needed', candidateCount: candidates.length };
      }
      if (!isSecondaryLlmConfigured(settings, secrets)) {
        return { status: 'not_configured' };
      }

      running = true;
      activeAbort = new AbortController();
      try {
        const systemPrompt = getEffectivePrompt(settings, 'megaSummary');
        const userPrompt = [
          `请将以下 ${candidates.length} 条早期事件卡合并为 1 段精炼「过往卷宗大总结」：`,
          ...candidates.map(c => `- [${c.date || `第${c.floorEnd}楼`}｜${c.location || ''}] ${c.summary}${c.keyQuotes?.length ? `（原话：${c.keyQuotes.join(' / ')}）` : ''}`),
        ].join('\n');

        const { data } = await callSecondaryLlmJson({
          settings,
          secrets,
          context,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          externalSignal: activeAbort.signal,
          fetchImpl,
          validate: parsed => typeof parsed?.summary === 'string' && parsed.summary.trim().length > 0,
        });

        const entry = {
          id: `mega_${Date.now().toString(36)}`,
          floorStart: candidates[0].floorStart || 1,
          floorEnd: candidates[candidates.length - 1].floorEnd || 1,
          dateRange: String(data.dateRange || `${candidates[0].date || ''}～${candidates[candidates.length - 1].date || ''}`).trim(),
          summary: String(data.summary).trim().slice(0, 420),
          createdAt: Date.now(),
        };
        if (!Array.isArray(store.megaSummaries)) store.megaSummaries = [];
        store.megaSummaries.push(entry);
        appendDiagnosticLog(store, {
          type: 'summarize_ok',
          message: `经典模式已将 ${candidates.length} 条早期旧事合卷为 1 段大总结（第 ${entry.floorStart}～${entry.floorEnd} 楼）。`,
        }, secrets);
        return { status: 'ok', entry };
      } catch (error) {
        const hint = error?.hint || diagnoseError(error, error?.code);
        appendDiagnosticLog(store, {
          type: 'summarize_error',
          message: `早期旧事合卷大总结失败：${error?.message || String(error)}`,
        }, secrets);
        return { status: 'error', error: error?.message || String(error), hint };
      } finally {
        running = false;
        activeAbort = null;
      }
    },
  };
}

/**
 * Free preview for full-chat rebuild ("砍头重填"): calculates sequential batches and char count.
 */
export function previewRebuildAll(chat, settings) {
  if (!Array.isArray(chat) || chat.length <= 1) {
    return { batches: [], totalAiTurns: 0, estimatedChars: 0 };
  }
  const aiFloors = [];
  for (let i = 1; i < chat.length; i += 1) {
    const msg = chat[i];
    if (!msg || msg.is_user || msg.is_system) continue;
    aiFloors.push(i);
  }
  const step = Math.max(1, settings?.summarizeEvery ?? 3);
  const batches = [];
  let prevEnd = 0;
  let estimatedChars = 0;

  for (let idx = 0; idx < aiFloors.length; idx += step) {
    const slice = aiFloors.slice(idx, idx + step);
    const floorStart = prevEnd + 1;
    const floorEnd = slice[slice.length - 1];
    const transcript = buildTranscriptForRange(chat, floorStart, floorEnd);
    estimatedChars += transcript.length;
    batches.push({
      floorStart,
      floorEnd,
      aiTurns: slice.length,
      chars: transcript.length,
    });
    prevEnd = floorEnd;
  }

  return {
    batches,
    totalAiTurns: aiFloors.length,
    estimatedChars,
  };
}
