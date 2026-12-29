import test from 'node:test';
import assert from 'node:assert/strict';

import { formatCompactMvuSummary, readMvuSnapshot } from '../src/mvu-reader.js';

function makeXiaoyaoStatData() {
  return {
    世界: {
      当前界域: '梦世界',
      超级帅比系统: '关闭',
      农历日期: '明梦二十八年 · 正月初五（立春）',
      时辰: '戌时（19:00-21:00）',
      天气: '微雪',
      当前位置: '江淮州·广陵城·悦来客栈',
      当前战况: '无',
      暗流伏笔: ['胡三算记恨寻仇'],
    },
    玩家: {
      姓名: '林清风',
      当前马甲: '无（本尊示人）',
      武力层级: '登堂士',
      银两: 12,
      铜钱: 450,
      体力: 95,
    },
    双界机制: {
      心愿契约: {
        残影遗愿A: { 状态: '进行中', 关联绝学: '未揭晓' },
        旧愿B: { 状态: '已完成', 关联绝学: '惊鸿剑步' },
      },
      亡魂因果谱: {
        有名亡魂: { 疤脸悍匪: { 当前状态: '已化杀戮者' } },
      },
    },
    主要角色: {
      徐墨玉: { 状态: { 在场: false, 所在地: '河洛郡·城南客栈上房' } },
      秦雪茶: { 状态: { 在场: true, 所在地: '江淮州·广陵城·悦来客栈' } },
    },
    群芳百花谱: {
      林糯儿: { 在场: true, 身份与势力: '醉云坊厨娘' },
      白素心: { 在场: false, 身份与势力: '真实世界亡魂（空壳）' },
    },
    履历: {
      已参与事件: {
        岁首假钞案: { 状态: '已完结', 经过与收获: '抓获幕后主使，赏银五十两' },
        糖藕失窃案: { 状态: '进行中', 经过与收获: '线索指向城东废盐仓' },
      },
    },
  };
}

test('readMvuSnapshot extracts all Xiaoyao MVU paths accurately', () => {
  const chat = [
    { is_user: false, swipe_id: 0, mes: '开场' },
    {
      is_user: false,
      swipe_id: 1,
      mes: '正文',
      variables: [
        { stat_data: { 世界: { 当前位置: '旧分支地点' } } },
        { stat_data: makeXiaoyaoStatData() },
      ],
    },
  ];

  const snap = readMvuSnapshot(chat);
  assert.equal(snap.isXiaoyaoCard, true);
  assert.equal(snap.source, 'chat_message');
  assert.equal(snap.realm, '梦世界');
  assert.equal(snap.lunarDate, '明梦二十八年 · 正月初五（立春）');
  assert.equal(snap.shichen, '戌时（19:00-21:00）');
  assert.equal(snap.location, '江淮州·广陵城·悦来客栈');
  assert.equal(snap.region, '江淮州');
  assert.equal(snap.inBattle, false);
  assert.equal(snap.playerName, '林清风');
  assert.deepEqual(snap.presentMainChars, ['秦雪茶']);
  assert.deepEqual(snap.presentHaremChars, ['林糯儿']);
  assert.deepEqual(snap.presentActors, ['秦雪茶', '林糯儿']);
  assert.ok(snap.ghostActors.includes('白素心'));
  assert.ok(snap.ghostActors.includes('疤脸悍匪'));
  assert.equal(snap.activeWishes.length, 1);
  assert.equal(snap.activeWishes[0].title, '残影遗愿A');
  assert.equal(snap.activeForeshadowing.length, 1);
  // Completed wish + completed event detected as archivable
  assert.equal(snap.archivableItems.length, 2);

  const compact = formatCompactMvuSummary(snap);
  assert.ok(compact.includes('秦雪茶'));
  assert.ok(compact.includes('林糯儿'));
});

test('readMvuSnapshot falls back to TavernHelper.getVariables and degrades gracefully on generic cards', () => {
  const helperChat = [{ is_user: false, swipe_id: 0, mes: '无内联变量楼层' }];
  const mockHelper = {
    getVariables: () => ({ stat_data: makeXiaoyaoStatData() }),
  };
  const viaHelper = readMvuSnapshot(helperChat, { tavernHelper: mockHelper });
  assert.equal(viaHelper.isXiaoyaoCard, true);
  assert.equal(viaHelper.source, 'tavern_helper');

  // Non-Xiaoyao generic card
  const genericChat = [
    { is_user: false, mes: 'Welcome to modern coffee shop.' },
    { is_user: true, mes: 'Order a latte.' },
  ];
  const genericSnap = readMvuSnapshot(genericChat);
  assert.equal(genericSnap.isXiaoyaoCard, false);
  assert.deepEqual(genericSnap.presentActors, []);
  assert.equal(genericSnap.inBattle, false);
});
