/**
 * Deterministic Mingmeng Lunar Calendar + Shichen + Exact HH:MM parser and distance calculator.
 * Supports:
 * - New card standard: "<地支>时（HH:MM）", e.g. "辰时（07:35）", "子时（23:45）", "子时（00:15）"
 * - Legacy range format: "辰时（07:00-09:00）" or bare "辰时"
 * - Exact day/hour/minute delta across midnight and cross-year rollovers.
 */

const CN_DIGITS = Object.freeze({
  '零': 0, '〇': 0,
  '一': 1, '二': 2, '两': 2, '三': 3, '四': 4,
  '五': 5, '六': 6, '七': 7, '八': 8, '九': 9,
});

const MONTH_MAP = Object.freeze({
  '正': 1, '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6,
  '七': 7, '八': 8, '九': 9, '十': 10, '十一': 11, '冬': 11, '十二': 12, '腊': 12,
});

const SHICHEN_ORDER = Object.freeze([
  '子', '丑', '寅', '卯', '辰', '巳', '午', '未', '申', '酉', '戌', '亥',
]);

// Midpoint minute-of-day for legacy range-only shichen fallback
const SHICHEN_MIDPOINT_MIN = Object.freeze([
  0, 120, 240, 360, 480, 600, 720, 840, 960, 1080, 1200, 1320,
]);

export const TIME_BUCKETS = Object.freeze([
  { id: 'same_day', label: '今日稍早', phrasing: '可用“刚刚 / 刚才 / 今日稍早 / 此前不久”' },
  { id: 'days', label: '数日前', phrasing: '可用“昨日 / 前几日 / 这几天”，切勿写成“刚才”' },
  { id: 'weeks', label: '前阵子', phrasing: '可用“前阵子 / 十来日前 / 半月前”，切勿写成“昨日或刚才”' },
  { id: 'months', label: '月余前', phrasing: '可用“上个月 / 月余前 / 前些日子”' },
  { id: 'seasons', label: '数月前', phrasing: '可用“数月前 / 几个月前 / 上一季”' },
  { id: 'years', label: '往年旧事', phrasing: '可用“去年 / 往年 / 许久以前”' },
  { id: 'unknown', label: '过往旧事', phrasing: '可用“此前 / 先前 / 曾有一次”' },
]);

const BUCKET_MAP = new Map(TIME_BUCKETS.map(b => [b.id, b]));

export function parseChineseNumber(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) return Number.parseInt(s, 10);

  if (s === '廿' || s === '二十') return 20;
  if (s === '卅' || s === '三十') return 30;
  if (s.startsWith('廿')) {
    const rest = s.slice(1);
    if (!rest) return 20;
    const digit = CN_DIGITS[rest];
    return digit !== undefined ? 20 + digit : null;
  }
  if (s.startsWith('卅')) {
    const rest = s.slice(1);
    if (!rest) return 30;
    const digit = CN_DIGITS[rest];
    return digit !== undefined ? 30 + digit : null;
  }

  let total = 0;
  let current = 0;
  let matched = false;
  for (const ch of s) {
    if (ch === '百') {
      total += (current || 1) * 100;
      current = 0;
      matched = true;
    } else if (ch === '十') {
      total += (current || 1) * 10;
      current = 0;
      matched = true;
    } else if (CN_DIGITS[ch] !== undefined) {
      current = current * 10 + CN_DIGITS[ch];
      matched = true;
    } else {
      return null;
    }
  }
  return matched ? total + current : null;
}

/**
 * Parse time-of-day from "<地支>时（HH:MM）", legacy "<地支>时（HH:MM-HH:MM）", or bare "<地支>时" / "HH:MM".
 * Returns { shichenIndex, minuteOfDay, hasExactMinute }.
 */
export function parseClockTime(shichenText) {
  if (typeof shichenText !== 'string' || !shichenText.trim()) {
    return { shichenIndex: null, minuteOfDay: null, hasExactMinute: false };
  }
  const text = shichenText.trim();

  let shichenIndex = null;
  for (let i = 0; i < SHICHEN_ORDER.length; i += 1) {
    if (text.includes(`${SHICHEN_ORDER[i]}时`) || text === SHICHEN_ORDER[i]) {
      shichenIndex = i;
      break;
    }
  }

  // Legacy range check: e.g. "07:00-09:00" or "07:00~09:00"
  const rangeMatch = text.match(/(\d{1,2})\s*[:：]\s*(\d{2})\s*[-–—~～]\s*(\d{1,2})\s*[:：]\s*(\d{2})/);
  if (rangeMatch) {
    const h1 = Number.parseInt(rangeMatch[1], 10);
    const m1 = Number.parseInt(rangeMatch[2], 10);
    if (Number.isFinite(h1) && h1 >= 0 && h1 <= 23 && Number.isFinite(m1) && m1 >= 0 && m1 <= 59) {
      const derivedIdx = shichenIndex ?? Math.floor(((h1 + 1) % 24) / 2);
      // Use midpoint (+60m) for approximate comparison, but mark hasExactMinute = false
      const mid = (h1 * 60 + m1 + 60) % 1440;
      return { shichenIndex: derivedIdx, minuteOfDay: mid, hasExactMinute: false };
    }
  }

  // New standard single exact time: e.g. "辰时（07:35）", "子时（23:45）", "子时（00:15）"
  const exactMatch = text.match(/(\d{1,2})\s*[:：]\s*(\d{2})/);
  if (exactMatch) {
    const h = Number.parseInt(exactMatch[1], 10);
    const m = Number.parseInt(exactMatch[2], 10);
    if (Number.isFinite(h) && h >= 0 && h <= 23 && Number.isFinite(m) && m >= 0 && m <= 59) {
      const derivedIdx = shichenIndex ?? Math.floor(((h + 1) % 24) / 2);
      return {
        shichenIndex: derivedIdx,
        minuteOfDay: h * 60 + m,
        hasExactMinute: true,
      };
    }
  }

  if (shichenIndex !== null) {
    return {
      shichenIndex,
      minuteOfDay: SHICHEN_MIDPOINT_MIN[shichenIndex],
      hasExactMinute: false,
    };
  }

  return { shichenIndex: null, minuteOfDay: null, hasExactMinute: false };
}

export function parseShichenIndex(shichenText) {
  return parseClockTime(shichenText).shichenIndex;
}

/**
 * Parse a Mingmeng lunar date string + optional shichen/clock string.
 * Examples:
 * - "明梦二十八年 · 正月初一（春节 · 大寒）", "辰时（07:35）"
 * - "明梦二十八年 · 正月初一", "子时（23:45）"
 * - "明梦二十九年·二月十二", "辰时（07:00-09:00）"
 */
export function parseMingmengDate(dateText, shichenText = '', fallbackYear = null) {
  if (typeof dateText !== 'string' || !dateText.trim()) return null;
  const cleaned = dateText.replace(/[（(][^）)]*[）)]/g, ' ').trim();

  let year = fallbackYear;
  const yearMatch = cleaned.match(/(?:明梦)?([一二两三四五六七八九十百零〇\d]+)年/);
  if (yearMatch) {
    const parsedYear = parseChineseNumber(yearMatch[1]);
    if (parsedYear !== null && parsedYear > 0) year = parsedYear;
  }

  let month = null;
  const monthMatch = cleaned.match(/(正|冬|腊|十二|十一|[一二三四五六七八九十]|\d{1,2})月/);
  if (monthMatch) {
    const token = monthMatch[1];
    month = MONTH_MAP[token] ?? (/^\d+$/.test(token) ? Number.parseInt(token, 10) : null);
    if (month !== null && (month < 1 || month > 12)) month = null;
  }

  let day = null;
  if (monthMatch) {
    const afterMonth = cleaned.slice(monthMatch.index + monthMatch[0].length).trim();
    const dayMatch = afterMonth.match(/^(?:初)?([一二两三四五六七八九十廿卅\d]{1,3})(?:日|号)?/);
    if (dayMatch) {
      const parsedDay = parseChineseNumber(dayMatch[1]);
      if (parsedDay !== null && parsedDay >= 1 && parsedDay <= 30) day = parsedDay;
    }
  }

  if (month === null || day === null) return null;
  const effectiveYear = year ?? 28;
  const fromShichen = parseClockTime(shichenText);
  const clock = fromShichen.minuteOfDay !== null ? fromShichen : parseClockTime(dateText);
  const dayOrdinal = effectiveYear * 360 + (month - 1) * 30 + (day - 1);
  const totalMinutes = clock.minuteOfDay !== null ? (dayOrdinal * 1440 + clock.minuteOfDay) : null;

  return {
    year: effectiveYear,
    yearExplicit: yearMatch !== null,
    month,
    day,
    shichenIndex: clock.shichenIndex,
    minuteOfDay: clock.minuteOfDay,
    hasExactMinute: clock.hasExactMinute,
    dayOrdinal,
    totalMinutes,
  };
}

function formatExactMinutesDelta(totalDiffMin) {
  const safeMin = Math.max(0, Math.round(totalDiffMin));
  const days = Math.floor(safeMin / 1440);
  const hours = Math.floor((safeMin % 1440) / 60);
  const mins = safeMin % 60;

  if (safeMin === 0) return '片刻前';
  if (days === 0) {
    if (hours === 0) return `${mins}分钟前`;
    if (mins === 0) return `${hours}小时前`;
    return `${hours}小时${mins}分钟前`;
  }
  if (days <= 20) {
    const parts = [`${days}天`];
    if (hours > 0) parts.push(`${hours}小时`);
    if (mins > 0) parts.push(`${mins}分钟`);
    const core = `${parts.join('')}前`;
    return days >= 12 && days <= 17 ? `约半月前（${core}）` : core;
  }
  if (days <= 89) {
    const months = Math.max(1, Math.round(days / 30));
    const tail = hours > 0 ? `${days}天${hours}小时前` : `${days}天前`;
    return `约${months}个月前（${tail}）`;
  }
  if (days <= 359) {
    const months = Math.max(3, Math.round(days / 30));
    return `约${months}个月前（${days}天前）`;
  }
  const years = Math.max(1, Math.floor(days / 360));
  const remMonths = Math.floor((days % 360) / 30);
  return remMonths > 0 ? `约${years}年${remMonths}个月前` : `约${years}年前`;
}

/**
 * Compute human-readable time distance and bucket between an event and current MVU clock.
 * Automatically computes exact days + hours + minutes when both sides carry HH:MM,
 * and gracefully falls back to shichen / day precision on legacy range saves.
 */
export function computeLunarDistance(eventDateText, eventShichenText, currentDateText, currentShichenText) {
  const current = parseMingmengDate(currentDateText, currentShichenText);
  if (!current) {
    return {
      bucket: 'unknown',
      bucketLabel: BUCKET_MAP.get('unknown').label,
      phrasing: BUCKET_MAP.get('unknown').phrasing,
      diffDays: null,
      diffHours: null,
      diffMinutes: null,
      diffShichen: null,
      hasExactMinute: false,
      label: '过往旧事',
    };
  }

  const event = parseMingmengDate(eventDateText, eventShichenText, current.year);
  if (!event) {
    return {
      bucket: 'unknown',
      bucketLabel: BUCKET_MAP.get('unknown').label,
      phrasing: BUCKET_MAP.get('unknown').phrasing,
      diffDays: null,
      diffHours: null,
      diffMinutes: null,
      diffShichen: null,
      hasExactMinute: false,
      label: '过往旧事',
    };
  }

  let dayDelta = current.dayOrdinal - event.dayOrdinal;
  if (!event.yearExplicit && dayDelta < -15) {
    dayDelta += 360;
  }

  const bothExact = event.hasExactMinute && current.hasExactMinute
    && event.minuteOfDay !== null && current.minuteOfDay !== null;

  if (bothExact) {
    let diffMinutes = dayDelta * 1440 + (current.minuteOfDay - event.minuteOfDay);
    if (diffMinutes < 0) diffMinutes = 0;

    const diffDays = Math.floor(diffMinutes / 1440);
    const diffHours = Math.floor((diffMinutes % 1440) / 60);
    const remMinutes = diffMinutes % 60;
    const diffShichen = Math.floor(diffMinutes / 120);

    let bucket = 'unknown';
    if (diffMinutes < 1440 && dayDelta <= 0) {
      bucket = 'same_day';
    } else if (diffMinutes < 1440 && diffMinutes <= 180) {
      // Midnight wrap within 3 hours (e.g. 子时 23:45 -> next day 子时 00:15 = 30分钟前)
      bucket = 'same_day';
    } else if (diffDays <= 6) {
      bucket = 'days';
    } else if (diffDays <= 20) {
      bucket = 'weeks';
    } else if (diffDays <= 89) {
      bucket = 'months';
    } else if (diffDays <= 359) {
      bucket = 'seasons';
    } else {
      bucket = 'years';
    }

    const meta = BUCKET_MAP.get(bucket);
    return {
      bucket,
      bucketLabel: meta.label,
      phrasing: meta.phrasing,
      diffDays,
      diffHours,
      diffMinutes,
      remMinutes,
      diffShichen,
      hasExactMinute: true,
      label: formatExactMinutesDelta(diffMinutes),
    };
  }

  // Legacy range / shichen-only precision fallback
  let diffDays = dayDelta;
  if (diffDays < 0) diffDays = 0;

  let diffShichen = null;
  if (diffDays === 0 && current.shichenIndex !== null && event.shichenIndex !== null) {
    diffShichen = Math.max(0, current.shichenIndex - event.shichenIndex);
  }

  let bucket = 'unknown';
  let label = '过往旧事';

  if (diffDays === 0) {
    bucket = 'same_day';
    if (diffShichen === null || diffShichen === 0) {
      label = '今日片刻前';
    } else {
      label = `今日稍早（约${diffShichen}个时辰前）`;
    }
  } else if (diffDays <= 6) {
    bucket = 'days';
    label = diffDays === 1 ? '昨日' : `${diffDays}日前`;
  } else if (diffDays <= 20) {
    bucket = 'weeks';
    label = diffDays >= 12 && diffDays <= 17 ? `约半月前（${diffDays}日前）` : `${diffDays}日前`;
  } else if (diffDays <= 89) {
    bucket = 'months';
    const months = Math.max(1, Math.round(diffDays / 30));
    label = months === 1 ? `约1个月前（${diffDays}日前）` : `约${months}个月前（${diffDays}日前）`;
  } else if (diffDays <= 359) {
    bucket = 'seasons';
    const months = Math.max(3, Math.round(diffDays / 30));
    label = `约${months}个月前`;
  } else {
    bucket = 'years';
    const years = Math.max(1, Math.floor(diffDays / 360));
    const remMonths = Math.floor((diffDays % 360) / 30);
    label = remMonths > 0 ? `约${years}年${remMonths}个月前` : `约${years}年前`;
  }

  const meta = BUCKET_MAP.get(bucket);
  return {
    bucket,
    bucketLabel: meta.label,
    phrasing: meta.phrasing,
    diffDays,
    diffHours: diffShichen !== null ? diffShichen * 2 : null,
    diffMinutes: diffShichen !== null ? diffShichen * 120 : null,
    diffShichen,
    hasExactMinute: false,
    label,
  };
}
