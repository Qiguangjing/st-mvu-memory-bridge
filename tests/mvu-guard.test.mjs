import test from 'node:test';
import assert from 'node:assert/strict';

import {
  applyMvuGuardPatchesRuntime,
  archiveCompletedMvuItems,
  archiveInventoryItems,
  getInventorySnapshot,
  isAllowedMvuLeafPath,
  preScreenFloorForMvuGaps,
  restoreArchivedInventoryItem,
  undoMvuGuardPatch,
  validateGuardPatches,
  waitForFloorMvuSettlement,
} from '../src/mvu-guard.js';
import {
  appendDiagnosticLog,
  createEmptyChatStore,
  readLocalSecrets,
  writeLocalSecrets,
} from '../src/storage.js';

function makeStatData() {
  return {
    世界: {
      当前界域: '梦世界',
      超级帅比系统: '关闭',
      农历日期: '明梦二十八年 · 正月初五',
      时辰: '午时',
      当前位置: '江淮州·广陵城·悦来客栈',
      当前战况: '无',
    },
    玩家: {
      银两: 10,
      铜钱: 200,
      体力: 80,
    },
    双界机制: {
      心愿契约: {
        已完成旧愿: { 状态: '已完成', 关联绝学: '凌波步' },
        进行中新愿: { 状态: '进行中', 关联绝学: '未揭晓' },
      },
    },
    主要角色: {
      秦雪茶: {
        状态: { 在场: false, 体力: 220 },
        穿着: { 外衣: '粗布麻衣' },
        善意值: 10,
      },
    },
    群芳百花谱: {},
    履历: {
      已参与事件: {
        岁首假钞案: { 状态: '已完结', 经过与收获: '破案获赏' },
        正在查的案子: { 状态: '进行中', 经过与收获: '调查中' },
      },
    },
  };
}

test('MVU Guard pre-screener catches broken tags and zero-diff hard narrative changes', () => {
  const baseStat = makeStatData();
  const chat = [
    { is_user: false, swipe_id: 0, mes: '开场', variables: [{ stat_data: baseStat }] },
    { is_user: true, swipe_id: 0, mes: '付二两银子住店，秦雪茶推门而入。' },
    { is_user: false, swipe_id: 0, mes: '你掏出二两银子结账，秦雪茶推门而入坐到身旁。', variables: [{ stat_data: structuredClone(baseStat) }] },
  ];

  const pre = preScreenFloorForMvuGaps(chat, 2);
  assert.equal(pre.suspicious, true);
  assert.ok(pre.reasons.some(r => r.startsWith('no_mvu_diff_despite_cues:')));

  // Unclosed UpdateVariable tag
  chat[2].mes += '\n<UpdateVariable>broken';
  const broken = preScreenFloorForMvuGaps(chat, 2);
  assert.ok(broken.reasons.includes('unclosed_UpdateVariable_tag'));
});

test('MVU Guard whitelist strictly rejects forbidden paths, whole-block overwrites, and illegal grants', () => {
  const stat = makeStatData();

  assert.equal(isAllowedMvuLeafPath('/世界/当前位置'), true);
  assert.equal(isAllowedMvuLeafPath('/主要角色/秦雪茶/状态/在场'), true);
  assert.equal(isAllowedMvuLeafPath('/世界/超级帅比系统'), false);
  assert.equal(isAllowedMvuLeafPath('/主要角色/秦雪茶'), false);
  assert.equal(isAllowedMvuLeafPath('/主要角色/秦雪茶/状态'), false);
  assert.equal(isAllowedMvuLeafPath('/主要角色/秦雪茶/穿着'), false);

  const { accepted, rejected } = validateGuardPatches([
    { path: '/玩家/银两', newValue: 8, reason: '结账付二两' },
    { path: '/主要角色/秦雪茶/状态/在场', newValue: true, reason: '秦雪茶推门而入' },
    { path: '/世界/超级帅比系统', newValue: '开启', reason: '越权测试' },
    { path: '/主要角色/秦雪茶', newValue: { 状态: {} }, reason: '整块覆盖测试' },
    { path: '/主要角色/秦雪茶/关键开关', newValue: '获得天下无双神兵与失传绝学', reason: '越权赋予' },
  ], stat);

  assert.equal(accepted.length, 2);
  assert.equal(rejected.length, 3);
});

test('MVU Guard apply + undo and completed-history archive work safely without touching live stats', async () => {
  const stat = makeStatData();
  const chat = [
    { is_user: false, swipe_id: 0, mes: '最新楼', variables: [{ stat_data: stat }] },
  ];
  const store = createEmptyChatStore();

  const applied = await applyMvuGuardPatchesRuntime({
    chat,
    floorIndex: 0,
    patches: [
      { path: '/玩家/银两', oldValue: 10, newValue: 8, reason: '付房钱' },
      { path: '/主要角色/秦雪茶/状态/在场', oldValue: false, newValue: true, reason: '入场' },
    ],
    store,
  });

  assert.equal(applied.ok, true);
  assert.equal(chat[0].variables[0].stat_data['玩家']['银两'], 8);
  assert.equal(chat[0].variables[0].stat_data['主要角色']['秦雪茶']['状态']['在场'], true);

  // Undo restores exact prior values
  const undone = await undoMvuGuardPatch({ auditId: applied.auditId, chat, store });
  assert.equal(undone.ok, true);
  assert.equal(chat[0].variables[0].stat_data['玩家']['银两'], 10);
  assert.equal(chat[0].variables[0].stat_data['主要角色']['秦雪茶']['状态']['在场'], false);

  // Archive completed MVU history items only
  const arch = await archiveCompletedMvuItems({
    items: [
      { category: '履历事件', path: '/履历/已参与事件/岁首假钞案', key: '岁首假钞案', status: '已完结' },
      { category: '心愿契约', path: '/双界机制/心愿契约/已完成旧愿', key: '已完成旧愿', status: '已完成' },
    ],
    chat,
    store,
  });

  assert.equal(arch.ok, true);
  assert.equal(arch.archivedCount, 2);
  assert.equal(store.cards.length, 2);
  assert.equal(store.cards[0].archivedFromMvu, true);
  // Finished keys removed, active keys and live stats untouched!
  assert.equal(chat[0].variables[0].stat_data['履历']['已参与事件']['岁首假钞案'], undefined);
  assert.ok(chat[0].variables[0].stat_data['履历']['已参与事件']['正在查的案子']);
  assert.equal(chat[0].variables[0].stat_data['双界机制']['心愿契约']['已完成旧愿'], undefined);
  assert.ok(chat[0].variables[0].stat_data['双界机制']['心愿契约']['进行中新愿']);
  assert.equal(chat[0].variables[0].stat_data['玩家']['银两'], 10);
});

test('Local secrets never leak into diagnostic logs or chat_metadata', () => {
  const mem = new Map();
  const mockLocalStorage = {
    getItem: k => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
  };

  writeLocalSecrets({ llmApiKey: 'sk-supersecret123456', embeddingApiKey: 'emb-secret999' }, mockLocalStorage);
  const secrets = readLocalSecrets(mockLocalStorage);
  assert.equal(secrets.llmApiKey, 'sk-supersecret123456');

  const store = createEmptyChatStore();
  appendDiagnosticLog(store, {
    type: 'error',
    message: 'Request failed with key sk-supersecret123456 and Bearer abcdefghijklmnop',
    detail: 'emb-secret999',
  }, secrets);

  const serializedStore = JSON.stringify(store);
  assert.equal(serializedStore.includes('sk-supersecret123456'), false);
  assert.equal(serializedStore.includes('emb-secret999'), false);
  assert.ok(serializedStore.includes('[REDACTED_KEY]'));
});

test('waitForFloorMvuSettlement avoids MESSAGE_RECEIVED race by waiting until MVU updates stat_data', async () => {
  const prevStat = makeStatData();
  const chat = [
    { is_user: false, swipe_id: 0, mes: '开场', variables: [{ stat_data: prevStat }] },
    { is_user: true, swipe_id: 0, mes: '花二两银子' },
    { is_user: false, swipe_id: 0, mes: '你付了二两银子。', variables: [{ stat_data: structuredClone(prevStat) }] },
  ];

  // Simulate TavernHelper MVU updating floor 2 asynchronously after 120ms
  setTimeout(() => {
    chat[2].variables[0].stat_data['玩家']['银两'] = 8;
  }, 120);

  const settle = await waitForFloorMvuSettlement({
    chat,
    floorIndex: 2,
    settleWaitMs: 1500,
    maxWaitMs: 2000,
    pollIntervalMs: 50,
  });

  assert.equal(settle.settled, true);
  assert.equal(settle.changed, true);
  assert.ok(settle.waitedMs < 1000, `expected early wakeup after MVU update, waited ${settle.waitedMs}ms`);

  // Once settled, pre-screener should NOT false-positive
  const pre = preScreenFloorForMvuGaps(chat, 2);
  assert.equal(pre.suspicious, false);
});

test('applyMvuGuardPatchesRuntime emits MESSAGE_UPDATED to refresh SillyTavern & Yuxia UI', async () => {
  const stat = makeStatData();
  const chat = [
    { is_user: false, swipe_id: 0, mes: '最新楼', variables: [{ stat_data: stat }] },
  ];
  const store = createEmptyChatStore();
  const emittedEvents = [];

  const mockContext = {
    event_types: { MESSAGE_UPDATED: 'message_updated' },
    eventSource: {
      async emit(eventName, payload) {
        emittedEvents.push({ eventName, payload });
      },
    },
    async saveChat() {},
  };

  const res = await applyMvuGuardPatchesRuntime({
    chat,
    floorIndex: 0,
    patches: [{ path: '/玩家/银两', oldValue: 10, newValue: 7, reason: '结账' }],
    store,
    context: mockContext,
  });

  assert.equal(res.ok, true);
  assert.equal(emittedEvents.length, 1);
  assert.equal(emittedEvents[0].eventName, 'message_updated');
  assert.equal(emittedEvents[0].payload, 0);
});

test('v2.2.2 MVU Guard supports /玩家/兵器与物品/{item} add/update/consume + undo while blocking whole-block and cheat grants', async () => {
  const stat = makeStatData();
  stat['玩家']['兵器与物品'] = { 百花软筋散: '剩余2份' };

  assert.equal(isAllowedMvuLeafPath('/玩家/兵器与物品/青钢剑'), true);
  assert.equal(isAllowedMvuLeafPath('/玩家/兵器与物品'), false); // whole-block forbidden!
  assert.equal(isAllowedMvuLeafPath('/玩家/兵器与物品/$meta'), false);

  const { accepted, rejected } = validateGuardPatches([
    { path: '/玩家/兵器与物品/水银暖玉缅铃', newValue: '香伊阁购得1枚', reason: '正文买下' },
    { path: '/玩家/兵器与物品/百花软筋散', newValue: null, reason: '本楼已全部用尽' },
    { path: '/玩家/兵器与物品/天下无双神剑', newValue: '神兵', reason: '越权测试' },
    { path: '/玩家/兵器与物品', newValue: { a: 1 }, reason: '整块覆写测试' },
    { path: '/玩家/兵器与物品/不存在的道具', newValue: null, reason: '无中生有删除' },
  ], stat);

  assert.equal(accepted.length, 2);
  assert.equal(rejected.length, 3);

  // Pre-screener catches item gain/consume cue
  const chat = [
    { is_user: false, swipe_id: 0, mes: '开场', variables: [{ stat_data: structuredClone(stat) }] },
    { is_user: false, swipe_id: 0, mes: '你买下一枚水银暖玉缅铃收进怀中，又用尽了最后一包软筋散。', variables: [{ stat_data: structuredClone(stat) }] },
  ];
  const pre = preScreenFloorForMvuGaps(chat, 1);
  assert.equal(pre.suspicious, true);
  assert.ok(pre.matchedCues.includes('items'));

  // Apply add + consume, then undo restores exact state
  const store = createEmptyChatStore();
  const applied = await applyMvuGuardPatchesRuntime({
    chat,
    floorIndex: 1,
    patches: accepted,
    store,
  });
  assert.equal(applied.ok, true);
  assert.equal(chat[1].variables[0].stat_data['玩家']['兵器与物品']['水银暖玉缅铃'], '香伊阁购得1枚');
  assert.equal(chat[1].variables[0].stat_data['玩家']['兵器与物品']['百花软筋散'], undefined);

  const undone = await undoMvuGuardPatch({ auditId: applied.auditId, chat, store });
  assert.equal(undone.ok, true);
  assert.equal(chat[1].variables[0].stat_data['玩家']['兵器与物品']['水银暖玉缅铃'], undefined);
  assert.equal(chat[1].variables[0].stat_data['玩家']['兵器与物品']['百花软筋散'], '剩余2份');
});

test('v2.2.2 archiveInventoryItems and restoreArchivedInventoryItem slim live MVU losslessly and emit MESSAGE_UPDATED', async () => {
  const stat = makeStatData();
  stat['玩家']['兵器与物品'] = {
    旧玉佩: '幼时纪念物，无实用功能',
    青钢剑: '随身佩戴',
  };
  stat['玩家']['置办私宅'] = { 广陵小院: '城南清净宅院' };
  const chat = [{ is_user: false, swipe_id: 0, mes: '最新楼', variables: [{ stat_data: stat }] }];
  const store = createEmptyChatStore();
  const emitted = [];
  const mockCtx = {
    event_types: { MESSAGE_UPDATED: 'message_updated' },
    eventSource: { emit: async (ev, idx) => emitted.push([ev, idx]) },
    saveChat: async () => {},
  };

  const snapBefore = getInventorySnapshot({ chat, store });
  assert.equal(snapBefore.items.length, 2);
  assert.equal(snapBefore.properties.length, 1);
  assert.equal(snapBefore.archivedItems.length, 0);

  const arch = await archiveInventoryItems({
    items: ['旧玉佩', '不存在的物品'],
    note: '先收进纪念箱',
    chat,
    store,
    context: mockCtx,
  });
  assert.equal(arch.ok, true);
  assert.equal(arch.archivedCount, 1);
  assert.deepEqual(arch.archivedNames, ['旧玉佩']);
  assert.deepEqual(arch.missingNames, ['不存在的物品']);
  assert.equal(chat[0].variables[0].stat_data['玩家']['兵器与物品']['旧玉佩'], undefined);
  assert.equal(chat[0].variables[0].stat_data['玩家']['兵器与物品']['青钢剑'], '随身佩戴');
  assert.equal(emitted.length, 1);

  const snapAfter = getInventorySnapshot({ chat, store });
  assert.equal(snapAfter.items.length, 1);
  assert.equal(snapAfter.archivedItems.length, 1);
  assert.equal(snapAfter.archivedItems[0].name, '旧玉佩');

  // Restore brings the item right back to live MVU and removes the archive card
  const restored = await restoreArchivedInventoryItem({
    cardId: snapAfter.archivedItems[0].cardId,
    chat,
    store,
    context: mockCtx,
  });
  assert.equal(restored.ok, true);
  assert.equal(restored.itemName, '旧玉佩');
  assert.equal(chat[0].variables[0].stat_data['玩家']['兵器与物品']['旧玉佩'], '幼时纪念物，无实用功能');
  assert.equal(getInventorySnapshot({ chat, store }).archivedItems.length, 0);
});
