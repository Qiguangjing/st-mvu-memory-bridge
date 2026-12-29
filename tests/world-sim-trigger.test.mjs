import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeSettings } from '../src/constants.js';
import { createEmptyChatStore, reconcileStoreWithChat } from '../src/storage.js';
import { buildWorldSimPreview, evaluateWorldSimTrigger } from '../src/world-sim.js';

const MOCK_SEED = {
  schemaVersion: 1,
  cardId: 'xiaoyao-mvu',
  title: '逍遥·似梦非梦',
  regions: {
    昭明郡: { neighbors: ['河洛郡', '江淮州'], tone: '京畿皇城' },
    河洛郡: { neighbors: ['昭明郡', '江淮州'], tone: '中原枢纽' },
    江淮州: { neighbors: ['昭明郡', '河洛郡', '云梦州'], tone: '运河漕运' },
  },
  heroines: {
    徐墨玉: { home: '河洛郡', roam: ['河洛郡', '昭明郡'], drive: '暗查假钞案' },
    白曲安: { home: '江淮州', roam: ['江淮州', '河洛郡'], drive: '巡查商路' },
  },
  monthlyArcs: {
    1: '正月·岁首假钞案',
    2: '二月·开漕沉船',
  },
};

function makeMvu(overrides = {}) {
  return {
    isXiaoyaoCard: true,
    realm: '梦世界',
    lunarDate: '明梦二十八年 · 正月初五',
    shichen: '午时',
    location: '江淮州·广陵城·悦来客栈',
    inBattle: false,
    statData: {
      世界: {
        当前界域: '梦世界',
        农历日期: '明梦二十八年 · 正月初五',
        当前位置: '江淮州·广陵城·悦来客栈',
        当前战况: '无',
        江湖邸报: ['[明梦二十八年·正月初一·两郡六州] 岁首年集开市。'],
        暗流伏笔: [],
      },
      主要角色: {
        徐墨玉: { 状态: { 生死: '存活', 在场: false, 所在地: '河洛郡·城南客栈', 身体与神态: '沉静' } },
        白曲安: { 状态: { 生死: '存活', 在场: false, 所在地: '江淮州·香伊阁', 身体与神态: '巡铺' } },
        秦雪茶: { 状态: { 生死: '存活', 在场: true, 所在地: '江淮州·广陵城·悦来客栈', 身体与神态: '吃糕点' } },
        零时: { 状态: { 生死: '存活', 在场: false, 所在地: '两郡六州', 身体与神态: '游走' } },
      },
    },
    ...overrides,
  };
}

test('evaluateWorldSimTrigger enforces lunar interval, realm return, combat deferral, and session cap', () => {
  const settings = normalizeSettings({
    enabled: true,
    worldSimEnabled: true,
    worldSimTriggerDays: 3,
    worldSimTriggerOnRealmReturn: true,
    worldSimMaxRunsPerSession: 12,
  });

  const store = createEmptyChatStore();
  store.worldSim.lastSimLunarDate = '明梦二十八年 · 正月初一';
  store.worldSim.lastKnownRealm = '梦世界';

  // 1. Only 2 days elapsed -> should NOT trigger
  const notYet = evaluateWorldSimTrigger({
    mvu: makeMvu({ lunarDate: '明梦二十八年 · 正月初三' }),
    store,
    settings,
    sessionRunCount: 0,
  });
  assert.equal(notYet.shouldRun, false);
  assert.equal(notYet.reason, 'interval_not_reached');

  // 2. 4 days elapsed -> triggers lunar_days_elapsed
  const due = evaluateWorldSimTrigger({
    mvu: makeMvu({ lunarDate: '明梦二十八年 · 正月初五' }),
    store,
    settings,
    sessionRunCount: 0,
  });
  assert.equal(due.shouldRun, true);
  assert.equal(due.reason, 'lunar_days_elapsed');
  assert.equal(due.elapsedDays, 4);

  // 3. Battle active -> deferred
  const inBattle = evaluateWorldSimTrigger({
    mvu: makeMvu({ lunarDate: '明梦二十八年 · 正月初五', inBattle: true }),
    store,
    settings,
    sessionRunCount: 0,
  });
  assert.equal(inBattle.shouldRun, false);
  assert.equal(inBattle.reason, 'in_battle');

  // 4. Realm return (真实世界 -> 梦世界) triggers even if elapsedDays < 3
  store.worldSim.lastSimLunarDate = '明梦二十八年 · 正月初五';
  store.worldSim.lastKnownRealm = '真实世界';
  const realmReturn = evaluateWorldSimTrigger({
    mvu: makeMvu({ lunarDate: '明梦二十八年 · 正月初六', realm: '梦世界' }),
    store,
    settings,
    sessionRunCount: 0,
  });
  assert.equal(realmReturn.shouldRun, true);
  assert.equal(realmReturn.reason, 'realm_return');

  // 5. Session cap reached -> blocked
  const capped = evaluateWorldSimTrigger({
    mvu: makeMvu({ lunarDate: '明梦二十八年 · 正月二十' }),
    store,
    settings,
    sessionRunCount: 12,
  });
  assert.equal(capped.shouldRun, false);
  assert.equal(capped.reason, 'session_limit_reached');
});

test('buildWorldSimPreview respects intensity card limits and excludes present actors and 零时', () => {
  const store = createEmptyChatStore();
  for (let i = 1; i <= 10; i += 1) {
    store.cards.push({
      id: `ev_${i}`,
      floorEnd: i,
      visibility: i === 10 ? 'secret' : 'public',
      date: `明梦二十八年 · 正月初${Math.min(9, i)}`,
      location: '江淮州',
      summary: `事件${i}`,
    });
  }

  const lightPreview = buildWorldSimPreview({
    chat: [],
    store,
    settings: normalizeSettings({ worldSimIntensity: 'light', llmModel: 'flash', worldSimModel: 'pro-strong' }),
    mvu: makeMvu(),
    seed: MOCK_SEED,
  });

  assert.equal(lightPreview.hasSeed, true);
  assert.equal(lightPreview.effectiveModel, 'pro-strong');
  assert.equal(lightPreview.usesStrongOverride, true);
  assert.equal(lightPreview.referenceCards.length, 2);
  // Secret card ev_10 should not be fed into off-screen world sim
  assert.equal(lightPreview.referenceCards.some(c => c.id === 'ev_10'), false);
  // Only off-screen living heroines (徐墨玉, 白曲安); excludes present 秦雪茶 and 零时
  assert.deepEqual(lightPreview.offscreenHeroines.map(h => h.name), ['徐墨玉', '白曲安']);
  // Current month (正月) included, future month (二月) NOT leaked
  assert.ok(lightPreview.userPrompt.includes('正月·岁首假钞案'));
  assert.equal(lightPreview.userPrompt.includes('二月·开漕沉船'), false);
});

test('reconcileStoreWithChat rolls back worldSim history and lastSimLunarDate when floors are deleted', () => {
  const store = createEmptyChatStore();
  store.worldSim.history = [
    { id: 'w2', floorIndex: 8, lunarDate: '明梦二十八年 · 正月初十', undone: false, applied: [] },
    { id: 'w1', floorIndex: 4, lunarDate: '明梦二十八年 · 正月初五', undone: false, applied: [] },
  ];
  store.worldSim.lastSimFloor = 8;
  store.worldSim.lastSimLunarDate = '明梦二十八年 · 正月初十';

  // Chat truncated to floors 0..5 (length 6) -> w2 at floor 8 must roll back to w1 at floor 4
  const shortChat = Array.from({ length: 6 }, (_, i) => ({ is_user: i % 2 === 1, mes: `楼${i}` }));
  const res = reconcileStoreWithChat(store, shortChat);

  assert.equal(res.worldSimRolledBack, 1);
  assert.equal(store.worldSim.history.length, 1);
  assert.equal(store.worldSim.lastSimFloor, 4);
  assert.equal(store.worldSim.lastSimLunarDate, '明梦二十八年 · 正月初五');
});
