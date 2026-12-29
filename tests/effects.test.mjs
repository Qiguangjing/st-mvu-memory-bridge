import test from 'node:test';
import assert from 'node:assert/strict';

import {
  addActiveEffect,
  formatActiveEffectsPrompt,
  removeActiveEffect,
  tickActiveEffectsAfterTurn,
  WUXIA_EFFECT_PRESETS,
} from '../src/effects.js';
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
