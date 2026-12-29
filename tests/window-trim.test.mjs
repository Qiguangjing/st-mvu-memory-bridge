import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeSettings } from '../src/constants.js';
import { executeGenerateInterceptor, trimChatWindowInPlace } from '../src/recall.js';
import { buildAnchors, createEmptyChatStore, normalizeEventCard, reconcileStoreWithChat, upsertEventCard } from '../src/storage.js';

function makeLongChat(aiTurns = 16) {
  const chat = [{ is_user: false, is_system: false, swipe_id: 0, mes: '第0楼开场白' }];
  for (let t = 1; t <= aiTurns; t += 1) {
    chat.push({ is_user: true, is_system: false, swipe_id: 0, mes: `玩家第${t}轮行动` });
    chat.push({ is_user: false, is_system: false, swipe_id: 0, mes: `AI第${t}轮回复` });
  }
  return chat;
}

test('trimChatWindowInPlace preserves floor 0, recent keepRawTurns, uncovered floors, and NEVER sets is_system', () => {
  const persistedChat = makeLongChat(16); // floors 0..32 (16 AI turns)
  const store = createEmptyChatStore();

  // Only cover floors 1..6 (turns 1..3). Floors 7..8 (turn 4) intentionally uncovered!
  upsertEventCard(store, normalizeEventCard({
    id: 'ev_1_6',
    floorStart: 1,
    floorEnd: 6,
    anchors: buildAnchors(persistedChat, 1, 6),
    summary: '前3轮总结。',
  }));
  store.lastSummarizedFloor = 6;

  // Operate on transient copy (simulating SillyTavern generate_interceptor)
  const transientChat = persistedChat.map(m => ({ ...m }));
  const settings = normalizeSettings({
    enabled: true,
    windowTrimEnabled: true,
    keepRawTurns: 12,
  });

  const res = trimChatWindowInPlace(transientChat, store, settings);
  assert.equal(res.trimmedCount, 6); // floors 1..6 removed
  assert.equal(transientChat[0].mes, '第0楼开场白');
  // Uncovered floor 7 (玩家第4轮行动) MUST be preserved!
  assert.equal(transientChat[1].mes, '玩家第4轮行动');
  // Tail preserved
  assert.equal(transientChat[transientChat.length - 1].mes, 'AI第16轮回复');

  // Verify zero mutation of is_system on both transient and persisted chat
  for (const msg of persistedChat) {
    assert.equal(msg.is_system, false);
  }
  for (const msg of transientChat) {
    assert.equal(msg.is_system, false);
  }
});

test('executeGenerateInterceptor skips quiet generation and injects prompt before main dispatch', async () => {
  const chat = makeLongChat(14);
  const store = createEmptyChatStore();
  upsertEventCard(store, normalizeEventCard({
    id: 'ev_1_4',
    floorStart: 1,
    floorEnd: 4,
    anchors: buildAnchors(chat, 1, 4),
    date: '明梦二十八年 · 正月初三',
    location: '江淮州·广陵城',
    actors: ['秦雪茶'],
    summary: '在广陵城偶遇秦雪茶。',
  }));
  store.lastSummarizedFloor = 4;

  let injectedPrompt = null;
  const mockContext = {
    setExtensionPrompt(key, text) {
      if (key === 'xy_memory_bridge') injectedPrompt = text;
    },
  };

  const settings = normalizeSettings({ recallMode: 'local', keepRawTurns: 12 });

  // Quiet generation must be skipped
  const quietRes = await executeGenerateInterceptor({
    chat: chat.map(m => ({ ...m })),
    store,
    settings,
    secrets: {},
    type: 'quiet',
    context: mockContext,
  });
  assert.equal(quietRes.skipped, true);
  assert.equal(injectedPrompt, null);

  // Normal generation injects prompt and trims transient copy
  const transient = chat.map(m => ({ ...m }));
  const normalRes = await executeGenerateInterceptor({
    chat: transient,
    store,
    settings,
    secrets: {},
    type: 'normal',
    context: mockContext,
  });
  assert.equal(normalRes.skipped, false);
  assert.ok(injectedPrompt.includes('在广陵城偶遇秦雪茶'));
  assert.equal(normalRes.trimResult.trimmedCount, 4);
  assert.equal(transient[0].mes, '第0楼开场白');

  // Verify per-floor recall snapshot was recorded on latest user floor (index 27) without mutating msg.mes
  assert.equal(store.recallByFloor['27'].count, 1);
  assert.equal(store.recallByFloor['27'].items[0].id, 'ev_1_4');
  assert.equal(chat[27].mes, '玩家第14轮行动');

  // Deleting floor 27 prunes recallByFloor['27'] automatically
  reconcileStoreWithChat(store, chat.slice(0, 20));
  assert.equal(store.recallByFloor['27'], undefined);
});
