/**
 * Deterministic Mingmeng Lunar Calendar + Twelve Shichen parser and distance calculator.
 * Pure local computation (<0.1ms), zero token cost, automatic graceful degradation for generic cards.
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

export const TIME_BUCKETS = Object.freeze([
  { id: 'same_day', label: '今日稍早', phrasing: '可用“今日稍早 / 刚才 / 此前不久”' },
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

  // Handle 廿 (20) and 卅 (30)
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

  // Handle 百/十 positional numerals (up to 999)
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

export function parseShichenIndex(shichenText) {
  if (typeof shichenText !== 'string' || !shichenText.trim()) return null;
  const text = shichenText.trim();
  for (let i = 0; i < SHICHEN_ORDER.length; i += 1) {
    if (text.includes(`${SHICHEN_ORDER[i]}时`) || text === SHICHEN_ORDER[i]) {
      return i;
    }
  }
  const hourMatch = text.match(/\b(\d{1,2})\s*[:：]\s*\d{2}/);
  if (hourMatch) {
    const hour = Number.parseInt(hourMatch[1], 10);
    if (Number.isFinite(hour) && hour >= 0 && hour <= 23) {
      return Math.floor(((hour + 1) % 24) / 2);
    }
  }
  return null;
}

/**
 * Parse a Mingmeng lunar date string + optional shichen string.
 * Examples:
 * - "明梦二十八年 · 正月初一（春节 · 大寒）"
 * - "明梦二十九年·二月十二"
 * - "正月初五" (when fallbackYear is provided)
 */
export function parseMingmengDate(dateText, shichenText = '', fallbackYear = null) {
  if (typeof dateText !== 'string' || !dateText.trim()) return null;
  // Strip parenthetical annotations like （春节 · 大寒） before parsing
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
  const shichenIdx = parseShichenIndex(shichenText) ?? parseShichenIndex(dateText);
  // Lunar calendar approximation: 12 months * 30 days = 360 days/year
  const dayOrdinal = effectiveYear * 360 + (month - 1) * 30 + (day - 1);
  return {
    year: effectiveYear,
    yearExplicit: yearMatch !== null,
    month,
    day,
    shichenIndex: shichenIdx,
    dayOrdinal,
  };
}

/**
 * Compute human-readable time distance and bucket between an event and current MVU clock.
 */
export function computeLunarDistance(eventDateText, eventShichenText, currentDateText, currentShichenText) {
  const current = parseMingmengDate(currentDateText, currentShichenText);
  if (!current) {
    return {
      bucket: 'unknown',
      bucketLabel: BUCKET_MAP.get('unknown').label,
      phrasing: BUCKET_MAP.get('unknown').phrasing,
      diffDays: null,
      diffShichen: null,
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
      diffShichen: null,
      label: '过往旧事',
    };
  }

  // If event had no explicit year and appears after current date in the same year, assume prior year
  let diffDays = current.dayOrdinal - event.dayOrdinal;
  if (!event.yearExplicit && diffDays < -15) {
    diffDays += 360;
  }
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
    diffShichen,
    label,
  };
}
