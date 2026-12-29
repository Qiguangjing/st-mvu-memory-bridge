import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeSettings } from '../src/constants.js';
import { validateWorldSimProposal } from '../src/world-sim.js';

const MOCK_SEED = {
  schemaVersion: 1,
  cardId: 'xiaoyao-mvu',
  title: '逍遥·似梦非梦',
  regions: {
    昭明郡: { neighbors: ['河洛郡', '江淮州'], tone: '京畿' },
    河洛郡: { neighbors: ['昭明郡', '江淮州'], tone: '中原' },
    江淮州: { neighbors: ['昭明郡', '河洛郡'], tone: '运河' },
  },
  heroines: {},
  monthlyArcs: {},
};

function makeMvu() {
  return {
    isXiaoyaoCard: true,
    realm: '梦世界',
    lunarDate: '明梦二十八年 · 正月初八',
    location: '江淮州·广陵城·悦来客栈',
    statData: {
      世界: {
        当前界域: '梦世界',
        超级帅比系统: '关闭',
        农历日期: '明梦二十八年 · 正月初八',
        当前位置: '江淮州·广陵城·悦来客栈',
        当月事件进度: {
          江湖动态: '年节坊市热闹',
          朝廷动态: '盘查如常',
        },
        江湖邸报: ['旧1', '旧2', '旧3', '旧4', '旧5'],
        暗流伏笔: ['伏笔1', '伏笔2', '伏笔3'],
      },
      玩家: { 银两: 10 },
      主要角色: {
        徐墨玉: { 状态: { 生死: '存活', 在场: false, 所在地: '河洛郡·客栈', 身体与神态: '沉静' }, 善意值: 5 },
        秦雪茶: { 状态: { 生死: '存活', 在场: true, 所在地: '江淮州·广陵城·悦来客栈', 身体与神态: '悠闲' }, 善意值: 20 },
        白曲安: { 状态: { 生死: '已故', 在场: false, 所在地: '江淮州·香伊阁', 身体与神态: '已故' } },
        零时: { 状态: { 生死: '存活', 在场: false, 所在地: '两郡六州', 身体与神态: '潜伏' } },
      },
    },
  };
}

test('validateWorldSimProposal strictly enforces off-screen whitelist, anti-magnet, gazette/foreshadow caps, and anti-spoiler', () => {
  const mvu = makeMvu();
  const raw = {
    玩家: { 银两: 9999 }, // forbidden top-level
    heroines: [
      {
        name: '徐墨玉',
        location: '昭明郡·城西当铺暗巷',
        mood: '警觉暗查假钞印版去向',
        在场: true, // forbidden anti-magnet attempt
        善意值: 100, // forbidden affection attempt
        reason: '顺藤摸瓜入京查案',
      },
      {
        name: '秦雪茶', // present -> must reject!
        location: '河洛郡·茶馆',
        mood: '找糕点',
      },
      {
        name: '白曲安', // dead -> must reject!
        location: '河洛郡·酒楼',
        mood: '巡铺',
      },
      {
        name: '零时', // hard-excluded -> must reject!
        location: '昭明郡·皇城',
        mood: '观戏',
      },
    ],
    gazetteEntry: '[明梦二十八年·正月初八·河洛郡] 河洛钱庄再现成批假银票，官府连夜设卡盘查。',
    foreshadowEntry: '城东废盐仓暗格失窃一事已引起九江帮堂主警觉。',
    monthlyUpdates: {
      jianghu: '正月坊市暗查假钞风声日紧，外地商旅多改道江淮。',
      court: '预计二月开漕沉船时朝廷将派钦差查办。', // future month spoiler -> must block!
    },
    echoSummary: '徐墨玉入昭明郡暗查假钞，河洛官府开始设卡。',
  };

  const res = validateWorldSimProposal(raw, mvu, MOCK_SEED, normalizeSettings({ worldSimIntensity: 'deep' }));

  // Check rejected items caught every single violation
  const reasons = res.rejected.map(r => `${r.field}:${r.reason}`);
  assert.ok(reasons.includes('玩家:forbidden_top_level_field'));
  assert.ok(reasons.includes('heroines.徐墨玉.在场:forbidden_character_field'));
  assert.ok(reasons.includes('heroines.徐墨玉.善意值:forbidden_character_field'));
  assert.ok(reasons.includes('heroines.秦雪茶:character_is_present'));
  assert.ok(reasons.includes('heroines.白曲安:character_not_alive'));
  assert.ok(reasons.includes('heroines.零时:zero_time_excluded'));
  assert.ok(reasons.includes('monthlyUpdates.court:future_month_spoiler_blocked'));

  // Check accepted patches ONLY include safe whitelisted paths
  const acceptedPaths = res.acceptedPatches.map(p => p.path);
  assert.deepEqual(acceptedPaths, [
    '/主要角色/徐墨玉/状态/所在地',
    '/主要角色/徐墨玉/状态/身体与神态',
    '/世界/江湖邸报',
    '/世界/暗流伏笔',
    '/世界/当月事件进度/江湖动态',
  ]);

  // Gazette strictly capped at 5 (oldest dropped), foreshadow strictly capped at 3
  const gazettePatch = res.acceptedPatches.find(p => p.path === '/世界/江湖邸报');
  assert.equal(gazettePatch.newValue.length, 5);
  assert.equal(gazettePatch.newValue[0], '旧2');
  assert.ok(gazettePatch.newValue[4].includes('河洛钱庄再现成批假银票'));

  const foreshadowPatch = res.acceptedPatches.find(p => p.path === '/世界/暗流伏笔');
  assert.equal(foreshadowPatch.newValue.length, 3);
  assert.equal(foreshadowPatch.newValue[0], '伏笔2');
});

test('validateWorldSimProposal rejects hallucinated region outside capsule', () => {
  const mvu = makeMvu();
  const res = validateWorldSimProposal(
    {
      heroines: [
        { name: '徐墨玉', location: '赛博霓虹城·夜总会', mood: '调查' },
      ],
    },
    mvu,
    MOCK_SEED,
    normalizeSettings({ worldSimIntensity: 'normal' })
  );
  assert.ok(res.rejected.some(r => r.field === 'heroines.徐墨玉.location' && r.reason === 'invalid_region_prefix'));
  assert.equal(res.acceptedPatches.some(p => p.path.endsWith('/所在地')), false);
});
