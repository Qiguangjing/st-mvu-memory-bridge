import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeSettings } from '../src/constants.js';
import { createEmptyChatStore } from '../src/storage.js';
import { applyWorldSimProposal, runWorldSim, undoWorldSimHistoryEntry } from '../src/world-sim.js';

const MOCK_SEED = {
  schemaVersion: 1,
  cardId: 'xiaoyao-mvu',
  title: '逍遥·似梦非梦',
  regions: {
    昭明郡: { neighbors: ['河洛郡'], tone: '京畿' },
    河洛郡: { neighbors: ['昭明郡', '江淮州'], tone: '中原' },
    江淮州: { neighbors: ['河洛郡'], tone: '运河' },
  },
  heroines: {
    徐墨玉: { home: '河洛郡', roam: ['河洛郡', '昭明郡'], drive: '暗查假钞' },
  },
  monthlyArcs: { 1: '正月·岁首假钞案' },
};

function makeChatWithMvu() {
  return [
    {
      is_user: false,
      swipe_id: 0,
      mes: '第0楼开场白',
      variables: [{
        stat_data: {
          世界: {
            当前界域: '梦世界',
            农历日期: '明梦二十八年 · 正月初八',
            时辰: '申时',
            当前位置: '江淮州·广陵城·悦来客栈',
            当前战况: '无',
            江湖邸报: ['[明梦二十八年·正月初一·两郡六州] 岁首年集开市。'],
            暗流伏笔: ['旧伏笔A'],
          },
          主要角色: {
            徐墨玉: {
              状态: { 生死: '存活', 在场: false, 所在地: '河洛郡·城南客栈', 身体与神态: '沉静戒备' },
              善意值: 10,
            },
          },
        },
      }],
    },
  ];
}

test('runWorldSim routes to strong worldSimModel override, applies on confirm, emits MESSAGE_UPDATED, and supports one-click undo', async () => {
  const chat = makeChatWithMvu();
  const store = createEmptyChatStore();
  store.worldSim.lastSimLunarDate = '明梦二十八年 · 正月初一';

  let requestedModel = null;
  let requestedAuth = null;
  const mockFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    requestedModel = body.model;
    requestedAuth = init.headers?.Authorization;
    return {
      ok: true,
      async json() {
        return {
          choices: [{
            message: {
              content: JSON.stringify({
                heroines: [
                  { name: '徐墨玉', location: '昭明郡·城南茶楼', mood: '暗中盯梢锦衣暗桩', reason: '顺线索入京' },
                ],
                gazetteEntry: '[明梦二十八年·正月初八·昭明郡] 京畿钱庄暗查流银，坊间风声渐紧。',
                foreshadowEntry: '河洛旧客栈掌柜向人打听过玩家行踪。',
                echoSummary: '徐墨玉潜入昭明郡查探，京畿风声渐紧。',
              }),
            },
          }],
        };
      },
    };
  };

  const settings = normalizeSettings({
    enabled: true,
    worldSimEnabled: true,
    llmMode: 'custom_openai',
    llmBaseUrl: 'https://mock.local/v1',
    llmModel: 'cheap-flash-model',
    worldSimModel: 'strong-pro-model',
    worldSimIntensity: 'normal',
    worldSimApplyMode: 'preview',
  });

  const simRes = await runWorldSim({
    chat,
    store,
    settings,
    secrets: { llmApiKey: 'sk-shared-key' },
    seed: MOCK_SEED,
    fetchImpl: mockFetch,
    force: false,
    sessionRunCount: 0,
  });

  assert.equal(simRes.status, 'ok');
  // Strong model override used while sharing existing endpoint + local key!
  assert.equal(requestedModel, 'strong-pro-model');
  assert.equal(requestedAuth, 'Bearer sk-shared-key');
  assert.equal(simRes.usesStrongOverride, true);
  assert.equal(simRes.proposal.patches.length, 4);

  // Preview mode does NOT mutate MVU before user confirms!
  assert.equal(chat[0].variables[0].stat_data['主要角色']['徐墨玉']['状态']['所在地'], '河洛郡·城南客栈');

  // Now user confirms -> writes MVU and emits MESSAGE_UPDATED
  const emitted = [];
  const mockContext = {
    event_types: { MESSAGE_UPDATED: 'message_updated' },
    eventSource: { async emit(ev, id) { emitted.push({ ev, id }); } },
    async saveChat() {},
  };

  const applyRes = await applyWorldSimProposal({
    proposal: simRes.proposal,
    chat,
    store,
    context: mockContext,
    secrets: { llmApiKey: 'sk-shared-key' },
  });

  assert.equal(applyRes.ok, true);
  assert.equal(applyRes.emittedMessageUpdated, true);
  assert.equal(emitted.length, 1);
  assert.equal(chat[0].variables[0].stat_data['主要角色']['徐墨玉']['状态']['所在地'], '昭明郡·城南茶楼');
  assert.equal(chat[0].variables[0].stat_data['世界']['江湖邸报'].length, 2);
  assert.equal(chat[0].variables[0].stat_data['世界']['暗流伏笔'].length, 2);
  assert.equal(store.worldSim.history.length, 1);
  assert.equal(store.worldSim.lastSimLunarDate, '明梦二十八年 · 正月初八');

  // One-click Undo restores exact previous MVU values & emits MESSAGE_UPDATED again
  const undoRes = await undoWorldSimHistoryEntry({
    entryId: applyRes.entryId,
    chat,
    store,
    context: mockContext,
    secrets: { llmApiKey: 'sk-shared-key' },
  });

  assert.equal(undoRes.ok, true);
  assert.equal(undoRes.emittedMessageUpdated, true);
  assert.equal(emitted.length, 2);
  assert.equal(chat[0].variables[0].stat_data['主要角色']['徐墨玉']['状态']['所在地'], '河洛郡·城南客栈');
  assert.equal(chat[0].variables[0].stat_data['世界']['江湖邸报'].length, 1);
  assert.equal(chat[0].variables[0].stat_data['世界']['暗流伏笔'].length, 1);
  assert.equal(store.worldSim.history[0].undone, true);
});
