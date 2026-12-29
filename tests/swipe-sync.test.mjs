import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildAnchors,
  createEmptyChatStore,
  normalizeEventCard,
  reconcileStoreWithChat,
  upsertEventCard,
} from '../src/storage.js';

function makeChat(count) {
  return Array.from({ length: count }, (_, i) => ({
    is_user: i % 2 === 1,
    swipe_id: 0,
    mes: i === 0 ? '开场白' : `第${i}楼正常剧情内容文本`,
  }));
}

test('reconcileStoreWithChat rolls back invalidated cards on floor deletion and swipe switch', () => {
  const chat = makeChat(11); // floors 0..10
  const store = createEmptyChatStore();

  upsertEventCard(store, normalizeEventCard({
    id: 'ev_1_4',
    floorStart: 1,
    floorEnd: 4,
    anchors: buildAnchors(chat, 1, 4),
    summary: '初到广陵城。',
  }));
  upsertEventCard(store, normalizeEventCard({
    id: 'ev_5_8',
    floorStart: 5,
    floorEnd: 8,
    anchors: buildAnchors(chat, 5, 8),
    summary: '夜探废盐仓。',
  }));
  upsertEventCard(store, normalizeEventCard({
    id: 'ev_9_10',
    floorStart: 9,
    floorEnd: 10,
    anchors: buildAnchors(chat, 9, 10),
    summary: '回城喝茶。',
  }));
  // Manual unanchored archive card should survive branch rewind
  upsertEventCard(store, normalizeEventCard({
    id: 'archive_permanent',
    floorStart: 0,
    floorEnd: 0,
    anchors: {},
    manual: true,
    pinned: true,
    summary: '手动归档的永久核心设定。',
  }));
  store.lastSummarizedFloor = 10;

  // 1. No mutation -> nothing invalidated
  const noop = reconcileStoreWithChat(store, chat);
  assert.equal(noop.invalidatedCount, 0);
  assert.equal(store.lastSummarizedFloor, 10);

  // 2. Player switches swipe on floor 6 -> invalidates ev_5_8 AND downstream ev_9_10, keeps ev_1_4 + manual card
  chat[6] = { ...chat[6], swipe_id: 1, mes: '第6楼重摇后的全新平行分支剧情' };
  const swipeRes = reconcileStoreWithChat(store, chat);
  assert.equal(swipeRes.invalidatedCount, 2);
  assert.equal(swipeRes.divergedFloor, 6);
  assert.equal(store.lastSummarizedFloor, 4);
  assert.deepEqual(store.cards.map(c => c.id), ['ev_1_4', 'archive_permanent']);
  assert.equal(store.trash.length, 2);

  // 3. Player deletes floors down to floor 2 -> invalidates ev_1_4, rolls back lastSummarizedFloor to 0
  const truncatedChat = chat.slice(0, 3);
  const delRes = reconcileStoreWithChat(store, truncatedChat);
  assert.equal(delRes.invalidatedCount, 1);
  assert.equal(store.lastSummarizedFloor, 0);
  assert.deepEqual(store.cards.map(c => c.id), ['archive_permanent']);
  assert.equal(store.trash.length, 3);
});
