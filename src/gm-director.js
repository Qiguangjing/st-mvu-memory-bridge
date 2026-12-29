/**
 * v2.1 Player-facing Jianghu GM Event Director (src/gm-director.js).
 * - Pure clean-room implementation (MIT). Zero worldbook reads/writes.
 * - Draw probability + pause switch, draw-preview-then-inject / lock / clear.
 * - 3 scales (微澜插曲 / 位移揭露 / 越界破局) x 4 drivers (角色主动 / 双方交集[联动沙盘碰撞] / 外力突变 / 牵动玩家).
 * - Global taboo tags & blocked keywords filter.
 * - Curated traditional wuxia pool + optional secondary-LLM blind-box restock.
 * - Single-turn transient prompt injection via setExtensionPrompt (auto-clears unless locked).
 */

import { callSecondaryLlmJson, isSecondaryLlmConfigured } from './llm-client.js';
import { readMvuSnapshot } from './mvu-reader.js';
import { appendDiagnosticLog } from './storage.js';
import { getEligibleOffscreenHeroines } from './world-sim.js';

export const GM_PROMPT_KEY = 'xy_memory_gm_event';

export const GM_SCALES = Object.freeze({
  light: { id: 'light', label: '微澜插曲', desc: '轻松烟火、气氛反差或生活实感，不改大局' },
  mid: { id: 'mid', label: '位移揭露', desc: '抛出具体问题或暗线线索，推动关系/局势迈出一步' },
  high: { id: 'high', label: '越界破局', desc: '突发危机或强张力越界入口（仅抛引爆点，绝不预设结局）' },
});

export const GM_DRIVERS = Object.freeze({
  actor: { id: 'actor', label: '角色主动', desc: '由在场红颜/NPC 自己的正事、私心或试探推动' },
  converge: { id: 'converge', label: '双方交集', desc: '同城偶遇或台前碰撞合流，谁也没刻意找谁' },
  external: { id: 'external', label: '外力突变', desc: '天象、官差盘查、江湖恶人或突发意外推动' },
  player: { id: 'player', label: '牵动玩家', desc: '顺着玩家过往作为或暗流伏笔降临客观处境（禁代写玩家决定）' },
});

export const GM_TABOO_TAGS = Object.freeze([
  '虐心线',
  '第三者竞争',
  '强迫冲突',
  '官府纠缠',
]);

export const WUXIA_GM_POOL = Object.freeze([
  { id: 'wx_01', category: '市井烟火', scale: 'light', driver: 'external', tags: [], text: '茶楼角落说书人正添油加醋讲着近来州府的奇闻逸事，话里隐约带出一条与玩家近期行踪擦边的市井传闻。' },
  { id: 'wx_02', category: '市井烟火', scale: 'light', driver: 'player', tags: [], text: '街口老字号点心铺或酒肆恰巧刚出炉一笼热食，香气顺风飘来，摊主顺口提起今日码头进了一批稀罕外州货。' },
  { id: 'wx_03', category: '红颜日常', scale: 'light', driver: 'actor', tags: [], text: '同行或在场红颜忽然注意到一处极不起眼的生活小细节（衣角微湿、发带松散或街边旧物），自然生出一句带反差感的随口搭话。' },
  { id: 'wx_04', category: '红颜日常', scale: 'mid', driver: 'actor', tags: [], text: '在场红颜借递茶或整理行囊的空档，不动声色抛出一句试探，似乎对玩家近来隐瞒的某件事或真实来历起了疑心。' },
  { id: 'wx_05', category: '江湖风波', scale: 'mid', driver: 'external', tags: [], text: '店外骤起急促马蹄与喧哗，两名带伤的江湖客跌撞进门讨碗热酒，嘴里漏出附近州郡某恶人榜目标或水帮暗斗的新动向。' },
  { id: 'wx_06', category: '江湖风波', scale: 'high', driver: 'player', tags: [], text: '昔日结下梁子或黑吃黑过的仇家暗桩顺着风声摸上了门，街角与廊下隐约多出几道按着兵刃的陌生身影（仅抛压迫感与苗头，交由玩家抉择）。' },
  { id: 'wx_07', category: '权谋暗桩', scale: 'mid', driver: 'external', tags: ['官府纠缠'], text: '两名挎刀捕快或官府暗探进店例行核查路引与海捕文书，目光扫过在场诸人行头，气氛一时收紧。' },
  { id: 'wx_08', category: '权谋暗桩', scale: 'mid', driver: 'player', tags: [], text: '一只灰羽信鸽或无名字条经店小二之手悄然递到桌边，落款含糊却精准点出当前州郡一桩有利可图的暗桩买卖或隐秘线索。' },
  { id: 'wx_09', category: '行旅秘闻', scale: 'mid', driver: 'external', tags: [], text: '天色骤变落起冷雨或风沙，行人被迫暂避同一处茶棚/破庙，偶遇一位看似落魄却手指带老茧的民间奇人。' },
  { id: 'wx_10', category: '宗门家业', scale: 'mid', driver: 'player', tags: [], text: '本地牙行掌柜或跑腿伙计凑上来打听风声，说起城东有处带暗院的铺面/别院急于低价脱手，背后却似乎牵着一小段江湖是非。' },
  { id: 'wx_11', category: '绯色越界', scale: 'high', driver: 'actor', tags: [], text: '独处暖屋里灯影微晃、门外恰好响起旁人走过的脚步声，狭小空间里的呼吸与衣衫阻隔骤然收紧，推开一道极具张力的亲密试探入口（不预设结果）。' },
  { id: 'wx_12', category: '绯色越界', scale: 'mid', driver: 'converge', tags: ['第三者竞争'], text: '酒楼雅间或长街拐角，另一位与玩家有旧交的红颜或世家公子恰巧迎面撞见眼下这一幕，彼此目光在半空一碰便生出微妙暗流。' },
  { id: 'wx_13', category: '节气佳节', scale: 'light', driver: 'external', tags: [], text: '值此佳节时令，街市挂起应景灯笼与摊幌，游人摩肩接踵，热闹烟火里恰好给并肩同行或暗中递话留足了掩护。' },
  { id: 'wx_14', category: '江湖风波', scale: 'high', driver: 'external', tags: ['虐心线'], text: '远州加急传来的坏消息顺着邸报与茶客议论传入耳中：某处故地或相熟之人卷入险局、生死未卜，迫使玩家抉择是否即刻动身。' },
  { id: 'wx_15', category: '江湖风波', scale: 'high', driver: 'actor', tags: ['强迫冲突'], text: '对方情绪或局势骤然绷至临界点，拔刃相向或强势逼近不肯退让半步，直接把一场避无可避的对峙摆上台面（仅抛冲突入口）。' },
]);

export function createEmptyGmState() {
  return {
    pendingDraft: null,     // { id, category, scale, driver, text, source } — drawn for preview only
    activeHook: null,       // { id, category, scale, driver, text, locked, source } — injected on next turn
    blindBox: [],           // custom/AI-generated wuxia blind-box items
    recentUsedIds: [],      // ring buffer preventing immediate repeats
    quietTurns: 0,          // consecutive turns without GM event
    lastTriggeredFloor: 0,
  };
}

export function ensureGmState(store) {
  if (!store || typeof store !== 'object') return createEmptyGmState();
  if (!store.gm || typeof store.gm !== 'object') {
    store.gm = createEmptyGmState();
    return store.gm;
  }
  if (!Array.isArray(store.gm.blindBox)) store.gm.blindBox = [];
  if (!Array.isArray(store.gm.recentUsedIds)) store.gm.recentUsedIds = [];
  if (!Number.isInteger(store.gm.quietTurns) || store.gm.quietTurns < 0) store.gm.quietTurns = 0;
  if (!Number.isInteger(store.gm.lastTriggeredFloor) || store.gm.lastTriggeredFloor < 0) store.gm.lastTriggeredFloor = 0;
  return store.gm;
}

export function isItemBlocked(item, settings) {
  if (!item || !item.text) return true;
  const blockedTags = Array.isArray(settings?.gmBlockedTags) ? settings.gmBlockedTags : [];
  const itemTags = Array.isArray(item.tags) ? item.tags : [];
  if (blockedTags.some(t => itemTags.includes(t))) return true;

  const kwRaw = String(settings?.gmBlockedKeywords || '').trim();
  if (kwRaw) {
    const kws = kwRaw.split(/[,，\n\r]+/).map(s => s.trim()).filter(Boolean);
    if (kws.some(kw => item.text.includes(kw) || String(item.category || '').includes(kw))) {
      return true;
    }
  }
  return false;
}

/**
 * Detect off-screen heroines currently residing in the SAME region as the player
 * to enable dynamic "台前碰撞合流" (front-stage convergence with Living World Sim).
 */
export function buildConvergenceCandidates(mvu) {
  if (!mvu?.isXiaoyaoCard || !mvu.region) return [];
  const offscreen = getEligibleOffscreenHeroines(mvu, null);
  const hits = offscreen.filter(h => h.currentLocation && h.currentLocation.includes(mvu.region));
  return hits.map(h => ({
    id: `conv_${h.name}_${mvu.region}`,
    category: '台前碰撞合流',
    scale: 'mid',
    driver: 'converge',
    tags: [],
    text: `【沙盘碰撞合流】镜头外的「${h.name}」眼下亦在${h.currentLocation}一带活动（神态：${h.currentMood || '如常'}）。本轮可在长街拐角、茶楼或客栈外自然抛出她的身影或擦肩风声，由玩家自决是否上前照面，严禁强行磁铁拉进密室。`,
    source: 'world_sim_converge',
  }));
}

/**
 * Build dynamic open-thread / foreshadow callback candidates from MVU & event cards.
 */
export function buildForeshadowCandidates(mvu, store) {
  const out = [];
  const mvuForeshadows = Array.isArray(mvu?.activeForeshadowing) ? mvu.activeForeshadowing : [];
  mvuForeshadows.slice(0, 3).forEach((text, i) => {
    out.push({
      id: `mvu_fs_${i}`,
      category: '伏笔兑现',
      scale: 'mid',
      driver: 'player',
      tags: [],
      text: `【暗流伏笔推进】围绕已有伏笔「${text}」，本轮自然放出一条实质风声、目击线索或前兆动静，推动旧账逐步浮出水面（仅抛苗头，交由玩家应对）。`,
      source: 'mvu_foreshadow',
    });
  });

  const openCards = (Array.isArray(store?.cards) ? store.cards : [])
    .filter(c => c && c.openThread && c.summary && c.visibility !== 'secret')
    .slice(-4);
  openCards.forEach(c => {
    out.push({
      id: `card_ot_${c.id}`,
      category: '旧事回响',
      scale: 'mid',
      driver: 'player',
      tags: [],
      text: `【旧事回响】承接过往未了因果「${c.summary.slice(0, 90)}」，本轮可借茶客闲谈、偶遇知情人或来信引出后续回响。`,
      source: 'event_card_thread',
    });
  });
  return out;
}

/**
 * Draw a single GM event candidate (preview-only; does not inject until confirmed or auto-rolled).
 */
export function drawGmEvent({
  chat,
  store,
  settings,
  mvu = null,
  categoryFilter = '',
  scaleFilter = '',
  driverFilter = '',
  rng = Math.random,
}) {
  const gm = ensureGmState(store);
  const effectiveMvu = mvu || readMvuSnapshot(chat);
  const recentSet = new Set(gm.recentUsedIds.slice(-8));

  // Combine dynamic candidates + blindBox + built-in wuxia pool
  const dynamic = [
    ...buildConvergenceCandidates(effectiveMvu),
    ...buildForeshadowCandidates(effectiveMvu, store),
  ];
  const blindItems = gm.blindBox.map(item => ({ ...item, source: item.source || 'blind_box' }));
  const builtIn = WUXIA_GM_POOL.map(item => ({ ...item, source: 'builtin_wuxia' }));

  let pool = [...blindItems, ...dynamic, ...builtIn].filter(item => !isItemBlocked(item, settings));
  if (categoryFilter) {
    const sub = pool.filter(it => it.category === categoryFilter);
    if (sub.length > 0) pool = sub;
  }
  if (scaleFilter) {
    const sub = pool.filter(it => it.scale === scaleFilter);
    if (sub.length > 0) pool = sub;
  }
  if (driverFilter) {
    const sub = pool.filter(it => it.driver === driverFilter);
    if (sub.length > 0) pool = sub;
  }

  if (pool.length === 0) return null;

  const fresh = pool.filter(it => !recentSet.has(it.id));
  const candidates = fresh.length > 0 ? fresh : pool;
  const pickIdx = Math.min(candidates.length - 1, Math.floor(rng() * candidates.length));
  const picked = { ...candidates[pickIdx] };

  gm.pendingDraft = picked;
  return picked;
}

export function injectGmHook(store, hookInput, locked = false) {
  const gm = ensureGmState(store);
  const text = String(hookInput?.text ?? hookInput ?? '').trim();
  if (!text) {
    gm.activeHook = null;
    return null;
  }
  const hook = {
    id: hookInput?.id || `gm_${Date.now().toString(36)}`,
    category: hookInput?.category || '天机安排',
    scale: GM_SCALES[hookInput?.scale] ? hookInput.scale : 'mid',
    driver: GM_DRIVERS[hookInput?.driver] ? hookInput.driver : 'external',
    text: text.slice(0, 320),
    locked: Boolean(locked),
    source: hookInput?.source || 'manual',
  };
  gm.activeHook = hook;
  // Consume matching blindBox item if it came from blindBox
  if (hook.source === 'blind_box') {
    gm.blindBox = gm.blindBox.filter(b => b.id !== hook.id);
  }
  if (!gm.recentUsedIds.includes(hook.id)) {
    gm.recentUsedIds.push(hook.id);
    if (gm.recentUsedIds.length > 24) gm.recentUsedIds.shift();
  }
  return hook;
}

export function clearGmHook(store) {
  const gm = ensureGmState(store);
  gm.activeHook = null;
}

export function saveInspirationToBlindBox(store, text, meta = {}) {
  const gm = ensureGmState(store);
  const clean = String(text || '').trim();
  if (!clean) return null;
  const item = {
    id: `bb_${Date.now().toString(36)}_${gm.blindBox.length}`,
    category: meta.category || '玩家灵感',
    scale: GM_SCALES[meta.scale] ? meta.scale : 'mid',
    driver: GM_DRIVERS[meta.driver] ? meta.driver : 'external',
    tags: Array.isArray(meta.tags) ? meta.tags : [],
    text: clean.slice(0, 320),
    source: 'blind_box',
  };
  gm.blindBox.unshift(item);
  if (gm.blindBox.length > 40) gm.blindBox.length = 40;
  return item;
}

/**
 * Format active GM hook as a concise single-turn prompt injection.
 */
export function formatGmPrompt(hook) {
  if (!hook || !hook.text) return '';
  const scaleMeta = GM_SCALES[hook.scale] || GM_SCALES.mid;
  const driverMeta = GM_DRIVERS[hook.driver] || GM_DRIVERS.external;
  return [
    `[本轮江湖天机引子｜${hook.category || '奇遇'}｜尺度：${scaleMeta.label}｜推进方：${driverMeta.label}]`,
    hook.text,
    '注意：仅自然抛出该客观情境与线索入口，严禁代写玩家心理、台词或替玩家做决定；亦严禁直接写完战斗胜负或结局。',
  ].join('\n');
}

/**
 * Pre-flight interceptor helper: decides whether to inject an active/auto-drawn GM hook
 * for this generation turn (skips in battle, in 真实世界, or when paused).
 */
export function prepareGmPromptForTurn({
  chat,
  store,
  settings,
  mvu = null,
  rng = Math.random,
}) {
  const gm = ensureGmState(store);
  if (!settings?.enabled || !settings?.gmEnabled) {
    return { promptText: '', hook: null, autoDrawn: false };
  }

  const effectiveMvu = mvu || readMvuSnapshot(chat);
  if (effectiveMvu.inBattle || effectiveMvu.realm === '真实世界') {
    return { promptText: '', hook: null, autoDrawn: false };
  }

  // 1. User-explicitly injected or locked hook always takes top priority
  if (gm.activeHook && gm.activeHook.text) {
    return {
      promptText: formatGmPrompt(gm.activeHook),
      hook: gm.activeHook,
      autoDrawn: false,
    };
  }

  // 2. Auto probability roll when not paused
  if (settings.gmPaused) {
    return { promptText: '', hook: null, autoDrawn: false };
  }
  const prob = Math.max(0, Math.min(100, Number(settings.gmDrawProbability ?? 0)));
  if (prob <= 0) {
    return { promptText: '', hook: null, autoDrawn: false };
  }
  if (rng() * 100 < prob) {
    const drawn = drawGmEvent({ chat, store, settings, mvu: effectiveMvu, rng });
    if (drawn) {
      const injected = injectGmHook(store, drawn, false);
      return {
        promptText: formatGmPrompt(injected),
        hook: injected,
        autoDrawn: true,
      };
    }
  }
  return { promptText: '', hook: null, autoDrawn: false };
}

/**
 * Called after an AI turn finishes: clears non-locked single-turn hook and updates quietTurns.
 */
export function settleGmAfterTurn(store, floorIndex) {
  const gm = ensureGmState(store);
  if (gm.activeHook) {
    gm.lastTriggeredFloor = floorIndex;
    gm.quietTurns = 0;
    if (!gm.activeHook.locked) {
      gm.activeHook = null;
    }
  } else {
    gm.quietTurns += 1;
  }
}

/**
 * Optional secondary-LLM blind-box restock: generates 3 bespoke wuxia hooks tailored to current MVU & preferences.
 */
export async function generateGmBlindBoxItems({
  chat,
  store,
  settings,
  secrets,
  count = 3,
  context = null,
  tavernHelper = null,
  signal = null,
  fetchImpl = null,
}) {
  if (!isSecondaryLlmConfigured(settings, secrets)) {
    return { ok: false, error: 'secondary_llm_not_configured', items: [] };
  }
  const mvu = readMvuSnapshot(chat, { tavernHelper });
  const n = Math.max(1, Math.min(6, Math.round(Number(count) || 3)));
  const blockedNote = [
    ...(settings.gmBlockedTags || []),
    ...(String(settings.gmBlockedKeywords || '').split(/[,，\n\r]+/).map(s => s.trim()).filter(Boolean)),
  ].join('、');

  const systemPrompt = [
    '你是传统古风武侠《逍遥·似梦非梦》的「天机事件盲盒写手」。',
    '请结合当前地点、农历节气、玩家境界与偏好，创作若干条简短、接地气、只抛入口不预设结局的江湖奇遇引子。',
    '严禁出现现代词、修仙玄幻或代写玩家主观心情决定。',
    '仅输出合法 JSON：{"items":[{"category":"市井烟火|红颜日常|江湖风波|权谋暗桩|行旅秘闻|宗门家业|绯色越界","scale":"light|mid|high","driver":"actor|converge|external|player","tags":[],"text":"50~100字事件引子"}]}。',
  ].join('\n');

  const userPrompt = [
    `请生成 ${n} 条风格各异的江湖事件盲盒：`,
    `当前位置：${mvu.location || '两郡六州'} ｜ 农历：${mvu.lunarDate || '明梦二十八年'}`,
    `玩家：${mvu.playerTier || '门外人'} ｜ 在场角色：${mvu.presentActors.join('、') || '独行'}`,
    settings.worldSimExpectations ? `玩家偏好（世界期望）：${settings.worldSimExpectations}` : '',
    blockedNote ? `严格避雷屏蔽（绝不可出现）：${blockedNote}` : '',
  ].filter(Boolean).join('\n');

  try {
    const { data } = await callSecondaryLlmJson({
      settings,
      secrets,
      context,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      timeoutMs: (settings.llmTimeoutSec || 60) * 1000,
      externalSignal: signal,
      temperature: 0.7,
      maxTokens: 900,
      fetchImpl,
      validate: parsed => Array.isArray(parsed?.items),
    });

    const added = [];
    for (const raw of data.items.slice(0, n)) {
      if (!raw || typeof raw.text !== 'string' || !raw.text.trim()) continue;
      if (isItemBlocked(raw, settings)) continue;
      const saved = saveInspirationToBlindBox(store, raw.text, {
        category: raw.category || '天机盲盒',
        scale: raw.scale,
        driver: raw.driver,
        tags: raw.tags,
      });
      if (saved) added.push(saved);
    }
    appendDiagnosticLog(store, {
      type: 'gm_blindbox_ok',
      message: `副脑盲盒补货完成：新增 ${added.length} 条定制武侠事件。`,
    }, secrets);
    return { ok: true, items: added };
  } catch (error) {
    appendDiagnosticLog(store, {
      type: 'gm_blindbox_error',
      message: `副脑盲盒补货失败：${error?.message || String(error)}`,
    }, secrets);
    return { ok: false, error: error?.message || String(error), items: [] };
  }
}
