import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildConvergenceCandidates,
  clearGmHook,
  drawGmEvent,
  injectGmHook,
  prepareGmPromptForTurn,
  saveInspirationToBlindBox,
  settleGmAfterTurn,
} from '../src/gm-director.js';
import { createEmptyChatStore } from '../src/storage.js';
import { normalizeSettings } from '../src/constants.js';

function makeSampleChat(location = '江淮州·广陵城·茶楼', offscreenLoc = '江淮州·码头') {
  return [
    { is_user: false, mes: '开场白' },
    {
      is_user: false,
      mes: '正文',
      swipe_id: 0,
      variables: [{
        stat_data: {
          世界: { 当前界域: '梦世界', 农历日期: '明梦二十八年 · 正月初五', 当前位置: location, 当前战况: '无', 暗流伏笔: ['废盐仓放跑胡三算'] },
          玩家: { 姓名: '林七', 武力层级: '登堂士' },
          主要角色: {
            徐墨玉: { 状态: { 生死: '存活', 在场: false, 所在地: offscreenLoc, 身体与神态: '暗查盐路' } },
          },
          群芳百花谱: {},
        },
      }],
    },
  ];
}

test('drawGmEvent respects global taboo tags and blocked keywords, and discovers convergence hooks', () => {
  const store = createEmptyChatStore();
  const chat = makeSampleChat();
  const settings = normalizeSettings({
    gmEnabled: true,
    gmBlockedTags: ['虐心线', '强迫冲突', '第三者竞争', '官府纠缠'],
    gmBlockedKeywords: '说书人',
  });

  const conv = buildConvergenceCandidates({
    isXiaoyaoCard: true,
    region: '江淮州',
    statData: chat[1].variables[0].stat_data,
  });
  assert.equal(conv.length, 1);
  assert.ok(conv[0].text.includes('徐墨玉'));

  const picked = drawGmEvent({ chat, store, settings, categoryFilter: '台前碰撞合流', rng: () => 0 });
  assert.ok(picked);
  assert.equal(picked.driver, 'converge');
  assert.ok(picked.text.includes('徐墨玉'));
});

test('prepareGmPromptForTurn injects single-turn hook and settles cleanly unless locked', () => {
  const store = createEmptyChatStore();
  const chat = makeSampleChat();
  const settings = normalizeSettings({ gmEnabled: true, gmDrawProbability: 0 });

  saveInspirationToBlindBox(store, '茶楼外突降大雪，门帘被风掀开。', { scale: 'light', driver: 'external' });
  assert.equal(store.gm.blindBox.length, 1);

  injectGmHook(store, { text: '盐仓旧账风声传入耳中。', scale: 'mid', driver: 'player' }, false);
  const turn1 = prepareGmPromptForTurn({ chat, store, settings });
  assert.ok(turn1.promptText.includes('盐仓旧账风声传入耳中'));
  assert.ok(turn1.promptText.includes('位移揭露'));

  settleGmAfterTurn(store, 2);
  assert.equal(store.gm.activeHook, null);

  // Locked hook persists across turns until explicitly cleared
  injectGmHook(store, { text: '长街暗巷持续戒严。', scale: 'high', driver: 'external' }, true);
  settleGmAfterTurn(store, 3);
  assert.ok(store.gm.activeHook?.locked);
  clearGmHook(store);
  assert.equal(store.gm.activeHook, null);
});
