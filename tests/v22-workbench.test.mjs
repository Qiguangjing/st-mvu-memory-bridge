import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeSettings } from '../src/constants.js';
import { diagnoseError } from '../src/error-hints.js';
import { callSecondaryLlmText, listTavernConnectionProfiles } from '../src/llm-client.js';
import { formatRecallPrompt, runRecallPipeline } from '../src/recall.js';
import {
  createEmptyChatStore,
  exportMemoryBackup,
  exportSanitizedSettings,
  importMemoryBackup,
  normalizeEventCard,
} from '../src/storage.js';
import { createSummarizerController, previewRebuildAll } from '../src/summarizer.js';

test('diagnoseError translates 401, 429, 502, CORS, timeout, and refusal into plain Chinese hints', () => {
  const h401 = diagnoseError({ status: 401, message: 'HTTP 401 Unauthorized' });
  assert.equal(h401.code, 'HTTP_401');
  assert.ok(h401.steps.length >= 2);

  const h429 = diagnoseError({ status: 429, message: 'HTTP 429 rate limit' });
  assert.equal(h429.code, 'HTTP_429');

  const h502 = diagnoseError({ status: 502, message: 'HTTP 502 Bad Gateway' });
  assert.equal(h502.code, 'HTTP_502');

  const hCors = diagnoseError('Failed to fetch', 'cors_or_network_error');
  assert.equal(hCors.code, 'CORS_OR_NETWORK');
  assert.ok(hCors.steps[0].includes('酒馆连接预设'));

  const hRefusal = diagnoseError('模型拒答', 'model_refusal');
  assert.equal(hRefusal.code, 'MODEL_REFUSAL');
});

test('event cards preserve timeSpan and keyQuotes and format them into recall prompt', () => {
  const card = normalizeEventCard({
    id: 'ev_q1',
    floorStart: 1,
    floorEnd: 3,
    date: '明梦二十八年 · 正月初五',
    timeSpan: '辰时至午后约两时辰',
    location: '江淮州·广陵城·废盐仓',
    actors: ['秦雪茶', '胡三算'],
    keyQuotes: ['秦雪茶：回城请我吃两笼热糖藕，少一颗莲子我都不依。'],
    summary: '夜探废盐仓查出私盐与残页。',
  });

  assert.equal(card.timeSpan, '辰时至午后约两时辰');
  assert.equal(card.keyQuotes.length, 1);

  const prompt = formatRecallPrompt(
    [card],
    { isXiaoyaoCard: true, lunarDate: '明梦二十八年 · 正月初九', shichen: '午时', presentActors: ['秦雪茶'] },
    normalizeSettings({ includeLunarTimeGroups: true })
  );
  assert.ok(prompt.includes('历经辰时至午后约两时辰'));
  assert.ok(prompt.includes('重要原话：秦雪茶：回城请我吃两笼热糖藕'));
});

test('classic mode skips pre-send LLM calls and includes recent cards plus megaSummaries', async () => {
  const store = createEmptyChatStore();
  for (let i = 1; i <= 20; i += 1) {
    store.cards.push(normalizeEventCard({
      id: `ev_${i}`,
      floorStart: i,
      floorEnd: i,
      summary: `事件${i}`,
      pinned: i === 1,
    }));
  }
  store.megaSummaries.push({
    id: 'mega_1',
    floorStart: 1,
    floorEnd: 5,
    dateRange: '正月初一～正月初五',
    summary: '早期在河洛破获假钞案并结识徐墨玉。',
  });

  let fetchCalled = false;
  const res = await runRecallPipeline({
    chat: [{ is_user: true, mes: '继续赶路' }],
    store,
    settings: normalizeSettings({ recallMode: 'classic', classicRecentCount: 6 }),
    secrets: {},
    fetchImpl: async () => { fetchCalled = true; throw new Error('should not call'); },
  });

  assert.equal(fetchCalled, false);
  assert.equal(res.effectiveMode, 'classic');
  assert.equal(res.selected.length, 7); // 1 pinned + 6 recent
  assert.equal(res.megaSummaries.length, 1);

  const prompt = formatRecallPrompt(res.selected, { isXiaoyaoCard: false }, normalizeSettings({ recallMode: 'classic' }), res.megaSummaries);
  assert.ok(prompt.includes('【早期过往大总结】'));
  assert.ok(prompt.includes('早期在河洛破获假钞案'));
});

test('rebuildAllFromScratch ("砍头重填") resets auto cards, preserves pinned cards, and rebuilds sequentially', async () => {
  const chat = [{ is_user: false, swipe_id: 0, mes: '开场白' }];
  for (let t = 1; t <= 4; t += 1) {
    chat.push({ is_user: true, swipe_id: 0, mes: `玩家第${t}轮` });
    chat.push({ is_user: false, swipe_id: 0, mes: `AI第${t}轮剧情回复，经历了约半个时辰。` });
  }

  const settings = normalizeSettings({
    llmBaseUrl: 'https://mock.local/v1',
    llmModel: 'mock-flash',
    summarizeEvery: 2,
  });

  const preview = previewRebuildAll(chat, settings);
  assert.equal(preview.totalAiTurns, 4);
  assert.equal(preview.batches.length, 2);

  const store = createEmptyChatStore();
  store.cards.push(
    normalizeEventCard({ id: 'old_auto', floorStart: 1, floorEnd: 2, summary: '旧自动卡' }),
    normalizeEventCard({ id: 'manual_pin', floorStart: 0, floorEnd: 0, manual: true, pinned: true, summary: '手动永久卡' })
  );
  store.lastSummarizedFloor = 2;

  let batchCall = 0;
  const mockFetch = async () => {
    batchCall += 1;
    return {
      ok: true,
      async json() {
        return {
          choices: [{
            message: {
              content: JSON.stringify({
                events: [{
                  timeSpan: '约半个时辰',
                  keyQuotes: [`人物：第${batchCall}批关键原话`],
                  summary: `重建后的第${batchCall}批事件卡。`,
                  visibility: 'witnessed',
                  knownBy: ['秦雪茶'],
                }],
              }),
            },
          }],
        };
      },
    };
  };

  const controller = createSummarizerController();
  const res = await controller.rebuildAllFromScratch({
    chat,
    store,
    settings,
    secrets: { llmApiKey: 'sk-test' },
    preservePinned: true,
    fetchImpl: mockFetch,
  });

  assert.equal(res.status, 'ok');
  assert.equal(res.completedBatches, 2);
  assert.equal(res.createdCount, 2);
  assert.equal(store.lastSummarizedFloor, 8);
  assert.ok(store.cards.some(c => c.id === 'manual_pin'));
  assert.equal(store.cards.some(c => c.id === 'old_auto'), false);
  assert.equal(store.trash.some(c => c.id === 'old_auto'), true);
  assert.ok(store.cards.some(c => c.timeSpan === '约半个时辰' && c.keyQuotes[0].includes('关键原话')));
});

test('Tavern Connection Manager profile dispatch, retry param, and secret-free backup export/import work', async () => {
  const mockContext = {
    extensionSettings: {
      connectionManager: {
        profiles: [{ id: 'prof_1', name: '中转Flash', api: 'openai', model: 'gemini-2.5-flash' }],
      },
    },
    ConnectionManagerRequestService: {
      async sendRequest(profileId, _messages, maxTokens, _opts, extra) {
        assert.equal(profileId, 'prof_1');
        assert.equal(maxTokens, 2048);
        assert.equal(extra.temperature, 0.35);
        return { content: 'OK_FROM_TAVERN_PROFILE' };
      },
    },
  };

  const profiles = listTavernConnectionProfiles(mockContext);
  assert.equal(profiles.length, 1);
  assert.equal(profiles[0].id, 'prof_1');

  const reply = await callSecondaryLlmText({
    settings: normalizeSettings({
      llmMode: 'tavern_profile',
      tavernProfileId: 'prof_1',
      llmTemperature: 0.35,
      llmMaxTokens: 2048,
    }),
    secrets: {},
    context: mockContext,
    messages: [{ role: 'user', content: 'ping' }],
  });
  assert.equal(reply, 'OK_FROM_TAVERN_PROFILE');

  // Backup export/import + sanitized settings (zero secrets)
  const srcStore = createEmptyChatStore();
  srcStore.cards.push(normalizeEventCard({ id: 'ev_b1', floorStart: 1, floorEnd: 2, summary: '备份测试卡', keyQuotes: ['原话A'] }));
  const backup = exportMemoryBackup(srcStore);
  const dstStore = createEmptyChatStore();
  const imp = importMemoryBackup(dstStore, backup, 'replace');
  assert.equal(imp.ok, true);
  assert.equal(dstStore.cards.length, 1);
  assert.equal(dstStore.cards[0].keyQuotes[0], '原话A');

  const sanitized = exportSanitizedSettings({ ...normalizeSettings({}), llmApiKey: 'sk-leak', presetKeys: { a: 'sk-2' } });
  assert.equal(JSON.stringify(sanitized).includes('sk-leak'), false);
  assert.equal(JSON.stringify(sanitized).includes('sk-2'), false);
});

test('v2.2.1 API defaults match modern thinking-model budgets (temp=1, max_tokens=60000, timeout=300s)', () => {
  const defaults = normalizeSettings({});
  assert.equal(defaults.llmTemperature, 1);
  assert.equal(defaults.llmMaxTokens, 60000);
  assert.equal(defaults.llmTimeoutSec, 300);
  assert.equal(defaults.includeLunarTimeGroups, true);

  // Max clamp allows up to 200000 tokens and 600s timeout
  const high = normalizeSettings({ llmMaxTokens: 150000, llmTimeoutSec: 500, maxSummaryChars: 1000 });
  assert.equal(high.llmMaxTokens, 150000);
  assert.equal(high.llmTimeoutSec, 500);
  assert.equal(high.maxSummaryChars, 1000);

  // Legacy v1 (v2.2.0) persisted defaults (0.2 / 1600 / 90) auto-migrate once to (1 / 60000 / 300)
  const migrated = normalizeSettings({
    llmTemperature: 0.2,
    llmMaxTokens: 1600,
    llmTimeoutSec: 90,
  });
  assert.equal(migrated.settingsSchemaVersion, 2);
  assert.equal(migrated.llmTemperature, 1);
  assert.equal(migrated.llmMaxTokens, 60000);
  assert.equal(migrated.llmTimeoutSec, 300);

  // Custom values or v2-explicit 0.2 are NEVER overwritten
  const customKeep = normalizeSettings({
    settingsSchemaVersion: 2,
    llmTemperature: 0.2,
    llmMaxTokens: 1600,
    llmTimeoutSec: 90,
  });
  assert.equal(customKeep.llmTemperature, 0.2);
  assert.equal(customKeep.llmMaxTokens, 1600);
  assert.equal(customKeep.llmTimeoutSec, 90);
});
