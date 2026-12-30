import test from 'node:test';
import assert from 'node:assert/strict';

import {
  addActiveEffect,
  checkEffectMvuPlausibility,
  formatActiveEffectsPrompt,
  removeActiveEffect,
  tickActiveEffectsAfterTurn,
  WUXIA_EFFECT_PRESETS,
} from '../src/effects.js';
import { readMvuSnapshot } from '../src/mvu-reader.js';
import { createEmptyChatStore } from '../src/storage.js';

test('effects engine outputs zero tokens when empty and injects only active present-actor items', () => {
  const store = createEmptyChatStore();
  assert.equal(formatActiveEffectsPrompt(store, ['秦雪茶']), '');

  const preset = WUXIA_EFFECT_PRESETS.find(p => p.id === 'fx_mianling');
  const added = addActiveEffect(store, { ...preset, actor: '林婉清' });
  assert.ok(added);

  // Not present -> filtered out when presentActors is specified
  assert.equal(formatActiveEffectsPrompt(store, ['秦雪茶']), '');
  // Present -> cleanly injected
  const prompt = formatActiveEffectsPrompt(store, ['林婉清']);
  assert.ok(prompt.includes('水银暖玉缅铃'));
  assert.ok(prompt.includes('林婉清'));

  assert.equal(removeActiveEffect(store, added.id), true);
  assert.equal(formatActiveEffectsPrompt(store, ['林婉清']), '');
});

test('timed medicine effects progress through onset -> peak -> fade and auto-expire cleanly', () => {
  const store = createEmptyChatStore();
  addActiveEffect(store, {
    actor: '徐墨玉',
    category: 'medicine',
    name: '百花软筋散',
    detail: '封滞内息气力',
    timed: true,
    durationTurns: 3,
  });

  assert.ok(formatActiveEffectsPrompt(store, ['徐墨玉']).includes('初起效'));
  tickActiveEffectsAfterTurn(store);
  assert.ok(formatActiveEffectsPrompt(store, ['徐墨玉']).includes('药力峰值'));
  tickActiveEffectsAfterTurn(store);
  assert.ok(formatActiveEffectsPrompt(store, ['徐墨玉']).includes('渐退余韵'));
  const finalTick = tickActiveEffectsAfterTurn(store);
  assert.equal(finalTick.expired.length, 1);
  assert.equal(formatActiveEffectsPrompt(store, ['徐墨玉']), '');
});

test('checkEffectMvuPlausibility grounds presets against live MVU /玩家/兵器与物品 and /世界/当前位置', () => {
  const ruanjin = WUXIA_EFFECT_PRESETS.find(p => p.id === 'fx_ruanjin');
  const mianling = WUXIA_EFFECT_PRESETS.find(p => p.id === 'fx_mianling');

  const chat = [{
    is_user: false,
    swipe_id: 0,
    variables: [{
      stat_data: {
        世界: { 当前位置: '江淮州·广陵城·官道荒林' },
        玩家: {
          兵器与物品: { 百花软筋散: '剩余2份', 青钢剑: '普通铁器' },
          置办私宅: { 广陵小院: '已买下' },
        },
        主要角色: {},
      },
    }],
  }];

  const mvu = readMvuSnapshot(chat);
  assert.equal(mvu.isXiaoyaoCard, true);
  assert.equal(mvu.playerItems.length, 2);

  // Owned in backpack -> ok
  const ownedCheck = checkEffectMvuPlausibility(ruanjin, mvu);
  assert.equal(ownedCheck.status, 'owned');
  assert.equal(ownedCheck.tone, 'ok');

  // Not owned and on wilderness road -> ungrounded warning
  const ungroundedCheck = checkEffectMvuPlausibility(mianling, mvu);
  assert.equal(ungroundedCheck.status, 'ungrounded');
  assert.equal(ungroundedCheck.tone, 'warn');
  assert.ok(ungroundedCheck.advice.includes('水银暖玉缅铃'));

  // At 香伊阁 or owned private courtyard -> venue_ok
  const venueCheck = checkEffectMvuPlausibility(mianling, { ...mvu, location: '江淮州·广陵城·香伊阁雅间' });
  assert.equal(venueCheck.status, 'venue_ok');

  const homeCheck = checkEffectMvuPlausibility(mianling, { ...mvu, location: '江淮州·广陵小院' });
  assert.equal(homeCheck.status, 'venue_ok');

  // Generic non-Xiaoyao card -> generic
  const genericCheck = checkEffectMvuPlausibility(mianling, { isXiaoyaoCard: false });
  assert.equal(genericCheck.status, 'generic');
});
