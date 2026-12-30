/**
 * Per-chat metadata store (chat_metadata.xyMemoryBridge), event card CRUD,
 * floor/swipe anchor reconciliation, and browser-local-only secret storage.
 */

import {
  EXTENSION_ID,
  LOCAL_SECRETS_KEY,
  SAFETY_LIMITS,
  STORAGE_SCHEMA_VERSION,
} from './constants.js';

/**
 * Fast deterministic FNV-1a 32-bit hex hash over normalized first 64 chars + length.
 */
export function quickHash(text) {
  const normalized = String(text ?? '').replace(/\s+/g, ' ').trim();
  const sample = `${normalized.length}:${normalized.slice(0, 64)}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < sample.length; i += 1) {
    hash ^= sample.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/**
 * Strip transient variable/status-bar blocks before hashing prose so trailing MVU
 * status-bar updates do not falsely invalidate event-card floor anchors.
 */
export function stripAnchorNoise(rawText) {
  let text = String(rawText ?? '');
  for (const tag of ['UpdateVariable', 'JSONPatch', 'StatusPlaceHolderImpl', 'Analysis']) {
    text = text.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, 'gi'), '');
  }
  return text.trim();
}

export function getMessageSwipeId(message) {
  if (!message || typeof message !== 'object') return 0;
  return Number.isInteger(message.swipe_id) ? message.swipe_id : 0;
}

export function buildAnchors(chat, floorStart, floorEnd) {
  const anchors = {};
  if (!Array.isArray(chat)) return anchors;
  const start = Math.max(0, floorStart);
  const end = Math.min(chat.length - 1, floorEnd);
  for (let i = start; i <= end; i += 1) {
    const msg = chat[i];
    if (!msg) continue;
    const raw = msg.mes ?? '';
    anchors[String(i)] = {
      swipeId: getMessageSwipeId(msg),
      hash: quickHash(raw),
      proseHash: quickHash(stripAnchorNoise(raw)),
    };
  }
  return anchors;
}

export function createEmptyWorldSimState() {
  return {
    lastSimLunarDate: '',
    lastSimFloor: 0,
    lastKnownRealm: '',
    history: [],
  };
}

export function createEmptyChatStore() {
  return {
    version: STORAGE_SCHEMA_VERSION,
    lastSummarizedFloor: 0,
    cards: [],
    trash: [],
    guardAuditLog: [],
    logs: [],
    worldSim: createEmptyWorldSimState(),
    gm: {
      pendingDraft: null,
      activeHook: null,
      blindBox: [],
      recentUsedIds: [],
      quietTurns: 0,
      lastTriggeredFloor: 0,
    },
    activeEffects: [],
    recallByFloor: {},
    megaSummaries: [],
  };
}

export function ensureChatStore(chatMetadata) {
  const target = chatMetadata && typeof chatMetadata === 'object' ? chatMetadata : {};
  const existing = target[EXTENSION_ID];
  if (!existing || typeof existing !== 'object') {
    target[EXTENSION_ID] = createEmptyChatStore();
    return target[EXTENSION_ID];
  }
  if (!Array.isArray(existing.cards)) existing.cards = [];
  if (!Array.isArray(existing.trash)) existing.trash = [];
  if (!Array.isArray(existing.guardAuditLog)) existing.guardAuditLog = [];
  if (!Array.isArray(existing.logs)) existing.logs = [];
  if (!Number.isInteger(existing.lastSummarizedFloor) || existing.lastSummarizedFloor < 0) {
    existing.lastSummarizedFloor = 0;
  }
  if (!existing.worldSim || typeof existing.worldSim !== 'object') {
    existing.worldSim = createEmptyWorldSimState();
  } else {
    if (typeof existing.worldSim.lastSimLunarDate !== 'string') existing.worldSim.lastSimLunarDate = '';
    if (!Number.isInteger(existing.worldSim.lastSimFloor) || existing.worldSim.lastSimFloor < 0) {
      existing.worldSim.lastSimFloor = 0;
    }
    if (typeof existing.worldSim.lastKnownRealm !== 'string') existing.worldSim.lastKnownRealm = '';
    if (!Array.isArray(existing.worldSim.history)) existing.worldSim.history = [];
  }
  if (!existing.gm || typeof existing.gm !== 'object') {
    existing.gm = { pendingDraft: null, activeHook: null, blindBox: [], recentUsedIds: [], quietTurns: 0, lastTriggeredFloor: 0 };
  } else {
    if (!Array.isArray(existing.gm.blindBox)) existing.gm.blindBox = [];
    if (!Array.isArray(existing.gm.recentUsedIds)) existing.gm.recentUsedIds = [];
    if (!Number.isInteger(existing.gm.quietTurns) || existing.gm.quietTurns < 0) existing.gm.quietTurns = 0;
    if (!Number.isInteger(existing.gm.lastTriggeredFloor) || existing.gm.lastTriggeredFloor < 0) existing.gm.lastTriggeredFloor = 0;
  }
  if (!Array.isArray(existing.activeEffects)) existing.activeEffects = [];
  if (!existing.recallByFloor || typeof existing.recallByFloor !== 'object' || Array.isArray(existing.recallByFloor)) {
    existing.recallByFloor = {};
  }
  if (!Array.isArray(existing.megaSummaries)) existing.megaSummaries = [];
  existing.version = STORAGE_SCHEMA_VERSION;
  return existing;
}

/**
 * Reconcile active event cards against current chat array.
 * Any deleted floor, branch rewind, edited floor, or switched swipe invalidates
 * cards covering that floor and all subsequent floors, rolling back lastSummarizedFloor.
 */
export function reconcileStoreWithChat(store, chat) {
  if (!store || !Array.isArray(store.cards)) {
    return { invalidatedCount: 0, divergedFloor: null, rolledBackTo: 0 };
  }
  const chatLen = Array.isArray(chat) ? chat.length : 0;
  let earliestDiverged = null;
  const cardReasons = new Map();

  for (const card of store.cards) {
    if (!card || typeof card !== 'object') continue;
    // Manual/archive cards without floor anchors (floorStart === 0 && floorEnd === 0 && manual) are preserved
    if (card.manual === true && (!card.anchors || Object.keys(card.anchors).length === 0)) {
      continue;
    }

    const floorStart = Number.isInteger(card.floorStart) ? card.floorStart : -1;
    const floorEnd = Number.isInteger(card.floorEnd) ? card.floorEnd : -1;

    if (floorEnd >= chatLen || floorStart < 0) {
      const divFloor = Math.max(0, Math.min(chatLen, floorStart >= 0 ? floorStart : chatLen));
      if (earliestDiverged === null || divFloor < earliestDiverged) earliestDiverged = divFloor;
      cardReasons.set(card.id, 'floor_deleted');
      continue;
    }

    const anchors = card.anchors && typeof card.anchors === 'object' ? card.anchors : {};
    for (const [floorKey, expected] of Object.entries(anchors)) {
      const idx = Number.parseInt(floorKey, 10);
      if (!Number.isInteger(idx) || idx < 0) continue;
      const msg = chat[idx];
      if (!msg) {
        if (earliestDiverged === null || idx < earliestDiverged) earliestDiverged = idx;
        cardReasons.set(card.id, `missing_floor_${idx}`);
        break;
      }
      const actualSwipe = getMessageSwipeId(msg);
      const rawMes = msg.mes ?? '';
      const actualHash = quickHash(rawMes);
      const actualProseHash = quickHash(stripAnchorNoise(rawMes));
      if (expected.swipeId !== actualSwipe) {
        if (earliestDiverged === null || idx < earliestDiverged) earliestDiverged = idx;
        cardReasons.set(card.id, `swipe_changed_${idx}`);
        break;
      }
      const hashMatched = expected.hash === actualHash
        || (expected.proseHash && expected.proseHash === actualProseHash);
      if (!hashMatched) {
        if (earliestDiverged === null || idx < earliestDiverged) earliestDiverged = idx;
        cardReasons.set(card.id, `content_changed_${idx}`);
        break;
      }
    }
  }

  // Also check if lastSummarizedFloor or worldSim history exceeds current chat tail
  const maxFloorIdx = Math.max(0, chatLen - 1);
  if (earliestDiverged === null && store.lastSummarizedFloor > maxFloorIdx) {
    store.lastSummarizedFloor = maxFloorIdx;
  }

  let worldSimRolledBack = 0;
  if (store.worldSim && Array.isArray(store.worldSim.history)) {
    const cutoff = earliestDiverged !== null ? earliestDiverged : chatLen;
    const beforeLen = store.worldSim.history.length;
    store.worldSim.history = store.worldSim.history.filter(entry => {
      const f = Number.isInteger(entry?.floorIndex) ? entry.floorIndex : -1;
      return f >= 0 && f < cutoff && f < chatLen;
    });
    worldSimRolledBack = beforeLen - store.worldSim.history.length;
    if (worldSimRolledBack > 0 || store.worldSim.lastSimFloor >= cutoff || store.worldSim.lastSimFloor >= chatLen) {
      const latestValid = store.worldSim.history.find(e => !e.undone) || null;
      store.worldSim.lastSimFloor = latestValid ? latestValid.floorIndex : 0;
      store.worldSim.lastSimLunarDate = latestValid ? (latestValid.lunarDate || '') : '';
    }
  }

  // Prune per-floor recall badges & classic mega-summaries for deleted/truncated floors
  if (store.recallByFloor && typeof store.recallByFloor === 'object') {
    const cutoff = earliestDiverged !== null ? Math.min(earliestDiverged, chatLen) : chatLen;
    for (const key of Object.keys(store.recallByFloor)) {
      const idx = Number.parseInt(key, 10);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cutoff) {
        delete store.recallByFloor[key];
      }
    }
  }
  if (Array.isArray(store.megaSummaries)) {
    const cutoff = earliestDiverged !== null ? Math.min(earliestDiverged, chatLen) : chatLen;
    store.megaSummaries = store.megaSummaries.filter(m => Number.isInteger(m?.floorEnd) && m.floorEnd < cutoff);
  }

  if (earliestDiverged === null && cardReasons.size === 0) {
    return { invalidatedCount: 0, divergedFloor: null, rolledBackTo: store.lastSummarizedFloor, worldSimRolledBack };
  }

  const kept = [];
  const invalidated = [];
  const now = Date.now();

  for (const card of store.cards) {
    if (card.manual === true && (!card.anchors || Object.keys(card.anchors).length === 0)) {
      kept.push(card);
      continue;
    }
    const directReason = cardReasons.get(card.id);
    const affectedByCascade = earliestDiverged !== null && Number.isInteger(card.floorEnd) && card.floorEnd >= earliestDiverged;
    if (directReason || affectedByCascade) {
      invalidated.push({
        ...card,
        invalidatedReason: directReason || `cascade_after_floor_${earliestDiverged}`,
        invalidatedAt: now,
      });
    } else {
      kept.push(card);
    }
  }

  store.cards = kept;
  if (invalidated.length > 0) {
    store.trash = [...invalidated, ...store.trash].slice(0, SAFETY_LIMITS.maxTrash);
  }

  let newLastSummarized = 0;
  for (const card of kept) {
    if (card.manual === true && (!card.anchors || Object.keys(card.anchors).length === 0)) continue;
    if (Number.isInteger(card.floorEnd) && card.floorEnd > newLastSummarized) {
      newLastSummarized = card.floorEnd;
    }
  }
  store.lastSummarizedFloor = Math.min(newLastSummarized, maxFloorIdx);

  return {
    invalidatedCount: invalidated.length,
    divergedFloor: earliestDiverged,
    rolledBackTo: store.lastSummarizedFloor,
    worldSimRolledBack,
  };
}

export function generateCardId(floorStart, floorEnd, seq = 0) {
  const s = String(Math.max(0, floorStart)).padStart(5, '0');
  const e = String(Math.max(0, floorEnd)).padStart(2, '0');
  const suffix = seq > 0 ? `_${seq}` : '';
  return `ev_${s}_${e}${suffix}`;
}

export function normalizeHeardVersions(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const actor = String(item.actor ?? '').trim();
    const version = String(item.version ?? '').trim();
    if (!actor || !version || seen.has(actor)) continue;
    seen.add(actor);
    out.push({
      actor,
      date: String(item.date ?? '').trim(),
      version: version.slice(0, 140),
    });
  }
  return out.slice(0, 12);
}

export function normalizeEventCard(raw, defaults = {}) {
  const floorStart = Number.isInteger(raw?.floorStart) ? raw.floorStart : (defaults.floorStart ?? 0);
  const floorEnd = Number.isInteger(raw?.floorEnd) ? raw.floorEnd : (defaults.floorEnd ?? floorStart);
  const actors = Array.isArray(raw?.actors)
    ? [...new Set(raw.actors.map(a => String(a ?? '').trim()).filter(Boolean))].slice(0, 12)
    : [];
  const tags = Array.isArray(raw?.tags)
    ? [...new Set(raw.tags.map(t => String(t ?? '').trim()).filter(Boolean))].slice(0, 12)
    : [];
  const rawVis = typeof raw?.visibility === 'string' ? raw.visibility.trim().toLowerCase() : '';
  const visibility = ['public', 'witnessed', 'secret'].includes(rawVis)
    ? rawVis
    : (defaults.visibility ?? 'witnessed');
  const hasExplicitKnownBy = Array.isArray(raw?.knownBy);
  const knownBy = hasExplicitKnownBy
    ? [...new Set(raw.knownBy.map(a => String(a ?? '').trim()).filter(Boolean))].slice(0, 16)
    : (Array.isArray(defaults.knownBy) ? [...new Set(defaults.knownBy)] : [...actors]);
  const heardVersions = normalizeHeardVersions(raw?.heardVersions ?? defaults.heardVersions);
  const keyQuotes = Array.isArray(raw?.keyQuotes)
    ? [...new Set(raw.keyQuotes.map(q => String(q ?? '').trim()).filter(Boolean))].slice(0, 4).map(q => q.slice(0, 90))
    : [];
  const timeSpan = typeof raw?.timeSpan === 'string' && raw.timeSpan.trim()
    ? raw.timeSpan.trim().slice(0, 40)
    : (typeof defaults.timeSpan === 'string' ? defaults.timeSpan.trim().slice(0, 40) : '');
  return {
    id: typeof raw?.id === 'string' && raw.id.trim() ? raw.id.trim() : generateCardId(floorStart, floorEnd, defaults.seq ?? 0),
    floorStart,
    floorEnd,
    anchors: raw?.anchors && typeof raw.anchors === 'object' ? raw.anchors : (defaults.anchors ?? {}),
    realm: typeof raw?.realm === 'string' && raw.realm.trim() ? raw.realm.trim() : (defaults.realm ?? ''),
    date: typeof raw?.date === 'string' && raw.date.trim() ? raw.date.trim() : (defaults.date ?? ''),
    shichen: typeof raw?.shichen === 'string' && raw.shichen.trim() ? raw.shichen.trim() : (defaults.shichen ?? ''),
    timeSpan,
    location: typeof raw?.location === 'string' && raw.location.trim() ? raw.location.trim() : (defaults.location ?? ''),
    actors,
    tags,
    keyQuotes,
    visibility,
    knownBy,
    heardVersions,
    summary: typeof raw?.summary === 'string' ? raw.summary.trim() : '',
    openThread: Boolean(raw?.openThread),
    pinned: Boolean(raw?.pinned),
    manual: Boolean(raw?.manual),
    archivedFromMvu: Boolean(raw?.archivedFromMvu),
    ...(typeof raw?.archivedItemName === 'string' && raw.archivedItemName.trim()
      ? { archivedItemName: raw.archivedItemName.trim() }
      : {}),
    ...(raw?.archivedItemValue !== undefined ? { archivedItemValue: raw.archivedItemValue } : {}),
    createdAt: Number.isFinite(raw?.createdAt) ? raw.createdAt : Date.now(),
  };
}

export function upsertEventCard(store, card) {
  const idx = store.cards.findIndex(item => item.id === card.id);
  if (idx >= 0) {
    store.cards[idx] = { ...store.cards[idx], ...card };
    return store.cards[idx];
  }
  store.cards.push(card);
  return card;
}

export function deleteEventCard(store, cardId, moveToTrash = true) {
  const idx = store.cards.findIndex(item => item.id === cardId);
  if (idx < 0) return false;
  const [removed] = store.cards.splice(idx, 1);
  if (moveToTrash) {
    store.trash = [{ ...removed, invalidatedReason: 'manual_delete', invalidatedAt: Date.now() }, ...store.trash]
      .slice(0, SAFETY_LIMITS.maxTrash);
  }
  return true;
}

export function togglePinEventCard(store, cardId) {
  const card = store.cards.find(item => item.id === cardId);
  if (!card) return null;
  card.pinned = !card.pinned;
  return card.pinned;
}

export function restoreTrashCard(store, cardId) {
  const idx = store.trash.findIndex(item => item.id === cardId);
  if (idx < 0) return null;
  const [item] = store.trash.splice(idx, 1);
  const { invalidatedReason: _r, invalidatedAt: _t, ...rest } = item;
  const restored = { ...rest, manual: true, anchors: {} };
  store.cards.push(restored);
  return restored;
}

/**
 * Browser-local-only secret storage.
 * STRICT RED LINE: API keys are NEVER written to chat_metadata, extensionSettings, or logs.
 */
export function readLocalSecrets(storageObj = null) {
  const backing = storageObj ?? (typeof globalThis !== 'undefined' ? globalThis.localStorage : null);
  const empty = { llmApiKey: '', embeddingApiKey: '', rerankApiKey: '', presetKeys: {} };
  if (!backing || typeof backing.getItem !== 'function') return empty;
  try {
    const raw = backing.getItem(LOCAL_SECRETS_KEY);
    if (!raw) return empty;
    const parsed = JSON.parse(raw);
    const presetKeys = {};
    if (parsed?.presetKeys && typeof parsed.presetKeys === 'object' && !Array.isArray(parsed.presetKeys)) {
      for (const [k, v] of Object.entries(parsed.presetKeys)) {
        if (typeof v === 'string' && v.trim()) presetKeys[k] = v.trim();
      }
    }
    return {
      llmApiKey: typeof parsed?.llmApiKey === 'string' ? parsed.llmApiKey.trim() : '',
      embeddingApiKey: typeof parsed?.embeddingApiKey === 'string' ? parsed.embeddingApiKey.trim() : '',
      rerankApiKey: typeof parsed?.rerankApiKey === 'string' ? parsed.rerankApiKey.trim() : '',
      presetKeys,
    };
  } catch {
    return empty;
  }
}

export function writeLocalSecrets(secrets, storageObj = null) {
  const backing = storageObj ?? (typeof globalThis !== 'undefined' ? globalThis.localStorage : null);
  if (!backing || typeof backing.setItem !== 'function') return false;
  const presetKeys = {};
  if (secrets?.presetKeys && typeof secrets.presetKeys === 'object' && !Array.isArray(secrets.presetKeys)) {
    for (const [k, v] of Object.entries(secrets.presetKeys)) {
      if (typeof v === 'string' && v.trim()) presetKeys[k] = v.trim();
    }
  }
  const sanitized = {
    llmApiKey: typeof secrets?.llmApiKey === 'string' ? secrets.llmApiKey.trim() : '',
    embeddingApiKey: typeof secrets?.embeddingApiKey === 'string' ? secrets.embeddingApiKey.trim() : '',
    rerankApiKey: typeof secrets?.rerankApiKey === 'string' ? secrets.rerankApiKey.trim() : '',
    presetKeys,
  };
  try {
    backing.setItem(LOCAL_SECRETS_KEY, JSON.stringify(sanitized));
    return true;
  } catch {
    return false;
  }
}

export function scrubSecretsFromText(text, secrets = null) {
  let out = String(text ?? '');
  const presetKeyList = secrets?.presetKeys && typeof secrets.presetKeys === 'object'
    ? Object.values(secrets.presetKeys)
    : [];
  const keys = [
    secrets?.llmApiKey,
    secrets?.embeddingApiKey,
    secrets?.rerankApiKey,
    ...presetKeyList,
  ].filter(k => typeof k === 'string' && k.length >= 6);
  for (const key of keys) {
    out = out.split(key).join('[REDACTED_KEY]');
  }
  // Redact common bearer token shapes if accidentally echoed
  out = out.replace(/\b(sk-[A-Za-z0-9_-]{10,}|Bearer\s+[A-Za-z0-9._-]{12,})\b/g, '[REDACTED_TOKEN]');
  return out;
}

/**
 * Export per-chat memory backup JSON (cards + megaSummaries + worldSim history, zero secrets).
 */
export function exportMemoryBackup(store) {
  return {
    schema: 'xyMemoryBridge.backup.v1',
    exportedAt: new Date().toISOString(),
    lastSummarizedFloor: store?.lastSummarizedFloor || 0,
    cards: Array.isArray(store?.cards) ? structuredClone(store.cards) : [],
    megaSummaries: Array.isArray(store?.megaSummaries) ? structuredClone(store.megaSummaries) : [],
    worldSim: store?.worldSim ? structuredClone(store.worldSim) : createEmptyWorldSimState(),
  };
}

/**
 * Import memory backup into current chat store (merges or replaces safely).
 */
export function importMemoryBackup(store, payload, mode = 'replace') {
  if (!store || !payload || typeof payload !== 'object' || !Array.isArray(payload.cards)) {
    return { ok: false, error: '备份文件格式不正确（缺少 cards 数组）。' };
  }
  const normalizedCards = payload.cards
    .filter(c => c && typeof c === 'object' && typeof c.summary === 'string' && c.summary.trim())
    .map((c, idx) => normalizeEventCard(c, { seq: idx }));

  if (mode === 'replace') {
    store.cards = normalizedCards;
    store.lastSummarizedFloor = Number.isInteger(payload.lastSummarizedFloor)
      ? Math.max(0, payload.lastSummarizedFloor)
      : normalizedCards.reduce((m, c) => Math.max(m, c.floorEnd || 0), 0);
    store.megaSummaries = Array.isArray(payload.megaSummaries) ? structuredClone(payload.megaSummaries) : [];
  } else {
    for (const card of normalizedCards) {
      upsertEventCard(store, card);
    }
  }
  return { ok: true, importedCount: normalizedCards.length };
}

/**
 * Export settings JSON strictly stripped of any secret/key fields.
 */
export function exportSanitizedSettings(settings) {
  const cloned = structuredClone(settings || {});
  delete cloned.llmApiKey;
  delete cloned.embeddingApiKey;
  delete cloned.rerankApiKey;
  delete cloned.apiKey;
  delete cloned.presetKeys;
  return {
    schema: 'xyMemoryBridge.settings.v1',
    exportedAt: new Date().toISOString(),
    settings: cloned,
  };
}

export function appendDiagnosticLog(store, entry, secrets = null) {
  if (!store || !Array.isArray(store.logs)) return;
  const record = {
    ts: Date.now(),
    type: String(entry?.type || 'info'),
    message: scrubSecretsFromText(entry?.message || '', secrets),
    detail: entry?.detail ? scrubSecretsFromText(typeof entry.detail === 'string' ? entry.detail : JSON.stringify(entry.detail), secrets) : '',
  };
  store.logs.unshift(record);
  if (store.logs.length > SAFETY_LIMITS.maxLogs) {
    store.logs.length = SAFETY_LIMITS.maxLogs;
  }
}
