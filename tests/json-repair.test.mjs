import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeSettings } from '../src/constants.js';
import {
  callSecondaryLlmJson,
  callSecondaryLlmText,
  extractJsonFromLlmOutput,
  fetchAvailableModels,
  testSecondaryLlmConnection,
} from '../src/llm-client.js';
import { createEmptyChatStore } from '../src/storage.js';
import { createSummarizerController } from '../src/summarizer.js';

test('extractJsonFromLlmOutput tolerates <think> blocks, markdown fences, prose wrappers, and trailing commas', () => {
  const noisy = [
    '<think>先分析一下楼层里的因果事件，再输出合法 JSON...</think>',
    '好的，以下是归档结果：',
    '```json',
    '{',
    '  "events": [',
    '    {',
    '      "location": "江淮州·废盐仓",',
    '      "actors": ["秦雪茶",],',
    '      "summary": "夜探盐仓查出私盐。",',
    '      "openThread": true,',
    '    },',
    '  ],',
    '}',
    '```',
  ].join('\n');

  const res = extractJsonFromLlmOutput(noisy);
  assert.equal(res.ok, true);
  assert.equal(res.data.events.length, 1);
  assert.equal(res.data.events[0].actors[0], '秦雪茶');

  // Unclosed <think> followed by JSON
  const unclosedThink = '<think>思考未闭合 {"selectedIds":["ev_001"],"reason":"命中"}';
  const res2 = extractJsonFromLlmOutput(unclosedThink);
  assert.equal(res2.ok, true);
  assert.deepEqual(res2.data.selectedIds, ['ev_001']);

  // Model refusal detected cleanly
  const refusal = extractJsonFromLlmOutput('抱歉，我无法处理该内容。');
  assert.equal(refusal.ok, false);
  assert.equal(refusal.refusal, true);
  assert.equal(refusal.error, 'model_refusal');
});

test('callSecondaryLlmJson retries once on bad JSON and summarizer never advances floor on failure', async () => {
  let calls = 0;
  const retryFetch = async () => {
    calls += 1;
    const content = calls === 1
      ? '不是JSON的废话输出'
      : '{"events":[{"summary":"纠错后成功输出。","actors":["秦雪茶"],"tags":["重试"],"openThread":false}]}';
    return {
      ok: true,
      async json() {
        return { choices: [{ message: { content } }] };
      },
    };
  };

  const settings = normalizeSettings({
    llmBaseUrl: 'https://mock.local/v1',
    llmModel: 'mock-model',
    summarizeEvery: 1,
    deferLatest: 0,
  });

  const ok = await callSecondaryLlmJson({
    settings,
    secrets: { llmApiKey: 'sk-test' },
    messages: [{ role: 'user', content: 'test' }],
    fetchImpl: retryFetch,
    validate: d => Array.isArray(d?.events),
  });
  assert.equal(ok.retried, true);
  assert.equal(calls, 2);

  // Summarizer failure/refusal MUST NOT advance store.lastSummarizedFloor
  const store = createEmptyChatStore();
  const chat = [
    { is_user: false, swipe_id: 0, mes: '开场白' },
    { is_user: true, swipe_id: 0, mes: '进入盐仓' },
    { is_user: false, swipe_id: 0, mes: '在盐仓遭遇伏击并脱身。' },
  ];

  const refusalFetch = async () => ({
    ok: true,
    async json() {
      return { choices: [{ message: { content: 'I am sorry, I cannot fulfill this request.' } }] };
    },
  });

  const controller = createSummarizerController();
  const sumRes = await controller.runIfDue({
    chat,
    store,
    settings,
    secrets: { llmApiKey: 'sk-test' },
    forceIncludeLatest: true,
    fetchImpl: refusalFetch,
  });

  assert.equal(sumRes.status, 'error');
  assert.equal(sumRes.code, 'model_refusal');
  assert.equal(store.lastSummarizedFloor, 0);
  assert.equal(store.cards.length, 0);
});

test('callSecondaryLlmText returns friendly CORS hint on browser Failed to fetch error', async () => {
  const settings = normalizeSettings({
    llmMode: 'custom_openai',
    llmBaseUrl: 'https://no-cors.example/v1',
    llmModel: 'mock-model',
  });
  const corsFailFetch = async () => {
    throw new TypeError('Failed to fetch');
  };

  await assert.rejects(
    () => callSecondaryLlmText({
      settings,
      secrets: { llmApiKey: 'sk-test' },
      messages: [{ role: 'user', content: 'hi' }],
      fetchImpl: corsFailFetch,
    }),
    err => {
      assert.equal(err.code, 'cors_or_network_error');
      assert.ok(err.message.includes('CORS'));
      assert.ok(err.message.includes('沿用酒馆静默连接'));
      return true;
    }
  );
});

test('fetchAvailableModels and testSecondaryLlmConnection parse models and report clear status', async () => {
  const modelsRes = await fetchAvailableModels({
    baseUrl: 'https://relay.example/v1/chat/completions',
    apiKey: 'sk-test',
    fetchImpl: async url => {
      assert.equal(url, 'https://relay.example/v1/models');
      return {
        ok: true,
        async json() {
          return { data: [{ id: 'gemini-2.5-flash' }, { id: 'deepseek-chat' }] };
        },
      };
    },
  });
  assert.equal(modelsRes.ok, true);
  assert.deepEqual(modelsRes.models, ['deepseek-chat', 'gemini-2.5-flash']);

  const pingRes = await testSecondaryLlmConnection({
    settings: normalizeSettings({
      llmMode: 'custom_openai',
      llmBaseUrl: 'https://relay.example/v1',
      llmModel: 'gemini-2.5-flash',
    }),
    secrets: { llmApiKey: 'sk-test' },
    fetchImpl: async () => ({
      ok: true,
      async json() {
        return { choices: [{ message: { content: 'OK' } }] };
      },
    }),
  });
  assert.equal(pingRes.ok, true);
  assert.equal(pingRes.sample, 'OK');
});
