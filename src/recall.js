/**
 * Recall engine (Local fast scoring + Secondary LLM logic recall + 200-card auto Crossfire),
 * Mingmeng lunar time-distance grouping, prompt injection formatter, and lossless history window trimmer.
 */

import { getEffectivePrompt } from './constants.js';
import { EFFECTS_PROMPT_KEY, formatActiveEffectsPrompt } from './effects.js';
import { diagnoseError } from './error-hints.js';
import { GM_PROMPT_KEY, prepareGmPromptForTurn } from './gm-director.js';
import { callSecondaryLlmJson, isSecondaryLlmConfigured } from './llm-client.js';
import { computeLunarDistance, TIME_BUCKETS } from './lunar-time.js';
import { formatCompactMvuSummary, readMvuSnapshot } from './mvu-reader.js';
import { appendDiagnosticLog, reconcileStoreWithChat } from './storage.js';
import { stripStoryNoise } from './summarizer.js';
import { isVectorCoarseConfigured, rankCardsWithVectorCoarse } from './vector-client.js';

function extractRegion(location) {
  if (typeof location !== 'string' || !location.trim()) return '';
  return location.trim().split(/[·・\-—/\s]+/).filter(Boolean)[0] || '';
}

function collectRecentContextText(chat, userInput = '') {
  const chunks = [];
  if (typeof userInput === 'string' && userInput.trim()) {
    chunks.push(userInput.trim());
  }
  if (Array.isArray(chat) && chat.length > 0) {
    // Take last 4 non-system messages (~2 full turns)
    let taken = 0;
    for (let i = chat.length - 1; i >= 0 && taken < 4; i -= 1) {
      const msg = chat[i];
      if (!msg || msg.is_system) continue;
      const clean = stripStoryNoise(msg.mes ?? '');
      if (clean) {
        chunks.push(clean.slice(0, 800));
        taken += 1;
      }
    }
  }
  return chunks.join('\n');
}

/**
 * Pure local multi-factor relevance scorer (<2ms across hundreds of cards).
 */
export function scoreCardLocal(card, ctx) {
  const {
    mvu,
    recentText = '',
    maxFloor = 1,
  } = ctx;

  let score = 0;
  const reasons = [];

  // +100 pinned permanent core memory
  if (card.pinned) {
    score += 100;
    reasons.push('pinned');
  }

  const cardActors = Array.isArray(card.actors) ? card.actors : [];
  const cardTags = Array.isArray(card.tags) ? card.tags : [];
  const presentSet = new Set(mvu?.presentActors || []);
  const ghostSet = new Set(mvu?.ghostActors || []);

  // +55 for matching MVU present actor (+8 for each additional present actor, capped at +75)
  let presentHits = 0;
  for (const actor of cardActors) {
    if (presentSet.has(actor)) presentHits += 1;
  }
  if (presentHits > 0) {
    score += Math.min(75, 55 + (presentHits - 1) * 8);
    reasons.push(`present_actor(${presentHits})`);
  }

  // +45 if actors or tags are mentioned in current user input or last 2 turns
  if (recentText) {
    const mentioned = [...cardActors, ...cardTags].some(token => token && token.length >= 2 && recentText.includes(token));
    if (mentioned) {
      score += 45;
      reasons.push('mentioned_recent');
    }
  }

  // +30 location match (exact location +30, same province/prefecture region +20)
  if (mvu?.location && card.location) {
    if (card.location === mvu.location || card.location.includes(mvu.location) || mvu.location.includes(card.location)) {
      score += 30;
      reasons.push('same_location');
    } else {
      const mvuRegion = mvu.region || extractRegion(mvu.location);
      const cardRegion = extractRegion(card.location);
      if (mvuRegion && cardRegion && mvuRegion === cardRegion) {
        score += 20;
        reasons.push('same_region');
      }
    }
  }

  // +25 openThread (+10 extra if touching active MVU wishes or foreshadowing)
  if (card.openThread) {
    score += 25;
    reasons.push('open_thread');
  }
  const wishAndForeshadow = [
    ...(mvu?.activeWishes || []).map(w => w.title),
    ...(mvu?.activeForeshadowing || []),
  ];
  if (wishAndForeshadow.length > 0) {
    const cardHaystack = `${card.summary || ''} ${cardTags.join(' ')} ${cardActors.join(' ')}`;
    const anchorHit = wishAndForeshadow.some(anchor => {
      const key = String(anchor || '').trim().slice(0, 12);
      return key.length >= 2 && cardHaystack.includes(key);
    });
    if (anchorHit) {
      score += 18;
      reasons.push('wish_or_foreshadow');
    }
  }

  // +15 realm match (in 真实世界, also keep cards involving named ghosts)
  if (mvu?.realm && card.realm) {
    if (card.realm === mvu.realm) {
      score += 15;
      reasons.push('same_realm');
    } else if (mvu.realm === '真实世界' && cardActors.some(a => ghostSet.has(a))) {
      score += 15;
      reasons.push('real_world_ghost_link');
    }
  }

  // +0..12 smooth recency bonus
  const floorVal = Number.isInteger(card.floorEnd) ? card.floorEnd : 0;
  const denom = Math.max(1, maxFloor);
  const recency = Math.min(12, Math.max(0, Math.round((floorVal / denom) * 12)));
  score += recency;

  return { card, score, reasons };
}

function buildCatalogLine(card, mvu) {
  const dist = computeLunarDistance(card.date, card.shichen, mvu?.lunarDate, mvu?.shichen);
  const metaParts = [
    dist.label,
    card.realm || '',
    card.date || '',
    card.timeSpan ? `耗时:${card.timeSpan}` : '',
    card.location || '',
    card.actors?.length ? card.actors.join(',') : '',
  ].filter(Boolean);
  const flags = [
    card.pinned ? '钉选' : '',
    card.openThread ? '未了因果' : '',
  ].filter(Boolean).join('/');
  const quoteSnippet = Array.isArray(card.keyQuotes) && card.keyQuotes.length > 0
    ? ` [原话:${card.keyQuotes[0]}]`
    : '';
  return `${card.id} | [${metaParts.join('｜')}]${flags ? `(${flags})` : ''} ${card.summary}${quoteSnippet}`;
}

/**
 * Select fixed recent cards + relevant cards using Local, Secondary LLM Logic,
 * or Automatic 200+ Two-Stage Crossfire (Local or Option-B Vector coarse -> LLM logic pick).
 */
export async function runRecallPipeline({
  chat,
  store,
  settings,
  secrets,
  mvu = null,
  userInput = '',
  context = null,
  tavernHelper = null,
  signal = null,
  fetchImpl = null,
}) {
  const effectiveMvu = mvu || readMvuSnapshot(chat, { tavernHelper });
  const cards = Array.isArray(store?.cards) ? store.cards.filter(c => c && c.summary) : [];
  if (cards.length === 0) {
    return {
      selected: [],
      recentIds: [],
      relevantIds: [],
      effectiveMode: 'empty',
      stage1: 'none',
      totalCards: 0,
      crossfireTriggered: false,
      fallbackReason: null,
      mvu: effectiveMvu,
    };
  }

  const maxFloor = Math.max(1, ...cards.map(c => (Number.isInteger(c.floorEnd) ? c.floorEnd : 0)));
  const recentText = collectRecentContextText(chat, userInput);

  // 1. Reserve fixed recent cards (by floorEnd desc, createdAt desc)
  const recentCount = Math.max(0, settings.recallRecentCount ?? 4);
  const relevantCount = Math.max(1, settings.recallRelevantCount ?? 16);

  const sortedByRecency = [...cards].sort((a, b) => {
    const fa = Number.isInteger(a.floorEnd) ? a.floorEnd : 0;
    const fb = Number.isInteger(b.floorEnd) ? b.floorEnd : 0;
    if (fb !== fa) return fb - fa;
    return (b.createdAt || 0) - (a.createdAt || 0);
  });

  const fixedRecent = sortedByRecency.slice(0, recentCount);
  const fixedRecentSet = new Set(fixedRecent.map(c => c.id));

  // Candidate pool for relevance recall = cards not already in fixedRecent
  const candidatePool = cards.filter(c => !fixedRecentSet.has(c.id));
  if (candidatePool.length === 0) {
    return {
      selected: fixedRecent,
      recentIds: fixedRecent.map(c => c.id),
      relevantIds: [],
      effectiveMode: 'recent_only',
      stage1: 'none',
      totalCards: cards.length,
      crossfireTriggered: false,
      fallbackReason: null,
      mvu: effectiveMvu,
    };
  }

  // Always compute local multi-factor scores (takes <2ms, used as default / Stage 1 / fallback)
  const localRanked = candidatePool
    .map(card => scoreCardLocal(card, { mvu: effectiveMvu, recentText, maxFloor }))
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return (b.card.floorEnd || 0) - (a.card.floorEnd || 0);
    });

  // Always keep pinned cards at highest priority
  const pinnedInPool = localRanked.filter(item => item.card.pinned);
  const nonPinnedLocal = localRanked.filter(item => !item.card.pinned);

  const buildLocalSelection = (reason = null, modeName = 'local', stage1 = 'local_score', crossfireTriggered = false) => {
    const relevant = [...pinnedInPool, ...nonPinnedLocal]
      .slice(0, relevantCount)
      .map(item => item.card);
    const merged = [...fixedRecent, ...relevant];
    return {
      selected: merged,
      recentIds: fixedRecent.map(c => c.id),
      relevantIds: relevant.map(c => c.id),
      effectiveMode: modeName,
      stage1,
      totalCards: cards.length,
      crossfireTriggered,
      fallbackReason: reason,
      mvu: effectiveMvu,
    };
  };

  // Mode 1: Classic direct mode (ZERO pre-send recall call: pinned + latest classicRecentCount + megaSummaries)
  if (settings.recallMode === 'classic') {
    const keepRecent = Math.max(4, settings.classicRecentCount ?? 15);
    const pinnedAll = sortedByRecency.filter(c => c.pinned);
    const recentSlice = sortedByRecency.filter(c => !c.pinned).slice(0, keepRecent);
    const merged = [...pinnedAll, ...recentSlice];
    return {
      selected: merged,
      recentIds: recentSlice.map(c => c.id),
      relevantIds: pinnedAll.map(c => c.id),
      megaSummaries: Array.isArray(store?.megaSummaries) ? store.megaSummaries : [],
      effectiveMode: 'classic',
      stage1: 'direct_recent',
      totalCards: cards.length,
      crossfireTriggered: false,
      fallbackReason: null,
      mvu: effectiveMvu,
    };
  }

  // Mode 3: Vector-only mode (Embedding + optional Rerank without pre-send LLM call)
  if (settings.recallMode === 'vector_only') {
    const queryText = [formatCompactMvuSummary(effectiveMvu), recentText.slice(0, 1000)].filter(Boolean).join('\n');
    const vecResult = await rankCardsWithVectorCoarse({
      cards: candidatePool,
      queryText,
      settings: { ...settings, vectorCoarseEnabled: true },
      secrets,
      topN: relevantCount,
      signal,
      fetchImpl,
    });
    if (vecResult.used && vecResult.ranked.length > 0) {
      const picked = [];
      const seen = new Set();
      for (const item of pinnedInPool) {
        if (picked.length >= relevantCount) break;
        seen.add(item.card.id);
        picked.push(item.card);
      }
      for (const item of vecResult.ranked) {
        if (picked.length >= relevantCount) break;
        if (!seen.has(item.card.id)) {
          seen.add(item.card.id);
          picked.push(item.card);
        }
      }
      return {
        selected: [...fixedRecent, ...picked],
        recentIds: fixedRecent.map(c => c.id),
        relevantIds: picked.map(c => c.id),
        effectiveMode: vecResult.rerankUsed ? 'vector_rerank' : 'vector_only',
        stage1: vecResult.reason,
        totalCards: cards.length,
        crossfireTriggered: false,
        fallbackReason: null,
        mvu: effectiveMvu,
      };
    }
    return buildLocalSelection(`vector_unavailable:${vecResult.reason}`, 'local_fallback', 'local_score', false);
  }

  if (settings.recallMode === 'local') {
    return buildLocalSelection(null, 'local', 'local_score', false);
  }

  if (!isSecondaryLlmConfigured(settings, secrets)) {
    return buildLocalSelection('secondary_llm_not_configured', 'local_fallback', 'local_score', false);
  }

  // Determine whether 200-card (configurable) Crossfire threshold is reached
  const crossfireThreshold = settings.crossfireThreshold ?? 200;
  const crossfireTriggered = cards.length >= crossfireThreshold;
  const crossfireTopN = Math.max(relevantCount, settings.crossfireTopN ?? 40);

  let llmCandidates = candidatePool;
  let stage1 = 'full_catalog';

  if (crossfireTriggered) {
    // Stage 1 Coarse Filter: Option B vector (Embedding + optional Rerank) OR Local multi-factor
    const queryText = [
      formatCompactMvuSummary(effectiveMvu),
      recentText.slice(0, 1000),
    ].filter(Boolean).join('\n');

    let vectorDone = false;
    if (isVectorCoarseConfigured(settings)) {
      const vecResult = await rankCardsWithVectorCoarse({
        cards: candidatePool,
        queryText,
        settings,
        secrets,
        topN: crossfireTopN,
        signal,
        fetchImpl,
      });
      if (vecResult.used && vecResult.ranked.length > 0) {
        // Fuse pinned + top MVU present-actor anchors with vector candidates so critical present memories never vanish
        const chosenMap = new Map();
        for (const item of pinnedInPool.slice(0, 6)) {
          chosenMap.set(item.card.id, item.card);
        }
        for (const item of localRanked) {
          if (chosenMap.size >= Math.min(8, Math.floor(crossfireTopN * 0.25))) break;
          if (item.reasons.some(r => r.startsWith('present_actor'))) {
            chosenMap.set(item.card.id, item.card);
          }
        }
        for (const item of vecResult.ranked) {
          if (chosenMap.size >= crossfireTopN) break;
          chosenMap.set(item.card.id, item.card);
        }
        llmCandidates = [...chosenMap.values()];
        stage1 = vecResult.rerankUsed ? 'vector_embedding_rerank' : 'vector_embedding';
        vectorDone = true;
      } else {
        stage1 = `local_coarse_fallback(${vecResult.reason})`;
      }
    } else {
      stage1 = 'local_coarse';
    }

    if (!vectorDone) {
      llmCandidates = [...pinnedInPool, ...nonPinnedLocal]
        .slice(0, crossfireTopN)
        .map(item => item.card);
    }
  } else {
    // Below threshold: pass full candidate catalog sorted cleanly by recency
    llmCandidates = [...candidatePool].sort((a, b) => (a.floorEnd || 0) - (b.floorEnd || 0));
  }

  // Stage 2: Secondary LLM Pure Logic Recall
  const catalogLines = llmCandidates.map(card => buildCatalogLine(card, effectiveMvu));
  const systemPrompt = getEffectivePrompt(settings, 'recall');
  const userPrompt = [
    '【当前场景与 MVU 实时状态】',
    formatCompactMvuSummary(effectiveMvu),
    '',
    '【最近对话与玩家本轮输入】',
    recentText.slice(0, 1400) || '（无）',
    '',
    `【挑选数量要求】：请从下方 ${llmCandidates.length} 条候选旧事中，挑选最多 ${relevantCount} 条与当前剧情因果、在场人物、地点或暗流伏笔最相关的事件卡 ID（只筛选，不推进剧情）。`,
    '',
    '【候选旧事目录】',
    catalogLines.join('\n'),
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
      maxTokens: 600,
      retryOnParseFail: false, // Keep pre-send path snappy; fall back to local on parse failure
      fetchImpl,
      validate: parsed => Array.isArray(parsed?.selectedIds),
    });

    const candidateById = new Map(llmCandidates.map(c => [c.id, c]));
    const picked = [];
    const seen = new Set();

    // Always retain pinned cards first
    for (const item of pinnedInPool) {
      if (picked.length >= relevantCount) break;
      if (!seen.has(item.card.id)) {
        seen.add(item.card.id);
        picked.push(item.card);
      }
    }

    for (const rawId of data.selectedIds) {
      if (picked.length >= relevantCount) break;
      const id = String(rawId || '').trim();
      const found = candidateById.get(id);
      if (found && !seen.has(found.id)) {
        seen.add(found.id);
        picked.push(found);
      }
    }

    const effectiveMode = crossfireTriggered
      ? (stage1.startsWith('vector_') ? 'crossfire_vector_llm' : 'crossfire_local_llm')
      : 'llm_logic';

    return {
      selected: [...fixedRecent, ...picked],
      recentIds: fixedRecent.map(c => c.id),
      relevantIds: picked.map(c => c.id),
      effectiveMode,
      stage1,
      totalCards: cards.length,
      crossfireTriggered,
      fallbackReason: null,
      llmReason: typeof data.reason === 'string' ? data.reason.trim() : '',
      mvu: effectiveMvu,
    };
  } catch (error) {
    const res = buildLocalSelection(
      `llm_recall_error:${error?.code || error?.message || 'unknown'}`,
      'local_fallback',
      stage1,
      crossfireTriggered
    );
    res.errorHint = error?.hint || diagnoseError(error, error?.code);
    return res;
  }
}

/**
 * Format recalled event cards grouped by Mingmeng lunar time distance.
 * - Never overrides current MVU live state.
 * - Includes concise time-phrasing anchor reminder + optional classic megaSummaries.
 * - Count-driven by default (recallMaxChars = 0); when recallMaxChars > 0, drops whole lowest-priority cards without mid-sentence truncation.
 */
export function formatRecallPrompt(selectedCards, mvu, settings, megaSummaries = []) {
  const hasMega = Array.isArray(megaSummaries) && megaSummaries.length > 0;
  if ((!Array.isArray(selectedCards) || selectedCards.length === 0) && !hasMega) return '';

  const includeLunarTimeGroups = settings?.includeLunarTimeGroups !== false;
  const includeMvuSlimHint = settings?.includeMvuSlimHint !== false;
  const maxChars = Math.max(0, Number(settings?.recallMaxChars) || 0);

  const headerLines = [
    '[江湖旧事 · 前情回溯（仅作过往事件参考）]',
    '注意：下方仅记录过往已发生之因果旧账；角色当前实时善意/爱意/恐惧、体力、位置、月信孕况与行囊一律以本轮 MVU 变量为准，严禁以旧事覆盖现行数值。',
  ];
  if (includeLunarTimeGroups && mvu?.lunarDate) {
    headerLines.push(
      `时间锚定（当前：${mvu.lunarDate}${mvu.shichen ? ` ${mvu.shichen}` : ''}）：以下旧事已按距今时间分组，叙事提及过往事件时请自然贴合对应时间远近，切勿将数日前或数月前之事误写为“刚才/昨晚”。`
    );
  }
  if (includeMvuSlimHint && mvu?.isXiaoyaoCard) {
    headerLines.push(
      '变量瘦身协同：详尽过往经过已由本旧事录归档，更新 MVU 的「履历/已参与事件」与「群芳百花谱.互动记录与体验」时仅需保留极简结果与状态标签，不必重复堆砌长段前情。'
    );
  }
  if (hasMega) {
    headerLines.push('【早期过往大总结】');
    for (const m of megaSummaries) {
      headerLines.push(`- [${m.dateRange || `第${m.floorStart}-${m.floorEnd}楼`}] ${m.summary}`);
    }
  }
  const header = headerLines.join('\n');

  // Preserve priority order from selectedCards when optional maxChars safety fuse is active
  let chosen = [...selectedCards];

  const renderCards = (cardsToRender) => {
    if (!includeLunarTimeGroups) {
      const lines = cardsToRender.map(card => formatSingleCardLine(card, null, mvu));
      return `${header}\n${lines.join('\n')}`;
    }

    const grouped = new Map();
    for (const bucket of TIME_BUCKETS) grouped.set(bucket.id, []);

    for (const card of cardsToRender) {
      const dist = computeLunarDistance(card.date, card.shichen, mvu?.lunarDate, mvu?.shichen);
      grouped.get(dist.bucket).push({ card, dist });
    }

    const sections = [];
    for (const bucket of TIME_BUCKETS) {
      const items = grouped.get(bucket.id);
      if (!items || items.length === 0) continue;
      // Sort chronologically inside each bucket
      items.sort((a, b) => (a.card.floorEnd || 0) - (b.card.floorEnd || 0));
      sections.push(`【${bucket.label}】（${bucket.phrasing}）`);
      for (const { card, dist } of items) {
        sections.push(formatSingleCardLine(card, dist, mvu));
      }
    }
    return `${header}\n${sections.join('\n')}`;
  };

  let output = renderCards(chosen);
  if (maxChars > 0) {
    // Drop whole lowest-priority cards (from the tail of chosen) rather than slicing mid-sentence
    while (chosen.length > 1 && output.length > maxChars) {
      chosen.pop();
      output = renderCards(chosen);
    }
  }
  return output;
}

/**
 * Build anti-mind-reading knowledge boundary suffix for a recalled event card
 * against currently present MVU characters.
 */
export function buildKnowledgeBoundaryNote(card, mvu) {
  const rawVis = typeof card?.visibility === 'string' ? card.visibility.trim().toLowerCase() : 'witnessed';
  if (rawVis === 'public') return '';

  const presentActors = Array.isArray(mvu?.presentActors) ? mvu.presentActors.filter(Boolean) : [];
  if (presentActors.length === 0) return '';

  const knownList = Array.isArray(card?.knownBy)
    ? card.knownBy
    : (Array.isArray(card?.actors) ? card.actors : []);
  const knownSet = new Set(knownList.map(a => String(a || '').trim()).filter(Boolean));

  const heardMap = new Map();
  if (Array.isArray(card?.heardVersions)) {
    for (const entry of card.heardVersions) {
      if (entry?.actor && entry?.version) {
        heardMap.set(String(entry.actor).trim(), String(entry.version).trim());
      }
    }
  }

  const unawarePresent = [];
  const heardNotes = [];

  for (const actor of presentActors) {
    if (knownSet.has(actor)) continue;
    if (heardMap.has(actor)) {
      heardNotes.push(`【${actor}仅听闻：${heardMap.get(actor)}】`);
    } else {
      unawarePresent.push(actor);
    }
  }

  const parts = [];
  if (unawarePresent.length > 0) {
    parts.push(`【知情边界：当前在场的 ${unawarePresent.join('、')} 尚不知晓此事，严禁凭空读心或提前点破】`);
  }
  if (heardNotes.length > 0) {
    parts.push(...heardNotes);
  }
  return parts.join('');
}

function formatSingleCardLine(card, dist, mvu = null) {
  const tags = [];
  if (dist?.label && dist.label !== '过往旧事') tags.push(dist.label);
  if (card.date) tags.push(card.date);
  if (card.timeSpan) tags.push(`历经${card.timeSpan}`);
  if (card.location) tags.push(card.location);
  if (Array.isArray(card.actors) && card.actors.length > 0) tags.push(card.actors.join(', '));
  const suffix = card.openThread ? '（待续因果）' : '';
  const quotesNote = Array.isArray(card.keyQuotes) && card.keyQuotes.length > 0
    ? `【重要原话：${card.keyQuotes.join(' / ')}】`
    : '';
  const boundaryNote = buildKnowledgeBoundaryNote(card, mvu);
  return `- [${tags.join('｜') || '旧事'}] ${card.summary}${suffix}${quotesNote}${boundaryNote}`;
}

/**
 * Compute the set of floor indices covered by active valid event cards.
 */
export function buildCoveredFloorSet(cards) {
  const covered = new Set();
  if (!Array.isArray(cards)) return covered;
  for (const card of cards) {
    if (!card || (card.manual === true && (!card.anchors || Object.keys(card.anchors).length === 0))) {
      continue;
    }
    const start = Number.isInteger(card.floorStart) ? card.floorStart : -1;
    const end = Number.isInteger(card.floorEnd) ? card.floorEnd : -1;
    if (start >= 1 && end >= start) {
      for (let f = start; f <= end; f += 1) covered.add(f);
    }
  }
  return covered;
}

/**
 * Lossless history window trimmer operating ONLY on the transient chat copy inside generate_interceptor.
 * STRICT RED LINE: Never modifies is_system or persisted chat messages!
 * Always preserves:
 * 1. index === 0 (opening greeting)
 * 2. latest `keepRawTurns` full turns (~2 * keepRawTurns non-system messages)
 * 3. any floor NOT yet covered by an active valid event card
 */
export function trimChatWindowInPlace(chat, store, settings) {
  if (!settings?.enabled || !settings?.windowTrimEnabled) {
    return { trimmedCount: 0, preservedCount: Array.isArray(chat) ? chat.length : 0 };
  }
  if (!Array.isArray(chat) || chat.length <= 2) {
    return { trimmedCount: 0, preservedCount: Array.isArray(chat) ? chat.length : 0 };
  }

  const coveredFloors = buildCoveredFloorSet(store?.cards);
  if (coveredFloors.size === 0) {
    return { trimmedCount: 0, preservedCount: chat.length };
  }

  const keepRawTurns = Math.max(2, settings.keepRawTurns ?? 12);
  // Count backwards from tail to find the cutoff floor index preserving `keepRawTurns` AI turns
  let aiTurnsSeen = 0;
  let recentCutoffIndex = 1;
  for (let i = chat.length - 1; i >= 1; i -= 1) {
    const msg = chat[i];
    if (msg && !msg.is_user && !msg.is_system) {
      aiTurnsSeen += 1;
      if (aiTurnsSeen >= keepRawTurns) {
        // Also keep the user prompt immediately preceding that AI reply if present
        recentCutoffIndex = (i > 1 && chat[i - 1]?.is_user) ? i - 1 : i;
        break;
      }
    }
  }
  if (aiTurnsSeen < keepRawTurns) {
    return { trimmedCount: 0, preservedCount: chat.length };
  }

  // Remove eligible old floors from back to front using splice (transient array copy only)
  let trimmedCount = 0;
  for (let i = recentCutoffIndex - 1; i >= 1; i -= 1) {
    if (coveredFloors.has(i)) {
      chat.splice(i, 1);
      trimmedCount += 1;
    }
  }

  return {
    trimmedCount,
    preservedCount: chat.length,
    recentCutoffIndex,
  };
}

/**
 * Full pre-generation interceptor orchestration (runs BEFORE main LLM request is dispatched).
 */
export async function executeGenerateInterceptor({
  chat,
  store,
  settings,
  secrets,
  type = 'normal',
  context = null,
  tavernHelper = null,
  signal = null,
  fetchImpl = null,
  onStatusChange = null,
}) {
  // Skip quiet/background helper calls so we never recurse or interfere
  if (type === 'quiet') return { skipped: true, reason: 'quiet_type' };

  const setPrompt = context?.setExtensionPrompt;
  const clearPrompt = () => {
    if (typeof setPrompt === 'function') {
      try {
        setPrompt('xy_memory_bridge', '', settings?.promptPosition ?? 1, settings?.promptDepth ?? 2);
        setPrompt(GM_PROMPT_KEY, '', settings?.promptPosition ?? 1, 1);
        setPrompt(EFFECTS_PROMPT_KEY, '', settings?.promptPosition ?? 1, 1);
      } catch {
        // Ignore cleanup failure
      }
    }
  };

  if (!settings?.enabled) {
    clearPrompt();
    return { skipped: true, reason: 'disabled' };
  }

  // 1. Reconcile floor/swipe anchors first
  const syncResult = reconcileStoreWithChat(store, chat);
  if (syncResult.invalidatedCount > 0) {
    appendDiagnosticLog(store, {
      type: 'anchor_rollback',
      message: `检测到删楼/重摇/分支变动（第 ${syncResult.divergedFloor} 楼起），已自动作废 ${syncResult.invalidatedCount} 张旧事件卡并回退进度至第 ${syncResult.rolledBackTo} 楼。`,
    }, secrets);
  }

  // 2. Read current MVU snapshot (read-only)
  const mvu = readMvuSnapshot(chat, { tavernHelper });

  // Extract latest user message text & original floor index BEFORE transient trim
  let userInput = '';
  let userFloorIndex = -1;
  if (Array.isArray(chat) && chat.length > 0) {
    for (let i = chat.length - 1; i >= 0; i -= 1) {
      if (chat[i]?.is_user) {
        userInput = String(chat[i].mes ?? '');
        userFloorIndex = i;
        break;
      }
    }
  }

  onStatusChange?.({ phase: 'recalling', mode: settings.recallMode, totalCards: store.cards.length });
  try {
    // 3. Run recall (Local / LLM logic / 200+ Crossfire)
    const recallResult = await runRecallPipeline({
      chat,
      store,
      settings,
      secrets,
      mvu,
      userInput,
      context,
      tavernHelper,
      signal,
      fetchImpl,
    });

    // 4. Format with Mingmeng lunar time grouping & inject via setExtensionPrompt
    const promptText = formatRecallPrompt(recallResult.selected, mvu, settings, recallResult.megaSummaries || []);
    const gmTurn = prepareGmPromptForTurn({ chat, store, settings, mvu });
    const effectsPrompt = formatActiveEffectsPrompt(store, mvu.presentActors);
    if (typeof setPrompt === 'function') {
      setPrompt('xy_memory_bridge', promptText, settings.promptPosition ?? 1, settings.promptDepth ?? 2);
      setPrompt(GM_PROMPT_KEY, gmTurn.promptText, settings.promptPosition ?? 1, 1);
      setPrompt(EFFECTS_PROMPT_KEY, effectsPrompt, settings.promptPosition ?? 1, 1);
    }

    // 5. Record compact per-floor recall snapshot for non-destructive chat-bubble badge
    if (userFloorIndex >= 0) {
      if (!store.recallByFloor || typeof store.recallByFloor !== 'object') {
        store.recallByFloor = {};
      }
      store.recallByFloor[String(userFloorIndex)] = {
        floorIndex: userFloorIndex,
        count: recallResult.selected.length,
        ts: Date.now(),
        items: recallResult.selected.map(card => {
          const dist = computeLunarDistance(card.date, card.shichen, mvu?.lunarDate, mvu?.shichen);
          return {
            id: card.id,
            timeLabel: dist.label || '过往旧事',
            date: card.date || '',
            timeSpan: card.timeSpan || '',
            location: card.location || '',
            actors: Array.isArray(card.actors) ? [...card.actors] : [],
            keyQuotes: Array.isArray(card.keyQuotes) ? [...card.keyQuotes] : [],
            summary: card.summary || '',
            boundaryNote: buildKnowledgeBoundaryNote(card, mvu),
          };
        }),
      };
      // Keep at most 40 latest floor snapshots to stay lightweight
      const keys = Object.keys(store.recallByFloor)
        .map(k => Number.parseInt(k, 10))
        .filter(Number.isInteger)
        .sort((a, b) => a - b);
      while (keys.length > 40) {
        const oldest = keys.shift();
        delete store.recallByFloor[String(oldest)];
      }
    }

    // 6. Lossless transient history window trim (never touches is_system or persisted chat)
    const trimResult = trimChatWindowInPlace(chat, store, settings);

    appendDiagnosticLog(store, {
      type: 'recall_ok',
      message: `发车前召回完成：模式=${recallResult.effectiveMode}${recallResult.crossfireTriggered ? '(≥200交火)' : ''}，注入 ${recallResult.selected.length}/${recallResult.totalCards} 张事件卡（约 ${promptText.length} 字），无损裁剪 ${trimResult.trimmedCount} 楼${gmTurn.hook ? '，GM天机已注入' : ''}${effectsPrompt ? '，百物Effect生效中' : ''}。`,
      detail: {
        stage1: recallResult.stage1,
        fallbackReason: recallResult.fallbackReason,
        recentIds: recallResult.recentIds,
        relevantIds: recallResult.relevantIds,
        gmHookId: gmTurn.hook?.id || null,
        effectsInjected: Boolean(effectsPrompt),
      },
    }, secrets);

    return {
      skipped: false,
      promptText,
      gmPromptText: gmTurn.promptText,
      effectsPromptText: effectsPrompt,
      recallResult,
      trimResult,
      syncResult,
    };
  } finally {
    onStatusChange?.({ phase: 'idle' });
  }
}
