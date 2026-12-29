/**
 * Optional Option-B vector coarse-ranking client (OpenAI-compatible /embeddings + optional /rerank).
 * - Zero npm dependencies, pure ES Module.
 * - API keys come strictly from local-only secrets (never written to chat_metadata).
 * - In-memory vector cache avoids redundant embedding calls and keeps chat JSONL bloat at zero.
 * - Any unconfigured state, timeout, or HTTP error cleanly reports { used: false } for instant local fallback.
 */

import { formatFriendlyNetworkError, normalizeOpenAiEndpoint } from './llm-client.js';
import { quickHash } from './storage.js';

const embeddingCache = new Map(); // cacheKey -> number[]
const MAX_CACHE_ENTRIES = 1200;

export function clearEmbeddingCache() {
  embeddingCache.clear();
}

export function buildCardEmbeddingText(card) {
  return [
    card.realm,
    card.date,
    card.location,
    Array.isArray(card.actors) ? card.actors.join(' ') : '',
    Array.isArray(card.tags) ? card.tags.join(' ') : '',
    card.summary,
  ].filter(Boolean).join(' | ');
}

export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = Number(a[i]) || 0;
    const y = Number(b[i]) || 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

export function isVectorCoarseConfigured(settings) {
  return Boolean(
    settings?.vectorCoarseEnabled
    && settings?.embeddingBaseUrl?.trim()
    && settings?.embeddingModel?.trim()
  );
}

async function fetchWithTimeout(url, options, timeoutMs, externalSignal, fetchImpl) {
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') {
    throw new Error('fetch_unavailable');
  }
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) throw new Error('aborted');
    externalSignal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await doFetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener('abort', onAbort);
  }
}

async function requestEmbeddings({
  baseUrl,
  model,
  apiKey,
  inputs,
  timeoutMs,
  signal,
  fetchImpl,
}) {
  const endpoint = normalizeOpenAiEndpoint(baseUrl, '/embeddings');
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const resp = await fetchWithTimeout(
    endpoint,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ model, input: inputs }),
    },
    timeoutMs,
    signal,
    fetchImpl
  );
  if (!resp.ok) {
    throw new Error(`Embedding HTTP ${resp.status}`);
  }
  const payload = await resp.json();
  const rows = Array.isArray(payload?.data) ? payload.data : [];
  if (rows.length !== inputs.length) {
    throw new Error('Embedding response length mismatch');
  }
  rows.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  return rows.map(r => r.embedding);
}

async function requestRerank({
  baseUrl,
  model,
  apiKey,
  query,
  documents,
  topN,
  timeoutMs,
  signal,
  fetchImpl,
}) {
  const endpoint = normalizeOpenAiEndpoint(baseUrl, '/rerank');
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const resp = await fetchWithTimeout(
    endpoint,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        query,
        documents,
        top_n: topN,
      }),
    },
    timeoutMs,
    signal,
    fetchImpl
  );
  if (!resp.ok) {
    throw new Error(`Rerank HTTP ${resp.status}`);
  }
  const payload = await resp.json();
  const results = Array.isArray(payload?.results) ? payload.results : [];
  if (!results.length) {
    throw new Error('Rerank response empty');
  }
  return results;
}

function setCachedEmbedding(key, vector) {
  if (embeddingCache.size >= MAX_CACHE_ENTRIES) {
    const firstKey = embeddingCache.keys().next().value;
    if (firstKey !== undefined) embeddingCache.delete(firstKey);
  }
  embeddingCache.set(key, vector);
}

/**
 * Run optional vector coarse ranking (Embedding cosine similarity + optional Rerank)
 * over event cards for Stage-1 of 200+ crossfire mode.
 */
export async function rankCardsWithVectorCoarse({
  cards,
  queryText,
  settings,
  secrets,
  topN = 40,
  signal = null,
  fetchImpl = null,
}) {
  if (!isVectorCoarseConfigured(settings)) {
    return { used: false, reason: 'not_configured', ranked: [] };
  }
  if (!Array.isArray(cards) || cards.length === 0 || !String(queryText || '').trim()) {
    return { used: false, reason: 'empty_input', ranked: [] };
  }

  const timeoutMs = (settings.vectorTimeoutSec || 20) * 1000;
  const embModel = settings.embeddingModel.trim();
  const embBase = settings.embeddingBaseUrl.trim();
  const embKey = secrets?.embeddingApiKey || secrets?.llmApiKey || '';

  try {
    // 1. Collect uncached card texts + query text
    const missingItems = [];
    const cardKeys = cards.map(card => {
      const text = buildCardEmbeddingText(card);
      const cacheKey = `${embModel}::${card.id}::${quickHash(text)}`;
      if (!embeddingCache.has(cacheKey)) {
        missingItems.push({ cacheKey, text });
      }
      return { card, cacheKey, text };
    });

    // Embed in modest batches of 32 to avoid provider batch limits
    const BATCH_SIZE = 32;
    for (let i = 0; i < missingItems.length; i += BATCH_SIZE) {
      const slice = missingItems.slice(i, i + BATCH_SIZE);
      const vectors = await requestEmbeddings({
        baseUrl: embBase,
        model: embModel,
        apiKey: embKey,
        inputs: slice.map(item => item.text),
        timeoutMs,
        signal,
        fetchImpl,
      });
      slice.forEach((item, idx) => setCachedEmbedding(item.cacheKey, vectors[idx]));
    }

    const [queryVec] = await requestEmbeddings({
      baseUrl: embBase,
      model: embModel,
      apiKey: embKey,
      inputs: [String(queryText).slice(0, 1500)],
      timeoutMs,
      signal,
      fetchImpl,
    });

    const scored = cardKeys.map(({ card, cacheKey, text }) => ({
      card,
      text,
      score: cosineSimilarity(queryVec, embeddingCache.get(cacheKey)),
    }));
    scored.sort((a, b) => b.score - a.score);

    // 2. Optional Rerank on top pool (up to topN * 2)
    const rerankEnabled = Boolean(settings.rerankBaseUrl?.trim() && settings.rerankModel?.trim());
    let rerankUsed = false;
    let finalList = scored.slice(0, topN);

    if (rerankEnabled && scored.length > 1) {
      const rerankPool = scored.slice(0, Math.min(scored.length, Math.max(topN * 2, 60)));
      try {
        const rerankResults = await requestRerank({
          baseUrl: settings.rerankBaseUrl.trim(),
          model: settings.rerankModel.trim(),
          apiKey: secrets?.rerankApiKey || embKey,
          query: String(queryText).slice(0, 1200),
          documents: rerankPool.map(item => item.text),
          topN: Math.min(topN, rerankPool.length),
          timeoutMs,
          signal,
          fetchImpl,
        });
        const reordered = [];
        for (const item of rerankResults) {
          const idx = item?.index;
          if (Number.isInteger(idx) && rerankPool[idx]) {
            reordered.push({
              card: rerankPool[idx].card,
              score: Number(item.relevance_score ?? item.score ?? 0),
            });
          }
        }
        if (reordered.length > 0) {
          reordered.sort((a, b) => b.score - a.score);
          finalList = reordered.slice(0, topN);
          rerankUsed = true;
        }
      } catch {
        // Rerank failure degrades gracefully to embedding cosine order
      }
    }

    return {
      used: true,
      rerankUsed,
      reason: rerankUsed ? 'embedding_plus_rerank' : 'embedding_only',
      ranked: finalList.map(item => ({ card: item.card, vectorScore: item.score })),
    };
  } catch (error) {
    return {
      used: false,
      rerankUsed: false,
      reason: `vector_error:${formatFriendlyNetworkError(error, '向量服务')}`,
      ranked: [],
    };
  }
}
