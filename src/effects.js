/**
 * v2.1 Traditional Wuxia Single-Item Active Effects Engine (src/effects.js).
 * - Pure clean-room implementation (MIT). Zero modern/electric/magic-tattoo clutter.
 * - 0 active items = 0 tokens injected.
 * - Supports 4 pure wuxia categories: 古风器物 / 古风缚法 / 医毒秘药(起效→峰值→衰减时序) / 信物暗印与封签.
 * - Transiently injected via setExtensionPrompt('xy_memory_effects', ...) until manually removed or expired.
 */

export const EFFECTS_PROMPT_KEY = 'xy_memory_effects';

export const EFFECT_CATEGORIES = Object.freeze([
  { id: 'item', label: '古风器物' },
  { id: 'bondage', label: '古风缚法' },
  { id: 'medicine', label: '医毒秘药' },
  { id: 'mark', label: '信物与暗印' },
]);

export const WUXIA_EFFECT_PRESETS = Object.freeze([
  // 古风器物
  { id: 'fx_mianling', category: 'item', name: '水银暖玉缅铃', keywords: ['缅铃', '暖玉铃', '水银铃'], timed: false, detail: '贴身暗藏于裙底深处，静止时温润无声，迈步或乘车颠簸时内置水银微滚生出细密震颤，行路说话须强作镇定。' },
  { id: 'fx_yushi', category: 'item', name: '羊脂白玉势', keywords: ['玉势', '白玉势', '角先生'], timed: false, detail: '温润打磨的古法羊脂玉器，触感初凉渐温，可配合床笫戏弄或边缘刺激。' },
  { id: 'fx_blindfold', category: 'item', name: '素绸蒙目帕', keywords: ['蒙目', '素绸', '丝帕', '绸带', '手帕'], timed: false, detail: '以软绸轻覆双目，剥夺视线后听觉、气息与指尖触感被显著放大。' },
  { id: 'fx_gag', category: 'item', name: '软丝帕口缚', keywords: ['丝帕', '软绸', '口缚', '手帕'], timed: false, detail: '软绸轻衔缚口，仅能发出闷哑鼻音与含糊呜咽，无法高声呼喊。' },
  // 古风缚法
  { id: 'fx_silk_wrist', category: 'bondage', name: '素绫轻缚腕', keywords: ['素绫', '丝带', '绸带', '腰带'], timed: false, detail: '以软滑丝绸轻系双腕，留有情趣拉扯感；高境界习武者若无软筋散压制，发力亦可挣脱。' },
  { id: 'fx_hemp_bind', category: 'bondage', name: '粗麻缚身结', keywords: ['麻绳', '粗麻', '缚绳', '绳索'], timed: false, detail: '粗麻绳按古法缠缚肩腰，布料与绳纹隔衣勒紧；同样严格受双边武力与内息压制约束。' },
  { id: 'fx_iron_cuff', category: 'bondage', name: '官造精铁手镣', keywords: ['手镣', '镣铐', '铁链', '枷锁'], timed: false, detail: '沉重冰冷的州府精铁镣铐，步履与抬手间铁链轻响，寻常入门徒以下难以蛮力挣开。' },
  // 医毒秘药（带起效 -> 峰值 -> 衰减时序）
  { id: 'fx_ruanjin', category: 'medicine', name: '百花软筋散', keywords: ['软筋散', '化功散', '迷药', '蒙汗药'], timed: true, durationTurns: 6, detail: '南岭秘药，暂时封滞内息与四肢气力，使高境界习武者周身发软难以运功硬挣。' },
  { id: 'fx_hehuan_wine', category: 'medicine', name: '桂花合欢酿', keywords: ['合欢酿', '合欢酒', '桂花酿', '春药', '迷情酒'], timed: true, durationTurns: 5, detail: '香伊阁温润果酒微醺药力，令神思松弛、戒备降低、更易吐露真话且脸颊泛红。' },
  { id: 'fx_zuixin', category: 'medicine', name: '南岭醉心露', keywords: ['醉心露', '催情香', '合欢散', '迷香'], timed: true, durationTurns: 5, detail: '外敷或熏香致敏草药，令皮肤温度升高、细微触碰快感明显放大，情欲底火难压。' },
  { id: 'fx_lishui', category: 'medicine', name: '清茶利水方', keywords: ['利水', '利尿', '清茶方', '草药茶'], timed: true, durationTurns: 4, detail: '草药茶饮药效，令水液代谢加快，仅在玩家主动营造高压情境时推进忍耐张力。' },
  // 信物、草药暗印与实体封签
  { id: 'fx_herb_mark', category: 'mark', name: '遇热草药暗印', keywords: ['草药暗印', '染印', '南岭草药', '朱砂膏'], timed: true, durationTurns: 12, detail: '南岭纯物理草药染色暗纹：常温下几近肤色无痕，唯体温升高、动情或出汗时隐约透出淡绯色印记（绝非魔法淫纹）。' },
  { id: 'fx_ink_note', category: 'mark', name: '朱砂锁骨题字', keywords: ['朱砂', '墨笔', '毛笔', '胭脂'], timed: true, durationTurns: 8, detail: '以朱砂细笔在锁骨或腰际亲手留字画押，衣领稍松便怕被人瞧见，经热水擦洗渐淡。' },
  { id: 'fx_paper_seal', category: 'mark', name: '宣纸朱砂封条', keywords: ['封条', '封签', '宣纸', '朱砂'], timed: false, detail: '贴于衣襟或贴身内衬的朱砂细纸封签，遇湿晕色、私自扯动即裂，可察是否破戒。' },
  { id: 'fx_copper_belt', category: 'mark', name: '精工铜锁束带', keywords: ['铜锁', '束带', '贞操', '锁带'], timed: false, detail: '古法精工软皮与小铜锁贴身束具，钥匙归属明确，行动时贴身金属微凉提醒占有归属。' },
  { id: 'fx_anklet', category: 'mark', name: '贴身红绳银铃', keywords: ['红绳', '银铃', '脚链', '铃铛'], timed: false, detail: '系于脚踝的细红绳与哑声小银饰，私下贴近或赤足行步时轻响，作亲密信物。' },
]);

const CATEGORY_PLAUSIBLE_VENUES = Object.freeze({
  medicine: /药铺|医馆|药房|药肆|药堂|回春|苗寨|毒师|黑市|香伊阁|青楼|画舫|客栈|酒楼|茶楼|私宅|闺房|卧房/,
  item: /香伊阁|青楼|画舫|胭脂|杂货|集市|黑市|当铺|闺房|私宅|卧房|客栈|客房|雅间/,
  bondage: /衙门|大牢|地牢|刑房|监牢|香伊阁|青楼|画舫|客栈|私宅|卧房|闺房|镖局|营寨|山寨/,
  mark: /香伊阁|青楼|画舫|书肆|文房|药铺|医馆|闺房|私宅|卧房|客栈|黑市|银楼|首饰|书房/,
});

/**
 * Ground a wuxia effect preset against live Xiaoyao MVU inventory (/玩家/兵器与物品)
 * and current location (/世界/当前位置 + /玩家/置办私宅).
 * Soft-warn only: never blocks intentional player override.
 */
export function checkEffectMvuPlausibility(preset, mvu) {
  if (!mvu?.isXiaoyaoCard) {
    return { status: 'generic', label: '通用模式', tone: 'info', matchedItem: '', advice: '' };
  }

  const items = Array.isArray(mvu.playerItems) ? mvu.playerItems : [];
  const keywords = [
    String(preset?.name || '').trim(),
    ...(Array.isArray(preset?.keywords) ? preset.keywords : []),
  ].filter(k => k && k.length >= 2);

  for (const item of items) {
    const hay = `${item?.name || ''} ${item?.text || ''}`;
    for (const kw of keywords) {
      if (hay.includes(kw)) {
        return {
          status: 'owned',
          label: '背包已有',
          tone: 'ok',
          matchedItem: item.name || kw,
          advice: '',
        };
      }
    }
  }

  const location = String(mvu.location || '').trim();
  const venuePattern = CATEGORY_PLAUSIBLE_VENUES[preset?.category] || CATEGORY_PLAUSIBLE_VENUES.item;
  const inOwnedProperty = Array.isArray(mvu.playerProperties)
    && location
    && mvu.playerProperties.some(prop => prop?.name && location.includes(prop.name));

  if ((location && venuePattern.test(location)) || inOwnedProperty) {
    return {
      status: 'venue_ok',
      label: '当前场所可得',
      tone: 'info',
      matchedItem: '',
      advice: '',
    };
  }

  return {
    status: 'ungrounded',
    label: '背包未见·场所不符',
    tone: 'warn',
    matchedItem: '',
    advice: `你的 MVU 背包里目前没查到「${preset?.name || '此物'}」，当前地点（${location || '未明确'}）也未必找得到；强行挂上可能会让剧情略显突兀，建议先入手或在药铺/香伊阁/客栈/私宅里使用（如你有意即兴安排，仍已按你的要求挂上）。`,
  };
}

export function ensureEffectsList(store) {
  if (!store || typeof store !== 'object') return [];
  if (!Array.isArray(store.activeEffects)) store.activeEffects = [];
  return store.activeEffects;
}

export function computeMedicineStage(remainingTurns, totalTurns) {
  if (!Number.isFinite(remainingTurns) || !Number.isFinite(totalTurns) || totalTurns <= 0) return '生效中';
  const ratio = remainingTurns / totalTurns;
  if (ratio > 0.72) return '初起效';
  if (ratio > 0.34) return '药力峰值';
  return '渐退余韵';
}

export function addActiveEffect(store, payload) {
  const list = ensureEffectsList(store);
  const actor = String(payload?.actor || payload?.target || '').trim();
  const name = String(payload?.name || '').trim();
  const detail = String(payload?.detail || '').trim();
  if (!actor || !name) return null;

  const timed = Boolean(payload?.timed);
  const totalTurns = timed ? Math.max(1, Math.min(30, Math.round(Number(payload?.durationTurns) || 5))) : null;
  const item = {
    id: `ef_${Date.now().toString(36)}_${list.length}`,
    actor,
    category: payload?.category || 'item',
    name: name.slice(0, 40),
    detail: detail.slice(0, 220),
    timed,
    totalTurns,
    remainingTurns: totalTurns,
    createdAt: Date.now(),
  };
  list.unshift(item);
  if (list.length > 24) list.length = 24;
  return item;
}

export function removeActiveEffect(store, effectId) {
  const list = ensureEffectsList(store);
  const idx = list.findIndex(x => x.id === effectId);
  if (idx < 0) return false;
  list.splice(idx, 1);
  return true;
}

/**
 * Advance timed effects by 1 turn after an AI reply; expired ones are cleanly auto-removed.
 */
export function tickActiveEffectsAfterTurn(store) {
  const list = ensureEffectsList(store);
  const expired = [];
  const kept = [];
  for (const ef of list) {
    if (!ef) continue;
    if (ef.timed && Number.isFinite(ef.remainingTurns)) {
      const next = ef.remainingTurns - 1;
      if (next <= 0) {
        expired.push(ef);
      } else {
        kept.push({ ...ef, remainingTurns: next });
      }
    } else {
      kept.push(ef);
    }
  }
  store.activeEffects = kept;
  return { activeCount: kept.length, expired };
}

/**
 * Format ONLY currently active effects for single-item prompt injection.
 * 0 active items -> returns '' (ZERO tokens).
 */
export function formatActiveEffectsPrompt(store, presentActors = []) {
  const list = ensureEffectsList(store).filter(ef => ef && ef.actor && ef.name);
  if (list.length === 0) return '';

  const presentSet = new Set(Array.isArray(presentActors) ? presentActors : []);
  // Prioritize effects on currently present actors (or keep all if presentSet is empty)
  const prioritized = presentSet.size > 0
    ? list.filter(ef => presentSet.has(ef.actor) || ef.actor === '玩家')
    : list;

  if (prioritized.length === 0) return '';

  const lines = [
    '[当前持续生效之古风器物/药理/标记（单条按需注入 · 仅写实表现，取下或散尽即止）]',
  ];
  for (const ef of prioritized.slice(0, 8)) {
    const stageTag = ef.timed
      ? `${computeMedicineStage(ef.remainingTurns, ef.totalTurns)}·余${ef.remainingTurns}轮`
      : '持续穿戴/生效中';
    lines.push(`- ${ef.actor}｜${ef.name}（${stageTag}）：${ef.detail}`);
  }
  return lines.join('\n');
}
