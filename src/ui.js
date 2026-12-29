/**
 * Lightweight, plain-Chinese, XSS-safe 5-page workbench UI for 逍遥忆录 (st-mvu-memory-bridge).
 * - Zero innerHTML interpolation: every node built via document.createElement + textContent.
 * - 5 clear pages: 旧事录 / 召回方式 / 接口连接 / 江湖沙盘 / 防漏更护航.
 * - Clickable mode & intensity cards, collapsible Advanced Options, Fetch Models + Test Connection,
 *   and non-destructive collapsible recall badge inside player chat bubbles.
 */

import { CSS_PREFIX, DEFAULT_PROMPTS } from './constants.js';
import { isSecondaryLlmConfigured } from './llm-client.js';
import { computeLunarDistance } from './lunar-time.js';
import { readMvuSnapshot } from './mvu-reader.js';
import { buildWorldSimPreview, readWorldSimSeed } from './world-sim.js';

const TAB_DEFS = [
  { id: 'cards', label: '旧事录' },
  { id: 'recall', label: '召回方式' },
  { id: 'api', label: '接口连接' },
  { id: 'worldsim', label: '江湖沙盘' },
  { id: 'guard', label: '防漏更' },
];

const LOG_TYPE_LABELS = Object.freeze({
  recall_ok: '✅ 已召回旧事',
  summarize_ok: '✅ 已整理旧事',
  summarize_skip: '⏭️ 暂缓整理',
  summarize_error: '⚠️ 整理失败',
  anchor_rollback: '↩️ 分支自动回退',
  mvu_guard_audit: '🔍 漏更检查',
  mvu_guard_apply: '✅ 已补录变量',
  mvu_guard_undo: '↩️ 已撤销补录',
  mvu_guard_error: '⚠️ 漏更检查失败',
  mvu_archive_slim: '📦 已归档旧履历',
  world_sim_ok: '🌏 沙盘推演完成',
  world_sim_apply: '✅ 已写回沙盘变动',
  world_sim_undo: '↩️ 已撤销沙盘变动',
  world_sim_error: '⚠️ 沙盘推演失败',
  info: 'ℹ️ 提示',
});

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'className') {
      node.className = v;
    } else if (k === 'text') {
      node.textContent = String(v);
    } else if (k.startsWith('on') && typeof v === 'function') {
      node.addEventListener(k.slice(2).toLowerCase(), v);
    } else if (k === 'checked' || k === 'disabled' || k === 'value' || k === 'selected' || k === 'open') {
      node[k] = v;
    } else {
      node.setAttribute(k, String(v));
    }
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child === null || child === undefined || child === false) continue;
    if (typeof child === 'string' || typeof child === 'number') {
      node.appendChild(document.createTextNode(String(child)));
    } else {
      node.appendChild(child);
    }
  }
  return node;
}

function clearNode(node) {
  while (node && node.firstChild) node.removeChild(node.firstChild);
}

function formatTime(ts) {
  if (!Number.isFinite(ts)) return '';
  try {
    const d = new Date(ts);
    const pad = n => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  } catch {
    return '';
  }
}

function normalizeTabId(rawTab) {
  if (rawTab === 'settings') return 'api';
  if (TAB_DEFS.some(t => t.id === rawTab)) return rawTab;
  return null;
}

export function createUiController(api) {
  const uiState = {
    open: false,
    activeTab: 'cards',
    searchQuery: '',
    cardFilter: 'all', // 'all' | 'pinned' | 'open' | 'trash'
    editingCardId: null, // null | '__new__' | card.id
    showArchivePreview: false,
    pendingGuardProposal: null,
    pendingWorldSimProposal: null,
    worldSimPreviewData: null,
    busyBanner: null,
    externalFabHidden: false,
    // API helper states
    fetchedModels: [],
    apiFeedback: null, // { ok, text }
    apiBusy: false,
  };

  let settingsMount = null;
  let rootContainer = null;
  let fabButton = null;
  let drawerEl = null;
  let toastContainer = null;
  let bodyContainer = null;
  let tabButtons = {};

  function isYuxiaRootPresent() {
    if (typeof document === 'undefined') return false;
    return Boolean(document.querySelector('[id^="xy-yuxia-root"]'));
  }

  function isYuxiaMemoryTriggerPresent() {
    if (typeof document === 'undefined') return false;
    return Boolean(document.querySelector('[data-xy-memory-bridge-trigger]'));
  }

  function shouldHideFab() {
    const mode = api.getSettings().floatingButtonMode || 'auto';
    if (mode === 'always_hide') return true;
    if (mode === 'always_show') return false;
    if (mode === 'hide_with_yuxia') return isYuxiaRootPresent() || uiState.externalFabHidden;
    return uiState.externalFabHidden || isYuxiaMemoryTriggerPresent();
  }

  function syncFabVisibility() {
    if (!fabButton) return;
    fabButton.classList.toggle(`${CSS_PREFIX}-hidden`, shouldHideFab());
  }

  function removeAllBubbleRecallBadges() {
    if (typeof document === 'undefined') return;
    document.querySelectorAll(`.${CSS_PREFIX}-bubble-recall`).forEach(node => {
      if (node.parentNode) node.parentNode.removeChild(node);
    });
  }

  /**
   * Non-destructively mount a minimal collapsible recall bar inside each player message bubble
   * without touching msg.mes or requiring any regex rule.
   */
  function syncBubbleRecallBadges() {
    if (typeof document === 'undefined') return;
    const settings = api.getSettings();
    const store = api.getStore();
    if (!settings?.enabled || !settings?.showBubbleRecallBadge) {
      removeAllBubbleRecallBadges();
      return;
    }

    const records = store?.recallByFloor && typeof store.recallByFloor === 'object'
      ? store.recallByFloor
      : {};
    const validFloors = new Set(Object.keys(records));

    document.querySelectorAll(`.${CSS_PREFIX}-bubble-recall`).forEach(node => {
      const floorKey = node.getAttribute('data-xy-floor');
      if (!floorKey || !validFloors.has(floorKey)) {
        if (node.parentNode) node.parentNode.removeChild(node);
      }
    });

    for (const [floorKey, record] of Object.entries(records)) {
      if (!record || typeof record !== 'object') continue;
      const mesEl = document.querySelector(`#chat .mes[mesid="${floorKey}"]`)
        || document.querySelector(`.mes[mesid="${floorKey}"]`);
      if (!mesEl) continue;

      const hostTarget = mesEl.querySelector('.mes_block')
        || mesEl.querySelector('.mes_text')
        || mesEl;
      const existing = mesEl.querySelector(`.${CSS_PREFIX}-bubble-recall[data-xy-floor="${floorKey}"]`);
      const tsStr = String(record.ts || 0);
      if (existing && existing.getAttribute('data-xy-ts') === tsStr) {
        continue;
      }
      if (existing && existing.parentNode) {
        existing.parentNode.removeChild(existing);
      }

      const count = Number.isInteger(record.count) ? record.count : (record.items?.length || 0);
      const summaryLabel = count > 0
        ? `📜 忆录已召回 ${count} 条旧事`
        : '📜 忆录已生效 · 暂无旧事';

      const details = el('details', {
        className: `${CSS_PREFIX}-bubble-recall`,
        'data-xy-floor': floorKey,
        'data-xy-ts': tsStr,
      }, [
        el('summary', { className: `${CSS_PREFIX}-bubble-summary`, text: summaryLabel }),
      ]);

      const listEl = el('div', { className: `${CSS_PREFIX}-bubble-list` });
      if (Array.isArray(record.items) && record.items.length > 0) {
        for (const item of record.items) {
          const metaParts = [
            item.timeLabel && item.timeLabel !== '过往旧事' ? item.timeLabel : '',
            item.date || '',
            item.location || '',
            Array.isArray(item.actors) && item.actors.length ? item.actors.join('、') : '',
          ].filter(Boolean);
          listEl.appendChild(
            el('div', { className: `${CSS_PREFIX}-bubble-item` }, [
              metaParts.length ? el('div', { className: `${CSS_PREFIX}-bubble-item-meta`, text: metaParts.join(' · ') }) : null,
              el('div', { className: `${CSS_PREFIX}-bubble-item-text`, text: item.summary || '' }),
              item.boundaryNote ? el('div', { className: `${CSS_PREFIX}-bubble-item-note`, text: item.boundaryNote }) : null,
            ])
          );
        }
      } else {
        listEl.appendChild(el('div', { className: `${CSS_PREFIX}-bubble-item-meta`, text: '当前对话还没有归档的旧事。' }));
      }

      details.appendChild(listEl);
      hostTarget.appendChild(details);
    }
  }

  function mount() {
    if (typeof document === 'undefined') return;
    unmount();

    const hostSettings = document.getElementById('extensions_settings2')
      || document.getElementById('extensions_settings');
    if (hostSettings) {
      settingsMount = el('div', { id: `${CSS_PREFIX}-settings-block`, className: `${CSS_PREFIX}-st-block` });
      hostSettings.appendChild(settingsMount);
      renderHostSettingsBlock();
    }

    rootContainer = el('div', { id: `${CSS_PREFIX}-root`, className: `${CSS_PREFIX}-root` });
    toastContainer = el('div', { className: `${CSS_PREFIX}-toast-stack` });

    fabButton = el('button', {
      type: 'button',
      className: `${CSS_PREFIX}-fab`,
      title: '打开逍遥忆录',
      onClick: () => toggleDrawer(),
    }, ['忆录']);

    drawerEl = el('aside', {
      className: `${CSS_PREFIX}-drawer ${CSS_PREFIX}-hidden`,
      role: 'dialog',
      'aria-label': '逍遥忆录面板',
    });

    const header = el('div', { className: `${CSS_PREFIX}-header` }, [
      el('div', { className: `${CSS_PREFIX}-title-wrap` }, [
        el('strong', { className: `${CSS_PREFIX}-title`, text: '逍遥忆录' }),
        el('span', { className: `${CSS_PREFIX}-subtitle`, text: '长剧情记忆 · 江湖流转 · 防漏更' }),
      ]),
      el('button', {
        type: 'button',
        className: `${CSS_PREFIX}-icon-btn`,
        title: '关闭面板',
        onClick: () => toggleDrawer(false),
      }, ['✕']),
    ]);

    const tabBar = el('nav', { className: `${CSS_PREFIX}-tabs` }, TAB_DEFS.map(t => makeTabBtn(t.id, t.label)));
    bodyContainer = el('div', { className: `${CSS_PREFIX}-body` });

    drawerEl.appendChild(header);
    drawerEl.appendChild(tabBar);
    drawerEl.appendChild(bodyContainer);

    rootContainer.appendChild(toastContainer);
    rootContainer.appendChild(fabButton);
    rootContainer.appendChild(drawerEl);
    document.body.appendChild(rootContainer);

    syncFabVisibility();
    syncBubbleRecallBadges();
    renderToastStack();
  }

  function makeTabBtn(tabId, label) {
    const btn = el('button', {
      type: 'button',
      className: `${CSS_PREFIX}-tab`,
      onClick: () => {
        uiState.activeTab = tabId;
        renderDrawer();
      },
    }, [label]);
    tabButtons[tabId] = btn;
    return btn;
  }

  function unmount() {
    removeAllBubbleRecallBadges();
    if (settingsMount && settingsMount.parentNode) {
      settingsMount.parentNode.removeChild(settingsMount);
    }
    if (rootContainer && rootContainer.parentNode) {
      rootContainer.parentNode.removeChild(rootContainer);
    }
    settingsMount = null;
    rootContainer = null;
    fabButton = null;
    drawerEl = null;
    toastContainer = null;
    bodyContainer = null;
    tabButtons = {};
  }

  function toggleDrawer(forceState, targetTab = null) {
    const normalized = normalizeTabId(targetTab);
    if (normalized) uiState.activeTab = normalized;
    uiState.open = typeof forceState === 'boolean' ? forceState : !uiState.open;
    if (drawerEl) {
      drawerEl.classList.toggle(`${CSS_PREFIX}-hidden`, !uiState.open);
    }
    if (uiState.open) renderDrawer();
  }

  function setExternalFabHidden(hidden) {
    uiState.externalFabHidden = Boolean(hidden);
    syncFabVisibility();
  }

  function setBusyBanner(banner) {
    uiState.busyBanner = banner;
    renderToastStack();
  }

  function setPendingGuardProposal(proposal) {
    uiState.pendingGuardProposal = proposal;
    renderToastStack();
    if (uiState.open && uiState.activeTab === 'guard') renderDrawer();
  }

  function setPendingWorldSimProposal(proposal) {
    uiState.pendingWorldSimProposal = proposal;
    renderToastStack();
    if (uiState.open && uiState.activeTab === 'worldsim') renderDrawer();
  }

  function refresh() {
    renderHostSettingsBlock();
    syncFabVisibility();
    syncBubbleRecallBadges();
    renderToastStack();
    if (uiState.open) renderDrawer();
  }

  function renderHostSettingsBlock() {
    if (!settingsMount) return;
    clearNode(settingsMount);
    const settings = api.getSettings();
    const store = api.getStore();

    settingsMount.appendChild(
      el('div', { className: `${CSS_PREFIX}-st-header` }, [
        el('span', { className: `${CSS_PREFIX}-st-title`, text: '逍遥忆录（记忆与江湖助手）' }),
        el('span', {
          className: `${CSS_PREFIX}-badge`,
          text: settings.enabled ? `运行中 · ${store.cards.length} 条旧事` : '已暂停',
        }),
      ])
    );

    settingsMount.appendChild(
      el('div', { className: `${CSS_PREFIX}-st-row` }, [
        el('label', { className: `${CSS_PREFIX}-check-label` }, [
          el('input', {
            type: 'checkbox',
            checked: settings.enabled,
            onChange: e => {
              api.updateSettings({ enabled: e.target.checked });
              refresh();
            },
          }),
          ' 开启逍遥忆录',
        ]),
        el('button', {
          type: 'button',
          className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-primary`,
          onClick: () => toggleDrawer(true),
        }, ['打开主面板']),
      ])
    );
  }

  function renderToastStack() {
    if (!toastContainer) return;
    clearNode(toastContainer);

    if (uiState.busyBanner) {
      const children = [el('span', { text: uiState.busyBanner.text })];
      if (uiState.busyBanner.canCancel) {
        children.push(
          el('button', {
            type: 'button',
            className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs`,
            onClick: () => api.abortActiveWork(),
          }, ['停止'])
        );
      }
      toastContainer.appendChild(el('div', { className: `${CSS_PREFIX}-toast` }, children));
    }

    if (uiState.pendingGuardProposal?.patches?.length) {
      const count = uiState.pendingGuardProposal.patches.length;
      toastContainer.appendChild(
        el('div', { className: `${CSS_PREFIX}-toast ${CSS_PREFIX}-toast-warn` }, [
          el('span', { text: `发现本楼疑似漏改 ${count} 处数值` }),
          el('button', {
            type: 'button',
            className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs ${CSS_PREFIX}-btn-primary`,
            onClick: () => toggleDrawer(true, 'guard'),
          }, ['去核对']),
        ])
      );
    }

    if (uiState.pendingWorldSimProposal?.patches?.length) {
      const count = uiState.pendingWorldSimProposal.patches.length;
      toastContainer.appendChild(
        el('div', { className: `${CSS_PREFIX}-toast` }, [
          el('span', { text: `江湖沙盘有 ${count} 处新动向待确认` }),
          el('button', {
            type: 'button',
            className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs ${CSS_PREFIX}-btn-primary`,
            onClick: () => toggleDrawer(true, 'worldsim'),
          }, ['看预览']),
        ])
      );
    }
  }

  function renderDrawer() {
    if (!bodyContainer) return;
    for (const [id, btn] of Object.entries(tabButtons)) {
      btn.classList.toggle(`${CSS_PREFIX}-tab-active`, uiState.activeTab === id);
    }
    clearNode(bodyContainer);

    if (uiState.activeTab === 'cards') renderCardsPage(bodyContainer);
    else if (uiState.activeTab === 'recall') renderRecallPage(bodyContainer);
    else if (uiState.activeTab === 'api') renderApiPage(bodyContainer);
    else if (uiState.activeTab === 'worldsim') renderWorldSimPage(bodyContainer);
    else renderGuardPage(bodyContainer);
  }

  function makePageIntro(title, desc) {
    return el('div', { className: `${CSS_PREFIX}-page-intro` }, [
      el('div', { className: `${CSS_PREFIX}-page-intro-title`, text: title }),
      el('div', { className: `${CSS_PREFIX}-muted`, text: desc }),
    ]);
  }

  function makeField(label, inputEl, hint = '') {
    return el('div', { className: `${CSS_PREFIX}-field` }, [
      el('label', { className: `${CSS_PREFIX}-field-label`, text: label }),
      inputEl,
      hint ? el('div', { className: `${CSS_PREFIX}-field-hint`, text: hint }) : null,
    ]);
  }

  function makeCheckRow(checked, label, hint, onChange) {
    return el('div', { className: `${CSS_PREFIX}-check-block` }, [
      el('label', { className: `${CSS_PREFIX}-check-label` }, [
        el('input', { type: 'checkbox', checked, onChange }),
        ` ${label}`,
      ]),
      hint ? el('div', { className: `${CSS_PREFIX}-check-hint`, text: hint }) : null,
    ]);
  }

  // =========================================================================
  // Page 1: 旧事录（首页总览 + 过往事件卡管理）
  // =========================================================================
  function renderCardsPage(container) {
    const store = api.getStore();
    const settings = api.getSettings();
    const secrets = api.getSecrets();
    const chat = api.getChat();
    const mvu = readMvuSnapshot(chat, { tavernHelper: api.getTavernHelper() });
    const apiReady = isSecondaryLlmConfigured(settings, secrets);
    const totalFloors = Math.max(0, chat.length - 1);

    // 3-column dashboard stats
    const apiCard = el('button', {
      type: 'button',
      className: `${CSS_PREFIX}-stat-card ${CSS_PREFIX}-stat-clickable`,
      title: '点击去配置接口',
      onClick: () => {
        uiState.activeTab = 'api';
        renderDrawer();
      },
    }, [
      el('div', { className: `${CSS_PREFIX}-stat-val`, text: apiReady ? (settings.llmMode === 'st_quiet' ? '借用酒馆' : '已配置') : '未配置' }),
      el('div', { className: `${CSS_PREFIX}-stat-label`, text: apiReady ? '副接口状态' : '点此去填接口 →' }),
    ]);

    container.appendChild(
      el('div', { className: `${CSS_PREFIX}-stat-grid` }, [
        el('div', { className: `${CSS_PREFIX}-stat-card` }, [
          el('div', { className: `${CSS_PREFIX}-stat-val`, text: `${store.cards.length} 条` }),
          el('div', { className: `${CSS_PREFIX}-stat-label`, text: '已记旧事' }),
        ]),
        el('div', { className: `${CSS_PREFIX}-stat-card` }, [
          el('div', { className: `${CSS_PREFIX}-stat-val`, text: `${store.lastSummarizedFloor} / ${totalFloors}` }),
          el('div', { className: `${CSS_PREFIX}-stat-label`, text: '已整理楼层' }),
        ]),
        apiCard,
      ])
    );

    // Current story context strip
    container.appendChild(
      el('div', { className: `${CSS_PREFIX}-card-box` }, [
        el('div', { className: `${CSS_PREFIX}-status-line` }, [
          el('strong', { text: mvu.isXiaoyaoCard ? '已自动连上《逍遥》角色卡' : '普通角色卡模式' }),
          el('span', { className: `${CSS_PREFIX}-badge`, text: settings.enabled ? '运行中' : '已暂停' }),
        ]),
        el('div', {
          className: `${CSS_PREFIX}-muted`,
          text: mvu.isXiaoyaoCard
            ? `${mvu.lunarDate || '未记日'} ${mvu.shichen || ''} ｜ ${mvu.location || '未明确位置'} ｜ 在场：${mvu.presentActors.join('、') || '暂无'}`
            : '会自动把过往剧情整理成旧事卡片，聊得再长也不忘。',
        }),
        el('div', { className: `${CSS_PREFIX}-toolbar` }, [
          el('button', {
            type: 'button',
            className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-primary`,
            onClick: async () => {
              await api.triggerManualSummarize();
              refresh();
            },
          }, ['现在整理一次']),
          el('button', {
            type: 'button',
            className: `${CSS_PREFIX}-btn`,
            onClick: () => {
              uiState.editingCardId = '__new__';
              renderDrawer();
            },
          }, ['+ 手动记一条']),
          mvu.isXiaoyaoCard ? el('button', {
            type: 'button',
            className: `${CSS_PREFIX}-btn`,
            onClick: () => {
              uiState.showArchivePreview = !uiState.showArchivePreview;
              renderDrawer();
            },
          }, ['清理已完结履历']) : null,
        ]),
      ])
    );

    if (uiState.showArchivePreview) renderArchivePreviewBox(container, mvu);
    if (uiState.editingCardId) renderCardEditor(container, store, mvu);

    // Search + Filter
    container.appendChild(
      el('input', {
        type: 'search',
        className: `${CSS_PREFIX}-input`,
        placeholder: '搜人物、地点或发生过的事…',
        value: uiState.searchQuery,
        onInput: e => {
          uiState.searchQuery = e.target.value;
          renderDrawer();
        },
      })
    );

    container.appendChild(
      el('div', { className: `${CSS_PREFIX}-filter-row` }, [
        makeFilterChip('all', `全部 (${store.cards.length})`),
        makeFilterChip('pinned', `永久记住 (${store.cards.filter(c => c.pinned).length})`),
        makeFilterChip('open', `还没了结 (${store.cards.filter(c => c.openThread).length})`),
        makeFilterChip('trash', `回收站 (${store.trash.length})`),
      ])
    );

    if (uiState.cardFilter === 'trash') {
      renderTrashList(container, store);
      return;
    }

    const q = uiState.searchQuery.trim().toLowerCase();
    const filtered = [...store.cards]
      .filter(card => {
        if (uiState.cardFilter === 'pinned' && !card.pinned) return false;
        if (uiState.cardFilter === 'open' && !card.openThread) return false;
        if (!q) return true;
        const hay = `${card.summary} ${card.location} ${card.date} ${(card.actors || []).join(' ')} ${(card.tags || []).join(' ')}`.toLowerCase();
        return hay.includes(q);
      })
      .sort((a, b) => (b.floorEnd || 0) - (a.floorEnd || 0));

    if (filtered.length === 0) {
      container.appendChild(
        el('div', {
          className: `${CSS_PREFIX}-empty`,
          text: store.cards.length === 0
            ? '还没有记录旧事。聊满几轮后会自动整理，也可以点上面的「现在整理一次」。'
            : '没有找到符合条件的旧事。',
        })
      );
      return;
    }

    const list = el('div', { className: `${CSS_PREFIX}-card-list` });
    for (const card of filtered) {
      const dist = computeLunarDistance(card.date, card.shichen, mvu.lunarDate, mvu.shichen);
      const vis = card.visibility || 'witnessed';
      const knownList = Array.isArray(card.knownBy) ? card.knownBy : (card.actors || []);
      const visLabel = vis === 'public'
        ? '公开'
        : vis === 'secret'
          ? `私密${knownList.length ? ` · 仅${knownList.join('、')}知情` : ''}`
          : `在场知情${knownList.length ? ` · ${knownList.join('、')}` : ''}`;
      const visClass = vis === 'secret'
        ? `${CSS_PREFIX}-tag ${CSS_PREFIX}-tag-secret`
        : vis === 'public'
          ? `${CSS_PREFIX}-tag ${CSS_PREFIX}-tag-public`
          : `${CSS_PREFIX}-tag ${CSS_PREFIX}-tag-witnessed`;

      list.appendChild(
        el('div', { className: `${CSS_PREFIX}-event-card ${card.pinned ? `${CSS_PREFIX}-pinned` : ''}` }, [
          el('div', { className: `${CSS_PREFIX}-event-head` }, [
            el('span', {
              className: `${CSS_PREFIX}-badge`,
              text: dist.label !== '过往旧事' ? dist.label : `第 ${card.floorStart}-${card.floorEnd} 楼`,
            }),
            el('span', {
              className: `${CSS_PREFIX}-event-meta`,
              text: [card.date, card.location].filter(Boolean).join(' · ') || '未标地点',
            }),
          ]),
          el('div', { className: `${CSS_PREFIX}-event-summary`, text: card.summary }),
          el('div', { className: `${CSS_PREFIX}-event-tags` }, [
            el('span', { className: visClass, text: visLabel }),
            ...(card.actors || []).map(a => el('span', { className: `${CSS_PREFIX}-tag ${CSS_PREFIX}-tag-actor`, text: a })),
            ...(card.tags || []).map(t => el('span', { className: `${CSS_PREFIX}-tag`, text: `#${t}` })),
            card.openThread ? el('span', { className: `${CSS_PREFIX}-tag ${CSS_PREFIX}-tag-open`, text: '待续' }) : null,
          ]),
          el('div', { className: `${CSS_PREFIX}-event-actions` }, [
            el('button', {
              type: 'button',
              className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs`,
              onClick: () => {
                api.togglePinCard(card.id);
                refresh();
              },
            }, [card.pinned ? '取消置顶' : '永久记住']),
            el('button', {
              type: 'button',
              className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs`,
              onClick: () => {
                uiState.editingCardId = card.id;
                renderDrawer();
              },
            }, ['修改']),
            el('button', {
              type: 'button',
              className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs ${CSS_PREFIX}-btn-danger`,
              onClick: () => {
                api.deleteCard(card.id);
                refresh();
              },
            }, ['删除']),
          ]),
        ])
      );
    }
    container.appendChild(list);
  }

  function makeFilterChip(id, label) {
    return el('button', {
      type: 'button',
      className: `${CSS_PREFIX}-chip ${uiState.cardFilter === id ? `${CSS_PREFIX}-chip-active` : ''}`,
      onClick: () => {
        uiState.cardFilter = id;
        renderDrawer();
      },
    }, [label]);
  }

  function renderArchivePreviewBox(container, mvu) {
    const items = mvu.archivableItems || [];
    const box = el('div', { className: `${CSS_PREFIX}-card-box` });
    box.appendChild(el('strong', { text: '把已完结的历史转存到旧事录（帮角色卡瘦身）' }));
    if (items.length === 0) {
      box.appendChild(el('div', { className: `${CSS_PREFIX}-muted`, text: '目前没有已经完结的旧履历或旧心愿需要清理。' }));
      container.appendChild(box);
      return;
    }

    const selectedPaths = new Set(items.map(i => i.path));
    for (const item of items) {
      box.appendChild(
        el('label', { className: `${CSS_PREFIX}-check-label` }, [
          el('input', {
            type: 'checkbox',
            checked: true,
            onChange: e => {
              if (e.target.checked) selectedPaths.add(item.path);
              else selectedPaths.delete(item.path);
            },
          }),
          ` [${item.category}] ${item.key}（${item.status}）`,
        ])
      );
    }

    box.appendChild(
      el('div', { className: `${CSS_PREFIX}-toolbar` }, [
        el('button', {
          type: 'button',
          className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-primary ${CSS_PREFIX}-btn-xs`,
          onClick: async () => {
            await api.archiveMvuHistory(items.filter(i => selectedPaths.has(i.path)));
            uiState.showArchivePreview = false;
            refresh();
          },
        }, ['确认转存并清理']),
        el('button', {
          type: 'button',
          className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs`,
          onClick: () => {
            uiState.showArchivePreview = false;
            renderDrawer();
          },
        }, ['取消']),
      ])
    );
    container.appendChild(box);
  }

  function renderCardEditor(container, store, mvu) {
    const existing = uiState.editingCardId === '__new__'
      ? null
      : store.cards.find(c => c.id === uiState.editingCardId);

    const draft = {
      realm: existing?.realm ?? mvu.realm ?? '梦世界',
      date: existing?.date ?? mvu.lunarDate ?? '',
      shichen: existing?.shichen ?? mvu.shichen ?? '',
      location: existing?.location ?? mvu.location ?? '',
      actors: (existing?.actors || []).join('，'),
      tags: (existing?.tags || []).join('，'),
      visibility: existing?.visibility || 'witnessed',
      knownBy: (Array.isArray(existing?.knownBy) ? existing.knownBy : (existing?.actors || [])).join('，'),
      summary: existing?.summary ?? '',
      openThread: Boolean(existing?.openThread),
      pinned: Boolean(existing?.pinned),
    };

    container.appendChild(
      el('div', { className: `${CSS_PREFIX}-card-box` }, [
        el('strong', { text: existing ? '修改这条旧事' : '手动记一条旧事' }),
        el('div', { className: `${CSS_PREFIX}-grid-2` }, [
          makeField('日期', el('input', { className: `${CSS_PREFIX}-input`, value: draft.date, onInput: e => { draft.date = e.target.value; } })),
          makeField('地点', el('input', { className: `${CSS_PREFIX}-input`, value: draft.location, onInput: e => { draft.location = e.target.value; } })),
        ]),
        makeField('涉及人物（逗号分隔）', el('input', { className: `${CSS_PREFIX}-input`, value: draft.actors, onInput: e => { draft.actors = e.target.value; } })),
        makeField('谁知道这件事（防止其他在场角色读心）', el('select', {
          className: `${CSS_PREFIX}-select`,
          onChange: e => { draft.visibility = e.target.value; },
        }, [
          el('option', { value: 'public', selected: draft.visibility === 'public', text: '公开事件（江湖人都能听说）' }),
          el('option', { value: 'witnessed', selected: draft.visibility === 'witnessed', text: '当时在场的人才知道' }),
          el('option', { value: 'secret', selected: draft.visibility === 'secret', text: '私密事件（严格保密，外人不知）' }),
        ])),
        makeField('知情人物名单（逗号分隔）', el('input', { className: `${CSS_PREFIX}-input`, value: draft.knownBy, onInput: e => { draft.knownBy = e.target.value; } })),
        makeField('发生了什么', el('textarea', { className: `${CSS_PREFIX}-textarea`, rows: 3, value: draft.summary, onInput: e => { draft.summary = e.target.value; } })),
        el('div', { className: `${CSS_PREFIX}-toolbar` }, [
          el('label', { className: `${CSS_PREFIX}-check-label` }, [
            el('input', { type: 'checkbox', checked: draft.openThread, onChange: e => { draft.openThread = e.target.checked; } }),
            ' 这件事还没了结（优先提醒）',
          ]),
          el('label', { className: `${CSS_PREFIX}-check-label` }, [
            el('input', { type: 'checkbox', checked: draft.pinned, onChange: e => { draft.pinned = e.target.checked; } }),
            ' 永久记住（每轮优先带上）',
          ]),
        ]),
        el('div', { className: `${CSS_PREFIX}-toolbar` }, [
          el('button', {
            type: 'button',
            className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-primary ${CSS_PREFIX}-btn-xs`,
            onClick: () => {
              if (!draft.summary.trim()) return;
              const splitList = s => s.split(/[,，、\s]+/).map(x => x.trim()).filter(Boolean);
              api.saveManualCard(existing?.id || null, {
                realm: draft.realm.trim(),
                date: draft.date.trim(),
                shichen: draft.shichen.trim(),
                location: draft.location.trim(),
                actors: splitList(draft.actors),
                visibility: draft.visibility,
                knownBy: splitList(draft.knownBy),
                tags: splitList(draft.tags),
                summary: draft.summary.trim(),
                openThread: draft.openThread,
                pinned: draft.pinned,
              });
              uiState.editingCardId = null;
              refresh();
            },
          }, ['保存']),
          el('button', {
            type: 'button',
            className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs`,
            onClick: () => {
              uiState.editingCardId = null;
              renderDrawer();
            },
          }, ['取消']),
        ]),
      ])
    );
  }

  function renderTrashList(container, store) {
    if (store.trash.length === 0) {
      container.appendChild(el('div', { className: `${CSS_PREFIX}-empty`, text: '回收站是空的。你删楼或重摇后失效的旧事会暂存在这里。' }));
      return;
    }
    container.appendChild(
      el('div', { className: `${CSS_PREFIX}-toolbar` }, [
        el('button', {
          type: 'button',
          className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-danger ${CSS_PREFIX}-btn-xs`,
          onClick: () => {
            api.clearTrash();
            refresh();
          },
        }, ['清空回收站']),
      ])
    );
    const list = el('div', { className: `${CSS_PREFIX}-card-list` });
    for (const item of store.trash) {
      list.appendChild(
        el('div', { className: `${CSS_PREFIX}-event-card` }, [
          el('div', { className: `${CSS_PREFIX}-muted`, text: `第 ${item.floorStart}-${item.floorEnd} 楼（已随删楼/重摇移出）` }),
          el('div', { className: `${CSS_PREFIX}-event-summary`, text: item.summary }),
          el('div', { className: `${CSS_PREFIX}-event-actions` }, [
            el('button', {
              type: 'button',
              className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs`,
              onClick: () => {
                api.restoreTrash(item.id);
                refresh();
              },
            }, ['恢复这条旧事']),
          ]),
        ])
      );
    }
    container.appendChild(list);
  }

  // =========================================================================
  // Page 2: 召回方式（大卡片模式选择 + 常用4项 + 折叠高级设置）
  // =========================================================================
  function renderRecallPage(container) {
    const settings = api.getSettings();
    const saveNumber = key => e => api.updateSettings({ [key]: Number(e.target.value) });
    const saveCheck = key => e => {
      api.updateSettings({ [key]: e.target.checked });
      refresh();
    };

    container.appendChild(makePageIntro(
      '挑选旧事的方式',
      '每次发消息前，插件会自动把相关的旧事悄悄带给主模型，让你聊几百楼也不失忆。'
    ));

    // Mode choice cards (clear pros/cons, click to select)
    const makeModeCard = ({ id, title, tag, summary, pros, note }) => {
      const selected = settings.recallMode === id;
      return el('button', {
        type: 'button',
        className: `${CSS_PREFIX}-choice-card ${selected ? `${CSS_PREFIX}-choice-active` : ''}`,
        onClick: () => {
          api.updateSettings({ recallMode: id });
          refresh();
        },
      }, [
        el('div', { className: `${CSS_PREFIX}-status-line` }, [
          el('strong', { text: title }),
          el('span', { className: `${CSS_PREFIX}-badge`, text: selected ? '当前使用' : tag }),
        ]),
        el('div', { className: `${CSS_PREFIX}-choice-desc`, text: summary }),
        el('div', { className: `${CSS_PREFIX}-choice-meta`, text: `优点：${pros}` }),
        el('div', { className: `${CSS_PREFIX}-choice-meta`, text: `注意：${note}` }),
      ]);
    };

    container.appendChild(
      el('div', { className: `${CSS_PREFIX}-choice-stack` }, [
        makeModeCard({
          id: 'llm_logic',
          title: '🧠 副脑智能召回（推荐）',
          tag: '最精准',
          summary: '发消息前让副模型看一遍旧事目录，专挑真正有因果关系的回忆带给主模型；超过 200 条时自动切两步加速。',
          pros: '最懂前因后果和隐藏伏笔；未填副接口时自动退回本地模式不报错。',
          note: '发消息前会多等 1～2 秒，消耗极少量副接口额度。',
        }),
        makeModeCard({
          id: 'local',
          title: '⚡ 本地极速召回',
          tag: '零等待',
          summary: '纯本地按当前在场人物、地点、标签和置顶权重挑出旧事。',
          pros: '零延迟、不花一分额外接口钱，开箱就能用。',
          note: '没有直接出现人名或关键词的隐晦伏笔，不如副脑挑得准。',
        }),
      ])
    );

    // Everyday 4 settings
    container.appendChild(
      el('section', { className: `${CSS_PREFIX}-card-box` }, [
        el('strong', { text: '常用设置' }),
        el('div', { className: `${CSS_PREFIX}-grid-2` }, [
          makeField('每聊几轮自动记一次', el('input', { type: 'number', className: `${CSS_PREFIX}-input`, value: settings.summarizeEvery, onChange: saveNumber('summarizeEvery') }), '默认 3 轮（1～20 可调）'),
          makeField('每次最多带回几条相关旧事', el('input', { type: 'number', className: `${CSS_PREFIX}-input`, value: settings.recallRelevantCount, onChange: saveNumber('recallRelevantCount') }), '加上最近 4 条共约 20 条'),
          makeField('保留最近几轮完整聊天', el('input', { type: 'number', className: `${CSS_PREFIX}-input`, value: settings.keepRawTurns, onChange: saveNumber('keepRawTurns') }), '太早且已记卡的楼层自动省掉'),
          makeField('单条旧事字数上限', el('input', { type: 'number', className: `${CSS_PREFIX}-input`, value: settings.maxSummaryChars, onChange: saveNumber('maxSummaryChars') }), '默认 220 字（120～400）'),
        ]),
        makeCheckRow(
          settings.windowTrimEnabled,
          '开启省上下文模式（自动略去已整理的陈年旧楼）',
          '只省发给模型的上下文，绝对不会删除或隐藏你的原聊天记录。',
          saveCheck('windowTrimEnabled')
        ),
        makeCheckRow(
          settings.showBubbleRecallBadge,
          '在我的聊天气泡里显示「📜 忆录已召回 N 条旧事」',
          '一眼确认插件已生效，点开可看本轮召回详情；不改原消息，不用配正则。',
          saveCheck('showBubbleRecallBadge')
        ),
        makeCheckRow(
          settings.includeLunarTimeGroups,
          '按明梦农历自动标出“几天前 / 上个月”',
          '防止模型把好几天前发生的事写成“刚才”。',
          saveCheck('includeLunarTimeGroups')
        ),
      ])
    );

    // Collapsible Advanced Settings (hidden by default so beginners aren't overwhelmed)
    const advDetails = el('details', { className: `${CSS_PREFIX}-details` }, [
      el('summary', { className: `${CSS_PREFIX}-details-summary`, text: '⚙️ 进阶设置（一般不用改）' }),
    ]);

    const advBody = el('div', { className: `${CSS_PREFIX}-details-body` }, [
      el('div', { className: `${CSS_PREFIX}-grid-2` }, [
        makeField('必带最近几条旧事 (0-20)', el('input', { type: 'number', className: `${CSS_PREFIX}-input`, value: settings.recallRecentCount, onChange: saveNumber('recallRecentCount') })),
        makeField('最新几轮先不记 (防重摇)', el('input', { type: 'number', className: `${CSS_PREFIX}-input`, value: settings.deferLatest, onChange: saveNumber('deferLatest') })),
        ...(settings.recallMode === 'llm_logic' ? [
          makeField('超过几条旧事开启两步加速', el('input', { type: 'number', className: `${CSS_PREFIX}-input`, value: settings.crossfireThreshold, onChange: saveNumber('crossfireThreshold') })),
          makeField('第一步粗筛保留条数', el('input', { type: 'number', className: `${CSS_PREFIX}-input`, value: settings.crossfireTopN, onChange: saveNumber('crossfireTopN') })),
        ] : []),
      ]),
      makeField('旧事总字数上限（填 0 表示不限字数，按条数完整带回）', el('input', { type: 'number', className: `${CSS_PREFIX}-input`, value: settings.recallMaxChars, onChange: saveNumber('recallMaxChars') })),
      makeCheckRow(
        settings.includeMvuSlimHint,
        '提醒主模型不要把长篇旧事重复写进角色卡变量',
        '让高楼层角色卡保持轻快。',
        saveCheck('includeMvuSlimHint')
      ),
      makeField('右下角「忆录」浮球怎么显示', el('select', {
        className: `${CSS_PREFIX}-select`,
        onChange: e => {
          api.updateSettings({ floatingButtonMode: e.target.value });
          syncFabVisibility();
        },
      }, [
        el('option', { value: 'auto', selected: settings.floatingButtonMode === 'auto', text: '自动（玉匣接入入口后自动收起本浮球）' }),
        el('option', { value: 'hide_with_yuxia', selected: settings.floatingButtonMode === 'hide_with_yuxia', text: '检测到逍遥玉匣就隐藏本浮球' }),
        el('option', { value: 'always_show', selected: settings.floatingButtonMode === 'always_show', text: '一直显示右下角浮球' }),
        el('option', { value: 'always_hide', selected: settings.floatingButtonMode === 'always_hide', text: '一直隐藏（只从玉匣或扩展设置打开）' }),
      ])),
    ]);

    // Nested collapsible custom prompts inside Advanced
    const promptDetails = el('details', { className: `${CSS_PREFIX}-details` }, [
      el('summary', { className: `${CSS_PREFIX}-details-summary`, text: '📝 自定义副模型提示词（留空用默认）' }),
    ]);
    const promptBody = el('div', { className: `${CSS_PREFIX}-details-body` });
    for (const [key, label] of [
      ['summarize', '整理旧事提示词'],
      ['recall', '挑选旧事提示词'],
      ['mvuGuard', '防漏更检查提示词'],
      ['worldSim', '江湖沙盘提示词'],
    ]) {
      promptBody.appendChild(
        el('div', { className: `${CSS_PREFIX}-field` }, [
          el('div', { className: `${CSS_PREFIX}-status-line` }, [
            el('label', { className: `${CSS_PREFIX}-field-label`, text: label }),
            el('button', {
              type: 'button',
              className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs`,
              onClick: () => {
                api.updateSettings({ customPrompts: { ...api.getSettings().customPrompts, [key]: '' } });
                renderDrawer();
              },
            }, ['恢复默认']),
          ]),
          el('textarea', {
            className: `${CSS_PREFIX}-textarea`,
            rows: 3,
            placeholder: DEFAULT_PROMPTS[key],
            value: settings.customPrompts?.[key] || '',
            onChange: e => {
              api.updateSettings({ customPrompts: { ...api.getSettings().customPrompts, [key]: e.target.value } });
            },
          }),
        ])
      );
    }
    promptDetails.appendChild(promptBody);
    advBody.appendChild(promptDetails);
    advDetails.appendChild(advBody);
    container.appendChild(advDetails);
  }

  // =========================================================================
  // Page 3: 接口连接（独立配置 + 一键拉取模型 + 测试连接 + 折叠向量接口）
  // =========================================================================
  function renderApiPage(container) {
    const settings = api.getSettings();
    const secrets = api.getSecrets();
    const saveText = key => e => api.updateSettings({ [key]: e.target.value });
    const saveCheck = key => e => {
      api.updateSettings({ [key]: e.target.checked });
      refresh();
    };

    container.appendChild(makePageIntro(
      '副模型接口连接',
      '后台整理旧事、挑回忆和查漏更都会走这里，不拖慢主模型。密钥只存在你当前浏览器里，不会写进聊天存档。'
    ));

    // Connection mode cards
    const makeConnBtn = (modeId, title, desc) => el('button', {
      type: 'button',
      className: `${CSS_PREFIX}-choice-card ${settings.llmMode === modeId ? `${CSS_PREFIX}-choice-active` : ''}`,
      onClick: () => {
        api.updateSettings({ llmMode: modeId });
        uiState.apiFeedback = null;
        refresh();
      },
    }, [
      el('div', { className: `${CSS_PREFIX}-status-line` }, [
        el('strong', { text: title }),
        settings.llmMode === modeId ? el('span', { className: `${CSS_PREFIX}-badge`, text: '当前使用' }) : null,
      ]),
      el('div', { className: `${CSS_PREFIX}-choice-desc`, text: desc }),
    ]);

    container.appendChild(
      el('div', { className: `${CSS_PREFIX}-grid-2` }, [
        makeConnBtn('custom_openai', '独立副接口（推荐）', '填一个便宜快的中转站，前台后台各跑各的不互卡。'),
        makeConnBtn('st_quiet', '借用酒馆当前模型', '懒得配中转站或遇到跨域限制时用，零配置直接跑。'),
      ])
    );

    const apiBox = el('section', { className: `${CSS_PREFIX}-card-box` });
    if (settings.llmMode === 'custom_openai') {
      apiBox.appendChild(
        makeField('接口网址（支持 OpenAI 兼容格式）', el('input', {
          type: 'url',
          className: `${CSS_PREFIX}-input`,
          placeholder: '例如 https://api.openai.com/v1',
          value: settings.llmBaseUrl,
          onChange: saveText('llmBaseUrl'),
        }))
      );
      apiBox.appendChild(
        makeField('API 密钥（仅存在本机浏览器，不进存档）', el('input', {
          type: 'password',
          className: `${CSS_PREFIX}-input`,
          placeholder: 'sk-...',
          value: secrets.llmApiKey,
          onChange: e => api.updateSecrets({ llmApiKey: e.target.value }),
        }))
      );
      apiBox.appendChild(
        makeField('模型名称（可点下方按钮自动拉取，也可手填）', el('input', {
          type: 'text',
          className: `${CSS_PREFIX}-input`,
          placeholder: '例如 gemini-2.5-flash / deepseek-chat',
          value: settings.llmModel,
          onChange: saveText('llmModel'),
        }))
      );

      // Show fetched model picker dropdown when models are loaded
      if (uiState.fetchedModels.length > 0) {
        apiBox.appendChild(
          makeField(`已拉取到 ${uiState.fetchedModels.length} 个模型（点选即可填入）`, el('select', {
            className: `${CSS_PREFIX}-select`,
            onChange: e => {
              if (e.target.value) {
                api.updateSettings({ llmModel: e.target.value });
                renderDrawer();
              }
            },
          }, [
            el('option', { value: '', text: '— 请选择模型 —' }),
            ...uiState.fetchedModels.map(m => el('option', { value: m, selected: settings.llmModel === m, text: m })),
          ]))
        );
      }

      apiBox.appendChild(
        el('div', { className: `${CSS_PREFIX}-toolbar` }, [
          el('button', {
            type: 'button',
            className: `${CSS_PREFIX}-btn`,
            disabled: uiState.apiBusy,
            onClick: async () => {
              uiState.apiBusy = true;
              uiState.apiFeedback = { ok: true, text: '正在拉取模型列表…' };
              renderDrawer();
              const res = await api.fetchModels();
              uiState.apiBusy = false;
              if (res.ok) {
                uiState.fetchedModels = res.models;
                uiState.apiFeedback = { ok: true, text: `✅ 成功拉取 ${res.models.length} 个模型，请从上方下拉框点选。` };
              } else {
                uiState.apiFeedback = { ok: false, text: `❌ ${res.error}` };
              }
              renderDrawer();
            },
          }, ['拉取模型列表']),
          el('button', {
            type: 'button',
            className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-primary`,
            disabled: uiState.apiBusy,
            onClick: async () => {
              uiState.apiBusy = true;
              uiState.apiFeedback = { ok: true, text: '正在测试连接…' };
              renderDrawer();
              const res = await api.testConnection();
              uiState.apiBusy = false;
              uiState.apiFeedback = res.ok
                ? { ok: true, text: `✅ 连接成功！（耗时 ${res.elapsedMs}ms，回复：${res.sample}）` }
                : { ok: false, text: `❌ ${res.error}` };
              renderDrawer();
            },
          }, ['测试连接']),
        ])
      );
    } else {
      apiBox.appendChild(
        el('div', {
          className: `${CSS_PREFIX}-muted`,
          text: '当前将直接借用你酒馆正在连接的模型在后台静默运行，不需要额外填网址和密钥。',
        })
      );
      apiBox.appendChild(
        el('div', { className: `${CSS_PREFIX}-toolbar` }, [
          el('button', {
            type: 'button',
            className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-primary`,
            disabled: uiState.apiBusy,
            onClick: async () => {
              uiState.apiBusy = true;
              uiState.apiFeedback = { ok: true, text: '正在测试酒馆静默连接…' };
              renderDrawer();
              const res = await api.testConnection();
              uiState.apiBusy = false;
              uiState.apiFeedback = res.ok
                ? { ok: true, text: `✅ 酒馆静默连接正常（耗时 ${res.elapsedMs}ms）` }
                : { ok: false, text: `❌ ${res.error}` };
              renderDrawer();
            },
          }, ['测试连接']),
        ])
      );
    }

    if (uiState.apiFeedback) {
      apiBox.appendChild(
        el('div', {
          className: `${CSS_PREFIX}-feedback ${uiState.apiFeedback.ok ? `${CSS_PREFIX}-feedback-ok` : `${CSS_PREFIX}-feedback-err`}`,
          text: uiState.apiFeedback.text,
        })
      );
    }
    container.appendChild(apiBox);

    // Collapsible optional Vector API (Option B)
    const vecDetails = el('details', { className: `${CSS_PREFIX}-details` }, [
      el('summary', {
        className: `${CSS_PREFIX}-details-summary`,
        text: `🔎 可选：长剧情向量加速（不填也能正常用${settings.vectorCoarseEnabled ? ' · 已开启' : ''}）`,
      }),
    ]);
    vecDetails.appendChild(
      el('div', { className: `${CSS_PREFIX}-details-body` }, [
        el('div', { className: `${CSS_PREFIX}-muted`, text: '当旧事超过 200 条时，填了向量接口能按语义搜得更准；不填或出错时会自动用本地快速筛选，完全不卡聊天。' }),
        makeCheckRow(settings.vectorCoarseEnabled, '启用向量语义粗筛（Embedding / Rerank）', '', saveCheck('vectorCoarseEnabled')),
        makeField('Embedding 网址', el('input', { type: 'url', className: `${CSS_PREFIX}-input`, placeholder: '留空则不用', value: settings.embeddingBaseUrl, onChange: saveText('embeddingBaseUrl') })),
        makeField('Embedding 模型名', el('input', { type: 'text', className: `${CSS_PREFIX}-input`, placeholder: '例如 bge-m3 / text-embedding-3-small', value: settings.embeddingModel, onChange: saveText('embeddingModel') })),
        makeField('Embedding 密钥（留空默认共用上面的副接口密钥）', el('input', { type: 'password', className: `${CSS_PREFIX}-input`, value: secrets.embeddingApiKey, onChange: e => api.updateSecrets({ embeddingApiKey: e.target.value }) })),
        makeField('可选 Rerank 网址', el('input', { type: 'url', className: `${CSS_PREFIX}-input`, placeholder: '可留空', value: settings.rerankBaseUrl, onChange: saveText('rerankBaseUrl') })),
        makeField('可选 Rerank 模型名', el('input', { type: 'text', className: `${CSS_PREFIX}-input`, placeholder: '例如 bge-reranker-v2-m3', value: settings.rerankModel, onChange: saveText('rerankModel') })),
        makeField('Rerank 密钥（仅存在本机）', el('input', { type: 'password', className: `${CSS_PREFIX}-input`, value: secrets.rerankApiKey, onChange: e => api.updateSecrets({ rerankApiKey: e.target.value }) })),
      ])
    );
    container.appendChild(vecDetails);
  }

  // =========================================================================
  // Page 4: 江湖沙盘（后台镜头外流转）
  // =========================================================================
  function renderWorldSimPage(container) {
    const settings = api.getSettings();
    const store = api.getStore();
    const chat = api.getChat();
    const mvu = readMvuSnapshot(chat, { tavernHelper: api.getTavernHelper() });
    const seed = readWorldSimSeed();
    const ws = store.worldSim || { lastSimLunarDate: '', lastSimFloor: 0, history: [] };
    const sessionRuns = api.getSessionWorldSimRuns ? api.getSessionWorldSimRuns() : 0;
    const dist = ws.lastSimLunarDate && mvu.lunarDate
      ? computeLunarDistance(ws.lastSimLunarDate, '', mvu.lunarDate, '')
      : { diffDays: null };

    container.appendChild(makePageIntro(
      '后台活江湖沙盘',
      '时间跨过几天或从真实世界醒来时，自动推演镜头外其他红颜去哪了、江湖又传出什么新风声（不会把人硬拉进你屋里）。'
    ));

    container.appendChild(
      el('section', { className: `${CSS_PREFIX}-card-box` }, [
        el('div', { className: `${CSS_PREFIX}-status-line` }, [
          el('strong', { text: seed ? `✅ 已连上《${seed.title || '逍遥·似梦非梦'}》世界设定` : '普通卡模式（可手写简要背景）' }),
          el('span', { className: `${CSS_PREFIX}-badge`, text: `本次已推演 ${sessionRuns} / ${settings.worldSimMaxRunsPerSession}` }),
        ]),
        el('div', {
          className: `${CSS_PREFIX}-muted`,
          text: `上次推演：${ws.lastSimLunarDate || '还没有'} ｜ 距今：${dist.diffDays !== null ? `${dist.diffDays} 天` : '—'} ｜ 当前：${mvu.lunarDate || '未记日'}`,
        }),
        makeCheckRow(
          settings.worldSimEnabled,
          '开启后台江湖自动流转',
          '默认关闭，建议先点下面「免费看一眼」确认无误后再开。',
          e => {
            api.updateSettings({ worldSimEnabled: e.target.checked });
            refresh();
          }
        ),
      ])
    );

    // Intensity 3-card selector
    const makeIntensityCard = (id, title, desc) => el('button', {
      type: 'button',
      className: `${CSS_PREFIX}-choice-card ${CSS_PREFIX}-choice-compact ${settings.worldSimIntensity === id ? `${CSS_PREFIX}-choice-active` : ''}`,
      onClick: () => {
        api.updateSettings({ worldSimIntensity: id });
        refresh();
      },
    }, [
      el('strong', { text: title }),
      el('div', { className: `${CSS_PREFIX}-muted`, text: desc }),
    ]);

    container.appendChild(
      el('div', { className: `${CSS_PREFIX}-grid-3` }, [
        makeIntensityCard('light', '轻量省流', '1-2位女主 + 邸报'),
        makeIntensityCard('normal', '常规推荐', '2-3位女主 + 邸报伏笔'),
        makeIntensityCard('deep', '深度全动', '全镜头外女主 + 月度动态'),
      ])
    );

    const saveText = key => e => api.updateSettings({ [key]: e.target.value });
    const saveNumber = key => e => api.updateSettings({ [key]: Number(e.target.value) });

    const simForm = el('section', { className: `${CSS_PREFIX}-card-box` }, [
      el('div', { className: `${CSS_PREFIX}-grid-2` }, [
        makeField('变动怎么生效', el('select', {
          className: `${CSS_PREFIX}-select`,
          onChange: saveText('worldSimApplyMode'),
        }, [
          el('option', { value: 'preview', selected: settings.worldSimApplyMode === 'preview', text: '先看变动对照表，点头再改（推荐）' }),
          el('option', { value: 'auto', selected: settings.worldSimApplyMode === 'auto', text: '自动更新（随时可一键撤销）' }),
        ])),
        makeField('每过几天自动推一次', el('input', { type: 'number', className: `${CSS_PREFIX}-input`, value: settings.worldSimTriggerDays, onChange: saveNumber('worldSimTriggerDays') })),
      ]),
      makeCheckRow(
        settings.worldSimTriggerOnRealmReturn,
        '从真实世界醒回梦世界时自动推一次',
        '',
        e => {
          api.updateSettings({ worldSimTriggerOnRealmReturn: e.target.checked });
          refresh();
        }
      ),
      makeField('我想遇到的风声或避雷（选填）', el('textarea', {
        className: `${CSS_PREFIX}-textarea`,
        rows: 2,
        placeholder: '比如：想打听铺面招租或沉船奇门谱的消息，避开强迫虐恋……（只埋风声，不会替你行动）',
        value: settings.worldSimExpectations,
        onChange: saveText('worldSimExpectations'),
      })),
      makeField('沙盘专用强模型（选填，留空就用日常副模型）', el('input', {
        type: 'text',
        className: `${CSS_PREFIX}-input`,
        placeholder: '例如 gemini-2.5-pro（共用同一副接口网址和密钥）',
        value: settings.worldSimModel,
        onChange: saveText('worldSimModel'),
      })),
    ]);

    if (!seed) {
      simForm.appendChild(
        makeField('自定义世界背景（选填，普通卡手写）', el('textarea', {
          className: `${CSS_PREFIX}-textarea`,
          rows: 3,
          placeholder: '简写主要地点、势力和镜头外人物的日常目标…',
          value: settings.customWorldFramework,
          onChange: saveText('customWorldFramework'),
        }))
      );
    }

    simForm.appendChild(
      el('div', { className: `${CSS_PREFIX}-toolbar` }, [
        el('button', {
          type: 'button',
          className: `${CSS_PREFIX}-btn`,
          onClick: () => {
            uiState.worldSimPreviewData = buildWorldSimPreview({
              chat,
              store,
              settings: api.getSettings(),
              mvu,
              seed,
              tavernHelper: api.getTavernHelper(),
            });
            renderDrawer();
          },
        }, ['免费看一眼（0 消耗）']),
        el('button', {
          type: 'button',
          className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-primary`,
          onClick: async () => {
            await api.triggerManualWorldSim();
            refresh();
          },
        }, ['立即推演一次']),
      ])
    );
    container.appendChild(simForm);

    if (uiState.worldSimPreviewData) {
      const p = uiState.worldSimPreviewData;
      container.appendChild(
        el('section', { className: `${CSS_PREFIX}-card-box` }, [
          el('div', { className: `${CSS_PREFIX}-status-line` }, [
            el('strong', { text: '免费预览结果（未扣任何额度）' }),
            el('button', {
              type: 'button',
              className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs`,
              onClick: () => {
                uiState.worldSimPreviewData = null;
                renderDrawer();
              },
            }, ['收起']),
          ]),
          el('div', { className: `${CSS_PREFIX}-muted`, text: `使用模型：${p.effectiveModel || '酒馆当前模型'} ｜ 预计发送约 ${p.estimatedInputChars} 字` }),
          el('div', { className: `${CSS_PREFIX}-muted`, text: `本次会推演的镜头外角色（${p.offscreenHeroines.length}人）：${p.offscreenHeroines.map(h => h.name).join('、') || '暂无'}` }),
        ])
      );
    }

    if (uiState.pendingWorldSimProposal) {
      const prop = uiState.pendingWorldSimProposal;
      const box = el('section', { className: `${CSS_PREFIX}-card-box ${CSS_PREFIX}-guard-box` }, [
        el('strong', { text: `待你确认的江湖新动向（${prop.lunarDate || `第 ${prop.floorIndex} 楼`}）` }),
        el('div', { className: `${CSS_PREFIX}-muted`, text: prop.echoSummary || '' }),
      ]);
      for (const patch of prop.patches || []) {
        const oldText = Array.isArray(patch.oldValue) ? `原 ${patch.oldValue.length} 条` : String(patch.oldValue ?? '空');
        const newText = patch.addedEntry ? `新增：${patch.addedEntry}` : String(patch.newValue ?? '');
        box.appendChild(
          el('div', { className: `${CSS_PREFIX}-diff-row` }, [
            el('div', { className: `${CSS_PREFIX}-field-label`, text: patch.path }),
            el('div', { className: `${CSS_PREFIX}-diff-val`, text: `${oldText} → ${newText}` }),
          ])
        );
      }
      box.appendChild(
        el('div', { className: `${CSS_PREFIX}-toolbar` }, [
          prop.patches?.length ? el('button', {
            type: 'button',
            className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-primary ${CSS_PREFIX}-btn-xs`,
            onClick: async () => {
              await api.confirmWorldSimProposal(prop);
              uiState.pendingWorldSimProposal = null;
              refresh();
            },
          }, ['确认应用这些变动']) : null,
          el('button', {
            type: 'button',
            className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs`,
            onClick: () => {
              uiState.pendingWorldSimProposal = null;
              refresh();
            },
          }, ['这次不用']),
        ])
      );
      container.appendChild(box);
    }

    const historyBox = el('section', { className: `${CSS_PREFIX}-card-box` }, [
      el('strong', { text: `江湖余响记录（共 ${ws.history.length} 次）` }),
    ]);
    if (ws.history.length === 0) {
      historyBox.appendChild(el('div', { className: `${CSS_PREFIX}-empty`, text: '还没有后台江湖流转记录。' }));
    } else {
      for (const entry of ws.history.slice(0, 12)) {
        historyBox.appendChild(
          el('div', { className: `${CSS_PREFIX}-log-row` }, [
            el('div', { className: `${CSS_PREFIX}-status-line` }, [
              el('strong', { text: `${entry.lunarDate || `第 ${entry.floorIndex} 楼`}${entry.undone ? '（已撤销）' : ''}` }),
              !entry.undone ? el('button', {
                type: 'button',
                className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs`,
                onClick: async () => {
                  await api.undoWorldSim(entry.id);
                  refresh();
                },
              }, ['撤销这次变动']) : null,
            ]),
            el('div', { className: `${CSS_PREFIX}-event-summary`, text: entry.echoSummary || '已更新镜头外江湖动态。' }),
          ])
        );
      }
    }
    container.appendChild(historyBox);
  }

  // =========================================================================
  // Page 5: 防漏更护航（+ 全中文运行记录）
  // =========================================================================
  function renderGuardPage(container) {
    const settings = api.getSettings();
    const store = api.getStore();

    container.appendChild(makePageIntro(
      '防漏更护航与运行记录',
      '帮 Flash 这类轻量模型查漏补缺：如果剧情里花了银子、换了地点或有人进屋，但模型忘了改数值，这里会弹窗让你核对补上。'
    ));

    container.appendChild(
      el('section', { className: `${CSS_PREFIX}-card-box` }, [
        makeCheckRow(
          settings.mvuGuardEnabled,
          '开启自动防漏更检查',
          '平时纯本地免费判断，只有怀疑漏改数值时才会叫副模型核对。',
          e => {
            api.updateSettings({ mvuGuardEnabled: e.target.checked });
            refresh();
          }
        ),
        makeField('发现漏改后怎么处理', el('select', {
          className: `${CSS_PREFIX}-select`,
          onChange: e => {
            api.updateSettings({ mvuGuardMode: e.target.value });
            refresh();
          },
        }, [
          el('option', { value: 'suggest', selected: settings.mvuGuardMode === 'suggest', text: '弹出对照表，我点确认后再补（推荐）' }),
          el('option', { value: 'auto', selected: settings.mvuGuardMode === 'auto', text: '自动帮我补上（随时可点撤销）' }),
        ])),
      ])
    );

    if (uiState.pendingGuardProposal?.patches?.length) {
      const { floorIndex, patches } = uiState.pendingGuardProposal;
      const chosenSet = new Set(patches.map((_, idx) => idx));
      const box = el('section', { className: `${CSS_PREFIX}-card-box ${CSS_PREFIX}-guard-box` }, [
        el('strong', { text: `第 ${floorIndex} 楼 · 疑似漏改对照表` }),
      ]);
      patches.forEach((patch, idx) => {
        box.appendChild(
          el('div', { className: `${CSS_PREFIX}-diff-row` }, [
            el('label', { className: `${CSS_PREFIX}-check-label` }, [
              el('input', {
                type: 'checkbox',
                checked: true,
                onChange: e => {
                  if (e.target.checked) chosenSet.add(idx);
                  else chosenSet.delete(idx);
                },
              }),
              ` ${patch.path}`,
            ]),
            el('div', { className: `${CSS_PREFIX}-diff-val`, text: `${String(patch.oldValue ?? '空')} → ${String(patch.newValue)}` }),
            patch.reason ? el('div', { className: `${CSS_PREFIX}-muted`, text: `原因：${patch.reason}` }) : null,
          ])
        );
      });
      box.appendChild(
        el('div', { className: `${CSS_PREFIX}-toolbar` }, [
          el('button', {
            type: 'button',
            className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-primary ${CSS_PREFIX}-btn-xs`,
            onClick: async () => {
              await api.confirmGuardPatches(floorIndex, patches.filter((_, idx) => chosenSet.has(idx)));
              uiState.pendingGuardProposal = null;
              refresh();
            },
          }, ['确认补录']),
          el('button', {
            type: 'button',
            className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs`,
            onClick: () => {
              uiState.pendingGuardProposal = null;
              refresh();
            },
          }, ['忽略']),
        ])
      );
      container.appendChild(box);
    }

    if (store.guardAuditLog.length > 0) {
      const auditBox = el('section', { className: `${CSS_PREFIX}-card-box` }, [
        el('strong', { text: '已补录记录（可撤销）' }),
      ]);
      for (const entry of store.guardAuditLog.slice(0, 8)) {
        auditBox.appendChild(
          el('div', { className: `${CSS_PREFIX}-log-row` }, [
            el('div', { className: `${CSS_PREFIX}-status-line` }, [
              el('span', { text: `${formatTime(entry.ts)} · 第 ${entry.floorIndex} 楼补录了 ${entry.applied.length} 项${entry.undone ? '（已撤销）' : ''}` }),
              !entry.undone ? el('button', {
                type: 'button',
                className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs`,
                onClick: async () => {
                  await api.undoGuardAudit(entry.id);
                  refresh();
                },
              }, ['撤销']) : null,
            ]),
          ])
        );
      }
      container.appendChild(auditBox);
    }

    const logBox = el('section', { className: `${CSS_PREFIX}-card-box` }, [
      el('strong', { text: '最近运行记录' }),
    ]);
    if (store.logs.length === 0) {
      logBox.appendChild(el('div', { className: `${CSS_PREFIX}-empty`, text: '发一两条消息后，这里就会显示每次召回和整理的中文记录。' }));
    } else {
      for (const log of store.logs.slice(0, 20)) {
        const typeLabel = LOG_TYPE_LABELS[log.type] || 'ℹ️ 记录';
        logBox.appendChild(
          el('div', { className: `${CSS_PREFIX}-log-row` }, [
            el('div', { className: `${CSS_PREFIX}-status-line` }, [
              el('strong', { text: typeLabel }),
              el('span', { className: `${CSS_PREFIX}-muted`, text: formatTime(log.ts) }),
            ]),
            el('div', { className: `${CSS_PREFIX}-event-summary`, text: log.message }),
          ])
        );
      }
    }
    container.appendChild(logBox);
  }

  return {
    mount,
    unmount,
    refresh,
    toggleDrawer,
    openPanel: (tab = null) => toggleDrawer(true, tab),
    closePanel: () => toggleDrawer(false),
    setExternalFabHidden,
    syncFabVisibility,
    syncBubbleRecallBadges,
    isYuxiaDetected: isYuxiaRootPresent,
    setBusyBanner,
    setPendingGuardProposal,
    setPendingWorldSimProposal,
  };
}
