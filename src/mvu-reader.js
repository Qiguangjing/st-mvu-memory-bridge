/**
 * Read-only MVU stat_data adapter for 《逍遥·似梦非梦》 with automatic graceful fallback
 * for generic SillyTavern character cards without MVU.
 */

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Resolve JSON-pointer-like slash path (e.g. "/世界/当前位置") safely.
 */
export function getByPath(root, pointer) {
  if (!isRecord(root) || typeof pointer !== 'string') return undefined;
  const parts = pointer.split('/').filter(Boolean);
  let cur = root;
  for (const part of parts) {
    if (!isRecord(cur) || !Object.prototype.hasOwnProperty.call(cur, part)) {
      return undefined;
    }
    cur = cur[part];
  }
  return cur;
}

/**
 * Extract raw stat_data from a single chat message object.
 */
export function extractStatDataFromMessage(message) {
  if (!isRecord(message)) return null;
  const vars = message.variables;
  if (Array.isArray(vars) && vars.length > 0) {
    const swipeId = Number.isInteger(message.swipe_id) ? message.swipe_id : 0;
    const preferred = vars[swipeId];
    if (isRecord(preferred?.stat_data)) return preferred.stat_data;
    for (let i = vars.length - 1; i >= 0; i -= 1) {
      if (isRecord(vars[i]?.stat_data)) return vars[i].stat_data;
    }
  } else if (isRecord(vars?.stat_data)) {
    return vars.stat_data;
  }
  if (isRecord(message.extra?.variables?.stat_data)) {
    return message.extra.variables.stat_data;
  }
  return null;
}

/**
 * Find the latest valid MVU stat_data from chat array, optionally falling back to TavernHelper.getVariables.
 */
export function readLatestStatData(chat, options = {}) {
  const { tavernHelper = null, maxIndex = null } = options;
  if (Array.isArray(chat) && chat.length > 0) {
    const startIdx = maxIndex !== null ? Math.min(maxIndex, chat.length - 1) : chat.length - 1;
    for (let i = startIdx; i >= 0; i -= 1) {
      const statData = extractStatDataFromMessage(chat[i]);
      if (statData) {
        return { statData, sourceFloor: i, source: 'chat_message' };
      }
    }
    // Optional read-only fallback via TavernHelper.getVariables
    if (typeof tavernHelper?.getVariables === 'function') {
      for (let i = startIdx; i >= Math.max(0, startIdx - 3); i -= 1) {
        try {
          const result = tavernHelper.getVariables({ type: 'message', message_id: i });
          if (isRecord(result?.stat_data)) {
            return { statData: result.stat_data, sourceFloor: i, source: 'tavern_helper' };
          }
        } catch {
          // Ignore unavailable helper call
        }
      }
    }
  }
  return { statData: null, sourceFloor: -1, source: 'none' };
}

function asCleanString(value, fallback = '') {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return fallback;
}

function extractRegionPrefix(location) {
  if (!location) return '';
  const parts = location.split(/[·・\-—/\s]+/).filter(Boolean);
  return parts[0] || '';
}

function extractNamedRecordList(raw) {
  const out = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string' && item.trim()) {
        out.push({ name: item.trim(), text: item.trim() });
      } else if (isRecord(item)) {
        const name = asCleanString(item.name || item['名称'] || item['名'], '');
        const text = JSON.stringify(item);
        if (name || text) out.push({ name: name || text.slice(0, 32), text });
      }
    }
    return out;
  }
  if (isRecord(raw)) {
    for (const [k, v] of Object.entries(raw)) {
      if (!k || k === '$meta') continue;
      if (v === null || v === undefined || v === false || v === 0 || v === '无' || v === '') continue;
      const valText = typeof v === 'string' ? v.trim() : (typeof v === 'number' ? String(v) : JSON.stringify(v));
      if (!valText || valText === '{}' || valText === '[]') continue;
      out.push({ name: k.trim(), text: `${k.trim()} ${valText}` });
    }
  } else if (typeof raw === 'string' && raw.trim() && raw.trim() !== '无') {
    out.push({ name: raw.trim(), text: raw.trim() });
  }
  return out;
}

/**
 * Read a structured, read-only snapshot from MVU stat_data.
 * Automatically degrades cleanly when used on non-Xiaoyao cards.
 */
export function readMvuSnapshot(chat, options = {}) {
  const { statData, sourceFloor, source } = readLatestStatData(chat, options);
  const world = isRecord(statData?.['世界']) ? statData['世界'] : null;
  const player = isRecord(statData?.['玩家']) ? statData['玩家'] : null;
  const dualRealm = isRecord(statData?.['双界机制']) ? statData['双界机制'] : null;
  const mainChars = isRecord(statData?.['主要角色']) ? statData['主要角色'] : null;
  const harem = isRecord(statData?.['群芳百花谱']) ? statData['群芳百花谱'] : null;
  const history = isRecord(statData?.['履历']) ? statData['履历'] : null;

  const isXiaoyaoCard = Boolean(
    statData && (
      (world && Object.prototype.hasOwnProperty.call(world, '当前位置'))
      || mainChars
    )
  );

  if (!isXiaoyaoCard) {
    return {
      isXiaoyaoCard: false,
      sourceFloor,
      source,
      statData,
      realm: '',
      lunarDate: '',
      shichen: '',
      weather: '',
      location: '',
      region: '',
      battleStatus: '无',
      inBattle: false,
      playerName: '',
      playerDisguise: '',
      playerTier: '',
      playerSilver: null,
      playerCopper: null,
      playerStamina: null,
      playerItems: [],
      playerProperties: [],
      presentMainChars: [],
      presentHaremChars: [],
      presentActors: [],
      knownActors: [],
      ghostActors: [],
      activeWishes: [],
      activeForeshadowing: [],
      archivableItems: [],
    };
  }

  const realm = asCleanString(world?.['当前界域'], '梦世界');
  const lunarDate = asCleanString(world?.['农历日期'], '');
  const shichen = asCleanString(world?.['时辰'], '');
  const weather = asCleanString(world?.['天气'], '');
  const location = asCleanString(world?.['当前位置'], '');
  const region = extractRegionPrefix(location);
  const battleStatus = asCleanString(world?.['当前战况'], '无') || '无';
  const inBattle = battleStatus !== '无' && battleStatus !== 'none' && battleStatus !== '';

  const presentMainChars = [];
  const knownActors = [];
  if (mainChars) {
    for (const [name, data] of Object.entries(mainChars)) {
      if (!name || !isRecord(data)) continue;
      knownActors.push(name);
      if (data?.['状态']?.['在场'] === true) {
        presentMainChars.push(name);
      }
    }
  }

  const presentHaremChars = [];
  const ghostActors = [];
  if (harem) {
    for (const [name, data] of Object.entries(harem)) {
      if (!name || !isRecord(data)) continue;
      knownActors.push(name);
      if (data['在场'] === true) {
        presentHaremChars.push(name);
      }
      const identity = asCleanString(data['身份与势力'], '');
      if (identity.includes('亡魂') || identity.includes('女鬼')) {
        ghostActors.push(name);
      }
    }
  }

  const namedGhosts = dualRealm?.['亡魂因果谱']?.['有名亡魂'];
  if (isRecord(namedGhosts)) {
    for (const ghostName of Object.keys(namedGhosts)) {
      if (ghostName && !ghostActors.includes(ghostName)) {
        ghostActors.push(ghostName);
      }
    }
  }

  const activeWishes = [];
  const archivableItems = [];
  const wishes = dualRealm?.['心愿契约'];
  if (isRecord(wishes)) {
    for (const [wishName, wishData] of Object.entries(wishes)) {
      const status = isRecord(wishData) ? asCleanString(wishData['状态'], '') : asCleanString(wishData, '');
      if (status === '进行中') {
        activeWishes.push({
          title: wishName,
          detail: isRecord(wishData) ? JSON.stringify(wishData) : String(wishData),
        });
      } else if (status === '已完成' || status === '已结案') {
        archivableItems.push({
          category: '心愿契约',
          path: `/双界机制/心愿契约/${wishName}`,
          key: wishName,
          status,
          value: wishData,
        });
      }
    }
  }

  const activeForeshadowing = [];
  const rawForeshadowing = world?.['暗流伏笔'];
  if (Array.isArray(rawForeshadowing)) {
    for (const item of rawForeshadowing) {
      const text = typeof item === 'string' ? item.trim() : JSON.stringify(item);
      if (text) activeForeshadowing.push(text);
    }
  } else if (isRecord(rawForeshadowing)) {
    for (const [k, v] of Object.entries(rawForeshadowing)) {
      activeForeshadowing.push(`${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
    }
  }

  // Scan completed history events under /履历/已参与事件/* for optional user-confirmed archiving
  const participated = history?.['已参与事件'];
  if (isRecord(participated)) {
    for (const [eventKey, eventVal] of Object.entries(participated)) {
      const status = isRecord(eventVal) ? asCleanString(eventVal['状态'], '') : '';
      if (/已完结|已完成|已结案|已结束|已失败|已终止/.test(status)) {
        archivableItems.push({
          category: '履历事件',
          path: `/履历/已参与事件/${eventKey}`,
          key: eventKey,
          status,
          value: eventVal,
        });
      }
    }
  }

  const presentActors = [...new Set([...presentMainChars, ...presentHaremChars])];
  const playerItems = extractNamedRecordList(player?.['兵器与物品']);
  const playerProperties = extractNamedRecordList(player?.['置办私宅']);

  return {
    isXiaoyaoCard: true,
    sourceFloor,
    source,
    statData,
    realm,
    lunarDate,
    shichen,
    weather,
    location,
    region,
    battleStatus,
    inBattle,
    playerName: asCleanString(player?.['姓名'], ''),
    playerDisguise: asCleanString(player?.['当前马甲'], ''),
    playerTier: asCleanString(player?.['武力层级'], ''),
    playerSilver: typeof player?.['银两'] === 'number' ? player['银两'] : null,
    playerCopper: typeof player?.['铜钱'] === 'number' ? player['铜钱'] : null,
    playerStamina: typeof player?.['体力'] === 'number' ? player['体力'] : null,
    playerItems,
    playerProperties,
    presentMainChars,
    presentHaremChars,
    presentActors,
    knownActors: [...new Set(knownActors)],
    ghostActors,
    activeWishes,
    activeForeshadowing,
    archivableItems,
  };
}

/**
 * Produce a compact text summary of current MVU snapshot for secondary LLM prompts.
 */
export function formatCompactMvuSummary(snapshot) {
  if (!snapshot?.isXiaoyaoCard) {
    return '（当前角色卡未检测到《逍遥·似梦非梦》MVU 结构，按通用剧情模式处理）';
  }
  const lines = [
    `界域：${snapshot.realm || '未知'}`,
    `农历与时辰：${snapshot.lunarDate || '未标注'} ${snapshot.shichen || ''}`.trim(),
    `当前位置：${snapshot.location || '未明确'}`,
    `当前战况：${snapshot.battleStatus || '无'}`,
    `玩家：${snapshot.playerName || '未明确'}（马甲：${snapshot.playerDisguise || '本尊'}｜境界：${snapshot.playerTier || '未知'}｜银两：${snapshot.playerSilver ?? '?'}两${snapshot.playerCopper ?? '?'}文｜体力：${snapshot.playerStamina ?? '?'}）`,
    `在场主要角色：${snapshot.presentMainChars.length ? snapshot.presentMainChars.join('、') : '无'}`,
    `在场百花谱角色：${snapshot.presentHaremChars.length ? snapshot.presentHaremChars.join('、') : '无'}`,
  ];
  if (snapshot.activeWishes.length) {
    lines.push(`进行中心愿：${snapshot.activeWishes.map(w => w.title).join('；')}`);
  }
  if (snapshot.activeForeshadowing.length) {
    lines.push(`暗流伏笔：${snapshot.activeForeshadowing.join('；')}`);
  }
  return lines.join('\n');
}
