import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeSettings } from '../src/constants.js';
import { buildKnowledgeBoundaryNote, formatRecallPrompt } from '../src/recall.js';
import {
  buildAnchors,
  createEmptyChatStore,
  normalizeEventCard,
  reconcileStoreWithChat,
  upsertEventCard,
} from '../src/storage.js';

test('normalizeEventCard upgrades v1.0 legacy cards seamlessly with visibility and knownBy defaults', () => {
  const legacyCard = normalizeEventCard({
    id: 'ev_legacy_1',
    floorStart: 1,
    floorEnd: 2,
    actors: ['秦雪茶', '胡三算'],
    summary: '旧版v1卡片未含visibility与knownBy字段。',
  });

  assert.equal(legacyCard.visibility, 'witnessed');
  assert.deepEqual(legacyCard.knownBy, ['秦雪茶', '胡三算']);
  assert.deepEqual(legacyCard.heardVersions, []);

  const secretCard = normalizeEventCard({
    id: 'ev_secret_1',
    actors: ['秦雪茶'],
    visibility: 'secret',
    knownBy: ['秦雪茶'],
    heardVersions: [
      { actor: '白曲安', date: '明梦二十八年·正月初七', version: '只听茶楼风声说城东盐仓闹了水贼' },
    ],
    summary: '夜探废盐仓暗格取得残页。',
  });

  assert.equal(secretCard.visibility, 'secret');
  assert.deepEqual(secretCard.knownBy, ['秦雪茶']);
  assert.equal(secretCard.heardVersions.length, 1);
});

test('formatRecallPrompt appends anti-mind-reading boundary notes and heardVersions for unaware present actors', () => {
  const mvu = {
    isXiaoyaoCard: true,
    lunarDate: '明梦二十八年 · 正月初十',
    shichen: '午时',
    presentActors: ['秦雪茶', '白曲安', '徐墨玉'],
  };

  const publicCard = normalizeEventCard({
    id: 'ev_pub',
    floorEnd: 2,
    date: '明梦二十八年 · 正月初三',
    actors: ['胡三算'],
    visibility: 'public',
    summary: '河洛假钞案告示张贴全城。',
  });

  const secretCard = normalizeEventCard({
    id: 'ev_sec',
    floorEnd: 4,
    date: '明梦二十八年 · 正月初五',
    actors: ['秦雪茶', '胡三算'],
    visibility: 'secret',
    knownBy: ['秦雪茶', '胡三算'],
    heardVersions: [
      { actor: '白曲安', date: '明梦二十八年·正月初七', version: '只听茶楼风声说盐仓闹了水贼，不知是玩家动的手' },
    ],
    summary: '夜探废盐仓截获私盐与奇门谱线索。',
  });

  assert.equal(buildKnowledgeBoundaryNote(publicCard, mvu), '');

  const prompt = formatRecallPrompt([publicCard, secretCard], mvu, normalizeSettings({ includeLunarTimeGroups: true }));
  assert.ok(prompt.includes('【知情边界：当前在场的 徐墨玉 尚不知晓此事，严禁凭空读心或提前点破】'));
  assert.ok(prompt.includes('【白曲安仅听闻：只听茶楼风声说盐仓闹了水贼，不知是玩家动的手】'));
  // Public card should not trigger unaware note for anyone
  const pubLine = prompt.split('\n').find(l => l.includes('河洛假钞案告示张贴全城'));
  assert.ok(pubLine && !pubLine.includes('知情边界'));
});

test('reconcileStoreWithChat does not falsely invalidate cards when only trailing MVU/status-bar blocks change', () => {
  const chat = [
    { is_user: false, swipe_id: 0, mes: '开场白' },
    { is_user: true, swipe_id: 0, mes: '进店打尖' },
    { is_user: false, swipe_id: 0, mes: '你在悦来客栈点了一壶热茶。\n<UpdateVariable>{"op":"a"}</UpdateVariable>' },
  ];
  const store = createEmptyChatStore();
  upsertEventCard(store, normalizeEventCard({
    id: 'ev_1_2',
    floorStart: 1,
    floorEnd: 2,
    anchors: buildAnchors(chat, 1, 2),
    summary: '悦来客栈喝茶。',
  }));
  store.lastSummarizedFloor = 2;

  // Trailing status bar / MVU block updated while story prose & swipe_id remain identical
  chat[2].mes = '你在悦来客栈点了一壶热茶。\n<StatusPlaceHolderImpl>ok</StatusPlaceHolderImpl><UpdateVariable>{"op":"updated"}</UpdateVariable>';
  const res = reconcileStoreWithChat(store, chat);
  assert.equal(res.invalidatedCount, 0);
  assert.equal(store.cards.length, 1);

  // Genuine prose edit still triggers rollback
  chat[2].mes = '你改为直接出城赶往河洛郡。';
  const res2 = reconcileStoreWithChat(store, chat);
  assert.equal(res2.invalidatedCount, 1);
  assert.equal(store.lastSummarizedFloor, 0);
});
