import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeSettings } from '../src/constants.js';
import { formatRecallPrompt, runRecallPipeline, scoreCardLocal } from '../src/recall.js';
import { clearEmbeddingCache } from '../src/vector-client.js';

function makeMvu(overrides = {}) {
  return {
    isXiaoyaoCard: true,
    realm: '梦世界',
    lunarDate: '明梦二十八年 · 正月二十',
    shichen: '申时（15:00-17:00）',
    location: '江淮州·广陵城·悦来客栈',
    region: '江淮州',
    presentMainChars: ['秦雪茶'],
    presentHaremChars: [],
    presentActors: ['秦雪茶'],
    ghostActors: [],
    activeWishes: [{ title: '寻回断玉', detail: '{}' }],
    activeForeshadowing: ['胡三算暗中记恨'],
    ...overrides,
  };
}

test('scoreCardLocal prioritizes pinned, MVU present actors, location, and openThread accurately', () => {
  const mvu = makeMvu();
  const pinnedCard = {
    id: 'ev_pinned',
    floorEnd: 4,
    realm: '梦世界',
    location: '河洛郡·茶楼',
    actors: ['徐墨玉'],
    tags: [],
    summary: '重要誓言。',
    openThread: false,
    pinned: true,
  };
  const presentActorCard = {
    id: 'ev_qin',
    floorEnd: 10,
    realm: '梦世界',
    location: '江淮州·城东废盐仓',
    actors: ['秦雪茶', '胡三算'],
    tags: ['糖藕', '私盐'],
    summary: '夜探废盐仓截获私盐，答应秦雪茶请吃热糖藕，胡三算记恨逃走。',
    openThread: true,
    pinned: false,
  };
  const unrelatedCard = {
    id: 'ev_other',
    floorEnd: 8,
    realm: '真实世界',
    location: '真实世界·断剑骨坡',
    actors: ['陌生刀客'],
    tags: [],
    summary: '路过荒坡。',
    openThread: false,
    pinned: false,
  };

  const sPinned = scoreCardLocal(pinnedCard, { mvu, recentText: '今天吃点什么', maxFloor: 20 });
  const sQin = scoreCardLocal(presentActorCard, { mvu, recentText: '秦雪茶问起糖藕的事', maxFloor: 20 });
  const sOther = scoreCardLocal(unrelatedCard, { mvu, recentText: '秦雪茶问起糖藕的事', maxFloor: 20 });

  assert.ok(sQin.score > sOther.score + 100, `expected present actor card (${sQin.score}) >> unrelated (${sOther.score})`);
  assert.ok(sPinned.score >= 100, `expected pinned score >= 100, got ${sPinned.score}`);
});

test('formatRecallPrompt honors count-driven mode by default and drops whole cards when optional maxChars fuse is set', () => {
  const mvu = makeMvu();
  const cards = Array.from({ length: 10 }, (_, idx) => ({
    id: `ev_${idx + 1}`,
    floorEnd: idx + 1,
    realm: '梦世界',
    date: `明梦二十八年 · 正月初${Math.min(9, idx + 1)}`,
    shichen: '辰时',
    location: '江淮州·广陵城',
    actors: ['秦雪茶'],
    summary: `第${idx + 1}条完整江湖旧事摘要内容，包含明确的起因经过结果与人物承诺，绝不应被半截截断。`,
    openThread: idx % 2 === 0,
    pinned: idx === 0,
  }));

  // Default recallMaxChars = 0 -> all 10 cards included intact
  const unlimitedSettings = normalizeSettings({ recallMaxChars: 0 });
  const fullText = formatRecallPrompt(cards, mvu, unlimitedSettings);
  for (const card of cards) {
    assert.ok(fullText.includes(card.summary), `missing card ${card.id}`);
  }

  // Optional recallMaxChars = 650 -> drops lowest priority whole cards, never cuts mid-sentence
  const cappedSettings = normalizeSettings({ recallMaxChars: 650 });
  const cappedText = formatRecallPrompt(cards, mvu, cappedSettings);
  assert.ok(cappedText.length <= 650 || cappedText.split('\n').filter(l => l.startsWith('- ')).length === 1);
  const renderedLines = cappedText.split('\n').filter(line => line.startsWith('- '));
  for (const line of renderedLines) {
    assert.ok(line.includes('绝不应被半截截断。'), `line was truncated mid-sentence: ${line}`);
  }
});

test('runRecallPipeline automatically switches to 2-stage Crossfire when card count >= 200 and supports Option-B vector + fallback', async () => {
  clearEmbeddingCache();
  const mvu = makeMvu();
  const cards = Array.from({ length: 210 }, (_, idx) => ({
    id: `ev_${String(idx + 1).padStart(4, '0')}`,
    floorStart: idx + 1,
    floorEnd: idx + 1,
    realm: '梦世界',
    date: '明梦二十八年 · 正月初五',
    location: idx === 50 ? '江淮州·广陵城·悦来客栈' : '云梦州·荒野',
    actors: idx === 50 ? ['秦雪茶'] : ['路人甲'],
    tags: idx === 50 ? ['沉船奇门谱'] : [],
    summary: idx === 50 ? '秦雪茶在悦来客栈交出沉船奇门谱残页。' : `普通赶路记录编号${idx + 1}。`,
    openThread: idx === 50,
    pinned: false,
    createdAt: 1000 + idx,
  }));

  let llmCatalogLineCount = 0;
  const mockFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (String(url).endsWith('/embeddings')) {
      const inputs = body.input;
      return {
        ok: true,
        async json() {
          return {
            data: inputs.map((text, index) => ({
              index,
              embedding: String(text).includes('沉船奇门谱') || String(text).includes('秦雪茶') ? [1, 0] : [0, 1],
            })),
          };
        },
      };
    }
    if (String(url).endsWith('/rerank')) {
      return {
        ok: true,
        async json() {
          const docs = body.documents;
          const hitIdx = docs.findIndex(d => d.includes('沉船奇门谱'));
          return {
            results: [
              ...(hitIdx >= 0 ? [{ index: hitIdx, relevance_score: 0.99 }] : []),
              { index: 0, relevance_score: 0.5 },
            ],
          };
        },
      };
    }
    // Secondary LLM logic pick
    const userMsg = body.messages[1].content;
    llmCatalogLineCount = userMsg.split('\n').filter(l => l.startsWith('ev_')).length;
    return {
      ok: true,
      async json() {
        return {
          choices: [{
            message: {
              content: JSON.stringify({ selectedIds: ['ev_0051'], reason: '命中秦雪茶与沉船奇门谱' }),
            },
          }],
        };
      },
    };
  };

  // Case 1: >= 200 cards with Option-B vector coarse enabled -> Stage 1 compresses 206 candidates to <= 40 before LLM!
  const vecSettings = normalizeSettings({
    recallMode: 'llm_logic',
    crossfireThreshold: 200,
    crossfireTopN: 40,
    vectorCoarseEnabled: true,
    llmBaseUrl: 'https://mock.local/v1',
    llmModel: 'mock-flash',
    embeddingBaseUrl: 'https://mock.local/v1',
    embeddingModel: 'mock-emb',
    rerankBaseUrl: 'https://mock.local/v1',
    rerankModel: 'mock-rerank',
    recallRecentCount: 4,
    recallRelevantCount: 16,
  });

  const res = await runRecallPipeline({
    chat: [{ is_user: true, mes: '问秦雪茶关于沉船奇门谱的事' }],
    store: { cards },
    settings: vecSettings,
    secrets: { llmApiKey: 'sk-test', embeddingApiKey: 'sk-emb', rerankApiKey: 'sk-rr' },
    mvu,
    userInput: '问秦雪茶关于沉船奇门谱的事',
    fetchImpl: mockFetch,
  });

  assert.equal(res.crossfireTriggered, true);
  assert.equal(res.effectiveMode, 'crossfire_vector_llm');
  assert.equal(res.stage1, 'vector_embedding_rerank');
  assert.ok(llmCatalogLineCount <= 40 && llmCatalogLineCount >= 1, `expected compressed catalog <= 40, got ${llmCatalogLineCount}`);
  assert.ok(res.selected.some(c => c.id === 'ev_0051'));

  // Case 2: Secondary LLM fails -> graceful fallback to local scoring without throwing
  const failFetch = async () => { throw new Error('network down'); };
  const fallbackRes = await runRecallPipeline({
    chat: [{ is_user: true, mes: '问秦雪茶关于沉船奇门谱的事' }],
    store: { cards },
    settings: { ...vecSettings, vectorCoarseEnabled: false },
    secrets: { llmApiKey: 'sk-test' },
    mvu,
    userInput: '问秦雪茶关于沉船奇门谱的事',
    fetchImpl: failFetch,
  });

  assert.equal(fallbackRes.effectiveMode, 'local_fallback');
  assert.ok(fallbackRes.fallbackReason.startsWith('llm_recall_error:'));
  assert.ok(fallbackRes.selected.some(c => c.id === 'ev_0051'));
});
