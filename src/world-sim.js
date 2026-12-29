/**
 * v2.0 Background Off-screen Living Jianghu World Simulator (src/world-sim.js).
 * - Consumes read-only card capsule `globalThis.__XY_WORLD_SIM_SEED__` (ZERO worldbook reads/writes).
 * - Supports optional stronger model override (`settings.worldSimModel`) sharing existing endpoint & local API key.
 * - Free preview (exact input size, candidate off-screen heroines, event cards) before spending any tokens.
 * - Hardcoded security whitelist: off-screen living heroines only (never Zero-Time, never present actors,
 *   never sets 在场=true, never mutates affection/stamina/player/system), gazette capped at 5, foreshadow capped at 3.
 * - Safe MVU write + MESSAGE_UPDATED emit + deterministic one-click undo + floor rollback compatibility.
 */

import { getEffectivePrompt } from './constants.js';
import { callSecondaryLlmJson, isSecondaryLlmConfigured } from './llm-client.js';
import { computeLunarDistance, parseMingmengDate } from './lunar-time.js';
import { writeStatDataToFloor } from './mvu-guard.js';
import { readMvuSnapshot } from './mvu-reader.js';
import { appendDiagnosticLog, createEmptyWorldSimState } from './storage.js';

export const INTENSITY_PROFILES = Object.freeze({
  light: Object.freeze({
    id: 'light',
    label: '轻量（省额度）',
    maxCards: 2,
    maxHeroines: 2,
    allowForeshadow: false,
    allowMonthlyUpdate: false,
  }),
  normal: Object.freeze({
    id: 'normal',
    label: '常规（推荐）',
    maxCards: 4,
    maxHeroines: 3,
    allowForeshadow: true,
    allowMonthlyUpdate: false,
  }),
  deep: Object.freeze({
    id: 'deep',
    label: '深度（全江湖联动）',
    maxCards: 8,
    maxHeroines: 8,
    allowForeshadow: true,
    allowMonthlyUpdate: true,
  }),
});

const MONTH_CN_NAMES = [
  '', '正月', '二月', '三月', '四月', '五月', '六月',
  '七月', '八月', '九月', '十月', '冬月', '腊月',
];

const HARD_EXCLUDED_HEROINES = new Set(['零时']);
const MAX_GAZETTE_ENTRIES = 5;
const MAX_FORESHADOW_ENTRIES = 3;
const MAX_WORLD_SIM_HISTORY = 30;

function isRecord(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Read the read-only world seed capsule mounted by the card on globalThis.__XY_WORLD_SIM_SEED__.
 * Never reads or modifies any SillyTavern worldbook.
 */
export function readWorldSimSeed(globalObj = globalThis) {
  const raw = globalObj?.__XY_WORLD_SIM_SEED__;
  if (!isRecord(raw) || raw.schemaVersion !== 1) return null;
  const regions = isRecord(raw.regions) ? raw.regions : {};
  const heroines = isRecord(raw.heroines) ? raw.heroines : {};
  const monthlyArcs = isRecord(raw.monthlyArcs) ? raw.monthlyArcs : {};
  if (Object.keys(regions).length === 0 && Object.keys(heroines).length === 0) return null;
  return {
    schemaVersion: 1,
    cardId: typeof raw.cardId === 'string' ? raw.cardId : '',
    title: typeof raw.title === 'string' ? raw.title : '',
    regions,
    heroines,
    monthlyArcs,
  };
}

export function getIntensityProfile(intensity) {
  return INTENSITY_PROFILES[intensity] || INTENSITY_PROFILES.normal;
}

/**
 * Return eligible off-screen living main characters (strictly excluding present actors,
 * dead/undead actors, and 零时).
 */
export function getEligibleOffscreenHeroines(mvu, seed = null) {
  const mainChars = isRecord(mvu?.statData?.['主要角色']) ? mvu.statData['主要角色'] : null;
  if (!mainChars) return [];

  const eligible = [];
  for (const [name, data] of Object.entries(mainChars)) {
    if (!name || HARD_EXCLUDED_HEROINES.has(name) || !isRecord(data)) continue;
    const state = isRecord(data['状态']) ? data['状态'] : null;
    if (!state) continue;
    if (state['在场'] === true) continue;
    if (state['生死'] !== '存活') continue;

    const seedMeta = seed?.heroines?.[name] || null;
    eligible.push({
      name,
      currentLocation: String(state['所在地'] ?? '').trim(),
      currentMood: String(state['身体与神态'] ?? '').trim(),
      home: seedMeta?.home || '',
      roam: Array.isArray(seedMeta?.roam) ? seedMeta.roam : [],
      drive: seedMeta?.drive || '',
    });
  }
  return eligible;
}

/**
 * Evaluate whether background World Sim should trigger on the current floor.
 */
export function evaluateWorldSimTrigger({
  mvu,
  store,
  settings,
  sessionRunCount = 0,
  force = false,
}) {
  if (!settings?.enabled) {
    return { shouldRun: false, reason: 'extension_disabled', elapsedDays: null };
  }
  if (!force && !settings.worldSimEnabled) {
    return { shouldRun: false, reason: 'world_sim_disabled', elapsedDays: null };
  }

  const maxRuns = settings.worldSimMaxRunsPerSession ?? 12;
  if (sessionRunCount >= maxRuns) {
    return { shouldRun: false, reason: 'session_limit_reached', elapsedDays: null };
  }

  if (!mvu?.statData) {
    return { shouldRun: false, reason: 'no_mvu_stat_data', elapsedDays: null };
  }

  if (!force && mvu.inBattle) {
    return { shouldRun: false, reason: 'in_battle', elapsedDays: null };
  }

  if (mvu.realm === '真实世界') {
    return { shouldRun: false, reason: 'in_real_world', elapsedDays: null };
  }

  const ws = store?.worldSim || createEmptyWorldSimState();
  const prevRealm = ws.lastKnownRealm || '';

  if (force) {
    const dist = ws.lastSimLunarDate
      ? computeLunarDistance(ws.lastSimLunarDate, '', mvu.lunarDate, '')
      : { diffDays: null };
    return { shouldRun: true, reason: 'manual_force', elapsedDays: dist.diffDays };
  }

  // Trigger 1: Returning from 真实世界 back into 梦世界
  if (settings.worldSimTriggerOnRealmReturn && prevRealm === '真实世界' && mvu.realm === '梦世界') {
    const dist = ws.lastSimLunarDate
      ? computeLunarDistance(ws.lastSimLunarDate, '', mvu.lunarDate, '')
      : { diffDays: null };
    return { shouldRun: true, reason: 'realm_return', elapsedDays: dist.diffDays };
  }

  // Trigger 2: Mingmeng lunar calendar interval >= worldSimTriggerDays
  const triggerDays = settings.worldSimTriggerDays ?? 3;
  if (!mvu.lunarDate) {
    return { shouldRun: false, reason: 'no_lunar_date', elapsedDays: null };
  }

  let referenceDate = ws.lastSimLunarDate;
  if (!referenceDate && Array.isArray(store?.cards) && store.cards.length > 0) {
    // Use earliest event card date as baseline if never simulated yet
    const datedCards = store.cards.filter(c => c?.date);
    if (datedCards.length > 0) {
      datedCards.sort((a, b) => (a.floorEnd || 0) - (b.floorEnd || 0));
      referenceDate = datedCards[0].date;
    }
  }

  if (!referenceDate) {
    return { shouldRun: false, reason: 'baseline_not_established', elapsedDays: 0 };
  }

  const dist = computeLunarDistance(referenceDate, '', mvu.lunarDate, '');
  if (dist.diffDays !== null && dist.diffDays >= triggerDays) {
    return { shouldRun: true, reason: 'lunar_days_elapsed', elapsedDays: dist.diffDays };
  }

  return { shouldRun: false, reason: 'interval_not_reached', elapsedDays: dist.diffDays ?? 0 };
}

function selectReferenceEventCards(store, maxCards) {
  const cards = Array.isArray(store?.cards) ? store.cards : [];
  // Prefer public/witnessed recent cards; skip secret intimate cards unless explicitly public
  const eligible = cards.filter(c => c && c.summary && c.visibility !== 'secret');
  return [...eligible]
    .sort((a, b) => (b.floorEnd || 0) - (a.floorEnd || 0))
    .slice(0, maxCards);
}

function buildCurrentMonthArcLine(mvu, seed) {
  const parsed = parseMingmengDate(mvu?.lunarDate || '', mvu?.shichen || '');
  if (!parsed || !seed?.monthlyArcs) return '';
  const arc = seed.monthlyArcs[String(parsed.month)];
  if (!arc) return '';
  return `当前月份（第${parsed.month}月）主线骨架：${arc}（严禁剧透后续月份事件）`;
}

/**
 * Build a 100% free preview of World Sim inputs, candidate heroines, effective model, and char count.
 * Zero LLM API calls.
 */
export function buildWorldSimPreview({
  chat,
  store,
  settings,
  mvu = null,
  seed = null,
  tavernHelper = null,
}) {
  const effectiveMvu = mvu || readMvuSnapshot(chat, { tavernHelper });
  const effectiveSeed = seed !== undefined ? seed : readWorldSimSeed();
  const profile = getIntensityProfile(settings?.worldSimIntensity);
  const offscreenHeroines = getEligibleOffscreenHeroines(effectiveMvu, effectiveSeed);
  const referenceCards = selectReferenceEventCards(store, profile.maxCards);
  const effectiveModel = settings?.worldSimModel?.trim() || settings?.llmModel?.trim() || '';
  const usesStrongOverride = Boolean(settings?.worldSimModel?.trim() && settings.worldSimModel.trim() !== settings?.llmModel?.trim());

  const systemPrompt = getEffectivePrompt(settings, 'worldSim');
  const sections = [];

  sections.push(`【推演力度】：${profile.label}（最多更新 ${profile.maxHeroines} 位镜头外角色；${profile.allowForeshadow ? '可补1条伏笔' : '不新增伏笔'}；${profile.allowMonthlyUpdate ? '可更新当月动态' : '不改当月动态'}）`);
  sections.push(`【当前世界时间与玩家位置】：${effectiveMvu.realm || '梦世界'} ｜ ${effectiveMvu.lunarDate || '未记日'} ${effectiveMvu.shichen || ''} ｜ 玩家当前在：${effectiveMvu.location || '未明确'}`);

  if (effectiveSeed) {
    const regionLines = Object.entries(effectiveSeed.regions)
      .map(([name, info]) => `- ${name}（毗邻：${(info?.neighbors || []).join('、')}）：${info?.tone || ''}`);
    sections.push('【世界地理骨架（只读胶囊）】\n' + regionLines.join('\n'));
    const monthArc = buildCurrentMonthArcLine(effectiveMvu, effectiveSeed);
    if (monthArc) sections.push(monthArc);
  } else if (settings?.customWorldFramework?.trim()) {
    sections.push(`【自定义世界推进框架】\n${settings.customWorldFramework.trim().slice(0, 1200)}`);
  } else {
    sections.push('【世界骨架】：当前角色卡未挂载沙盘胶囊，请严格依据现有 MVU 状态与近期事件卡做克制推演。');
  }

  const heroineLines = offscreenHeroines.map(h => (
    `- ${h.name}｜当前所在：${h.currentLocation || '未知'}｜当前神态：${h.currentMood || '常'}｜常见活动州郡：${h.roam.join('、') || '不限'}｜行动倾向：${h.drive || '按性格自然行事'}`
  ));
  sections.push('【仅允许推演的镜头外存活角色】\n' + (heroineLines.length ? heroineLines.join('\n') : '（当前无符合条件的镜头外主要角色）'));

  const currentGazette = Array.isArray(effectiveMvu.statData?.['世界']?.['江湖邸报'])
    ? effectiveMvu.statData['世界']['江湖邸报']
    : [];
  if (currentGazette.length > 0) {
    sections.push('【现有最新江湖邸报（防重复）】\n' + currentGazette.slice(-3).join('\n'));
  }

  if (referenceCards.length > 0) {
    sections.push(
      '【近期可参考事件卡】\n'
      + referenceCards.map(c => `- [${c.date || '近期'}｜${c.location || ''}] ${c.summary}`).join('\n')
    );
  }

  if (settings?.worldSimExpectations?.trim()) {
    sections.push(`【玩家世界期望（仅作风声/钩子参考，严禁替玩家直接完成行动）】\n${settings.worldSimExpectations.trim().slice(0, 400)}`);
  }

  const userPrompt = sections.join('\n\n');
  const estimatedInputChars = systemPrompt.length + userPrompt.length;

  return {
    hasSeed: Boolean(effectiveSeed),
    seedTitle: effectiveSeed?.title || '',
    hasCustomFramework: Boolean(settings?.customWorldFramework?.trim()),
    profile,
    effectiveModel,
    usesStrongOverride,
    offscreenHeroines,
    referenceCards,
    systemPrompt,
    userPrompt,
    estimatedInputChars,
    mvu: effectiveMvu,
  };
}

function isAllowedRegionLocation(location, seed) {
  const clean = String(location || '').trim();
  if (!clean) return false;
  if (!seed || !isRecord(seed.regions) || Object.keys(seed.regions).length === 0) return true;
  const knownRegions = Object.keys(seed.regions);
  return knownRegions.some(region => clean.startsWith(region) || clean.includes(`${region}·`));
}

function mentionsFutureMonth(text, currentLunarDate) {
  const parsed = parseMingmengDate(currentLunarDate || '');
  if (!parsed || !text) return false;
  for (let m = parsed.month + 1; m <= 12; m += 1) {
    const label = MONTH_CN_NAMES[m];
    if (label && text.includes(label)) return true;
  }
  return false;
}

/**
 * Hardcoded security whitelist validator for World Sim proposals.
 * Strictly blocks:
 * - Any present actor (`在场 === true`), any non-living actor, or `零时`
 * - Setting `在场` to `true` (anti-magnet rule)
 * - Touching affection/fear/stamina/menstruation/pregnancy/clothing/switches/player/dualRealm/system
 * - Gazette > 5 items, foreshadow > 3 items, future-month spoilers
 */
export function validateWorldSimProposal(rawData, mvu, seed = null, settings = {}) {
  const acceptedPatches = [];
  const rejected = [];
  const profile = getIntensityProfile(settings?.worldSimIntensity);

  if (!isRecord(rawData) || !mvu?.statData) {
    return { acceptedPatches, rejected: [{ field: 'root', reason: 'invalid_payload_or_mvu' }], echoSummary: '' };
  }

  const mainChars = isRecord(mvu.statData['主要角色']) ? mvu.statData['主要角色'] : {};
  const world = isRecord(mvu.statData['世界']) ? mvu.statData['世界'] : {};

  // Reject any unexpected forbidden top-level keys if LLM attempted them
  for (const forbiddenTop of ['player', '玩家', 'dualRealm', '双界机制', '超级帅比系统', 'patches']) {
    if (rawData[forbiddenTop] !== undefined) {
      rejected.push({ field: forbiddenTop, reason: 'forbidden_top_level_field' });
    }
  }

  // 1. Validate off-screen living heroines
  const rawHeroines = Array.isArray(rawData.heroines) ? rawData.heroines : [];
  let acceptedHeroineCount = 0;
  const seenHeroines = new Set();

  for (const item of rawHeroines) {
    if (!isRecord(item)) continue;
    const name = String(item.name ?? '').trim();
    if (!name || seenHeroines.has(name)) continue;

    if (HARD_EXCLUDED_HEROINES.has(name)) {
      rejected.push({ field: `heroines.${name}`, reason: 'zero_time_excluded' });
      continue;
    }

    const target = mainChars[name];
    if (!isRecord(target) || !isRecord(target['状态'])) {
      rejected.push({ field: `heroines.${name}`, reason: 'not_in_main_characters' });
      continue;
    }

    if (target['状态']['在场'] === true) {
      rejected.push({ field: `heroines.${name}`, reason: 'character_is_present' });
      continue;
    }

    if (target['状态']['生死'] !== '存活') {
      rejected.push({ field: `heroines.${name}`, reason: 'character_not_alive' });
      continue;
    }

    // Record rejected attempts if model tried to sneak forbidden fields into heroine object
    for (const forbiddenKey of ['在场', 'present', '善意值', '爱意值', '恐惧值', '体力', '月信', '孕况', '穿着', '关键开关', '名分']) {
      if (item[forbiddenKey] !== undefined) {
        rejected.push({ field: `heroines.${name}.${forbiddenKey}`, reason: 'forbidden_character_field' });
      }
    }

    if (acceptedHeroineCount >= profile.maxHeroines) {
      rejected.push({ field: `heroines.${name}`, reason: 'exceeds_intensity_heroine_limit' });
      continue;
    }

    const newLoc = typeof item.location === 'string' ? item.location.trim() : '';
    const newMood = typeof item.mood === 'string' ? item.mood.trim() : '';
    const reason = typeof item.reason === 'string' ? item.reason.trim() : '后台江湖行程流动';
    let touchedThisHeroine = false;

    if (newLoc && newLoc !== target['状态']['所在地']) {
      if (!isAllowedRegionLocation(newLoc, seed)) {
        rejected.push({ field: `heroines.${name}.location`, reason: 'invalid_region_prefix' });
      } else {
        acceptedPatches.push({
          kind: 'leaf',
          path: `/主要角色/${name}/状态/所在地`,
          oldValue: target['状态']['所在地'],
          newValue: newLoc.slice(0, 80),
          reason,
        });
        touchedThisHeroine = true;
      }
    }

    if (newMood && newMood !== target['状态']['身体与神态']) {
      acceptedPatches.push({
        kind: 'leaf',
        path: `/主要角色/${name}/状态/身体与神态`,
        oldValue: target['状态']['身体与神态'],
        newValue: newMood.slice(0, 100),
        reason,
      });
      touchedThisHeroine = true;
    }

    if (touchedThisHeroine) {
      seenHeroines.add(name);
      acceptedHeroineCount += 1;
    }
  }

  // 2. Validate Gazette entry (/世界/江湖邸报, strictly capped at 5 entries)
  const rawGazette = typeof rawData.gazetteEntry === 'string' ? rawData.gazetteEntry.trim() : '';
  if (rawGazette) {
    if (mentionsFutureMonth(rawGazette, mvu.lunarDate)) {
      rejected.push({ field: 'gazetteEntry', reason: 'future_month_spoiler_blocked' });
    } else {
      const formatted = rawGazette.startsWith('[')
        ? rawGazette
        : `[${(mvu.lunarDate || '近日').replace(/[（(][^）)]*[）)]/g, '').trim()}·两郡六州] ${rawGazette}`;
      const existing = Array.isArray(world['江湖邸报']) ? [...world['江湖邸报']] : [];
      if (!existing.includes(formatted)) {
        const nextArr = [...existing, formatted.slice(0, 180)].slice(-MAX_GAZETTE_ENTRIES);
        acceptedPatches.push({
          kind: 'array_append_capped',
          path: '/世界/江湖邸报',
          oldValue: existing,
          newValue: nextArr,
          addedEntry: formatted.slice(0, 180),
          reason: '平行江湖邸报更新（自动保顶5条）',
        });
      }
    }
  }

  // 3. Validate Foreshadowing entry (/世界/暗流伏笔, strictly capped at 3 entries)
  const rawForeshadow = typeof rawData.foreshadowEntry === 'string' ? rawData.foreshadowEntry.trim() : '';
  if (rawForeshadow) {
    if (!profile.allowForeshadow) {
      rejected.push({ field: 'foreshadowEntry', reason: 'disallowed_in_light_intensity' });
    } else if (mentionsFutureMonth(rawForeshadow, mvu.lunarDate)) {
      rejected.push({ field: 'foreshadowEntry', reason: 'future_month_spoiler_blocked' });
    } else {
      const existing = Array.isArray(world['暗流伏笔']) ? [...world['暗流伏笔']] : [];
      const cleanEntry = rawForeshadow.slice(0, 140);
      if (!existing.includes(cleanEntry)) {
        const nextArr = [...existing, cleanEntry].slice(-MAX_FORESHADOW_ENTRIES);
        acceptedPatches.push({
          kind: 'array_append_capped',
          path: '/世界/暗流伏笔',
          oldValue: existing,
          newValue: nextArr,
          addedEntry: cleanEntry,
          reason: '延迟因果暗流伏笔（自动保顶3条）',
        });
      }
    }
  }

  // 4. Validate Monthly Arc Dynamics (deep intensity only, anti-spoiler)
  if (isRecord(rawData.monthlyUpdates)) {
    const monthly = isRecord(world['当月事件进度']) ? world['当月事件进度'] : null;
    const mapping = [
      ['jianghu', '江湖动态'],
      ['court', '朝廷动态'],
    ];
    for (const [srcKey, targetLeaf] of mapping) {
      const val = typeof rawData.monthlyUpdates[srcKey] === 'string' ? rawData.monthlyUpdates[srcKey].trim() : '';
      if (!val) continue;
      if (!profile.allowMonthlyUpdate) {
        rejected.push({ field: `monthlyUpdates.${srcKey}`, reason: 'disallowed_below_deep_intensity' });
        continue;
      }
      if (!monthly) {
        rejected.push({ field: `monthlyUpdates.${srcKey}`, reason: 'monthly_arc_missing_in_mvu' });
        continue;
      }
      if (mentionsFutureMonth(val, mvu.lunarDate)) {
        rejected.push({ field: `monthlyUpdates.${srcKey}`, reason: 'future_month_spoiler_blocked' });
        continue;
      }
      if (val !== monthly[targetLeaf]) {
        acceptedPatches.push({
          kind: 'leaf',
          path: `/世界/当月事件进度/${targetLeaf}`,
          oldValue: monthly[targetLeaf],
          newValue: val.slice(0, 120),
          reason: '当月平行势态演进',
        });
      }
    }
  }

  const echoSummary = typeof rawData.echoSummary === 'string' && rawData.echoSummary.trim()
    ? rawData.echoSummary.trim().slice(0, 160)
    : `本次后台推演共产出 ${acceptedPatches.length} 项平行江湖变动。`;

  return {
    acceptedPatches,
    rejected,
    echoSummary,
  };
}

/**
 * Pure helper: apply validated world-sim patches to a cloned stat_data object.
 */
export function applyWorldSimPatchesToStatData(statData, patches) {
  if (!isRecord(statData) || !Array.isArray(patches)) return null;
  const next = structuredClone(statData);
  const applied = [];

  for (const patch of patches) {
    if (!patch || typeof patch.path !== 'string') continue;
    const parts = patch.path.split('/').filter(Boolean);
    if (parts.length < 2) continue;

    let cursor = next;
    let reachable = true;
    for (let i = 0; i < parts.length - 1; i += 1) {
      if (!isRecord(cursor) || !Object.prototype.hasOwnProperty.call(cursor, parts[i])) {
        reachable = false;
        break;
      }
      cursor = cursor[parts[i]];
    }
    if (!reachable || !isRecord(cursor)) continue;

    const leaf = parts[parts.length - 1];
    const oldValue = structuredClone(cursor[leaf]);
    cursor[leaf] = structuredClone(patch.newValue);
    applied.push({
      path: patch.path,
      kind: patch.kind || 'leaf',
      oldValue,
      newValue: structuredClone(patch.newValue),
      addedEntry: patch.addedEntry || '',
      reason: patch.reason || '',
    });
  }

  return { statData: next, applied };
}

/**
 * Run one World Sim inference pass (respecting worldSimModel override & whitelist validation).
 */
export async function runWorldSim({
  chat,
  store,
  settings,
  secrets,
  context = null,
  tavernHelper = null,
  seed = undefined,
  signal = null,
  fetchImpl = null,
  force = false,
  sessionRunCount = 0,
}) {
  const mvu = readMvuSnapshot(chat, { tavernHelper });
  const trigger = evaluateWorldSimTrigger({ mvu, store, settings, sessionRunCount, force });
  if (!trigger.shouldRun) {
    return { status: 'skipped', reason: trigger.reason, elapsedDays: trigger.elapsedDays };
  }

  const effectiveSettings = settings.worldSimModel?.trim()
    ? { ...settings, llmModel: settings.worldSimModel.trim() }
    : settings;

  if (!isSecondaryLlmConfigured(effectiveSettings, secrets)) {
    return { status: 'not_configured', reason: 'secondary_llm_not_configured' };
  }

  const preview = buildWorldSimPreview({
    chat,
    store,
    settings,
    mvu,
    seed,
    tavernHelper,
  });

  try {
    const { data, retried } = await callSecondaryLlmJson({
      settings: effectiveSettings,
      secrets,
      context,
      messages: [
        { role: 'system', content: preview.systemPrompt },
        { role: 'user', content: preview.userPrompt },
      ],
      timeoutMs: (settings.llmTimeoutSec || 90) * 1000,
      externalSignal: signal,
      temperature: 0.45,
      maxTokens: 1200,
      fetchImpl,
      validate: parsed => isRecord(parsed),
    });

    const validated = validateWorldSimProposal(data, mvu, seed !== undefined ? seed : readWorldSimSeed(), settings);
    const floorIndex = mvu.sourceFloor >= 0 ? mvu.sourceFloor : Math.max(0, (chat?.length || 1) - 1);

    appendDiagnosticLog(store, {
      type: 'world_sim_ok',
      message: `江湖沙盘推演完成（模型=${preview.effectiveModel || '酒馆静默'}，触发=${trigger.reason}）：产出 ${validated.acceptedPatches.length} 项合规变动，拦截 ${validated.rejected.length} 项${retried ? '（经格式重试）' : ''}。`,
      detail: { echoSummary: validated.echoSummary, rejected: validated.rejected },
    }, secrets);

    return {
      status: 'ok',
      triggerReason: trigger.reason,
      effectiveModel: preview.effectiveModel,
      usesStrongOverride: preview.usesStrongOverride,
      floorIndex,
      lunarDate: mvu.lunarDate || '',
      proposal: {
        floorIndex,
        lunarDate: mvu.lunarDate || '',
        triggerReason: trigger.reason,
        effectiveModel: preview.effectiveModel,
        patches: validated.acceptedPatches,
        rejected: validated.rejected,
        echoSummary: validated.echoSummary,
      },
    };
  } catch (error) {
    appendDiagnosticLog(store, {
      type: 'world_sim_error',
      message: `江湖沙盘推演失败：${error?.message || String(error)}`,
    }, secrets);
    return {
      status: 'error',
      code: error?.code || 'unknown',
      error: error?.message || String(error),
    };
  }
}

/**
 * Commit a validated World Sim proposal to latest floor MVU stat_data, emit MESSAGE_UPDATED,
 * and append an undoable history record to store.worldSim.history.
 */
export async function applyWorldSimProposal({
  proposal,
  chat,
  store,
  context = null,
  tavernHelper = null,
  secrets = null,
}) {
  if (!proposal || !Array.isArray(proposal.patches) || proposal.patches.length === 0) {
    return { ok: false, error: 'no_patches' };
  }
  const mvu = readMvuSnapshot(chat, { tavernHelper, maxIndex: proposal.floorIndex });
  if (!mvu.statData) {
    return { ok: false, error: 'stat_data_not_found' };
  }

  const targetFloor = mvu.sourceFloor >= 0 ? mvu.sourceFloor : proposal.floorIndex;
  const appliedResult = applyWorldSimPatchesToStatData(mvu.statData, proposal.patches);
  if (!appliedResult || appliedResult.applied.length === 0) {
    return { ok: false, error: 'no_applicable_patches' };
  }

  const writeRes = await writeStatDataToFloor({
    chat,
    floorIndex: targetFloor,
    nextStatData: appliedResult.statData,
    context,
    tavernHelper,
  });
  if (!writeRes.ok) return writeRes;

  if (!store.worldSim || typeof store.worldSim !== 'object') {
    store.worldSim = createEmptyWorldSimState();
  }

  const entry = {
    id: `wsim_${Date.now().toString(36)}`,
    ts: Date.now(),
    floorIndex: targetFloor,
    lunarDate: proposal.lunarDate || mvu.lunarDate || '',
    triggerReason: proposal.triggerReason || 'manual',
    effectiveModel: proposal.effectiveModel || '',
    echoSummary: proposal.echoSummary || '',
    applied: appliedResult.applied,
    undone: false,
  };

  store.worldSim.history.unshift(entry);
  if (store.worldSim.history.length > MAX_WORLD_SIM_HISTORY) {
    store.worldSim.history.length = MAX_WORLD_SIM_HISTORY;
  }
  store.worldSim.lastSimFloor = targetFloor;
  store.worldSim.lastSimLunarDate = entry.lunarDate;
  if (mvu.realm) store.worldSim.lastKnownRealm = mvu.realm;

  appendDiagnosticLog(store, {
    type: 'world_sim_apply',
    message: `已将 ${appliedResult.applied.length} 项江湖沙盘推演写入第 ${targetFloor} 楼 MVU 并通知刷新界面。`,
    detail: entry.echoSummary,
  }, secrets);

  return {
    ok: true,
    entryId: entry.id,
    applied: appliedResult.applied,
    emittedMessageUpdated: writeRes.emittedMessageUpdated,
    method: writeRes.method,
  };
}

/**
 * Deterministic one-click undo for any applied World Sim history entry.
 */
export async function undoWorldSimHistoryEntry({
  entryId,
  chat,
  store,
  context = null,
  tavernHelper = null,
  secrets = null,
}) {
  const history = store?.worldSim?.history;
  if (!Array.isArray(history)) return { ok: false, error: 'no_history' };
  const entry = history.find(item => item.id === entryId && !item.undone);
  if (!entry) return { ok: false, error: 'entry_not_found' };

  const mvu = readMvuSnapshot(chat, { tavernHelper, maxIndex: entry.floorIndex });
  if (!mvu.statData) return { ok: false, error: 'stat_data_not_found' };

  const reversePatches = entry.applied.map(item => ({
    path: item.path,
    kind: item.kind,
    newValue: item.oldValue,
    reason: 'undo_world_sim',
  }));
  const reverted = applyWorldSimPatchesToStatData(mvu.statData, reversePatches);
  if (!reverted) return { ok: false, error: 'revert_failed' };

  const writeRes = await writeStatDataToFloor({
    chat,
    floorIndex: entry.floorIndex,
    nextStatData: reverted.statData,
    context,
    tavernHelper,
  });
  if (!writeRes.ok) return writeRes;

  entry.undone = true;
  const latestActive = history.find(item => !item.undone) || null;
  store.worldSim.lastSimFloor = latestActive ? latestActive.floorIndex : 0;
  store.worldSim.lastSimLunarDate = latestActive ? (latestActive.lunarDate || '') : '';

  appendDiagnosticLog(store, {
    type: 'world_sim_undo',
    message: `已撤销第 ${entry.floorIndex} 楼的江湖沙盘推演（共恢复 ${entry.applied.length} 项 MVU 字段）。`,
  }, secrets);

  return {
    ok: true,
    revertedCount: entry.applied.length,
    emittedMessageUpdated: writeRes.emittedMessageUpdated,
  };
}
