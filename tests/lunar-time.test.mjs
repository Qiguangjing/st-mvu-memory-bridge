import test from 'node:test';
import assert from 'node:assert/strict';

import { computeLunarDistance, parseMingmengDate } from '../src/lunar-time.js';
import { formatRecallPrompt } from '../src/recall.js';
import { normalizeSettings } from '../src/constants.js';

test('parseMingmengDate and computeLunarDistance handle lunar dates, shichen, and year rollover accurately', () => {
  const d1 = parseMingmengDate('明梦二十八年 · 正月初一（春节 · 大寒）', '辰时（07:00-09:00）');
  assert.equal(d1.year, 28);
  assert.equal(d1.month, 1);
  assert.equal(d1.day, 1);
  assert.equal(d1.shichenIndex, 4); // 子0丑1寅2卯3辰4

  // Same day, 3 shichen earlier
  const sameDay = computeLunarDistance('明梦二十八年 · 正月初五', '辰时', '明梦二十八年 · 正月初五', '未时（13:00-15:00）');
  assert.equal(sameDay.bucket, 'same_day');
  assert.equal(sameDay.diffShichen, 3);
  assert.ok(sameDay.label.includes('3个时辰前'));

  // 4 days ago
  const days = computeLunarDistance('明梦二十八年 · 正月初一', '辰时', '明梦二十八年 · 正月初五', '午时');
  assert.equal(days.bucket, 'days');
  assert.equal(days.diffDays, 4);
  assert.equal(days.label, '4日前');

  // 15 days ago (weeks / 半月前)
  const weeks = computeLunarDistance('明梦二十八年 · 正月初五', '', '明梦二十八年 · 正月二十', '');
  assert.equal(weeks.bucket, 'weeks');
  assert.equal(weeks.diffDays, 15);
  assert.ok(weeks.label.includes('半月前'));

  // Cross-year rollover: 明梦二十八年腊月廿八 -> 明梦二十九年正月初三 = 5 days
  const crossYear = computeLunarDistance('明梦二十八年 · 腊月廿八', '', '明梦二十九年 · 正月初三', '');
  assert.equal(crossYear.bucket, 'days');
  assert.equal(crossYear.diffDays, 5);

  // Generic non-lunar date falls back gracefully
  const unknown = computeLunarDistance('某天', '', '', '');
  assert.equal(unknown.bucket, 'unknown');
});

test('formatRecallPrompt groups recalled cards into time-distance sections with phrasing reminder', () => {
  const mvu = {
    isXiaoyaoCard: true,
    lunarDate: '明梦二十八年 · 四月初十（清明）',
    shichen: '申时（15:00-17:00）',
  };
  const cards = [
    { id: 'c1', floorEnd: 10, date: '明梦二十八年 · 四月初十', shichen: '辰时', location: '广陵城', actors: ['秦雪茶'], summary: '早间同吃糖藕。' },
    { id: 'c2', floorEnd: 5, date: '明梦二十八年 · 四月初六', shichen: '午时', location: '盐仓', actors: ['胡三算'], summary: '四日前截获私盐。' },
    { id: 'c3', floorEnd: 1, date: '明梦二十八年 · 正月初一', shichen: '巳时', location: '河洛郡', actors: ['徐墨玉'], summary: '岁首初见徐墨玉。' },
  ];

  const prompt = formatRecallPrompt(cards, mvu, normalizeSettings({ includeLunarTimeGroups: true }));
  assert.ok(prompt.includes('【今日稍早】'));
  assert.ok(prompt.includes('【数日前】'));
  assert.ok(prompt.includes('【数月前】'));
  assert.ok(prompt.includes('切勿将数日前或数月前之事误写为“刚才/昨晚”'));
  assert.ok(prompt.includes('变量瘦身协同'));
});

test('computeLunarDistance calculates exact day/hour/minute deltas for <地支>时（HH:MM） including midnight rollover', () => {
  // Same day, 45 minutes apart
  const shortDelta = computeLunarDistance(
    '明梦二十八年 · 正月初一',
    '辰时（07:35）',
    '明梦二十八年 · 正月初一',
    '辰时（08:20）'
  );
  assert.equal(shortDelta.hasExactMinute, true);
  assert.equal(shortDelta.bucket, 'same_day');
  assert.equal(shortDelta.diffMinutes, 45);
  assert.equal(shortDelta.label, '45分钟前');

  // Midnight wrap: 正月初一 子时（23:45） -> 正月初二 子时（00:15） = 30分钟前
  const midnight = computeLunarDistance(
    '明梦二十八年 · 正月初一',
    '子时（23:45）',
    '明梦二十八年 · 正月初二',
    '子时（00:15）'
  );
  assert.equal(midnight.hasExactMinute, true);
  assert.equal(midnight.bucket, 'same_day');
  assert.equal(midnight.diffDays, 0);
  assert.equal(midnight.diffMinutes, 30);
  assert.equal(midnight.label, '30分钟前');

  // Cross-day with exact hours and minutes: 正月初一 07:35 -> 正月初三 11:50 = 2天4小时15分钟前
  const crossDay = computeLunarDistance(
    '明梦二十八年 · 正月初一',
    '辰时（07:35）',
    '明梦二十八年 · 正月初三',
    '午时（11:50）'
  );
  assert.equal(crossDay.hasExactMinute, true);
  assert.equal(crossDay.bucket, 'days');
  assert.equal(crossDay.diffDays, 2);
  assert.equal(crossDay.diffHours, 4);
  assert.equal(crossDay.remMinutes, 15);
  assert.equal(crossDay.label, '2天4小时15分钟前');

  // Legacy range format still falls back smoothly without exact minute claim
  const legacy = computeLunarDistance(
    '明梦二十八年 · 正月初一',
    '辰时（07:00-09:00）',
    '明梦二十八年 · 正月初一',
    '午时（11:00-13:00）'
  );
  assert.equal(legacy.hasExactMinute, false);
  assert.equal(legacy.bucket, 'same_day');
  assert.equal(legacy.diffShichen, 2);
});
