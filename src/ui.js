/**
 * Lightweight, accessible, XSS-safe UI layer for 逍遥忆录 (st-mvu-memory-bridge).
 * STRICT RED LINE: Every DOM element uses document.createElement + textContent.
 * Zero innerHTML interpolation with user, chat, or model data.
 */

import { CSS_PREFIX, DEFAULT_PROMPTS } from './constants.js';
import { computeLunarDistance } from './lunar-time.js';
import { readMvuSnapshot } from './mvu-reader.js';
import { buildWorldSimPreview, readWorldSimSeed } from './world-sim.js';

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
    } else if (k === 'checked' || k === 'disabled' || k === 'value' || k === 'selected') {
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

export function createUiController(api) {
  const uiState = {
    open: false,
    activeTab: 'cards', // 'cards' | 'worldsim' | 'settings' | 'guard'
    searchQuery: '',
    cardFilter: 'all', // 'all' | 'pinned' | 'open' | 'trash'
    editingCardId: null, // null | '__new__' | card.id
    showArchivePreview: false,
    pendingGuardProposal: null, // { floorIndex, patches }
    pendingWorldSimProposal: null, // { floorIndex, lunarDate, patches, echoSummary, ... }
    worldSimPreviewData: null, // free preview snapshot
    busyBanner: null, // { text, canCancel }
    externalFabHidden: false,
  };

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
    // 'auto': hide when 逍遥玉匣 explicitly takes over trigger or requests hiding
    return uiState.externalFabHidden || isYuxiaMemoryTriggerPresent();
  }

  function syncFabVisibility() {
    if (!fabButton) return;
    fabButton.classList.toggle(`${CSS_PREFIX}-hidden`, shouldHideFab());
  }

  let settingsMount = null;
  let rootContainer = null;
  let fabButton = null;
  let drawerEl = null;
  let toastContainer = null;
  let bodyContainer = null;
  let tabButtons = {};

  function mount() {
    if (typeof document === 'undefined') return;
    unmount();

    // 1. Settings panel inside SillyTavern #extensions_settings2
    const hostSettings = document.getElementById('extensions_settings2')
      || document.getElementById('extensions_settings');
    if (hostSettings) {
      settingsMount = el('div', { id: `${CSS_PREFIX}-settings-block`, className: `${CSS_PREFIX}-st-block` });
      hostSettings.appendChild(settingsMount);
      renderHostSettingsBlock();
    }

    // 2. Floating container (FAB + status pill + drawer)
    rootContainer = el('div', { id: `${CSS_PREFIX}-root`, className: `${CSS_PREFIX}-root` });
    toastContainer = el('div', { className: `${CSS_PREFIX}-toast-stack` });

    fabButton = el('button', {
      type: 'button',
      className: `${CSS_PREFIX}-fab`,
      title: '打开逍遥忆录（记忆与 MVU 护航）',
      onClick: () => toggleDrawer(),
    }, ['忆录']);

    drawerEl = el('aside', {
      className: `${CSS_PREFIX}-drawer ${CSS_PREFIX}-hidden`,
      role: 'dialog',
      'aria-label': '逍遥忆录面板',
    });

    const header = el('div', { className: `${CSS_PREFIX}-header` }, [
      el('div', { className: `${CSS_PREFIX}-title-wrap` }, [
        el('strong', { className: `${CSS_PREFIX}-title`, text: '逍遥忆录 v2' }),
        el('span', { className: `${CSS_PREFIX}-subtitle`, text: '记忆召回 · MVU 护航 · 活江湖沙盘' }),
      ]),
      el('button', {
        type: 'button',
        className: `${CSS_PREFIX}-icon-btn`,
        title: '关闭面板',
        onClick: () => toggleDrawer(false),
      }, ['✕']),
    ]);

    const tabBar = el('nav', { className: `${CSS_PREFIX}-tabs` }, [
      makeTabBtn('cards', '旧事录'),
      makeTabBtn('worldsim', '江湖沙盘'),
      makeTabBtn('settings', '召回与模型'),
      makeTabBtn('guard', '护航与日志'),
    ]);

    bodyContainer = el('div', { className: `${CSS_PREFIX}-body` });
    drawerEl.appendChild(header);
    drawerEl.appendChild(tabBar);
    drawerEl.appendChild(bodyContainer);

    rootContainer.appendChild(toastContainer);
    rootContainer.appendChild(fabButton);
    rootContainer.appendChild(drawerEl);
    document.body.appendChild(rootContainer);
    syncFabVisibility();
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
    if (targetTab && ['cards', 'worldsim', 'settings', 'guard'].includes(targetTab)) {
      uiState.activeTab = targetTab;
    }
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
    if (uiState.open && uiState.activeTab === 'guard') {
      renderDrawer();
    }
  }

  function setPendingWorldSimProposal(proposal) {
    uiState.pendingWorldSimProposal = proposal;
    renderToastStack();
    if (uiState.open && uiState.activeTab === 'worldsim') {
      renderDrawer();
    }
  }

  function refresh() {
    renderHostSettingsBlock();
    syncFabVisibility();
    renderToastStack();
    if (uiState.open) renderDrawer();
  }

  function renderHostSettingsBlock() {
    if (!settingsMount) return;
    clearNode(settingsMount);
    const settings = api.getSettings();
    const store = api.getStore();

    const header = el('div', { className: `${CSS_PREFIX}-st-header` }, [
      el('span', { className: `${CSS_PREFIX}-st-title`, text: '逍遥忆录｜MVU 记忆与弱模型护航' }),
      el('span', {
        className: `${CSS_PREFIX}-badge`,
        text: settings.enabled ? `已启用 · ${store.cards.length} 卡` : '已关闭',
      }),
    ]);

    const enableCheckbox = el('input', {
      type: 'checkbox',
      checked: settings.enabled,
      onChange: e => {
        api.updateSettings({ enabled: e.target.checked });
        refresh();
      },
    });

    const recallSelect = el('select', {
      className: `${CSS_PREFIX}-select`,
      onChange: e => {
        api.updateSettings({ recallMode: e.target.value });
        refresh();
      },
    }, [
      el('option', { value: 'llm_logic', selected: settings.recallMode === 'llm_logic', text: '副脑逻辑召回（满200自动交火）' }),
      el('option', { value: 'local', selected: settings.recallMode === 'local', text: '极速本地召回（0延迟）' }),
    ]);

    const openBtn = el('button', {
      type: 'button',
      className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-primary`,
      onClick: () => toggleDrawer(true),
    }, ['打开逍遥忆录面板']);

    settingsMount.appendChild(header);
    settingsMount.appendChild(
      el('div', { className: `${CSS_PREFIX}-st-row` }, [
        el('label', { className: `${CSS_PREFIX}-check-label` }, [enableCheckbox, ' 启用扩展总开关']),
      ])
    );
    settingsMount.appendChild(
      el('div', { className: `${CSS_PREFIX}-st-row` }, [
        el('span', { className: `${CSS_PREFIX}-muted`, text: '召回模式：' }),
        recallSelect,
      ])
    );
    settingsMount.appendChild(el('div', { className: `${CSS_PREFIX}-st-row` }, [openBtn]));
  }

  function renderToastStack() {
    if (!toastContainer) return;
    clearNode(toastContainer);

    if (uiState.busyBanner) {
      const children = [
        el('span', { text: uiState.busyBanner.text }),
      ];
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
          el('span', { text: `检测到本楼疑似漏更 ${count} 项 MVU` }),
          el('button', {
            type: 'button',
            className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs ${CSS_PREFIX}-btn-primary`,
            onClick: () => {
              uiState.activeTab = 'guard';
              toggleDrawer(true);
            },
          }, ['查看对照表']),
        ])
      );
    }

    if (uiState.pendingWorldSimProposal?.patches?.length) {
      const count = uiState.pendingWorldSimProposal.patches.length;
      toastContainer.appendChild(
        el('div', { className: `${CSS_PREFIX}-toast` }, [
          el('span', { text: `后台江湖沙盘产出 ${count} 项变动待确认` }),
          el('button', {
            type: 'button',
            className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs ${CSS_PREFIX}-btn-primary`,
            onClick: () => {
              uiState.activeTab = 'worldsim';
              toggleDrawer(true);
            },
          }, ['查看预览']),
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

    if (uiState.activeTab === 'cards') {
      renderCardsTab(bodyContainer);
    } else if (uiState.activeTab === 'worldsim') {
      renderWorldSimTab(bodyContainer);
    } else if (uiState.activeTab === 'settings') {
      renderSettingsTab(bodyContainer);
    } else {
      renderGuardTab(bodyContainer);
    }
  }

  function renderCardsTab(container) {
    const store = api.getStore();
    const settings = api.getSettings();
    const chat = api.getChat();
    const mvu = readMvuSnapshot(chat, { tavernHelper: api.getTavernHelper() });

    const crossfireActive = store.cards.length >= settings.crossfireThreshold;
    const statusBox = el('div', { className: `${CSS_PREFIX}-card-box ${CSS_PREFIX}-status-box` }, [
      el('div', { className: `${CSS_PREFIX}-status-line` }, [
        el('strong', { text: mvu.isXiaoyaoCard ? '已对接《逍遥》MVU' : '通用角色卡模式' }),
        el('span', {
          className: `${CSS_PREFIX}-badge`,
          text: `${store.cards.length} 卡${crossfireActive ? ' · 双阶段交火已激活' : ''}`,
        }),
      ]),
      el('div', {
        className: `${CSS_PREFIX}-muted`,
        text: mvu.isXiaoyaoCard
          ? `${mvu.realm || '梦世界'} ｜ ${mvu.lunarDate || '未记日'} ${mvu.shichen || ''} ｜ ${mvu.location || '未明确'} ｜ 在场：${mvu.presentActors.join('、') || '无'}`
          : `已归档至第 ${store.lastSummarizedFloor} 楼（共 ${Math.max(0, chat.length - 1)} 楼）`,
      }),
    ]);
    container.appendChild(statusBox);

    // Action toolbar
    const toolbar = el('div', { className: `${CSS_PREFIX}-toolbar` }, [
      el('button', {
        type: 'button',
        className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-primary`,
        onClick: async () => {
          await api.triggerManualSummarize();
          refresh();
        },
      }, ['立即整理（含最新楼）']),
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
        className: `${CSS_PREFIX}-btn`,
        onClick: () => {
          uiState.showArchivePreview = !uiState.showArchivePreview;
          renderDrawer();
        },
      }, ['扫描 MVU 历史归档']),
    ]);
    container.appendChild(toolbar);

    if (uiState.showArchivePreview) {
      renderArchivePreviewBox(container, mvu);
    }

    if (uiState.editingCardId) {
      renderCardEditor(container, store, mvu);
    }

    // Search & filter bar
    const searchInput = el('input', {
      type: 'search',
      className: `${CSS_PREFIX}-input`,
      placeholder: '搜索人物、地点、标签或旧事内容…',
      value: uiState.searchQuery,
      onInput: e => {
        uiState.searchQuery = e.target.value;
        renderDrawer();
      },
    });

    const filterRow = el('div', { className: `${CSS_PREFIX}-filter-row` }, [
      makeFilterChip('all', `全部 (${store.cards.length})`),
      makeFilterChip('pinned', `钉选 (${store.cards.filter(c => c.pinned).length})`),
      makeFilterChip('open', `待续因果 (${store.cards.filter(c => c.openThread).length})`),
      makeFilterChip('trash', `回收站 (${store.trash.length})`),
    ]);

    container.appendChild(searchInput);
    container.appendChild(filterRow);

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
      container.appendChild(el('div', { className: `${CSS_PREFIX}-empty`, text: '暂无符合条件的事件卡。' }));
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
          ? `隐秘${knownList.length ? `: ${knownList.join(', ')}` : ''}`
          : `目击${knownList.length ? `: ${knownList.join(', ')}` : ''}`;
      const visClass = vis === 'secret'
        ? `${CSS_PREFIX}-tag ${CSS_PREFIX}-tag-secret`
        : vis === 'public'
          ? `${CSS_PREFIX}-tag ${CSS_PREFIX}-tag-public`
          : `${CSS_PREFIX}-tag ${CSS_PREFIX}-tag-witnessed`;
      const cardEl = el('div', { className: `${CSS_PREFIX}-event-card ${card.pinned ? `${CSS_PREFIX}-pinned` : ''}` }, [
        el('div', { className: `${CSS_PREFIX}-event-head` }, [
          el('span', {
            className: `${CSS_PREFIX}-badge`,
            text: dist.label !== '过往旧事' ? dist.label : `第${card.floorStart}-${card.floorEnd}楼`,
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
          card.openThread ? el('span', { className: `${CSS_PREFIX}-tag ${CSS_PREFIX}-tag-open`, text: '待续因果' }) : null,
          card.archivedFromMvu ? el('span', { className: `${CSS_PREFIX}-tag`, text: 'MVU归档' }) : null,
        ]),
        el('div', { className: `${CSS_PREFIX}-event-actions` }, [
          el('button', {
            type: 'button',
            className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs`,
            onClick: () => {
              api.togglePinCard(card.id);
              refresh();
            },
          }, [card.pinned ? '取消钉选' : '钉选']),
          el('button', {
            type: 'button',
            className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs`,
            onClick: () => {
              uiState.editingCardId = card.id;
              renderDrawer();
            },
          }, ['编辑']),
          el('button', {
            type: 'button',
            className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs ${CSS_PREFIX}-btn-danger`,
            onClick: () => {
              api.deleteCard(card.id);
              refresh();
            },
          }, ['删除']),
        ]),
      ]);
      list.appendChild(cardEl);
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
    box.appendChild(el('strong', { text: 'MVU 已完结历史归档瘦身（预览确认）' }));
    if (items.length === 0) {
      box.appendChild(el('div', { className: `${CSS_PREFIX}-muted`, text: '当前 MVU 中没有可归档的已完结履历或已完成心愿。' }));
      container.appendChild(box);
      return;
    }

    const selectedPaths = new Set(items.map(i => i.path));
    for (const item of items) {
      const cb = el('input', {
        type: 'checkbox',
        checked: true,
        onChange: e => {
          if (e.target.checked) selectedPaths.add(item.path);
          else selectedPaths.delete(item.path);
        },
      });
      box.appendChild(
        el('label', { className: `${CSS_PREFIX}-check-label ${CSS_PREFIX}-archive-item` }, [
          cb,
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
            const chosen = items.filter(i => selectedPaths.has(i.path));
            await api.archiveMvuHistory(chosen);
            uiState.showArchivePreview = false;
            refresh();
          },
        }, ['确认归档至旧事录并从 MVU 瘦身']),
        el('button', {
          type: 'button',
          className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs`,
          onClick: () => {
            uiState.showArchivePreview = false;
            renderDrawer();
          },
        }, ['关闭']),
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

    const form = el('div', { className: `${CSS_PREFIX}-card-box` }, [
      el('strong', { text: existing ? `编辑事件卡：${existing.id}` : '手动新增事件卡' }),
      makeField('界域', el('input', { className: `${CSS_PREFIX}-input`, value: draft.realm, onInput: e => { draft.realm = e.target.value; } })),
      makeField('农历日期', el('input', { className: `${CSS_PREFIX}-input`, value: draft.date, onInput: e => { draft.date = e.target.value; } })),
      makeField('时辰', el('input', { className: `${CSS_PREFIX}-input`, value: draft.shichen, onInput: e => { draft.shichen = e.target.value; } })),
      makeField('地点', el('input', { className: `${CSS_PREFIX}-input`, value: draft.location, onInput: e => { draft.location = e.target.value; } })),
      makeField('涉及人物（逗号分隔）', el('input', { className: `${CSS_PREFIX}-input`, value: draft.actors, onInput: e => { draft.actors = e.target.value; } })),
      makeField('可见性（知情边界）', el('select', {
        className: `${CSS_PREFIX}-select`,
        onChange: e => { draft.visibility = e.target.value; },
      }, [
        el('option', { value: 'public', selected: draft.visibility === 'public', text: '公开（茶楼邸报/江湖皆可耳闻）' }),
        el('option', { value: 'witnessed', selected: draft.visibility === 'witnessed', text: '局部目击（仅知情角色晓得）' }),
        el('option', { value: 'secret', selected: draft.visibility === 'secret', text: '隐秘私事（严格隔离不知情者）' }),
      ])),
      makeField('知情角色（逗号分隔，未在列者防读心）', el('input', { className: `${CSS_PREFIX}-input`, value: draft.knownBy, onInput: e => { draft.knownBy = e.target.value; } })),
      makeField('标签（逗号分隔）', el('input', { className: `${CSS_PREFIX}-input`, value: draft.tags, onInput: e => { draft.tags = e.target.value; } })),
      makeField('事件摘要', el('textarea', { className: `${CSS_PREFIX}-textarea`, rows: 3, value: draft.summary, onInput: e => { draft.summary = e.target.value; } })),
      el('div', { className: `${CSS_PREFIX}-toolbar` }, [
        el('label', { className: `${CSS_PREFIX}-check-label` }, [
          el('input', { type: 'checkbox', checked: draft.openThread, onChange: e => { draft.openThread = e.target.checked; } }),
          ' 待续因果',
        ]),
        el('label', { className: `${CSS_PREFIX}-check-label` }, [
          el('input', { type: 'checkbox', checked: draft.pinned, onChange: e => { draft.pinned = e.target.checked; } }),
          ' 永久钉选',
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
    ]);
    container.appendChild(form);
  }

  function renderTrashList(container, store) {
    if (store.trash.length === 0) {
      container.appendChild(el('div', { className: `${CSS_PREFIX}-empty`, text: '回收站为空。删楼或换重摇失效的旧卡会安全暂存在这里。' }));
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
          el('div', { className: `${CSS_PREFIX}-muted`, text: `失效原因：${item.invalidatedReason || '未知'} · 第${item.floorStart}-${item.floorEnd}楼` }),
          el('div', { className: `${CSS_PREFIX}-event-summary`, text: item.summary }),
          el('div', { className: `${CSS_PREFIX}-event-actions` }, [
            el('button', {
              type: 'button',
              className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs`,
              onClick: () => {
                api.restoreTrash(item.id);
                refresh();
              },
            }, ['恢复为手动卡']),
          ]),
        ])
      );
    }
    container.appendChild(list);
  }

  function makeField(label, inputEl, hint = '') {
    return el('div', { className: `${CSS_PREFIX}-field` }, [
      el('label', { className: `${CSS_PREFIX}-field-label`, text: label }),
      inputEl,
      hint ? el('div', { className: `${CSS_PREFIX}-field-hint`, text: hint }) : null,
    ]);
  }

  function renderWorldSimTab(container) {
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

    // 1. Top status strip
    container.appendChild(
      el('section', { className: `${CSS_PREFIX}-card-box` }, [
        el('div', { className: `${CSS_PREFIX}-status-line` }, [
          el('strong', {
            text: seed
              ? `✅ 已接入《${seed.title || '逍遥·似梦非梦'}》只读胶囊（零碰世界书）`
              : '普通卡模式（未检测到沙盘胶囊，可手写自定义框架）',
          }),
          el('span', {
            className: `${CSS_PREFIX}-badge`,
            text: `本会话 ${sessionRuns} / ${settings.worldSimMaxRunsPerSession}`,
          }),
        ]),
        el('div', {
          className: `${CSS_PREFIX}-muted`,
          text: `上次推演：${ws.lastSimLunarDate || '尚未推演'} ｜ 距今跨度：${dist.diffDays !== null ? `${dist.diffDays} 天` : '—'} ｜ 当前：${mvu.lunarDate || '未记日'}（${mvu.realm || '未知界域'}）`,
        }),
      ])
    );

    // 2. Controls & free preview
    const saveCheck = key => e => {
      api.updateSettings({ [key]: e.target.checked });
      refresh();
    };
    const saveText = key => e => {
      api.updateSettings({ [key]: e.target.value });
    };
    const saveNumber = key => e => {
      api.updateSettings({ [key]: Number(e.target.value) });
    };

    const controlBox = el('section', { className: `${CSS_PREFIX}-card-box` }, [
      el('strong', { text: '后台活江湖沙盘控制（零改世界书 · 绝不磁铁吸人）' }),
      el('label', { className: `${CSS_PREFIX}-check-label` }, [
        el('input', { type: 'checkbox', checked: settings.worldSimEnabled, onChange: saveCheck('worldSimEnabled') }),
        ' 启用后台活江湖自动推演（默认关闭，预览确认后再开更省钱）',
      ]),
      el('div', { className: `${CSS_PREFIX}-grid-2` }, [
        makeField('推进力度', el('select', {
          className: `${CSS_PREFIX}-select`,
          onChange: saveText('worldSimIntensity'),
        }, [
          el('option', { value: 'light', selected: settings.worldSimIntensity === 'light', text: '轻量（2卡/1-2女主/邸报）' }),
          el('option', { value: 'normal', selected: settings.worldSimIntensity === 'normal', text: '常规（4卡/2-3女主/邸报+伏笔）' }),
          el('option', { value: 'deep', selected: settings.worldSimIntensity === 'deep', text: '深度（8卡/全镜头外女主+当月动态）' }),
        ])),
        makeField('回写方式', el('select', {
          className: `${CSS_PREFIX}-select`,
          onChange: saveText('worldSimApplyMode'),
        }, [
          el('option', { value: 'preview', selected: settings.worldSimApplyMode === 'preview', text: '先预览 Diff 再确认写入（推荐）' }),
          el('option', { value: 'auto', selected: settings.worldSimApplyMode === 'auto', text: '自动回写 MVU（支持一键撤销）' }),
        ])),
        makeField('跨农历天数触发 (1-10)', el('input', { type: 'number', className: `${CSS_PREFIX}-input`, value: settings.worldSimTriggerDays, onChange: saveNumber('worldSimTriggerDays') })),
        makeField('单会话调用上限 (1-50)', el('input', { type: 'number', className: `${CSS_PREFIX}-input`, value: settings.worldSimMaxRunsPerSession, onChange: saveNumber('worldSimMaxRunsPerSession') })),
      ]),
      el('label', { className: `${CSS_PREFIX}-check-label` }, [
        el('input', { type: 'checkbox', checked: settings.worldSimTriggerOnRealmReturn, onChange: saveCheck('worldSimTriggerOnRealmReturn') }),
        ' 从真实世界醒回梦世界时必推演一次平行江湖流逝',
      ]),
      makeField(
        '沙盘专用模型名（强弱分流，共用现有副 API 地址与密钥）',
        el('input', {
          type: 'text',
          className: `${CSS_PREFIX}-input`,
          placeholder: '留空则沿用副脑模型，填强模型（如 gemini-2.5-pro）可专供沙盘推演',
          value: settings.worldSimModel,
          onChange: saveText('worldSimModel'),
        })
      ),
      makeField(
        '世界期望（偏好/避雷钩子，仅作风声参考，绝不替你行动）',
        el('textarea', {
          className: `${CSS_PREFIX}-textarea`,
          rows: 2,
          placeholder: '例如：想打听铺面招租或沉船奇门谱风声，避开强迫虐恋……',
          value: settings.worldSimExpectations,
          onChange: saveText('worldSimExpectations'),
        })
      ),
    ]);

    if (!seed) {
      controlBox.appendChild(
        makeField(
          '自定义世界推进框架（普通卡免费手写，不读世界书）',
          el('textarea', {
            className: `${CSS_PREFIX}-textarea`,
            rows: 3,
            placeholder: '可简写主要势力、地理分区与镜头外人物志趣（≤1000字）……',
            value: settings.customWorldFramework,
            onChange: saveText('customWorldFramework'),
          })
        )
      );
    }

    controlBox.appendChild(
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
        }, ['免费预览推演条件与输入字数']),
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
    container.appendChild(controlBox);

    // Free preview box (zero API call)
    if (uiState.worldSimPreviewData) {
      const p = uiState.worldSimPreviewData;
      container.appendChild(
        el('section', { className: `${CSS_PREFIX}-card-box` }, [
          el('div', { className: `${CSS_PREFIX}-status-line` }, [
            el('strong', { text: '免费推演预览（未消耗任何额度）' }),
            el('button', {
              type: 'button',
              className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs`,
              onClick: () => {
                uiState.worldSimPreviewData = null;
                renderDrawer();
              },
            }, ['收起']),
          ]),
          el('div', {
            className: `${CSS_PREFIX}-muted`,
            text: `将使用模型：${p.effectiveModel || '酒馆静默连接'}${p.usesStrongOverride ? '（沙盘专用强模型）' : '（沿用副脑模型）'} ｜ 估算输入约 ${p.estimatedInputChars} 字`,
          }),
          el('div', {
            className: `${CSS_PREFIX}-muted`,
            text: `候选镜头外存活女主（${p.offscreenHeroines.length}人）：${p.offscreenHeroines.map(h => h.name).join('、') || '无'}`,
          }),
          el('div', {
            className: `${CSS_PREFIX}-muted`,
            text: `参考事件卡（${p.referenceCards.length}条）：${p.referenceCards.map(c => c.id).join(', ') || '无'}`,
          }),
        ])
      );
    }

    // 3. Pending World Sim proposal preview (when applyMode === 'preview')
    if (uiState.pendingWorldSimProposal) {
      const prop = uiState.pendingWorldSimProposal;
      const box = el('section', { className: `${CSS_PREFIX}-card-box ${CSS_PREFIX}-guard-box` }, [
        el('strong', { text: `待确认沙盘变动（第 ${prop.floorIndex} 楼 · ${prop.lunarDate || '当前'}）` }),
        el('div', { className: `${CSS_PREFIX}-muted`, text: `江湖余响：${prop.echoSummary || '无'}` }),
      ]);

      if (!prop.patches?.length) {
        box.appendChild(el('div', { className: `${CSS_PREFIX}-muted`, text: '本次推演未产出需要写入 MVU 的合规变动。' }));
      } else {
        for (const patch of prop.patches) {
          const oldDisplay = Array.isArray(patch.oldValue) ? `原 ${patch.oldValue.length} 条` : String(patch.oldValue ?? '（空）');
          const newDisplay = patch.addedEntry
            ? `追加：${patch.addedEntry}`
            : String(patch.newValue ?? '');
          box.appendChild(
            el('div', { className: `${CSS_PREFIX}-diff-row` }, [
              el('code', { text: patch.path }),
              el('div', { className: `${CSS_PREFIX}-diff-val`, text: `${oldDisplay}  →  ${newDisplay}` }),
              patch.reason ? el('div', { className: `${CSS_PREFIX}-muted`, text: `动因：${patch.reason}` }) : null,
            ])
          );
        }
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
          }, ['确认写入 MVU']) : null,
          el('button', {
            type: 'button',
            className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs`,
            onClick: () => {
              uiState.pendingWorldSimProposal = null;
              refresh();
            },
          }, ['忽略本次']),
        ])
      );
      container.appendChild(box);
    }

    // 4. Jianghu Echo timeline
    const historyBox = el('section', { className: `${CSS_PREFIX}-card-box` }, [
      el('strong', { text: `江湖余响时间轴（共 ${ws.history.length} 次）` }),
    ]);
    if (ws.history.length === 0) {
      historyBox.appendChild(el('div', { className: `${CSS_PREFIX}-empty`, text: '暂无后台江湖余响记录。' }));
    } else {
      for (const entry of ws.history.slice(0, 15)) {
        historyBox.appendChild(
          el('div', { className: `${CSS_PREFIX}-log-row` }, [
            el('div', { className: `${CSS_PREFIX}-status-line` }, [
              el('strong', { text: `${entry.lunarDate || `第${entry.floorIndex}楼`}${entry.undone ? '（已撤销）' : ''}` }),
              !entry.undone ? el('button', {
                type: 'button',
                className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs`,
                onClick: async () => {
                  await api.undoWorldSim(entry.id);
                  refresh();
                },
              }, ['撤销本次回写']) : null,
            ]),
            el('div', { className: `${CSS_PREFIX}-event-summary`, text: entry.echoSummary || '已更新平行江湖状态。' }),
            el('div', {
              className: `${CSS_PREFIX}-muted`,
              text: `变更 ${entry.applied?.length || 0} 项 · 模型：${entry.effectiveModel || '默认'} · ${formatTime(entry.ts)}`,
            }),
          ])
        );
      }
    }
    container.appendChild(historyBox);
  }

  function renderSettingsTab(container) {
    const settings = api.getSettings();
    const secrets = api.getSecrets();

    const saveNumber = key => e => {
      api.updateSettings({ [key]: Number(e.target.value) });
    };
    const saveText = key => e => {
      api.updateSettings({ [key]: e.target.value });
    };
    const saveCheck = key => e => {
      api.updateSettings({ [key]: e.target.checked });
      refresh();
    };

    // Section 1: Recall & Crossfire
    container.appendChild(
      el('section', { className: `${CSS_PREFIX}-card-box` }, [
        el('strong', { text: '一、召回引擎与满 200 条自动交火' }),
        makeField('召回模式', el('select', {
          className: `${CSS_PREFIX}-select`,
          onChange: saveText('recallMode'),
        }, [
          el('option', { value: 'llm_logic', selected: settings.recallMode === 'llm_logic', text: '副脑逻辑召回（默认；未填副 API 自动回落本地）' }),
          el('option', { value: 'local', selected: settings.recallMode === 'local', text: '极速本地多因子打分（0 延迟、0 额外请求）' }),
        ])),
        el('div', { className: `${CSS_PREFIX}-grid-2` }, [
          makeField('固定近期条数 (0-20)', el('input', { type: 'number', className: `${CSS_PREFIX}-input`, value: settings.recallRecentCount, onChange: saveNumber('recallRecentCount') })),
          makeField('相关召回条数 (4-40)', el('input', { type: 'number', className: `${CSS_PREFIX}-input`, value: settings.recallRelevantCount, onChange: saveNumber('recallRelevantCount') })),
          makeField('自动交火阈值 (默认200)', el('input', { type: 'number', className: `${CSS_PREFIX}-input`, value: settings.crossfireThreshold, onChange: saveNumber('crossfireThreshold') })),
          makeField('粗排送选条数 (默认40)', el('input', { type: 'number', className: `${CSS_PREFIX}-input`, value: settings.crossfireTopN, onChange: saveNumber('crossfireTopN') })),
        ]),
        makeField('可选总字数保险丝（0 = 按条数完整注入，绝不腰斩）', el('input', { type: 'number', className: `${CSS_PREFIX}-input`, value: settings.recallMaxChars, onChange: saveNumber('recallMaxChars') })),
        el('label', { className: `${CSS_PREFIX}-check-label` }, [
          el('input', { type: 'checkbox', checked: settings.includeLunarTimeGroups, onChange: saveCheck('includeLunarTimeGroups') }),
          ' 启用明梦农历时间距分组与时间防错提示',
        ]),
        el('label', { className: `${CSS_PREFIX}-check-label` }, [
          el('input', { type: 'checkbox', checked: settings.includeMvuSlimHint, onChange: saveCheck('includeMvuSlimHint') }),
          ' 启用 MVU 瘦身协同提醒（防主模型把长流水账塞进 MVU）',
        ]),
      ])
    );

    // Section 2: Summarizer & Window Trim
    container.appendChild(
      el('section', { className: `${CSS_PREFIX}-card-box` }, [
        el('strong', { text: '二、后台总结节奏与无损历史窗口' }),
        el('div', { className: `${CSS_PREFIX}-grid-2` }, [
          makeField('每 N 轮自动整理 (1-20)', el('input', { type: 'number', className: `${CSS_PREFIX}-input`, value: settings.summarizeEvery, onChange: saveNumber('summarizeEvery') })),
          makeField('暂缓最新 K 轮防重摇 (0-5)', el('input', { type: 'number', className: `${CSS_PREFIX}-input`, value: settings.deferLatest, onChange: saveNumber('deferLatest') })),
          makeField('单条事件卡字数上限 (120-400)', el('input', { type: 'number', className: `${CSS_PREFIX}-input`, value: settings.maxSummaryChars, onChange: saveNumber('maxSummaryChars') })),
          makeField('保留最近原文轮数 (2-60)', el('input', { type: 'number', className: `${CSS_PREFIX}-input`, value: settings.keepRawTurns, onChange: saveNumber('keepRawTurns') })),
        ]),
        el('label', { className: `${CSS_PREFIX}-check-label` }, [
          el('input', { type: 'checkbox', checked: settings.windowTrimEnabled, onChange: saveCheck('windowTrimEnabled') }),
          ' 开启无损历史窗口裁剪（仅临时过滤请求副本，绝不改原楼 is_system）',
        ]),
        makeField('悬浮「忆录」按钮显示（可融入逍遥玉匣省掉双浮球）', el('select', {
          className: `${CSS_PREFIX}-select`,
          onChange: e => {
            api.updateSettings({ floatingButtonMode: e.target.value });
            syncFabVisibility();
          },
        }, [
          el('option', { value: 'auto', selected: settings.floatingButtonMode === 'auto', text: '自动协同（玉匣接入 📖 忆录按钮后自动隐藏本浮球）' }),
          el('option', { value: 'hide_with_yuxia', selected: settings.floatingButtonMode === 'hide_with_yuxia', text: '检测到逍遥玉匣即隐藏本浮球' }),
          el('option', { value: 'always_show', selected: settings.floatingButtonMode === 'always_show', text: '始终显示插件自带浮球' }),
          el('option', { value: 'always_hide', selected: settings.floatingButtonMode === 'always_hide', text: '始终隐藏浮球（仅通过玉匣或扩展设置打开）' }),
        ])),
      ])
    );

    // Section 3: Secondary LLM API
    container.appendChild(
      el('section', { className: `${CSS_PREFIX}-card-box` }, [
        el('strong', { text: '三、副脑 API 配置（优先独立副 API）' }),
        makeField('副脑连接模式', el('select', {
          className: `${CSS_PREFIX}-select`,
          onChange: saveText('llmMode'),
        }, [
          el('option', { value: 'custom_openai', selected: settings.llmMode === 'custom_openai', text: '独立 OpenAI 兼容副 API（推荐）' }),
          el('option', { value: 'st_quiet', selected: settings.llmMode === 'st_quiet', text: '沿用酒馆当前静默连接（兜底）' }),
        ])),
        makeField('副 API Base URL', el('input', { type: 'url', className: `${CSS_PREFIX}-input`, placeholder: '例如 https://api.openai.com/v1', value: settings.llmBaseUrl, onChange: saveText('llmBaseUrl') })),
        makeField('副 API 模型名', el('input', { type: 'text', className: `${CSS_PREFIX}-input`, placeholder: '例如 gemini-2.5-flash / gpt-4o-mini', value: settings.llmModel, onChange: saveText('llmModel') })),
        makeField(
          '副 API Key（仅存本机浏览器 localStorage，绝不写入聊天存档）',
          el('input', {
            type: 'password',
            className: `${CSS_PREFIX}-input`,
            placeholder: 'sk-...',
            value: secrets.llmApiKey,
            onChange: e => api.updateSecrets({ llmApiKey: e.target.value }),
          })
        ),
      ])
    );

    // Section 4: Option B Vector Coarse API (Optional)
    container.appendChild(
      el('section', { className: `${CSS_PREFIX}-card-box` }, [
        el('strong', { text: '四、可选：向量粗排（满 200 条交火第一阶段增强）' }),
        el('div', { className: `${CSS_PREFIX}-muted`, text: '不开启或未填写时自动使用纯本地多因子粗筛；填写后满 200 条自动升级为向量粗排 + 副脑精排，失败秒退本地。' }),
        el('label', { className: `${CSS_PREFIX}-check-label` }, [
          el('input', { type: 'checkbox', checked: settings.vectorCoarseEnabled, onChange: saveCheck('vectorCoarseEnabled') }),
          ' 启用外部 Embedding / Rerank 向量粗排',
        ]),
        makeField('Embedding Base URL', el('input', { type: 'url', className: `${CSS_PREFIX}-input`, placeholder: '留空则用本地粗筛', value: settings.embeddingBaseUrl, onChange: saveText('embeddingBaseUrl') })),
        makeField('Embedding 模型名', el('input', { type: 'text', className: `${CSS_PREFIX}-input`, placeholder: '例如 text-embedding-3-small / bge-m3', value: settings.embeddingModel, onChange: saveText('embeddingModel') })),
        makeField('Embedding API Key（留空默认复用副 API Key，仅存本机）', el('input', { type: 'password', className: `${CSS_PREFIX}-input`, value: secrets.embeddingApiKey, onChange: e => api.updateSecrets({ embeddingApiKey: e.target.value }) })),
        makeField('可选 Rerank Base URL', el('input', { type: 'url', className: `${CSS_PREFIX}-input`, placeholder: '可留空', value: settings.rerankBaseUrl, onChange: saveText('rerankBaseUrl') })),
        makeField('可选 Rerank 模型名', el('input', { type: 'text', className: `${CSS_PREFIX}-input`, placeholder: '例如 bge-reranker-v2-m3', value: settings.rerankModel, onChange: saveText('rerankModel') })),
        makeField('Rerank API Key（仅存本机）', el('input', { type: 'password', className: `${CSS_PREFIX}-input`, value: secrets.rerankApiKey, onChange: e => api.updateSecrets({ rerankApiKey: e.target.value }) })),
      ])
    );

    // Section 5: Editable Custom Prompts
    const promptSection = el('section', { className: `${CSS_PREFIX}-card-box` }, [
      el('strong', { text: '五、副脑提示词自定义（留空即使用内置默认）' }),
    ]);
    for (const [key, label] of [
      ['summarize', '事件卡总结提示词'],
      ['recall', '逻辑召回提示词'],
      ['mvuGuard', 'MVU 漏更巡检提示词'],
      ['worldSim', '江湖沙盘推演提示词'],
    ]) {
      const textarea = el('textarea', {
        className: `${CSS_PREFIX}-textarea`,
        rows: 4,
        placeholder: DEFAULT_PROMPTS[key],
        value: settings.customPrompts?.[key] || '',
        onChange: e => {
          const nextPrompts = { ...api.getSettings().customPrompts, [key]: e.target.value };
          api.updateSettings({ customPrompts: nextPrompts });
        },
      });
      promptSection.appendChild(
        el('div', { className: `${CSS_PREFIX}-field` }, [
          el('div', { className: `${CSS_PREFIX}-status-line` }, [
            el('label', { className: `${CSS_PREFIX}-field-label`, text: label }),
            el('button', {
              type: 'button',
              className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs`,
              onClick: () => {
                const nextPrompts = { ...api.getSettings().customPrompts, [key]: '' };
                api.updateSettings({ customPrompts: nextPrompts });
                renderDrawer();
              },
            }, ['恢复默认']),
          ]),
          textarea,
        ])
      );
    }
    container.appendChild(promptSection);
  }

  function renderGuardTab(container) {
    const settings = api.getSettings();
    const store = api.getStore();

    container.appendChild(
      el('section', { className: `${CSS_PREFIX}-card-box` }, [
        el('strong', { text: '弱模型 MVU 漏更护航设置' }),
        el('label', { className: `${CSS_PREFIX}-check-label` }, [
          el('input', {
            type: 'checkbox',
            checked: settings.mvuGuardEnabled,
            onChange: e => {
              api.updateSettings({ mvuGuardEnabled: e.target.checked });
              refresh();
            },
          }),
          ' 开启本地初筛 ＋ 副脑漏更审计（平时零消耗）',
        ]),
        makeField('补录模式', el('select', {
          className: `${CSS_PREFIX}-select`,
          onChange: e => {
            api.updateSettings({ mvuGuardMode: e.target.value });
            refresh();
          },
        }, [
          el('option', { value: 'suggest', selected: settings.mvuGuardMode === 'suggest', text: '安全建议模式（默认：弹对照表确认后再写）' }),
          el('option', { value: 'auto', selected: settings.mvuGuardMode === 'auto', text: '自动补录模式（自动应用白名单叶子补丁，支持撤销）' }),
        ])),
      ])
    );

    // Pending diff confirmation table
    if (uiState.pendingGuardProposal?.patches?.length) {
      const { floorIndex, patches } = uiState.pendingGuardProposal;
      const chosenSet = new Set(patches.map((_, idx) => idx));
      const box = el('section', { className: `${CSS_PREFIX}-card-box ${CSS_PREFIX}-guard-box` }, [
        el('strong', { text: `第 ${floorIndex} 楼 · 待确认 MVU 补录对照表` }),
      ]);

      patches.forEach((patch, idx) => {
        const cb = el('input', {
          type: 'checkbox',
          checked: true,
          onChange: e => {
            if (e.target.checked) chosenSet.add(idx);
            else chosenSet.delete(idx);
          },
        });
        box.appendChild(
          el('div', { className: `${CSS_PREFIX}-diff-row` }, [
            el('label', { className: `${CSS_PREFIX}-check-label` }, [
              cb,
              el('code', { text: ` ${patch.path}` }),
            ]),
            el('div', {
              className: `${CSS_PREFIX}-diff-val`,
              text: `${String(patch.oldValue ?? '（未设）')}  →  ${String(patch.newValue)}`,
            }),
            patch.reason ? el('div', { className: `${CSS_PREFIX}-muted`, text: `依据：${patch.reason}` }) : null,
          ])
        );
      });

      box.appendChild(
        el('div', { className: `${CSS_PREFIX}-toolbar` }, [
          el('button', {
            type: 'button',
            className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-primary ${CSS_PREFIX}-btn-xs`,
            onClick: async () => {
              const selected = patches.filter((_, idx) => chosenSet.has(idx));
              await api.confirmGuardPatches(floorIndex, selected);
              uiState.pendingGuardProposal = null;
              refresh();
            },
          }, ['确认写入本楼 MVU']),
          el('button', {
            type: 'button',
            className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs`,
            onClick: () => {
              uiState.pendingGuardProposal = null;
              refresh();
            },
          }, ['忽略本次']),
        ])
      );
      container.appendChild(box);
    }

    // Recent guard audit with Undo
    if (store.guardAuditLog.length > 0) {
      const auditBox = el('section', { className: `${CSS_PREFIX}-card-box` }, [
        el('strong', { text: '已执行补录记录（支持撤销）' }),
      ]);
      for (const entry of store.guardAuditLog.slice(0, 8)) {
        auditBox.appendChild(
          el('div', { className: `${CSS_PREFIX}-log-row` }, [
            el('span', {
              text: `[${formatTime(entry.ts)}] 第${entry.floorIndex}楼 · ${entry.applied.length}项${entry.undone ? '（已撤销）' : ''}`,
            }),
            !entry.undone ? el('button', {
              type: 'button',
              className: `${CSS_PREFIX}-btn ${CSS_PREFIX}-btn-xs`,
              onClick: async () => {
                await api.undoGuardAudit(entry.id);
                refresh();
              },
            }, ['撤销本次补录']) : null,
          ])
        );
      }
      container.appendChild(auditBox);
    }

    // Sanitized diagnostics log
    const logBox = el('section', { className: `${CSS_PREFIX}-card-box` }, [
      el('strong', { text: '收发与运行诊断日志（已脱敏，不含密钥）' }),
    ]);
    if (store.logs.length === 0) {
      logBox.appendChild(el('div', { className: `${CSS_PREFIX}-empty`, text: '暂无运行日志。' }));
    } else {
      for (const log of store.logs.slice(0, 25)) {
        logBox.appendChild(
          el('div', { className: `${CSS_PREFIX}-log-row` }, [
            el('div', { className: `${CSS_PREFIX}-log-msg`, text: `[${formatTime(log.ts)}] [${log.type}] ${log.message}` }),
            log.detail ? el('div', { className: `${CSS_PREFIX}-muted`, text: log.detail.slice(0, 220) }) : null,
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
    isYuxiaDetected: isYuxiaRootPresent,
    setBusyBanner,
    setPendingGuardProposal,
    setPendingWorldSimProposal,
  };
}
