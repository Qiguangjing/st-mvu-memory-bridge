/**
 * Core constants, defaults, MVU path contracts, and built-in prompt templates.
 * Zero runtime dependencies; pure ES Module for SillyTavern browser extensions.
 */

export const EXTENSION_ID = 'xyMemoryBridge';
export const PROMPT_KEY = 'xy_memory_bridge';
export const CSS_PREFIX = 'xy-mb';
export const LOCAL_SECRETS_KEY = 'xyMemoryBridge.localSecrets.v1';
export const STORAGE_SCHEMA_VERSION = 1;
export const SETTINGS_SCHEMA_VERSION = 2;

export const DEFAULT_PROMPTS = Object.freeze({
  summarize: [
    '你是一个客观、中立的虚构古风武侠小说「剧情连续性档案记录员」。',
    '你的唯一职责是从给定的历史剧情片段中，忠实提炼已经发生的既成事实并输出结构化 JSON 事件卡；你严禁续写正文、严禁道德说教、严禁替角色编造未发生的情节。',
    '【记录原则】',
    '1. 只记录实际已经发生的事件、行动、重要对话承诺、关系转折、恩怨伏笔、物品/钱财得失与后果；口头设想或未兑现的念头须标明“口头提及/尚未兑现”。',
    '2. 遇到武侠冲突或成人亲密（NSFW）情节时，采取客观纪实的档案语言忠实记录所有影响后续连续性的事实要素：参与人物、当时起因与双方真实意愿性质（如两情相悦/半推半就/利益交易/威逼顺从，绝不美化或洗白）、关键节点（是否初次、是否多人同场、有无防护或服避子药等）、事后真实情绪态度与遗留因果，不回避也不扩写露骨描写。',
    '3. 若提供了多个连续楼层，按独立场景或独立因果事件自然拆分成合适数量的事件卡，避免把完全无关的多件事硬塞成一句。',
    '4. 必须同时记清两项高价值细节：① timeSpan（本段剧情内经历了多久的时间流逝，如“辰时至午后约两时辰”“三日水路赶路”）；② keyQuotes（本段里最有分量的 0～3 句关键原话、承诺原句、暗号或狠话，保留说话人，如 "秦雪茶：回城请我吃两笼热糖藕"）。',
    '5. 必须同步标定知情边界：结合【当前 MVU 在场角色】与【玩家当前马甲】，给出 visibility（"public"=公开邸报/当街周知；"witnessed"=局部目击，仅当事人知晓；"secret"=密谋/偷情/私密/易容暗行）与 knownBy（亲眼目睹或对话中明确获知此事的角色全名数组；若玩家易容用马甲且未掉马，不得把未识破者归为知晓玩家本尊身份）；如有人仅听闻二手残缺传闻，可写入 heardVersions。',
    '6. 仅输出合法 JSON 对象，格式为：{"events":[{"realm":"梦世界或真实世界","date":"农历日期","shichen":"时辰","timeSpan":"耗时/时间流逝","location":"地点","actors":["人物1"],"tags":["标签1"],"keyQuotes":["人物1：关键原话"],"visibility":"witnessed","knownBy":["人物1"],"heardVersions":[{"actor":"旁人","date":"日期","version":"仅听闻的残缺传闻"}],"summary":"简明客观摘要","openThread":true}]}，不要输出任何额外说明文字。',
  ].join('\n'),

  megaSummary: [
    '你是一个客观简练的虚构武侠小说「旧事合卷归档员」。',
    '请把给定的多条早期事件卡浓缩合并为 1 段高信息密度的「过往卷宗大总结」，专门供经典直出模式长期携带。',
    '【合并原则】',
    '1. 保留关键因果转折、核心人物关系变化、未兑现承诺、重要原话与时间跨度，去掉流水账细节。',
    '2. 仅输出合法 JSON：{"dateRange":"起止农历日期","summary":"不超过360字的凝练大总结"}，不要输出额外解释。',
  ].join('\n'),

  recall: [
    '你是一个纯粹的「虚构故事历史记忆检索员」。',
    '你的唯一职责是根据当前场景状态（界域、农历时间、地点、在场人物、未了心愿/伏笔）、最近对话与玩家本轮输入，从候选事件卡目录中挑选出对接下来剧情连续性最有因果关联的事件卡 ID。',
    '【铁律】',
    '1. 只做记忆筛选，绝不进行剧情推进、绝不改写设定、绝不输出建议剧情。',
    '2. 优先挑选：与当前在场人物有共同经历或未了旧账的卡片、与本轮输入/近期对话存在隐藏因果或伏笔呼应的卡片、同地点或同一支线的旧事。',
    '3. 仅输出合法 JSON 对象：{"selectedIds":["ev_001","ev_002"],"reason":"不超过25字的筛选说明"}，严格只返回候选目录中存在的 ID，不要输出任何额外文本。',
  ].join('\n'),

  mvuGuard: [
    '你是一个严谨的《逍遥·似梦非梦》MVU 叶子变量巡检员。',
    '请对照【本楼最新正文】与【当前 MVU 精简快照】，检查正文里已经明确发生、但当前 MVU 中疑似漏更新的叶子字段。',
    '【安全铁律】',
    '1. 只允许输出确实在本楼正文已发生的硬状态变化（如当前位置、银两/铜钱增减、体力明显消耗或恢复、主要角色或百花谱人物登场/离场、玩家获得/消耗/遗失兵器与物品、已发生的亲密起因/经验或明确好感变动）。',
    '2. 物品增减须写精确叶子路径 /玩家/兵器与物品/{物品名}：新获得或数量变化填简短状态字符串（如 "剩余2份·药铺购得"），彻底用完/消耗/遗失填 null；严禁整块覆写 /玩家/兵器与物品。',
    '3. 严禁整块覆写 /主要角色/{角色名}、/主要角色/{角色名}/状态 或 /主要角色/{角色名}/穿着，只允许精确到叶子路径。',
    '4. 严禁修改 /世界/超级帅比系统，严禁凭空赋予“天下无双”兵器或“失传绝学”功法。',
    '5. 仅输出合法 JSON：{"patches":[{"path":"/世界/当前位置","oldValue":"旧值","newValue":"新值","reason":"简短依据"}]}；若无漏更请输出 {"patches":[]}。',
  ].join('\n'),

  worldSim: [
    '你是一个克制、客观的虚构古风武侠世界「后台活江湖沙盘推演员」。',
    '你的职责是在时间跨过数日或玩家从真实世界醒回梦世界后，仅根据【精简世界骨架胶囊】、【镜头外存活角色当前状态】、【近期公开/相关事件卡】与可选的【玩家世界期望】，推演镜头外平行江湖的自然流动。',
    '【绝对铁律】',
    '1. 只推演镜头外且存活的候选主要角色（严禁改动当前在场角色，严禁把未在场角色拉进玩家屋里或设为在场，严禁触碰零时、玩家属性、善意/爱意/恐惧、体力、月信、孕况、穿着与关键开关）。',
    '2. 每位推演角色仅允许更新「所在地」（须落在合法州郡范围内，符合角色行动轨迹与志趣）和「身体与神态」（简明反映她当下在忙什么、精神状态如何）。',
    '3. 江湖邸报最多产出 1 条简讯，须带 `[农历日期·州郡]` 前缀；可选产出最多 1 条延迟暗流伏笔；当月动态仅允许演进当前月份内的客观变化，严禁剧透后续未到月份的大事件。',
    '4. 若提供【玩家世界期望】，仅可将其作为茶楼风声、邸报或伏笔钩子自然埋下，严禁替玩家直接完成行动或强行送机缘。',
    '5. 仅输出严格合法 JSON：{"heroines":[{"name":"角色名","location":"州郡·具体去处","mood":"简明身体与神态","reason":"不超过25字动因"}],"gazetteEntry":"[农历日期·州郡] 简讯或空字符串","foreshadowEntry":"延迟伏笔或空字符串","monthlyUpdates":{"jianghu":"可选江湖动态或空字符串","court":"可选朝廷动态或空字符串"},"echoSummary":"不超过80字的本次后台江湖余响总览"}。',
  ].join('\n'),
});

export const DEFAULT_SETTINGS = Object.freeze({
  settingsSchemaVersion: SETTINGS_SCHEMA_VERSION,
  enabled: true,
  uiMode: 'simple', // 'simple' | 'full'
  // Summarizer
  summarizeEvery: 3,
  deferLatest: 1,
  maxSummaryChars: 220,
  // Recall modes: 'classic' (no pre-send recall + mega-summary) | 'llm_logic' (AI time & logic recall + 200+ crossfire) | 'vector_only' | 'local' (legacy compat)
  recallMode: 'llm_logic',
  classicRecentCount: 15,
  crossfireThreshold: 200,
  crossfireTopN: 40,
  vectorCoarseEnabled: false,
  recallRecentCount: 4,
  recallRelevantCount: 16,
  recallMaxChars: 0, // 0 = count-driven without truncation
  includeLunarTimeGroups: true,
  includeMvuSlimHint: true,
  promptPosition: 1, // SillyTavern extension_prompt_types.IN_CHAT (1) or IN_PROMPT (0)
  promptDepth: 2,
  // Lossless window trim
  windowTrimEnabled: true,
  keepRawTurns: 12,
  // Secondary LLM backend & model params (API keys NEVER stored here!)
  llmMode: 'custom_openai', // 'custom_openai' | 'tavern_profile' | 'st_quiet'
  tavernProfileId: '',
  llmBaseUrl: '',
  llmModel: '',
  llmTemperature: 1,
  llmMaxTokens: 60000,
  llmTimeoutSec: 300,
  llmRetries: 1,
  recallTimeoutSec: 45,
  // Multi-preset API profiles (non-secret metadata only; keys stored in localStorage by presetId)
  apiPresets: [],
  activeApiPresetId: '',
  defaultApiPresetId: '',
  // Optional Vector API endpoints (Option B; keys NEVER stored here!)
  embeddingBaseUrl: '',
  embeddingModel: '',
  rerankBaseUrl: '',
  rerankModel: '',
  vectorTimeoutSec: 20,
  // MVU Guard
  mvuGuardEnabled: true,
  mvuGuardMode: 'suggest', // 'suggest' | 'auto'
  mvuSettleWaitMs: 1500, // wait up to 1500-2000ms for MVU async write before auditing
  // Floating button integration with 逍遥玉匣
  floatingButtonMode: 'auto', // 'auto' | 'hide_with_yuxia' | 'always_show' | 'always_hide'
  showBubbleRecallBadge: true, // non-destructive collapsible recall badge inside user chat bubble
  // World Sim (v2.0 off-screen living Jianghu sandbox)
  worldSimEnabled: false,
  worldSimModel: '', // optional stronger model override; empty reuses llmModel
  worldSimIntensity: 'normal', // 'light' | 'normal' | 'deep'
  worldSimTriggerDays: 3, // 1..10 lunar days interval
  worldSimTriggerOnRealmReturn: true,
  worldSimApplyMode: 'preview', // 'preview' | 'auto'
  worldSimMaxRunsPerSession: 12,
  worldSimExpectations: '',
  customWorldFramework: '',
  // GM Event Director (v2.1 player-facing GM oracle & convergence)
  gmEnabled: true,
  gmPaused: false,
  gmDrawProbability: 25, // 0..100% auto chance per turn when no manual hook is injected
  gmBlockedTags: [], // e.g. ['虐心线', '第三者竞争']
  gmBlockedKeywords: '',
  // Editable prompts (empty = use DEFAULT_PROMPTS)
  customPrompts: {
    summarize: '',
    recall: '',
    mvuGuard: '',
    worldSim: '',
  },
});

export const SAFETY_LIMITS = Object.freeze({
  minSummarizeEvery: 1,
  maxSummarizeEvery: 20,
  minDeferLatest: 0,
  maxDeferLatest: 5,
  minSummaryChars: 120,
  maxSummaryChars: 1000,
  minCrossfireThreshold: 20,
  maxCrossfireThreshold: 1000,
  minCrossfireTopN: 10,
  maxCrossfireTopN: 100,
  minRecallRecent: 0,
  maxRecallRecent: 20,
  minRecallRelevant: 4,
  maxRecallRelevant: 40,
  minKeepRawTurns: 2,
  maxKeepRawTurns: 60,
  maxLogs: 80,
  maxTrash: 200,
  maxGuardAudit: 40,
});

export const MVU_GUARD_FORBIDDEN_PATHS = Object.freeze([
  '/世界/超级帅比系统',
]);

export const MVU_GUARD_FORBIDDEN_VALUE_KEYWORDS = Object.freeze([
  '天下无双',
  '失传绝学',
]);

export const MVU_GUARD_ALLOWED_EXACT_PATHS = new Set([
  '/世界/当前界域',
  '/世界/农历日期',
  '/世界/时辰',
  '/世界/天气',
  '/世界/当前位置',
  '/世界/当前战况',
  '/玩家/当前马甲',
  '/玩家/当前行头',
  '/玩家/身体状态',
  '/玩家/体力',
  '/玩家/银两',
  '/玩家/铜钱',
  '/玩家/守正值',
  '/玩家/破妄值',
]);

export const MVU_GUARD_MAIN_CHAR_STATE_LEAVES = new Set([
  '在场',
  '所在地',
  '身体与神态',
  '体力',
  '月信',
  '情欲值',
  '充盈度',
  '孕况',
]);

export const MVU_GUARD_MAIN_CHAR_SCALAR_LEAVES = new Set([
  '善意值',
  '爱意值',
  '恐惧值',
  '名分',
  '关系阶段',
  '亲密经验',
  '亲密起因',
  '关键开关',
]);

export const MVU_GUARD_HAREM_LEAVES = new Set([
  '在场',
  '体力',
  '身体与神态',
  '善意值',
  '爱意值',
  '恐惧值',
  '名分',
  '关系与态度',
  '亲密起因',
  '互动记录与体验',
  '月信',
  '情欲值',
  '充盈度',
  '孕况',
  '遗留因果',
]);

export function clampInt(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

export function clampFloat(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.round(Math.min(max, Math.max(min, num)) * 100) / 100;
}

function normalizeApiPresets(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : '';
    const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : '';
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    const llmMode = ['custom_openai', 'tavern_profile', 'st_quiet'].includes(item.llmMode)
      ? item.llmMode
      : 'custom_openai';
    out.push({
      id,
      name: name.slice(0, 40),
      llmMode,
      tavernProfileId: typeof item.tavernProfileId === 'string' ? item.tavernProfileId.trim() : '',
      llmBaseUrl: typeof item.llmBaseUrl === 'string' ? item.llmBaseUrl.trim() : '',
      llmModel: typeof item.llmModel === 'string' ? item.llmModel.trim() : '',
      llmTemperature: clampFloat(item.llmTemperature, 0, 2, DEFAULT_SETTINGS.llmTemperature),
      llmMaxTokens: clampInt(item.llmMaxTokens, 256, 200000, DEFAULT_SETTINGS.llmMaxTokens),
      llmTimeoutSec: clampInt(item.llmTimeoutSec, 10, 600, DEFAULT_SETTINGS.llmTimeoutSec),
      llmRetries: clampInt(item.llmRetries, 0, 3, DEFAULT_SETTINGS.llmRetries),
    });
  }
  return out.slice(0, 20);
}

export function normalizeSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const custom = src.customPrompts && typeof src.customPrompts === 'object' ? src.customPrompts : {};
  const allowedRecallModes = ['classic', 'llm_logic', 'vector_only', 'local'];
  const allowedLlmModes = ['custom_openai', 'tavern_profile', 'st_quiet'];

  // One-time migration from v1 (v2.2.0 and earlier) legacy API defaults:
  // only upgrades exact old default values (0.2 / 1600 / 90) so user-customized numbers are preserved.
  const prevSchemaVersion = Number.isInteger(src.settingsSchemaVersion) ? src.settingsSchemaVersion : 1;
  const rawTemp = prevSchemaVersion < 2 && Number(src.llmTemperature) === 0.2
    ? DEFAULT_SETTINGS.llmTemperature
    : src.llmTemperature;
  const rawMaxTokens = prevSchemaVersion < 2 && Number(src.llmMaxTokens) === 1600
    ? DEFAULT_SETTINGS.llmMaxTokens
    : src.llmMaxTokens;
  const rawTimeoutSec = prevSchemaVersion < 2 && Number(src.llmTimeoutSec) === 90
    ? DEFAULT_SETTINGS.llmTimeoutSec
    : src.llmTimeoutSec;

  return {
    ...DEFAULT_SETTINGS,
    ...src,
    settingsSchemaVersion: SETTINGS_SCHEMA_VERSION,
    enabled: src.enabled !== undefined ? Boolean(src.enabled) : DEFAULT_SETTINGS.enabled,
    uiMode: src.uiMode === 'full' ? 'full' : 'simple',
    summarizeEvery: clampInt(src.summarizeEvery, SAFETY_LIMITS.minSummarizeEvery, SAFETY_LIMITS.maxSummarizeEvery, DEFAULT_SETTINGS.summarizeEvery),
    deferLatest: clampInt(src.deferLatest, SAFETY_LIMITS.minDeferLatest, SAFETY_LIMITS.maxDeferLatest, DEFAULT_SETTINGS.deferLatest),
    maxSummaryChars: clampInt(src.maxSummaryChars, SAFETY_LIMITS.minSummaryChars, SAFETY_LIMITS.maxSummaryChars, DEFAULT_SETTINGS.maxSummaryChars),
    recallMode: allowedRecallModes.includes(src.recallMode) ? src.recallMode : DEFAULT_SETTINGS.recallMode,
    classicRecentCount: clampInt(src.classicRecentCount, 4, 40, DEFAULT_SETTINGS.classicRecentCount),
    crossfireThreshold: clampInt(src.crossfireThreshold, SAFETY_LIMITS.minCrossfireThreshold, SAFETY_LIMITS.maxCrossfireThreshold, DEFAULT_SETTINGS.crossfireThreshold),
    crossfireTopN: clampInt(src.crossfireTopN, SAFETY_LIMITS.minCrossfireTopN, SAFETY_LIMITS.maxCrossfireTopN, DEFAULT_SETTINGS.crossfireTopN),
    vectorCoarseEnabled: Boolean(src.vectorCoarseEnabled),
    recallRecentCount: clampInt(src.recallRecentCount, SAFETY_LIMITS.minRecallRecent, SAFETY_LIMITS.maxRecallRecent, DEFAULT_SETTINGS.recallRecentCount),
    recallRelevantCount: clampInt(src.recallRelevantCount, SAFETY_LIMITS.minRecallRelevant, SAFETY_LIMITS.maxRecallRelevant, DEFAULT_SETTINGS.recallRelevantCount),
    recallMaxChars: clampInt(src.recallMaxChars, 0, 20000, DEFAULT_SETTINGS.recallMaxChars),
    includeLunarTimeGroups: src.includeLunarTimeGroups !== undefined ? Boolean(src.includeLunarTimeGroups) : DEFAULT_SETTINGS.includeLunarTimeGroups,
    includeMvuSlimHint: src.includeMvuSlimHint !== undefined ? Boolean(src.includeMvuSlimHint) : DEFAULT_SETTINGS.includeMvuSlimHint,
    promptPosition: src.promptPosition === 0 ? 0 : 1,
    promptDepth: clampInt(src.promptDepth, 0, 20, DEFAULT_SETTINGS.promptDepth),
    windowTrimEnabled: src.windowTrimEnabled !== undefined ? Boolean(src.windowTrimEnabled) : DEFAULT_SETTINGS.windowTrimEnabled,
    keepRawTurns: clampInt(src.keepRawTurns, SAFETY_LIMITS.minKeepRawTurns, SAFETY_LIMITS.maxKeepRawTurns, DEFAULT_SETTINGS.keepRawTurns),
    llmMode: allowedLlmModes.includes(src.llmMode) ? src.llmMode : DEFAULT_SETTINGS.llmMode,
    tavernProfileId: typeof src.tavernProfileId === 'string' ? src.tavernProfileId.trim() : '',
    llmBaseUrl: typeof src.llmBaseUrl === 'string' ? src.llmBaseUrl.trim() : '',
    llmModel: typeof src.llmModel === 'string' ? src.llmModel.trim() : '',
    llmTemperature: clampFloat(rawTemp, 0, 2, DEFAULT_SETTINGS.llmTemperature),
    llmMaxTokens: clampInt(rawMaxTokens, 256, 200000, DEFAULT_SETTINGS.llmMaxTokens),
    llmTimeoutSec: clampInt(rawTimeoutSec, 10, 600, DEFAULT_SETTINGS.llmTimeoutSec),
    llmRetries: clampInt(src.llmRetries, 0, 3, DEFAULT_SETTINGS.llmRetries),
    recallTimeoutSec: clampInt(src.recallTimeoutSec, 5, 180, DEFAULT_SETTINGS.recallTimeoutSec),
    apiPresets: normalizeApiPresets(src.apiPresets),
    activeApiPresetId: typeof src.activeApiPresetId === 'string' ? src.activeApiPresetId.trim() : '',
    defaultApiPresetId: typeof src.defaultApiPresetId === 'string' ? src.defaultApiPresetId.trim() : '',
    embeddingBaseUrl: typeof src.embeddingBaseUrl === 'string' ? src.embeddingBaseUrl.trim() : '',
    embeddingModel: typeof src.embeddingModel === 'string' ? src.embeddingModel.trim() : '',
    rerankBaseUrl: typeof src.rerankBaseUrl === 'string' ? src.rerankBaseUrl.trim() : '',
    rerankModel: typeof src.rerankModel === 'string' ? src.rerankModel.trim() : '',
    vectorTimeoutSec: clampInt(src.vectorTimeoutSec, 5, 90, DEFAULT_SETTINGS.vectorTimeoutSec),
    mvuGuardEnabled: src.mvuGuardEnabled !== undefined ? Boolean(src.mvuGuardEnabled) : DEFAULT_SETTINGS.mvuGuardEnabled,
    mvuGuardMode: src.mvuGuardMode === 'auto' ? 'auto' : 'suggest',
    mvuSettleWaitMs: clampInt(src.mvuSettleWaitMs, 0, 5000, DEFAULT_SETTINGS.mvuSettleWaitMs),
    floatingButtonMode: ['auto', 'hide_with_yuxia', 'always_show', 'always_hide'].includes(src.floatingButtonMode)
      ? src.floatingButtonMode
      : DEFAULT_SETTINGS.floatingButtonMode,
    showBubbleRecallBadge: src.showBubbleRecallBadge !== undefined
      ? Boolean(src.showBubbleRecallBadge)
      : DEFAULT_SETTINGS.showBubbleRecallBadge,
    worldSimEnabled: Boolean(src.worldSimEnabled),
    worldSimModel: typeof src.worldSimModel === 'string' ? src.worldSimModel.trim() : '',
    worldSimIntensity: ['light', 'normal', 'deep'].includes(src.worldSimIntensity)
      ? src.worldSimIntensity
      : DEFAULT_SETTINGS.worldSimIntensity,
    worldSimTriggerDays: clampInt(src.worldSimTriggerDays, 1, 10, DEFAULT_SETTINGS.worldSimTriggerDays),
    worldSimTriggerOnRealmReturn: src.worldSimTriggerOnRealmReturn !== undefined
      ? Boolean(src.worldSimTriggerOnRealmReturn)
      : DEFAULT_SETTINGS.worldSimTriggerOnRealmReturn,
    worldSimApplyMode: src.worldSimApplyMode === 'auto' ? 'auto' : 'preview',
    worldSimMaxRunsPerSession: clampInt(src.worldSimMaxRunsPerSession, 1, 50, DEFAULT_SETTINGS.worldSimMaxRunsPerSession),
    worldSimExpectations: typeof src.worldSimExpectations === 'string' ? src.worldSimExpectations.trim() : '',
    customWorldFramework: typeof src.customWorldFramework === 'string' ? src.customWorldFramework.trim() : '',
    gmEnabled: src.gmEnabled !== undefined ? Boolean(src.gmEnabled) : DEFAULT_SETTINGS.gmEnabled,
    gmPaused: Boolean(src.gmPaused),
    gmDrawProbability: clampInt(src.gmDrawProbability, 0, 100, DEFAULT_SETTINGS.gmDrawProbability),
    gmBlockedTags: Array.isArray(src.gmBlockedTags)
      ? [...new Set(src.gmBlockedTags.map(t => String(t ?? '').trim()).filter(Boolean))]
      : [],
    gmBlockedKeywords: typeof src.gmBlockedKeywords === 'string' ? src.gmBlockedKeywords.trim() : '',
    customPrompts: {
      summarize: typeof custom.summarize === 'string' ? custom.summarize : '',
      recall: typeof custom.recall === 'string' ? custom.recall : '',
      mvuGuard: typeof custom.mvuGuard === 'string' ? custom.mvuGuard : '',
      worldSim: typeof custom.worldSim === 'string' ? custom.worldSim : '',
    },
  };
}

export function getEffectivePrompt(settings, key) {
  const custom = settings?.customPrompts?.[key];
  if (typeof custom === 'string' && custom.trim()) return custom.trim();
  return DEFAULT_PROMPTS[key] || '';
}
