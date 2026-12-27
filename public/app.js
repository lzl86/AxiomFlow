import { PdfPages } from './pdf_pages.js';
import { GraphSession, requestJson } from './workspace.js';
import { partitionContext, compilePrompt } from './context_compiler.js';
import { calculateSugiyamaLayout } from './sugiyama_layout.js';
import { renderSafeMarkdown } from './markdown.js';
import { buildDag, DagError, planConnection, focusedNodeIds } from './dag.js';

// 全局数据状态
let graph = { nodes: [], edges: [] };
let currentSessionId = null;
let sessionsList = [];
let selectedNodeId = null;
let activeTab = 'inspector';
let workspace = null;
let switching = false;
const generating = new Set();
const generationKey = id => JSON.stringify([currentSessionId, id]);
let currentConfig = {
  api_base: "http://127.0.0.1:8046/v1",
  configured_bases: [],
  model: "deepseek-ai/DeepSeek-V4-Pro",
  vision_model: "Qwen/Qwen2.5-VL-72B-Instruct",
  temperature: 0.3
};

function formatModelStatusText(conf) {
  const model = conf.model || 'deepseek-ai/DeepSeek-V4-Pro';
  const shortModel = model.includes('/') ? model.split('/').pop() : model;
  const vision = conf.vision_model;
  if (vision) {
    const shortVision = vision.includes('/') ? vision.split('/').pop() : vision;
    return `就绪 · 推理: ${shortModel} | 视觉: ${shortVision}`;
  }
  return `就绪 · 模型: ${shortModel}`;
}

// 画布视口平移与缩放（默认以 0.8 全景视角舒适展开，避免重叠卡片）
let pan = { x: 30, y: 20 };
let zoom = 0.8;
let isPanning = false;
let startPan = { x: 0, y: 0 };

// 拖拽与连线临时状态
let draggingNodeId = null;
let dragOffset = { x: 0, y: 0 };
let dragStartPos = { x: 0, y: 0 };
let isActuallyDragging = false;
let connectingSourceId = null;
let tempMousePos = { x: 0, y: 0 };
let unpluggingState = null; // 下游断线/拔除临时交互状态

// 撤销只恢复连线，保留之后修改的问题、答案和位置，也避免重复复制大图像。
const graphHistory = [];
const MAX_GRAPH_HISTORY = 30;

function pushGraphHistory() {
  graphHistory.push({ sessionId: currentSessionId, edges: structuredClone(graph.edges) });
  if (graphHistory.length > MAX_GRAPH_HISTORY) graphHistory.shift();
}

function undoGraph() {
  if (switching || !workspace) return;
  const snapshot = graphHistory.pop();
  if (!snapshot || snapshot.sessionId !== currentSessionId) {
    showToastNotification("当前课题没有可撤销的连线操作");
    return;
  }
  try {
    buildDag(graph.nodes, snapshot.edges);
    graph.edges = snapshot.edges;
    saveGraph();
    renderNodes();
    requestAnimationFrame(() => renderEdges());
    if (selectedNodeId) updateContextInspector();
    showToastNotification("已撤销上一步连线操作");
  } catch (err) {
    showDagError(err);
  }
}

// 统一非阻塞轻量 Toast 通知条与快速撤销通道
function showToastNotification(htmlText, onUndo = null) {
  let toast = document.getElementById('axiom-toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'axiom-toast';
    document.body.appendChild(toast);
  }

  toast.innerHTML = `
    <div style="display: flex; align-items: center; gap: 12px;">
      <span>${htmlText}</span>
      ${onUndo ? `<button id="btn-toast-undo" style="background: rgba(99,102,241,0.25); border: 1px solid #818cf8; color: #c7d2fe; font-size: 11px; padding: 3px 8px; border-radius: 4px; cursor: pointer; transition: background 0.15s;">↩️ 撤销 (Ctrl+Z)</button>` : ''}
    </div>
  `;
  toast.className = 'axiom-toast show';

  if (onUndo) {
    const undoBtn = document.getElementById('btn-toast-undo');
    if (undoBtn) {
      undoBtn.onclick = (e) => {
        e.stopPropagation();
        onUndo();
        toast.className = 'axiom-toast';
      };
    }
  }

  toast.onmouseenter = () => clearTimeout(toast._hideTimer);
  toast.onmouseleave = () => {
    clearTimeout(toast._hideTimer);
    toast._hideTimer = setTimeout(() => { toast.className = 'axiom-toast'; }, 3000);
  };

  clearTimeout(toast._hideTimer);
  toast._hideTimer = setTimeout(() => {
    toast.className = 'axiom-toast';
  }, 7000);
}

// 概念询问上下文缓存
let inquiryParentNode = null;
let neighborhoodActiveContext = null;
let inquiryRequest = 0;

const world = document.getElementById('canvas-world');
const svgEdges = document.getElementById('svg-edges');
const nodesContainer = document.getElementById('nodes-container');
const drawer = document.getElementById('drawer');
const inquiryModal = document.getElementById('inquiry-modal');
const settingsModal = document.getElementById('settings-modal');

// 初始化
async function init() {
  initTheme();
  setupEventListeners();
  initSelectionToolbar();
  initReaderAnnotationSystem();
  updateZoomIndicator();
  await loadConfig();
  const sessions = await requestJson('/api/sessions');
  sessionsList = sessions.sessions;
  activateWorkspace(await GraphSession.open(sessions.activeId, acceptWorkspaceUpdate));
  renderNodes();
  requestAnimationFrame(() => renderEdges());
  startVersionPolling();
  await initDocumentSystem();
}

// ==========================================
// 主题管理 (浅色 / 深色模式及本地持久化)
// ==========================================
function initTheme() {
  let theme = 'dark';
  try {
    if (localStorage.getItem('axiomflow_theme') === 'light') theme = 'light';
  } catch {
    // The workspace also runs in browsers that block persistent site storage.
  }
  applyTheme(theme);

  const btnToggleTheme = document.getElementById('btn-toggle-theme');
  if (btnToggleTheme) {
    btnToggleTheme.onclick = () => {
      const current = document.documentElement.getAttribute('data-theme') || 'dark';
      const nextTheme = current === 'light' ? 'dark' : 'light';
      applyTheme(nextTheme);
    };
  }
}

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  try {
    localStorage.setItem('axiomflow_theme', theme);
  } catch {
    // Keep the selected theme for this page even when persistence is disabled.
  }
  const themeIcon = document.getElementById('theme-icon');
  const btnToggleTheme = document.getElementById('btn-toggle-theme');
  if (themeIcon) {
    themeIcon.innerText = theme === 'light' ? '🌙' : '☀️';
  }
  if (btnToggleTheme) {
    btnToggleTheme.title = theme === 'light' ? '切换为深色模式' : '切换为浅色模式';
  }
}

// 加载配置
async function loadConfig(notify = false) {
  try {
    const res = await fetch('/api/config', { cache: 'no-store' });
    const config = await res.json();
    if (!res.ok || !config.api_base || !config.model) throw new Error(config.error || '读取配置失败');
    currentConfig = config;
    updateStatus(formatModelStatusText(currentConfig));
    const inquiryModelEl = document.getElementById('inquiry-model-name');
    if (inquiryModelEl) inquiryModelEl.innerText = currentConfig.model;
    return true;
  } catch (e) {
    updateStatus("加载配置失败，" + e.message);
    console.warn("加载配置失败:", e);
    if (notify) alert('无法读取当前配置。请检查本地服务和 config.json 后重新打开设置。\n' + e.message);
    return false;
  }
}

// 从后端加载指定课题图谱
function activateWorkspace(next) {
  clearTimeout(saveTimer);
  clearTimeout(noteDebounceTimer);
  clearTimeout(breakpointSaveTimer);
  clearTimeout(resumeBannerTimer);
  graphHistory.length = 0;
  document.getElementById('axiom-toast')?.remove();
  document.getElementById('save-error')?.remove();
  closeNoteBubble();
  closePortPopover();
  pendingAnnotationSelection = null;
  inquiryParentNode = null;
  neighborhoodActiveContext = null;
  inquiryModal.style.display = 'none';
  zoomRatio = 1;
  lastSavedPdfScrollTop = null;
  selectedNodeId = null;
  workspace = next;
  graph = next.graph;
  currentSessionId = next.id;
  updateCurrentSessionBadge();
  renderSessionsList();
  updateContextInspector();
}

function acceptWorkspaceUpdate(session) {
  if (session !== workspace) return;
  const oldIds = new Set(graph.nodes.map(n => n.id));
  const previousDoc = graph.activeDoc?.url;
  graph = session.graph;
  // Snapshots containing old server responses cannot safely be replayed.
  graphHistory.length = 0;
  if (!graph.nodes.some(n => n.id === selectedNodeId)) selectedNodeId = null;
  renderNodes();
  requestAnimationFrame(() => renderEdges());
  if (!document.activeElement?.closest('#inspector-content input, #inspector-content textarea')) {
    updateContextInspector();
  }
  if (previousDoc !== graph.activeDoc?.url) {
    restoreSessionActiveDoc();
  } else {
    updateReaderAnnotationCount();
    renderAllVisibleAnnotations();
    renderAnnotationsSidebar();
  }
  loadSessionsListOnly();
  for (const node of graph.nodes) {
    if (node.kind !== 'hardware_probe' || oldIds.has(node.id)) continue;
    const el = nodesContainer.querySelector(`.node[data-id="${CSS.escape(node.id)}"]`);
    el?.classList.add('probe-halo');
    setTimeout(() => el?.classList.remove('probe-halo'), 3600);
    updateStatus(`检测到外部 GDB 硬件探针入图: ${node.title || node.id}`);
  }
}

function showSaveError(message) {
  let banner = document.getElementById('save-error');
  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'save-error';
    banner.setAttribute('role', 'alert');
    banner.innerHTML = '<span></span><button class="btn">重试保存</button><button class="btn">另存为新课题</button><button class="btn">放弃本地修改</button><button class="btn">导出副本</button>';
    const [retry, fork, discard, download] = banner.querySelectorAll('button');
    fork.onclick = () => recoverWorkspace(true);
    discard.onclick = () => recoverWorkspace(false);
    retry.onclick = () => saveGraph();
    download.onclick = () => {
      const file = new Blob([JSON.stringify(graph, null, 2)], { type: 'application/json' });
      const link = document.createElement('a');
      link.download = `${currentSessionId}-backup.json`;
      link.href = URL.createObjectURL(file);
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    };
    document.body.appendChild(banner);
  }
  banner.querySelector('span').textContent = `未保存 · ${message}`;
}

async function recoverWorkspace(asCopy) {
  if (switching || workspace.pending) return;
  if (!asCopy && !confirm('放弃当前未保存的编辑并载入磁盘版本？建议先导出副本。')) return;
  switching = true;
  document.body.inert = true;
  clearTimeout(saveTimer);
  clearTimeout(breakpointSaveTimer);
  clearTimeout(noteDebounceTimer);
  try {
    let target = currentSessionId;
    if (asCopy) {
      const title = (graph.project || '未命名课题') + '（恢复副本）';
      const data = await requestJson('/api/sessions/new', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title, graph })
      });
      target = data.activeId;
    } else {
      const index = await requestJson('/api/sessions');
      if (!index.sessions.some(row => row.id === target)) target = index.activeId;
    }
    const next = await GraphSession.open(target, acceptWorkspaceUpdate);
    activateWorkspace(next);
    renderNodes();
    requestAnimationFrame(() => renderEdges());
    await loadSessionsListOnly();
    await restoreSessionActiveDoc();
    showToastNotification(asCopy ? '本地修改已保存在独立课题中' : '已载入磁盘版本');
  } catch (error) {
    showSaveError(error.message);
  } finally {
    document.body.inert = false;
    switching = false;
  }
}

let saveTimer = null;
async function saveGraph(markDirty = true) {
  const session = workspace;
  if (!session) return false;
  clearTimeout(saveTimer);
  if (markDirty) session.dirty = true;
  try {
    await session.flush();
    if (workspace !== session) return false;
    document.getElementById('save-error')?.remove();
    return true;
  } catch (error) {
    if (workspace === session) showSaveError(error.message);
    return false;
  }
}

function debouncedSave() {
  if (!workspace) return;
  workspace.dirty = true;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => saveGraph(false), 350);
}

window.addEventListener('beforeunload', event => {
  if (workspace?.dirty) {
    event.preventDefault();
    event.returnValue = true;
  }
});

function startVersionPolling() {
  let polling = false;
  setInterval(async () => {
    const session = workspace;
    const canRefresh = () => session === workspace && !switching && !session.dirty && !session.pending &&
      !draggingNodeId && !isPanning && !connectingSourceId && !unpluggingState &&
      !document.activeElement?.matches('input, textarea, [contenteditable=true]');
    if (polling || !session || !canRefresh() || document.hidden) return;
    polling = true;
    try {
      const data = await requestJson(`/api/version?sessionId=${encodeURIComponent(session.id)}`);
      if (canRefresh() && session.tag !== `"${data.revision}"`) await session.refresh(canRefresh);
    } catch (error) {
      if (session === workspace && error.status === 404) {
        if (sessionsList.some(row => row.id === session.id)) {
          await loadSessionsListOnly();
          showToastNotification('课题已在其他窗口删除。可导出当前内容，或切换课题。');
        }
      }
    } finally {
      polling = false;
    }
  }, 1200);
}

// 屏幕坐标转画布世界坐标（消除顶部 54px 导航栏与缩放偏移）
function screenToWorld(clientX, clientY) {
  const container = document.getElementById('canvas-container');
  const rect = container.getBoundingClientRect();
  return {
    x: (clientX - rect.left - pan.x) / zoom,
    y: (clientY - rect.top - pan.y) / zoom
  };
}

// 用当前 DOM 位置连接端口，自动布局动画期间也能跟随卡片。
const nodeElements = new Map();
const edgePaths = new Map();

function getPortCenter(nodeId, isOut) {
  const el = nodeElements.get(nodeId);
  if (!el) return { x: 0, y: 0 };
  return {
    x: el.offsetLeft + (isOut ? el.offsetWidth : 0),
    y: el.offsetTop + el.offsetHeight / 2
  };
}

function renderNodes() {
  world.style.transform = `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`;
  nodesContainer.innerHTML = '';
  nodeElements.clear();
  const counts = incomingCounts();
  graph.nodes.forEach(node => {
    const el = createNodeElement(node, counts.get(node.id) || 0);
    nodeElements.set(node.id, el);
    nodesContainer.appendChild(el);
  });
}

function incomingCounts() {
  const counts = new Map();
  for (const { target } of graph.edges) counts.set(target, (counts.get(target) || 0) + 1);
  return counts;
}

// 创建单个节点 DOM
function createNodeElement(node, incomingCount) {
  const div = document.createElement('div');
  const isGenerating = generating.has(generationKey(node.id));
  div.className = `node ${node.kind} ${node.id === selectedNodeId ? 'selected' : ''} ${node.status === 'pending' ? 'pending' : ''} ${isGenerating ? 'generating' : ''}`;
  div.style.left = `${node.x}px`;
  div.style.top = `${node.y}px`;
  div.dataset.id = node.id;
  if (node.width) {
    div.style.width = `${node.width}px`;
  } else if (node.kind === 'tracer') {
    div.style.width = '740px';
  }

  const kindNames = {
    question: '探索课题',
    material: '文献实证',
    conclusion: '综合结论',
    source_code: '源码实证',
    hardware_probe: '硬件探针',
    tracer: '微观沙盒'
  };

  let statusBadge = '';
  if (isGenerating) {
    statusBadge = `<span style="color: #38bdf8; font-size: 11px;">推理中</span>`;
  } else if (node.status === 'pending') {
    statusBadge = `<span style="color: #f59e0b; font-size: 11px;">待生成</span>`;
  }

  const inPortTitle = incomingCount > 0
    ? `流入依赖 (${incomingCount} 条) · 点击管理断线，或按住向左拖出以拔除连线`
    : `上下文流入 (在此释放连线)`;
  const inPortClass = incomingCount > 0 ? 'port in has-incoming' : 'port in';

  const anchor = node.source_anchor || node.annotation_ref;
  const anchorBadgeHtml = anchor?.doc_name
    ? '<button type="button" class="node-source-anchor-badge"></button>' : '';

  div.innerHTML = `
    <div class="${inPortClass}" data-port="in" data-node="${escapeHtml(node.id)}" title="${inPortTitle}"></div>
    <div class="port out" data-port="out" data-node="${escapeHtml(node.id)}" title="上下文流出 (按住拖拽连线)"></div>
    <div class="node-header">
      <div class="node-title-group">
        <span class="node-badge badge-${escapeHtml(node.kind)}">${escapeHtml(Object.hasOwn(kindNames, node.kind) ? kindNames[node.kind] : node.kind || '节点')}</span>
        <span class="node-title">${escapeHtml(node.title || '未命名节点')}</span>
      </div>
      <div style="display: flex; align-items: center; gap: 4px;">
        ${statusBadge}
        <button class="node-btn-icon node-btn-width" title="一键宽屏展开 / 恢复紧凑 (↔)">↔</button>
        <button class="node-btn-icon node-btn-expand" title="全屏学术阅读 (双击卡片也可进入)">⛶</button>
        <button class="node-btn-icon node-btn-del" title="删除节点">✕</button>
      </div>
    </div>
    <div class="node-content">
      ${node.kind === 'material' 
        ? `${node.imageUrl ? `<div style="margin-bottom: 8px; text-align: center; background: #ffffff; padding: 4px; border-radius: 5px; border: 1px solid rgba(255,255,255,0.2); box-shadow: 0 2px 8px rgba(0,0,0,0.5);"><img src="${node.imageUrl}" style="max-width: 100%; max-height: 180px; object-fit: contain; display: block; margin: 0 auto;" alt="原版公式切片"></div>` : ''}
           ${node.ocrStatus === 'pending' ? `<div style="font-size: 11px; color: #38bdf8; margin-bottom: 6px; display: flex; align-items: center; justify-content: space-between; background: rgba(56, 189, 248, 0.1); padding: 3px 6px; border-radius: 4px; border: 1px dashed rgba(56, 189, 248, 0.4);"><span>正在反编译公式...</span><button type="button" data-retry-ocr class="btn" style="padding: 1px 6px; font-size: 10px; background: rgba(56, 189, 248, 0.2); color: #38bdf8; border: 1px solid rgba(56, 189, 248, 0.5);" title="若时间过长可点击重试">重试</button></div>` : ''}
           ${node.ocrStatus === 'failed' ? `<div style="font-size: 11px; color: #f87171; margin-bottom: 6px; display: flex; align-items: center; justify-content: space-between; background: rgba(239, 68, 68, 0.1); padding: 3px 6px; border-radius: 4px; border: 1px dashed rgba(239, 68, 68, 0.4);"><span>反编译未完成</span><button type="button" data-retry-ocr class="btn" style="padding: 1px 6px; font-size: 10px; background: rgba(239, 68, 68, 0.2); color: #f87171; border: 1px solid rgba(239, 68, 68, 0.5);">重新解析</button></div>` : ''}
           ${anchorBadgeHtml}
           <blockquote>${renderMarkdown(node.excerpt ?? node.content ?? '')}</blockquote>
           ${node.annotation_note ? `<div>个人笔记 · ${escapeHtml(node.annotation_note)}</div>` : ''}
           ${node.citation ? `<div class="citation-chip">出处: ${escapeHtml(node.citation)}</div>` : ''}`
        : node.kind === 'source_code'
        ? `<div class="code-block-wrapper" style="margin-top: 0; margin-bottom: 6px;">
             <div class="code-block-header">
               <span class="code-lang-tag">${escapeHtml((node.language || 'c').toUpperCase())}</span>
               <button class="code-copy-btn" type="button" data-copy-snippet>复制</button>
             </div>
             <pre class="code-pre" style="max-height: 180px;">${highlightCode(node.code || node.content || '', node.language || 'c')}</pre>
           </div>
           ${node.citation ? `<div class="citation-chip">出处: ${escapeHtml(node.citation)}</div>` : ''}`
        : node.kind === 'hardware_probe'
        ? `${node.location ? `<div class="probe-loc-badge">断点: ${escapeHtml(node.location)}</div>` : ''}
           <div class="probe-grid-label"><span>16 通用寄存器快照</span><span style="color: #64748b; font-size: 10px;">x86-64</span></div>
           <div class="reg-grid" style="margin-bottom: 6px;">
             ${renderRegistersHtml(node.registers)}
           </div>
           ${node.disassembly ? `
             <div class="probe-grid-label"><span>反汇编指令流 ($pc)</span></div>
             <div class="disasm-box">${formatDisassemblyHtml(node.disassembly)}</div>
           ` : ''}
           ${node.notes ? `<div style="font-size: 11px; color: #94a3b8; margin-top: 6px; font-style: italic;">备注: ${escapeHtml(node.notes)}</div>` : ''}`
        : node.kind === 'tracer'
        ? `<div class="tracer-container" id="tracer-host-${escapeHtml(node.id)}"></div>`
        : `${anchorBadgeHtml}
           <div class="card-question-text" style="font-weight: 600; color: var(--text-primary); line-height: 1.45; cursor: text;" title="点击可直接在右侧面板编辑问题">${renderMarkdown(node.question || '<em>(点击在此输入具体科研问题...)</em>')}</div>
           <div class="markdown-body" style="margin-top: 8px;">${isGenerating ? '<span style="color: #38bdf8;">模型正在深度严密推演中...</span>' : renderMarkdown(node.response || '(点击右侧请求生成)')}</div>`
      }
    </div>
    <div class="node-footer">
      <span>${node.kind === 'material' ? '客观事实锚点' : (node.kind === 'source_code' ? '源码公理锚点' : (node.kind === 'hardware_probe' ? '硬件物理快照' : (node.kind === 'tracer' ? '可探索微观沙盒' : '模型思考单元')))}</span>
      <div style="font-size: 10.5px; color: #64748b;">双击全屏</div>
      <div class="node-resize-handle" title="拖拽调整卡片宽度"></div>
    </div>
  `;

  div.querySelector('[data-retry-ocr]')?.addEventListener('click', event => {
    window.retryOcrFormula(node.id, event);
  });
  div.querySelector('[data-copy-snippet]')?.addEventListener('click', event => {
    window.copySnippetText(node.id, event);
  });
  const anchorBadge = div.querySelector('.node-source-anchor-badge');
  if (anchorBadge && anchor) {
    const name = String(anchor.doc_name);
    const shortName = name.length > 14 ? name.slice(0, 14) + '…' : name;
    anchorBadge.textContent = `${shortName} · ${evidencePages(anchor)} · 跳转查阅`;
    anchorBadge.title = `查看《${name}》原文`;
    anchorBadge.onclick = event => window.jumpToNodeSourceAnchor(node.id, event);
  }

  // 单击选中（若点击的是问题文本，自动聚焦右侧输入框）
  div.addEventListener('click', (e) => {
    if (e.target.closest('.port, .node-btn-icon, button, a, input, textarea, select, .node-resize-handle')) return;
    selectNode(node.id);
    if (e.target.closest('.card-question-text')) {
      setTimeout(() => {
        const qInput = document.getElementById('node-edit-question');
        if (qInput) qInput.focus();
      }, 60);
    }
  });

  // 双击全屏阅读
  div.addEventListener('dblclick', (e) => {
    if (e.target.closest('.port, .node-btn-icon, button, a, input, textarea, select, .node-resize-handle')) return;
    openCardFullscreen(node);
  });

  // 宽屏/紧凑切换按钮
  const widthBtn = div.querySelector('.node-btn-width');
  if (widthBtn) {
    widthBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      window.toggleNodeWidth(node.id, e);
    });
  }

  // 放大按钮
  const expandBtn = div.querySelector('.node-btn-expand');
  if (expandBtn) {
    expandBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openCardFullscreen(node);
    });
  }

  // 删除按钮
  const delBtn = div.querySelector('.node-btn-del');
  if (delBtn) {
    delBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      deleteNode(node.id);
    });
  }

  // 自由调整卡片宽度拖拽手柄
  const resizeHandle = div.querySelector('.node-resize-handle');
  if (resizeHandle) {
    resizeHandle.addEventListener('mousedown', (e) => {
      e.stopPropagation();
      e.preventDefault();
      const startX = e.clientX;
      const initialWidth = div.offsetWidth;
      div.style.transition = 'none';

      const onMouseMove = (moveEv) => {
        const deltaX = (moveEv.clientX - startX) / (zoom || 1);
        const newWidth = Math.max(300, Math.min(960, Math.round(initialWidth + deltaX)));
        div.style.width = newWidth + 'px';
        node.width = newWidth;
        updateConnectedEdges(node.id);
      };

      const onMouseUp = () => {
        window.removeEventListener('mousemove', onMouseMove);
        window.removeEventListener('mouseup', onMouseUp);
        div.style.transition = '';
        updateConnectedEdges(node.id);
        saveGraph();
      };

      window.addEventListener('mousemove', onMouseMove);
      window.addEventListener('mouseup', onMouseUp);
    });
  }

  // 节点拖拽
  div.addEventListener('mousedown', (e) => {
    if (e.target.closest('.port, .node-btn-icon, button, a, input, textarea, select, .node-resize-handle, .tracer-container')) return;
    draggingNodeId = node.id;
    dragStartPos = { x: e.clientX, y: e.clientY };
    isActuallyDragging = false;
    const worldPos = screenToWorld(e.clientX, e.clientY);
    dragOffset = {
      x: worldPos.x - node.x,
      y: worldPos.y - node.y
    };
    e.stopPropagation();
  });

  if (node.kind === 'tracer') {
    setTimeout(() => {
      const tracerHost = div.querySelector('.tracer-container');
      if (tracerHost) {
        const tracerName = node.tracer || 'socket_lifecycle';
        import(`/tracers/${tracerName}.js?t=${Date.now()}`)
          .then(mod => {
            if (mod && typeof mod.mountTracer === 'function') {
              mod.mountTracer(tracerHost, node.params || {});
            }
          })
          .catch(err => {
            console.error(`Failed to load tracer: ${tracerName}`, err);
            tracerHost.innerHTML = `<div style="padding: 12px; color: #ef4444; font-size: 12px;">沙盒模块加载失败: ${escapeHtml(err.message)}</div>`;
          });
      }
    }, 0);
  }

  return div;
}

// 平滑自适应贝塞尔连线算法（彻底杜绝短间距下控制点反向穿插造成的诡异 S 型折线）
function calculateBezierPath(sx, sy, tx, ty) {
  const deltaX = tx - sx;
  if (deltaX >= 0) {
    // 正常向右流动：当两点极近（如 < 70px）时，拉力 dx 严格按间距缩放，控制点单调递增，曲线丝滑优美
    const dx = Math.min(Math.max(deltaX * 0.45, 12), 220);
    return `M ${sx} ${sy} C ${sx + dx} ${sy}, ${tx - dx} ${ty}, ${tx} ${ty}`;
  } else {
    // 逆向流动（回环/跨列反向依赖）：向外侧柔和环绕
    const offset = Math.max(50, Math.abs(deltaX) * 0.35);
    return `M ${sx} ${sy} C ${sx + offset} ${sy}, ${tx - offset} ${ty}, ${tx} ${ty}`;
  }
}

// 渲染 SVG 连线 (结构变动时调用)
function renderEdges() {
  edgePaths.clear();
  svgEdges.innerHTML = `
    <defs>
      <marker id="arrow" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
        <path d="M 0 1 L 9 5 L 0 9 z" fill="#818cf8" />
      </marker>
      <marker id="arrow-dashed" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
        <path d="M 0 1 L 9 5 L 0 9 z" fill="#34d399" />
      </marker>
    </defs>
    <!-- 专用临时拖拽连线（避免频繁 DOM 创建与销毁） -->
    <path id="temp-connecting-path" class="edge-path" style="stroke: #38bdf8; stroke-dasharray: 5 5; pointer-events: none; display: none;"></path>
    <!-- 专用临时反向拔除/断线连线 -->
    <path id="temp-disconnecting-path" class="edge-path" style="stroke: #f43f5e; stroke-dasharray: 6 5; stroke-width: 3.2px; pointer-events: none; display: none; filter: drop-shadow(0 0 10px rgba(244, 63, 94, 0.85));"></path>
  `;

  (graph.edges || []).forEach(edge => {
    if (!nodeElements.has(edge.source) || !nodeElements.has(edge.target)) return;

    const start = getPortCenter(edge.source, true);
    const end = getPortCenter(edge.target, false);
    const pathD = calculateBezierPath(start.x, start.y, end.x, end.y);

    const isDashed = edge.kind === 'dashed';
    const marker = isDashed ? 'url(#arrow-dashed)' : 'url(#arrow)';

    const hitPath = document.createElementNS("http://www.w3.org/2000/svg", "path");
    hitPath.setAttribute("d", pathD);
    hitPath.setAttribute("class", "edge-hitarea");
    hitPath.dataset.edgeId = edge.id;
    hitPath.dataset.source = edge.source;
    hitPath.dataset.target = edge.target;
    hitPath.dataset.id = edge.id;

    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", pathD);
    path.setAttribute("class", `edge-path ${isDashed ? 'dashed' : ''}`);
    path.setAttribute("marker-end", marker);
    path.dataset.edgeId = edge.id;
    path.dataset.source = edge.source;
    path.dataset.target = edge.target;
    path.dataset.id = edge.id;
    path.title = "点击直接剪断此依赖连线 (或在下游端口拔除)";

    // 鼠标悬停高亮同步
    hitPath.addEventListener("mouseenter", () => path.classList.add("edge-hover"));
    hitPath.addEventListener("mouseleave", () => path.classList.remove("edge-hover"));

    // 点击直接剪断（彻底根除突兀的原生 confirm 弹窗，支持 Ctrl+Z 毫秒级复原）
    hitPath.addEventListener("click", (e) => {
      e.stopPropagation();
      const sNode = graph.nodes.find(n => n.id === edge.source);
      const tNode = graph.nodes.find(n => n.id === edge.target);
      const sTitle = sNode ? (sNode.title || sNode.id) : edge.source;
      const tTitle = tNode ? (tNode.title || tNode.id) : edge.target;
      pushGraphHistory();
      deleteEdge(edge.id);
      showToastNotification(`已剪断依赖：<strong>${escapeHtml(sTitle)}</strong> ➔ <strong>${escapeHtml(tTitle)}</strong>`, () => {
        undoGraph();
      });
    });

    edgePaths.set(edge.id, { hitPath, path });
    // Keep the transparent hit area above the visible stroke, including its center.
    svgEdges.appendChild(path);
    svgEdges.appendChild(hitPath);
  });

  if (connectingSourceId) {
    updateTempConnectingEdge();
  }
  if (unpluggingState && unpluggingState.isDragging) {
    updateDisconnectingEdge();
  }

  // 同步刷新各节点流入端口的连线状态与提示
  const targetCounts = incomingCounts();
  document.querySelectorAll('.port.in').forEach(p => {
    const count = targetCounts.get(p.dataset.node) || 0;
    if (count > 0) {
      p.classList.add('has-incoming');
      p.title = `流入依赖 (${count} 条) · 点击管理断线，或按住向左拖出以拔除连线`;
    } else {
      p.classList.remove('has-incoming');
      p.title = '上下文流入 (在此释放连线)';
    }
  });

  // 保持当前选中的拓扑高亮状态
  if (selectedNodeId) {
    applyTopologyFocus(selectedNodeId);
  }
}

// 拖拽时只更新相邻连线，布局动画时复用 SVG 路径。
function updateConnectedEdges(nodeId = null) {
  for (const edge of graph.edges) {
    if (nodeId && edge.source !== nodeId && edge.target !== nodeId) continue;
    const paths = edgePaths.get(edge.id);
    if (!paths) continue;
    const start = getPortCenter(edge.source, true);
    const end = getPortCenter(edge.target, false);
    const pathD = calculateBezierPath(start.x, start.y, end.x, end.y);
    paths.hitPath.setAttribute('d', pathD);
    paths.path.setAttribute('d', pathD);
  }
}

// 增量更新临时连接线 (0 DOM 销毁)
function updateTempConnectingEdge() {
  const tempPath = document.getElementById('temp-connecting-path');
  if (!tempPath) return;

  if (connectingSourceId) {
    const start = getPortCenter(connectingSourceId, true);
    const pathD = calculateBezierPath(start.x, start.y, tempMousePos.x, tempMousePos.y);
    tempPath.setAttribute("d", pathD);
    tempPath.style.display = "block";
  } else {
    tempPath.style.display = "none";
  }
}

// 增量更新从下游拔除/断开连线的动态路径
function updateDisconnectingEdge() {
  const discPath = document.getElementById('temp-disconnecting-path');
  if (!discPath) return;

  if (unpluggingState && unpluggingState.isDragging) {
    let startX, startY;
    if (unpluggingState.pulledEdge) {
      // 只有一条入边时：从上游端口拔出悬空连线，末端跟随光标游动
      const sPt = getPortCenter(unpluggingState.pulledEdge.source, true);
      startX = sPt.x;
      startY = sPt.y;
    } else {
      // 多条入边时：从下游流入端口射出红色剪断激光线
      const tPt = getPortCenter(unpluggingState.targetId, false);
      startX = tPt.x;
      startY = tPt.y;
    }
    const pathD = calculateBezierPath(startX, startY, tempMousePos.x, tempMousePos.y);
    discPath.setAttribute("d", pathD);
    discPath.style.display = "block";
  } else {
    discPath.style.display = "none";
  }
}

function hideDisconnectingEdge() {
  const discPath = document.getElementById('temp-disconnecting-path');
  if (discPath) discPath.style.display = 'none';
  document.querySelectorAll('.edge-path.unplugging').forEach(el => el.classList.remove('unplugging'));
}

// 拓扑因果聚焦高亮算法 (拓扑降噪与上下文流视效)
function applyTopologyFocus(nodeId) {
  if (!nodeId) {
    document.querySelectorAll('.node').forEach(el => {
      el.classList.remove('topo-focus', 'topo-dim', 'selected');
    });
    document.querySelectorAll('.edge-path').forEach(el => {
      el.classList.remove('topo-focus', 'topo-dim');
    });
    return;
  }

  const focusedNodes = focusedNodeIds(nodeId, graph.edges);

  document.querySelectorAll('.node').forEach(el => {
    const nid = el.dataset.id;
    if (nid === nodeId) {
      el.classList.add('selected', 'topo-focus');
      el.classList.remove('topo-dim');
    } else if (focusedNodes.has(nid)) {
      el.classList.add('topo-focus');
      el.classList.remove('topo-dim', 'selected');
    } else {
      el.classList.remove('topo-focus', 'selected');
      el.classList.add('topo-dim');
    }
  });

  document.querySelectorAll('.edge-path').forEach(el => {
    const s = el.dataset.source;
    const t = el.dataset.target;
    if (s && t && focusedNodes.has(s) && focusedNodes.has(t)) {
      el.classList.add('topo-focus');
      el.classList.remove('topo-dim');
    } else {
      el.classList.remove('topo-focus');
      el.classList.add('topo-dim');
    }
  });
}

// 选中节点
function selectNode(id) {
  selectedNodeId = id;
  applyTopologyFocus(id);
  openDrawer('inspector');
  updateContextInspector();
}

// 带自动连线的新节点也要先整体校验，避免保留指向已删除父节点的边。
function appendGraphNode(node, edge = null) {
  const nodes = [...graph.nodes, node];
  const edges = edge ? [...graph.edges, edge] : graph.edges;
  try {
    buildDag(nodes, edges);
  } catch (error) {
    showDagError(error);
    return false;
  }
  graph.nodes = nodes;
  graph.edges = edges;
  return true;
}

function applyConnection(edge, previous = null) {
  let next;
  try {
    next = planConnection(graph.nodes, graph.edges, edge, previous);
  } catch (error) {
    showDagError(error);
    return;
  }
  pushGraphHistory();
  graph.edges = next;
  saveGraph();
  renderEdges();
  if (selectedNodeId) updateContextInspector();
  if (previous) showToastNotification('连线已改接', undoGraph);
  else updateStatus(`已建立连线: ${edge.source} → ${edge.target}`);
}

// 旧图谱只提示错误；由用户决定剪断哪条边。
function showDagError(error, container = null) {
  if (!(error instanceof DagError)) throw error;
  if (!container) {
    showToastNotification(escapeHtml(error.message));
    return;
  }
  container.textContent = `${error.message}。请修复图谱后再生成解答。`;
  const edge = error.edge;
  if (!edge || graph.edges.filter(e => e.id === edge.id).length !== 1) return;
  const title = id => graph.nodes.find(n => n.id === id)?.title || id;
  const button = document.createElement('button');
  button.className = 'btn';
  button.textContent = `剪断连线：${title(edge.source)} → ${title(edge.target)}`;
  button.onclick = () => {
    if (graph.edges.includes(edge)) deleteEdge(edge.id);
  };
  container.appendChild(button);
}

// 更新上下文审查器面板
function updateContextInspector() {
  const node = graph.nodes.find(n => n.id === selectedNodeId);
  const container = document.getElementById('inspector-content');
  if (!node) {
    container.innerHTML = `<div style="color: #64748b; padding: 20px;">未选择节点。在画布上点击任意节点查看。</div>`;
    return;
  }

  let partition;
  try {
    partition = partitionContext(node.id, graph.nodes, graph.edges);
  } catch (error) {
    showDagError(error, container);
    return;
  }
  const compiled = compilePrompt(partition);

  container.innerHTML = `
    <!-- 节点即时输入/编辑区 -->
    <div style="background: var(--bg-card); border: 1px solid var(--border-color); border-radius: 8px; padding: 12px 14px; margin-bottom: 14px; box-shadow: 0 4px 14px rgba(0, 0, 0, 0.08);">
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">
        <span style="font-size: 11px; font-weight: 700; color: #818cf8; text-transform: uppercase;">课题即时编辑</span>
        <span style="font-size: 11px; color: #64748b; font-family: monospace;">ID: <code>${escapeHtml(node.id)}</code></span>
      </div>

      <div style="margin-bottom: 10px;">
        <label style="font-size: 11px; font-weight: 600; color: #94a3b8; display: block; margin-bottom: 4px;">课题标题：</label>
        <input id="node-edit-title" type="text" class="inquiry-textarea" style="height: 34px; font-size: 13px; font-weight: 600;" value="${escapeHtml(node.title || '')}" placeholder="输入课题简短标题...">
      </div>

      ${node.kind === 'material' ? `
        <div style="margin-bottom: 10px;">
          <label style="font-size: 11px; font-weight: 600; color: #94a3b8; display: block; margin-bottom: 4px;">文献证据正文：</label>
          <textarea id="node-edit-excerpt" class="inquiry-textarea" rows="3" placeholder="在此输入文献证据片段...">${escapeHtml(node.excerpt ?? node.content ?? '')}</textarea>
        </div>
        <div>
          <label style="font-size: 11px; font-weight: 600; color: #94a3b8; display: block; margin-bottom: 4px;">文献出处标签：</label>
          <input id="node-edit-citation" type="text" class="inquiry-textarea" style="height: 32px; font-size: 12px;" value="${escapeHtml(node.citation || '')}" placeholder="如: Liu et al., 2023, p.4">
        </div>
      ` : node.kind === 'source_code' ? `
        <div style="margin-bottom: 10px;">
          <label style="font-size: 11px; font-weight: 600; color: #94a3b8; display: block; margin-bottom: 4px;">编程语言：</label>
          <select id="node-edit-lang" class="inquiry-textarea" style="height: 32px; font-size: 12px; color: #38bdf8; font-weight: 600;">
            <option value="c" ${(node.language || 'c') === 'c' ? 'selected' : ''}>C / C++</option>
            <option value="assembly" ${(node.language || '') === 'assembly' ? 'selected' : ''}>x86-64 汇编 (Assembly)</option>
            <option value="python" ${(node.language || '') === 'python' ? 'selected' : ''}>Python</option>
            <option value="bash" ${(node.language || '') === 'bash' ? 'selected' : ''}>Shell / Bash</option>
            <option value="rust" ${(node.language || '') === 'rust' ? 'selected' : ''}>Rust</option>
            <option value="verilog" ${(node.language || '') === 'verilog' ? 'selected' : ''}>Verilog / 数字逻辑</option>
            <option value="other" ${(node.language || '') === 'other' ? 'selected' : ''}>其它语言</option>
          </select>
        </div>
        <div style="margin-bottom: 10px;">
          <label style="font-size: 11px; font-weight: 600; color: #94a3b8; display: block; margin-bottom: 4px;">源码正文：</label>
          <textarea id="node-edit-code" class="inquiry-textarea" rows="7" style="font-family: 'JetBrains Mono', 'Consolas', monospace; font-size: 11.5px; white-space: pre; line-height: 1.45;" placeholder="输入或修改源码...">${escapeHtml(node.code || node.content || '')}</textarea>
        </div>
        <div>
          <label style="font-size: 11px; font-weight: 600; color: #94a3b8; display: block; margin-bottom: 4px;">源码出处标签：</label>
          <input id="node-edit-citation" type="text" class="inquiry-textarea" style="height: 32px; font-size: 12px;" value="${escapeHtml(node.citation || '')}" placeholder="如: CS:APP3e 第 8.5.6 节 p.534">
        </div>
      ` : node.kind === 'hardware_probe' ? `
        <div style="margin-bottom: 8px;">
          <label style="font-size: 11px; font-weight: 600; color: #94a3b8; display: block; margin-bottom: 4px;">断点源码位置：</label>
          <input id="node-edit-location" type="text" class="inquiry-textarea" style="height: 32px; font-size: 12px;" value="${escapeHtml(node.location || '')}" placeholder="如: eval.c:28 (0x400da2)">
        </div>
        <div style="margin-bottom: 8px;">
          <label style="font-size: 11px; font-weight: 600; color: #94a3b8; display: block; margin-bottom: 4px;">断点调试备注：</label>
          <input id="node-edit-notes" type="text" class="inquiry-textarea" style="height: 32px; font-size: 12px;" value="${escapeHtml(node.notes || '')}">
        </div>
        <div>
          <label style="font-size: 11px; font-weight: 600; color: #94a3b8; display: block; margin-bottom: 4px;">反汇编指令流：</label>
          <textarea id="node-edit-disasm" class="inquiry-textarea" rows="4" style="font-family: 'JetBrains Mono', 'Consolas', monospace; font-size: 11px; white-space: pre;">${escapeHtml(node.disassembly || '')}</textarea>
        </div>
      ` : node.kind === 'tracer' ? `
        <div style="margin-bottom: 8px;">
          <label style="font-size: 11px; font-weight: 600; color: #94a3b8; display: block; margin-bottom: 4px;">微观沙盒模块选择：</label>
          <select id="node-edit-tracer" class="inquiry-textarea" style="height: 32px; font-size: 12px; font-family: monospace;">
            <option value="socket_lifecycle" ${(!node.tracer || node.tracer === 'socket_lifecycle') ? 'selected' : ''}>socket_lifecycle (CS:APP 第11章 并发套接字)</option>
            <option value="cache_direct_mapped" ${node.tracer === 'cache_direct_mapped' ? 'selected' : ''}>cache_direct_mapped (CS:APP 第6章 直接映射Cache)</option>
          </select>
        </div>
        <div>
          <label style="font-size: 11px; font-weight: 600; color: #94a3b8; display: block; margin-bottom: 4px;">沙盒设计与教学目标：</label>
          <textarea id="node-edit-question" class="inquiry-textarea" rows="3" placeholder="在此输入沙盒教学目标或实验指引...">${escapeHtml(node.question || '')}</textarea>
        </div>
      ` : `
        <div>
          <label style="font-size: 11px; font-weight: 600; color: #94a3b8; display: block; margin-bottom: 4px;">待解答问题 / 探索指令：</label>
          <textarea id="node-edit-question" class="inquiry-textarea" rows="3" placeholder="在此输入你的具体科研问题、论证假设或推演指令...">${escapeHtml(node.question || '')}</textarea>
        </div>
      `}
    </div>

    <!-- 拓扑分流统计 -->
    <div style="display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; margin-bottom: 14px;">
      <div style="background: rgba(16, 185, 129, 0.1); border: 1px solid rgba(16, 185, 129, 0.25); border-radius: 8px; padding: 6px 4px; text-align: center;">
        <div style="font-size: 16px; font-weight: 700; color: #34d399;">${partition.materials.length}</div>
        <div style="font-size: 10px; color: #a7f3d0;">文献素材</div>
      </div>
      <div style="background: rgba(6, 182, 212, 0.1); border: 1px solid rgba(6, 182, 212, 0.25); border-radius: 8px; padding: 6px 4px; text-align: center;">
        <div style="font-size: 16px; font-weight: 700; color: #67e8f9;">${(partition.codes ? partition.codes.length : 0) + (partition.probes ? partition.probes.length : 0)}</div>
        <div style="font-size: 10px; color: #a5f3fc;">源码/探针</div>
      </div>
      <div style="background: rgba(99, 102, 241, 0.1); border: 1px solid rgba(99, 102, 241, 0.25); border-radius: 8px; padding: 6px 4px; text-align: center;">
        <div style="font-size: 16px; font-weight: 700; color: #818cf8;">${partition.references.length}</div>
        <div style="font-size: 10px; color: #c7d2fe;">隔离引用</div>
      </div>
      <div style="background: rgba(59, 130, 246, 0.1); border: 1px solid rgba(59, 130, 246, 0.25); border-radius: 8px; padding: 6px 4px; text-align: center;">
        <div style="font-size: 16px; font-weight: 700; color: #60a5fa;">${partition.chainTurns.length}</div>
        <div style="font-size: 10px; color: #bfdbfe;">主干轮数</div>
      </div>
    </div>

    <!-- 核心操作区（置顶优先展示，无需下滚查找） -->
    <div style="display: flex; flex-direction: column; gap: 8px; margin-bottom: 14px;">
      <button id="btn-trigger-generate" class="btn btn-primary" style="justify-content: center; padding: 10px; font-size: 13px; box-shadow: 0 4px 14px rgba(79, 70, 229, 0.4);">
        调用 ${escapeHtml(currentConfig.model)} 原地生成解答
      </button>
      
      <button id="btn-open-inquiry" class="btn" style="justify-content: center; background: rgba(16, 185, 129, 0.15); border-color: rgba(16, 185, 129, 0.4); color: #34d399; padding: 8px; font-size: 12.5px;">
        追问特定概念 / 展开新分支节点
      </button>

      ${node.imageUrl ? `
      <button id="btn-re-ocr" class="btn btn-secondary" style="justify-content: center; background: rgba(245, 158, 11, 0.15); border-color: rgba(245, 158, 11, 0.4); color: #fde68a; padding: 8px; font-size: 12.5px;" title="重新请求视觉模型解析截取图中的 LaTeX 公式与变量">
        反编译提取原图中的 LaTeX 公式与释义
      </button>
      ` : ''}
    </div>

    <div style="background: rgba(99, 102, 241, 0.08); border: 1px solid rgba(99, 102, 241, 0.2); border-radius: 6px; padding: 8px 10px; margin-bottom: 12px; font-size: 11.5px; line-height: 1.45; color: var(--text-primary);">
      <span style="color: #38bdf8; font-weight: 600;">上下文范围</span>
      只纳入能沿连线到达当前节点的上游内容。已有回答中的引用文字仍会保留。
    </div>

    ${node.annotation_ref || node.id.startsWith('n_ann_') ? `
      <details open style="margin-bottom: 12px;">
        <summary>批注出处 · ${escapeHtml(node.citation || '未记录出处')}</summary>
        ${node.kind === 'question' ? `<blockquote>${escapeHtml(node.excerpt || '')}</blockquote>` : ''}
        ${node.annotation_note ? `<div style="white-space: pre-wrap;">个人笔记 · ${escapeHtml(node.annotation_note)}</div>` : ''}
      </details>
    ` : ''}
    ${node.source_anchor ? `
      <details style="margin-bottom: 12px; font-size: 12px;">
        <summary style="cursor: pointer;">随问题发送的文献原文 · ${escapeHtml(node.source_anchor.doc_name || '')}</summary>
        <pre style="max-height: 200px; overflow: auto; white-space: pre-wrap;">${escapeHtml(node.source_anchor.excerpt || '旧问题未保存原文，将在首次生成时重新读取目标页。')}</pre>
      </details>
    ` : ''}

    <!-- 精准 Prompt 折叠查看区（小巧精悍，不挤占界面） -->
    <details open style="background: var(--bg-card); border: 1px solid var(--border-color); border-radius: 8px; padding: 10px;">
      <summary style="font-size: 12px; font-weight: 600; color: var(--text-secondary); cursor: pointer; display: flex; justify-content: space-between; align-items: center;">
        <span>接收的精准 Prompt 预估 (<span id="prompt-token-count">${compiled.estimatedTokens} tokens</span>)</span>
        <button id="btn-copy-prompt" class="btn" style="padding: 2px 8px; font-size: 10.5px;">复制纯净输入</button>
      </summary>
      <div class="prompt-preview-box" style="margin-top: 8px; max-height: 150px;">${escapeHtml(compiled.fullText)}</div>
    </details>
  `;

  // 标题实时编辑联动
  const titleInput = document.getElementById('node-edit-title');
  if (titleInput) {
    titleInput.oninput = (e) => {
      const liveNode = graph.nodes.find(n => n.id === node.id);
      if (liveNode) {
        liveNode.title = e.target.value.trim() || '未命名课题';
        const titleEl = nodeElements.get(node.id)?.querySelector('.node-title');
        if (titleEl) titleEl.innerText = liveNode.title;
      }
      debouncedSave();
    };
  }

  // 源码代码实时编辑联动
  const codeInput = document.getElementById('node-edit-code');
  if (codeInput) {
    codeInput.oninput = (e) => {
      const liveNode = graph.nodes.find(n => n.id === node.id);
      if (liveNode) {
        liveNode.code = e.target.value;
        const pre = nodeElements.get(node.id)?.querySelector('.code-pre');
        if (pre) pre.innerHTML = highlightCode(liveNode.code || '', liveNode.language || 'c');
      }
      debouncedSave();
    };
  }

  // 源码编程语言实时切换联动
  const langSelect = document.getElementById('node-edit-lang');
  if (langSelect) {
    langSelect.onchange = (e) => {
      const liveNode = graph.nodes.find(n => n.id === node.id);
      if (liveNode) {
        liveNode.language = e.target.value;
        const tag = nodeElements.get(node.id)?.querySelector('.code-lang-tag');
        if (tag) tag.innerText = (liveNode.language || 'c').toUpperCase();
        const pre = nodeElements.get(node.id)?.querySelector('.code-pre');
        if (pre) pre.innerHTML = highlightCode(liveNode.code || '', liveNode.language || 'c');
      }
      debouncedSave();
    };
  }

  // 硬件探针断点位置联动
  const locInput = document.getElementById('node-edit-location');
  if (locInput) {
    locInput.oninput = (e) => {
      const liveNode = graph.nodes.find(n => n.id === node.id);
      if (liveNode) {
        liveNode.location = e.target.value;
        const locBadge = nodeElements.get(node.id)?.querySelector('.probe-loc-badge');
        if (locBadge) locBadge.innerText = `断点: ${liveNode.location}`;
      }
      debouncedSave();
    };
  }

  // 硬件探针断点备注联动
  const notesInput = document.getElementById('node-edit-notes');
  if (notesInput) {
    notesInput.oninput = (e) => {
      const liveNode = graph.nodes.find(n => n.id === node.id);
      if (liveNode) liveNode.notes = e.target.value;
      debouncedSave();
    };
  }

  // 微观沙盒模块名称与类型切换联动
  const tracerInput = document.getElementById('node-edit-tracer');
  if (tracerInput) {
    tracerInput.onchange = (e) => {
      const liveNode = graph.nodes.find(n => n.id === node.id);
      if (liveNode) {
        liveNode.tracer = e.target.value.trim();
        if (liveNode.tracer === 'cache_direct_mapped') {
          liveNode.title = '直接映射 Cache 命中与缺失单步推演 (CS:APP 第 6 章)';
          liveNode.question = '探索 8-bit 地址总线下 Tag/Set Index/Offset 硬件拆分与冲突缺失/颠簸机理';
        } else if (liveNode.tracer === 'socket_lifecycle') {
          liveNode.title = '并发套接字生命周期单步器 (CS:APP 第 11 章)';
          liveNode.question = '探索多进程并发服务器下描述符拷贝、引用计数(refcnt)与四次挥手触发机理';
        }
        renderNodes();
        debouncedSave();
      }
    };
  }

  // 问题/探索指令实时编辑联动
  const questionInput = document.getElementById('node-edit-question');
  if (questionInput) {
    questionInput.oninput = (e) => {
      const liveNode = graph.nodes.find(n => n.id === node.id);
      if (liveNode) {
        liveNode.question = e.target.value;
        if (liveNode.status === 'done') {
          liveNode.status = 'pending';
        }
        const qEl = nodeElements.get(node.id)?.querySelector('.card-question-text');
        if (qEl) qEl.innerHTML = renderMarkdown(liveNode.question || '<em>(点击右侧输入问题...)</em>');
        // 实时重编译当前 Prompt 预估
        const p = partitionContext(node.id, graph.nodes, graph.edges);
        const c = compilePrompt(p);
        const promptBox = document.querySelector('.prompt-preview-box');
        if (promptBox) promptBox.innerText = c.fullText;
        const tokenSpan = document.getElementById('prompt-token-count');
        if (tokenSpan) tokenSpan.innerText = `${c.estimatedTokens} tokens`;
      }
      debouncedSave();
    };
  }

  // 文献摘录实时编辑联动
  const excerptInput = document.getElementById('node-edit-excerpt');
  if (excerptInput) {
    excerptInput.oninput = (e) => {
      const liveNode = graph.nodes.find(n => n.id === node.id);
      if (liveNode) {
        liveNode.excerpt = e.target.value;
        const bq = nodeElements.get(node.id)?.querySelector('.node-content blockquote');
        if (bq) bq.innerHTML = renderMarkdown(liveNode.excerpt || '');
      }
      debouncedSave();
    };
  }
  const citationInput = document.getElementById('node-edit-citation');
  if (citationInput) {
    citationInput.oninput = (e) => {
      const liveNode = graph.nodes.find(n => n.id === node.id);
      if (liveNode) {
        liveNode.citation = e.target.value;
        const chip = nodeElements.get(node.id)?.querySelector('.citation-chip');
        if (chip) chip.innerText = `出处: ${liveNode.citation}`;
      }
      debouncedSave();
    };
  }

  document.getElementById('btn-copy-prompt').onclick = (e) => {
    e.stopPropagation();
    const p = partitionContext(node.id, graph.nodes, graph.edges);
    const c = compilePrompt(p);
    navigator.clipboard.writeText(c.fullText);
    alert("已复制编译好的精准上下文！");
  };

  document.getElementById('btn-trigger-generate').onclick = () => {
    generateAnswerForNode(node);
  };

  document.getElementById('btn-open-inquiry').onclick = () => {
    openConceptInquiryModal(node);
  };

  const btnReOcr = document.getElementById('btn-re-ocr');
  if (btnReOcr) {
    btnReOcr.onclick = () => {
      retryOcrFormula(node.id);
    };
  }
}

// 原地调用大模型生成答案
async function generateAnswerForNode(node) {
  const session = workspace;
  const key = generationKey(node.id);
  if (!session || switching || generating.has(key)) return;
  const trimmedQ = (node.question || '').trim();
  if (!trimmedQ || trimmedQ === '请输入你的探索问题...') {
    alert("当前课题问题仍为空或处于占位符状态，请先在右侧输入具体的科研问题后再发起生成！");
    const qInput = document.getElementById('node-edit-question');
    if (qInput) qInput.focus();
    return;
  }

  // 发起前实时重新编译最新 Prompt（确保包含用户刚敲入的最新字符）
  let partition;
  try {
    partition = partitionContext(node.id, graph.nodes, graph.edges);
  } catch (error) {
    showDagError(error);
    return;
  }
  const compiled = compilePrompt(partition);
  const promptText = compiled.fullText;

  const btn = document.getElementById('btn-trigger-generate');
  if (btn) {
    btn.disabled = true;
    btn.innerText = `正在调用 ${currentConfig.model} 深度推演中...`;
  }

  generating.add(key);
  renderNodes();
  requestAnimationFrame(() => renderEdges());
  updateStatus(`正在请求 ${currentConfig.model} 生成 #${node.id} ...`);

  try {
    if (!await saveGraph(false) || workspace !== session) return;
    const latest = graph.nodes.find(n => n.id === node.id);
    if (!latest || compilePrompt(partitionContext(node.id, graph.nodes, graph.edges)).fullText !== promptText) {
      updateStatus('上游内容已变化，请确认后重新生成。');
      return;
    }
    const res = await fetch('/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        nodeId: node.id,
        prompt: promptText,
        source_anchor: node.source_anchor,
        model: currentConfig.model,
        sessionId: session.id,
        revision: session.tag.slice(1, -1)
      })
    });
    const data = await res.json();
    if (workspace !== session) return;
    if (data.ok) {
      // The server already committed the answer. Never blindly save our original graph over it.
      if (session.pending || session.dirty) await saveGraph(false);
      if (workspace === session) {
        await session.refresh(() => workspace === session && !session.pending);
        if (workspace === session) updateStatus(`${currentConfig.model} 已为 #${node.id} 生成解答`);
      }
    } else {
      showEngineDiagnosticModal(data);
      updateStatus(`推演失败: ${data.error || '未知异常'}`);
    }
  } catch (err) {
    if (workspace !== session) return;
    showEngineDiagnosticModal({
      ok: false,
      error_type: 'network_error',
      error: `前端网络请求中断: ${err.message}`,
      api_base: currentConfig.api_base,
      model: currentConfig.model,
      diagnostics: [
        "请检查本地 AxiomFlow 服务 (http://localhost:8765) 是否正常运行",
        "检查浏览器是否安装了阻止本地请求的网络插件"
      ]
    });
    updateStatus(`请求或同步失败: ${err.message}`);
  } finally {
    generating.delete(key);
    if (workspace === session) {
      renderNodes();
      requestAnimationFrame(() => renderEdges());
      if (selectedNodeId === node.id && !document.activeElement?.matches('input, textarea')) {
        updateContextInspector();
      }
    }
  }
}

// 提取节点文本中的关键学术概念
function extractConceptsFromNode(node) {
  const fullText = `${node.title || ''} ${node.question || ''} ${node.response || ''} ${node.excerpt || ''}`;
  const concepts = new Set();

  const quoteRegex = /[“"”'‘']([^“”"'\n]{2,20})[”"’']|[【《]([^【】《》\n]{2,20})[】》]/g;
  let match;
  while ((match = quoteRegex.exec(fullText)) !== null) {
    const term = (match[1] || match[2] || '').trim();
    if (term.length >= 2 && term.length <= 18) concepts.add(term);
  }

  const englishMatches = fullText.match(/\b([A-Z][a-zA-Z]*(?:\s+[a-zA-Z]+){0,3})\b/g) || [];
  englishMatches.forEach(term => {
    if (term.length >= 4 && term.length <= 25 && !['Turn', 'Section', 'TACL', 'Node'].includes(term)) {
      concepts.add(term);
    }
  });

  const vocab = [
    '自注意力', '注意力机制', '合理化偏差', '语义惯性', '中间丢失', '长上下文',
    '自回归概率', '物理隔离', 'DAG拓扑门禁', '长距依赖', '信息感知度', '先入为主',
    '反例边界', '假设推翻', '拓扑剪枝', '证据闭环'
  ];
  vocab.forEach(kw => {
    if (fullText.includes(kw)) concepts.add(kw);
  });

  if (node.title && node.title.includes('：')) {
    const sub = node.title.split('：')[1].trim();
    if (sub.length >= 2 && sub.length <= 16) concepts.add(sub);
  }

  return Array.from(concepts).slice(0, 8);
}

// 打开“概念询问与展开”对话框
function openConceptInquiryModal(node, initialConcept = null) {
  inquiryRequest++;
  inquiryParentNode = node;
  neighborhoodActiveContext = null;
  document.getElementById('btn-submit-inquiry').textContent = '创建追问分支';
  const banner = document.getElementById('inquiry-neighborhood-banner');
  if (banner) banner.style.display = 'none';

  const headingEl = document.getElementById('inquiry-modal-heading');
  if (headingEl) headingEl.innerText = '针对上游论断展开概念询问';

  document.getElementById('inquiry-parent-title').innerText = `来源节点: #${node.id} - ${node.title || node.question}`;

  const chipsContainer = document.getElementById('concept-chips-container');
  chipsContainer.innerHTML = '';

  const concepts = extractConceptsFromNode(node);
  if (initialConcept && !concepts.includes(initialConcept)) {
    concepts.unshift(initialConcept);
  }

  if (concepts.length === 0) {
    chipsContainer.innerHTML = `<span style="font-size: 11px; color: #64748b;">(未自动提取到特征词，请在下方自由输入)</span>`;
  } else {
    concepts.forEach(c => {
      const chip = document.createElement('div');
      chip.className = 'concept-chip';
      chip.innerText = `+ ${c}`;
      chip.title = `点击填入关于【${c}】的追问模板`;
      chip.onclick = () => {
        const textarea = document.getElementById('inquiry-question-input');
        textarea.value = `解释一下【${c}】的概念、核心含义与实际应用场景。`;
        textarea.focus();
      };
      chipsContainer.appendChild(chip);
    });
  }

  const textarea = document.getElementById('inquiry-question-input');
  if (initialConcept) {
    textarea.value = `解释一下【${initialConcept}】的概念、核心含义与实际应用场景。`;
  } else {
    textarea.value = concepts.length > 0 
      ? `解释一下【${concepts[0]}】的概念、核心含义与实际应用场景。`
      : '';
  }

  inquiryModal.style.display = 'flex';
  setTimeout(() => {
    textarea.focus();
  }, 100);
}

// 提交概念询问并生成新分支
async function submitConceptInquiry() {
  const isNeighborhood = Boolean(neighborhoodActiveContext);
  const parentId = isNeighborhood
    ? document.getElementById('inquiry-parent-select').value
    : inquiryParentNode?.id;
  const parentNode = parentId ? graph.nodes.find(node => node.id === parentId) : null;
  if (!parentNode && (parentId || !isNeighborhood)) {
    alert('关联节点已不存在，请重新选择上游节点或独立研读。');
    return;
  }

  const textarea = document.getElementById('inquiry-question-input');
  const userQuestion = textarea.value.trim();

  if (!userQuestion) {
    alert("请输入你要询问或推演的问题！");
    return;
  }

  let newTitle = isNeighborhood ? "文献邻域研读" : "深入追问";
  const matched = userQuestion.match(/【([^】]+)】/);
  if (matched) {
    newTitle = isNeighborhood ? `邻域研读：${matched[1]}` : `概念追问：${matched[1]}`;
  } else {
    newTitle = userQuestion.slice(0, 18) + (userQuestion.length > 18 ? '...' : '');
  }

  const newId = `n_inquiry_${Date.now()}`;
  const shouldAutoAsk = document.getElementById('inquiry-auto-ask').checked;

  const posX = parentNode ? (parentNode.x ?? 100) + 460 : 100;
  let posY = parentNode?.y ?? 80;
  // Independent inquiries have no parent to offset from. Reserve an empty row.
  for (const other of [...graph.nodes].sort((a, b) => a.y - b.y)) {
    if (!Number.isFinite(other.x) || !Number.isFinite(other.y)) continue;
    const el = nodeElements.get(other.id);
    if (other.x >= posX + 380 || other.x + (el?.offsetWidth || 360) + 20 <= posX) continue;
    if (other.y >= posY + 260) break;
    posY = Math.max(posY, other.y + (el?.offsetHeight || 240) + 36);
  }

  const newNode = {
    id: newId,
    kind: 'question',
    title: newTitle,
    question: userQuestion,
    response: '',
    status: 'idle',
    x: posX,
    y: posY
  };

  if (neighborhoodActiveContext) {
    // Save the exact excerpt even if the user chooses to generate later.
    newNode.source_anchor = neighborhoodActiveContext;
  }

  if (!appendGraphNode(newNode, parentNode && {
    id: `e_${newId}`, source: parentNode.id, target: newId, kind: 'solid'
  })) return;

  saveGraph();
  renderNodes();
  requestAnimationFrame(() => renderEdges());
  selectNode(newId);
  inquiryModal.style.display = 'none';
  inquiryParentNode = null;

  neighborhoodActiveContext = null;
  const banner = document.getElementById('inquiry-neighborhood-banner');
  if (banner) banner.style.display = 'none';

  if (shouldAutoAsk) await generateAnswerForNode(newNode);
}

// 抽屉展开与选项卡切换 (保持上次阅读位置)
let lastSavedPdfScrollTop = null;

function openDrawer(tab) {
  if (activeTab === 'reader' && currentPdfDoc) {
    lastSavedPdfScrollTop = document.getElementById('pdf-view-container').scrollTop;
  }
  activeTab = tab;
  drawer.classList.add('open');

  const btnToggleReader = document.getElementById('btn-toggle-reader');
  if (btnToggleReader) {
    btnToggleReader.classList.toggle('active', tab === 'reader');
  }

  if (tab === 'reader') {
    if (!drawer.style.width || drawer.style.width === '420px') {
      drawer.style.width = '50vw';
    }
    const btnHalf = document.getElementById('btn-drawer-half');
    const btnCompact = document.getElementById('btn-drawer-compact');
    const btnWide = document.getElementById('btn-drawer-wide');
    if (btnHalf) btnHalf.classList.add('active');
    if (btnCompact) btnCompact.classList.remove('active');
    if (btnWide) btnWide.classList.remove('active');
    
    const current = reader;
    requestAnimationFrame(() => {
      if (reader !== current || !currentPdfDoc || !pdfPages) return;
      const scroller = document.getElementById('pdf-view-container');
      const top = lastSavedPdfScrollTop ?? graph.activeDoc?.scrollTop;
      if (top != null) scroller.scrollTop = top;
      else scrollToPage(currentPdfPageNum, false);
    });
  }
  document.querySelectorAll('.drawer-tab').forEach(el => {
    el.classList.toggle('active', el.dataset.tab === tab);
  });
  document.getElementById('inspector-panel').style.display = tab === 'inspector' ? 'block' : 'none';
  document.getElementById('reader-panel').style.display = tab === 'reader' ? 'flex' : 'none';
}

function closeDrawer() {
  const pdfViewContainer = document.getElementById('pdf-view-container');
  if (pdfViewContainer && currentDocMode === 'pdf' && activeTab === 'reader') {
    lastSavedPdfScrollTop = pdfViewContainer.scrollTop;
  }
  drawer.classList.remove('open');
  const btnToggleReader = document.getElementById('btn-toggle-reader');
  if (btnToggleReader) {
    btnToggleReader.classList.remove('active');
  }
}

// ==========================================
// 文献阅读器与文献资产解耦引擎 (PDF.js + Markdown)
// ==========================================

let currentDocMode = 'markdown'; // 'markdown' | 'pdf'
let currentPdfDoc = null;
let currentPdfPageNum = 1;
let reader = null;
let pdfPages = null;
let cancelSnip = () => {};
let currentDocTitle = '文献原文';
let zoomRatio = 1;
let resizePdfTimer = null;
let materialsCatalog = [];
let isRestoringBreakpoint = false;
let breakpointSaveTimer = null;

// 初始化文献系统
async function initDocumentSystem() {
  if (window.pdfjsLib) {
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = './vendor/pdfjs/pdf.worker.min.js';
  }

  setupPdfControls();
  setupDrawerResizer();
  setupPdfSnipper();

  function updateReadingProgressBar(el) {
    const line = document.getElementById('reader-progress-line');
    if (!line || !el) return;
    const maxScroll = el.scrollHeight - el.clientHeight;
    if (maxScroll <= 0) {
      line.style.width = '0%';
      return;
    }
    const pct = Math.min(100, Math.max(0, (el.scrollTop / maxScroll) * 100));
    line.style.width = `${pct}%`;
  }

  // 划词批注监听 (Markdown 模式)
  const mdContainer = document.getElementById('paper-content');
  if (mdContainer) {
    mdContainer.onmouseup = (e) => {
      if (currentDocMode !== 'markdown') return;
      handlePdfTextSelection(e);
    };
    mdContainer.onscroll = () => {
      saveReadingBreakpoint();
      updateReadingProgressBar(mdContainer);
    };
  }

  // PDF 划词批注监听与连续滚动阅读进度指示
  const pdfViewContainer = document.getElementById('pdf-view-container');
  if (pdfViewContainer) {
    pdfViewContainer.onmouseup = (e) => {
      if (currentDocMode !== 'pdf') return;
      handlePdfTextSelection(e);
    };
    pdfViewContainer.addEventListener('scroll', () => {
      saveReadingBreakpoint();
      updateReadingProgressBar(pdfViewContainer);
    }, { passive: true });
  }

  // 本地文件上传与解析
  const fileInput = document.getElementById('input-upload-file');
  if (fileInput) {
    fileInput.onchange = (e) => {
      if (e.target.files && e.target.files[0]) {
        handleUploadMaterialFile(e.target.files[0]);
        e.target.value = '';
      }
    };
  }

  // 支持拖拽文件到阅读面板
  const readerPanel = document.getElementById('reader-panel');
  if (readerPanel) {
    readerPanel.ondragover = (e) => {
      e.preventDefault();
      readerPanel.style.outline = '2px dashed #6366f1';
      readerPanel.style.outlineOffset = '-4px';
    };
    readerPanel.ondragleave = () => {
      readerPanel.style.outline = 'none';
    };
    readerPanel.ondrop = (e) => {
      e.preventDefault();
      readerPanel.style.outline = 'none';
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]) {
        handleUploadMaterialFile(e.dataTransfer.files[0]);
      }
    };
  }

  // 文献下拉切换监听
  const docSelector = document.getElementById('doc-selector');
  if (docSelector) {
    docSelector.onchange = async () => {
      const selectedOpt = docSelector.selectedOptions[0];
      if (!selectedOpt || !selectedOpt.value) return;
      const url = selectedOpt.value;
      const type = selectedOpt.dataset.type || (url.toLowerCase().endsWith('.pdf') ? 'pdf' : 'markdown');
      const name = selectedOpt.dataset.name || selectedOpt.innerText;
      const title = selectedOpt.dataset.title || name;
      await switchActiveDocument({ url, type, name, title }, true);
    };
  }

  await loadMaterialsCatalog();
  await restoreSessionActiveDoc();
}

// 获取文献库资产列表
async function loadMaterialsCatalog() {
  try {
    const res = await fetch('/api/materials');
    const data = await res.json();
    materialsCatalog = data.materials || [];
    renderDocSelectorOptions();
  } catch (e) {
    console.warn("获取文献列表异常:", e);
  }
}

function renderDocSelectorOptions() {
  const selector = document.getElementById('doc-selector');
  if (!selector) return;
  selector.innerHTML = '';

  if (materialsCatalog.length === 0) {
    selector.innerHTML = '<option value="">(资产库暂无文献)</option>';
    return;
  }

  const activeUrl = graph.activeDoc ? graph.activeDoc.url : '';
  materialsCatalog.forEach(m => {
    const opt = document.createElement('option');
    opt.value = m.url;
    opt.dataset.type = m.type;
    opt.dataset.name = m.name;
    opt.dataset.title = m.title;
    opt.innerText = m.name;
    if (activeUrl === m.url || graph.activeDoc?.name === m.name) {
      opt.selected = true;
    }
    selector.appendChild(opt);
  });
}

// 切换当前活跃文献资产
async function switchActiveDocument(docInfo, resetProgress = false) {
  if (!docInfo || !docInfo.url) return;

  if (!graph.activeDoc || graph.activeDoc.url !== docInfo.url) {
    graph.activeDoc = { drawerWidth: drawer.style.width };
  }
  graph.activeDoc.url = docInfo.url;
  graph.activeDoc.type = docInfo.type || (docInfo.url.toLowerCase().endsWith('.pdf') ? 'pdf' : 'markdown');
  graph.activeDoc.name = docInfo.name || docInfo.title;
  graph.activeDoc.title = docInfo.title || docInfo.name;

  if (resetProgress) {
    graph.activeDoc.currentPage = 1;
    graph.activeDoc.scrollTop = 0;
  }

  debouncedSave();
  renderDocSelectorOptions();

  if (graph.activeDoc.type === 'pdf') {
    await loadPdfDocument(graph.activeDoc.url, graph.activeDoc.title, graph.activeDoc);
  } else {
    await loadMarkdownDocument(graph.activeDoc.url, graph.activeDoc.title, graph.activeDoc);
  }
  updateReaderAnnotationCount();
  renderAllVisibleAnnotations();
}

// 恢复当前课题绑定的文献资产与断点
async function restoreSessionActiveDoc() {
  const activeDoc = graph.activeDoc;
  if (activeDoc && activeDoc.url) {
    renderDocSelectorOptions();
    if (activeDoc.type === 'pdf') {
      await loadPdfDocument(activeDoc.url, activeDoc.title || activeDoc.name, activeDoc);
    } else {
      await loadMarkdownDocument(activeDoc.url, activeDoc.title || activeDoc.name, activeDoc);
    }
  } else {
    // 寻找默认示例文献或首个文献
    const defaultItem = materialsCatalog.find(m => m.name.includes('王京凡') || m.type === 'pdf') || materialsCatalog[0];
    if (defaultItem) {
      await switchActiveDocument(defaultItem, false);
    } else {
      await loadMarkdownDocument('/materials/sample_paper.md', '文献原文：Lost in the Middle');
    }
  }
  updateReaderAnnotationCount();
  renderAllVisibleAnnotations();
}

// 处理本地文献文件上传
async function handleUploadMaterialFile(file) {
  if (!file) return;
  if (!file.size || file.size > 64 * 1024 * 1024) {
    alert('请选择非空文献，文件大小不能超过 64 MiB。');
    return;
  }
  const sessionId = currentSessionId;
  const previousUrl = graph.activeDoc?.url;
  try {
    updateStatus(`正在上传文献《${file.name}》...`);
    const contentBase64 = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.split(',')[1]);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
    const res = await fetch('/api/upload-material', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: file.name, contentBase64 })
    });
    const data = await res.json();
    if (!res.ok || !data.ok || !data.material) throw new Error(data.error || '上传失败');
    await loadMaterialsCatalog();
    if (sessionId !== currentSessionId || previousUrl !== graph.activeDoc?.url) return;
    await switchActiveDocument(data.material, true);
    if (sessionId !== currentSessionId || data.material.url !== graph.activeDoc?.url) return;
    openDrawer('reader');
    updateStatus(`已上传并绑定《${data.material.name}》`);
  } catch (e) {
    updateStatus('文献上传失败');
    alert('上传文献失败：' + e.message);
  }
}

// 保存阅读断点状态（防抖无感写入图谱元数据）
function rememberReadingPosition() {
  clearTimeout(breakpointSaveTimer);
  breakpointSaveTimer = null;
  if (isRestoringBreakpoint || !graph.activeDoc || !reader || reader.session !== workspace) return;
  const doc = graph.activeDoc;
  if (currentDocMode === 'pdf' && pdfPages?.slots.size) {
    const scroller = document.getElementById('pdf-view-container');
    if (!scroller.clientWidth) return;
    const pos = pdfPosition();
    doc.currentPage = pos.page;
    doc.pageOffset = pos.offset;
    doc.scrollTop = lastSavedPdfScrollTop = scroller.scrollTop;
    doc.zoomRatio = zoomRatio;
    delete doc.userScale;
  } else if (currentDocMode === 'markdown') {
    doc.scrollTop = document.getElementById('paper-content').scrollTop;
  } else return;
  doc.drawerWidth = drawer.style.width;
  debouncedSave();
}

function saveReadingBreakpoint() {
  if (isRestoringBreakpoint || !reader || reader.session !== workspace) return;
  clearTimeout(breakpointSaveTimer);
  breakpointSaveTimer = setTimeout(rememberReadingPosition, 250);
}

function startReading(mode, title) {
  clearTimeout(breakpointSaveTimer);
  clearTimeout(resumeBannerTimer);
  clearTimeout(resizePdfTimer);
  document.getElementById('reader-resume-banner').style.display = 'none';
  document.getElementById('reader-annotation-toolbar').style.display = 'none';
  pendingAnnotationSelection = null;
  closeNoteBubble();
  cancelSnip();
  reader?.controller.abort();
  pdfPages?.dispose();
  pdfPages = null;
  reader?.loading?.destroy().catch(() => {});
  reader = { session: workspace, controller: new AbortController() };
  currentPdfDoc = null;
  currentPdfOutline = [];
  currentPdfPageNum = 1;
  lastSavedPdfScrollTop = null;
  isRestoringBreakpoint = true;
  currentDocTitle = title;
  switchDocMode(mode);
  document.getElementById('pdf-outline-tree').replaceChildren();
  document.getElementById('paper-content').replaceChildren();
  return reader;
}

function switchDocMode(mode) {
  currentDocMode = mode;
  const mdContainer = document.getElementById('paper-content');
  const pdfWrapper = document.getElementById('pdf-view-wrapper');
  const pdfToolbar = document.getElementById('pdf-toolbar');

  if (mode === 'pdf') {
    if (mdContainer) mdContainer.style.display = 'none';
    if (pdfWrapper) pdfWrapper.style.display = 'flex';
    if (pdfToolbar) pdfToolbar.style.display = 'flex';
  } else {
    if (mdContainer) mdContainer.style.display = 'block';
    if (pdfWrapper) pdfWrapper.style.display = 'none';
    if (pdfToolbar) pdfToolbar.style.display = 'none';
  }
}

async function loadMarkdownDocument(url, docTitle, savedState = null) {
  const current = startReading('markdown', docTitle);
  const container = document.getElementById('paper-content');
  try {
    const res = await fetch(url, { signal: current.controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    if (current !== reader) return;
    container.innerHTML = renderMarkdown(text);
    container.scrollTop = savedState?.scrollTop || 0;
    updateStatus(`已载入文献: ${docTitle}`);
  } catch (error) {
    if (current !== reader) return;
    container.textContent = `文献未能载入（${error.message}），请选择其他文献或重新上传。`;
  } finally {
    if (current === reader) isRestoringBreakpoint = false;
  }
}

let currentPdfOutline = [];

async function loadPdfDocument(source, docTitle, savedState = null) {
  const current = startReading('pdf', docTitle);
  try {
    updateStatus(`正在载入 PDF: ${docTitle}`);
    if (savedState?.drawerWidth) drawer.style.width = savedState.drawerWidth;
    // Abort the HTTP transfer before starting a PDF.js worker. Terminating a
    // worker while its URL request is pending can leave an unhandled rejection.
    const response = await fetch(source, { signal: current.controller.signal });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    const bytes = await response.arrayBuffer();
    if (reader !== current) return;
    current.loading = window.pdfjsLib.getDocument({ data: bytes, isEvalSupported: false });
    const doc = await current.loading.promise;
    if (current !== reader) return;
    currentPdfDoc = doc;
    currentPdfPageNum = Math.min(doc.numPages, Math.max(1, savedState?.currentPage || 1));
    zoomRatio = Math.min(3, Math.max(0.5, savedState?.zoomRatio || 1));
    document.getElementById('pdf-page-count').textContent = doc.numPages;
    const input = document.getElementById('pdf-page-input');
    input.value = currentPdfPageNum;
    input.max = doc.numPages;
    await buildContinuousScrollLayout({
      page: currentPdfPageNum, offset: savedState?.pageOffset,
      legacyTop: savedState?.scrollTop, legacyScale: savedState?.userScale
    });
    if (current !== reader) return;
    if (savedState?.currentPage > 1) showResumeReadingBanner(currentPdfPageNum);
    loadPdfOutline(doc);
    updateStatus(`PDF 已载入，共 ${doc.numPages} 页`);
  } catch (error) {
    if (current !== reader) return;
    isRestoringBreakpoint = false;
    currentPdfDoc = null;
    pdfPages?.dispose();
    pdfPages = null;
    document.getElementById('pdf-continuous-scroll').textContent =
      `PDF 未能载入（${error.message}），请选择其他文献或重新上传。`;
    updateStatus('PDF 未能载入');
  }
}

// 解析并渲染 PDF 章节大纲树
async function loadPdfOutline(doc) {
  const treeContainer = document.getElementById('pdf-outline-tree');
  if (!treeContainer) return;
  treeContainer.innerHTML = '<div style="color: #64748b; padding: 12px; text-align: center;">正在解析章节大纲...</div>';

  try {
    const rawOutline = await doc.getOutline();
    if (doc !== currentPdfDoc || reader.manualOutline) return;
    if (!rawOutline || rawOutline.length === 0) {
      currentPdfOutline = [];
      renderFallbackOutline(doc.numPages);
      return;
    }

    const resolved = await resolveOutlineDestinations(doc, rawOutline);
    if (doc !== currentPdfDoc || reader.manualOutline) return;
    currentPdfOutline = resolved;
    assignOutlineEndPages(currentPdfOutline, doc.numPages);
    renderOutlineTree(currentPdfOutline);
  } catch (err) {
    if (doc !== currentPdfDoc || reader.manualOutline) return;
    console.warn("解析 PDF 目录大纲失败:", err);
    currentPdfOutline = [];
    renderFallbackOutline(doc.numPages);
  }
}

// 递归计算每个大纲条目的终止页码范围
function assignOutlineEndPages(items, totalPages) {
  const flat = [];
  function walk(list) {
    list.forEach(it => {
      if (it.pageNum) flat.push(it);
      if (it.items && it.items.length > 0) walk(it.items);
    });
  }
  walk(items);
  flat.sort((a, b) => a.pageNum - b.pageNum);

  for (let i = 0; i < flat.length; i++) {
    const current = flat[i];
    const next = flat.slice(i + 1).find(it => it.pageNum > current.pageNum);
    current.endPage = next ? Math.max(current.pageNum, next.pageNum - 1) : totalPages;
  }
}

// 计算指定页码范围内的认知健康度指标 (Heatmap Health Score)
function calculateChapterHealth(startPage, endPage) {
  if (!graph.annotations || graph.annotations.length === 0) return null;
  const currentDocUrl = graph.activeDoc ? graph.activeDoc.url : '';
  const anns = graph.annotations.filter(a => {
    if (a.docUrl && currentDocUrl && a.docUrl !== currentDocUrl) return false;
    return a.page >= startPage && a.page <= endPage;
  });
  if (anns.length === 0) return null;

  const weights = { understood: 1.0, memorize: 1.0, inspired: 0.8, confused: 0.5, lost: 0.0 };
  const totalScore = anns.reduce((sum, a) => sum + (weights[a.status] !== undefined ? weights[a.status] : 0.5), 0);
  const avg = totalScore / anns.length;

  return {
    score: avg,
    count: anns.length,
    understood: anns.filter(a => a.status === 'understood' || a.status === 'memorize').length,
    confused: anns.filter(a => a.status === 'confused').length,
    lost: anns.filter(a => a.status === 'lost').length,
    inspired: anns.filter(a => a.status === 'inspired').length
  };
}

// 刷新目录大纲热力图状态
function refreshOutlineHeatmap() {
  if (!currentPdfDoc) return;
  if (currentPdfOutline && currentPdfOutline.length > 0) {
    assignOutlineEndPages(currentPdfOutline, currentPdfDoc.numPages);
    renderOutlineTree(currentPdfOutline);
  } else {
    renderFallbackOutline(currentPdfDoc.numPages);
  }
}

async function resolveOutlineDestinations(doc, items) {
  const result = [];
  for (const item of items) {
    let targetPage = null;
    try {
      let dest = item.dest;
      if (typeof dest === 'string') {
        dest = await doc.getDestination(dest);
      }
      if (Array.isArray(dest) && dest[0]) {
        const pageIndex = await doc.getPageIndex(dest[0]);
        targetPage = pageIndex + 1;
      }
    } catch (e) {
      // 容错忽略目标页解析异常
    }

    let subItems = [];
    if (item.items && item.items.length > 0) {
      subItems = await resolveOutlineDestinations(doc, item.items);
    }

    result.push({
      title: item.title ? item.title.trim() : '未命名章节',
      pageNum: targetPage,
      items: subItems
    });
  }
  return result;
}

function renderOutlineTree(outlineItems) {
  const treeContainer = document.getElementById('pdf-outline-tree');
  if (!treeContainer) return;
  treeContainer.innerHTML = '';

  if (!outlineItems || outlineItems.length === 0) {
    treeContainer.innerHTML = '<div style="color: #64748b; padding: 12px; text-align: center;">该文献未包含书签目录，可点击右上角 [AI 骨架] 提取</div>';
    return;
  }

  function createOutlineNode(item) {
    const wrap = document.createElement('div');
    wrap.className = 'outline-node-wrapper';

    const row = document.createElement('div');
    row.className = 'outline-item';
    if (item.pageNum === currentPdfPageNum) row.classList.add('active');
    row.dataset.page = item.pageNum || '';

    // 计算该章节认知健康度热力指标
    const endPage = item.endPage || item.pageNum;
    const health = item.pageNum ? calculateChapterHealth(item.pageNum, endPage) : null;
    let heatHtml = '';
    if (health) {
      const pct = Math.round(health.score * 100);
      let dotColor = 'yellow';
      if (health.score >= 0.7) dotColor = 'green';
      else if (health.score < 0.4) dotColor = 'red';
      heatHtml = `
        <span class="outline-heat-badge" title="章节认知健康度 ${pct}% (共 ${health.count} 条批注: ${health.understood}已掌握, ${health.confused}有疑问, ${health.lost}未掌握)">
          <span class="heat-dot ${dotColor}"></span>
          <span>${pct}%</span>
        </span>
      `;
    }

    row.innerHTML = `
      <span class="outline-item-title" title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</span>
      <div style="display: flex; align-items: center; gap: 4px; flex-shrink: 0;">
        ${heatHtml}
        ${item.pageNum ? `<button class="outline-item-probe" title="对该章节所在页 (P.${item.pageNum} ± 2) 执行邻域切片研读">探针</button>` : ''}
        ${item.pageNum ? `<span class="outline-page-badge">P.${item.pageNum}</span>` : ''}
      </div>
    `;

    const probeBtn = row.querySelector('.outline-item-probe');
    if (probeBtn) {
      probeBtn.onclick = (e) => {
        e.stopPropagation();
        openNeighborhoodInquiry(item.pageNum, item.title);
      };
    }

    row.onclick = (e) => {
      e.stopPropagation();
      if (item.pageNum) {
        jumpToOutlinePage(item.pageNum);
        document.querySelectorAll('.outline-item').forEach(el => el.classList.remove('active'));
        row.classList.add('active');
      }
    };

    wrap.appendChild(row);

    if (item.items && item.items.length > 0) {
      const subWrap = document.createElement('div');
      subWrap.className = 'outline-subitems';
      item.items.forEach(sub => {
        subWrap.appendChild(createOutlineNode(sub));
      });
      wrap.appendChild(subWrap);
    }

    return wrap;
  }

  const frag = document.createDocumentFragment();
  outlineItems.forEach(item => {
    frag.appendChild(createOutlineNode(item));
  });
  treeContainer.appendChild(frag);
}

function renderFallbackOutline(numPages) {
  const treeContainer = document.getElementById('pdf-outline-tree');
  if (!treeContainer) return;
  const blocks = Array.from({ length: Math.min(10, Math.ceil(numPages / 10)) }, (_, i) => {
    const p = i === 0 ? 1 : i * 10;
    const endP = Math.min(numPages, p + 9);
    const health = calculateChapterHealth(p, endP);
    let dotHtml = '';
    if (health) {
      let dotColor = 'yellow';
      if (health.score >= 0.7) dotColor = 'green';
      else if (health.score < 0.4) dotColor = 'red';
      dotHtml = `<span class="heat-dot ${dotColor}" title="认知掌握度 ${Math.round(health.score * 100)}% (共 ${health.count} 条批注)"></span>`;
    }
    return `
      <button class="btn" style="padding: 3px 6px; font-size: 11px; justify-content: space-between; align-items: center;" data-outline-page="${p}">
        <span>第 ${p} 页</span>
        ${dotHtml}
      </button>
    `;
  }).join('');

  treeContainer.innerHTML = `
    <div style="padding: 10px 8px; color: #94a3b8; font-size: 11.5px; line-height: 1.5;">
      <p style="margin-bottom: 8px; color: #cbd5e1;">该文献未内置书签大纲，可点击上方“AI 骨架”解析或按分页跳转：</p>
      <div style="display: grid; grid-template-columns: repeat(2, 1fr); gap: 4px;">
        ${blocks}
      </div>
    </div>
  `;
  treeContainer.querySelectorAll('[data-outline-page]').forEach(button => {
    button.addEventListener('click', () => jumpToOutlinePage(Number(button.dataset.outlinePage)));
  });
}

// 扁平大纲层级树嵌套算法
function buildNestedOutline(flatItems) {
  if (!flatItems || flatItems.length === 0) return [];
  const root = [];
  const stack = [];
  flatItems.forEach(raw => {
    const node = {
      title: raw.title ? raw.title.trim() : '未命名章节',
      pageNum: raw.page || raw.pageNum || null,
      items: []
    };
    const level = raw.level || 1;
    while (stack.length > 0 && stack[stack.length - 1].level >= level) {
      stack.pop();
    }
    if (stack.length === 0) {
      root.push(node);
    } else {
      stack[stack.length - 1].node.items.push(node);
    }
    stack.push({ level, node });
  });
  return root;
}

// 服务端原生/AI大纲骨架请求
async function requestAiOutline(aiFallback = false) {
  const current = reader;
  if (!current) return;
  const treeContainer = document.getElementById('pdf-outline-tree');
  if (!treeContainer) return;
  const docSelector = document.getElementById('doc-selector');
  let docName = '';
  if (graph.activeDoc && (graph.activeDoc.name || graph.activeDoc.title)) {
    docName = graph.activeDoc.name || graph.activeDoc.title;
  }
  if (!docName && docSelector && docSelector.value) {
    docName = decodeURIComponent(docSelector.value.split('/').pop());
  }
  if (!docName) {
    updateStatus('请先在阅读器中载入文献资产');
    return;
  }
  treeContainer.innerHTML = '<div style="color: #64748b; padding: 12px; text-align: center;">正在通过服务端解析大纲骨架...</div>';
  try {
    current.manualOutline = true;
    const res = await fetch('/api/paper-outline', {
      signal: current.controller.signal,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ doc_name: docName, ai_fallback: aiFallback })
    });
    const data = await res.json();
    if (reader !== current) return;
    if (data.ok && data.outline && data.outline.length > 0) {
      currentPdfOutline = buildNestedOutline(data.outline);
      renderOutlineTree(currentPdfOutline);
      updateStatus(`大纲骨架已就绪 (${data.source === 'native' ? '原生书签' : (data.source === 'ai' ? 'AI 提取' : '文档结构')}, 共 ${data.outline.length} 项)`);
    } else {
      updateStatus('未能提取到大纲结构');
      if (currentPdfDoc) renderFallbackOutline(currentPdfDoc.numPages);
    }
  } catch (err) {
    if (reader !== current) return;
    console.warn('提取大纲失败:', err);
    updateStatus(`提取大纲失败: ${err.message}`);
  }
}
window.requestAiOutline = requestAiOutline;

// 邻域切片学术概念快速提取
function extractConceptsFromExcerpt(text) {
  if (!text) return [];
  const found = new Set();

  const bracketMatches = text.match(/[【《“"']([^【】《》“”"'\n\r]{2,20})[】》”"']/g) || [];
  bracketMatches.forEach(m => {
    const clean = m.replace(/[【】《》“”"']/g, '').trim();
    if (clean.length >= 2 && clean.length <= 16) found.add(clean);
  });

  const symbolMatches = text.match(/\b([A-Z]{2,6}|NA|OTF|PTF|ATF|PSF|DPC|QPI|TIE|DoP)\b/g) || [];
  symbolMatches.forEach(s => found.add(s));

  const termRegex = /([\u4e00-\u9fa5]{2,8}(?:成像|调制|相衬|显微|算法|矩阵|函数|积分|滤波器|衍射|光瞳|分辨率|相位|光强|波前|色差|照明|方程|卷积|反演|层析))/g;
  let match;
  while ((match = termRegex.exec(text)) !== null) {
    if (match[1] && match[1].length >= 3 && match[1].length <= 10) {
      found.add(match[1]);
    }
  }

  const stopWords = new Set(['本章小结', '实验结果', '研究内容', '国内外研究', '主要工作', '本节介绍']);
  const result = Array.from(found).filter(item => !stopWords.has(item));
  return result.slice(0, 10);
}

function evidencePages(anchor) {
  const pages = anchor.included_pages;
  if (Array.isArray(pages) && pages.length) {
    if (pages.length > 1 && pages[pages.length - 1] - pages[0] === pages.length - 1) {
      return `P.${pages[0]}–${pages[pages.length - 1]}`;
    }
    return `P.${pages.join('、')}`;
  }
  return 'P.' + (Array.isArray(anchor.page_range) ? anchor.page_range.join('–') : anchor.target_page);
}

// 打开“文献邻域探针研读”对话框
async function openNeighborhoodInquiry(targetPage, chapterTitle = null) {
  const request = ++inquiryRequest;
  const selectedParentId = selectedNodeId;
  const sourceWorkspace = workspace;
  const docSelector = document.getElementById('doc-selector');
  let docName = '';
  if (graph.activeDoc && (graph.activeDoc.name || graph.activeDoc.title)) {
    docName = graph.activeDoc.name || graph.activeDoc.title;
  }
  if (!docName && docSelector && docSelector.value) {
    docName = decodeURIComponent(docSelector.value.split('/').pop());
  }
  if (!docName) {
    alert('请先在文献阅读器中选择或载入文献资产！');
    return;
  }
  const page = currentDocMode === 'pdf' ? (targetPage || currentPdfPageNum || 1) : 1;
  const sessionId = currentSessionId;
  const docUrl = graph.activeDoc?.url;
  updateStatus(`正在提取文献《${docName}》第 P.${page} 页前后邻域物理切片...`);

  try {
    const res = await fetch('/api/paper-neighborhood', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        doc_name: docName,
        page: page,
        window: 2
      })
    });
    const data = await res.json();
    if (request !== inquiryRequest || sourceWorkspace !== workspace ||
        sessionId !== currentSessionId || docUrl !== graph.activeDoc?.url) return;
    if (!data.ok) {
      throw new Error(data.error || '提取切片失败');
    }

    const { ok, ...snapshot } = data;
    neighborhoodActiveContext = { ...snapshot, chapterTitle };
    const pages = evidencePages(snapshot);

    const headingEl = document.getElementById('inquiry-modal-heading');
    if (headingEl) headingEl.innerText = chapterTitle ? `针对章节【${chapterTitle}】展开邻域研读` : `针对第 P.${page} 页展开邻域研读`;

    const parentTitleEl = document.getElementById('inquiry-parent-title');
    if (parentTitleEl) parentTitleEl.innerText = `《${data.doc_name}》 · ${pages}`;

    const banner = document.getElementById('inquiry-neighborhood-banner');
    if (banner) {
      banner.style.display = 'block';
      const targetEl = document.getElementById('neighborhood-banner-target');
      if (targetEl) targetEl.innerText = `目标 P.${data.target_page} · 实际选取 ${pages}`;
      const charsEl = document.getElementById('neighborhood-banner-chars');
      if (charsEl) charsEl.innerText = `${data.char_count.toLocaleString()} 字符${data.truncated ? ' · 已截取' : ''}`;
      const docEl = document.getElementById('neighborhood-banner-doc');
      if (docEl) docEl.innerText = `文献: ${data.doc_name}${chapterTitle ? ' · 章节: ' + chapterTitle : ''}`;
    }

    const concepts = extractConceptsFromExcerpt(data.excerpt);
    const chipsContainer = document.getElementById('concept-chips-container');
    chipsContainer.innerHTML = '';
    if (concepts.length === 0) {
      chipsContainer.innerHTML = '<span style="font-size: 11px; color: #64748b;">(未自动提取到特征词，请在下方自由输入)</span>';
    } else {
      concepts.forEach(c => {
        const chip = document.createElement('div');
        chip.className = 'neighborhood-concept-chip';
        chip.innerText = `+ ${c}`;
        chip.title = `点击填入关于【${c}】的探针问题`;
        chip.onclick = () => {
          const textarea = document.getElementById('inquiry-question-input');
          textarea.value = `基于文献 ${pages} 原文，说明【${c}】的核心含义和文中的相关论据。`;
          textarea.focus();
        };
        chipsContainer.appendChild(chip);
      });
    }

    const textarea = document.getElementById('inquiry-question-input');
    const defaultTopic = chapterTitle || (concepts.length > 0 ? concepts[0] : `第 P.${page} 页核心推论`);
    textarea.value = `基于文献 ${pages} 原文，分析【${defaultTopic}】的论证过程和依据，并标注对应页码。`;

    inquiryParentNode = null;
    const select = document.getElementById('inquiry-parent-select');
    select.replaceChildren(new Option('独立研读，仅使用本次文献片段', ''));
    for (const node of graph.nodes) {
      const title = node.title || node.question || node.kind || '节点';
      select.add(new Option(`关联「${title}」 · ${node.id}`, node.id, false, node.id === selectedParentId));
    }
    select.onchange = () => {
      document.getElementById('inquiry-parent-hint').textContent = select.value
        ? '将同时发送此节点及其上游内容。选择独立研读可取消关联。'
        : '不会发送画布上其他节点的内容。';
      document.getElementById('btn-submit-inquiry').textContent = select.value ? '创建关联问题' : '创建独立问题';
    };
    select.onchange();

    inquiryModal.style.display = 'flex';
    setTimeout(() => {
      textarea.focus();
    }, 100);

    updateStatus(`已提取 ${pages} 原文`);
  } catch (err) {
    if (request !== inquiryRequest || sourceWorkspace !== workspace || docUrl !== graph.activeDoc?.url) return;
    console.error('获取邻域切片失败:', err);
    alert(`获取文献邻域物理切片失败: ${err.message}`);
    updateStatus(`邻域切片提取失败: ${err.message}`);
  }
}
window.openNeighborhoodInquiry = openNeighborhoodInquiry;

// 卡片文献切片点击直达跳转与高亮
window.jumpToNodeSourceAnchor = async function(nodeId, event) {
  if (event) event.stopPropagation();
  const node = graph.nodes.find(n => n.id === nodeId);
  const sa = node?.source_anchor || node?.annotation_ref;
  if (!sa) return;

  const docItem = materialsCatalog.find(m => m.name === sa.doc_name);
  if (!docItem) {
    alert(sa.excerpt || node.excerpt ? '未找到原文文件，可在节点详情中查看保存的文献片段。' : '未找到原文文件，请恢复该文件后重试。');
    return;
  }
  const sourceWorkspace = workspace;
  openDrawer('reader');
  if (graph.activeDoc?.name !== docItem.name) {
    await switchActiveDocument(docItem, true);
  }
  if (docItem.type !== 'pdf') return;

  const targetPage = sa.target_page || (sa.page_range && sa.page_range[0]) || 1;
  setTimeout(() => {
    if (workspace !== sourceWorkspace || graph.activeDoc?.name !== docItem.name) return;
    jumpToOutlinePage(targetPage);
  }, 160);
};

// 点击目录大纲平滑跳转并光效高亮目标页
function jumpToOutlinePage(pageNum) {
  if (!currentPdfDoc) return;
  scrollToPage(pageNum, true);

  setTimeout(() => {
    const slot = document.getElementById(`pdf-slot-${pageNum}`);
    if (slot) {
      slot.classList.add('page-highlight');
      setTimeout(() => {
        slot.classList.remove('page-highlight');
      }, 1500);
    }
  }, 200);

  updateStatus(`已定位至文献第 ${pageNum} 页`);
  saveReadingBreakpoint();
}

window.jumpToOutlinePage = jumpToOutlinePage;


function pdfPosition() {
  const view = document.getElementById('pdf-view-container');
  if (!pdfPages?.slots.size || !view.clientWidth) return { page: currentPdfPageNum, offset: 0 };
  const top = view.getBoundingClientRect().top;
  const page = pdfPages.pageAt(top + 80);
  const rect = pdfPages.slots.get(page).slot.getBoundingClientRect();
  return { page, offset: rect.height ? (top - rect.top) / rect.height : 0 };
}

async function buildContinuousScrollLayout(position) {
  if (!currentPdfDoc) return;
  const container = document.getElementById('pdf-continuous-scroll');
  const view = document.getElementById('pdf-view-container');
  isRestoringBreakpoint = true;
  pdfPages?.dispose();
  const pages = new PdfPages(currentPdfDoc, view, container, renderAnnotationsForSlot);
  pdfPages = pages;
  try {
    await pages.mount(zoomRatio, position.legacyScale);
    if (pdfPages !== pages) return;
    zoomRatio = pages.scale / pages.fitScale;
    const level = document.getElementById('pdf-zoom-level');
    level.textContent = zoomRatio === 1 ? '自适应' : `${Math.round(zoomRatio * 100)}%`;
    if (view.clientWidth) {
      const slot = pages.slots.get(position.page)?.slot;
      if (position.offset == null && position.legacyTop) view.scrollTop = position.legacyTop;
      else if (slot) {
        const delta = slot.getBoundingClientRect().top - view.getBoundingClientRect().top;
        view.scrollTop += delta + (position.offset ?? 0) * slot.offsetHeight;
      }
      lastSavedPdfScrollTop = view.scrollTop;
    }
  } catch (error) {
    if (pdfPages === pages) throw error;
  } finally {
    if (pdfPages === pages) isRestoringBreakpoint = false;
  }
}

function updateCurrentPageOnScroll() {
  if (isRestoringBreakpoint || !pdfPages?.slots.size) return;
  if (!pdfPages.scroller.clientWidth) return;
  currentPdfPageNum = pdfPosition().page;
  const input = document.getElementById('pdf-page-input');
  if (document.activeElement !== input) input.value = currentPdfPageNum;
}

function scrollToPage(num, smooth = true) {
  if (!currentPdfDoc || !pdfPages) return;
  const target = Math.max(1, Math.min(currentPdfDoc.numPages, parseInt(num, 10) || 1));
  currentPdfPageNum = target;
  document.getElementById('pdf-page-input').value = target;
  const slot = pdfPages.slots.get(target)?.slot;
  if (slot) {
    const view = pdfPages.scroller;
    const top = view.scrollTop + slot.getBoundingClientRect().top - view.getBoundingClientRect().top;
    view.scrollTo({ top, behavior: smooth ? 'smooth' : 'instant' });
  }
}

function setupPdfControls() {
  const btnPrev = document.getElementById('pdf-prev');
  const btnNext = document.getElementById('pdf-next');
  const pageInput = document.getElementById('pdf-page-input');
  const zoomIn = document.getElementById('pdf-zoom-in');
  const zoomOut = document.getElementById('pdf-zoom-out');

  if (btnPrev) {
    btnPrev.onclick = () => {
      if (currentPdfPageNum <= 1) return;
      scrollToPage(currentPdfPageNum - 1);
    };
  }

  if (btnNext) {
    btnNext.onclick = () => {
      if (!currentPdfDoc || currentPdfPageNum >= currentPdfDoc.numPages) return;
      scrollToPage(currentPdfPageNum + 1);
    };
  }

  if (pageInput) {
    pageInput.onchange = () => {
      scrollToPage(pageInput.value);
    };
    pageInput.onkeydown = (e) => {
      if (e.key === 'Enter') scrollToPage(pageInput.value);
    };
  }

  const view = document.getElementById('pdf-view-container');
  let scrollFrame;
  view.addEventListener('scroll', () => {
    if (scrollFrame) return;
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = null;
      updateCurrentPageOnScroll();
    });
  }, { passive: true });

  async function resizePdf(factor = 1) {
    if (!pdfPages?.slots.size || !view.clientWidth) return;
    const current = reader;
    const position = pdfPages.width ? pdfPosition() : {
      page: currentPdfPageNum, offset: graph.activeDoc?.pageOffset, legacyTop: graph.activeDoc?.scrollTop
    };
    zoomRatio = Math.max(0.5, Math.min(3, zoomRatio * factor));
    try {
      await buildContinuousScrollLayout(position);
      if (current === reader) rememberReadingPosition();
    } catch (error) {
      updateStatus(`调整 PDF 失败: ${error.message}`);
    }
  }
  zoomIn.onclick = () => resizePdf(1.15);
  zoomOut.onclick = () => resizePdf(1 / 1.15);
  new ResizeObserver(() => {
    clearTimeout(resizePdfTimer);
    if (!pdfPages || !view.clientWidth || Math.abs(view.clientWidth - pdfPages.width) < 2) return;
    resizePdfTimer = setTimeout(() => resizePdf(), 150);
  }).observe(view);

  // 章节目录面板展开与收起
  const btnToggleOutline = document.getElementById('btn-toggle-outline');
  const outlinePanel = document.getElementById('pdf-outline-panel');
  const btnCloseOutline = document.getElementById('btn-close-outline');

  if (btnToggleOutline && outlinePanel) {
    btnToggleOutline.onclick = () => {
      const isVisible = outlinePanel.style.display === 'flex';
      outlinePanel.style.display = isVisible ? 'none' : 'flex';
      btnToggleOutline.classList.toggle('active', !isVisible);
      if (!isVisible) {
        refreshOutlineHeatmap();
      }
    };
  }

  if (btnCloseOutline && outlinePanel) {
    btnCloseOutline.onclick = () => {
      outlinePanel.style.display = 'none';
      if (btnToggleOutline) btnToggleOutline.classList.remove('active');
    };
  }
}

// 抽屉分屏调宽器 (50%半屏 / 70%宽屏 / 紧凑 + 自由鼠标拖拽)
function setupDrawerResizer() {
  const drawer = document.getElementById('drawer');
  const resizer = document.getElementById('drawer-resizer');
  const btnCompact = document.getElementById('btn-drawer-compact');
  const btnHalf = document.getElementById('btn-drawer-half');
  const btnWide = document.getElementById('btn-drawer-wide');
  if (!resizer || !drawer) return;

  function updateSizeButtons(activeKey) {
    if (btnCompact) btnCompact.classList.toggle('active', activeKey === 'compact');
    if (btnHalf) btnHalf.classList.toggle('active', activeKey === 'half');
    if (btnWide) btnWide.classList.toggle('active', activeKey === 'wide');
  }

  function setDrawerWidth(widthCss, key) {
    drawer.style.width = widthCss;
    updateSizeButtons(key);
  }

  if (btnCompact) btnCompact.onclick = () => setDrawerWidth('420px', 'compact');
  if (btnHalf) btnHalf.onclick = () => setDrawerWidth('50vw', 'half');
  if (btnWide) btnWide.onclick = () => setDrawerWidth('70vw', 'wide');

  // 双击手柄快速在 50% 半屏与紧凑宽度之间切换
  resizer.ondblclick = () => {
    const isHalf = drawer.style.width === '50vw' || !drawer.style.width;
    if (isHalf) {
      setDrawerWidth('420px', 'compact');
    } else {
      setDrawerWidth('50vw', 'half');
    }
  };

  // 鼠标横向拖拽调节分屏比例
  let isDragging = false;
  resizer.onmousedown = (e) => {
    e.preventDefault();
    isDragging = true;
    drawer.classList.add('resizing');
    resizer.classList.add('active');

    const onMouseMove = (ev) => {
      if (!isDragging) return;
      const newWidth = Math.max(380, Math.min(window.innerWidth * 0.85, window.innerWidth - ev.clientX));
      drawer.style.width = `${newWidth}px`;
      updateSizeButtons(null);
    };

    const onMouseUp = () => {
      if (!isDragging) return;
      isDragging = false;
      drawer.classList.remove('resizing');
      resizer.classList.remove('active');
      document.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('mouseup', onMouseUp);
    };

    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);
  };
}

// ==========================================
// Phase 1: 教材阅读学习批注系统 (Annotation & Note Bubbles)
// ==========================================

const ANNOTATION_STATUS_META = {
  understood: { icon: '✅', label: '已掌握', color: '#10b981' },
  confused: { icon: '🤔', label: '有疑问', color: '#f59e0b' },
  lost: { icon: '❌', label: '未掌握', color: '#ef4444' },
  inspired: { icon: '💡', label: '灵感', color: '#a855f7' },
  memorize: { icon: '⭐', label: '需精背', color: '#06b6d4' }
};

let pendingAnnotationSelection = null;
let currentActiveAnnotation = null;
let noteDebounceTimer = null;
let currentAnnJumpIndex = -1;
let currentAnnFilter = 'all';
let currentAnnSearchQuery = '';
let resumeBannerTimer = null;

// 渲染单个页槽内的批注高亮与标记徽章
function renderAnnotationsForSlot(slot, pageNum) {
  if (!slot) return;
  const annLayer = slot.querySelector('.annotation-layer');
  if (!annLayer) return;

  annLayer.innerHTML = '';
  if (!graph.annotations || !Array.isArray(graph.annotations)) {
    graph.annotations = [];
  }

  const currentDocUrl = graph.activeDoc ? graph.activeDoc.url : '';
  const pageAnns = graph.annotations.filter(a => {
    if (a.page !== pageNum) return false;
    if (a.docUrl && currentDocUrl && a.docUrl !== currentDocUrl) return false;
    return true;
  });

  pageAnns.forEach(ann => {
    const status = ann.status || 'confused';
    const rects = ann.rects || [];

    // 渲染划线覆盖矩形
    rects.forEach(r => {
      const hl = document.createElement('div');
      hl.className = `pdf-ann-highlight ann-status-${status}`;
      hl.dataset.annId = ann.id;
      hl.style.left = `${(r.x * 100).toFixed(2)}%`;
      hl.style.top = `${(r.y * 100).toFixed(2)}%`;
      hl.style.width = `${(r.w * 100).toFixed(2)}%`;
      hl.style.height = `${(r.h * 100).toFixed(2)}%`;

      hl.onclick = (e) => {
        e.stopPropagation();
        openNoteBubble(ann, hl);
      };
      annLayer.appendChild(hl);
    });

    // 渲染位于最后一行尾端的气泡便签指示徽章
    if (rects.length > 0) {
      const lastRect = rects[rects.length - 1];
      const badge = document.createElement('div');
      badge.className = `pdf-ann-badge ann-status-${status}`;
      badge.dataset.annId = ann.id;
      
      const badgeX = Math.min(97, (lastRect.x + lastRect.w) * 100 + 0.6);
      const badgeY = (lastRect.y + lastRect.h / 2) * 100;
      badge.style.left = `${badgeX.toFixed(2)}%`;
      badge.style.top = `${badgeY.toFixed(2)}%`;

      const meta = ANNOTATION_STATUS_META[status] || ANNOTATION_STATUS_META.confused;
      badge.innerHTML = `
        <span class="ann-badge-icon">${meta.icon}</span>
        ${ann.note ? '<span class="ann-badge-has-note" title="包含便签想法">💭</span>' : ''}
      `;

      badge.onclick = (e) => {
        e.stopPropagation();
        openNoteBubble(ann, badge);
      };
      annLayer.appendChild(badge);
    }
  });
}

// 刷新指定页面的批注
function renderAnnotationsForPage(pageNum) {
  const slot = document.getElementById(`pdf-slot-${pageNum}`);
  if (slot) {
    renderAnnotationsForSlot(slot, pageNum);
  }
}

// 刷新当前所有已渲染页面的批注
function renderAllVisibleAnnotations() {
  if (!pdfPages) return;
  pdfPages.slots.forEach((item, pageNum) => {
    if (item.rendered && item.slot) {
      renderAnnotationsForSlot(item.slot, pageNum);
    }
  });
  updateReaderAnnotationCount();
}

// 更新文献阅读器工具栏及抽屉上的批注数量角标
function updateReaderAnnotationCount() {
  const currentDocUrl = graph.activeDoc ? graph.activeDoc.url : '';
  const list = (graph.annotations || []).filter(a => !a.docUrl || !currentDocUrl || a.docUrl === currentDocUrl);
  
  const countEl = document.getElementById('reader-ann-count');
  if (countEl) countEl.innerText = list.length;

  const totalBadge = document.getElementById('ann-panel-total-badge');
  if (totalBadge) totalBadge.innerText = list.length;

  const annPanel = document.getElementById('pdf-annotations-panel');
  if (annPanel && annPanel.style.display === 'flex') {
    renderAnnotationsSidebar();
  }
}

// Phase 2: 显示断点续读引导条
function showResumeReadingBanner(pageNum) {
  const banner = document.getElementById('reader-resume-banner');
  if (!banner) return;

  const currentDocUrl = graph.activeDoc ? graph.activeDoc.url : '';
  const pageAnns = (graph.annotations || []).filter(a => (!a.docUrl || !currentDocUrl || a.docUrl === currentDocUrl) && a.page === pageNum);
  const annSuffix = pageAnns.length > 0 ? `（包含 ${pageAnns.length} 条批注）` : '';

  const textEl = document.getElementById('resume-banner-text');
  if (textEl) {
    textEl.innerText = `检测到上次阅读进度：第 ${pageNum} 页 ${annSuffix}`;
  }

  const btnJump = document.getElementById('btn-resume-jump');
  if (btnJump) {
    btnJump.onclick = () => {
      scrollToPage(pageNum, true);
      banner.style.display = 'none';
      updateStatus(`📍 已定位至上次阅读断点：第 ${pageNum} 页`);
    };
  }

  const btnDismiss = document.getElementById('btn-resume-dismiss');
  if (btnDismiss) {
    btnDismiss.onclick = () => {
      banner.style.display = 'none';
    };
  }

  banner.style.display = 'flex';

  if (resumeBannerTimer) clearTimeout(resumeBannerTimer);
  resumeBannerTimer = setTimeout(() => {
    if (banner) banner.style.display = 'none';
  }, 10000);
}

// Phase 2: 渲染侧边栏批注卡片列表 (支持 6 态过滤与全文搜索)
function renderAnnotationsSidebar() {
  const panel = document.getElementById('pdf-annotations-panel');
  const cardsList = document.getElementById('ann-cards-list');
  const summaryEl = document.getElementById('ann-filter-summary');
  const totalBadge = document.getElementById('ann-panel-total-badge');
  if (!panel || !cardsList) return;

  const currentDocUrl = graph.activeDoc ? graph.activeDoc.url : '';
  const allAnns = (graph.annotations || []).filter(a => !a.docUrl || !currentDocUrl || a.docUrl === currentDocUrl);

  if (totalBadge) totalBadge.innerText = allAnns.length;

  let filtered = allAnns;
  if (currentAnnFilter && currentAnnFilter !== 'all') {
    filtered = filtered.filter(a => a.status === currentAnnFilter);
  }

  if (currentAnnSearchQuery && currentAnnSearchQuery.trim()) {
    const q = currentAnnSearchQuery.trim().toLowerCase();
    filtered = filtered.filter(a => {
      const textMatch = a.text && a.text.toLowerCase().includes(q);
      const noteMatch = a.note && a.note.toLowerCase().includes(q);
      return textMatch || noteMatch;
    });
  }

  // 按页码升序排序；同页码按垂直坐标或创建时间排序
  filtered.sort((a, b) => {
    if (a.page !== b.page) return a.page - b.page;
    const yA = (a.rects && a.rects[0]) ? a.rects[0].y : 0;
    const yB = (b.rects && b.rects[0]) ? b.rects[0].y : 0;
    return yA - yB;
  });

  if (summaryEl) {
    summaryEl.innerText = `筛选出 ${filtered.length} / ${allAnns.length} 条`;
  }

  if (filtered.length === 0) {
    cardsList.innerHTML = `
      <div style="color: #64748b; padding: 28px 12px; text-align: center; font-size: 11.5px; line-height: 1.6;">
        ${allAnns.length === 0 ? '📝 当前文献暂无学习批注<br><span style="font-size: 10.5px; color: #475569;">划选文本后即可添加批注</span>' : '🔍 无匹配的批注记录'}
      </div>
    `;
    return;
  }

  cardsList.innerHTML = filtered.map(ann => {
    const meta = ANNOTATION_STATUS_META[ann.status] || ANNOTATION_STATUS_META.confused;
    const timeStr = ann.createdAt ? new Date(ann.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
    return `
      <div class="ann-card-item ann-border-${escapeHtml(ann.status || 'confused')}" data-ann-id="${escapeHtml(ann.id)}" data-page="${ann.page}">
        <div class="ann-card-header">
          <span class="ann-card-status-chip" style="color: ${meta.color};">
            <span>${meta.icon}</span>
            <span>${meta.label}</span>
          </span>
          <span class="ann-card-page-badge">第 ${ann.page} 页</span>
        </div>
        <div class="ann-card-text" title="${escapeHtml(ann.text || '')}">“${escapeHtml(ann.text || '')}”</div>
        ${ann.note ? `<div class="ann-card-note" title="${escapeHtml(ann.note)}">💭 ${escapeHtml(ann.note)}</div>` : ''}
        <div class="ann-card-footer">
          <span class="ann-card-time">${timeStr}</span>
          <div class="ann-card-actions">
            <button class="ann-card-btn btn-card-canvas" title="推入图谱生成节点" data-id="${escapeHtml(ann.id)}">📌 入图</button>
            <button class="ann-card-btn btn-card-delete" title="删除批注" data-id="${escapeHtml(ann.id)}">🗑️</button>
          </div>
        </div>
      </div>
    `;
  }).join('');

  // 绑定卡片点击平滑定位与呼吸光效高亮
  cardsList.querySelectorAll('.ann-card-item').forEach(card => {
    card.onclick = (e) => {
      if (e.target.closest('.ann-card-actions')) return;
      const annId = card.dataset.annId;
      const page = parseInt(card.dataset.page, 10);
      scrollToPage(page, true);
      setTimeout(() => {
        const mark = document.querySelector(`.pdf-ann-highlight[data-ann-id="${CSS.escape(annId)}"]`);
        if (mark) {
          mark.classList.add('flash-highlight');
          setTimeout(() => mark.classList.remove('flash-highlight'), 1600);
        }
        const badge = document.querySelector(`.pdf-ann-badge[data-ann-id="${CSS.escape(annId)}"]`);
        if (badge) {
          badge.classList.add('flash-highlight');
          setTimeout(() => badge.classList.remove('flash-highlight'), 1600);
        }
      }, 400);

      const targetAnn = (graph.annotations || []).find(a => a.id === annId);
      if (targetAnn) {
        const meta = ANNOTATION_STATUS_META[targetAnn.status] || ANNOTATION_STATUS_META.confused;
        updateStatus(`[${meta.icon} ${meta.label}] 已定位至第 ${page} 页批注: “${(targetAnn.text || '').slice(0, 16)}...”`);
      }
    };
  });

  // 绑定“📌 入图”
  cardsList.querySelectorAll('.btn-card-canvas').forEach(btn => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const annId = btn.dataset.id;
      const ann = (graph.annotations || []).find(a => a.id === annId);
      if (ann) pushAnnotationToCanvas(ann);
    };
  });

  // 绑定“🗑️ 删除”
  cardsList.querySelectorAll('.btn-card-delete').forEach(btn => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const annId = btn.dataset.id;
      const ann = (graph.annotations || []).find(a => a.id === annId);
      if (!ann) return;
      const page = ann.page;
      graph.annotations = (graph.annotations || []).filter(a => a.id !== annId);
      debouncedSave();
      renderAnnotationsForPage(page);
      updateReaderAnnotationCount();
      renderAnnotationsSidebar();
      refreshOutlineHeatmap();
      updateStatus('🗑️ 已删除该条批注');
    };
  });
}

// 打开批注便签气泡卡片 (Note Bubble)
function openNoteBubble(ann, anchorEl) {
  currentActiveAnnotation = ann;
  const bubble = document.getElementById('reader-note-bubble');
  if (!bubble) return;

  const quoteEl = document.getElementById('bubble-quote');
  if (quoteEl) quoteEl.innerText = `“${ann.text || ''}”`;

  const pageBadge = document.getElementById('bubble-page-info');
  if (pageBadge) pageBadge.innerText = `P.${ann.page || 1}`;

  const noteInput = document.getElementById('bubble-note-input');
  if (noteInput) noteInput.value = ann.note || '';

  updateBubbleStatusUI(ann.status || 'confused');

  bubble.style.display = 'flex';
  const anchorRect = anchorEl ? anchorEl.getBoundingClientRect() : { left: window.innerWidth / 2, top: 120, width: 0, height: 0, bottom: 120 };
  const bubbleWidth = Math.min(340, window.innerWidth - 32);
  const bubbleHeight = 220;

  let left = anchorRect.left + anchorRect.width / 2 - bubbleWidth / 2;
  left = Math.max(16, Math.min(window.innerWidth - bubbleWidth - 16, left));

  let top = anchorRect.bottom + 8;
  if (top + bubbleHeight > window.innerHeight - 20) {
    top = Math.max(16, anchorRect.top - bubbleHeight - 8);
  }

  bubble.style.left = `${left}px`;
  bubble.style.top = `${top}px`;

  setTimeout(() => {
    if (noteInput) noteInput.focus();
  }, 40);
}

// 关闭便签卡片
function closeNoteBubble() {
  const bubble = document.getElementById('reader-note-bubble');
  if (bubble) bubble.style.display = 'none';
  currentActiveAnnotation = null;
}

// 更新气泡卡片头部的状态高亮与文字标签
function updateBubbleStatusUI(status) {
  const meta = ANNOTATION_STATUS_META[status] || ANNOTATION_STATUS_META.confused;
  const statusLabel = document.getElementById('bubble-status-label');
  if (statusLabel) {
    statusLabel.innerText = meta.label;
    statusLabel.style.color = meta.color;
  }

  document.querySelectorAll('.bubble-status-pill').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.status === status);
  });
}

// 在批注之间连续跳转与呼吸光效高亮
function jumpToNextAnnotation() {
  const currentDocUrl = graph.activeDoc ? graph.activeDoc.url : '';
  const anns = (graph.annotations || []).filter(a => !a.docUrl || !currentDocUrl || a.docUrl === currentDocUrl);
  if (anns.length === 0) {
    updateStatus('💡 当前文献暂无学习批注，可在文字上划词选择添加！');
    return;
  }

  currentAnnJumpIndex = (currentAnnJumpIndex + 1) % anns.length;
  const targetAnn = anns[currentAnnJumpIndex];

  if (currentDocMode === 'pdf') {
    scrollToPage(targetAnn.page, true);
    setTimeout(() => {
      const mark = document.querySelector(`.pdf-ann-highlight[data-ann-id="${CSS.escape(targetAnn.id)}"]`);
      if (mark) {
        mark.classList.add('flash-highlight');
        setTimeout(() => mark.classList.remove('flash-highlight'), 1600);
      }
    }, 450);
  }
  const meta = ANNOTATION_STATUS_META[targetAnn.status] || ANNOTATION_STATUS_META.confused;
  updateStatus(`[${meta.icon} ${meta.label}] 已定位至文献第 ${targetAnn.page} 页批注: “${targetAnn.text.slice(0, 16)}...”`);
}

// 将批注一键推入图谱生成实证/思考节点
function pushAnnotationToCanvas(ann) {
  if (!ann) return;
  const newId = `n_ann_${Date.now()}`;
  const isQuestion = ann.status === 'confused' || ann.status === 'lost';
  const kind = isQuestion ? 'question' : 'material';
  const meta = ANNOTATION_STATUS_META[ann.status] || ANNOTATION_STATUS_META.confused;
  const rawTitle = ann.note ? ann.note.slice(0, 18) : (ann.text ? ann.text.slice(0, 18) : '文献批注');
  const title = `[${meta.icon} ${meta.label}] ${rawTitle}`;
  // Preserve the quote separately from the user's interpretation. Only attach
  // a document jump when the annotation itself identifies a known document.
  const doc = ann.docUrl && materialsCatalog.find(item => item.url === ann.docUrl);
  const page = ann.page || 1;

  const newX = 320 + (Math.random() * 80 - 40);
  const newY = 220 + (Math.random() * 80 - 40);

  const newNode = {
    id: newId,
    kind: kind,
    title: title,
    excerpt: ann.text || '',
    annotation_note: ann.note || '',
    annotation_ref: { id: ann.id, doc_name: doc?.name || '', target_page: page },
    question: isQuestion ? (ann.note?.trim() || '请解释这段原文的含义和依据。') : '',
    response: '',
    status: 'idle',
    citation: `${doc?.name || ann.docTitle || '未记录文献名'} (P.${page})`,
    x: newX,
    y: newY
  };

  if (!appendGraphNode(newNode, selectedNodeId && {
    id: `e_${newId}_${selectedNodeId}`, source: newId, target: selectedNodeId,
    kind: isQuestion ? 'solid' : 'dashed'
  })) return;

  saveGraph();
  renderNodes();
  requestAnimationFrame(() => renderEdges());
  selectNode(newId);
  updateStatus(`✨ 已将批注【${rawTitle}】推入画布生成节点 #${newId}`);
}

// 初始化划线与批注系统核心事件绑定
function initReaderAnnotationSystem() {
  const annToolbar = document.getElementById('reader-annotation-toolbar');
  const noteBubble = document.getElementById('reader-note-bubble');
  const btnAnnotations = document.getElementById('btn-reader-annotations');
  const noteInput = document.getElementById('bubble-note-input');
  const btnBubbleDelete = document.getElementById('bubble-btn-delete');
  const btnBubbleClose = document.getElementById('bubble-btn-close');
  const btnBubbleCanvas = document.getElementById('bubble-btn-canvas');

  // 1. 点击工具栏 5 个认知状态按钮直接建批注
  document.querySelectorAll('.ann-tool-btn').forEach(btn => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const status = btn.dataset.status;
      createAnnotationFromPending(status, false);
    };
  });

  // 2. 点击 "✏️ 写想法"：建立批注并立刻弹出便签卡片聚焦输入
  const btnWriteNote = document.getElementById('btn-ann-write-note');
  if (btnWriteNote) {
    btnWriteNote.onclick = (e) => {
      e.stopPropagation();
      createAnnotationFromPending('confused', true);
    };
  }

  // 3. 点击 "📌 入图"：直接生成批注并推入画布
  const btnToCanvas = document.getElementById('btn-ann-to-canvas');
  if (btnToCanvas) {
    btnToCanvas.onclick = (e) => {
      e.stopPropagation();
      const ann = createAnnotationFromPending('inspired', false);
      if (ann) pushAnnotationToCanvas(ann);
    };
  }

  // 4. 点击 "📋 复制"
  const btnAnnCopy = document.getElementById('btn-ann-copy');
  if (btnAnnCopy) {
    btnAnnCopy.onclick = async (e) => {
      e.stopPropagation();
      if (!pendingAnnotationSelection) return;
      const text = pendingAnnotationSelection.text;
      try {
        if (navigator.clipboard && window.isSecureContext) {
          await navigator.clipboard.writeText(text);
        } else {
          const ta = document.createElement('textarea');
          ta.value = text;
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          document.body.removeChild(ta);
        }
        updateStatus(`已复制划选内容 (${text.length} 字)`);
      } catch (err) {
        console.warn("复制异常:", err);
      }
      if (annToolbar) annToolbar.style.display = 'none';
      window.getSelection()?.removeAllRanges();
    };
  }

  // 5. 便签卡片状态切换
  document.querySelectorAll('.bubble-status-pill').forEach(pill => {
    pill.onclick = (e) => {
      e.stopPropagation();
      if (!currentActiveAnnotation) return;
      const newStatus = pill.dataset.status;
      currentActiveAnnotation.status = newStatus;
      currentActiveAnnotation.updatedAt = new Date().toISOString();
      updateBubbleStatusUI(newStatus);
      debouncedSave();
      renderAnnotationsForPage(currentActiveAnnotation.page);
      renderAnnotationsSidebar();
      refreshOutlineHeatmap();
      const meta = ANNOTATION_STATUS_META[newStatus];
      updateStatus(`批注状态已更新为: ${meta.icon} ${meta.label}`);
    };
  });

  // 6. 便签输入框无感自动存盘
  if (noteInput) {
    noteInput.oninput = () => {
      if (!currentActiveAnnotation) return;
      const annotationId = currentActiveAnnotation.id;
      const annotation = (graph.annotations || []).find(a => a.id === annotationId);
      if (!annotation) return;
      currentActiveAnnotation = annotation;
      annotation.note = noteInput.value;
      annotation.updatedAt = new Date().toISOString();
      workspace.dirty = true;
      const annotationSessionId = currentSessionId;

      const saveStatus = document.getElementById('bubble-save-status');
      if (saveStatus) saveStatus.innerText = '正在保存...';

      clearTimeout(noteDebounceTimer);
      noteDebounceTimer = setTimeout(async () => {
        if (currentSessionId !== annotationSessionId) return;
        const annotation = (graph.annotations || []).find(a => a.id === annotationId);
        if (!annotation) return;
        const saved = await saveGraph(false);
        if (saveStatus && currentActiveAnnotation?.id === annotationId) {
          saveStatus.innerText = saved ? '已自动保存' : '保存失败';
        }
        renderAnnotationsForPage(annotation.page);
        renderAnnotationsSidebar();
      }, 400);
    };
  }

  // 7. 删除批注
  if (btnBubbleDelete) {
    btnBubbleDelete.onclick = (e) => {
      e.stopPropagation();
      if (!currentActiveAnnotation) return;
      const id = currentActiveAnnotation.id;
      const page = currentActiveAnnotation.page;
      graph.annotations = (graph.annotations || []).filter(a => a.id !== id);
      debouncedSave();
      renderAnnotationsForPage(page);
      updateReaderAnnotationCount();
      renderAnnotationsSidebar();
      refreshOutlineHeatmap();
      closeNoteBubble();
      updateStatus('🗑️ 已删除该条批注');
    };
  }

  // 8. 关闭便签
  if (btnBubbleClose) {
    btnBubbleClose.onclick = (e) => {
      e.stopPropagation();
      closeNoteBubble();
    };
  }

  // 9. 便签推入画布
  if (btnBubbleCanvas) {
    btnBubbleCanvas.onclick = (e) => {
      e.stopPropagation();
      if (currentActiveAnnotation) {
        pushAnnotationToCanvas(currentActiveAnnotation);
      }
    };
  }

  // 10. 批注抽屉侧边栏切换与控制器绑定 (Phase 2)
  const annPanel = document.getElementById('pdf-annotations-panel');
  const btnCloseAnnPanel = document.getElementById('btn-close-ann-panel');
  const annSearchInput = document.getElementById('ann-search-input');
  const btnAnnJumpNext = document.getElementById('btn-ann-jump-next');

  if (btnAnnotations && annPanel) {
    btnAnnotations.onclick = () => {
      const isVisible = annPanel.style.display === 'flex';
      annPanel.style.display = isVisible ? 'none' : 'flex';
      btnAnnotations.classList.toggle('active', !isVisible);
      if (!isVisible) {
        renderAnnotationsSidebar();
      }
    };
  }

  if (btnCloseAnnPanel && annPanel) {
    btnCloseAnnPanel.onclick = () => {
      annPanel.style.display = 'none';
      if (btnAnnotations) btnAnnotations.classList.remove('active');
    };
  }

  if (annSearchInput) {
    annSearchInput.oninput = () => {
      currentAnnSearchQuery = annSearchInput.value;
      renderAnnotationsSidebar();
    };
  }

  document.querySelectorAll('.ann-filter-pill').forEach(pill => {
    pill.onclick = () => {
      document.querySelectorAll('.ann-filter-pill').forEach(p => p.classList.remove('active'));
      pill.classList.add('active');
      currentAnnFilter = pill.dataset.filter || 'all';
      renderAnnotationsSidebar();
    };
  });

  if (btnAnnJumpNext) {
    btnAnnJumpNext.onclick = () => {
      jumpToNextAnnotation();
    };
  }

  // 11. 全局点击空白隐藏工具条与便签
  document.addEventListener('mousedown', (e) => {
    if (annToolbar && annToolbar.style.display !== 'none') {
      if (!annToolbar.contains(e.target)) {
        annToolbar.style.display = 'none';
      }
    }
    if (noteBubble && noteBubble.style.display !== 'none') {
      if (!noteBubble.contains(e.target) && !e.target.closest('.pdf-ann-highlight') && !e.target.closest('.pdf-ann-badge')) {
        closeNoteBubble();
      }
    }
  });

  // 12. 滚动时自动隐藏浮动工具条
  const pdfViewContainer = document.getElementById('pdf-view-container');
  if (pdfViewContainer) {
    pdfViewContainer.addEventListener('scroll', () => {
      if (annToolbar && annToolbar.style.display !== 'none') {
        annToolbar.style.display = 'none';
      }
    }, { passive: true });
  }

  // 13. Esc 快捷键关闭便签与工具条
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (annToolbar) annToolbar.style.display = 'none';
      closeNoteBubble();
    }
  });
}

// 根据当前 pending 选区创建新批注对象并渲染
function createAnnotationFromPending(status = 'confused', openBubble = false) {
  if (!pendingAnnotationSelection) return null;
  const p = pendingAnnotationSelection;
  if (!graph.annotations) graph.annotations = [];

  const newAnn = {
    id: `ann_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`,
    docUrl: graph.activeDoc ? graph.activeDoc.url : '',
    docTitle: currentDocTitle || '',
    page: p.pageNum,
    text: p.text,
    note: '',
    status: status,
    rects: p.rects,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  graph.annotations.push(newAnn);
  debouncedSave();
  renderAnnotationsForSlot(p.slot, p.pageNum);
  updateReaderAnnotationCount();
  renderAnnotationsSidebar();
  refreshOutlineHeatmap();

  const annToolbar = document.getElementById('reader-annotation-toolbar');
  if (annToolbar) annToolbar.style.display = 'none';
  window.getSelection()?.removeAllRanges();

  const meta = ANNOTATION_STATUS_META[status] || ANNOTATION_STATUS_META.confused;
  updateStatus(`[${meta.icon} ${meta.label}] 已为第 ${p.pageNum} 页添加学习批注`);

  if (openBubble) {
    const badge = p.slot.querySelector(`.pdf-ann-badge[data-ann-id="${CSS.escape(newAnn.id)}"]`);
    openNoteBubble(newAnn, badge || p.slot);
  }

  pendingAnnotationSelection = null;
  return newAnn;
}

// 捕获 PDF / 文献划词并定位浮动工具栏
function handlePdfTextSelection(e) {
  const annToolbar = document.getElementById('reader-annotation-toolbar');
  const noteBubble = document.getElementById('reader-note-bubble');
  if (annToolbar && annToolbar.contains(e.target)) return;
  if (noteBubble && noteBubble.contains(e.target)) return;

  setTimeout(() => {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed) {
      if (annToolbar) annToolbar.style.display = 'none';
      return;
    }

    const text = selection.toString().trim();
    if (text.length < 2) {
      if (annToolbar) annToolbar.style.display = 'none';
      return;
    }

    let anchorNode = selection.anchorNode;
    let nodeEl = anchorNode ? (anchorNode.nodeType === 1 ? anchorNode : anchorNode.parentElement) : null;
    let slot = nodeEl ? nodeEl.closest('.pdf-page-slot') : null;

    if (!slot) {
      try {
        const range = selection.getRangeAt(0);
        const startEl = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement;
        slot = startEl.closest('.pdf-page-slot');
      } catch (err) {}
    }

    const mdContainer = nodeEl ? nodeEl.closest('#paper-content') : null;
    if (!slot && !mdContainer) {
      if (annToolbar) annToolbar.style.display = 'none';
      return;
    }

    const range = selection.getRangeAt(0);
    const boundRect = range.getBoundingClientRect();
    if (boundRect.width === 0 && boundRect.height === 0) {
      if (annToolbar) annToolbar.style.display = 'none';
      return;
    }

    if (slot) {
      const pageNum = parseInt(slot.dataset.page, 10) || currentPdfPageNum;
      const clientRects = range.getClientRects();
      const slotRect = slot.getBoundingClientRect();

      const normalizedRects = [];
      for (let i = 0; i < clientRects.length; i++) {
        const cr = clientRects[i];
        if (cr.width > 2 && cr.height > 2) {
          normalizedRects.push({
            x: Math.max(0, (cr.left - slotRect.left) / slotRect.width),
            y: Math.max(0, (cr.top - slotRect.top) / slotRect.height),
            w: Math.min(1, cr.width / slotRect.width),
            h: Math.min(1, cr.height / slotRect.height)
          });
        }
      }

      if (normalizedRects.length === 0) {
        if (annToolbar) annToolbar.style.display = 'none';
        return;
      }

      pendingAnnotationSelection = {
        pageNum,
        slot,
        text,
        rects: normalizedRects
      };
    } else {
      pendingAnnotationSelection = {
        pageNum: 1,
        slot: mdContainer,
        text,
        rects: [{ x: 0.05, y: 0.05, w: 0.9, h: 0.05 }]
      };
    }

    showReaderAnnotationToolbar(boundRect);
  }, 40);
}

function showReaderAnnotationToolbar(rect) {
  const toolbar = document.getElementById('reader-annotation-toolbar');
  if (!toolbar) return;

  toolbar.style.display = 'flex';
  const tbWidth = 460;
  const tbHeight = 44;

  let left = rect.left + rect.width / 2 - tbWidth / 2;
  left = Math.max(16, Math.min(window.innerWidth - tbWidth - 16, left));

  let top = rect.top - tbHeight - 10;
  if (top < 10) {
    top = rect.bottom + 10;
  }

  toolbar.style.left = `${left}px`;
  toolbar.style.top = `${top}px`;
}

// 划词摘录
window.extractSelectedToCanvas = () => {
  const toolbar = document.getElementById('extract-toolbar');
  const text = toolbar.dataset.text;
  const citation = toolbar.dataset.citation || (
    currentDocMode === 'pdf'
      ? `${currentDocTitle} (P.${currentPdfPageNum})`
      : `${currentDocTitle} (实证摘录)`
  );
  if (!text) return;

  const newId = `n_mat_${Date.now()}`;
  const newNode = {
    id: newId,
    kind: 'material',
    title: `摘录事实: ${text.slice(0, 18)}...`,
    excerpt: text,
    citation: citation,
    status: 'done',
    x: 80 + Math.random() * 40,
    y: 80 + Math.random() * 80
  };

  if (!appendGraphNode(newNode)) return;
  saveGraph();
  renderNodes();
  requestAnimationFrame(() => renderEdges());
  selectNode(newId);
  toolbar.style.display = 'none';
  window.getSelection()?.removeAllRanges();
  updateStatus(`事实素材已成功引入画布: ${citation}`);
};
document.getElementById('btn-extract-selection').addEventListener('click', window.extractSelectedToCanvas);

// 整篇文档或当前页一键存为实证节点
window.importEntireDocumentAsMaterial = async () => {
  let title = currentDocTitle;
  let content = '';

  if (currentDocMode === 'pdf') {
    if (!currentPdfDoc) return;
    const current = reader;
    const pageNum = currentPdfPageNum;
    const page = await currentPdfDoc.getPage(pageNum);
    if (current !== reader) return;
    const textContent = await page.getTextContent();
    if (current !== reader) return;
    content = textContent.items.map(item => item.str).join(' ');
    title = `${currentDocTitle} (第 ${pageNum} 页)`;
  } else {
    const container = document.getElementById('paper-content');
    content = container?.innerText?.trim() || '';
  }

  if (!content) {
    alert("当前文献内容为空，无法导入。");
    return;
  }

  const newId = `n_mat_${Date.now()}`;
  const newNode = {
    id: newId,
    kind: 'material',
    title: `实证锚点: ${title.slice(0, 24)}...`,
    excerpt: content.slice(0, 800) + (content.length > 800 ? '...' : ''),
    content: content,
    citation: title,
    status: 'done',
    x: 100 + Math.random() * 40,
    y: 100 + Math.random() * 60
  };

  if (!appendGraphNode(newNode)) return;
  saveGraph();
  renderNodes();
  requestAnimationFrame(() => renderEdges());
  selectNode(newId);
  updateStatus(`已成功将【${title}】作为客观事实锚点引入画布！`);
};

// ==========================================
// 论文原版公式与图表矩形拉框截图工具 (Mathpix 级交互)
// ==========================================

function setupPdfSnipper() {
  const btnSnip = document.getElementById('btn-pdf-snip');
  const snipOverlay = document.getElementById('pdf-snip-overlay');
  const snipBox = document.getElementById('pdf-snip-box');
  const viewContainer = document.getElementById('pdf-view-container');
  if (!btnSnip || !snipOverlay || !snipBox) return;

  let isSnipActive = false;
  let isDrawing = false;
  let startX = 0;
  let startY = 0;

  function toggleSnip(active) {
    isSnipActive = active;
    if (isSnipActive) {
      btnSnip.style.background = '#f59e0b';
      btnSnip.style.color = '#000';
      btnSnip.style.fontWeight = 'bold';
      const scrollHeight = viewContainer ? viewContainer.scrollHeight : 2000;
      snipOverlay.style.height = `${scrollHeight}px`;
      snipOverlay.style.display = 'block';
      updateStatus('已开启框选模式：请用鼠标在论文公式或插图上按住左键拖拽拉框');
    } else {
      btnSnip.style.background = 'rgba(245, 158, 11, 0.15)';
      btnSnip.style.color = '#fde68a';
      btnSnip.style.fontWeight = 'normal';
      snipOverlay.style.display = 'none';
      snipBox.style.display = 'none';
    }
  }

  cancelSnip = () => {
    isDrawing = false;
    toggleSnip(false);
  };
  btnSnip.onclick = () => toggleSnip(!isSnipActive);

  snipOverlay.onmousedown = (e) => {
    e.preventDefault();
    isDrawing = true;
    const rect = snipOverlay.getBoundingClientRect();
    startX = e.clientX - rect.left;
    startY = e.clientY - rect.top;
    snipBox.style.left = `${startX}px`;
    snipBox.style.top = `${startY}px`;
    snipBox.style.width = '0px';
    snipBox.style.height = '0px';
    snipBox.style.display = 'block';
  };

  snipOverlay.onmousemove = (e) => {
    if (!isDrawing) return;
    const rect = snipOverlay.getBoundingClientRect();
    const currentX = e.clientX - rect.left;
    const currentY = e.clientY - rect.top;

    const x = Math.min(startX, currentX);
    const y = Math.min(startY, currentY);
    const w = Math.abs(currentX - startX);
    const h = Math.abs(currentY - startY);

    snipBox.style.left = `${x}px`;
    snipBox.style.top = `${y}px`;
    snipBox.style.width = `${w}px`;
    snipBox.style.height = `${h}px`;
  };

  snipOverlay.onmouseup = async (e) => {
    if (!isDrawing) return;
    isDrawing = false;

    const rect = snipOverlay.getBoundingClientRect();
    const currentX = e.clientX - rect.left;
    const currentY = e.clientY - rect.top;

    const x = Math.min(startX, currentX);
    const y = Math.min(startY, currentY);
    const w = Math.abs(currentX - startX);
    const h = Math.abs(currentY - startY);

    if (w < 18 || h < 12) {
      snipBox.style.display = 'none';
      return;
    }

    // 寻找截取框中心点落在哪一个页面插槽内
    const centerY = y + h / 2;
    let targetSlot = null;
    let targetPageNum = currentPdfPageNum;

    for (const [p, item] of pdfPages?.slots.entries() || []) {
      const top = item.slot.offsetTop;
      const bottom = top + item.slot.offsetHeight;
      if (centerY >= top && centerY <= bottom) {
        targetSlot = item.slot;
        targetPageNum = p;
        break;
      }
    }

    if (!targetSlot) {
      targetSlot = document.getElementById(`pdf-slot-${currentPdfPageNum}`);
    }

    const canvas = targetSlot ? targetSlot.querySelector('.pdf-canvas') : null;
    if (!canvas || !canvas.clientWidth) {
      alert("目标页面画布尚未完成渲染，请滚动至该页稍候重试。");
      toggleSnip(false);
      return;
    }

    // 计算相对于目标页面插槽的局部截取坐标
    const slotTop = targetSlot.offsetTop;
    const slotLeft = targetSlot.offsetLeft;
    const relX = Math.max(0, x - slotLeft);
    const relY = Math.max(0, y - slotTop);
    const relW = Math.min(w, canvas.clientWidth - relX);
    const relH = Math.min(h, canvas.clientHeight - relY);

    const scaleX = canvas.width / canvas.clientWidth;
    const scaleY = canvas.height / canvas.clientHeight;

    const cropX = Math.round(relX * scaleX);
    const cropY = Math.round(relY * scaleY);
    const cropW = Math.round(relW * scaleX);
    const cropH = Math.round(relH * scaleY);

    const offscreen = document.createElement('canvas');
    offscreen.width = cropW;
    offscreen.height = cropH;
    const offCtx = offscreen.getContext('2d');
    offCtx.drawImage(canvas, cropX, cropY, cropW, cropH, 0, 0, cropW, cropH);

    const dataUrl = offscreen.toDataURL('image/png');
    const citation = `${currentDocTitle} (P.${targetPageNum} 视觉切片)`;
    const newId = `n_snip_${Date.now()}`;

    const newNode = {
      id: newId,
      kind: 'material',
      title: `公式/图表实证: P.${targetPageNum}`,
      imageUrl: dataUrl,
      excerpt: `![公式切片](${dataUrl})`,
      content: `![公式切片](${dataUrl})`,
      citation: citation,
      status: 'done',
      ocrStatus: 'pending',
      x: 80 + Math.random() * 40,
      y: 80 + Math.random() * 80
    };

    if (!appendGraphNode(newNode)) return;
    saveGraph();
    renderNodes();
    requestAnimationFrame(() => renderEdges());
    selectNode(newId);

    toggleSnip(false);
    updateStatus(`已截取第 ${targetPageNum} 页原版公式/插图入图，正在逆向提取 LaTeX 表达式...`);

    // 自动调用大模型多模态公式反编译与变量解析
    transcribeFormula(newNode, dataUrl, citation);
  };
}

window.retryOcrFormula = (nodeId, event) => {
  if (event) event.stopPropagation();
  const target = graph.nodes.find(n => n.id === nodeId);
  if (!target || !target.imageUrl) {
    alert("该节点未包含有效的截取图像。");
    return;
  }
  transcribeFormula(target.id, target.imageUrl, target.citation || target.title);
};

async function transcribeFormula(nodeOrId, imageUrl, citation) {
  const session = workspace;
  const nodeId = typeof nodeOrId === 'string' ? nodeOrId : nodeOrId.id;
  const liveNode = graph.nodes.find(n => n.id === nodeId);
  if (liveNode) {
    liveNode.ocrStatus = 'pending';
    if (!liveNode.imageUrl && imageUrl) liveNode.imageUrl = imageUrl;
    renderNodes();
    if (selectedNodeId === nodeId) updateContextInspector();
  }
  updateStatus(`正在请求视觉模型逆向提取公式与参数...`);

  try {
    const res = await fetch('/api/ocr-formula', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageUrl, citation })
    });
    const data = await res.json();
    if (workspace !== session) return;
    const targetNode = graph.nodes.find(n => n.id === nodeId);
    if (targetNode) {
      if (data.ok && data.analysis) {
        targetNode.ocrStatus = 'done';
        targetNode.content = data.analysis;
        targetNode.excerpt = data.analysis;
        saveGraph();
        renderNodes();
        if (selectedNodeId === nodeId) updateContextInspector();
        updateStatus(`已成功将《${citation}》反编译为标准 LaTeX 公式与物理释义`);
      } else {
        targetNode.ocrStatus = 'failed';
        saveGraph();
        renderNodes();
        updateStatus(`公式反编译未完成: ${data.error || '未能识别有效内容'}`);
        showEngineDiagnosticModal(data);
      }
    }
  } catch (err) {
    console.error("公式解析异常:", err);
    if (workspace !== session) return;
    const targetNode = graph.nodes.find(n => n.id === nodeId);
    if (targetNode) {
      targetNode.ocrStatus = 'failed';
      saveGraph();
      renderNodes();
      if (selectedNodeId === nodeId) updateContextInspector();
    }
    updateStatus(`网络连接或调用异常: ${err.message}`);
    showEngineDiagnosticModal({
      ok: false,
      error_type: 'network_error',
      error: `视觉多模态接口网络请求异常: ${err.message}`,
      api_base: currentConfig.api_base,
      model: currentConfig.vision_model || currentConfig.model,
      diagnostics: [
        "请检查当前服务商是否支持多模态视觉模型",
        "可前往【⚙️ 引擎配置】选择【Qwen2.5-VL-72B】或【Gemini 3.8 Flash】视觉引擎"
      ]
    });
  }
}



async function loadSessionsListOnly() {
  const session = workspace;
  try {
    const data = await requestJson('/api/sessions');
    if (workspace !== session) return;
    sessionsList = data.sessions;
    updateCurrentSessionBadge();
    renderSessionsList();
  } catch (error) {
    updateStatus(`课题列表更新失败: ${error.message}`);
  }
}

function updateCurrentSessionBadge() {
  const titleEl = document.getElementById('current-session-title');
  const currentSess = sessionsList.find(s => s.id === currentSessionId);
  if (titleEl) {
    titleEl.innerText = currentSess ? (currentSess.title || '未命名课题') : '课题管理';
  }
  const summaryEl = document.getElementById('sessions-summary');
  if (summaryEl) {
    summaryEl.innerText = `共 ${sessionsList.length} 个研究课题`;
  }
}

function renderSessionsList() {
  const listEl = document.getElementById('sessions-list');
  if (!listEl) return;
  listEl.innerHTML = '';

  sessionsList.forEach(s => {
    const item = document.createElement('div');
    item.className = `session-item ${s.id === currentSessionId ? 'active' : ''}`;
    item.dataset.id = s.id;

    const dateStr = s.updatedAt ? new Date(s.updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';

    item.innerHTML = `
      <div class="session-item-header">
        <span class="session-item-title" title="${escapeHtml(s.title)}">${escapeHtml(s.title)}</span>
        <div class="session-actions">
          <button class="session-action-btn btn-rename" title="重命名课题">改</button>
          <button class="session-action-btn btn-del" title="删除课题">删</button>
        </div>
      </div>
      <div class="session-item-meta">
        <span class="session-node-tag">${s.nodeCount || 0} 个节点</span>
        <span>${dateStr}</span>
      </div>
    `;

    item.addEventListener('click', (e) => {
      if (e.target.closest('.session-actions')) return;
      if (s.id !== currentSessionId) {
        switchSession(s.id);
      }
    });

    const btnRename = item.querySelector('.btn-rename');
    if (btnRename) {
      btnRename.addEventListener('click', (e) => {
        e.stopPropagation();
        handleRenameSession(s.id, s.title);
      });
    }

    const btnDel = item.querySelector('.btn-del');
    if (btnDel) {
      btnDel.addEventListener('click', (e) => {
        e.stopPropagation();
        handleDeleteSession(s.id, s.title);
      });
    }

    listEl.appendChild(item);
  });
}

function toggleSidebar() {
  const sidebar = document.getElementById('sidebar-sessions');
  const backdrop = document.getElementById('sidebar-backdrop');
  if (!sidebar) return;
  if (sidebar.classList.contains('open')) {
    closeSidebar();
  } else {
    openSidebar();
  }
}

function openSidebar() {
  const sidebar = document.getElementById('sidebar-sessions');
  const backdrop = document.getElementById('sidebar-backdrop');
  if (sidebar) sidebar.classList.add('open');
  if (backdrop) backdrop.style.display = 'block';
  renderSessionsList();
  loadSessionsListOnly();
}

function closeSidebar() {
  const sidebar = document.getElementById('sidebar-sessions');
  const backdrop = document.getElementById('sidebar-backdrop');
  if (sidebar) sidebar.classList.remove('open');
  if (backdrop) backdrop.style.display = 'none';
}

async function sessionAction(action, payload) {
  if (switching || !workspace) return;
  switching = true;
  document.body.inert = true;
  try {
    if (breakpointSaveTimer) rememberReadingPosition();
    if (!await saveGraph(false)) return;
    const result = await requestJson(`/api/sessions/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const moving = action === 'switch' || action === 'new' ||
      (action === 'delete' && payload.sessionId === currentSessionId);
    if (moving) {
      const next = await GraphSession.open(result.activeId, acceptWorkspaceUpdate);
      if (workspace.dirty && !await saveGraph(false)) return;
      activateWorkspace(next);
      if (action === 'new') selectedNodeId = graph.nodes[0]?.id ?? null;
      renderNodes();
      updateContextInspector();
      requestAnimationFrame(() => { renderEdges(); fitView(); });
      closeSidebar();
      await restoreSessionActiveDoc();
    } else if (action === 'rename' && payload.sessionId === currentSessionId) {
      graph.project = result.session.title;
    }
    await loadSessionsListOnly();
    if (result.warning) alert(result.warning);
    updateStatus('课题已更新');
  } catch (error) {
    alert(`课题操作未完成: ${error.message}`);
    await loadSessionsListOnly();
  } finally {
    document.body.inert = false;
    switching = false;
  }
}

async function switchSession(sessionId) {
  if (graph.nodes.some(n => generating.has(generationKey(n.id))) &&
      !confirm("当前课题的解答仍在生成，切换后将在原课题保存。确定切换吗？")) return;
  return sessionAction('switch', { sessionId });
}

async function handleCreateNewSession() {
  const title = prompt("请输入新研究课题名称", "新探索课题");
  if (title !== null) return sessionAction('new', { title: title.trim() });
}

async function handleRenameSession(sessionId, oldTitle) {
  const title = prompt("重命名研究课题", oldTitle)?.trim();
  if (title && title !== oldTitle) return sessionAction('rename', { sessionId, title });
}

async function handleDeleteSession(sessionId, title) {
  if (sessionsList.length <= 1) return alert("至少保留一个研究课题。");
  if (confirm(`确定要彻底删除研究课题【${title}】吗？该操作不可撤销。`)) {
    return sessionAction('delete', { sessionId });
  }
}

// 交互事件监听器
function setupEventListeners() {
  const container = document.getElementById('canvas-container');

  // 画布平移与点击空白处取消选中
  container.addEventListener('mousedown', (e) => {
    if (e.target.closest('.node, .port, .zoom-controls, .edge-hitarea')) return;
    isPanning = true;
    startPan = { x: e.clientX - pan.x, y: e.clientY - pan.y };
  });

  container.addEventListener('click', (e) => {
    if (!e.target.closest('.port-in-popover') && !e.target.closest('.port.in')) {
      closePortPopover();
    }
    if (e.target.closest('.node') || e.target.closest('.port') || e.target.closest('.zoom-controls') || e.target.closest('.edge-hitarea')) return;
    selectedNodeId = null;
    applyTopologyFocus(null);
    updateContextInspector();
  });

  let mouseMoveRaf = null;
  window.addEventListener('mousemove', (e) => {
    if (!isPanning && !draggingNodeId && !connectingSourceId && !unpluggingState) return;

    if (isPanning) {
      pan.x = e.clientX - startPan.x;
      pan.y = e.clientY - startPan.y;
    } else if (draggingNodeId) {
      const dist = Math.hypot(e.clientX - dragStartPos.x, e.clientY - dragStartPos.y);
      if (dist > 3) isActuallyDragging = true;
      if (!isActuallyDragging) return;

      window.getSelection()?.removeAllRanges();
      const worldPos = screenToWorld(e.clientX, e.clientY);
      const node = graph.nodes.find(n => n.id === draggingNodeId);
      if (node) {
        node.x = worldPos.x - dragOffset.x;
        node.y = worldPos.y - dragOffset.y;
      }
    } else if (connectingSourceId) {
      tempMousePos = screenToWorld(e.clientX, e.clientY);
    } else if (unpluggingState) {
      const dist = Math.hypot(e.clientX - unpluggingState.startClientX, e.clientY - unpluggingState.startClientY);
      if (dist > 4) {
        unpluggingState.isDragging = true;
        tempMousePos = screenToWorld(e.clientX, e.clientY);
        if (unpluggingState.pulledEdge) {
          const origPath = edgePaths.get(unpluggingState.pulledEdge.id)?.path;
          if (origPath) origPath.classList.add('unplugging');
        }
      }
    }

    if (!mouseMoveRaf) {
      mouseMoveRaf = requestAnimationFrame(() => {
        mouseMoveRaf = null;
        if (isPanning) {
          world.style.transform = `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`;
        } else if (draggingNodeId && isActuallyDragging) {
          const node = graph.nodes.find(n => n.id === draggingNodeId);
          const nodeEl = nodeElements.get(draggingNodeId);
          if (node && nodeEl) {
            nodeEl.style.left = `${node.x}px`;
            nodeEl.style.top = `${node.y}px`;
            updateConnectedEdges(draggingNodeId);
          }
        } else if (connectingSourceId) {
          updateTempConnectingEdge();
        } else if (unpluggingState && unpluggingState.isDragging) {
          updateDisconnectingEdge();
        }
      });
    }
  });

  window.addEventListener('mouseup', (e) => {
    if (isPanning) isPanning = false;

    if (draggingNodeId) {
      const wasDragging = isActuallyDragging;
      draggingNodeId = null;
      isActuallyDragging = false;
      window.getSelection()?.removeAllRanges();
      const selToolbar = document.getElementById('selection-toolbar');
      if (selToolbar) selToolbar.style.display = 'none';
      if (wasDragging) saveGraph();
    }

    const rawTargetEl = (e.target && typeof e.target.closest === 'function')
      ? e.target
      : (typeof document.elementFromPoint === 'function' ? document.elementFromPoint(e.clientX, e.clientY) : null);

    if (connectingSourceId) {
      const target = rawTargetEl?.closest('.port.in')?.dataset.node;
      const source = connectingSourceId;
      connectingSourceId = null;
      updateTempConnectingEdge();
      if (target) {
        applyConnection({
          id: `e_${Date.now()}`, source, target, kind: e.shiftKey ? 'dashed' : 'solid'
        });
      }
    }

    if (unpluggingState) {
      const state = unpluggingState;
      unpluggingState = null;
      hideDisconnectingEdge();

      if (state.isDragging) {
        const dist = Math.hypot(e.clientX - state.startClientX, e.clientY - state.startClientY);
        if (dist > 15) {
          const dropPortIn = rawTargetEl?.closest('.port.in');
          const dropPortOut = rawTargetEl?.closest('.port.out');
          const dropNode = rawTargetEl?.closest('.node');

          // 1. 拖到其他下游节点的输入端口：连线改接 (Rewire)
          if (dropPortIn) {
            const target = dropPortIn.dataset.node;
            if (state.pulledEdge && target !== state.targetId) {
              applyConnection({ ...state.pulledEdge, target }, state.pulledEdge);
            } else if (!state.pulledEdge && state.incoming.length > 1) {
              showToastNotification('此端口有多条入边，请先选择要调整的连线');
            }
            return;
          }

          // 2. 拖到特定上游节点或其输出端口：精准剪断该特定上游依赖
          if (dropPortOut || (dropNode && dropNode.dataset.id !== state.targetId)) {
            const sourceId = dropPortOut ? dropPortOut.dataset.node : dropNode.dataset.id;
            const targetEdge = state.incoming.find(ed => ed.source === sourceId);
            if (targetEdge) {
              pushGraphHistory();
              const sNode = graph.nodes.find(n => n.id === targetEdge.source);
              const sTitle = sNode ? (sNode.title || sNode.id) : targetEdge.source;
              deleteEdge(targetEdge.id);
              showToastNotification(`已切除与【${escapeHtml(sTitle)}】的连线`, () => undoGraph());
              return;
            }
          }

          // 3. 甩到空白画布处松手：直接拔断！
          if (state.pulledEdge) {
            pushGraphHistory();
            const sNode = graph.nodes.find(n => n.id === state.pulledEdge.source);
            const sTitle = sNode ? (sNode.title || sNode.id) : state.pulledEdge.source;
            deleteEdge(state.pulledEdge.id);
            showToastNotification(`已从下游拔除并切断连线【${escapeHtml(sTitle)}】`, () => undoGraph());
            return;
          } else if (state.incoming.length > 1) {
            // 多条入边：根据鼠标拖拽矢量方向切除最匹配的那根
            const mouseWorld = screenToWorld(e.clientX, e.clientY);
            let closestEdge = null;
            let minDistance = Infinity;
            for (const ed of state.incoming) {
              const srcNode = graph.nodes.find(n => n.id === ed.source);
              if (srcNode) {
                const d = Math.hypot(srcNode.x - mouseWorld.x, srcNode.y - mouseWorld.y);
                if (d < minDistance) {
                  minDistance = d;
                  closestEdge = ed;
                }
              }
            }
            if (closestEdge) {
              pushGraphHistory();
              const sNode = graph.nodes.find(n => n.id === closestEdge.source);
              const sTitle = sNode ? (sNode.title || sNode.id) : closestEdge.source;
              deleteEdge(closestEdge.id);
              showToastNotification(`已根据拖拽方向拔除连线【${escapeHtml(sTitle)}】`, () => undoGraph());
              return;
            }
          }
        }
        renderEdges();
      } else {
        // 用户仅仅是单击了 .port.in：呼出精致的快速断线菜单气泡！
        renderEdges();
        showPortInPopover(state.targetId, e.clientX, e.clientY);
      }
    }
  });

  // 滚轮分流：光标在卡片内容区时放行原生滚动；仅在画布空白区缩放 (GPU 硬件加速，零重绘)
  container.addEventListener('wheel', (e) => {
    // 0. Shift + 滚轮 或在横向代码/反汇编容器上方：平滑驱动横向滚动 (优雅免拖滚动条)
    if (e.shiftKey) {
      const scrollableHoriz = e.target.closest('.code-pre, .disasm-box, .node-content');
      if (scrollableHoriz) {
        scrollableHoriz.scrollLeft += (e.deltaY || e.deltaX);
        e.preventDefault();
        return;
      }
    }

    // 1. 若光标处于卡片内容区上方，且未按住 Ctrl/Cmd 键强制缩放画布：
    // 直接放行给 Chromium 底层 Compositor 线程原生 120Hz 丝滑惯性滚动
    if (e.target.closest('.node-content') && !e.ctrlKey && !e.metaKey) {
      return;
    }

    // 2. 若光标在卡片头部或底栏等边缘，平滑驱动该卡片内容区滚动
    const nodeEl = e.target.closest('.node');
    if (nodeEl && !e.ctrlKey && !e.metaKey) {
      const contentEl = nodeEl.querySelector('.node-content');
      if (contentEl) {
        contentEl.scrollBy({ top: e.deltaY, behavior: 'smooth' });
        e.preventDefault();
        return;
      }
    }

    // 画布背景滚轮缩放 (纯 CSS Transform，避免重绘 SVG 连线)
    e.preventDefault();
    const rect = container.getBoundingClientRect();
    const mouseX = e.clientX - rect.left;
    const mouseY = e.clientY - rect.top;
    const zoomFactor = 1.08;
    const oldZoom = zoom;
    if (e.deltaY < 0) {
      zoom = Math.min(zoom * zoomFactor, 2.5);
    } else {
      zoom = Math.max(zoom / zoomFactor, 0.4);
    }
    pan.x = mouseX - (mouseX - pan.x) * (zoom / oldZoom);
    pan.y = mouseY - (mouseY - pan.y) * (zoom / oldZoom);
    world.style.transform = `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`;
    updateZoomIndicator();
  }, { passive: false });

  // 连线与下游断线触发
  container.addEventListener('mousedown', (e) => {
    closePortPopover();

    const portOut = e.target.closest('.port.out');
    if (portOut) {
      connectingSourceId = portOut.dataset.node;
      tempMousePos = screenToWorld(e.clientX, e.clientY);
      updateTempConnectingEdge();
      e.stopPropagation();
      return;
    }

    const portIn = e.target.closest('.port.in');
    if (portIn) {
      const targetId = portIn.dataset.node;
      const incoming = (graph.edges || []).filter(edge => edge.target === targetId);

      unpluggingState = {
        targetId,
        incoming,
        startClientX: e.clientX,
        startClientY: e.clientY,
        pulledEdge: incoming.length === 1 ? incoming[0] : null,
        isDragging: false
      };

      tempMousePos = screenToWorld(e.clientX, e.clientY);
      e.stopPropagation();
      return;
    }
  });

  // 顶部操作按钮
  const btnAutoLayout = document.getElementById('btn-auto-layout');
  if (btnAutoLayout) {
    btnAutoLayout.onclick = () => applySugiyamaLayout(true);
  }

  document.getElementById('btn-add-question').onclick = () => {
    const newId = `n_q_${Date.now()}`;
    const screenCenter = screenToWorld(window.innerWidth / 3, window.innerHeight / 2.5);
    if (!appendGraphNode({
      id: newId,
      kind: 'question',
      title: '新探索课题',
      question: '',
      response: '',
      status: 'idle',
      x: Math.max(40, screenCenter.x - 160),
      y: Math.max(40, screenCenter.y - 80)
    })) return;
    saveGraph();
    renderNodes();
    requestAnimationFrame(() => renderEdges());
    selectNode(newId);
    setTimeout(() => {
      const qInput = document.getElementById('node-edit-question');
      if (qInput) {
        qInput.focus();
        qInput.placeholder = "请在此直接输入你的具体科研探索问题...";
      }
    }, 150);
    updateStatus("已新建课题节点！请在右侧面板直接输入问题与标题。");
  };

  const btnAddCode = document.getElementById('btn-add-code');
  if (btnAddCode) btnAddCode.onclick = () => openCodeModal();

  const btnAddTracer = document.getElementById('btn-add-tracer');
  if (btnAddTracer) {
    btnAddTracer.onclick = () => {
      const newId = `n_tracer_${Date.now()}`;
      const screenCenter = screenToWorld(window.innerWidth / 3, window.innerHeight / 2.5);
      if (!appendGraphNode({
        id: newId,
        kind: 'tracer',
        tracer: 'socket_lifecycle',
        title: '并发套接字生命周期单步器 (CS:APP 第 11 章)',
        question: '探索多进程并发服务器下描述符拷贝、引用计数(refcnt)与四次挥手触发机理',
        width: 740,
        x: Math.max(40, screenCenter.x - 200),
        y: Math.max(40, screenCenter.y - 120)
      })) return;
      saveGraph();
      renderNodes();
      requestAnimationFrame(() => renderEdges());
      selectNode(newId);
      updateStatus("已创建微观系统沙盒卡片！");
    };
  }

  const btnCloseCodeModal = document.getElementById('btn-close-code-modal');
  if (btnCloseCodeModal) btnCloseCodeModal.onclick = () => closeCodeModal();

  const btnCancelCodeModal = document.getElementById('btn-cancel-code-modal');
  if (btnCancelCodeModal) btnCancelCodeModal.onclick = () => closeCodeModal();

  const btnPasteClipboard = document.getElementById('btn-paste-clipboard');
  if (btnPasteClipboard) {
    btnPasteClipboard.onclick = async () => {
      try {
        const text = await navigator.clipboard.readText();
        const contentInput = document.getElementById('code-modal-content');
        if (contentInput && text) {
          contentInput.value = text;
          autoDetectCodeMeta(text);
          updateStatus("已从剪贴板粘贴源码！");
        }
      } catch (err) {
        alert("无法直接访问系统剪贴板，请使用 Ctrl+V 手动粘贴。");
      }
    };
  }

  const btnSubmitCodeModal = document.getElementById('btn-submit-code-modal');
  if (btnSubmitCodeModal) {
    btnSubmitCodeModal.onclick = () => {
      const title = (document.getElementById('code-modal-title')?.value || '').trim();
      const lang = (document.getElementById('code-modal-lang')?.value || 'c').trim();
      const citation = (document.getElementById('code-modal-citation')?.value || '').trim();
      const content = (document.getElementById('code-modal-content')?.value || '').trim();
      const targetId = document.getElementById('code-modal-target-node')?.value;

      if (!content) {
        alert("请在输入框中填入或粘贴源码内容！");
        return;
      }

      const newId = `n_code_${Date.now()}`;
      const screenCenter = screenToWorld(window.innerWidth / 3, window.innerHeight / 2.5);

      let x = Math.max(40, screenCenter.x - 180);
      let y = Math.max(40, screenCenter.y - 100);

      const targetNode = graph.nodes.find(n => n.id === targetId);
      if (targetNode) {
        x = Math.max(40, targetNode.x - 420);
        y = targetNode.y;
      }

      const newNode = {
        id: newId,
        kind: 'source_code',
        title: title || '源码公理实证片段',
        language: lang,
        code: content,
        citation: citation,
        status: 'idle',
        x,
        y,
        createdAt: Date.now()
      };

      if (!appendGraphNode(newNode, targetId && {
        id: `e_${newId}_${targetId}`, source: newId, target: targetId, kind: 'solid'
      })) return;

      saveGraph();
      renderNodes();
      requestAnimationFrame(() => renderEdges());
      selectNode(newId);
      closeCodeModal();
      updateStatus(`已创建源码实证卡片 #${newId}！`);
    };
  }

  const btnToggleReader = document.getElementById('btn-toggle-reader');
  if (btnToggleReader) {
    btnToggleReader.onclick = () => {
      const isReaderOpen = drawer.classList.contains('open') && activeTab === 'reader';
      if (isReaderOpen) {
        closeDrawer();
      } else {
        openDrawer('reader');
      }
    };
  }

  const btnResetDemo = document.getElementById('btn-reset-demo');
  if (btnResetDemo) {
    btnResetDemo.onclick = async () => {
      if (confirm("是否重新加载科研工作流预置结构？")) {
        location.reload();
      }
    };
  }

  // ==========================================
  // 模型与接口调度设置中心 (双引擎 & 服务商预设)
  // ==========================================
  const PROVIDER_PRESETS = {
    localproxy: {
      name: '本地反代',
      api_base: 'http://127.0.0.1:8045/v1',
      model: 'gemini-3.8-flash-high',
      vision_model: 'gemini-3.8-flash-high',
      hint: '服务商：本地 Antigravity 代理 · 自动探测本地端口，无需配置第三方 Key',
      linkText: '',
      linkUrl: '#',
      models: [
        { id: 'gemini-3.8-flash-high', name: 'gemini-3.8-flash-high (Google 深度思考 · 推荐)' },
        { id: 'gemini-3.1-pro', name: 'gemini-3.1-pro (长上下文/深度逻辑)' },
        { id: 'gemini-2.5-flash', name: 'gemini-2.5-flash (极速响应)' },
        { id: 'claude-3-5-sonnet-20241022', name: 'claude-3-5-sonnet (代码与系统架构)' },
        { id: 'gpt-4o', name: 'gpt-4o (OpenAI 全模态旗舰)' }
      ],
      vision_models: [
        { id: 'gemini-3.8-flash-high', name: 'gemini-3.8-flash-high (高精度 LaTeX 公式 OCR · 推荐)' },
        { id: 'gemini-3.1-pro', name: 'gemini-3.1-pro (深度图表解析)' },
        { id: 'gpt-4o', name: 'gpt-4o (视觉解析)' }
      ]
    },
    siliconflow: {
      name: '硅基流动',
      api_base: 'https://api.siliconflow.cn/v1',
      model: 'deepseek-ai/DeepSeek-V4-Pro',
      vision_model: 'Qwen/Qwen2.5-VL-72B-Instruct',
      hint: '服务商：硅基流动 · 适用 DeepSeek-V4 Pro (推理) + Qwen2.5-VL-72B (视觉)',
      linkText: 'cloud.siliconflow.cn ↗',
      linkUrl: 'https://cloud.siliconflow.cn/account/ak',
      models: [
        { id: 'deepseek-ai/DeepSeek-V4-Pro', name: 'deepseek-ai/DeepSeek-V4-Pro (官方首选推演)' },
        { id: 'deepseek-ai/DeepSeek-R1', name: 'deepseek-ai/DeepSeek-R1 (深度长思维链)' },
        { id: 'deepseek-ai/DeepSeek-V3', name: 'deepseek-ai/DeepSeek-V3 (极速通用推理)' },
        { id: 'Qwen/Qwen2.5-72B-Instruct', name: 'Qwen/Qwen2.5-72B-Instruct (通义千问开源旗舰)' }
      ],
      vision_models: [
        { id: 'Qwen/Qwen2.5-VL-72B-Instruct', name: 'Qwen/Qwen2.5-VL-72B-Instruct (公式/插图解析 · 推荐)' },
        { id: 'Pro/Qwen/Qwen2.5-VL-7B-Instruct', name: 'Pro/Qwen/Qwen2.5-VL-7B-Instruct (极速轻量)' }
      ]
    },
    dashscope: {
      name: '阿里百炼',
      api_base: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      model: 'qwen3.8-max',
      vision_model: 'qwen-vl-max',
      hint: '服务商：阿里百炼 · 适用 Qwen3.8-Max (推理) + qwen-vl-max (视觉)',
      linkText: 'bailian.console.aliyun.com ↗',
      linkUrl: 'https://bailian.console.aliyun.com/?apiKey=1',
      models: [
        { id: 'qwen3.8-max', name: 'qwen3.8-max (百炼最新学术旗舰)' },
        { id: 'qwen-max', name: 'qwen-max (复杂学术长文)' },
        { id: 'qwen-plus', name: 'qwen-plus (高性价比加速)' },
        { id: 'deepseek-r1', name: 'deepseek-r1 (百炼托管 R1)' },
        { id: 'deepseek-v3', name: 'deepseek-v3 (百炼托管 V3)' }
      ],
      vision_models: [
        { id: 'qwen-vl-max', name: 'qwen-vl-max (旗舰视觉 OCR · 推荐)' },
        { id: 'qwen-vl-plus', name: 'qwen-vl-plus (极速视觉)' }
      ]
    },
    deepseek: {
      name: 'DeepSeek 官方',
      api_base: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      vision_model: '',
      hint: '服务商：DeepSeek 开放平台 · 适用 deepseek-chat / deepseek-reasoner',
      linkText: 'platform.deepseek.com ↗',
      linkUrl: 'https://platform.deepseek.com/api_keys',
      models: [
        { id: 'deepseek-chat', name: 'deepseek-chat (DeepSeek-V3 极速通用)' },
        { id: 'deepseek-reasoner', name: 'deepseek-reasoner (DeepSeek-R1 深度长思维链)' }
      ],
      vision_models: [
        { id: '', name: '自动回退 (DeepSeek 官方无多模态，由主引擎/本地代理处理)' }
      ]
    },
    custom_proxy: {
      name: '中转反代',
      api_base: '',
      model: 'deepseek-chat',
      vision_model: 'gpt-4o',
      hint: '服务商：自定义反代/中转站 · 支持任意 OpenAI 兼容云端中转 API',
      linkText: '反代配置指南 ↗',
      linkUrl: 'https://github.com/lzl86/AxiomFlow#2-配置大模型-api',
      models: [
        { id: 'deepseek-chat', name: 'deepseek-chat (通用推理)' },
        { id: 'deepseek-reasoner', name: 'deepseek-reasoner (深度长思考)' },
        { id: 'gpt-4o', name: 'gpt-4o (OpenAI 旗舰)' },
        { id: 'claude-3-5-sonnet-20241022', name: 'claude-3-5-sonnet (Claude 架构)' }
      ],
      vision_models: [
        { id: 'gpt-4o', name: 'gpt-4o (视觉 OCR)' }
      ]
    },
    openai: {
      name: 'OpenAI 官方',
      api_base: 'https://api.openai.com/v1',
      model: 'gpt-4o',
      vision_model: 'gpt-4o',
      hint: '服务商：OpenAI 官方 · 适用 GPT-4o / o1 / o3-mini',
      linkText: 'platform.openai.com ↗',
      linkUrl: 'https://platform.openai.com/api-keys',
      models: [
        { id: 'gpt-4o', name: 'gpt-4o (全能旗舰 · 推荐)' },
        { id: 'gpt-4o-mini', name: 'gpt-4o-mini (轻量极速)' },
        { id: 'o1', name: 'o1 (长思维链高难度推理)' },
        { id: 'o3-mini', name: 'o3-mini (数理逻辑极速推理)' }
      ],
      vision_models: [
        { id: 'gpt-4o', name: 'gpt-4o (高精度视觉 OCR · 推荐)' },
        { id: 'gpt-4o-mini', name: 'gpt-4o-mini (轻量视觉)' }
      ]
    }
  };

  // Legacy caches can contain the only copy of a key for an inactive provider.
  // Detect the storage key without reading, copying or submitting its contents.
  const legacyNotice = document.getElementById('cfg-legacy-notice');
  try {
    legacyNotice.hidden = !Object.keys(localStorage).includes('axiomflow_provider_keys');
  } catch {
    // Storage may be disabled by the browser.
  }
  document.getElementById('cfg-delete-legacy').onclick = () => {
    if (!confirm('确定清除本浏览器中所有旧版服务商密钥？此操作不可撤销，不影响 config.json。')) return;
    try {
      localStorage.removeItem('axiomflow_provider_keys');
      legacyNotice.hidden = true;
    } catch {
      alert('浏览器阻止了清理，请在浏览器的站点数据设置中清除缓存。');
    }
  };

  const apiKeyInput = document.getElementById('cfg-api-key');
  const clearKey = document.getElementById('cfg-clear-key');
  const clearKeyLabel = document.getElementById('cfg-clear-key-label');
  const cfgApiBaseInput = document.getElementById('cfg-api-base');
  const btnToggleKey = document.getElementById('btn-toggle-key-visibility');
  const testStatusEl = document.getElementById('cfg-test-status');
  let settingsRevision = 0;

  function invalidateProbeResults() {
    settingsRevision++;
    testStatusEl.style.display = 'none';
  }
  settingsModal.addEventListener('input', invalidateProbeResults);

  function resetKeyInput() {
    apiKeyInput.type = 'password';
    apiKeyInput.value = '';
    apiKeyInput.disabled = false;
    clearKey.checked = false;
    btnToggleKey.innerText = '显';
  }

  function keyUpdate() {
    const key = apiKeyInput.value.trim();
    // Missing means retain the current base's stored key. Empty means remove it.
    return clearKey.checked || key ? { api_key: key } : {};
  }

  function refreshKeyStatus() {
    const address = sanitizeClientApiBase(cfgApiBaseInput.value);
    const stored = (currentConfig.configured_bases || []).includes(address);
    const status = document.getElementById('cfg-key-status');
    const entered = !!apiKeyInput.value.trim();
    clearKeyLabel.hidden = !stored;
    if (!stored) clearKey.checked = false;
    apiKeyInput.disabled = clearKey.checked;
    status.textContent = clearKey.checked ? '待移除' : entered ? '待保存' : stored ? '已保存' : '未设置';
    status.style.color = stored && !clearKey.checked ? '#10b981' : 'var(--text-secondary)';
    apiKeyInput.placeholder = clearKey.checked ? '使用无密钥连接' :
      stored ? '留空保留已存密钥，输入以替换' : '可选，按接口地址独立保存';
  }

  apiKeyInput.addEventListener('input', refreshKeyStatus);
  clearKey.addEventListener('change', () => {
    apiKeyInput.value = '';
    refreshKeyStatus();
  });

  let currentActiveProvider = 'localproxy';

  // 专属服务商模型下拉渲染引擎
  function populateModelOptions(pKey, targetModel, targetVision, fetchedOnlineModels = null) {
    const preset = PROVIDER_PRESETS[pKey] || PROVIDER_PRESETS.localproxy;
    const modelSelect = document.getElementById('cfg-model-select');
    const visionSelect = document.getElementById('cfg-vision-model-select');
    const modelBadge = document.getElementById('cfg-model-badge');
    const customBox = document.getElementById('cfg-custom-model-box');
    const customInput = document.getElementById('cfg-custom-model-input');

    if (modelBadge) {
      modelBadge.innerText = `${preset.name} 专属模型库`;
    }

    if (modelSelect) {
      let html = '';
      
      // 1. 服务商专属官方推荐模型
      html += `<optgroup label="${preset.name} 推荐模型">`;
      (preset.models || []).forEach(m => {
        html += `<option value="${escapeHtml(m.id)}">${escapeHtml(m.name)}</option>`;
      });
      html += `</optgroup>`;

      // 2. 在线探测发现的实时模型 (若有)
      if (fetchedOnlineModels && fetchedOnlineModels.length > 0) {
        html += `<optgroup label="在线探测发现模型 (${fetchedOnlineModels.length} 个)">`;
        fetchedOnlineModels.forEach(mid => {
          html += `<option value="${escapeHtml(mid)}">${escapeHtml(mid)}</option>`;
        });
        html += `</optgroup>`;
      }

      // 3. 自定义输入兜底
      html += `<optgroup label="自定义输入">
        <option value="__custom__">自定义模型名称...</option>
      </optgroup>`;

      modelSelect.innerHTML = html;

      // 选中项智能匹配
      const wantModel = targetModel || preset.model;
      let matched = false;
      for (const opt of modelSelect.options) {
        if (opt.value === wantModel) {
          modelSelect.value = wantModel;
          matched = true;
          break;
        }
      }
      if (matched) {
        if (customBox) customBox.style.display = 'none';
      } else {
        modelSelect.value = '__custom__';
        if (customBox) customBox.style.display = 'block';
        if (customInput) customInput.value = wantModel;
      }
    }

    if (visionSelect) {
      let vHtml = `<option value="">自动路由 (根据主模型与服务商自适应)</option>`;
      if (preset.vision_models && preset.vision_models.length > 0) {
        vHtml += `<optgroup label="${preset.name} 推荐多模态视觉">`;
        preset.vision_models.forEach(vm => {
          if (vm.id) {
            vHtml += `<option value="${escapeHtml(vm.id)}">${escapeHtml(vm.name)}</option>`;
          }
        });
        vHtml += `</optgroup>`;
      }
      visionSelect.innerHTML = vHtml;
      const vision = targetVision ?? preset.vision_model ?? '';
      const available = new Set(Array.from(visionSelect.options, option => option.value));
      for (const id of [vision, ...(fetchedOnlineModels || [])]) {
        if (id && !available.has(id)) {
          visionSelect.add(new Option(id, id));
          available.add(id);
        }
      }
      visionSelect.value = vision;
    }
  }

  function matchingProvider(address) {
    const base = sanitizeClientApiBase(address);
    return Object.keys(PROVIDER_PRESETS).find(key => PROVIDER_PRESETS[key].api_base === base) || 'custom_proxy';
  }

  function updatePresetButtonsState(address) {
    currentActiveProvider = matchingProvider(address);
    document.querySelectorAll('.btn-preset-provider').forEach(button => {
      button.classList.toggle('active', button.dataset.provider === currentActiveProvider);
    });
    updateProviderHintBar(currentActiveProvider);
    refreshKeyStatus();
  }

  function updateProviderHintBar(pKey) {
    const preset = PROVIDER_PRESETS[pKey];
    const hintBar = document.getElementById('cfg-provider-hint-bar');
    const hintText = document.getElementById('cfg-provider-hint-text');
    const hintLink = document.getElementById('cfg-provider-link');
    if (!preset || !hintBar) return;

    if (hintText) hintText.innerText = preset.hint;
    if (hintLink) {
      hintLink.innerText = preset.linkText;
      hintLink.href = preset.linkUrl;
      hintLink.style.display = preset.linkUrl === '#' || !preset.linkUrl ? 'none' : 'inline-flex';
    }
  }

  function sanitizeClientApiBase(address) {
    let base = address.trim();
    if (!base) return '';
    if (!base.includes('://')) {
      const local = /^(?:localhost|127\.0\.0\.1|\[::1\])(?:[/:]|$)/i.test(base);
      base = (local ? 'http://' : 'https://') + base;
    }
    try {
      const url = new URL(base);
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
          url.search || url.hash || /[\s\\?#]/.test(base)) return base;
      const path = url.pathname.replace(/\/+$/, '').replace(/\/(?:chat\/completions|models)$/, '');
      return url.origin + (path || '/v1');
    } catch {
      return base;
    }
  }

  // 引擎连接异常与自愈诊断弹窗
  window.showEngineDiagnosticModal = (diagData = {}) => {
    const modal = document.getElementById('engine-diag-modal');
    if (!modal) {
      alert(diagData.error || '大模型请求异常');
      return;
    }
    
    const titleEl = document.getElementById('diag-modal-title');
    const summaryEl = document.getElementById('diag-error-summary');
    const apiBaseEl = document.getElementById('diag-current-api-base');
    const modelEl = document.getElementById('diag-current-model');
    const listEl = document.getElementById('diag-suggestions-list');
    
    const errorMsg = diagData.error || '无法与大模型服务商或反代建立有效连接';
    const apiBase = diagData.api_base || currentConfig.api_base || '未设置';
    const model = diagData.model || currentConfig.model || '未指定';
    const diagnostics = diagData.diagnostics || [];
    
    if (titleEl) {
      if (diagData.error_type === 'connection_refused') {
        titleEl.innerText = '模型服务拒绝连接';
      } else if (diagData.error_type === 'network_error') {
        titleEl.innerText = '网络连接异常';
      } else if (diagData.error_type === 'auth_failed') {
        titleEl.innerText = '🔑 API Key 认证失败 (401)';
      } else if (diagData.error_type === 'model_not_found') {
        titleEl.innerText = '🔍 模型未找到或反代未路由 (404)';
      } else if (diagData.error_type === 'timeout') {
        titleEl.innerText = '⏱️ 反代服务器响应超时';
      } else {
        titleEl.innerText = '⚠️ 大模型推演引擎连接异常';
      }
    }
    
    if (summaryEl) {
      summaryEl.textContent = '⚠️ 异常信息：' + errorMsg;
    }
    
    if (apiBaseEl) apiBaseEl.innerText = apiBase;
    if (modelEl) modelEl.innerText = model;
    
    if (listEl) {
      listEl.innerHTML = '';
      const items = diagnostics.length > 0 ? diagnostics : [
        '请检查右上角【⚙️ 引擎配置】中的 API Base 接口地址与 API Key 是否正确；',
        '若使用在线反代/中转站，请核对地址（如 https://api.xxx.com/v1）并确保带上 /v1；',
        '若使用本地 OneAPI / 代理软件，请确认本地服务已启动且端口号一致。'
      ];
      items.forEach(d => {
        const li = document.createElement('li');
        li.style.marginBottom = '4px';
        li.innerText = d;
        listEl.appendChild(li);
      });
    }
    
    modal.style.display = 'flex';
  };

  window.closeEngineDiagnosticModal = () => {
    const modal = document.getElementById('engine-diag-modal');
    if (modal) modal.style.display = 'none';
  };

  // 绑定诊断弹窗按钮事件
  const btnCloseDiag = document.getElementById('btn-close-diag-modal');
  const btnDiagClose = document.getElementById('btn-diag-close');
  const btnDiagOpenConfig = document.getElementById('btn-diag-open-config');
  const btnDiagQuickSilicon = document.getElementById('btn-diag-quick-siliconflow');

  if (btnCloseDiag) btnCloseDiag.onclick = window.closeEngineDiagnosticModal;
  if (btnDiagClose) btnDiagClose.onclick = window.closeEngineDiagnosticModal;
  if (btnDiagOpenConfig) {
    btnDiagOpenConfig.onclick = async () => {
      window.closeEngineDiagnosticModal();
      if (!await openSettingsHandler()) return;
      setTimeout(() => {
        const baseInput = document.getElementById('cfg-api-base');
        if (baseInput) {
          baseInput.focus();
          baseInput.select();
        }
      }, 100);
    };
  }
  if (btnDiagQuickSilicon) {
    btnDiagQuickSilicon.onclick = async () => {
      window.closeEngineDiagnosticModal();
      if (!await openSettingsHandler()) return;
      const sBtn = document.querySelector('.btn-preset-provider[data-provider="siliconflow"]');
      if (sBtn) sBtn.click();
    };
  }

  // 服务商快捷预设按钮点击
  document.querySelectorAll('.btn-preset-provider').forEach(btn => {
    btn.onclick = () => {
      const pKey = btn.dataset.provider;
      const preset = PROVIDER_PRESETS[pKey];
      if (!preset) return;

      currentActiveProvider = pKey;
      document.getElementById('cfg-api-base').value = preset.api_base;

      resetKeyInput();

      // 动态适配该服务商专属模型目录
      populateModelOptions(pKey, preset.model, preset.vision_model);

      invalidateProbeResults();
      updatePresetButtonsState(preset.api_base);
      if (!preset.api_base) cfgApiBaseInput.focus();
    };
  });

  cfgApiBaseInput.addEventListener('input', () => {
    // An unsaved key typed for one endpoint must never follow a URL edit.
    resetKeyInput();
    updatePresetButtonsState(cfgApiBaseInput.value);
  });
  cfgApiBaseInput.addEventListener('blur', () => {
    cfgApiBaseInput.value = sanitizeClientApiBase(cfgApiBaseInput.value);
    updatePresetButtonsState(cfgApiBaseInput.value);
  });

  // 主模型下拉选择与自定义输入框联动
  const modelSelectEl = document.getElementById('cfg-model-select');
  const customBoxEl = document.getElementById('cfg-custom-model-box');
  const customInputEl = document.getElementById('cfg-custom-model-input');
  function selectedModel() {
    return modelSelectEl.value === '__custom__' ? customInputEl.value.trim() : modelSelectEl.value;
  }
  if (modelSelectEl) {
    modelSelectEl.onchange = () => {
      if (modelSelectEl.value === '__custom__') {
        if (customBoxEl) customBoxEl.style.display = 'block';
        if (customInputEl) customInputEl.focus();
      } else {
        if (customBoxEl) customBoxEl.style.display = 'none';
      }
    };
  }

  // 温度采样语义提示
  const updateTempSemanticHint = (v) => {
    const hintEl = document.getElementById('cfg-temp-hint');
    const val = parseFloat(v);
    if (!hintEl) return;
    if (val <= 0.15) {
      hintEl.innerText = '严格确定性证明 (代码/数学贪心采样)';
      hintEl.style.color = '#38bdf8';
    } else if (val <= 0.45) {
      hintEl.innerText = '均衡学术论证 (默认推荐)';
      hintEl.style.color = '#34d399';
    } else {
      hintEl.innerText = '启发式发散探索 (高创造性)';
      hintEl.style.color = '#f59e0b';
    }
  };

  // 温度滑块与数值显示联动
  const tempSlider = document.getElementById('cfg-temperature');
  const tempVal = document.getElementById('cfg-temp-value');
  if (tempSlider && tempVal) {
    tempSlider.oninput = () => {
      tempSlider.value = Number(tempSlider.value).toFixed(2);
      tempVal.innerText = tempSlider.value;
      updateTempSemanticHint(tempSlider.value);
    };
  }

  // 探测在线模型按钮
  const btnFetchModels = document.getElementById('btn-fetch-models');
  if (btnFetchModels) {
    btnFetchModels.onclick = async () => {
      const api_base = (document.getElementById('cfg-api-base')?.value || '').trim();
      if (!api_base) {
        alert("请先填写接口基址 (API Base)");
        return;
      }
      btnFetchModels.disabled = true;
      btnFetchModels.innerText = '探测中...';
      const revision = settingsRevision;
      try {
        const res = await fetch('/api/fetch-models', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ api_base, ...keyUpdate() })
        });
        const data = await res.json();
        if (revision !== settingsRevision) return;
        if (data.ok && data.models && data.models.length > 0) {
          const curModel = selectedModel();
          const curVision = document.getElementById('cfg-vision-model-select')?.value ?? currentConfig.vision_model;
          populateModelOptions(currentActiveProvider, curModel, curVision, data.models);
          updateStatus(`探测成功，已拉取 ${data.models.length} 个在线模型`);
        } else {
          alert(`未能自动获取模型列表: ${data.error || '远端未开放 /v1/models 标准接口'}`);
        }
      } catch (err) {
        if (revision !== settingsRevision) return;
        alert(`探测请求异常: ${err.message}`);
      } finally {
        btnFetchModels.disabled = false;
        btnFetchModels.innerText = '探测在线模型';
      }
    };
  }

  // 密码显示/隐藏切换
  if (btnToggleKey && apiKeyInput) {
    btnToggleKey.onclick = () => {
      const isPassword = apiKeyInput.type === 'password';
      apiKeyInput.type = isPassword ? 'text' : 'password';
      btnToggleKey.innerText = isPassword ? '隐' : '显';
    };
  }

  // 连通性测试
  const btnTestConn = document.getElementById('btn-test-connection');
  if (btnTestConn && testStatusEl) {
    btnTestConn.onclick = async () => {
      const api_base = document.getElementById('cfg-api-base').value.trim();
      const model = selectedModel();
      if (!model) return alert('请填写主模型名称');
      const revision = settingsRevision;
      const temperature = parseFloat(tempSlider?.value || '0.3');

      if (!api_base) {
        alert("请输入接口基址 (API Base)");
        return;
      }

      btnTestConn.disabled = true;
      btnTestConn.innerHTML = '<span>探测中...</span>';
      testStatusEl.style.display = 'block';
      testStatusEl.style.background = 'rgba(99, 102, 241, 0.12)';
      testStatusEl.style.border = '1px solid rgba(99, 102, 241, 0.3)';
      testStatusEl.style.color = '#c7d2fe';
      testStatusEl.innerText = `正在向 ${api_base} 发送探测请求 (模型: ${model}, 采样温度: ${temperature})...`;

      try {
        const res = await fetch('/api/test-connection', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ api_base, ...keyUpdate(), model, temperature })
        });
        const data = await res.json();
        if (revision !== settingsRevision) return;
        if (data.ok) {
          testStatusEl.style.background = 'rgba(16, 185, 129, 0.12)';
          testStatusEl.style.border = '1px solid rgba(16, 185, 129, 0.4)';
          testStatusEl.style.color = '#34d399';
          testStatusEl.innerText = `${data.message} (实测采样温度: ${temperature})`;
        } else {
          testStatusEl.style.background = 'rgba(239, 68, 68, 0.12)';
          testStatusEl.style.border = '1px solid rgba(239, 68, 68, 0.4)';
          testStatusEl.style.color = '#f87171';
          testStatusEl.innerText = data.error;
        }
      } catch (err) {
        if (revision !== settingsRevision) return;
        testStatusEl.style.background = 'rgba(239, 68, 68, 0.12)';
        testStatusEl.style.border = '1px solid rgba(239, 68, 68, 0.4)';
        testStatusEl.style.color = '#f87171';
        testStatusEl.innerText = `请求异常: ${err.message}`;
      } finally {
        btnTestConn.disabled = false;
        btnTestConn.innerHTML = '<span>测试连接</span>';
      }
    };
  }

  // 打开设置弹窗
  let loadingSettings = false;
  const openSettingsHandler = async () => {
    // Don't let a failed initial read or an outdated tab overwrite saved settings
    // with hard-coded defaults. Re-open after a temporary outage to retry.
    if (loadingSettings || btnSaveSettings.disabled) return false;
    loadingSettings = true;
    const loaded = await loadConfig(true);
    loadingSettings = false;
    if (!loaded) return false;
    const apiBase = currentConfig.api_base;
    document.getElementById('cfg-api-base').value = apiBase;

    const matchedPKey = matchingProvider(apiBase);
    resetKeyInput();

    // 动态渲染专属模型
    const model = currentConfig.model || 'gemini-3.8-flash-high';
    const vision = currentConfig.vision_model || '';
    populateModelOptions(matchedPKey, model, vision);

    // 渲染温度与语义提示
    if (tempSlider && tempVal) {
      const t = currentConfig.temperature !== undefined ? currentConfig.temperature : 0.3;
      tempSlider.value = t;
      tempVal.innerText = t;
      updateTempSemanticHint(t);
    }

    invalidateProbeResults();

    updatePresetButtonsState(apiBase);
    settingsModal.style.display = 'flex';
    return true;
  };

  const btnOpenSettings = document.getElementById('btn-open-settings');
  if (btnOpenSettings) btnOpenSettings.onclick = openSettingsHandler;

  const btnStatusPill = document.getElementById('btn-status-pill');
  if (btnStatusPill) btnStatusPill.onclick = openSettingsHandler;

  function closeSettings() {
    invalidateProbeResults();
    resetKeyInput();
    settingsModal.style.display = 'none';
  }
  document.getElementById('btn-close-settings').onclick = closeSettings;
  document.getElementById('btn-cancel-settings').onclick = closeSettings;

  const btnSaveSettings = document.getElementById('btn-save-settings');
  btnSaveSettings.onclick = async () => {
    const api_base = document.getElementById('cfg-api-base').value.trim();
    const model = selectedModel();
    if (!model) return alert('请填写主模型名称');
    if (!api_base) return alert('请填写接口基址');
    const vision_model = (document.getElementById('cfg-vision-model-select')?.value || '').trim();
    const temperature = parseFloat(tempSlider?.value || '0.3');
    const payload = { api_base, model, vision_model, temperature, ...keyUpdate() };
    const revision = settingsRevision;
    btnSaveSettings.disabled = true;

    try {
      const res = await fetch('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const d = await res.json();
      if (d.ok) {
        currentConfig = d.config;
        updateStatus(formatModelStatusText(currentConfig));
        const inquiryModelEl = document.getElementById('inquiry-model-name');
        if (inquiryModelEl) inquiryModelEl.innerText = currentConfig.model;
        if (selectedNodeId) updateContextInspector();
        if (revision === settingsRevision) closeSettings();
        else refreshKeyStatus();
      } else {
        throw new Error(d.error || '配置未生效');
      }
    } catch (e) {
      alert("保存失败: " + e.message);
    } finally {
      btnSaveSettings.disabled = false;
    }
  };

  document.querySelectorAll('.drawer-tab').forEach(el => {
    el.onclick = () => openDrawer(el.dataset.tab);
  });

  document.getElementById('btn-close-drawer').onclick = () => {
    closeDrawer();
  };

  // 缩放控制按钮
  const zoomInBtn = document.getElementById('btn-zoom-in');
  if (zoomInBtn) {
    zoomInBtn.onclick = () => {
      zoom = Math.min(zoom * 1.15, 2.5);
      world.style.transform = `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`;
      updateZoomIndicator();
      renderEdges();
    };
  }

  const zoomOutBtn = document.getElementById('btn-zoom-out');
  if (zoomOutBtn) {
    zoomOutBtn.onclick = () => {
      zoom = Math.max(zoom / 1.15, 0.4);
      world.style.transform = `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`;
      updateZoomIndicator();
      renderEdges();
    };
  }

  const zoomFitBtn = document.getElementById('btn-zoom-fit');
  if (zoomFitBtn) {
    zoomFitBtn.onclick = () => fitView();
  }

  const zoomLayoutBtn = document.getElementById('btn-zoom-layout');
  if (zoomLayoutBtn) {
    zoomLayoutBtn.onclick = () => applySugiyamaLayout(true);
  }

  // 概念追问与邻域研读弹窗控制
  const btnCloseInquiry = document.getElementById('btn-close-inquiry');
  if (btnCloseInquiry) btnCloseInquiry.onclick = () => {
    inquiryModal.style.display = 'none';
    neighborhoodActiveContext = null;
    const banner = document.getElementById('inquiry-neighborhood-banner');
    if (banner) banner.style.display = 'none';
  };
  const btnCancelInquiry = document.getElementById('btn-cancel-inquiry');
  if (btnCancelInquiry) btnCancelInquiry.onclick = () => {
    inquiryModal.style.display = 'none';
    neighborhoodActiveContext = null;
    const banner = document.getElementById('inquiry-neighborhood-banner');
    if (banner) banner.style.display = 'none';
  };
  const btnSubmitInquiry = document.getElementById('btn-submit-inquiry');
  if (btnSubmitInquiry) btnSubmitInquiry.onclick = () => { submitConceptInquiry(); };

  // 顶栏与大纲中的邻域研读与AI骨架触发器
  const btnNeighborhoodProbe = document.getElementById('btn-neighborhood-probe');
  if (btnNeighborhoodProbe) {
    btnNeighborhoodProbe.onclick = () => {
      openNeighborhoodInquiry(currentPdfPageNum, null);
    };
  }
  const btnAiOutline = document.getElementById('btn-ai-outline');
  if (btnAiOutline) {
    btnAiOutline.onclick = () => {
      requestAiOutline(true);
    };
  }

  // 全屏卡片阅读弹窗控制
  const cardModal = document.getElementById('card-modal');
  const closeCardBtn = document.getElementById('btn-close-card-modal');
  if (closeCardBtn) {
    closeCardBtn.onclick = () => {
      cardModal.style.display = 'none';
    };
  }
  if (cardModal) {
    cardModal.addEventListener('click', (e) => {
      if (e.target === cardModal) cardModal.style.display = 'none';
    });
  }

  // 课题管理边栏交互控制
  const btnToggleSidebar = document.getElementById('btn-toggle-sidebar');
  const sessionBadge = document.getElementById('session-badge');
  const btnCloseSidebar = document.getElementById('btn-close-sidebar');
  const sidebarBackdrop = document.getElementById('sidebar-backdrop');
  const btnNewSession = document.getElementById('btn-new-session');

  if (btnToggleSidebar) btnToggleSidebar.onclick = () => toggleSidebar();
  if (sessionBadge) sessionBadge.onclick = () => toggleSidebar();
  if (btnCloseSidebar) btnCloseSidebar.onclick = () => closeSidebar();
  if (sidebarBackdrop) sidebarBackdrop.onclick = () => closeSidebar();
  if (btnNewSession) btnNewSession.onclick = () => handleCreateNewSession();

  // 全局快捷键与 Esc 键
  window.addEventListener('keydown', (e) => {
    // 全局 Ctrl+Z / Cmd+Z 撤销（非输入框内生效）
    if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z') && !e.shiftKey) {
      const activeEl = document.activeElement;
      if (!activeEl || (activeEl.tagName !== 'INPUT' && activeEl.tagName !== 'TEXTAREA' && !activeEl.isContentEditable)) {
        e.preventDefault();
        undoGraph();
        return;
      }
    }

    if ((e.ctrlKey || e.metaKey) && (e.key === 'b' || e.key === 'B')) {
      e.preventDefault();
      toggleSidebar();
    }
    if (e.altKey && (e.key === 'c' || e.key === 'C')) {
      e.preventDefault();
      openCodeModal();
    }
    if (e.key === 'Escape') {
      closePortPopover();
      if (unpluggingState) {
        unpluggingState = null;
        hideDisconnectingEdge();
        renderEdges();
      }
      if (connectingSourceId) {
        connectingSourceId = null;
        updateTempConnectingEdge();
      }
      const sidebar = document.getElementById('sidebar-sessions');
      if (sidebar && sidebar.classList.contains('open')) closeSidebar();
      if (cardModal && cardModal.style.display === 'flex') cardModal.style.display = 'none';
      if (inquiryModal && inquiryModal.style.display === 'flex') inquiryModal.style.display = 'none';
      if (settingsModal && settingsModal.style.display === 'flex') closeSettings();
      const codeModal = document.getElementById('code-modal');
      if (codeModal && codeModal.style.display === 'flex') closeCodeModal();
    }
  });
}

// 下游流入端口快速断线与依赖管理气泡
function showPortInPopover(targetId, clientX, clientY) {
  closePortPopover();

  const targetNode = graph.nodes.find(n => n.id === targetId);
  if (!targetNode) return;

  const incoming = (graph.edges || []).filter(e => e.target === targetId);
  const popover = document.createElement('div');
  popover.className = 'port-in-popover';
  popover.id = 'port-in-popover';

  if (incoming.length === 0) {
    popover.innerHTML = `
      <div class="port-in-popover-title">
        <span>流入上下文</span>
        <button class="popover-close-btn" style="background:none;border:none;color:#94a3b8;cursor:pointer;font-size:12px;">✕</button>
      </div>
      <div style="font-size: 11.5px; color: #94a3b8; padding: 4px 6px;">该节点暂无流入依赖。<br>可从上游节点右侧端口拖线接入。</div>
    `;
  } else {
    let itemsHtml = '';
    incoming.forEach(ed => {
      const srcNode = graph.nodes.find(n => n.id === ed.source);
      const srcTitle = srcNode ? (srcNode.title || srcNode.id) : ed.source;
      itemsHtml += `
        <div class="port-in-popover-item" data-edge-id="${escapeHtml(ed.id)}">
          <span style="font-size: 11.5px; color: #cbd5e1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 170px;" title="${escapeHtml(srcTitle)}">
            ${escapeHtml(srcTitle)}
          </span>
          <button class="btn-cut" data-edge-id="${escapeHtml(ed.id)}">剪断</button>
        </div>
      `;
    });

    const cutAllBtn = incoming.length > 1 ? `
      <div style="margin-top: 6px; padding-top: 6px; border-top: 1px solid rgba(255,255,255,0.08); text-align: right;">
        <button id="btn-popover-cut-all" style="background: rgba(244,63,94,0.15); border: 1px solid rgba(244,63,94,0.4); color: #f43f5e; font-size: 11px; padding: 3px 8px; border-radius: 4px; cursor: pointer;">✕ 剪断全部流入依赖</button>
      </div>
    ` : '';

    popover.innerHTML = `
      <div class="port-in-popover-title">
        <span>流入依赖 (${incoming.length} 条)</span>
        <button class="popover-close-btn" style="background:none;border:none;color:#94a3b8;cursor:pointer;font-size:12px;">✕</button>
      </div>
      <div class="port-in-popover-list">
        ${itemsHtml}
      </div>
      ${cutAllBtn}
    `;
  }

  document.body.appendChild(popover);

  // 计算自适应居中或对齐位置
  const rect = popover.getBoundingClientRect();
  let left = clientX - rect.width - 14;
  let top = clientY - rect.height / 2;
  if (left < 10) left = clientX + 20;
  if (top < 10) top = 10;
  if (top + rect.height > window.innerHeight - 10) top = window.innerHeight - rect.height - 10;

  popover.style.left = `${left}px`;
  popover.style.top = `${top}px`;

  // 绑定关闭与剪切操作
  popover.querySelector('.popover-close-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    closePortPopover();
  });

  popover.querySelectorAll('.btn-cut, .port-in-popover-item').forEach(el => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      const edgeId = el.dataset.edgeId;
      if (edgeId) {
        const ed = (graph.edges || []).find(x => x.id === edgeId);
        const sNode = ed ? graph.nodes.find(n => n.id === ed.source) : null;
        const sTitle = sNode ? (sNode.title || sNode.id) : '上游';
        pushGraphHistory();
        deleteEdge(edgeId);
        closePortPopover();
        showToastNotification(`已剪断与【${escapeHtml(sTitle)}】的依赖连线`, () => undoGraph());
      }
    });
  });

  const btnCutAll = popover.querySelector('#btn-popover-cut-all');
  if (btnCutAll) {
    btnCutAll.addEventListener('click', (e) => {
      e.stopPropagation();
      pushGraphHistory();
      const edgesToDelete = incoming.map(ed => ed.id);
      deleteEdges(new Set(edgesToDelete));
      closePortPopover();
      showToastNotification(`已剪断该节点的全部 ${edgesToDelete.length} 条流入依赖`, () => undoGraph());
    });
  }
}

function closePortPopover() {
  const p = document.getElementById('port-in-popover');
  if (p) p.remove();
}

function openCodeModal() {
  const modal = document.getElementById('code-modal');
  if (!modal) return;
  const titleInput = document.getElementById('code-modal-title');
  const citationInput = document.getElementById('code-modal-citation');
  const contentInput = document.getElementById('code-modal-content');
  const targetSelect = document.getElementById('code-modal-target-node');
  
  if (titleInput) titleInput.value = '';
  if (citationInput) citationInput.value = '';
  if (contentInput) contentInput.value = '';

  if (targetSelect) {
    targetSelect.innerHTML = '<option value="">(暂不连线，作为独立公理实证卡片入图)</option>';
    graph.nodes.forEach(n => {
      if (n.kind === 'question' || n.kind === 'conclusion') {
        const opt = document.createElement('option');
        opt.value = n.id;
        opt.innerText = n.title || n.question || n.id;
        if (n.id === selectedNodeId) opt.selected = true;
        targetSelect.appendChild(opt);
      }
    });
  }

  // 尝试自动读取系统剪贴板
  if (navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
    navigator.clipboard.readText().then(clipText => {
      if (clipText && clipText.trim() && contentInput && !contentInput.value) {
        contentInput.value = clipText.trim();
        autoDetectCodeMeta(clipText.trim());
      }
    }).catch(() => {});
  }

  modal.style.display = 'flex';
  setTimeout(() => {
    if (contentInput && contentInput.value) {
      if (titleInput) titleInput.focus();
    } else if (contentInput) {
      contentInput.focus();
    }
  }, 60);
}

function closeCodeModal() {
  const modal = document.getElementById('code-modal');
  if (modal) modal.style.display = 'none';
}

function autoDetectCodeMeta(text) {
  const titleInput = document.getElementById('code-modal-title');
  const citationInput = document.getElementById('code-modal-citation');
  const langSelect = document.getElementById('code-modal-lang');

  if (/void\s+eval\b|fork\(\)|sigprocmask|setpgid/i.test(text)) {
    if (titleInput && !titleInput.value) titleInput.value = 'CS:APP eval() 进程组与信号掩码实现';
    if (citationInput && !citationInput.value) citationInput.value = 'CS:APP3e 第 8.5.6 节 p.534 (csapp/eval.c)';
    if (langSelect) langSelect.value = 'c';
  } else if (/%rax|movq|pushq|callq|\$0x/i.test(text)) {
    if (titleInput && !titleInput.value) titleInput.value = 'x86-64 汇编指令流片段';
    if (langSelect) langSelect.value = 'assembly';
  } else if (/def\s+\w+\(|import\s+\w+/i.test(text)) {
    if (titleInput && !titleInput.value) titleInput.value = 'Python 算法实现片段';
    if (langSelect) langSelect.value = 'python';
  }
}

// 初始化划词快捷工具栏 (划线复制、追问概念、存为实证)
function initSelectionToolbar() {
  const toolbar = document.getElementById('selection-toolbar');
  const btnCopy = document.getElementById('sel-btn-copy');
  const btnInquiry = document.getElementById('sel-btn-inquiry');
  const btnMaterial = document.getElementById('sel-btn-material');
  if (!toolbar || !btnCopy) return;

  let currentSelectionText = '';
  let currentSelectionNodeId = null;

  function handleSelection() {
    const selection = window.getSelection();
    const text = selection ? selection.toString().trim() : '';

    if (!text || text.length === 0) {
      toolbar.style.display = 'none';
      return;
    }

    // 确定选区元素范围
    const anchorNode = selection.anchorNode;
    const containerEl = anchorNode ? (anchorNode.nodeType === 1 ? anchorNode : anchorNode.parentElement) : null;
    if (!containerEl) {
      toolbar.style.display = 'none';
      return;
    }

    // 仅在全屏学术阅读模态框、审查器面板与文献抽屉中激活划词快捷菜单
    const validContainer = containerEl.closest('.card-modal-body, #inspector-content, #paper-content');
    if (!validContainer) {
      toolbar.style.display = 'none';
      return;
    }

    const nodeCard = containerEl.closest('.node');
    const cardModal = containerEl.closest('#card-modal');
    if (nodeCard) {
      currentSelectionNodeId = nodeCard.dataset.id;
    } else if (cardModal) {
      const idEl = document.getElementById('modal-card-id');
      currentSelectionNodeId = idEl ? idEl.innerText.replace('#', '') : selectedNodeId;
    } else {
      currentSelectionNodeId = selectedNodeId;
    }

    currentSelectionText = text;

    try {
      const range = selection.getRangeAt(0);
      const rect = range.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        toolbar.style.display = 'none';
        return;
      }

      const posX = Math.max(100, Math.min(window.innerWidth - 100, rect.left + rect.width / 2));
      let posY = rect.top;

      toolbar.style.display = 'flex';
      toolbar.style.left = `${posX}px`;
      toolbar.style.top = `${posY}px`;

      btnCopy.innerText = '复制';
      btnCopy.classList.remove('copied');
    } catch (e) {
      toolbar.style.display = 'none';
    }
  }

  // 监听划词事件（mouseup 与 keyup）
  document.addEventListener('mouseup', (e) => {
    if (toolbar.contains(e.target)) return;
    setTimeout(handleSelection, 50);
  });

  document.addEventListener('keyup', (e) => {
    if (e.key === 'Shift' || e.key.startsWith('Arrow')) {
      setTimeout(handleSelection, 50);
    }
  });

  // 复制按钮点击 (优先 Clipboard API，失败自动降级到 execCommand)
  btnCopy.onclick = async (e) => {
    e.stopPropagation();
    let copied = false;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(currentSelectionText);
        copied = true;
      }
    } catch (err) {
      console.warn("Clipboard API 降级:", err);
    }

    if (!copied) {
      try {
        const ta = document.createElement('textarea');
        ta.value = currentSelectionText;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        copied = document.execCommand('copy');
        document.body.removeChild(ta);
      } catch (err2) {
        console.error("execCommand 复制异常:", err2);
      }
    }

    btnCopy.innerText = '已复制';
    btnCopy.classList.add('copied');
    updateStatus(`已划线复制 ${currentSelectionText.length} 字到剪贴板`);
    setTimeout(() => {
      toolbar.style.display = 'none';
    }, 900);
  };

  // 深入追问此概念
  btnInquiry.onclick = (e) => {
    e.stopPropagation();
    toolbar.style.display = 'none';
    const cardModal = document.getElementById('card-modal');
    if (cardModal) cardModal.style.display = 'none';

    const node = graph.nodes.find(n => n.id === currentSelectionNodeId) || graph.nodes.find(n => n.id === selectedNodeId);
    if (node) {
      selectNode(node.id);
      openConceptInquiryModal(node, currentSelectionText);
    } else {
      alert("请先选择一个上游课题节点！");
    }
  };

  // 存为文献实证节点
  btnMaterial.onclick = (e) => {
    e.stopPropagation();
    toolbar.style.display = 'none';
    const sourceNode = graph.nodes.find(n => n.id === currentSelectionNodeId) || graph.nodes.find(n => n.id === selectedNodeId);
    
    const newId = `n_mat_${Date.now()}`;
    const posX = sourceNode ? sourceNode.x + 400 : 200;
    const posY = sourceNode ? sourceNode.y + 60 : 200;

    const newMat = {
      id: newId,
      kind: 'material',
      title: currentSelectionText.slice(0, 14) + (currentSelectionText.length > 14 ? '...' : ''),
      excerpt: currentSelectionText,
      citation: sourceNode ? `提取自 #${sourceNode.id} (${sourceNode.title || ''})` : '用户摘录实证',
      x: posX,
      y: posY
    };

    if (!appendGraphNode(newMat, sourceNode && {
      id: `e_${newId}_${sourceNode.id}`, source: newId, target: sourceNode.id, kind: 'dashed'
    })) return;

    saveGraph();
    renderNodes();
    requestAnimationFrame(() => renderEdges());
    selectNode(newId);
    updateStatus(`已将划选文本存为新文献实证 #${newId}`);
  };

  // 点击空白或滚动时隐藏
  window.addEventListener('mousedown', (e) => {
    if (!toolbar.contains(e.target)) {
      toolbar.style.display = 'none';
    }
  });

  window.addEventListener('scroll', () => {
    toolbar.style.display = 'none';
  }, true);

  // 快捷键 E (存为实证) 与 Q (追问概念)
  document.addEventListener('keydown', (e) => {
    const activeEl = document.activeElement;
    if (activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.isContentEditable)) {
      return;
    }

    if (toolbar.style.display === 'flex' && currentSelectionText) {
      if (e.key === 'e' || e.key === 'E') {
        e.preventDefault();
        btnMaterial.click();
      } else if (e.key === 'q' || e.key === 'Q') {
        e.preventDefault();
        btnInquiry.click();
      }
    }
  });
}

// 打开单卡片沉浸式全屏学术阅读
function openCardFullscreen(node) {
  const modal = document.getElementById('card-modal');
  if (!modal) return;

  const kindNames = {
    material: '文献实证',
    question: '探索课题',
    conclusion: '综合结论',
    source_code: '源码实证',
    hardware_probe: '硬件探针',
    tracer: '微观沙盒'
  };

  const badgeEl = document.getElementById('modal-card-badge');
  badgeEl.className = `node-badge badge-${node.kind}`;
  badgeEl.innerText = kindNames[node.kind] || node.kind;

  document.getElementById('modal-card-title').innerText = node.title || '学术节点详情';
  document.getElementById('modal-card-id').innerText = `#${node.id}`;

  const bodyEl = document.getElementById('modal-card-body');
  if (node.kind === 'material') {
    bodyEl.innerHTML = `
      <blockquote style="font-size: 15px; line-height: 1.8; color: #a7f3d0; border-left: 4px solid #34d399; padding-left: 14px; background: rgba(16, 185, 129, 0.08); border-radius: 0 8px 8px 0;">
        ${renderMarkdown(node.excerpt ?? node.content ?? '')}
      </blockquote>
      ${node.citation ? `<div class="citation-chip" style="margin-top: 16px; font-size: 12.5px; padding: 4px 12px;">证据出处: ${escapeHtml(node.citation)}</div>` : ''}
    `;
  } else if (node.kind === 'source_code') {
    bodyEl.innerHTML = `
      <div class="code-block-wrapper" style="margin-top: 0;">
        <div class="code-block-header">
          <span class="code-lang-tag">${escapeHtml((node.language || 'c').toUpperCase())}</span>
          <button class="code-copy-btn" type="button" data-copy-snippet>复制代码片段</button>
        </div>
        <pre class="code-pre" style="max-height: 480px; font-size: 13px;">${highlightCode(node.code || node.content || '', node.language || 'c')}</pre>
      </div>
      ${node.citation ? `<div class="citation-chip" style="margin-top: 16px; font-size: 12.5px; padding: 4px 12px;">源码出处: ${escapeHtml(node.citation)}</div>` : ''}
    `;
  } else if (node.kind === 'hardware_probe') {
    bodyEl.innerHTML = `
      ${node.location ? `<div class="probe-loc-badge" style="font-size: 13px; padding: 4px 10px; margin-bottom: 14px;">断点源码位置: ${escapeHtml(node.location)}</div>` : ''}
      <div style="margin-bottom: 14px;">
        <div class="probe-grid-label" style="font-size: 12px; margin-bottom: 6px;">16 个通用寄存器物理状态 (x86-64)</div>
        <div class="reg-grid" style="grid-template-columns: repeat(4, 1fr); padding: 10px; gap: 8px;">
          ${renderRegistersHtml(node.registers)}
        </div>
      </div>
      ${node.disassembly ? `
        <div style="margin-bottom: 14px;">
          <div class="probe-grid-label" style="font-size: 12px; margin-bottom: 6px;">反汇编指令流 ($pc)</div>
          <div class="disasm-box" style="max-height: 220px; font-size: 12px;">${formatDisassemblyHtml(node.disassembly)}</div>
        </div>
      ` : ''}
      ${node.stack ? `
        <div style="margin-bottom: 14px;">
          <div class="probe-grid-label" style="font-size: 12px; margin-bottom: 6px;">栈顶物理内存 Dump ($rsp)</div>
          <pre class="code-pre" style="max-height: 180px; font-size: 11.5px; background: rgba(0,0,0,0.3); border-radius: 4px; padding: 8px;">${escapeHtml(String(node.stack).replace(/\\r\\n|\\n|\\r/g, '\n'))}</pre>
        </div>
      ` : ''}
      ${node.notes ? `<div style="font-size: 12.5px; color: #94a3b8; font-style: italic; margin-top: 10px;">调试断点备注: ${escapeHtml(node.notes)}</div>` : ''}
    `;
  } else if (node.kind === 'tracer') {
    bodyEl.innerHTML = `<div class="tracer-fullscreen-host" id="modal-tracer-host"></div>`;
    const host = document.getElementById('modal-tracer-host');
    const tracerName = node.tracer || 'socket_lifecycle';
    import(`/tracers/${tracerName}.js?t=${Date.now()}`)
      .then(mod => {
        if (mod && typeof mod.mountTracer === 'function') {
          mod.mountTracer(host, node.params || {});
        }
      })
      .catch(err => {
        host.innerHTML = `<div style="padding: 12px; color: #ef4444; font-size: 12px;">沙盒模块加载失败: ${escapeHtml(err.message)}</div>`;
      });
  } else {
    bodyEl.innerHTML = `
      <div style="background: rgba(99, 102, 241, 0.08); border-left: 4px solid #6366f1; border-radius: 0 8px 8px 0; padding: 14px 18px; margin-bottom: 20px;">
        <div style="font-size: 11px; font-weight: 600; color: #a5b4fc; text-transform: uppercase; margin-bottom: 6px;">探索课题 / 问题假设 (Question)</div>
        <div style="font-size: 15px; font-weight: 600; color: var(--text-primary); line-height: 1.55;">${renderMarkdown(node.question || '')}</div>
      </div>
      <div style="font-size: 11px; font-weight: 600; color: #94a3b8; text-transform: uppercase; margin-bottom: 10px; display: flex; justify-content: space-between; align-items: center;">
        <span>大模型严密推演与学术论证 (Response)</span>
        ${node.status === 'done' ? '<span style="color: #34d399;">● 推演已完成</span>' : '<span style="color: #f59e0b;">● 待生成</span>'}
      </div>
      <div class="markdown-body" style="font-size: 13.5px; line-height: 1.75;">
        ${node.response ? renderMarkdown(node.response) : '<p style="color: #64748b; font-style: italic;">(该节点暂未生成解答，可在右侧审查器中调用 Gemini 3.8 进行推演)</p>'}
      </div>
    `;
  }

  bodyEl.querySelector('[data-copy-snippet]')?.addEventListener('click', event => {
    window.copySnippetText(node.id, event);
  });

  // 拓扑因果关系追踪
  const incomingEdges = graph.edges.filter(e => e.target === node.id);
  const outgoingEdges = graph.edges.filter(e => e.source === node.id);
  const topoEl = document.getElementById('modal-card-topology');
  topoEl.innerHTML = `
    <span><strong>连入上游依赖:</strong> ${incomingEdges.length > 0 ? incomingEdges.map(e => `<code>#${e.source}</code>`).join('、') : '<span style="color:#64748b">无 (图根节点)</span>'}</span>
    <span><strong>流向下游节点:</strong> ${outgoingEdges.length > 0 ? outgoingEdges.map(e => `<code>#${e.target}</code>`).join('、') : '<span style="color:#64748b">无 (图叶节点)</span>'}</span>
  `;

  // 复制卡片全文
  document.getElementById('modal-btn-copy').onclick = () => {
    const fullText = `# ${node.title || node.id}\n\n` +
      (node.question ? `**课题问题**: ${node.question}\n\n` : '') +
      (node.excerpt ? `> ${node.excerpt}\n\n出处: ${node.citation || ''}\n\n` : '') +
      (node.code ? `\`\`\`${node.language || 'c'}\n${node.code}\n\`\`\`\n\n出处: ${node.citation || ''}\n\n` : '') +
      (node.disassembly ? `### 反汇编\n\`\`\`assembly\n${node.disassembly}\n\`\`\`\n\n` : '') +
      (node.response ? `### 推演结论\n\n${node.response}` : '');
    navigator.clipboard.writeText(fullText);
    alert("已将卡片 Markdown 全文复制到剪贴板！");
  };

  modal.style.display = 'flex';
}

// Sugiyama 拓扑自动分层排布
let layoutFrame = 0;
function applySugiyamaLayout(autoFit = true) {
  if (!graph.nodes.length) {
    updateStatus("当前画布无节点可整理");
    return;
  }
  const domHeightsMap = Object.create(null);
  const domWidthsMap = Object.create(null);
  for (const [id, el] of nodeElements) {
    domHeightsMap[id] = el.offsetHeight;
    domWidthsMap[id] = el.offsetWidth;
  }

  let positions;
  try {
    ({ positions } = calculateSugiyamaLayout(graph.nodes, graph.edges, {
      hGap: 140, vGap: 38, domHeightsMap, domWidthsMap
    }));
  } catch (error) {
    showDagError(error);
    return;
  }
  cancelAnimationFrame(layoutFrame);
  const layoutGraph = graph;
  updateStatus('正在整理图谱…');
  graph.nodes.forEach(n => {
    const pos = positions[n.id];
    n.x = pos.x;
    n.y = pos.y;
    const el = nodeElements.get(n.id);
    if (el) {
      el.classList.add('smooth-moving');
      el.style.left = `${n.x}px`;
      el.style.top = `${n.y}px`;
    }
  });
  saveGraph();

  const startAnimTime = performance.now();
  function animateEdges() {
    if (graph !== layoutGraph) return;
    updateConnectedEdges();
    if (performance.now() - startAnimTime < 380) {
      layoutFrame = requestAnimationFrame(animateEdges);
    } else {
      for (const el of nodeElements.values()) el.classList.remove('smooth-moving');
      if (autoFit) fitView();
      updateStatus("拓扑已自动规整为因果分层网络");
    }
  }
  layoutFrame = requestAnimationFrame(animateEdges);
}

// 自动全景居中适配视口（防右侧抽屉遮挡）
function fitView() {
  if (!graph.nodes || graph.nodes.length === 0) return;
  const isDrawerOpen = drawer.classList.contains('open');
  const drawerW = isDrawerOpen ? drawer.offsetWidth : 0;
  const availW = window.innerWidth - drawerW - 60;
  const availH = window.innerHeight - 54 - 60;

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  graph.nodes.forEach(n => {
    minX = Math.min(minX, n.x);
    minY = Math.min(minY, n.y);
    const el = nodeElements.get(n.id);
    maxX = Math.max(maxX, n.x + (el?.offsetWidth || n.width || 360));
    maxY = Math.max(maxY, n.y + (el?.offsetHeight || 240));
  });

  const graphW = Math.max(100, maxX - minX);
  const graphH = Math.max(100, maxY - minY);

  const scaleX = availW / graphW;
  const scaleY = availH / graphH;
  zoom = Math.min(Math.max(Math.min(scaleX, scaleY), 0.45), 1.0);

  pan.x = 30 - minX * zoom + Math.max(0, (availW - graphW * zoom) / 2);
  pan.y = 20 - minY * zoom + Math.max(0, (availH - graphH * zoom) / 2);

  world.style.transform = `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`;
  updateZoomIndicator();
  renderEdges();
}

function updateZoomIndicator() {
  const el = document.getElementById('zoom-indicator');
  if (el) el.innerText = `${Math.round(zoom * 100)}%`;
}

function deleteNode(id) {
  if (confirm(`确定删除节点 #${id} 吗？`)) {
    graphHistory.length = 0;
    graph.nodes = graph.nodes.filter(n => n.id !== id);
    graph.edges = graph.edges.filter(e => e.source !== id && e.target !== id);
    if (selectedNodeId === id) {
      selectedNodeId = null;
      updateContextInspector();
    }
    saveGraph();
    renderNodes();
    requestAnimationFrame(() => renderEdges());
  }
}

function deleteEdge(id) {
  deleteEdges(new Set([id]));
}

function deleteEdges(ids) {
  graph.edges = graph.edges.filter(e => !ids.has(e.id));
  saveGraph();
  renderEdges();
  if (selectedNodeId) updateContextInspector();
  updateStatus('已删除连线并更新上下文');
}

function updateStatus(text) {
  // 实时更新顶部导航栏双模型调度胶囊状态
  const reasoningEl = document.getElementById('status-reasoning-name');
  if (reasoningEl && currentConfig.model) {
    const raw = currentConfig.model;
    const shortName = raw.includes('/') ? raw.split('/').pop() : raw;
    reasoningEl.innerText = shortName;
  }
  const visionEl = document.getElementById('status-vision-name');
  if (visionEl) {
    const raw = currentConfig.vision_model || '自动路由';
    const shortName = raw.includes('/') ? raw.split('/').pop() : raw;
    visionEl.innerText = shortName;
  }

  const el = document.getElementById('status-text');
  if (el) el.innerText = text;
}

/**
 * 轻量零构建原生语法高亮器
 * 覆盖 C/C++, x86-64 汇编, Python, Bash, JSON
 */
function highlightCode(code, lang = 'c') {
  if (!code) return '';
  const safeLang = (lang || 'c').toLowerCase().trim();
  let str = escapeHtml(code);

  if (safeLang === 'c' || safeLang === 'cpp' || safeLang === 'c++') {
    const comments = [];
    str = str.replace(/(\/\*[\s\S]*?\*\/|\/\/[^\n]*)/g, (m) => {
      const id = `___COMM${comments.length}___`;
      comments.push(`<span class="tok-comm">${m}</span>`);
      return id;
    });

    const strings = [];
    str = str.replace(/("(\\"|[^"])*?"|'(\\'|[^'])*?')/g, (m) => {
      const id = `___STR${strings.length}___`;
      strings.push(`<span class="tok-str">${m}</span>`);
      return id;
    });

    str = str.replace(/(#\s*(?:include|define|undef|ifdef|ifndef|if|else|elif|endif|pragma)[^\n]*)/g, '<span class="tok-macro">$1</span>');

    const keywords = /\b(return|if|else|switch|case|default|while|do|for|break|continue|goto|sizeof)\b/g;
    str = str.replace(keywords, '<span class="tok-kw">$1</span>');

    const types = /\b(int|char|void|pid_t|sigset_t|size_t|ssize_t|bool|float|double|long|short|unsigned|signed|struct|union|enum|typedef|const|static|volatile|auto|register|uint8_t|uint16_t|uint32_t|uint64_t|int8_t|int16_t|int32_t|int64_t)\b/g;
    str = str.replace(types, '<span class="tok-type">$1</span>');

    const sysCalls = /\b(sigprocmask|Sigprocmask|sigemptyset|sigfillset|sigaddset|sigdelset|sigismember|fork|Fork|execve|Execve|waitpid|Waitpid|kill|Kill|setpgid|Setpgid|signal|Signal|pause|sleep|alarm|printf|fprintf|sprintf|malloc|free|exit)\b/g;
    str = str.replace(sysCalls, '<span class="tok-fn">$1</span>');

    str = str.replace(/\b(0x[0-9a-fA-F]+|\d+)\b/g, '<span class="tok-num">$1</span>');

    strings.forEach((s, i) => { str = str.replace(`___STR${i}___`, s); });
    comments.forEach((c, i) => { str = str.replace(`___COMM${i}___`, c); });
    return str;
  } else if (safeLang === 'assembly' || safeLang === 'asm' || safeLang === 'x86' || safeLang === 'x86_64') {
    str = str.replace(/\b(movq|movl|movw|movb|pushq|popq|callq|call|retq|ret|jmp|je|jne|js|jns|jg|jge|jl|jle|ja|jae|jb|jbe|test|testq|testl|cmp|cmpq|cmpl|addq|addl|subq|subl|leaq|leal|xorq|xorl|andq|andl|orq|orl|nop|syscall|int)\b/gi, '<span class="tok-kw">$1</span>');
    str = str.replace(/(%[a-z0-9]+)/gi, '<span class="tok-reg">$1</span>');
    str = str.replace(/(\$(?:0x[0-9a-fA-F]+|\d+))/g, '<span class="tok-num">$1</span>');
    str = str.replace(/(#[^\n]*|\/\/[^\n]*)/g, '<span class="tok-comm">$1</span>');
    return str;
  } else if (safeLang === 'python' || safeLang === 'py') {
    str = str.replace(/(#[^\n]*)/g, '<span class="tok-comm">$1</span>');
    str = str.replace(/("(\\"|[^"])*?"|'(\\'|[^'])*?')/g, '<span class="tok-str">$1</span>');
    str = str.replace(/\b(def|class|import|from|return|if|elif|else|while|for|in|try|except|finally|with|as|pass|break|continue|lambda|yield|async|await|None|True|False|is|not|and|or)\b/g, '<span class="tok-kw">$1</span>');
    str = str.replace(/\b(0x[0-9a-fA-F]+|\d+)\b/g, '<span class="tok-num">$1</span>');
    return str;
  } else if (safeLang === 'bash' || safeLang === 'sh' || safeLang === 'shell') {
    str = str.replace(/(#[^\n]*)/g, '<span class="tok-comm">$1</span>');
    str = str.replace(/("(\\"|[^"])*?"|'(\\'|[^'])*?')/g, '<span class="tok-str">$1</span>');
    str = str.replace(/\b(echo|cd|ls|export|source|if|then|fi|elif|else|for|in|do|done|while|case|esac|exit|set|shift)\b/g, '<span class="tok-kw">$1</span>');
    return str;
  }

  return str;
}

document.addEventListener('click', async event => {
  const btn = event.target.closest('button[data-copy-markdown]');
  if (!btn) return;
  const stash = btn.closest('.code-block-wrapper')?.querySelector('.raw-code-stash');
  if (!stash) return;
  try {
    await navigator.clipboard.writeText(stash.textContent);
    btn.textContent = '已复制';
    btn.style.color = '#34d399';
    setTimeout(() => {
      btn.textContent = '复制';
      btn.style.color = '';
    }, 1500);
  } catch {
    alert("复制失败，请手动选择复制。");
  }
});

window.copySnippetText = function(nodeId, event) {
  if (event) event.stopPropagation();
  const node = graph.nodes.find(n => n.id === nodeId);
  if (!node) return;
  const text = node.code || node.content || '';
  navigator.clipboard.writeText(text).then(() => {
    updateStatus("已复制源码片段至剪贴板！");
  }).catch(() => {
    alert("复制失败，请手动选择复制。");
  });
};

window.toggleCodeWrap = function(btn, nodeId, event) {
  if (event) event.stopPropagation();
  const node = graph.nodes.find(n => n.id === nodeId);
  if (!node) return;
  node.isWrap = !node.isWrap;
  const card = nodeElements.get(nodeId);
  if (card) {
    const pre = card.querySelector('.code-pre');
    if (pre) {
      pre.classList.toggle('wrap-lines', !!node.isWrap);
    }
  }
  if (btn) {
    btn.classList.toggle('active', !!node.isWrap);
  }
  updateConnectedEdges(nodeId);
  saveGraph();
  updateStatus(node.isWrap ? "已开启源码自适应折行" : "已恢复源码单行代码流");
};

window.toggleDisasmWrap = function(btn, nodeId, event) {
  if (event) event.stopPropagation();
  const node = graph.nodes.find(n => n.id === nodeId);
  if (!node) return;
  node.isDisasmWrap = !node.isDisasmWrap;
  const card = nodeElements.get(nodeId);
  if (card) {
    const disasmBox = card.querySelector('.disasm-box');
    if (disasmBox) {
      disasmBox.classList.toggle('wrap-lines', !!node.isDisasmWrap);
    }
  }
  if (btn) {
    btn.classList.toggle('active', !!node.isDisasmWrap);
  }
  updateConnectedEdges(nodeId);
  saveGraph();
  updateStatus(node.isDisasmWrap ? "已开启反汇编自适应折行" : "已恢复反汇编单行指令流");
};

window.toggleNodeWidth = function(nodeId, event) {
  if (event) event.stopPropagation();
  const node = graph.nodes.find(n => n.id === nodeId);
  if (!node) return;
  const card = nodeElements.get(nodeId);
  if (!card) return;

  const defaultWidth = (node.kind === 'source_code' || node.kind === 'hardware_probe') ? 440 : 360;
  const expandedWidth = 580;

  const currentW = node.width || card.offsetWidth || defaultWidth;
  let newW = defaultWidth;
  if (currentW < 520) {
    newW = expandedWidth;
  } else {
    newW = defaultWidth;
  }

  node.width = newW;
  card.style.width = newW + 'px';
  updateConnectedEdges(node.id);
  saveGraph();
  updateStatus(newW > defaultWidth ? "已展开宽屏卡片模式 (580px)" : "已恢复紧凑卡片宽度");
};

function renderRegistersHtml(regs) {
  if (!regs) return '<div style="color: #64748b; font-size: 10px; grid-column: span 2;">(无寄存器数据)</div>';
  let entries = [];
  if (typeof regs === 'object' && !Array.isArray(regs)) {
    entries = Object.entries(regs);
  } else if (typeof regs === 'string') {
    const lines = regs.split(/\r?\n|\s{2,}/);
    lines.forEach(l => {
      const match = l.match(/([%a-zA-Z0-9_]+)[:=\s]+(0x[0-9a-fA-F]+|\d+)/);
      if (match) entries.push([match[1], match[2]]);
    });
  }
  if (entries.length === 0) {
    return `<div style="color: #94a3b8; font-size: 10px; grid-column: span 2;">${escapeHtml(String(regs))}</div>`;
  }
  return entries.slice(0, 16).map(([name, val]) => `
    <div class="reg-item">
      <span class="reg-name">${escapeHtml(name.replace(/^%/, ''))}</span>
      <span class="reg-val">${escapeHtml(String(val))}</span>
    </div>
  `).join('');
}

function formatDisassemblyHtml(disasm) {
  if (!disasm) return '';
  // 规范化换行：自适应兼容真实换行符 (\n) 与 JSON 序列化误转义的字面量 ("\\n")
  let text = String(disasm);
  text = text.replace(/\\r\\n|\\n|\\r/g, '\n');
  const lines = text.split(/\r?\n/);
  return lines.map(line => {
    const isTarget = line.includes('=>') || line.trim().startsWith('->');
    const safeLine = escapeHtml(line);
    if (isTarget) {
      return `<span class="disasm-active-line">${safeLine}</span>`;
    }
    return safeLine;
  }).join('\n');
}

function renderMarkdown(text) {
  return renderSafeMarkdown(text, highlightCode);
}

function escapeHtml(str) {
  if (!str) return '';
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

document.body.inert = true;
init().catch(error => {
  alert(`工作区载入失败，请检查服务和本地数据后刷新。\n${error.message}`);
}).finally(() => { document.body.inert = !workspace; });
