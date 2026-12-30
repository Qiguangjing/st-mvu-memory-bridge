/**
 * Centered Modal Workbench UI for 逍遥忆录 v2.2 (st-mvu-memory-bridge).
 * - Zero innerHTML: every DOM node built safely with document.createElement + textContent.
 * - Centered modal with backdrop, desktop left sidebar + mobile top pill bar, guaranteed smooth vertical scroll.
 * - 6 clear pages: 旧事录 / 召回模式 / API 与模型 / 江湖沙盘 / GM 与百物 / 护航与数据.
 * - Simple/Full mode switch, multi-preset API + full model params + Tavern Connection Manager,
 *   full-chat rebuild ("砍头重填"), friendly error alerts & diagnosis, backup/export, and chat-bubble recall badge.
 */

import { CSS_PREFIX, DEFAULT_PROMPTS, DEFAULT_SETTINGS } from './constants.js';
import {
  checkEffectMvuPlausibility,
  computeMedicineStage,
  EFFECT_CATEGORIES,
  ensureEffectsList,
  WUXIA_EFFECT_PRESETS,
} from './effects.js';
import { diagnoseError } from './error-hints.js';
import {
  ensureGmState,
  GM_DRIVERS,
  GM_SCALES,
  GM_TABOO_TAGS,
} from './gm-director.js';
import { isSecondaryLlmConfigured } from './llm-client.js';
import { computeLunarDistance } from './lunar-time.js';
import { readMvuSnapshot } from './mvu-reader.js';
import { previewRebuildAll } from './summarizer.js';
import { buildWorldSimPreview, readWorldSimSeed } from './world-sim.js';

const NAV_GROUPS = [
  {
    group: '记忆核心',
    items: [
      { id: 'cards', label: '旧事录', minMode: 'simple' },
      { id: 'recall', label: '召回模式', minMode: 'simple' },
      { id: 'api', label: 'API 与模型', minMode: 'simple' },
    ],
  },
  {
    group: '江湖玩法',
    items: [
      { id: 'worldsim', label: '江湖沙盘', minMode: 'simple' },
      { id: 'gm', label: 'GM 与百物', minMode: 'simple' },
    ],
  },
  {
    group: '保障与数据',
    items: [
      { id: 'guard', label: '护航与数据', minMode: 'simple' },
    ],
  },
];

const ALL_TAB_IDS = new Set(['cards', 'recall', 'api', 'worldsim', 'gm', 'guard']);

const LOG_TYPE_LABELS = Object.freeze({
  recall_ok: '✅ 已召回旧事',
  summarize_ok: '✅ 已整理旧事',
  summarize_skip: '⏭️ 暂缓整理',
  summarize_error: '❌ 整理失败',
  anchor_rollback: '↩️ 分支自动回退',
  mvu_guard_audit: '🔍 漏更检查',
  mvu_guard_apply: '✅ 已补录变量',
  mvu_guard_undo: '↩️ 已撤销补录',
  mvu_guard_error: '❌ 漏更检查失败',
  mvu_archive_slim: '📦 已归档旧履历',
  world_sim_ok: '🌏 沙盘推演完成',
  world_sim_apply: '✅ 已写回沙盘变动',
  world_sim_undo: '↩️ 已撤销沙盘变动',
  world_sim_error: '❌ 沙盘推演失败',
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

function downloadJsonFile(filename, dataObj) {
  if (typeof document === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined') return;
  const blob = new Blob([JSON.stringify(dataObj, null, 2)], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function normalizeTabId(rawTab) {
  if (rawTab === 'settings') return 'api';
  if (ALL_TAB_IDS.has(rawTab)) return rawTab;
  return null;
}

export function createUiController(api) {
  const uiState = {
    open: false,
    activeTab: 'cards',
    searchQuery: '',
    cardFilter: 'all', // 'all' | 'pinned' | 'open' | 'trash'
    editingCardId: null,
    showArchivePreview: false,
    showRebuildConfirm: false,
    rebuildPreservePinned: true,
    rebuildProgress: null,
    pendingGuardProposal: null,
    pendingWorldSimProposal: null,
    worldSimPreviewData: null,
    busyBanner: null,
    errorAlert: null, // { title, summary, steps }
    externalFabHidden: false,
    // API helpers
    fetchedModels: [],
    tavernProfiles: [],
    apiFeedback: null,
    apiBusy: false,
    newPresetName: '',
    // GM & Effects helpers
    gmScale: 'light',
    gmDriver: 'actor',
    gmDraftHook: null,
    effectCategory: 'item',
    effectTarget: '',
    effectNotice: null, // { ok: boolean, text: string }
    // Guard & Data helpers
    logFilter: 'all', // 'all' | 'errors'
    dataFeedback: null,
  };

  let settingsMount = null;
  let rootContainer = null;
  let fabButton = null;
  let overlayEl = null;
  let modalEl = null;
  let sidebarEl = null;
  let bodyContainer = null;
  let modeToggleBtn = null;
  let toastContainer = null;
  let navButtons = {};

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
      if (existing && existing.getAttribute('data-xy-ts') === tsStr) continue;
      if (existing && existing.parentNode) existing.parentNode.removeChild(existing);

      const count = Number.isInteger(record.count) ? record.count : (record.items?.length || 0);
      const summaryLabel = count > 0 ? `📜 忆录已召回 ${count} 条旧事` : '📜 忆录已生效 · 暂无旧事';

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
            item.timeSpan ? `历经${item.timeSpan}` : '',
            item.location || '',
            Array.isArray(item.actors) && item.actors.length ? item.actors.join('、') : '',
          ].filter(Boolean);
          listEl.appendChild(
            el('div', { className: `${CSS_PREFIX}-bubble-item` }, [
              metaParts.length ? el('div', { className: `${CSS_PREFIX}-bubble-item-meta`, text: metaParts.join(' · ') }) : null,
              el('div', { className: `${CSS_PREFIX}-bubble-item-text`, text: item.summary || '' }),
              Array.isArray(item.keyQuotes) && item.keyQuotes.length
                ? el('div', { className: `${CSS_PREFIX}-bubble-item-note`, text: `原话：${item.keyQuotes.join(' / ')}` })
                : null,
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
      title: '打开逍遥忆录工作台',
      onClick: () => toggleDrawer(),
    }, ['忆录']);

    // Centered modal overlay (click backdrop to close)
    overlayEl = el('div', {
      className: `${CSS_PREFIX}-overlay ${CSS_PREFIX}-hidden`,
      onClick: e => {
        if (e.target === overlayEl) toggleDrawer(false);
      },
    });

    modalEl = el('section', {
      className: `${CSS_PREFIX}-modal`,
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': '逍遥忆录工作台',
    });

    modeToggleBtn = el('button', {
      type: 'button',
      className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs`,
      onClick: () => {
        const cur = api.getSettings().uiMode;
        api.updateSettings({ uiMode: cur === 'full' ? 'simple' : 'full' });
        refresh();
      },
    }, ['简洁模式']);

    const header = el('header', { className: `${CSS_PREFIX}-header` }, [
      el('div', { className: `${CSS_PREFIX}-title-wrap` }, [
        el('strong', { className: `${CSS_PREFIX}-title`, text: '逍遥忆录' }),
        el('span', { className: `${CSS_PREFIX}-subtitle`, text: '记忆召回 · 活江湖沙盘 · GM 调度 · 防漏更' }),
      ]),
      el('div', { className: `${CSS_PREFIX}-header-actions` }, [
        modeToggleBtn,
        el('button', {
          type: 'button',
          className: `${CSS_PREFIX}-icon-btn`,
          title: '关闭',
          onClick: () => toggleDrawer(false),
        }, ['✕']),
      ]),
    ]);

    sidebarEl = el('nav', { className: `${CSS_PREFIX}-sidebar` });
    buildSidebarNav();

    bodyContainer = el('main', { className: `${CSS_PREFIX}-body` });
    const shell = el('div', { className: `${CSS_PREFIX}-shell` }, [sidebarEl, bodyContainer]);

    modalEl.appendChild(header);
    modalEl.appendChild(shell);
    overlayEl.appendChild(modalEl);

    rootContainer.appendChild(toastContainer);
    rootContainer.appendChild(fabButton);
    rootContainer.appendChild(overlayEl);
    document.body.appendChild(rootContainer);

    syncFabVisibility();
    syncBubbleRecallBadges();
    renderToastStack();
  }

  function buildSidebarNav() {
    if (!sidebarEl) return;
    clearNode(sidebarEl);
    navButtons = {};
    for (const grp of NAV_GROUPS) {
      sidebarEl.appendChild(el('div', { className: `${CSS_PREFIX}-nav-group-label`, text: grp.group }));
      for (const item of grp.items) {
        const btn = el('button', {
          type: 'button',
          className: `${CSS_PREFIX}-nav-btn`,
          onClick: () => {
            uiState.activeTab = item.id;
            renderDrawer();
          },
        }, [item.label]);
        navButtons[item.id] = btn;
        sidebarEl.appendChild(btn);
      }
    }
  }

  function unmount() {
    removeAllBubbleRecallBadges();
    if (settingsMount && settingsMount.parentNode) settingsMount.parentNode.removeChild(settingsMount);
    if (rootContainer && rootContainer.parentNode) rootContainer.parentNode.removeChild(rootContainer);
    settingsMount = null;
    rootContainer = null;
    fabButton = null;
    overlayEl = null;
    modalEl = null;
    sidebarEl = null;
    bodyContainer = null;
    modeToggleBtn = null;
    toastContainer = null;
    navButtons = {};
  }

  function toggleDrawer(forceState, targetTab = null) {
    const normalized = normalizeTabId(targetTab);
    if (normalized) uiState.activeTab = normalized;
    uiState.open = typeof forceState === 'boolean' ? forceState : !uiState.open;
    if (overlayEl) {
      overlayEl.classList.toggle(`${CSS_PREFIX}-hidden`, !uiState.open);
    }
    if (uiState.open) {
      if (api.listTavernProfiles) uiState.tavernProfiles = api.listTavernProfiles();
      renderDrawer();
    }
  }

  function setExternalFabHidden(hidden) {
    uiState.externalFabHidden = Boolean(hidden);
    syncFabVisibility();
  }

  function setBusyBanner(banner) {
    uiState.busyBanner = banner;
    renderToastStack();
  }

  function setErrorAlert(errorOrHint) {
    if (!errorOrHint) {
      uiState.errorAlert = null;
    } else {
      uiState.errorAlert = errorOrHint.steps ? errorOrHint : diagnoseError(errorOrHint);
    }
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
        el('span', { className: `${CSS_PREFIX}-st-title`, text: '逍遥忆录（记忆与江湖工作台）' }),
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
        }, ['打开主工作台']),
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

    if (uiState.errorAlert) {
      toastContainer.appendChild(
        el('div', { className: `${CSS_PREFIX}-toast ${CSS_PREFIX}-toast-err` }, [
          el('div', { className: `${CSS_PREFIX}-toast-body` }, [
            el('strong', { text: `⚠️ ${uiState.errorAlert.title}` }),
            el('div', { className: `${CSS_PREFIX}-muted`, text: uiState.errorAlert.summary }),
          ]),
          el('div', { className: `${CSS_PREFIX}-toolbar` }, [
            el('button', {
              type: 'button',
              className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs ${CSS_PREFIX}-btn-primary`,
              onClick: () => {
                uiState.logFilter = 'errors';
                uiState.errorAlert = null;
                toggleDrawer(true, 'guard');
              },
            }, ['看解法']),
            el('button', {
              type: 'button',
              className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs`,
              onClick: () => {
                uiState.errorAlert = null;
                renderToastStack();
              },
            }, ['关闭']),
          ]),
        ])
      );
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
    const isFull = api.getSettings().uiMode === 'full';
    if (modeToggleBtn) {
      modeToggleBtn.textContent = isFull ? '当前：完整模式（切简洁）' : '当前：简洁模式（切完整）';
    }
    for (const [id, btn] of Object.entries(navButtons)) {
      btn.classList.toggle(`${CSS_PREFIX}-nav-active`, uiState.activeTab === id);
    }
    clearNode(bodyContainer);
    bodyContainer.scrollTop = 0;

    if (uiState.activeTab === 'cards') renderCardsPage(bodyContainer);
    else if (uiState.activeTab === 'recall') renderRecallPage(bodyContainer);
    else if (uiState.activeTab === 'api') renderApiPage(bodyContainer);
    else if (uiState.activeTab === 'worldsim') renderWorldSimPage(bodyContainer);
    else if (uiState.activeTab === 'gm') renderGmEffectsPage(bodyContainer);
    else renderGuardDataPage(bodyContainer);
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
  // Page 1: 旧事录（仪表盘 + 砍头重填 + 经典大总结 + 带原话/耗时的旧事卡）
  // =========================================================================
  function renderCardsPage(container) {
    const store = api.getStore();
    const settings = api.getSettings();
    const secrets = api.getSecrets();
    const chat = api.getChat();
    const mvu = readMvuSnapshot(chat, { tavernHelper: api.getTavernHelper() });
    const apiReady = isSecondaryLlmConfigured(settings, secrets);
    const totalFloors = Math.max(0, chat.length - 1);

    const apiCard = el('button', {
      type: 'button',
      className: `${CSS_PREFIX}-stat-card ${CSS_PREFIX}-stat-clickable`,
      onClick: () => {
        uiState.activeTab = 'api';
        renderDrawer();
      },
    }, [
      el('div', { className: `${CSS_PREFIX}-stat-val`, text: apiReady ? (settings.llmMode === 'tavern_profile' ? '酒馆预设' : settings.llmMode === 'st_quiet' ? '借用酒馆' : '已配置') : '未配置' }),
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

    container.appendChild(
      el('div', { className: `${CSS_PREFIX}-card-box` }, [
        el('div', { className: `${CSS_PREFIX}-status-line` }, [
          el('strong', { text: mvu.isXiaoyaoCard ? '已连上《逍遥》角色卡' : '普通角色卡模式' }),
          el('span', { className: `${CSS_PREFIX}-badge`, text: settings.enabled ? '运行中' : '已暂停' }),
        ]),
        el('div', {
          className: `${CSS_PREFIX}-muted`,
          text: mvu.isXiaoyaoCard
            ? `${mvu.lunarDate || '未记日'} ${mvu.shichen || ''} ｜ ${mvu.location || '未明确位置'} ｜ 在场：${mvu.presentActors.join('、') || '暂无'}`
            : '会自动把过往剧情整理成带时间跨度与关键原话的旧事卡。',
        }),
        el('div', { className: `${CSS_PREFIX}-toolbar` }, [
          el('button', {
            type: 'button',
            className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-primary`,
            onClick: async () => {
              const res = await api.triggerManualSummarize();
              if (res?.status === 'error' && res.hint) setErrorAlert(res.hint);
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
          el('button', {
            type: 'button',
            className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-danger`,
            onClick: () => {
              uiState.showRebuildConfirm = !uiState.showRebuildConfirm;
              renderDrawer();
            },
          }, ['砍头重填（全量重建）']),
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

    // Full rebuild ("砍头重填") preview & progress box
    if (uiState.showRebuildConfirm || uiState.rebuildProgress) {
      const preview = previewRebuildAll(chat, settings);
      const box = el('div', { className: `${CSS_PREFIX}-card-box ${CSS_PREFIX}-warn-box` }, [
        el('strong', { text: '全量重建旧事录（砍头重填）' }),
        el('div', {
          className: `${CSS_PREFIX}-muted`,
          text: `将清空现有自动生成的旧事（先备份进回收站），从第 1 楼重新整理至第 ${totalFloors} 楼：共 ${preview.totalAiTurns} 轮对话，分 ${preview.batches.length} 批处理（原文总计约 ${preview.estimatedChars} 字）。`,
        }),
      ]);

      if (uiState.rebuildProgress) {
        const p = uiState.rebuildProgress;
        box.appendChild(
          el('div', { className: `${CSS_PREFIX}-feedback ${CSS_PREFIX}-feedback-ok`, text: `正在重填第 ${p.batchIndex} / ${p.totalBatches} 批（第 ${p.floorStart}～${p.floorEnd} 楼），已生成 ${p.createdCount} 条旧事…` })
        );
        box.appendChild(
          el('div', { className: `${CSS_PREFIX}-toolbar` }, [
            el('button', {
              type: 'button',
              className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-danger ${CSS_PREFIX}-btn-xs`,
              onClick: () => api.abortActiveWork(),
            }, ['立刻停止重填']),
          ])
        );
      } else {
        box.appendChild(
          makeCheckRow(
            uiState.rebuildPreservePinned,
            '保留我手动添加或「永久记住」的旧事卡',
            '取消勾选则会连手动卡一起清空重来（仍可去回收站找回）。',
            e => { uiState.rebuildPreservePinned = e.target.checked; }
          )
        );
        box.appendChild(
          el('div', { className: `${CSS_PREFIX}-toolbar` }, [
            el('button', {
              type: 'button',
              className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-danger ${CSS_PREFIX}-btn-xs`,
              disabled: preview.batches.length === 0,
              onClick: async () => {
                const res = await api.triggerRebuildAll({
                  preservePinned: uiState.rebuildPreservePinned,
                  onProgress: prog => {
                    uiState.rebuildProgress = prog.phase === 'rebuilding' ? prog : null;
                    if (uiState.open && uiState.activeTab === 'cards') renderDrawer();
                  },
                });
                uiState.rebuildProgress = null;
                uiState.showRebuildConfirm = false;
                if (res?.status === 'error' && res.hint) setErrorAlert(res.hint);
                refresh();
              },
            }, ['确认从头全部重填']),
            el('button', {
              type: 'button',
              className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs`,
              onClick: () => {
                uiState.showRebuildConfirm = false;
                renderDrawer();
              },
            }, ['取消']),
          ])
        );
      }
      container.appendChild(box);
    }

    // Classic mode mega-summary box
    if (settings.recallMode === 'classic' || (store.megaSummaries && store.megaSummaries.length > 0)) {
      const megaBox = el('div', { className: `${CSS_PREFIX}-card-box` }, [
        el('div', { className: `${CSS_PREFIX}-status-line` }, [
          el('strong', { text: `早期过往大总结（共 ${store.megaSummaries?.length || 0} 卷）` }),
          el('button', {
            type: 'button',
            className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs`,
            onClick: async () => {
              const res = await api.triggerMegaSummary();
              if (res?.status === 'error' && res.hint) setErrorAlert(res.hint);
              refresh();
            },
          }, ['合卷更早旧事']),
        ]),
      ]);
      if (!store.megaSummaries?.length) {
        megaBox.appendChild(el('div', { className: `${CSS_PREFIX}-muted`, text: '经典模式下，超出近期窗口的更早旧事可合卷成大总结长期携带。' }));
      } else {
        for (const m of store.megaSummaries) {
          megaBox.appendChild(
            el('div', { className: `${CSS_PREFIX}-log-row` }, [
              el('div', { className: `${CSS_PREFIX}-muted`, text: `${m.dateRange || `第 ${m.floorStart}-${m.floorEnd} 楼`}` }),
              el('div', { className: `${CSS_PREFIX}-event-summary`, text: m.summary }),
            ])
          );
        }
      }
      container.appendChild(megaBox);
    }

    if (uiState.showArchivePreview) renderArchivePreviewBox(container, mvu);
    if (uiState.editingCardId) renderCardEditor(container, store, mvu);

    // Search + Filter
    container.appendChild(
      el('input', {
        type: 'search',
        className: `${CSS_PREFIX}-input`,
        placeholder: '搜人物、地点、关键原话或发生过的事…',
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
        const hay = `${card.summary} ${card.location} ${card.date} ${card.timeSpan || ''} ${(card.actors || []).join(' ')} ${(card.tags || []).join(' ')} ${(card.keyQuotes || []).join(' ')}`.toLowerCase();
        return hay.includes(q);
      })
      .sort((a, b) => (b.floorEnd || 0) - (a.floorEnd || 0));

    if (filtered.length === 0) {
      container.appendChild(
        el('div', {
          className: `${CSS_PREFIX}-empty`,
          text: store.cards.length === 0
            ? '还没有旧事记录。聊满几轮会自动整理，也可以点上面的「现在整理一次」。'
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
              text: [card.date, card.timeSpan ? `历经${card.timeSpan}` : '', card.location].filter(Boolean).join(' · ') || '未标地点',
            }),
          ]),
          el('div', { className: `${CSS_PREFIX}-event-summary`, text: card.summary }),
          Array.isArray(card.keyQuotes) && card.keyQuotes.length > 0
            ? el('div', { className: `${CSS_PREFIX}-quote-box`, text: `💬 重要原话：${card.keyQuotes.join(' ｜ ')}` })
            : null,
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
              onClick: () => { api.togglePinCard(card.id); refresh(); },
            }, [card.pinned ? '取消置顶' : '永久记住']),
            el('button', {
              type: 'button',
              className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs`,
              onClick: () => { uiState.editingCardId = card.id; renderDrawer(); },
            }, ['修改']),
            el('button', {
              type: 'button',
              className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs ${CSS_PREFIX}-btn-danger`,
              onClick: () => { api.deleteCard(card.id); refresh(); },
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
      onClick: () => { uiState.cardFilter = id; renderDrawer(); },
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
          onClick: () => { uiState.showArchivePreview = false; renderDrawer(); },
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
      timeSpan: existing?.timeSpan ?? '',
      location: existing?.location ?? mvu.location ?? '',
      actors: (existing?.actors || []).join('，'),
      tags: (existing?.tags || []).join('，'),
      keyQuotes: (existing?.keyQuotes || []).join('\n'),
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
          makeField('发生日期', el('input', { className: `${CSS_PREFIX}-input`, value: draft.date, onInput: e => { draft.date = e.target.value; } })),
          makeField('时间流逝（耗时多久）', el('input', { className: `${CSS_PREFIX}-input`, placeholder: '例如 辰时至午后约两时辰', value: draft.timeSpan, onInput: e => { draft.timeSpan = e.target.value; } })),
          makeField('地点', el('input', { className: `${CSS_PREFIX}-input`, value: draft.location, onInput: e => { draft.location = e.target.value; } })),
          makeField('涉及人物（逗号分隔）', el('input', { className: `${CSS_PREFIX}-input`, value: draft.actors, onInput: e => { draft.actors = e.target.value; } })),
        ]),
        makeField('谁知道这件事（防止不知情角色读心）', el('select', {
          className: `${CSS_PREFIX}-select`,
          onChange: e => { draft.visibility = e.target.value; },
        }, [
          el('option', { value: 'public', selected: draft.visibility === 'public', text: '公开事件（江湖人都能听说）' }),
          el('option', { value: 'witnessed', selected: draft.visibility === 'witnessed', text: '当时在场的人才知道' }),
          el('option', { value: 'secret', selected: draft.visibility === 'secret', text: '私密事件（严格保密，外人不知）' }),
        ])),
        makeField('知情人物名单（逗号分隔）', el('input', { className: `${CSS_PREFIX}-input`, value: draft.knownBy, onInput: e => { draft.knownBy = e.target.value; } })),
        makeField('事件经过与结果', el('textarea', { className: `${CSS_PREFIX}-textarea`, rows: 3, value: draft.summary, onInput: e => { draft.summary = e.target.value; } })),
        makeField('重要原话 / 承诺原句（每行一句，选填）', el('textarea', { className: `${CSS_PREFIX}-textarea`, rows: 2, placeholder: '例如 秦雪茶：回城请我吃两笼热糖藕', value: draft.keyQuotes, onInput: e => { draft.keyQuotes = e.target.value; } })),
        el('div', { className: `${CSS_PREFIX}-toolbar` }, [
          el('label', { className: `${CSS_PREFIX}-check-label` }, [
            el('input', { type: 'checkbox', checked: draft.openThread, onChange: e => { draft.openThread = e.target.checked; } }),
            ' 这件事还没了结',
          ]),
          el('label', { className: `${CSS_PREFIX}-check-label` }, [
            el('input', { type: 'checkbox', checked: draft.pinned, onChange: e => { draft.pinned = e.target.checked; } }),
            ' 永久记住',
          ]),
        ]),
        el('div', { className: `${CSS_PREFIX}-toolbar` }, [
          el('button', {
            type: 'button',
            className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-primary ${CSS_PREFIX}-btn-xs`,
            onClick: () => {
              if (!draft.summary.trim()) return;
              const splitList = s => s.split(/[,，、\s]+/).map(x => x.trim()).filter(Boolean);
              const quotes = draft.keyQuotes.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
              api.saveManualCard(existing?.id || null, {
                realm: draft.realm.trim(),
                date: draft.date.trim(),
                shichen: draft.shichen.trim(),
                timeSpan: draft.timeSpan.trim(),
                location: draft.location.trim(),
                actors: splitList(draft.actors),
                visibility: draft.visibility,
                knownBy: splitList(draft.knownBy),
                tags: splitList(draft.tags),
                keyQuotes: quotes,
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
            onClick: () => { uiState.editingCardId = null; renderDrawer(); },
          }, ['取消']),
        ]),
      ])
    );
  }

  function renderTrashList(container, store) {
    if (store.trash.length === 0) {
      container.appendChild(el('div', { className: `${CSS_PREFIX}-empty`, text: '回收站是空的。删楼、重摇或砍头重填前的旧卡会暂存在这里。' }));
      return;
    }
    container.appendChild(
      el('div', { className: `${CSS_PREFIX}-toolbar` }, [
        el('button', {
          type: 'button',
          className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-danger ${CSS_PREFIX}-btn-xs`,
          onClick: () => { api.clearTrash(); refresh(); },
        }, ['清空回收站']),
      ])
    );
    const list = el('div', { className: `${CSS_PREFIX}-card-list` });
    for (const item of store.trash) {
      list.appendChild(
        el('div', { className: `${CSS_PREFIX}-event-card` }, [
          el('div', { className: `${CSS_PREFIX}-muted`, text: `第 ${item.floorStart}-${item.floorEnd} 楼（已移出）` }),
          el('div', { className: `${CSS_PREFIX}-event-summary`, text: item.summary }),
          el('div', { className: `${CSS_PREFIX}-event-actions` }, [
            el('button', {
              type: 'button',
              className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs`,
              onClick: () => { api.restoreTrash(item.id); refresh(); },
            }, ['恢复这条旧事']),
          ]),
        ])
      );
    }
    container.appendChild(list);
  }

  // =========================================================================
  // Page 2: 召回模式（3 档人话卡片：AI时间逻辑 / 经典直出 / 纯向量）
  // =========================================================================
  function renderRecallPage(container) {
    const settings = api.getSettings();
    const isFull = settings.uiMode === 'full';
    const saveNumber = key => e => api.updateSettings({ [key]: Number(e.target.value) });
    const saveCheck = key => e => { api.updateSettings({ [key]: e.target.checked }); refresh(); };

    container.appendChild(makePageIntro(
      '记忆召回方式',
      '选择发消息前怎么把旧事带给主模型。可以随时切换，不会丢失已记好的旧事。'
    ));

    const makeModeCard = ({ id, title, tag, summary, pros, note }) => {
      const selected = settings.recallMode === id || (id === 'llm_logic' && settings.recallMode === 'local');
      return el('button', {
        type: 'button',
        className: `${CSS_PREFIX}-choice-card ${selected ? `${CSS_PREFIX}-choice-active` : ''}`,
        onClick: () => { api.updateSettings({ recallMode: id }); refresh(); },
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
          title: '🧠 AI 时间逻辑召回（推荐 · 满 200 条自动切交火）',
          tag: '最精准',
          summary: '发消息前让副模型挑出最有因果关系的旧事，并按明梦农历与具体时分自动算好“几天几小时几分钟前”递给主模型；超过 200 条自动切两步交火加速。',
          pros: '最懂暗线伏笔、原话呼应与精确时间远近，绝不干涉主模型写剧情。',
          note: '发消息前需等 1～2 秒调一次副接口（若副接口未填或出错会自动兜底不卡死）。',
        }),
        makeModeCard({
          id: 'classic',
          title: '📖 经典直出模式（不做发前召回）',
          tag: '零等待',
          summary: '发消息前完全不额外调 AI：直接带上最近 N 条完整旧事，更早的旧事靠「过往大总结」浓缩保留。',
          pros: '0 等待、不额外花发前召回费用，最简单稳定。',
          note: '几十轮之前的零碎细节如果没写进大总结，不如 AI 时间逻辑召回记得细。',
        }),
        makeModeCard({
          id: 'vector_only',
          title: '🔎 纯向量语义召回',
          tag: '需向量接口',
          summary: '用 Embedding + 可选 Rerank 直接按语义相似度捞旧事，发消息前不调聊天模型。',
          pros: '响应快、适合几百条旧事的纯语义检索。',
          note: '需要先到「API 与模型」底部填好向量接口。',
        }),
      ])
    );

    const commonFields = [
      makeField('每聊几轮自动整理一次', el('input', { type: 'number', className: `${CSS_PREFIX}-input`, value: settings.summarizeEvery, onChange: saveNumber('summarizeEvery') }), '默认 3 轮（1～20 可调）'),
      makeField('保留最近几轮完整聊天', el('input', { type: 'number', className: `${CSS_PREFIX}-input`, value: settings.keepRawTurns, onChange: saveNumber('keepRawTurns') }), '太早且已整理的旧楼自动省掉'),
    ];

    if (settings.recallMode === 'classic') {
      commonFields.push(
        makeField('经典模式固定带最近几条旧事', el('input', { type: 'number', className: `${CSS_PREFIX}-input`, value: settings.classicRecentCount, onChange: saveNumber('classicRecentCount') }), '默认 15 条（4～40）')
      );
    } else {
      commonFields.push(
        makeField('每次最多挑几条相关旧事', el('input', { type: 'number', className: `${CSS_PREFIX}-input`, value: settings.recallRelevantCount, onChange: saveNumber('recallRelevantCount') }), '加上最近 4 条共约 20 条')
      );
    }
    commonFields.push(
      makeField('单条旧事字数上限', el('input', { type: 'number', min: '120', max: '1000', step: '20', className: `${CSS_PREFIX}-input`, value: settings.maxSummaryChars, onChange: saveNumber('maxSummaryChars') }), '默认 220 字（120～1000 可调，想记细一点可直接调大）')
    );

    container.appendChild(
      el('section', { className: `${CSS_PREFIX}-card-box` }, [
        el('strong', { text: '常用选项' }),
        el('div', { className: `${CSS_PREFIX}-grid-2` }, commonFields),
        makeCheckRow(
          settings.windowTrimEnabled,
          '开启省上下文模式（自动略去已整理的陈年旧楼）',
          '只省发给模型的上下文，绝对不删除或隐藏你的原聊天记录。',
          saveCheck('windowTrimEnabled')
        ),
        makeCheckRow(
          settings.showBubbleRecallBadge,
          '在我的聊天气泡里显示「📜 忆录已召回 N 条旧事」',
          '一眼知道插件真生效了，点开能看当轮详情；不改原消息、不用配正则。',
          saveCheck('showBubbleRecallBadge')
        ),
      ])
    );

    const advDetails = el('details', { className: `${CSS_PREFIX}-details`, open: isFull }, [
      el('summary', { className: `${CSS_PREFIX}-details-summary`, text: '⚙️ 进阶参数与自定义提示词' }),
    ]);

    const advBody = el('div', { className: `${CSS_PREFIX}-details-body` }, [
      el('div', { className: `${CSS_PREFIX}-grid-2` }, [
        makeField('必带最近几条旧事 (0-20)', el('input', { type: 'number', className: `${CSS_PREFIX}-input`, value: settings.recallRecentCount, onChange: saveNumber('recallRecentCount') })),
        makeField('最新几轮先不记 (防重摇)', el('input', { type: 'number', className: `${CSS_PREFIX}-input`, value: settings.deferLatest, onChange: saveNumber('deferLatest') })),
        makeField('满几条旧事自动切交火 (默认200)', el('input', { type: 'number', className: `${CSS_PREFIX}-input`, value: settings.crossfireThreshold, onChange: saveNumber('crossfireThreshold') })),
        makeField('交火粗筛保留条数 (默认40)', el('input', { type: 'number', className: `${CSS_PREFIX}-input`, value: settings.crossfireTopN, onChange: saveNumber('crossfireTopN') })),
      ]),
      makeField('旧事总字数上限（填 0 表示按条数完整带回、不截断）', el('input', { type: 'number', className: `${CSS_PREFIX}-input`, value: settings.recallMaxChars, onChange: saveNumber('recallMaxChars') })),
      makeCheckRow(settings.includeMvuSlimHint, '提醒主模型不要把长篇旧事重复堆进角色卡变量', '', saveCheck('includeMvuSlimHint')),
      makeField('右下角「忆录」浮球怎么显示', el('select', {
        className: `${CSS_PREFIX}-select`,
        onChange: e => { api.updateSettings({ floatingButtonMode: e.target.value }); syncFabVisibility(); },
      }, [
        el('option', { value: 'auto', selected: settings.floatingButtonMode === 'auto', text: '自动（玉匣接入入口后自动隐藏本浮球）' }),
        el('option', { value: 'hide_with_yuxia', selected: settings.floatingButtonMode === 'hide_with_yuxia', text: '检测到逍遥玉匣即隐藏本浮球' }),
        el('option', { value: 'always_show', selected: settings.floatingButtonMode === 'always_show', text: '一直显示右下角浮球' }),
        el('option', { value: 'always_hide', selected: settings.floatingButtonMode === 'always_hide', text: '一直隐藏（仅从玉匣或扩展设置打开）' }),
      ])),
    ]);

    const promptDetails = el('details', { className: `${CSS_PREFIX}-details` }, [
      el('summary', { className: `${CSS_PREFIX}-details-summary`, text: '📝 自定义副模型提示词（留空用内置默认）' }),
    ]);
    const promptBody = el('div', { className: `${CSS_PREFIX}-details-body` });
    for (const [key, label] of [
      ['summarize', '整理旧事提示词（含时间流逝与重要原话）'],
      ['recall', 'AI 时间逻辑召回提示词'],
      ['megaSummary', '经典模式合卷大总结提示词'],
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
            placeholder: DEFAULT_PROMPTS[key] || '',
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
  // Page 3: API 与模型（多套预设 + 完整模型参数 + 酒馆连接预设 + 拉取/测试 + 向量）
  // =========================================================================
  function renderApiPage(container) {
    const settings = api.getSettings();
    const secrets = api.getSecrets();
    const saveText = key => e => api.updateSettings({ [key]: e.target.value });
    const saveNum = key => e => api.updateSettings({ [key]: Number(e.target.value) });
    const saveCheck = key => e => { api.updateSettings({ [key]: e.target.checked }); refresh(); };

    container.appendChild(makePageIntro(
      'API 与模型设置',
      '支持保存多套副接口预设、微调温度与最大长度，或直接选用酒馆连接预设绕开跨域拦截。密钥只保存在本机浏览器。'
    ));

    // Multi-preset selector bar
    const presets = Array.isArray(settings.apiPresets) ? settings.apiPresets : [];
    const presetBox = el('section', { className: `${CSS_PREFIX}-card-box` }, [
      el('strong', { text: '多套 API 预设（一键切换不同中转站或模型）' }),
      el('div', { className: `${CSS_PREFIX}-toolbar` }, [
        el('select', {
          className: `${CSS_PREFIX}-select ${CSS_PREFIX}-flex-1`,
          onChange: e => {
            const chosen = presets.find(p => p.id === e.target.value);
            if (!chosen) return;
            api.updateSettings({
              activeApiPresetId: chosen.id,
              llmMode: chosen.llmMode,
              tavernProfileId: chosen.tavernProfileId || '',
              llmBaseUrl: chosen.llmBaseUrl || '',
              llmModel: chosen.llmModel || '',
              llmTemperature: chosen.llmTemperature,
              llmMaxTokens: chosen.llmMaxTokens,
              llmTimeoutSec: chosen.llmTimeoutSec,
              llmRetries: chosen.llmRetries,
            });
            // Sync preset's local key if stored
            const presetKey = secrets.presetKeys?.[chosen.id];
            if (presetKey !== undefined) {
              api.updateSecrets({ llmApiKey: presetKey });
            }
            uiState.apiFeedback = { ok: true, text: `已切换到预设「${chosen.name}」。` };
            refresh();
          },
        }, [
          el('option', { value: '', text: presets.length ? '— 选择已保存的 API 预设 —' : '— 还没有保存预设 —' }),
          ...presets.map(p => el('option', {
            value: p.id,
            selected: settings.activeApiPresetId === p.id,
            text: `${p.name}${settings.defaultApiPresetId === p.id ? ' ★默认' : ''}`,
          })),
        ]),
        settings.activeApiPresetId ? el('button', {
          type: 'button',
          className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-danger ${CSS_PREFIX}-btn-xs`,
          onClick: () => {
            const nextList = presets.filter(p => p.id !== settings.activeApiPresetId);
            api.updateSettings({
              apiPresets: nextList,
              activeApiPresetId: '',
              defaultApiPresetId: settings.defaultApiPresetId === settings.activeApiPresetId ? '' : settings.defaultApiPresetId,
            });
            refresh();
          },
        }, ['删除预设']) : null,
      ]),
      el('div', { className: `${CSS_PREFIX}-toolbar` }, [
        el('input', {
          type: 'text',
          className: `${CSS_PREFIX}-input ${CSS_PREFIX}-flex-1`,
          placeholder: '输入预设名（如：日常Flash / 强模型沙盘）后点保存',
          value: uiState.newPresetName,
          onInput: e => { uiState.newPresetName = e.target.value; },
        }),
        el('button', {
          type: 'button',
          className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs`,
          onClick: () => {
            const name = uiState.newPresetName.trim() || `预设 ${presets.length + 1}`;
            const cur = api.getSettings();
            const curSecrets = api.getSecrets();
            const id = `preset_${Date.now().toString(36)}`;
            const entry = {
              id,
              name,
              llmMode: cur.llmMode,
              tavernProfileId: cur.tavernProfileId,
              llmBaseUrl: cur.llmBaseUrl,
              llmModel: cur.llmModel,
              llmTemperature: cur.llmTemperature,
              llmMaxTokens: cur.llmMaxTokens,
              llmTimeoutSec: cur.llmTimeoutSec,
              llmRetries: cur.llmRetries,
            };
            api.updateSettings({
              apiPresets: [...presets, entry],
              activeApiPresetId: id,
            });
            if (curSecrets.llmApiKey) {
              api.updateSecrets({
                presetKeys: { ...(curSecrets.presetKeys || {}), [id]: curSecrets.llmApiKey },
              });
            }
            uiState.newPresetName = '';
            uiState.apiFeedback = { ok: true, text: `✅ 已保存为预设「${name}」（密钥已安全存在本机）。` };
            refresh();
          },
        }, ['保存当前配置为预设']),
      ]),
    ]);
    container.appendChild(presetBox);

    // 3 connection modes
    const makeConnCard = (modeId, title, desc) => el('button', {
      type: 'button',
      className: `${CSS_PREFIX}-choice-card ${CSS_PREFIX}-choice-compact ${settings.llmMode === modeId ? `${CSS_PREFIX}-choice-active` : ''}`,
      onClick: () => {
        api.updateSettings({ llmMode: modeId });
        uiState.apiFeedback = null;
        refresh();
      },
    }, [
      el('strong', { text: title }),
      el('div', { className: `${CSS_PREFIX}-muted`, text: desc }),
    ]);

    container.appendChild(
      el('div', { className: `${CSS_PREFIX}-grid-3` }, [
        makeConnCard('custom_openai', '独立副 API', '填中转站网址与密钥'),
        makeConnCard('tavern_profile', '酒馆连接预设', '走酒馆转发，免跨域'),
        makeConnCard('st_quiet', '借用当前模型', '零配置直接静默跑'),
      ])
    );

    const apiBox = el('section', { className: `${CSS_PREFIX}-card-box` });

    if (settings.llmMode === 'custom_openai') {
      apiBox.appendChild(makeField('接口网址（OpenAI 兼容格式）', el('input', {
        type: 'url',
        className: `${CSS_PREFIX}-input`,
        placeholder: '例如 https://api.openai.com/v1',
        value: settings.llmBaseUrl,
        onChange: saveText('llmBaseUrl'),
      })));
      apiBox.appendChild(makeField('API 密钥（仅存当前浏览器，绝不进聊天存档）', el('input', {
        type: 'password',
        className: `${CSS_PREFIX}-input`,
        placeholder: 'sk-...',
        value: secrets.llmApiKey,
        onChange: e => {
          const val = e.target.value;
          const nextPresetKeys = { ...(secrets.presetKeys || {}) };
          if (settings.activeApiPresetId) nextPresetKeys[settings.activeApiPresetId] = val;
          api.updateSecrets({ llmApiKey: val, presetKeys: nextPresetKeys });
        },
      })));
      apiBox.appendChild(makeField('模型名称（可点下方按钮自动拉取，也可手填）', el('input', {
        type: 'text',
        className: `${CSS_PREFIX}-input`,
        placeholder: '例如 gemini-2.5-flash / deepseek-chat',
        value: settings.llmModel,
        onChange: saveText('llmModel'),
      })));

      if (uiState.fetchedModels.length > 0) {
        apiBox.appendChild(
          makeField(`已拉取 ${uiState.fetchedModels.length} 个模型（点选填入）`, el('select', {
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
    } else if (settings.llmMode === 'tavern_profile') {
      const profiles = uiState.tavernProfiles || [];
      apiBox.appendChild(
        makeField('选择酒馆「连接管理」里的预设（由酒馆代发，天然解决跨域问题）', el('select', {
          className: `${CSS_PREFIX}-select`,
          onChange: saveText('tavernProfileId'),
        }, [
          el('option', { value: '', text: profiles.length ? '— 请选择酒馆连接预设 —' : '— 未检测到酒馆连接预设（点刷新或先在酒馆创建）—' }),
          ...profiles.map(p => el('option', {
            value: p.id,
            selected: settings.tavernProfileId === p.id,
            text: `${p.name}${p.model ? ` (${p.model})` : ''}`,
          })),
        ]))
      );
      apiBox.appendChild(
        el('div', { className: `${CSS_PREFIX}-toolbar` }, [
          el('button', {
            type: 'button',
            className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs`,
            onClick: () => {
              uiState.tavernProfiles = api.listTavernProfiles ? api.listTavernProfiles() : [];
              renderDrawer();
            },
          }, ['刷新酒馆预设列表']),
        ])
      );
    } else {
      apiBox.appendChild(el('div', { className: `${CSS_PREFIX}-muted`, text: '直接借用你酒馆当前主模型在后台静默运行，零配置可用。' }));
    }

    // Full Model Parameters (Temperature, Max Tokens, Timeout, Retries)
    apiBox.appendChild(
      el('div', { className: `${CSS_PREFIX}-grid-2` }, [
        makeField('温度（Temperature，0～2）', el('input', { type: 'number', step: '0.05', min: '0', max: '2', className: `${CSS_PREFIX}-input`, value: settings.llmTemperature, onChange: saveNum('llmTemperature') }), '默认 1（Gemini 等模型推荐）；小模型若老乱格式可降到 0.2～0.3'),
        makeField('最大回复长度（max_tokens）', el('input', { type: 'number', step: '1000', min: '256', max: '200000', className: `${CSS_PREFIX}-input`, value: settings.llmMaxTokens, onChange: saveNum('llmMaxTokens') }), '默认 60000，防止思考模型思考链过长被截断'),
        makeField('请求超时（秒）', el('input', { type: 'number', min: '10', max: '600', className: `${CSS_PREFIX}-input`, value: settings.llmTimeoutSec, onChange: saveNum('llmTimeoutSec') }), '默认 300 秒（思考模型或长文本更稳）'),
        makeField('失败自动重试次数（0～3）', el('input', { type: 'number', min: '0', max: '3', className: `${CSS_PREFIX}-input`, value: settings.llmRetries, onChange: saveNum('llmRetries') }), '遇到中转站抖动/429 自动重试'),
      ])
    );

    const actionBtns = [];
    if (settings.llmMode === 'custom_openai') {
      actionBtns.push(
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
              const hint = diagnoseError(res.error);
              uiState.apiFeedback = { ok: false, text: `❌ ${hint.title}：${hint.summary}（建议：${hint.steps[0]}）` };
            }
            renderDrawer();
          },
        }, ['拉取模型列表'])
      );
    }
    actionBtns.push(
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
          if (res.ok) {
            uiState.apiFeedback = { ok: true, text: `✅ 连接正常！（耗时 ${res.elapsedMs}ms，模型回复：${res.sample}）` };
          } else {
            const hint = diagnoseError(res.error);
            uiState.apiFeedback = { ok: false, text: `❌ ${hint.title}：${hint.summary}（建议：${hint.steps[0]}）` };
          }
          renderDrawer();
        },
      }, ['测试连接']),
      el('button', {
        type: 'button',
        className: `${CSS_PREFIX}-btn`,
        disabled: uiState.apiBusy,
        onClick: () => {
          api.updateSettings({
            llmTemperature: DEFAULT_SETTINGS.llmTemperature,
            llmMaxTokens: DEFAULT_SETTINGS.llmMaxTokens,
            llmTimeoutSec: DEFAULT_SETTINGS.llmTimeoutSec,
            llmRetries: DEFAULT_SETTINGS.llmRetries,
          });
          uiState.apiFeedback = {
            ok: true,
            text: `✅ 已恢复推荐默认参数：温度 ${DEFAULT_SETTINGS.llmTemperature} ｜ 最大长度 ${DEFAULT_SETTINGS.llmMaxTokens} ｜ 超时 ${DEFAULT_SETTINGS.llmTimeoutSec} 秒 ｜ 重试 ${DEFAULT_SETTINGS.llmRetries} 次。`,
          };
          refresh();
        },
      }, ['恢复推荐默认参数'])
    );
    apiBox.appendChild(el('div', { className: `${CSS_PREFIX}-toolbar` }, actionBtns));

    if (uiState.apiFeedback) {
      apiBox.appendChild(
        el('div', {
          className: `${CSS_PREFIX}-feedback ${uiState.apiFeedback.ok ? `${CSS_PREFIX}-feedback-ok` : `${CSS_PREFIX}-feedback-err`}`,
          text: uiState.apiFeedback.text,
        })
      );
    }
    container.appendChild(apiBox);

    // Optional Vector API (Embedding / Rerank)
    const vecDetails = el('details', { className: `${CSS_PREFIX}-details`, open: settings.recallMode === 'vector_only' || settings.vectorCoarseEnabled }, [
      el('summary', {
        className: `${CSS_PREFIX}-details-summary`,
        text: `🔎 向量接口（满 200 条交火 / 纯向量模式用${settings.vectorCoarseEnabled ? ' · 已开启' : ''}）`,
      }),
    ]);
    vecDetails.appendChild(
      el('div', { className: `${CSS_PREFIX}-details-body` }, [
        el('div', { className: `${CSS_PREFIX}-muted`, text: '不填完全不影响使用；填了 Embedding / Rerank 后，满 200 条交火或纯向量模式会自动启用语义检索。' }),
        makeCheckRow(settings.vectorCoarseEnabled, '启用向量语义粗筛（交火第一阶段）', '', saveCheck('vectorCoarseEnabled')),
        el('div', { className: `${CSS_PREFIX}-grid-2` }, [
          makeField('Embedding 网址', el('input', { type: 'url', className: `${CSS_PREFIX}-input`, placeholder: '留空则不用', value: settings.embeddingBaseUrl, onChange: saveText('embeddingBaseUrl') })),
          makeField('Embedding 模型名', el('input', { type: 'text', className: `${CSS_PREFIX}-input`, placeholder: '例如 bge-m3', value: settings.embeddingModel, onChange: saveText('embeddingModel') })),
          makeField('Embedding 密钥（留空共用上面密钥）', el('input', { type: 'password', className: `${CSS_PREFIX}-input`, value: secrets.embeddingApiKey, onChange: e => api.updateSecrets({ embeddingApiKey: e.target.value }) })),
          makeField('Rerank 网址（可选）', el('input', { type: 'url', className: `${CSS_PREFIX}-input`, placeholder: '可留空', value: settings.rerankBaseUrl, onChange: saveText('rerankBaseUrl') })),
          makeField('Rerank 模型名（可选）', el('input', { type: 'text', className: `${CSS_PREFIX}-input`, placeholder: '例如 bge-reranker-v2-m3', value: settings.rerankModel, onChange: saveText('rerankModel') })),
          makeField('Rerank 密钥（仅存本机）', el('input', { type: 'password', className: `${CSS_PREFIX}-input`, value: secrets.rerankApiKey, onChange: e => api.updateSecrets({ rerankApiKey: e.target.value }) })),
        ]),
      ])
    );
    container.appendChild(vecDetails);
  }

  // =========================================================================
  // Page 4: 江湖沙盘（镜头外活江湖推演）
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
      '时间跨过几天或从真实世界醒来时，自动推演镜头外其他红颜去哪了、江湖又传出什么新风声（绝不会把人强行吸进你屋里）。'
    ));

    container.appendChild(
      el('section', { className: `${CSS_PREFIX}-card-box` }, [
        el('div', { className: `${CSS_PREFIX}-status-line` }, [
          el('strong', { text: seed ? `✅ 已连上《${seed.title || '逍遥·似梦非梦'}》世界设定` : '普通卡模式（可手写简要背景）' }),
          el('span', { className: `${CSS_PREFIX}-badge`, text: `本会话 ${sessionRuns} / ${settings.worldSimMaxRunsPerSession}` }),
        ]),
        el('div', {
          className: `${CSS_PREFIX}-muted`,
          text: `上次推演：${ws.lastSimLunarDate || '还没有'} ｜ 距今：${dist.diffDays !== null ? `${dist.diffDays} 天` : '—'} ｜ 当前：${mvu.lunarDate || '未记日'}`,
        }),
        makeCheckRow(
          settings.worldSimEnabled,
          '开启后台江湖自动流转',
          '默认关闭，建议先点下面「免费看一眼」确认无误后再开。',
          e => { api.updateSettings({ worldSimEnabled: e.target.checked }); refresh(); }
        ),
      ])
    );

    const makeIntensityCard = (id, title, desc) => el('button', {
      type: 'button',
      className: `${CSS_PREFIX}-choice-card ${CSS_PREFIX}-choice-compact ${settings.worldSimIntensity === id ? `${CSS_PREFIX}-choice-active` : ''}`,
      onClick: () => { api.updateSettings({ worldSimIntensity: id }); refresh(); },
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
        makeField('变动怎么生效', el('select', { className: `${CSS_PREFIX}-select`, onChange: saveText('worldSimApplyMode') }, [
          el('option', { value: 'preview', selected: settings.worldSimApplyMode === 'preview', text: '先看变动对照表，点头再改（推荐）' }),
          el('option', { value: 'auto', selected: settings.worldSimApplyMode === 'auto', text: '自动更新（随时可一键撤销）' }),
        ])),
        makeField('每过几天自动推一次', el('input', { type: 'number', className: `${CSS_PREFIX}-input`, value: settings.worldSimTriggerDays, onChange: saveNumber('worldSimTriggerDays') })),
      ]),
      makeCheckRow(settings.worldSimTriggerOnRealmReturn, '从真实世界醒回梦世界时自动推一次', '', e => { api.updateSettings({ worldSimTriggerOnRealmReturn: e.target.checked }); refresh(); }),
      makeField('我想遇到的风声或避雷（选填）', el('textarea', {
        className: `${CSS_PREFIX}-textarea`,
        rows: 2,
        placeholder: '比如：想打听铺面招租或沉船奇门谱的消息，避开强迫虐恋……',
        value: settings.worldSimExpectations,
        onChange: saveText('worldSimExpectations'),
      })),
      makeField('沙盘专用强模型（选填，留空就用日常副模型）', el('input', {
        type: 'text',
        className: `${CSS_PREFIX}-input`,
        placeholder: '例如 gemini-2.5-pro',
        value: settings.worldSimModel,
        onChange: saveText('worldSimModel'),
      })),
    ]);

    if (!seed) {
      simForm.appendChild(makeField('自定义世界背景（选填，普通卡手写）', el('textarea', {
        className: `${CSS_PREFIX}-textarea`,
        rows: 3,
        value: settings.customWorldFramework,
        onChange: saveText('customWorldFramework'),
      })));
    }

    simForm.appendChild(
      el('div', { className: `${CSS_PREFIX}-toolbar` }, [
        el('button', {
          type: 'button',
          className: `${CSS_PREFIX}-btn`,
          onClick: () => {
            uiState.worldSimPreviewData = buildWorldSimPreview({ chat, store, settings: api.getSettings(), mvu, seed, tavernHelper: api.getTavernHelper() });
            renderDrawer();
          },
        }, ['免费看一眼（0 消耗）']),
        el('button', {
          type: 'button',
          className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-primary`,
          onClick: async () => {
            const res = await api.triggerManualWorldSim();
            if (res?.status === 'error') setErrorAlert(res.error);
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
            el('strong', { text: '免费预览结果（未扣额度）' }),
            el('button', { type: 'button', className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs`, onClick: () => { uiState.worldSimPreviewData = null; renderDrawer(); } }, ['收起']),
          ]),
          el('div', { className: `${CSS_PREFIX}-muted`, text: `将使用模型：${p.effectiveModel || '酒馆当前模型'} ｜ 预计发送约 ${p.estimatedInputChars} 字` }),
          el('div', { className: `${CSS_PREFIX}-muted`, text: `候选镜头外角色（${p.offscreenHeroines.length}人）：${p.offscreenHeroines.map(h => h.name).join('、') || '暂无'}` }),
        ])
      );
    }

    if (uiState.pendingWorldSimProposal) {
      const prop = uiState.pendingWorldSimProposal;
      const box = el('section', { className: `${CSS_PREFIX}-card-box ${CSS_PREFIX}-warn-box` }, [
        el('strong', { text: `待你确认的江湖新动向（${prop.lunarDate || `第 ${prop.floorIndex} 楼`}）` }),
        el('div', { className: `${CSS_PREFIX}-muted`, text: prop.echoSummary || '' }),
      ]);
      for (const patch of prop.patches || []) {
        const oldText = Array.isArray(patch.oldValue) ? `原 ${patch.oldValue.length} 条` : String(patch.oldValue ?? '空');
        const newText = patch.addedEntry ? `新增：${patch.addedEntry}` : String(patch.newValue ?? '');
        box.appendChild(el('div', { className: `${CSS_PREFIX}-diff-row` }, [
          el('div', { className: `${CSS_PREFIX}-field-label`, text: patch.path }),
          el('div', { className: `${CSS_PREFIX}-diff-val`, text: `${oldText} → ${newText}` }),
        ]));
      }
      box.appendChild(el('div', { className: `${CSS_PREFIX}-toolbar` }, [
        prop.patches?.length ? el('button', {
          type: 'button',
          className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-primary ${CSS_PREFIX}-btn-xs`,
          onClick: async () => { await api.confirmWorldSimProposal(prop); uiState.pendingWorldSimProposal = null; refresh(); },
        }, ['确认应用这些变动']) : null,
        el('button', { type: 'button', className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs`, onClick: () => { uiState.pendingWorldSimProposal = null; refresh(); } }, ['这次不用']),
      ]));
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
              !entry.undone ? el('button', { type: 'button', className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs`, onClick: async () => { await api.undoWorldSim(entry.id); refresh(); } }, ['撤销这次变动']) : null,
            ]),
            el('div', { className: `${CSS_PREFIX}-event-summary`, text: entry.echoSummary || '已更新镜头外江湖动态。' }),
          ])
        );
      }
    }
    container.appendChild(historyBox);
  }

  // =========================================================================
  // Page 5: GM 调度与古风百物（补齐 v2.1 可视化入口）
  // =========================================================================
  function renderGmEffectsPage(container) {
    const settings = api.getSettings();
    const store = api.getStore();
    const chat = api.getChat();
    const mvu = readMvuSnapshot(chat, { tavernHelper: api.getTavernHelper() });
    const gm = ensureGmState(store);
    const effects = ensureEffectsList(store);

    container.appendChild(makePageIntro(
      'GM 天机调度与百物状态',
      '可随时抽一条江湖突发插曲加戏（不预设结局），也可给在场角色挂上带时序衰减的古风器物或药效（不挂时零占用）。'
    ));

    // GM Event Director card
    const blockedTags = new Set(Array.isArray(settings.gmBlockedTags) ? settings.gmBlockedTags : []);
    const gmBox = el('section', { className: `${CSS_PREFIX}-card-box` }, [
      el('div', { className: `${CSS_PREFIX}-status-line` }, [
        el('strong', { text: '🎲 GM 江湖天机调度' }),
        el('span', { className: `${CSS_PREFIX}-badge`, text: gm.activeHook ? '本轮已挂载天机' : '待命中' }),
      ]),
      el('div', { className: `${CSS_PREFIX}-grid-2` }, [
        makeCheckRow(settings.gmEnabled, '启用自动概率触发', '', e => { api.updateSettings({ gmEnabled: e.target.checked }); refresh(); }),
        makeCheckRow(settings.gmPaused, '暂时静默（暂停自动触发）', '', e => { api.updateSettings({ gmPaused: e.target.checked }); refresh(); }),
      ]),
      makeField('每轮自动触发概率（0～100%）', el('input', {
        type: 'number',
        min: '0',
        max: '100',
        className: `${CSS_PREFIX}-input`,
        value: settings.gmDrawProbability,
        onChange: e => api.updateSettings({ gmDrawProbability: Number(e.target.value) }),
      })),
      el('div', { className: `${CSS_PREFIX}-field` }, [
        el('label', { className: `${CSS_PREFIX}-field-label`, text: '全局避雷标签（点亮即永不触发）' }),
        el('div', { className: `${CSS_PREFIX}-filter-row` }, GM_TABOO_TAGS.map(tag => el('button', {
          type: 'button',
          className: `${CSS_PREFIX}-chip ${blockedTags.has(tag) ? `${CSS_PREFIX}-chip-active` : ''}`,
          onClick: () => {
            if (blockedTags.has(tag)) blockedTags.delete(tag);
            else blockedTags.add(tag);
            api.updateSettings({ gmBlockedTags: [...blockedTags] });
            refresh();
          },
        }, [blockedTags.has(tag) ? `🚫 ${tag}` : tag]))),
      ]),
      el('div', { className: `${CSS_PREFIX}-grid-2` }, [
        makeField('抽取体量', el('select', { className: `${CSS_PREFIX}-select`, onChange: e => { uiState.gmScale = e.target.value; } }, Object.values(GM_SCALES).map(s => el('option', { value: s.id, selected: uiState.gmScale === s.id, text: `${s.label} — ${s.desc}` })))),
        makeField('驱动方式', el('select', { className: `${CSS_PREFIX}-select`, onChange: e => { uiState.gmDriver = e.target.value; } }, Object.values(GM_DRIVERS).map(d => el('option', { value: d.id, selected: uiState.gmDriver === d.id, text: `${d.label} — ${d.desc}` })))),
      ]),
      el('div', { className: `${CSS_PREFIX}-toolbar` }, [
        el('button', {
          type: 'button',
          className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-primary`,
          onClick: () => {
            uiState.gmDraftHook = api.drawGmEvent({ scale: uiState.gmScale, driver: uiState.gmDriver });
            renderDrawer();
          },
        }, ['抽一条天机插曲']),
        gm.activeHook ? el('button', {
          type: 'button',
          className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-danger`,
          onClick: () => { api.clearGmHook(); refresh(); },
        }, ['清除本轮已挂载天机']) : null,
      ]),
    ]);

    if (uiState.gmDraftHook) {
      const h = uiState.gmDraftHook;
      gmBox.appendChild(
        el('div', { className: `${CSS_PREFIX}-event-card ${CSS_PREFIX}-pinned` }, [
          el('strong', { text: `抽中：${h.title}` }),
          el('div', { className: `${CSS_PREFIX}-event-summary`, text: h.prompt }),
          el('div', { className: `${CSS_PREFIX}-toolbar` }, [
            el('button', {
              type: 'button',
              className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-primary ${CSS_PREFIX}-btn-xs`,
              onClick: () => { api.injectGmHook(h, false); uiState.gmDraftHook = null; refresh(); },
            }, ['本轮生效一次']),
            el('button', {
              type: 'button',
              className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs`,
              onClick: () => { api.injectGmHook(h, true); uiState.gmDraftHook = null; refresh(); },
            }, ['持续锁定']),
            el('button', {
              type: 'button',
              className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs`,
              onClick: () => { uiState.gmDraftHook = null; renderDrawer(); },
            }, ['换一条']),
          ]),
        ])
      );
    }

    if (gm.activeHook) {
      gmBox.appendChild(
        el('div', { className: `${CSS_PREFIX}-feedback ${CSS_PREFIX}-feedback-ok`, text: `当前已挂载：${gm.activeHook.title}${gm.activeHook.locked ? '（持续锁定）' : '（本轮一次）'} — ${gm.activeHook.prompt}` })
      );
    }
    container.appendChild(gmBox);

    // Ancient Wuxia Effects card
    const fxBox = el('section', { className: `${CSS_PREFIX}-card-box` }, [
      el('div', { className: `${CSS_PREFIX}-status-line` }, [
        el('strong', { text: `🏮 古风器物与医毒药效（生效中 ${effects.length} 项）` }),
      ]),
      el('div', {
        className: `${CSS_PREFIX}-muted`,
        text: '生效方式：点「挂上」后，从你发出的下一轮消息起自动注入给主模型（剧情开始前或进行中都可随时挂上/移除；不会改原聊天记录；生效 0 项时零上下文消耗）。',
      }),
      mvu.isXiaoyaoCard ? el('div', {
        className: `${CSS_PREFIX}-muted`,
        text: `已联动本卡 MVU 核验：当前地点「${mvu.location || '未明确'}」｜背包已识别 ${mvu.playerItems?.length || 0} 件物什（会标出是否背包已有或场所可得，防止凭空变出道具）。`,
      }) : null,
      makeField('作用对象（留空默认首位在场角色，无人时填「玩家」）', el('input', {
        type: 'text',
        className: `${CSS_PREFIX}-input`,
        placeholder: mvu.presentActors.length ? `当前在场：${mvu.presentActors.join('、')}` : '输入角色名（留空默认：玩家）',
        value: uiState.effectTarget,
        onInput: e => { uiState.effectTarget = e.target.value; },
      })),
      el('div', { className: `${CSS_PREFIX}-filter-row` }, EFFECT_CATEGORIES.map(cat => el('button', {
        type: 'button',
        className: `${CSS_PREFIX}-chip ${uiState.effectCategory === cat.id ? `${CSS_PREFIX}-chip-active` : ''}`,
        onClick: () => { uiState.effectCategory = cat.id; renderDrawer(); },
      }, [cat.label]))),
    ]);

    if (uiState.effectNotice) {
      fxBox.appendChild(
        el('div', {
          className: `${CSS_PREFIX}-feedback ${uiState.effectNotice.ok ? `${CSS_PREFIX}-feedback-ok` : `${CSS_PREFIX}-feedback-warn`}`,
          text: uiState.effectNotice.text,
        })
      );
    }

    const presetsInCat = WUXIA_EFFECT_PRESETS.filter(p => p.category === uiState.effectCategory);
    const presetList = el('div', { className: `${CSS_PREFIX}-grid-2` });
    for (const p of presetsInCat) {
      const ground = checkEffectMvuPlausibility(p, mvu);
      const badgeClass = ground.tone === 'ok'
        ? `${CSS_PREFIX}-badge ${CSS_PREFIX}-badge-ok`
        : ground.tone === 'warn'
          ? `${CSS_PREFIX}-badge ${CSS_PREFIX}-badge-warn`
          : `${CSS_PREFIX}-badge`;
      const badgePrefix = ground.tone === 'ok' ? '✅ ' : (ground.tone === 'warn' ? '⚠️ ' : '🏮 ');
      presetList.appendChild(
        el('div', { className: `${CSS_PREFIX}-event-card` }, [
          el('div', { className: `${CSS_PREFIX}-status-line` }, [
            el('strong', { text: p.name }),
            el('button', {
              type: 'button',
              className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-primary ${CSS_PREFIX}-btn-xs`,
              onClick: () => {
                const actor = uiState.effectTarget.trim() || (mvu.presentActors[0] || '玩家');
                const added = api.addEffect({ ...p, actor });
                if (added) {
                  uiState.effectNotice = ground.status === 'ungrounded'
                    ? { ok: false, text: `⚠️ 已为「${actor}」挂上「${p.name}」（下轮生效）。提示：${ground.advice}` }
                    : { ok: true, text: `✅ 已为「${actor}」挂上「${p.name}」，从你发出的下一轮消息起自动注入生效。` };
                }
                refresh();
              },
            }, ['挂上']),
          ]),
          mvu.isXiaoyaoCard ? el('div', { className: `${CSS_PREFIX}-event-tags` }, [
            el('span', { className: badgeClass, text: `${badgePrefix}${ground.label}` }),
          ]) : null,
          el('div', { className: `${CSS_PREFIX}-muted`, text: p.detail }),
        ])
      );
    }
    fxBox.appendChild(presetList);

    if (effects.length > 0) {
      fxBox.appendChild(el('strong', { text: '当前生效中的状态（下轮自动带入，随时可移除）' }));
      for (const ef of effects) {
        const total = ef.totalTurns ?? ef.durationTurns;
        const stageText = ef.timed
          ? ` · ${computeMedicineStage(ef.remainingTurns, total)}（余 ${ef.remainingTurns}/${total} 轮）`
          : ' · 持续生效';
        const actorName = ef.actor || ef.target || '';
        fxBox.appendChild(
          el('div', { className: `${CSS_PREFIX}-log-row` }, [
            el('div', { className: `${CSS_PREFIX}-status-line` }, [
              el('strong', { text: `${ef.name}${actorName ? ` → ${actorName}` : ''}${stageText}` }),
              el('button', {
                type: 'button',
                className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-danger ${CSS_PREFIX}-btn-xs`,
                onClick: () => {
                  api.removeEffect(ef.id);
                  uiState.effectNotice = { ok: true, text: `已移除「${ef.name}」。` };
                  refresh();
                },
              }, ['移除']),
            ]),
            el('div', { className: `${CSS_PREFIX}-muted`, text: ef.detail }),
          ])
        );
      }
    }
    container.appendChild(fxBox);
  }

  // =========================================================================
  // Page 6: 护航与数据（MVU防漏更 + 备份导入导出 + 中文错误诊断日志）
  // =========================================================================
  function renderGuardDataPage(container) {
    const settings = api.getSettings();
    const store = api.getStore();

    container.appendChild(makePageIntro(
      '防漏更护航、数据备份与排障日志',
      '帮轻量模型查漏补缺，随时备份/恢复旧事录；任何报错都会在这里给出大白话原因和处理步骤。'
    ));

    // 1. MVU Guard controls
    container.appendChild(
      el('section', { className: `${CSS_PREFIX}-card-box` }, [
        el('strong', { text: '轻量模型 MVU 防漏更护航' }),
        makeCheckRow(
          settings.mvuGuardEnabled,
          '开启自动防漏更检查',
          '平时零消耗本地初筛，怀疑漏改银两、位置、在场或行囊道具增减时才叫副模型核对。',
          e => { api.updateSettings({ mvuGuardEnabled: e.target.checked }); refresh(); }
        ),
        makeField('发现漏改后怎么处理', el('select', {
          className: `${CSS_PREFIX}-select`,
          onChange: e => { api.updateSettings({ mvuGuardMode: e.target.value }); refresh(); },
        }, [
          el('option', { value: 'suggest', selected: settings.mvuGuardMode === 'suggest', text: '弹出对照表，我点头后再补（推荐）' }),
          el('option', { value: 'auto', selected: settings.mvuGuardMode === 'auto', text: '自动补上（随时可撤销）' }),
        ])),
      ])
    );

    if (uiState.pendingGuardProposal?.patches?.length) {
      const { floorIndex, patches } = uiState.pendingGuardProposal;
      const chosenSet = new Set(patches.map((_, idx) => idx));
      const box = el('section', { className: `${CSS_PREFIX}-card-box ${CSS_PREFIX}-warn-box` }, [
        el('strong', { text: `第 ${floorIndex} 楼 · 疑似漏改对照表` }),
      ]);
      patches.forEach((patch, idx) => {
        box.appendChild(el('div', { className: `${CSS_PREFIX}-diff-row` }, [
          el('label', { className: `${CSS_PREFIX}-check-label` }, [
            el('input', {
              type: 'checkbox',
              checked: true,
              onChange: e => { if (e.target.checked) chosenSet.add(idx); else chosenSet.delete(idx); },
            }),
            ` ${patch.path}`,
          ]),
          el('div', { className: `${CSS_PREFIX}-diff-val`, text: `${String(patch.oldValue ?? '空')} → ${String(patch.newValue)}` }),
          patch.reason ? el('div', { className: `${CSS_PREFIX}-muted`, text: `原因：${patch.reason}` }) : null,
        ]));
      });
      box.appendChild(el('div', { className: `${CSS_PREFIX}-toolbar` }, [
        el('button', {
          type: 'button',
          className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-primary ${CSS_PREFIX}-btn-xs`,
          onClick: async () => { await api.confirmGuardPatches(floorIndex, patches.filter((_, idx) => chosenSet.has(idx))); uiState.pendingGuardProposal = null; refresh(); },
        }, ['确认补录']),
        el('button', { type: 'button', className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs`, onClick: () => { uiState.pendingGuardProposal = null; refresh(); } }, ['忽略']),
      ]));
      container.appendChild(box);
    }

    if (store.guardAuditLog.length > 0) {
      const auditBox = el('section', { className: `${CSS_PREFIX}-card-box` }, [
        el('strong', { text: '已补录记录（可撤销）' }),
      ]);
      for (const entry of store.guardAuditLog.slice(0, 6)) {
        auditBox.appendChild(el('div', { className: `${CSS_PREFIX}-log-row` }, [
          el('div', { className: `${CSS_PREFIX}-status-line` }, [
            el('span', { text: `${formatTime(entry.ts)} · 第 ${entry.floorIndex} 楼补录 ${entry.applied.length} 项${entry.undone ? '（已撤销）' : ''}` }),
            !entry.undone ? el('button', { type: 'button', className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs`, onClick: async () => { await api.undoGuardAudit(entry.id); refresh(); } }, ['撤销']) : null,
          ]),
        ]));
      }
      container.appendChild(auditBox);
    }

    // 2. Backup & Restore (zero secrets exported)
    const fileInput = el('input', {
      type: 'file',
      accept: '.json,application/json',
      className: `${CSS_PREFIX}-hidden`,
      onChange: async e => {
        const file = e.target.files?.[0];
        if (!file) return;
        try {
          const text = await file.text();
          const parsed = JSON.parse(text);
          const res = api.importMemoryBackupData(parsed);
          uiState.dataFeedback = res.ok
            ? { ok: true, text: `✅ 已成功导入 ${res.importedCount} 条旧事备份！` }
            : { ok: false, text: `❌ 导入失败：${res.error}` };
        } catch (err) {
          uiState.dataFeedback = { ok: false, text: `❌ 文件不是合法的 JSON 备份：${err.message}` };
        }
        e.target.value = '';
        refresh();
      },
    });

    const dataBox = el('section', { className: `${CSS_PREFIX}-card-box` }, [
      el('strong', { text: '数据备份与导入（绝不导出 API 密钥）' }),
      fileInput,
      el('div', { className: `${CSS_PREFIX}-toolbar` }, [
        el('button', {
          type: 'button',
          className: `${CSS_PREFIX}-btn`,
          onClick: () => {
            downloadJsonFile(`xiaoyao-memory-backup-${Date.now()}.json`, api.exportMemoryBackupData());
            uiState.dataFeedback = { ok: true, text: '✅ 已导出当前聊天的旧事录备份文件。' };
            renderDrawer();
          },
        }, ['导出旧事录备份']),
        el('button', {
          type: 'button',
          className: `${CSS_PREFIX}-btn`,
          onClick: () => fileInput.click(),
        }, ['导入旧事录备份']),
        el('button', {
          type: 'button',
          className: `${CSS_PREFIX}-btn`,
          onClick: () => {
            downloadJsonFile(`xiaoyao-settings-${Date.now()}.json`, api.exportSettingsData());
            uiState.dataFeedback = { ok: true, text: '✅ 已导出插件设置（已自动剔除全部密钥）。' };
            renderDrawer();
          },
        }, ['导出设置（无密钥）']),
      ]),
    ]);
    if (uiState.dataFeedback) {
      dataBox.appendChild(el('div', {
        className: `${CSS_PREFIX}-feedback ${uiState.dataFeedback.ok ? `${CSS_PREFIX}-feedback-ok` : `${CSS_PREFIX}-feedback-err`}`,
        text: uiState.dataFeedback.text,
      }));
    }
    container.appendChild(dataBox);

    // 3. Diagnostic logs with plain-Chinese error translator + export
    const isErrorLog = log => /error/i.test(log.type || '') || /失败|异常|拒答/.test(log.message || '');
    const visibleLogs = (store.logs || []).filter(log => uiState.logFilter === 'all' || isErrorLog(log));

    const logBox = el('section', { className: `${CSS_PREFIX}-card-box` }, [
      el('div', { className: `${CSS_PREFIX}-status-line` }, [
        el('strong', { text: `运行与排障日志（共 ${store.logs.length} 条）` }),
        el('div', { className: `${CSS_PREFIX}-toolbar` }, [
          el('button', {
            type: 'button',
            className: `${CSS_PREFIX}-chip ${uiState.logFilter === 'all' ? `${CSS_PREFIX}-chip-active` : ''}`,
            onClick: () => { uiState.logFilter = 'all'; renderDrawer(); },
          }, ['全部']),
          el('button', {
            type: 'button',
            className: `${CSS_PREFIX}-chip ${uiState.logFilter === 'errors' ? `${CSS_PREFIX}-chip-active` : ''}`,
            onClick: () => { uiState.logFilter = 'errors'; renderDrawer(); },
          }, [`只看报错 (${(store.logs || []).filter(isErrorLog).length})`]),
          el('button', {
            type: 'button',
            className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs`,
            onClick: () => downloadJsonFile(`xiaoyao-logs-${Date.now()}.json`, { exportedAt: new Date().toISOString(), logs: store.logs }),
          }, ['导出脱敏日志']),
        ]),
      ]),
    ]);

    if (visibleLogs.length === 0) {
      logBox.appendChild(el('div', { className: `${CSS_PREFIX}-empty`, text: uiState.logFilter === 'errors' ? '太棒了，目前没有任何报错！' : '暂无运行记录。' }));
    } else {
      for (const log of visibleLogs.slice(0, 30)) {
        const typeLabel = LOG_TYPE_LABELS[log.type] || 'ℹ️ 记录';
        const rowChildren = [
          el('div', { className: `${CSS_PREFIX}-status-line` }, [
            el('strong', { text: typeLabel }),
            el('span', { className: `${CSS_PREFIX}-muted`, text: formatTime(log.ts) }),
          ]),
          el('div', { className: `${CSS_PREFIX}-event-summary`, text: log.message }),
        ];
        if (isErrorLog(log)) {
          const hint = diagnoseError(log.message);
          rowChildren.push(
            el('div', { className: `${CSS_PREFIX}-hint-card` }, [
              el('strong', { text: `💡 诊断：${hint.title}` }),
              el('div', { className: `${CSS_PREFIX}-muted`, text: hint.summary }),
              ...hint.steps.map((s, idx) => el('div', { className: `${CSS_PREFIX}-muted`, text: `${idx + 1}. ${s}` })),
            ])
          );
        }
        logBox.appendChild(el('div', { className: `${CSS_PREFIX}-log-row` }, rowChildren));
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
    setErrorAlert,
    setPendingGuardProposal,
    setPendingWorldSimProposal,
  };
}
