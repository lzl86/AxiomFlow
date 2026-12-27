import { documentDigest, findSourceDocument, matchesDocument, sourceVersions } from './document_sources.js';
import { PdfPages } from './pdf_pages.js';
import { markdownQuote, renderMarkdownAnnotations } from './markdown_annotations.js';
import { GraphSession, requestJson } from './workspace.js';
import { partitionContext, compilePrompt, excerptOrigin, excerptLabel } from './context_compiler.js';
import { calculateSugiyamaLayout } from './sugiyama_layout.js';
import { renderSafeMarkdown } from './markdown.js';
import { editSlice, isManual, isSlice, materialText, setTranscription, sliceImage, sliceLabel, withoutImageData } from './ocr.js';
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
  api_base: "http://127.0.0.1:8045/v1",
  configured_bases: [],
  model: "local-model",
  vision_model: "",
  temperature: 0.3
};

// An unavailable configuration must not silently use an unseen server endpoint.
function modelHeaders() {
  return { 'Content-Type': 'application/json', 'X-Config-Revision': currentConfig.revision || 'unknown' };
}

function formatModelStatusText(conf) {
  const model = conf.model || 'local-model';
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
let resizingNodeId = null;
let dragOffset = { x: 0, y: 0 };
let dragStartPos = { x: 0, y: 0 };
let isActuallyDragging = false;
let connectingSourceId = null;
let tempMousePos = { x: 0, y: 0 };
let unpluggingState = null; // 下游断线/拔除临时交互状态

// 撤销只恢复连线，保留之后修改的问题、答案和位置，也避免重复复制大图像。
const graphHistory = [];
const MAX_GRAPH_HISTORY = 30;

function pushGraphHistory(ids) {
  // Only record touched edges. Later follow-ups and source cards append their
  // own links, and undoing a manual edit must leave those links in place.
  const before = new Map();
  graph.edges.forEach((edge, index) => {
    if (ids.has(edge.id)) before.set(index, structuredClone(edge));
  });
  graphHistory.push({ sessionId: currentSessionId, ids, before });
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
    const retained = graph.edges.filter(edge => !snapshot.ids.has(edge.id));
    let next = 0;
    // Edge order determines the order of evidence in the generated prompt.
    const edges = Array.from({ length: retained.length + snapshot.before.size },
      (_, i) => snapshot.before.get(i) ?? retained[next++]);
    buildDag(graph.nodes, edges);
    graph.edges = edges;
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
  let targetId = sessions.activeId;
  const unavailable = sessionsList.find(s => s.id === targetId)?.unavailable;
  if (unavailable) {
    const fallback = sessionsList.find(s => !s.unavailable);
    if (!fallback) throw new Error('课题文件暂时均不可读，请检查课题目录或新建课题。');
    await requestJson('/api/sessions/switch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: fallback.id })
    });
    targetId = fallback.id;
  }
  activateWorkspace(await GraphSession.open(targetId, acceptWorkspaceUpdate));
  if (unavailable) showToastNotification('原课题暂时无法载入，已保留文件并打开另一个可读课题。');
  renderNodes();
  requestAnimationFrame(() => {
    if (graph.nodes.length > 1) fitView();
    else renderEdges();
  });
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
  inquiryModal.close();
  zoomRatio = 1;
  lastSavedPdfScrollTop = null;
  selectedNodeId = null;
  workspace = next;
  setSaveState("ready");
  graph = next.graph;
  currentSessionId = next.id;
  updateCurrentSessionBadge();
  renderSessionsList();
  updateContextInspector();
}

function acceptWorkspaceUpdate(session, { invalidated = false } = {}) {
  if (session !== workspace) return;
  closePortPopover();
  const oldIds = new Set(graph.nodes.map(n => n.id));
  const previousDoc = graph.activeDoc?.url;
  graph = session.graph;
  // Snapshots containing old server responses cannot safely be replayed.
  if (!invalidated) graphHistory.length = 0;
  if (!graph.nodes.some(n => n.id === selectedNodeId)) selectedNodeId = null;
  renderNodes();
  requestAnimationFrame(() => renderEdges());
  updateContextInspector(true);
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

function setSaveState(state) {
  const el = document.getElementById('save-state');
  if (el.dataset.state === state) return;
  el.dataset.state = state;
  el.textContent = { ready: '已载入', dirty: '待保存', pending: '保存中', saved: '已保存', error: '未保存' }[state];
}

function showSaveError(message) {
  setSaveState('error');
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
    download.onclick = downloadSession;
    document.body.appendChild(banner);
  }
  banner.querySelector('span').textContent = `未保存 · ${message}`;
}

async function recoverWorkspace(asCopy) {
  if (switching || workspace.pending) return;
  if (!asCopy && !confirm('放弃当前未保存的编辑并载入磁盘版本？建议先导出副本。')) return;
  switching = true;
  document.body.inert = true;
  try {
    if (!await finishPendingOcr()) return;
    clearTimeout(saveTimer);
    clearTimeout(breakpointSaveTimer);
    clearTimeout(noteDebounceTimer);
    let target = currentSessionId;
    if (asCopy) {
      const title = (graph.project || '未命名课题') + '（恢复副本）';
      const data = await requestJson('/api/sessions/new', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title, graph: workspace.recoverySnapshot() })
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
  if (session.dirty) setSaveState('pending');
  try {
    await session.flush();
    if (workspace !== session) return false;
    document.getElementById('save-error')?.remove();
    setSaveState(session.dirty ? 'dirty' : 'saved');
    return true;
  } catch (error) {
    if (workspace === session) showSaveError(error.message);
    return false;
  }
}

function markGraphDirty() {
  if (!workspace || workspace.dirty) return;
  workspace.dirty = true;
  setSaveState('dirty');
}

function debouncedSave() {
  if (!workspace) return;
  markGraphDirty();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => saveGraph(false), 350);
}

window.addEventListener('beforeunload', event => {
  if (workspace?.dirty || ocrRequests.size) {
    event.preventDefault();
    event.returnValue = true;
  }
});

function startVersionPolling() {
  let polling = false;
  setInterval(async () => {
    const session = workspace;
    const canRefresh = () => session === workspace && !switching && !session.dirty && !session.pending &&
      !draggingNodeId && !resizingNodeId && !isPanning && !connectingSourceId && !unpluggingState &&
      !document.activeElement?.matches('input, textarea, [contenteditable=true]');
    if (polling || !session || !canRefresh() || document.hidden) return;
    polling = true;
    try {
      const data = await requestJson(`/api/version?sessionId=${encodeURIComponent(session.id)}`);
      if (canRefresh() && session.tag !== `"${data.revision}"`) await session.refresh(canRefresh);
      else if (canRefresh() && data.title !== graph.project) await loadSessionsListOnly();
    } catch (error) {
      if (session === workspace && error.status === 404) {
        if (sessionsList.some(row => row.id === session.id)) {
          await loadSessionsListOnly();
          setSaveState('error');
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

const tracerDefaults = {
  socket_lifecycle: {
    title: '并发套接字生命周期单步器 (CS:APP 第 11 章)',
    question: '探索多进程并发服务器下描述符拷贝、引用计数(refcnt)与四次挥手触发机理'
  },
  cache_direct_mapped: {
    title: '直接映射 Cache 命中与缺失单步推演 (CS:APP 第 6 章)',
    question: '探索 8-bit 地址总线下 Tag/Set Index/Offset 硬件拆分与冲突缺失/颠簸机理'
  }
};

function tracerTemplate(name) {
  const key = name || 'socket_lifecycle';
  return Object.hasOwn(tracerDefaults, key) ? tracerDefaults[key] : { title: key, question: '' };
}

async function addLocalTracers(select, current) {
  const names = new Set(Array.from(select.options, option => option.value));
  if (current && !names.has(current)) {
    select.add(new Option(current, current, true, true));
    names.add(current);
  }
  try {
    const catalog = await requestJson('/api/tracers');
    if (!select.isConnected) return;
    for (const name of catalog.names) {
      if (!names.has(name)) select.add(new Option(name, name));
    }
  } catch {
    // Existing and built-in selections remain usable if discovery fails.
  }
}

// Reuse one running instance when the graph redraws or the card is enlarged.
const tracerCards = new Map();
let fullscreenTracer = null;

function releaseTracer(id, entry) {
  if (fullscreenTracer === entry) closeCardModal();
  entry.unmount?.();
  tracerCards.delete(id);
}

function attachTracer(node, slot) {
  const name = node.tracer || 'socket_lifecycle';
  const signature = JSON.stringify([name, node.params]);
  let entry = tracerCards.get(node.id);
  if (entry && (entry.session !== workspace || entry.signature !== signature)) {
    releaseTracer(node.id, entry);
    entry = null;
  }
  if (!entry) {
    const host = document.createElement('div');
    entry = { session: workspace, signature, host };
    tracerCards.set(node.id, entry);
    if (!/^[\p{L}\p{N}_-]+$/u.test(name)) {
      host.textContent = '无法识别此沙盒模块名，请在检查器中重新选择。';
    } else import(`/tracers/${name}.js`).then(mod => {
      if (tracerCards.get(node.id) !== entry) return;
      const unmount = mod.mountTracer(host, node.params || {});
      if (typeof unmount === 'function') entry.unmount = unmount;
      requestAnimationFrame(() => renderEdges());
    }).catch(error => {
      host.textContent = `沙盒模块加载失败: ${error.message}`;
    });
  }
  entry.slot = slot;
  if (fullscreenTracer !== entry) slot.appendChild(entry.host);
}

function closeCardModal() {
  const modal = document.getElementById('card-modal');
  const selectionTools = modal.querySelector('#selection-toolbar');
  if (selectionTools) {
    selectionTools.style.display = 'none';
    document.body.appendChild(selectionTools);
  }
  modal.close();
  if (!fullscreenTracer) return;
  const { host, slot, unmount } = fullscreenTracer;
  unmount?.pause?.();
  host.className = '';
  slot.appendChild(host);
  fullscreenTracer = null;
  requestAnimationFrame(() => renderEdges());
}

function getPortCenter(nodeId, isOut) {
  const el = nodeElements.get(nodeId);
  if (!el) return { x: 0, y: 0 };
  return {
    x: el.offsetLeft + (isOut ? el.offsetWidth : 0),
    y: el.offsetTop + el.offsetHeight / 2
  };
}

function renderNodes() {
  document.getElementById('empty-workspace').hidden = graph.nodes.length !== 0;
  world.style.transform = `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`;
  nodesContainer.innerHTML = '';
  nodeElements.clear();
  const counts = incomingCounts();
  for (const node of graph.nodes) mountNode(node, counts.get(node.id) || 0);
  for (const [id, entry] of tracerCards) {
    if (!entry.slot.isConnected) releaseTracer(id, entry);
  }
}

function mountNode(node, incomingCount) {
  const el = createNodeElement(node, incomingCount);
  nodeElements.set(node.id, el);
  nodesContainer.appendChild(el);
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
  } else if (node.status === 'stale') {
    statusBadge = '<span class="stale-answer" title="旧回答已从后续推演排除">依据已变</span>';
  } else if (node.status === 'pending') {
    statusBadge = `<span style="color: #f59e0b; font-size: 11px;">待生成</span>`;
  }

  const inPortTitle = incomingCount > 0
    ? `流入依赖 (${incomingCount} 条) · 点击管理断线，或按住向左拖出以拔除连线`
    : `上下文流入 (在此释放连线)`;
  const inPortClass = incomingCount > 0 ? 'port in has-incoming' : 'port in';

  const anchor = node.source_anchor || node.annotation_ref || node.ocrSource;
  const origin = excerptOrigin(node);
  if (isSlice(node)) kindNames.material = '图表切片';
  else if (origin) kindNames.material = excerptLabel(origin);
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
        ? `${isSlice(node) ? renderSlice(node) : ''}
           ${anchorBadgeHtml}
           <blockquote>${renderMarkdown(materialText(node))}</blockquote>
           ${node.annotation_note ? `<div>个人笔记 · ${escapeHtml(node.annotation_note)}</div>` : ''}
           ${node.citation ? `<div class="citation-chip">出处: ${escapeHtml(node.citation)}</div>` : ''}`
        : node.kind === 'source_code'
        ? `<div class="code-block-wrapper" style="margin-top: 0; margin-bottom: 6px;">
             <div class="code-block-header">
               <span class="code-lang-tag">${escapeHtml((node.language || 'c').toUpperCase())}</span>
               <button class="code-copy-btn" type="button" data-copy-snippet>复制</button>
             </div>
             <pre class="code-pre" style="max-height: 180px;"><code>${highlightCode(sourceText(node), node.language || 'c')}</code></pre>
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
      <span>${node.kind === 'material' ? (isSlice(node) ? '请对照原图核验' : origin ? '仅供参考，请核对原文' : '客观事实锚点') : (node.kind === 'source_code' ? '源码公理锚点' : (node.kind === 'hardware_probe' ? '硬件物理快照' : (node.kind === 'tracer' ? '可探索微观沙盒' : '模型思考单元')))}</span>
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
      const session = workspace;
      resizingNodeId = node.id;
      div.style.transition = 'none';

      const onMouseMove = (moveEv) => {
        // A completed generation or save conflict may replace both the DOM and
        // graph while the pointer is down. Always resize the current card.
        if (workspace !== session) return;
        const live = graph.nodes.find(n => n.id === node.id);
        const card = nodeElements.get(node.id);
        if (!live || !card) return;
        const deltaX = (moveEv.clientX - startX) / (zoom || 1);
        const newWidth = Math.max(300, Math.min(960, Math.round(initialWidth + deltaX)));
        card.style.width = newWidth + 'px';
        live.width = newWidth;
        markGraphDirty();
        updateConnectedEdges(node.id);
      };

      const onMouseUp = () => {
        window.removeEventListener('mousemove', onMouseMove);
        window.removeEventListener('mouseup', onMouseUp);
        resizingNodeId = null;
        if (workspace !== session) return;
        const card = nodeElements.get(node.id);
        if (card) card.style.transition = '';
        updateConnectedEdges(node.id);
        saveGraph(false);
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

  if (node.kind === 'tracer') attachTracer(node, div.querySelector('.tracer-container'));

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

  // Assemble offscreen so SVG writes never force layout on the next port read.
  const paths = document.createDocumentFragment();
  for (const edge of graph.edges) {
    if (!nodeElements.has(edge.source) || !nodeElements.has(edge.target)) continue;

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
      deleteEdge(edge.id);
      showToastNotification(`已剪断依赖：<strong>${escapeHtml(sTitle)}</strong> ➔ <strong>${escapeHtml(tTitle)}</strong>`, () => {
        undoGraph();
      });
    });

    edgePaths.set(edge.id, { hitPath, path });
    // Keep the transparent hit area above the visible stroke, including its center.
    paths.append(path, hitPath);
  }
  svgEdges.appendChild(paths);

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
  const updates = [];
  for (const edge of graph.edges) {
    if (nodeId && edge.source !== nodeId && edge.target !== nodeId) continue;
    const paths = edgePaths.get(edge.id);
    if (!paths) continue;
    const start = getPortCenter(edge.source, true);
    const end = getPortCenter(edge.target, false);
    const pathD = calculateBezierPath(start.x, start.y, end.x, end.y);
    updates.push({ paths, pathD });
  }
  for (const { paths, pathD } of updates) {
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
  // Preserve the scroll position and rendered math of every existing card.
  document.getElementById('empty-workspace').hidden = true;
  mountNode(node, edge?.target === node.id ? 1 : 0);
  placeNewNode(node);
  saveGraph();
  selectNode(node.id);
  requestAnimationFrame(() => renderEdges());
  return true;
}

// Find an open row in the requested column. Leave every existing card in place.
function placeNewNode(node) {
  const card = nodeElements.get(node.id);
  const gap = 36;
  const width = card.offsetWidth;
  const height = cardHeight(card);
  const column = [];
  function cardHeight(element) {
    // Tracers mount asynchronously; questions grow when their answers arrive.
    const reserve = element.classList.contains('tracer') ? 680 :
      element.classList.contains('question') ? 320 : 0;
    return Math.max(element.offsetHeight, reserve);
  }
  for (const other of nodeElements.values()) {
    if (other === card || other.offsetLeft >= node.x + width + gap ||
        other.offsetLeft + other.offsetWidth + gap <= node.x) continue;
    column.push({ top: other.offsetTop, height: cardHeight(other) });
  }
  for (const row of column.sort((a, b) => a.top - b.top)) {
    if (node.y + height + gap <= row.top) break;
    node.y = Math.max(node.y, row.top + row.height + gap);
  }
  card.style.top = `${node.y}px`;

  // Selection opens the inspector. Pan only as far as needed to reveal the new card.
  const canvas = document.getElementById('canvas-container');
  const available = canvas.clientWidth - drawer.offsetWidth;
  if (available < 120) return;
  const bottom = Math.max(96, canvas.clientHeight - 72);
  zoom = Math.min(zoom, (available - 36) / width);
  pan.x = Math.max(18 - node.x * zoom, Math.min(pan.x, available - 18 - (node.x + width) * zoom));
  pan.y = Math.max(18 - node.y * zoom, Math.min(pan.y, bottom - (node.y + card.offsetHeight) * zoom));
  world.style.transform = `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`;
  updateZoomIndicator();
}

function applyConnection(edge, previous = null) {
  let next;
  try {
    next = planConnection(graph.nodes, graph.edges, edge, previous);
  } catch (error) {
    showDagError(error);
    return;
  }
  pushGraphHistory(new Set([edge.id]));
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
    if (graph.edges.includes(edge)) deleteEdges(new Set([edge.id]), false);
  };
  container.appendChild(button);
}

function answerHistory(node) {
  if (!node.response) return '';
  const record = node.generation;
  const stamp = record && typeof record.model === 'string' && Number.isFinite(record.timestamp)
    ? `${escapeHtml(record.model)} · ${new Date(record.timestamp).toLocaleString()}`
    : '历史回答，未记录生成模型和时间';
  const counts = Number.isFinite(record?.userCharacters) && Number.isFinite(record?.systemCharacters)
    ? `<div>上次发送的用户消息 ${record.userCharacters} 字符，系统指令 ${record.systemCharacters} 字符</div>`
    : '';
  const warning = ['stale', 'pending'].includes(node.status)
    ? '<strong class="stale-answer">问题或依据已经变化。下游推演将跳过这条旧回答，请重新生成。</strong>' : '';
  return `<div class="answer-history">${warning}<div>${stamp}</div>${counts}</div>`;
}

function syncGenerationControls() {
  const button = document.getElementById('btn-trigger-generate');
  const node = graph.nodes.find(item => item.id === selectedNodeId);
  if (!button || !node) return;
  const busy = generating.has(generationKey(node.id));
  button.disabled = busy;
  button.textContent = busy
    ? `正在调用 ${currentConfig.model} 生成解答…`
    : `调用 ${currentConfig.model} 原地生成解答`;
  const history = document.getElementById('answer-history-slot');
  if (history) history.innerHTML = answerHistory(node);
}

// After a three-way merge the focused field may still be live while a sibling
// field changed remotely. Preserve the editor and refresh the rest together.
function renderInspector(container, html, preserveEditor) {
  const editor = document.activeElement;
  if (!preserveEditor || !container.contains(editor) || !editor.matches('input[id],textarea[id]')) {
    container.innerHTML = html;
    return;
  }
  const template = document.createElement('template');
  template.innerHTML = html;
  const next = template.content.getElementById(editor.id);
  const old = Array.from(container.childNodes);
  const top = container.scrollTop;
  const { selectionStart, selectionEnd, selectionDirection } = editor;
  const value = editor.id === 'node-edit-title' ? editor.value.trim() || '未命名课题' : editor.value;
  container.append(template.content);
  if (next && next.value === value && next.parentNode.moveBefore) {
    // An atomic move keeps native undo history, focus and IME composition.
    next.parentNode.moveBefore(editor, next);
    next.remove();
  }
  old.forEach(child => child.remove());
  if (next?.isConnected) {
    next.focus({ preventScroll: true });
    if (selectionStart != null) next.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
  }
  container.scrollTop = top;
}

// 更新上下文审查器面板
function updateContextInspector(preserveEditor = false) {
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
  const origin = excerptOrigin(node);
  const excerptTitle = origin
    ? `${excerptLabel(origin)} · 来源 #${escapeHtml(origin.node_id)}，仅供参考`
    : '文献证据正文';

  renderInspector(container, `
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
          <label style="font-size: 11px; font-weight: 600; color: #94a3b8; display: block; margin-bottom: 4px;">${isSlice(node) ? '切片转录与解读（请对照截图核验）' : excerptTitle}</label>
          <textarea id="node-edit-excerpt" class="inquiry-textarea" rows="3" placeholder="${isSlice(node) ? '可手动输入转录，重试不会覆盖手工编辑' : '在此输入摘录内容'}">${escapeHtml(materialText(node))}</textarea>
          ${isSlice(node) ? '<div id="ocr-draft"></div>' : ''}
        </div>
        <div>
          <label style="font-size: 11px; font-weight: 600; color: #94a3b8; display: block; margin-bottom: 4px;">${origin ? '摘录来源' : '文献出处标签'}：</label>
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
          <textarea id="node-edit-code" class="inquiry-textarea" rows="7" style="font-family: 'JetBrains Mono', 'Consolas', monospace; font-size: 11.5px; white-space: pre; line-height: 1.45;" placeholder="输入或修改源码..."></textarea>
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
        <div style="font-size: 10px; color: #a7f3d0;">上游素材</div>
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
      </button>
      
      <button id="btn-open-inquiry" class="btn" style="justify-content: center; background: rgba(16, 185, 129, 0.15); border-color: rgba(16, 185, 129, 0.4); color: #34d399; padding: 8px; font-size: 12.5px;">
        追问特定概念 / 展开新分支节点
      </button>

      ${isSlice(node) && sliceImage(node) ? `
      <button id="btn-re-ocr" class="btn btn-secondary" style="justify-content: center; background: rgba(245, 158, 11, 0.15); border-color: rgba(245, 158, 11, 0.4); color: #fde68a; padding: 8px; font-size: 12.5px;" title="重新请求视觉模型解析截取图中的 LaTeX 公式与变量">
        重新识别截图（保留手工编辑）
      </button>
      ` : ''}
    </div>

    <div style="background: rgba(99, 102, 241, 0.08); border: 1px solid rgba(99, 102, 241, 0.2); border-radius: 6px; padding: 8px 10px; margin-bottom: 12px; font-size: 11.5px; line-height: 1.45; color: var(--text-primary);">
      <span style="color: #38bdf8; font-weight: 600;">上下文范围</span>
      下方预览只含画布上游内容和当前问题。服务端会另加系统指令及当前节点绑定的文献原文。
      <div id="answer-history-slot"></div>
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
        <span>画布提示词（估算 <span id="prompt-token-count">${compiled.estimatedTokens} tokens</span>）</span>
        <button id="btn-copy-prompt" class="btn" style="padding: 2px 8px; font-size: 10.5px;">复制画布提示词</button>
      </summary>
      <div class="prompt-preview-box" style="margin-top: 8px; max-height: 150px;">${escapeHtml(compiled.fullText)}</div>
    </details>
  `, preserveEditor);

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
    codeInput.value = sourceText(node);
    codeInput.oninput = (e) => {
      const liveNode = graph.nodes.find(n => n.id === node.id);
      if (liveNode) {
        liveNode.code = e.target.value;
        const pre = nodeElements.get(node.id)?.querySelector('.code-pre code');
        if (pre) pre.innerHTML = highlightCode(sourceText(liveNode), liveNode.language || 'c');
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
        const pre = nodeElements.get(node.id)?.querySelector('.code-pre code');
        if (pre) pre.innerHTML = highlightCode(sourceText(liveNode), liveNode.language || 'c');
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
    addLocalTracers(tracerInput, node.tracer);
    tracerInput.onchange = (e) => {
      const liveNode = graph.nodes.find(n => n.id === node.id);
      if (liveNode) {
        const previous = tracerTemplate(liveNode.tracer);
        liveNode.tracer = e.target.value;
        const defaults = tracerTemplate(liveNode.tracer);
        for (const field of ['title', 'question']) {
          if (liveNode[field] === previous?.[field]) liveNode[field] = defaults[field];
        }
        renderNodes();
        updateContextInspector();
        saveGraph();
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
        if (isSlice(liveNode)) {
          const labelChanged = liveNode.ocrStatus !== 'manual' ||
            !!materialText(liveNode).trim() !== !!e.target.value.trim();
          editSlice(liveNode, e.target.value);
          if (labelChanged) {
            renderNodes();
            renderOcrDraft(liveNode);
          }
        } else {
          liveNode.excerpt = e.target.value;
        }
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
        // Retain inferred legacy provenance when the generated citation changes.
        const previousOrigin = excerptOrigin(liveNode);
        if (previousOrigin) liveNode.excerpt_origin = previousOrigin;
        liveNode.citation = e.target.value;
        const chip = nodeElements.get(node.id)?.querySelector('.citation-chip');
        if (chip) chip.innerText = `出处: ${liveNode.citation}`;
      }
      debouncedSave();
    };
  }

  document.getElementById('btn-copy-prompt').onclick = async (e) => {
    e.stopPropagation();
    const p = partitionContext(node.id, graph.nodes, graph.edges);
    const c = compilePrompt(p);
    try {
      await navigator.clipboard.writeText(c.fullText);
      showToastNotification('已复制画布提示词');
    } catch {
      showToastNotification('剪贴板不可用，请选中预览文本手动复制');
    }
  };

  syncGenerationControls();
  document.getElementById('btn-trigger-generate').onclick = () => {
    const current = graph.nodes.find(item => item.id === node.id);
    if (current) generateAnswerForNode(current);
  };

  document.getElementById('btn-open-inquiry').onclick = () => {
    openConceptInquiryModal(node);
  };

  const btnReOcr = document.getElementById('btn-re-ocr');
  if (isSlice(node)) renderOcrDraft(node);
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

  generating.add(key);
  syncGenerationControls();
  renderNodes();
  requestAnimationFrame(() => renderEdges());
  updateStatus(`正在请求 ${currentConfig.model} 生成 #${node.id} ...`);

  try {
    if (!await saveGraph(false) || workspace !== session) return;
    const latest = graph.nodes.find(n => n.id === node.id);
    if (!latest || compilePrompt(partitionContext(node.id, graph.nodes, graph.edges)).fullText !== promptText) {
      showToastNotification('上游内容已变化，请确认后重新生成。');
      return;
    }
    const res = await fetch('/api/generate', {
      method: 'POST',
      headers: modelHeaders(),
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
      // Merge a live drag with the new answer, leaving the write to mouseup.
      const editingCard = draggingNodeId || resizingNodeId;
      if ((session.pending || (session.dirty && !editingCard)) && !await saveGraph(false)) return;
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
        `请检查本地 AxiomFlow 服务 (${location.origin}) 是否正常运行`,
        "检查浏览器是否安装了阻止本地请求的网络插件"
      ]
    });
    updateStatus(`请求或同步失败: ${err.message}`);
  } finally {
    generating.delete(key);
    if (workspace === session) {
      renderNodes();
      requestAnimationFrame(() => renderEdges());
      if (selectedNodeId === node.id) {
        // Preserve the editor, including any active IME or selection.
        if (document.activeElement?.matches('input, textarea')) syncGenerationControls();
        else updateContextInspector();
      }
    } else if (currentSessionId === session.id) {
      syncGenerationControls();
    }
  }
}

// 提取节点文本中的关键学术概念
function extractConceptsFromNode(node) {
  const answer = ['stale', 'pending'].includes(node.status) ? '' : node.response;
  const fullText = `${node.title || ''} ${node.question || ''} ${answer || ''} ${materialText(node)}`;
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

  inquiryModal.showModal();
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
  const posY = parentNode?.y ?? 80;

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

  inquiryModal.close();
  inquiryParentNode = null;

  neighborhoodActiveContext = null;
  const banner = document.getElementById('inquiry-neighborhood-banner');
  if (banner) banner.style.display = 'none';

  if (shouldAutoAsk) await generateAnswerForNode(newNode);
}

// 抽屉展开与选项卡切换 (保持上次阅读位置)
let lastSavedPdfScrollTop = null;

function openDrawer(tab) {
  if (activeTab === 'reader' && breakpointSaveTimer) rememberReadingPosition();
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
    if (!graph.activeDoc?.url && materialsCatalog.length) restoreSessionActiveDoc();
    const current = reader;
    requestAnimationFrame(() => {
      if (reader !== current || activeTab !== 'reader') return;
      if (currentDocMode === 'markdown') {
        document.getElementById('paper-content').scrollTop = graph.activeDoc?.scrollTop || 0;
        return;
      }
      // A PDF mounted in the hidden drawer still has placeholder dimensions.
      // Restoring a pixel offset here would replace the saved page before fit.
      if (!currentPdfDoc || !pdfPages?.width) return;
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
  if (activeTab === 'reader' && breakpointSaveTimer) rememberReadingPosition();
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
      if (currentDocMode !== 'markdown') return;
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
      if (currentDocMode !== 'pdf') return;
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
      await switchActiveDocument({ url, type, name, title });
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

  const active = graph.activeDoc;
  if (active?.url && !materialsCatalog.some(item => item.url === active.url || item.name === active.name)) {
    const missing = new Option("原文缺失 · " + (active.name || active.title || active.url), "", true, true);
    missing.disabled = true;
    selector.appendChild(missing);
  } else if (materialsCatalog.length === 0) {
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
async function switchActiveDocument(docInfo) {
  if (!docInfo?.url) return;
  if (breakpointSaveTimer) rememberReadingPosition();
  const previous = graph.activeDoc;
  if (previous?.url && previous.url !== docInfo.url && reader?.hash) {
    graph.readingPositions ??= {};
    graph.readingPositions[previous.url] = { ...previous, doc_sha256: reader.hash };
  }
  const position = graph.readingPositions?.[docInfo.url];
  if (position) delete graph.readingPositions[docInfo.url];
  graph.activeDoc = {
    ...position, drawerWidth: drawer.style.width, url: docInfo.url,
    type: docInfo.type || (docInfo.url.toLowerCase().endsWith('.pdf') ? 'pdf' : 'markdown'),
    name: docInfo.name || docInfo.title, title: docInfo.title || docInfo.name
  };
  debouncedSave();
  await restoreSessionActiveDoc();
}

// 恢复当前课题绑定的文献资产与断点
async function restoreSessionActiveDoc() {
  const activeDoc = graph.activeDoc;
  if (activeDoc?.url) {
    renderDocSelectorOptions();
    const load = activeDoc.type === 'pdf' ? loadPdfDocument : loadMarkdownDocument;
    const ready = load(activeDoc.url, activeDoc.title || activeDoc.name, activeDoc);
    const current = reader;
    current.ready = ready;
    await ready;
    if (reader !== current) return;
  } else {
    // Browsing the session list must not attach a document or change the revision.
    const visible = activeTab === 'reader' && drawer.classList.contains('open');
    const defaultItem = materialsCatalog.find(m => m.type === 'pdf') || materialsCatalog[0];
    if (visible && defaultItem) {
      await switchActiveDocument(defaultItem);
    } else {
      startReading('markdown', '未选择文献');
      isRestoringBreakpoint = false;
      document.getElementById('paper-content').textContent = '上传 PDF 或文本文件，即可在这里阅读和批注。';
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
    await switchActiveDocument(data.material);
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
  if (!reader.hash) return;
  doc.doc_sha256 = reader.hash;
  if (currentDocMode === 'pdf' && pdfPages?.slots.size) {
    const scroller = document.getElementById('pdf-view-container');
    if (!scroller.clientWidth || !pdfPages.width) return;
    const pos = pdfPosition();
    doc.currentPage = pos.page;
    doc.pageOffset = pos.offset;
    doc.scrollTop = lastSavedPdfScrollTop = scroller.scrollTop;
    doc.zoomRatio = zoomRatio;
    delete doc.userScale;
  } else if (currentDocMode === 'markdown') {
    const container = document.getElementById('paper-content');
    if (!container.clientWidth) return;
    doc.scrollTop = container.scrollTop;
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
  breakpointSaveTimer = null;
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
  document.getElementById('reader-source-warning').hidden = true;
  document.getElementById('btn-ai-outline').disabled = true;
  document.getElementById('btn-neighborhood-probe').disabled = true;
  currentPdfDoc = null;
  currentPdfOutline = [];
  currentPdfPageNum = 1;
  lastSavedPdfScrollTop = null;
  isRestoringBreakpoint = true;
  currentDocTitle = title;
  applyDrawerWidth(graph.activeDoc?.drawerWidth || '50vw');
  switchDocMode(mode);
  currentAnnFilter = 'all';
  currentAnnSearchQuery = '';
  currentAnnJumpIndex = -1;
  document.getElementById('ann-search-input').value = '';
  document.querySelectorAll('.ann-filter-pill').forEach(pill => {
    pill.classList.toggle('active', pill.dataset.filter === 'all');
  });
  document.getElementById('reader-progress-line').style.width = '0%';
  updateReaderAnnotationCount();
  document.getElementById('pdf-outline-tree').replaceChildren();
  document.getElementById('paper-content').replaceChildren();
  return reader;
}

function switchDocMode(mode) {
  currentDocMode = mode;
  const pdf = mode === 'pdf';
  document.getElementById('pdf-view-wrapper').style.display = 'flex';
  document.getElementById('paper-content').style.display = pdf ? 'none' : 'block';
  document.getElementById('pdf-view-container').style.display = pdf ? 'block' : 'none';
  document.getElementById('pdf-toolbar').style.display = pdf ? 'flex' : 'none';
  if (!pdf) document.getElementById('btn-close-outline').click();
}

function showSourceWarning() {
  const warning = document.getElementById('reader-source-warning');
  warning.textContent = '文件与保存的原文不符，已暂停定位旧出处。请打开或上传原文件。';
  warning.hidden = false;
}

async function readDocument(url, current, saved) {
  const res = await fetch(url, { signal: current.controller.signal, cache: 'no-store' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const bytes = await res.arrayBuffer();
  const hash = await documentDigest(bytes);
  if (current !== reader) return {};
  current.hash = hash;
  current.versions = sourceVersions(graph.nodes);
  const expected = saved?.doc_sha256 || current.versions.get(saved?.name);
  if (expected && expected !== hash) {
    showSourceWarning();
    return { bytes, position: null };
  }
  return { bytes, position: saved };
}

async function loadMarkdownDocument(url, docTitle, savedState = null) {
  const current = startReading('markdown', docTitle);
  const container = document.getElementById('paper-content');
  try {
    const { bytes, position } = await readDocument(url, current, savedState);
    if (current !== reader) return;
    container.innerHTML = renderMarkdown(new TextDecoder().decode(bytes));
    container.scrollTop = position?.scrollTop || 0;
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
    // Abort the HTTP transfer before starting a PDF.js worker. Terminating a
    // worker while its URL request is pending can leave an unhandled rejection.
    const { bytes, position } = await readDocument(source, current, savedState);
    if (reader !== current) return;
    savedState = position;
    current.loading = window.pdfjsLib.getDocument({ data: bytes, isEvalSupported: false });
    const doc = await current.loading.promise;
    if (current !== reader) return;
    document.getElementById('btn-ai-outline').disabled = false;
    document.getElementById('btn-neighborhood-probe').disabled = false;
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
    current.hash = null;
    document.getElementById('btn-ai-outline').disabled = true;
    document.getElementById('btn-neighborhood-probe').disabled = true;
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
  const anns = documentAnnotations().filter(a => a.page >= startPage && a.page <= endPage);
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
      if (Array.isArray(dest) && dest[0] != null) {
        const pageIndex = Number.isInteger(dest[0]) ? dest[0] : await doc.getPageIndex(dest[0]);
        if (pageIndex >= 0 && pageIndex < doc.numPages) targetPage = pageIndex + 1;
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
  const blocks = Array.from({ length: Math.ceil(numPages / 10) }, (_, i) => {
    const p = i * 10 + 1;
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
  if (!current?.hash) return;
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
  const button = document.getElementById('btn-ai-outline');
  if (button.disabled) return;
  button.disabled = true;
  const notice = document.createElement('div');
  notice.setAttribute('role', 'status');
  notice.className = 'outline-notice';
  notice.textContent = '正在提取目录，现有书签仍可使用。';
  treeContainer.querySelector('.outline-notice')?.remove();
  treeContainer.prepend(notice);
  try {
    const res = await fetch('/api/paper-outline', {
      signal: current.controller.signal,
      method: 'POST',
      headers: modelHeaders(),
      body: JSON.stringify({ doc_name: docName, doc_sha256: current.hash, ai_fallback: aiFallback })
    });
    const data = await res.json();
    if (reader !== current) return;
    if (!data.ok || !Array.isArray(data.outline) || !data.outline.length) {
      throw new Error(data.error || '未能提取到章节。');
    }
    const outline = buildNestedOutline(data.outline);
    current.manualOutline = true;
    currentPdfOutline = outline;
    refreshOutlineHeatmap();
    updateStatus(`大纲已就绪，共 ${data.outline.length} 项`);
  } catch (err) {
    if (reader !== current) return;
    refreshOutlineHeatmap();
    notice.textContent = `提取失败，${err.message} 可继续使用原目录。`;
    treeContainer.prepend(notice);
  } finally {
    if (reader === current) button.disabled = false;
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
  const sourceReader = reader;
  if (!sourceReader?.hash) return;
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
    if (sourceReader !== reader || request !== inquiryRequest || sourceWorkspace !== workspace ||
        sessionId !== currentSessionId || docUrl !== graph.activeDoc?.url) return;
    if (!data.ok) {
      throw new Error(data.error || '提取切片失败');
    }

    if (data.doc_sha256 !== sourceReader.hash) throw new Error('磁盘上的文献已变化，请重新打开后核对原文。');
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

    inquiryModal.showModal();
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
  const sa = node?.source_anchor || node?.annotation_ref || node?.ocrSource;
  if (!sa) return;

  const docItem = findSourceDocument(sa, materialsCatalog, graph, reader?.hash);
  if (!docItem) {
    alert(sa.excerpt || node.excerpt ? '未找到原文文件，可在节点详情中查看保存的文献片段。' : '未找到原文文件，请恢复该文件后重试。');
    return;
  }
  const sourceWorkspace = workspace;
  openDrawer('reader');
  if (graph.activeDoc?.url !== docItem.url) await switchActiveDocument(docItem);
  const current = reader;
  await current?.ready;
  // Opening a drawer restores the reading position on the next frame. An
  // explicit source jump must take precedence, including during a slow load.
  await new Promise(requestAnimationFrame);
  if (!current || reader !== current || workspace !== sourceWorkspace ||
      graph.activeDoc?.url !== docItem.url || activeTab !== 'reader' || !current.hash) return;
  if (sa.doc_sha256 && sa.doc_sha256 !== current.hash) {
    showSourceWarning();
    return;
  }
  const annotation = sa.id && documentAnnotations().find(ann => ann.id === sa.id);
  if (annotation) jumpToAnnotation(annotation);
  else if (docItem.type === 'pdf') jumpToOutlinePage(sa.target_page || sa.page_range?.[0] || 1);
};

// 点击目录大纲平滑跳转并光效高亮目标页
function jumpToOutlinePage(pageNum) {
  if (!currentPdfDoc) return;
  closeReaderOverlay();
  scrollToPage(pageNum, false);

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
  if (!pdfPages.width || !pdfPages.scroller.clientWidth) return;
  currentPdfPageNum = pdfPosition().page;
  const input = document.getElementById('pdf-page-input');
  if (document.activeElement !== input) input.value = currentPdfPageNum;
}

function scrollToPage(num, smooth = false) {
  if (!currentPdfDoc || !pdfPages) return;
  const target = Math.max(1, Math.min(currentPdfDoc.numPages, parseInt(num, 10) || 1));
  currentPdfPageNum = target;
  document.getElementById('pdf-page-input').value = target;
  const slot = pdfPages.slots.get(target)?.slot;
  if (slot) {
    const view = pdfPages.scroller;
    const top = view.scrollTop + slot.getBoundingClientRect().top - view.getBoundingClientRect().top;
    // A pending panel resize remounts the slots, cutting off smooth scrolling.
    const resizing = Math.abs(view.clientWidth - pdfPages.width) >= 2;
    // Animating a long jump would ask PDF.js to paint every intervening page.
    const nearby = Math.abs(top - view.scrollTop) <= 2 * view.clientHeight;
    const animate = smooth && nearby && !resizing && !matchMedia('(prefers-reduced-motion: reduce)').matches;
    view.scrollTo({ top, behavior: animate ? 'smooth' : 'instant' });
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
      scrollToPage(currentPdfPageNum - 1, true);
    };
  }

  if (btnNext) {
    btnNext.onclick = () => {
      if (!currentPdfDoc || currentPdfPageNum >= currentPdfDoc.numPages) return;
      scrollToPage(currentPdfPageNum + 1, true);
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
      page: currentPdfPageNum, offset: graph.activeDoc?.pageOffset,
      legacyTop: graph.activeDoc?.scrollTop, legacyScale: graph.activeDoc?.userScale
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
  // Replacing the text layer destroys the browser's Range. Finish a drag or
  // annotation first, then fit the latest viewport once the selection clears.
  let resizeDeferred = false;
  function scheduleFit() {
    clearTimeout(resizePdfTimer);
    resizeDeferred = false;
    if (!pdfPages || !view.clientWidth || Math.abs(view.clientWidth - pdfPages.width) < 2) return;
    if (pdfPages.width === 0) {
      resizePdf();
      return;
    }
    resizePdfTimer = setTimeout(() => {
      const selection = window.getSelection();
      const selected = selection?.rangeCount && !selection.isCollapsed && view.contains(selection.anchorNode);
      if (view.matches(':active') || selected) {
        resizeDeferred = true;
        if (selected && document.getElementById('reader-annotation-toolbar').offsetWidth) {
          showReaderAnnotationToolbar(selection.getRangeAt(0).getBoundingClientRect());
        }
        return;
      }
      resizePdf();
    }, 150);
  }
  new ResizeObserver(scheduleFit).observe(view);
  for (const event of ['selectionchange', 'pointerup', 'pointercancel']) {
    document.addEventListener(event, () => {
      if (resizeDeferred) scheduleFit();
    });
  }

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
        document.getElementById('btn-close-ann-panel').click();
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

function applyDrawerWidth(width) {
  drawer.style.width = width;
  const options = { compact: '420px', half: '50vw', wide: '70vw' };
  for (const [name, value] of Object.entries(options)) {
    document.getElementById('btn-drawer-' + name).classList.toggle('active', width === value);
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

  function setDrawerWidth(widthCss) {
    applyDrawerWidth(widthCss);
    if (graph.activeDoc) {
      graph.activeDoc.drawerWidth = widthCss;
      debouncedSave();
    }
  }

  if (btnCompact) btnCompact.onclick = () => setDrawerWidth('420px');
  if (btnHalf) btnHalf.onclick = () => setDrawerWidth('50vw');
  if (btnWide) btnWide.onclick = () => setDrawerWidth('70vw');

  // 双击手柄快速在 50% 半屏与紧凑宽度之间切换
  resizer.ondblclick = () => {
    const isHalf = drawer.style.width === '50vw' || !drawer.style.width;
    setDrawerWidth(isHalf ? '420px' : '50vw');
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
    };

    const onMouseUp = () => {
      if (!isDragging) return;
      isDragging = false;
      drawer.classList.remove('resizing');
      setDrawerWidth(drawer.style.width);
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

function documentAnnotations() {
  if (!reader?.hash || reader.session !== workspace) return [];
  return (graph.annotations || []).filter(note =>
    matchesDocument(note, graph.activeDoc, reader.hash, reader.versions));
}

// 渲染单个页槽内的批注高亮与标记徽章
function renderAnnotationsForSlot(slot, pageNum) {
  const annLayer = slot.querySelector('.annotation-layer');
  if (!annLayer) return;
  annLayer.replaceChildren();
  const pageAnns = documentAnnotations().filter(a => a.page === pageNum);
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
      if (reader.pendingAnnotationId === ann.id) {
        delete reader.pendingAnnotationId;
        flashAnnotation(hl);
      }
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
  if (currentDocMode === 'markdown') {
    renderMarkdownAnnotations(document.getElementById('paper-content'), documentAnnotations(), openNoteBubble);
    return;
  }
  const slot = document.getElementById(`pdf-slot-${pageNum}`);
  if (slot) {
    renderAnnotationsForSlot(slot, pageNum);
  }
}

// 刷新当前所有已渲染页面的批注
function renderAllVisibleAnnotations() {
  // A merged snapshot replaces note objects even if the document stays open.
  if (currentActiveAnnotation) {
    const latest = documentAnnotations().find(a => a.id === currentActiveAnnotation.id);
    if (!latest) closeNoteBubble();
    else if (latest !== currentActiveAnnotation) displayNote(latest);
  }
  if (currentDocMode === 'markdown') return renderAnnotationsForPage(1);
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
  const list = documentAnnotations();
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

  const pageAnns = documentAnnotations().filter(a => a.page === pageNum);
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

  const allAnns = documentAnnotations();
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
    if (currentDocMode === 'markdown') return (a.textStart || 0) - (b.textStart || 0);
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
      <div class="ann-card-item ann-border-${escapeHtml(ann.status || 'confused')}" data-ann-id="${escapeHtml(ann.id)}" data-page="${Number(ann.page) || 1}">
        <div class="ann-card-header">
          <span class="ann-card-status-chip" style="color: ${meta.color};">
            <span>${meta.icon}</span>
            <span>${meta.label}</span>
          </span>
          <span class="ann-card-page-badge">${currentDocMode === 'markdown' ? '原文' : `第 ${Number(ann.page) || 1} 页`}</span>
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
  cardsList.querySelectorAll('.ann-card-item').forEach((card, index) => {
    card.onclick = (e) => {
      if (e.target.closest('.ann-card-actions')) return;
      currentAnnJumpIndex = index;
      jumpToAnnotation(filtered[index]);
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

function displayNote(ann) {
  currentActiveAnnotation = ann;
  document.getElementById('bubble-save-status').textContent = '';
  document.getElementById('bubble-quote').textContent = `“${ann.text || ''}”`;
  document.getElementById('bubble-page-info').textContent = currentDocMode === 'markdown' ? '原文' : `P.${ann.page || 1}`;
  const noteInput = document.getElementById('bubble-note-input');
  if (noteInput.value !== (ann.note || '')) noteInput.value = ann.note || '';
  updateBubbleStatusUI(ann.status || 'confused');
}

// 打开批注便签气泡卡片 (Note Bubble)
function openNoteBubble(ann, anchorEl) {
  displayNote(ann);
  const bubble = document.getElementById('reader-note-bubble');
  bubble.style.display = 'flex';
  const anchorRect = anchorEl ? anchorEl.getBoundingClientRect() : { left: window.innerWidth / 2, top: 120, width: 0, height: 0, bottom: 120 };
  const bubbleWidth = bubble.offsetWidth;
  const bubbleHeight = bubble.offsetHeight;

  let left = anchorRect.left + anchorRect.width / 2 - bubbleWidth / 2;
  left = Math.max(16, Math.min(window.innerWidth - bubbleWidth - 16, left));

  let top = anchorRect.bottom + 8;
  if (top + bubbleHeight > window.innerHeight - 20) {
    top = Math.max(16, Math.min(window.innerHeight - bubbleHeight - 16, anchorRect.top - bubbleHeight - 8));
  }

  bubble.style.left = `${left}px`;
  bubble.style.top = `${top}px`;

  setTimeout(() => {
    if (currentActiveAnnotation === ann) document.getElementById('bubble-note-input').focus();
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

function closeReaderOverlay() {
  for (const panel of document.querySelectorAll('#pdf-view-wrapper > aside')) {
    if (getComputedStyle(panel).position === 'absolute') panel.querySelector('button[id^="btn-close-"]').click();
  }
}

function flashAnnotation(mark) {
  mark.classList.add('flash-highlight');
  setTimeout(() => mark.classList.remove('flash-highlight'), 1600);
}

function jumpToAnnotation(ann) {
  closeReaderOverlay();
  const id = CSS.escape(ann.id);
  if (currentDocMode === 'markdown') {
    const mark = document.querySelector(`.md-ann-highlight[data-ann-id="${id}"]`);
    if (!mark) {
      updateStatus('未找到唯一匹配的原文，可在便签中查看已保存的摘录。');
      openNoteBubble(ann);
      return;
    }
    mark.scrollIntoView({ block: 'center', behavior: 'instant' });
    flashAnnotation(mark);
  } else {
    const page = ann.page || 1;
    scrollToPage(page, false);
    const slot = pdfPages?.slots.get(page)?.slot;
    if (!slot) return;
    const view = pdfPages.scroller;
    const rect = ann.rects?.[0];
    if (rect) {
      const box = slot.getBoundingClientRect();
      const viewport = view.getBoundingClientRect();
      view.scrollTop += box.top - viewport.top + Math.max(0, rect.y * box.height - view.clientHeight / 2);
      view.scrollLeft += box.left - viewport.left + rect.x * box.width - view.clientWidth / 2;
    }
    const mark = slot.querySelector(`.pdf-ann-highlight[data-ann-id="${id}"]`);
    if (mark) flashAnnotation(mark);
    else reader.pendingAnnotationId = ann.id;
  }
  updateStatus(`已定位至批注 “${(ann.text || '').slice(0, 32)}”`);
}

// Follow the same filter, search and document order as the visible list.
function jumpToNextAnnotation() {
  const cards = document.querySelectorAll('#ann-cards-list .ann-card-item');
  if (!cards.length) {
    updateStatus('暂无符合条件的批注。');
    return;
  }
  cards[(currentAnnJumpIndex + 1) % cards.length].click();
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
  const doc = ann.docUrl && graph.activeDoc;
  const page = ann.page || 1;

  const newX = 320 + (Math.random() * 80 - 40);
  const newY = 220 + (Math.random() * 80 - 40);

  const newNode = {
    id: newId,
    kind: kind,
    title: title,
    excerpt: ann.text || '',
    annotation_note: ann.note || '',
    annotation_ref: { id: ann.id, doc_name: doc?.name || '', doc_sha256: reader?.hash, target_page: page },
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

  // 文献选区直接沿用当前节点的概念追问。
  document.getElementById('btn-ann-inquiry').onclick = () => {
    const parent = graph.nodes.find(n => n.id === selectedNodeId);
    if (!parent || !pendingAnnotationSelection) return;
    openConceptInquiryModal(parent, pendingAnnotationSelection.text);
    pendingAnnotationSelection = null;
    annToolbar.style.display = 'none';
    window.getSelection()?.removeAllRanges();
  };

  // 4. 点击 "📋 复制"
  const btnAnnCopy = document.getElementById('btn-ann-copy');
  if (btnAnnCopy) {
    btnAnnCopy.onclick = async (e) => {
      e.stopPropagation();
      if (!pendingAnnotationSelection) return;
      const text = pendingAnnotationSelection.text;
      if (!await copyCardText(text)) return;
      updateStatus(`已复制划选内容 (${text.length} 字)`);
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
      setSaveState('dirty');
      const currentReader = reader;

      const saveStatus = document.getElementById('bubble-save-status');
      if (saveStatus) saveStatus.innerText = '正在保存...';

      clearTimeout(noteDebounceTimer);
      // Closing a note should flush the text now, even before the idle timer.
      const commit = async () => {
        if (noteInput.onchange !== commit || currentReader.session !== workspace) return;
        noteInput.onchange = null;
        clearTimeout(noteDebounceTimer);
        const saved = await saveGraph(false);
        if (reader !== currentReader || noteInput.onchange) return;
        if (saveStatus && currentActiveAnnotation?.id === annotationId) {
          saveStatus.innerText = saved ? '已自动保存' : '保存失败';
        }
        renderAnnotationsForPage(annotation.page);
        renderAnnotationsSidebar();
      };
      noteInput.onchange = commit;
      noteDebounceTimer = setTimeout(commit, 400);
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
        document.getElementById('btn-close-outline').click();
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
      currentAnnJumpIndex = -1;
      renderAnnotationsSidebar();
    };
  }

  document.querySelectorAll('.ann-filter-pill').forEach(pill => {
    pill.onclick = () => {
      document.querySelectorAll('.ann-filter-pill').forEach(p => p.classList.remove('active'));
      pill.classList.add('active');
      currentAnnFilter = pill.dataset.filter || 'all';
      currentAnnJumpIndex = -1;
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
  for (const container of document.querySelectorAll('#pdf-view-container, #paper-content')) {
    container.addEventListener('scroll', () => {
      if (annToolbar && annToolbar.style.display !== 'none') {
        annToolbar.style.display = 'none';
      }
    }, { passive: true });
  }

  // 13. Esc 快捷键关闭便签与工具条
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !document.querySelector('dialog[open]')) {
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
    doc_sha256: reader?.hash,
    docTitle: currentDocTitle || '',
    page: p.pageNum,
    text: p.text,
    textStart: p.textStart,
    note: '',
    status: status,
    rects: p.rects,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  graph.annotations.push(newAnn);
  debouncedSave();
  renderAnnotationsForPage(p.pageNum);
  updateReaderAnnotationCount();
  renderAnnotationsSidebar();
  refreshOutlineHeatmap();

  const annToolbar = document.getElementById('reader-annotation-toolbar');
  if (annToolbar) annToolbar.style.display = 'none';
  window.getSelection()?.removeAllRanges();

  const meta = ANNOTATION_STATUS_META[status] || ANNOTATION_STATUS_META.confused;
  updateStatus(`[${meta.icon} ${meta.label}] 已为第 ${p.pageNum} 页添加学习批注`);

  if (openBubble) {
    const badge = p.slot.querySelector(`:is(.pdf-ann-badge, .md-ann-highlight)[data-ann-id="${CSS.escape(newAnn.id)}"]`);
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

  const current = reader;
  setTimeout(() => {
    if (reader !== current || activeTab !== 'reader') return;
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed) {
      if (annToolbar) annToolbar.style.display = 'none';
      return;
    }

    const text = selection.toString().trim();
    if (!text) {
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
      if (!slot.contains(range.commonAncestorContainer)) {
        updateStatus('跨页内容请分两次选择并批注。');
        return;
      }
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
      const quote = markdownQuote(mdContainer, range);
      if (!quote) return;
      pendingAnnotationSelection = { ...quote, pageNum: 1, slot: mdContainer, rects: [] };
    }

    showReaderAnnotationToolbar(boundRect);
  }, 40);
}

function showReaderAnnotationToolbar(rect) {
  const toolbar = document.getElementById('reader-annotation-toolbar');
  if (!toolbar) return;

  document.getElementById('btn-ann-inquiry').style.display = selectedNodeId ? 'flex' : 'none';
  toolbar.style.display = 'flex';
  const tbWidth = toolbar.offsetWidth;
  const tbHeight = toolbar.offsetHeight;

  let left = rect.left + rect.width / 2 - tbWidth / 2;
  left = Math.max(16, Math.min(window.innerWidth - tbWidth - 16, left));

  let top = rect.top - tbHeight - 10;
  if (top < 10) {
    top = Math.min(rect.bottom + 10, window.innerHeight - tbHeight - 10);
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

    // Compare the selection with rendered canvas bounds in viewport coordinates.
    // Slot offsets can use another parent, particularly after scrolling or zooming.
    const left = rect.left + x;
    const top = rect.top + y;
    let canvas, bounds, targetPageNum;
    for (const [page, item] of pdfPages?.slots.entries() || []) {
      if (!item.rendered) continue;
      const candidate = item.slot.querySelector('.pdf-canvas');
      const box = candidate.getBoundingClientRect();
      if (left < box.left || top < box.top || left + w > box.right || top + h > box.bottom) continue;
      canvas = candidate;
      bounds = box;
      targetPageNum = page;
      break;
    }
    if (!canvas) {
      snipBox.style.display = 'none';
      showToastNotification('请在同一张已显示的论文页面内框选。');
      return;
    }
    const scaleX = canvas.width / bounds.width;
    const scaleY = canvas.height / bounds.height;
    const cropX = Math.floor((left - bounds.left) * scaleX);
    const cropY = Math.floor((top - bounds.top) * scaleY);
    const cropW = Math.min(canvas.width - cropX, Math.ceil((left + w - bounds.left) * scaleX) - cropX);
    const cropH = Math.min(canvas.height - cropY, Math.ceil((top + h - bounds.top) * scaleY) - cropY);

    const offscreen = document.createElement('canvas');
    offscreen.width = cropW;
    offscreen.height = cropH;
    const offCtx = offscreen.getContext('2d');
    offCtx.drawImage(canvas, cropX, cropY, cropW, cropH, 0, 0, cropW, cropH);

    const dataUrl = offscreen.toDataURL('image/png');
    const docName = graph.activeDoc?.name || currentDocTitle;
    const citation = `${docName} (P.${targetPageNum} 视觉切片)`;
    const newId = `n_snip_${Date.now()}`;

    const newNode = {
      id: newId,
      kind: 'material',
      title: `图表切片 · P.${targetPageNum}`,
      imageUrl: dataUrl,
      ocrSource: {
        doc_name: docName, doc_sha256: reader?.hash, target_page: targetPageNum,
        pageWidth: canvas.width, pageHeight: canvas.height,
        x: cropX, y: cropY, width: cropW, height: cropH
      },
      citation,
      status: 'done',
      ocrStatus: 'pending',
      x: 80 + Math.random() * 40,
      y: 80 + Math.random() * 80
    };

    if (!appendGraphNode(newNode)) return;

    toggleSnip(false);
    transcribeFormula(newNode);
  };
}

const ocrRequests = new Map();

function cancelOcr(nodeId) {
  ocrRequests.get(nodeId)?.controller.abort();
  ocrRequests.delete(nodeId);
}

// Unlike /api/generate, OCR returns text to this browser for a versioned save.
// Keep the current graph active until those writes are acknowledged.
async function finishPendingOcr() {
  if (!ocrRequests.size) return true;
  if (!confirm(`还有 ${ocrRequests.size} 张截图正在识别。确定后将等待识别结果保存再切换课题，取消可继续编辑。`)) return false;
  showToastNotification('正在等待截图识别与保存…');
  const results = await Promise.all(Array.from(ocrRequests.values(), request => request.done));
  return results.every(Boolean);
}

function renderSlice(node, fullscreen = false) {
  const image = sliceImage(node);
  const active = ocrRequests.get(node.id)?.session === workspace;
  const retry = !fullscreen && image && (active || ['pending', 'failed'].includes(node.ocrStatus));
  const label = active && !isManual(node) ? '正在识别截图' : sliceLabel(node);
  return `
    ${image ? `<img src="${escapeHtml(image)}" style="display:block;max-width:100%;max-height:${fullscreen ? '65vh' : '180px'};margin:0 auto 8px;background:white;" alt="论文原始截图">` : ''}
    <div style="font-size:12px;color:var(--text-secondary);margin-bottom:8px;">
      ${escapeHtml(label)}
      ${retry ? '<button type="button" data-retry-ocr class="btn">重试</button>' : ''}
    </div>`;
}

function renderOcrDraft(node) {
  const container = document.getElementById('ocr-draft');
  if (!container) return;
  container.replaceChildren();
  if (!node.ocrDraft) return;
  container.innerHTML = `<details>
    <summary>对照视觉模型输出（未纳入上下文） · ${escapeHtml(node.ocrDraftModel || '模型未记录')}</summary>
    <pre style="max-height:200px;overflow:auto;white-space:pre-wrap">${escapeHtml(node.ocrDraft)}</pre>
    <button type="button" class="btn">用此转录替换手工编辑</button>
  </details>`;
  const draft = node.ocrDraft;
  container.querySelector('button').onclick = () => {
    const live = graph.nodes.find(n => n.id === node.id);
    if (!live || live.ocrDraft !== draft) return;
    if (!confirm('确定用这份视觉模型输出替换手工编辑的转录吗？')) return;
    cancelOcr(node.id);
    setTranscription(live, draft, live.ocrDraftModel || '');
    saveGraph();
    renderNodes();
    updateContextInspector();
  };
}

window.retryOcrFormula = (nodeId, event) => {
  event?.stopPropagation();
  const node = graph.nodes.find(n => n.id === nodeId);
  if (!node || !sliceImage(node)) return alert("该节点未包含有效的截取图像。");
  return transcribeFormula(node);
};

function transcribeFormula(node) {
  if (switching) return;
  cancelOcr(node.id);
  const request = {
    session: workspace, controller: new AbortController(),
    text: materialText(node), status: node.ocrStatus, model: node.ocrModel, draft: node.ocrDraft
  };
  ocrRequests.set(node.id, request);
  request.done = runOcr(request, node.id, sliceImage(node), node.citation || node.title);
  return request.done;
}

async function runOcr(request, nodeId, imageUrl, citation) {
  renderNodes();
  updateStatus('正在请求视觉模型识别截图…');
  let data;
  const timeout = setTimeout(() => request.controller.abort(), 75000);
  try {
    const res = await fetch('/api/ocr-formula', {
      method: 'POST',
      signal: request.controller.signal,
      headers: modelHeaders(),
      body: JSON.stringify({ imageUrl, citation })
    });
    data = await res.json();
    if (!res.ok || !data?.ok || typeof data.analysis !== 'string' || !withoutImageData(data.analysis).trim()) {
      data = { ...data, ok: false, error: data?.error || '未返回有效转录' };
    }
  } catch (error) {
    data = { ok: false, error_type: 'network_error', error: error.message,
      api_base: currentConfig.api_base, model: currentConfig.vision_model || currentConfig.model };
  } finally {
    clearTimeout(timeout);
  }
  // Requests can complete out of order or after switching sessions. Only the
  // latest result for this exact image can be used, and edits remain primary.
  if (ocrRequests.get(nodeId) !== request) return;
  ocrRequests.delete(nodeId);
  if (workspace !== request.session) return;
  const target = graph.nodes.find(n => n.id === nodeId);
  if (!target || !isSlice(target) || sliceImage(target) !== imageUrl) return;
  // Another tab may have finished a newer transcription while the request ran.
  const updated = target.ocrStatus !== request.status || target.ocrModel !== request.model ||
    materialText(target) !== request.text;
  const newerDraft = target.ocrDraft !== request.draft && target.ocrDraft !== request.text;
  if ((!isManual(target) && updated) || newerDraft) {
    renderNodes();
    showToastNotification('已保留其他窗口更新的转录。');
    return true;
  }
  target.imageUrl = imageUrl;
  if (data.ok) {
    const text = withoutImageData(data.analysis).trim();
    const model = typeof data.model_used === 'string' ? data.model_used : '';
    if (isManual(target)) {
      target.ocrDraft = text;
      target.ocrDraftModel = model;
      showToastNotification('已保留手工编辑。可在切片详情中对照新转录。');
    } else {
      setTranscription(target, text, model);
    }
    updateStatus('已收到视觉模型转录，请对照截图核验。');
  } else {
    if (!isManual(target) && target.ocrStatus !== 'done') target.ocrStatus = 'failed';
    updateStatus('识别未完成，已保留截图及原有内容。');
    showEngineDiagnosticModal(data);
  }
  const saved = saveGraph();
  renderNodes();
  requestAnimationFrame(() => renderEdges());
  const editor = document.getElementById('node-edit-excerpt');
  if (editor && selectedNodeId === nodeId && document.activeElement?.closest('#inspector-content textarea, #inspector-content input')) {
    if (isManual(target)) renderOcrDraft(target);
    else editor.value = materialText(target);
  } else if (selectedNodeId === nodeId || !document.activeElement?.closest('#inspector-content')) {
    updateContextInspector();
  }
  return await saved && data.ok;
}

async function loadSessionsListOnly() {
  const session = workspace;
  try {
    const data = await requestJson('/api/sessions');
    if (workspace !== session) return;
    sessionsList = data.sessions;
    const current = sessionsList.find(row => row.id === currentSessionId);
    if (current) graph.project = current.title;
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
        <span class="session-node-tag">${s.unavailable ? "文件不可读" : (s.nodeCount || 0) + " 个节点"}</span>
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
        handleDeleteSession(s);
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
  const moving = action === 'switch' || action === 'new' ||
    (action === 'delete' && payload.sessionId === currentSessionId);
  switching = true;
  document.body.inert = true;
  try {
    if (moving && !await finishPendingOcr()) return;
    if (breakpointSaveTimer) rememberReadingPosition();
    if (!await saveGraph(false)) return;
    const result = await requestJson(`/api/sessions/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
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

function downloadSession() {
  if (!workspace || switching) return;
  const file = new Blob([JSON.stringify(workspace.recoverySnapshot())], { type: 'application/json' });
  const link = document.createElement('a');
  link.download = `${currentSessionId}-backup.json`;
  link.href = URL.createObjectURL(file);
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

async function restoreSessionFile(file) {
  if (!file || switching || !workspace) return;
  const source = workspace;
  try {
    if (file.size > 64 * 1024 * 1024) throw new Error('副本超过 64 MiB。');
    const snapshot = JSON.parse(await file.text());
    if (!Array.isArray(snapshot?.nodes) || !Array.isArray(snapshot?.edges)) {
      throw new Error('请选择包含节点和连线的课题 JSON 文件。');
    }
    if (source !== workspace || switching) return;
    const name = typeof snapshot.project === 'string' && snapshot.project.trim() || '未命名课题';
    const title = name + '（恢复副本）';
    if (confirm(`将恢复为新课题“${title}”，共 ${snapshot.nodes.length} 个节点。不会覆盖现有课题。继续吗？`)) {
      await sessionAction('new', { title, graph: snapshot });
    }
  } catch (error) {
    alert(error instanceof SyntaxError ? '文件不是有效的 JSON 副本。' : error.message);
  }
}

async function handleCreateNewSession() {
  const title = prompt("请输入新研究课题名称", "新探索课题");
  if (title !== null) return sessionAction('new', { title: title.trim() });
}

async function handleRenameSession(sessionId, oldTitle) {
  const title = prompt("重命名研究课题", oldTitle)?.trim();
  if (title && title !== oldTitle) return sessionAction('rename', { sessionId, title, expectedTitle: oldTitle });
}

async function handleDeleteSession({ id, title, revision }) {
  if (sessionsList.length <= 1) return alert("至少保留一个研究课题。");
  if (confirm(`确定要彻底删除研究课题【${title}】吗？该操作不可撤销。`)) {
    return sessionAction('delete', { sessionId: id, expected: { title, revision } });
  }
}

// 交互事件监听器
function setupEventListeners() {
  const container = document.getElementById('canvas-container');

  const empty = document.getElementById('empty-workspace');
  empty.onmousedown = event => event.stopPropagation();
  empty.onclick = event => event.stopPropagation();
  document.getElementById('empty-add-question').onclick = () => document.getElementById('btn-add-question').click();
  document.getElementById('empty-open-reader').onclick = () => document.getElementById('btn-toggle-reader').click();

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
        markGraphDirty();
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
              const sNode = graph.nodes.find(n => n.id === targetEdge.source);
              const sTitle = sNode ? (sNode.title || sNode.id) : targetEdge.source;
              deleteEdge(targetEdge.id);
              showToastNotification(`已切除与【${escapeHtml(sTitle)}】的连线`, () => undoGraph());
              return;
            }
          }

          // 3. 甩到空白画布处松手：直接拔断！
          if (state.pulledEdge) {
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
    zoomCanvas(e.deltaY < 0 ? zoomFactor : 1 / zoomFactor, mouseX, mouseY);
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
    setTimeout(() => {
      if (selectedNodeId !== newId || activeTab !== 'inspector' || !drawer.classList.contains('open')) return;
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
      // Selecting the new card opens the inspector. Keep its controls to the left of it.
      const available = window.innerWidth - drawer.offsetWidth;
      const screenCenter = screenToWorld((available > 0 ? available : window.innerWidth) / 2, window.innerHeight / 2.5);
      if (!appendGraphNode({
        id: newId,
        kind: 'tracer',
        tracer: 'socket_lifecycle',
        ...tracerDefaults.socket_lifecycle,
        width: 740,
        x: screenCenter.x - 370,
        y: Math.max(40, screenCenter.y - 120)
      })) return;
      updateStatus("已创建微观系统沙盒卡片！");
    };
  }

  const btnCloseCodeModal = document.getElementById('btn-close-code-modal');
  if (btnCloseCodeModal) btnCloseCodeModal.onclick = () => closeCodeModal();

  const btnCancelCodeModal = document.getElementById('btn-cancel-code-modal');
  if (btnCancelCodeModal) btnCancelCodeModal.onclick = () => closeCodeModal();

  const btnPasteClipboard = document.getElementById('btn-paste-clipboard');
  if (btnPasteClipboard) {
    btnPasteClipboard.onclick = () => pasteCode(false);
  }

  const btnSubmitCodeModal = document.getElementById('btn-submit-code-modal');
  if (btnSubmitCodeModal) {
    btnSubmitCodeModal.onclick = () => {
      const title = (document.getElementById('code-modal-title')?.value || '').trim();
      const lang = (document.getElementById('code-modal-lang')?.value || 'c').trim();
      const citation = (document.getElementById('code-modal-citation')?.value || '').trim();
      const content = document.getElementById('code-modal-content').value;
      const targetId = document.getElementById('code-modal-target-node')?.value;

      if (!content.trim()) {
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
      name: '本地服务',
      api_base: 'http://127.0.0.1:8045/v1',
      model: 'local-model',
      vision_model: '',
      hint: '请先启动本地 OpenAI 兼容服务，按实际配置填写接口地址、模型 ID 和可选密钥。',
      linkText: '',
      linkUrl: '#',
      models: [{ id: 'local-model', name: 'local-model（示例 ID）' }],
      vision_models: []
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
  const visionSelect = document.getElementById('cfg-vision-model-select');
  const customVisionBox = document.getElementById('cfg-custom-vision-model-box');
  const customVisionInput = document.getElementById('cfg-custom-vision-model-input');
  const customVisionOption = new Option('手动输入视觉模型 ID…', '__custom__');

  function selectedVisionModel() {
    return customVisionOption.selected ? customVisionInput.value.trim() : visionSelect.value;
  }

  visionSelect.addEventListener('change', () => {
    customVisionBox.hidden = !customVisionOption.selected;
    if (!customVisionBox.hidden) customVisionInput.focus();
  });

  // 专属服务商模型下拉渲染引擎
  function populateModelOptions(pKey, targetModel, targetVision, fetchedOnlineModels = null) {
    const preset = PROVIDER_PRESETS[pKey] || PROVIDER_PRESETS.localproxy;
    const modelSelect = document.getElementById('cfg-model-select');
    const modelBadge = document.getElementById('cfg-model-badge');
    const customBox = document.getElementById('cfg-custom-model-box');
    const customInput = document.getElementById('cfg-custom-model-input');

    if (modelBadge) {
      modelBadge.innerText = pKey === 'localproxy' ? '本地服务' : `${preset.name} 专属模型库`;
    }

    if (modelSelect) {
      let html = '';
      
      // 1. 服务商专属官方推荐模型
      html += `<optgroup label="${preset.name} 预设模型">`;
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
      const keepEditing = fetchedOnlineModels && customVisionOption.selected;
      let vHtml = `<option value="">使用主模型（需支持图片输入）</option>`;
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
      visionSelect.add(customVisionOption);
      if (keepEditing) {
        customVisionOption.selected = true;
      } else {
        customVisionInput.value = vision;
        visionSelect.value = vision;
      }
      customVisionBox.hidden = !customVisionOption.selected;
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
    
    modal.showModal();
  };

  window.closeEngineDiagnosticModal = () => {
    const modal = document.getElementById('engine-diag-modal');
    if (modal) modal.close();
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
          const curVision = selectedVisionModel();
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
    const model = currentConfig.model || PROVIDER_PRESETS.localproxy.model;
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
    settingsModal.showModal();
    return true;
  };

  const btnOpenSettings = document.getElementById('btn-open-settings');
  if (btnOpenSettings) btnOpenSettings.onclick = openSettingsHandler;

  const btnStatusPill = document.getElementById('btn-status-pill');
  if (btnStatusPill) btnStatusPill.onclick = openSettingsHandler;

  function closeSettings() {
    invalidateProbeResults();
    resetKeyInput();
    settingsModal.close();
  }
  document.getElementById('btn-close-settings').onclick = closeSettings;
  document.getElementById('btn-cancel-settings').onclick = closeSettings;

  const btnSaveSettings = document.getElementById('btn-save-settings');
  btnSaveSettings.onclick = async () => {
    const api_base = document.getElementById('cfg-api-base').value.trim();
    const model = selectedModel();
    if (!model) return alert('请填写主模型名称');
    if (!api_base) return alert('请填写接口基址');
    const vision_model = selectedVisionModel();
    const temperature = parseFloat(tempSlider?.value || '0.3');
    const payload = { api_base, model, vision_model, temperature, ...keyUpdate() };
    const revision = settingsRevision;
    btnSaveSettings.disabled = true;

    try {
      const res = await fetch('/api/config', {
        method: 'POST',
        headers: modelHeaders(),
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
  function zoomInCenter(factor) {
    const area = canvasViewport();
    zoomCanvas(factor, area.width / 2, area.height / 2);
  }
  document.getElementById('btn-zoom-in').onclick = () => zoomInCenter(1.15);
  document.getElementById('btn-zoom-out').onclick = () => zoomInCenter(1 / 1.15);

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
    inquiryModal.close();
    neighborhoodActiveContext = null;
    const banner = document.getElementById('inquiry-neighborhood-banner');
    if (banner) banner.style.display = 'none';
  };
  const btnCancelInquiry = document.getElementById('btn-cancel-inquiry');
  if (btnCancelInquiry) btnCancelInquiry.onclick = () => {
    inquiryModal.close();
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
    closeCardBtn.onclick = closeCardModal;
  }
  if (cardModal) {
    cardModal.addEventListener('click', (e) => {
      if (e.target === cardModal) closeCardModal();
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
  document.getElementById('btn-export-session').onclick = downloadSession;
  const backup = document.getElementById('session-file');
  document.getElementById('btn-import-session').onclick = () => backup.click();
  backup.onchange = () => {
    const file = backup.files[0];
    backup.value = '';
    restoreSessionFile(file);
  };

  // Native dialogs own keyboard focus. Escape uses the same cleanup as the close button.
  for (const modal of document.querySelectorAll('dialog.modal-backdrop')) {
    modal.addEventListener('cancel', event => {
      event.preventDefault();
      modal.querySelector('.modal-close-btn').click();
    });
  }

  // 全局快捷键与 Esc 键
  window.addEventListener('keydown', (e) => {
    if (e.isComposing || e.defaultPrevented || document.querySelector('dialog[open]')) return;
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

  // A rewire keeps the edge ID. A stale menu must never cut the new target.
  function currentIncoming() {
    if (!popover.isConnected) return false;
    const latest = graph.edges.filter(edge => edge.target === targetId);
    if (latest.length === incoming.length && latest.every((edge, i) => edge === incoming[i])) return true;
    closePortPopover();
    showToastNotification('流入依赖已变化，请重新打开菜单。');
    return false;
  }

  popover.querySelectorAll('.btn-cut, .port-in-popover-item').forEach(el => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!currentIncoming()) return;
      const edgeId = el.dataset.edgeId;
      if (edgeId) {
        const ed = (graph.edges || []).find(x => x.id === edgeId);
        const sNode = ed ? graph.nodes.find(n => n.id === ed.source) : null;
        const sTitle = sNode ? (sNode.title || sNode.id) : '上游';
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
      if (!currentIncoming()) return;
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
  if (!modal || modal.open) return;
  document.getElementById('code-modal-lang').value = 'c';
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

  modal.showModal();
  // Typing (including typing then clearing) takes priority over delayed clipboard reads.
  contentInput.oninput = () => { codePasteRequest++; };
  contentInput.focus();
  pasteCode(true);
}

function closeCodeModal() {
  codePasteRequest++;
  const modal = document.getElementById('code-modal');
  if (modal) modal.close();
}

let codePasteRequest = 0;
async function pasteCode(automatic) {
  const request = ++codePasteRequest;
  const session = workspace;
  const content = document.getElementById('code-modal-content');
  const title = document.getElementById('code-modal-title');
  const lang = document.getElementById('code-modal-lang');
  const initialLanguage = lang.value;
  try {
    const text = await navigator.clipboard.readText();
    if (session !== workspace || request !== codePasteRequest || !text.trim()) return;
    content.value = text;
    // A keyword in a snippet provides no evidence about a book or page number.
    if (lang.value === initialLanguage) {
      if (/^\s*(?:(?:async\s+)?def\s+\w+\s*\(|(?:from\s+[\w.]+\s+)?import\s+\w+)/m.test(text)) {
        lang.value = 'python';
        if (!title.value) title.value = 'Python 算法实现片段';
      } else if (/%rax|movq|pushq|callq|\$0x/i.test(text)) {
        lang.value = 'assembly';
        if (!title.value) title.value = 'x86-64 汇编指令流片段';
      }
    }
    if (!automatic) updateStatus("已从剪贴板粘贴源码！");
  } catch {
    if (!automatic && session === workspace && request === codePasteRequest) {
      alert("无法直接访问系统剪贴板，请使用 Ctrl+V 手动粘贴。");
    }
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
  let selectionOrigin = null;
  let selectionWorkspace = null;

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

    // 文献阅读器使用单独的批注工具栏，避免两个菜单同时遮挡选区。
    const validContainer = containerEl.closest('.card-modal-body, #inspector-content');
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

    const range = selection.getRangeAt(0);
    const rich = validContainer.querySelectorAll('[data-equation], .code-block-wrapper');
    currentSelectionText = Array.from(rich).some(el => range.intersectsNode(el))
      ? (markdownQuote(validContainer, range)?.text || text) : text;
    selectionWorkspace = workspace;
    const source = graph.nodes.find(n => n.id === currentSelectionNodeId);
    const type = containerEl.closest('[data-model-answer]') ? 'answer'
      : source && isSlice(source) ? 'ocr' : 'canvas';
    selectionOrigin = source && (excerptOrigin(source) || { kind: type, node_id: source.id });
    btnMaterial.disabled = !selectionOrigin;
    if (selectionOrigin) btnMaterial.title = `存为独立的${excerptLabel(selectionOrigin)}，不会连回来源节点（快捷键 E）`;

    try {
      const rect = range.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        toolbar.style.display = 'none';
        return;
      }

      const posX = Math.max(100, Math.min(window.innerWidth - 100, rect.left + rect.width / 2));
      let posY = rect.top;

      if (toolbar.parentElement !== (cardModal || document.body)) {
        (cardModal || document.body).appendChild(toolbar);
      }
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

  // 复制完成后仅更新对应选区。
  btnCopy.onclick = async (e) => {
    e.stopPropagation();
    const text = currentSelectionText;
    if (!await copyCardText(text) || text !== currentSelectionText) return;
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
    if (cardModal) closeCardModal();

    const node = graph.nodes.find(n => n.id === currentSelectionNodeId) || graph.nodes.find(n => n.id === selectedNodeId);
    if (node) {
      selectNode(node.id);
      openConceptInquiryModal(node, currentSelectionText);
    } else {
      alert("请先选择一个上游课题节点！");
    }
  };

  // New excerpts remain independent until the user connects them.
  btnMaterial.onclick = (e) => {
    e.stopPropagation();
    toolbar.style.display = 'none';
    if (!selectionOrigin || selectionWorkspace !== workspace) return;
    const sourceNode = graph.nodes.find(n => n.id === currentSelectionNodeId);
    if (!sourceNode) return;
    
    const newId = `n_mat_${Date.now()}`;
    const posX = (sourceNode.x ?? 100) + 400;
    const posY = (sourceNode.y ?? 100) + 60;

    const newMat = {
      id: newId,
      kind: 'material',
      title: currentSelectionText.slice(0, 14) + (currentSelectionText.length > 14 ? '...' : ''),
      excerpt: currentSelectionText,
      excerpt_origin: selectionOrigin,
      citation: `${excerptLabel(selectionOrigin)} · #${selectionOrigin.node_id}`,
      x: posX,
      y: posY
    };

    if (!appendGraphNode(newMat)) return;
    if (document.getElementById('card-modal').open) closeCardModal();

    updateStatus(`已保存独立的${excerptLabel(selectionOrigin)}，连接到其他问题后可作参考。`);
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

    if (e.isComposing || document.querySelector('dialog[open]:not(#card-modal)')) return;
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
  const origin = excerptOrigin(node);
  badgeEl.className = `node-badge badge-${node.kind}`;
  badgeEl.innerText = isSlice(node) ? '图表切片' : origin ? excerptLabel(origin) : (kindNames[node.kind] || node.kind);

  document.getElementById('modal-card-title').innerText = node.title || '学术节点详情';
  document.getElementById('modal-card-id').innerText = `#${node.id}`;

  const bodyEl = document.getElementById('modal-card-body');
  if (node.kind === 'material') {
    bodyEl.innerHTML = `
      ${isSlice(node) ? renderSlice(node, true) : ''}
      <blockquote style="font-size: 15px; line-height: 1.8; color: #a7f3d0; border-left: 4px solid #34d399; padding-left: 14px; background: rgba(16, 185, 129, 0.08); border-radius: 0 8px 8px 0;">
        ${renderMarkdown(materialText(node))}
      </blockquote>
      ${origin ? `<p>摘自节点 #${escapeHtml(origin.node_id)}，仅供参考，请对照原文核验。</p>` : ''}
      ${node.citation ? `<div class="citation-chip" style="margin-top: 16px; font-size: 12.5px; padding: 4px 12px;">出处: ${escapeHtml(node.citation)}</div>` : ''}
    `;
  } else if (node.kind === 'source_code') {
    bodyEl.innerHTML = `
      <div class="code-block-wrapper" style="margin-top: 0;">
        <div class="code-block-header">
          <span class="code-lang-tag">${escapeHtml((node.language || 'c').toUpperCase())}</span>
          <button class="code-copy-btn" type="button" data-copy-snippet>复制代码片段</button>
        </div>
        <pre class="code-pre" style="max-height: 480px; font-size: 13px;"><code>${highlightCode(sourceText(node), node.language || 'c')}</code></pre>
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
    fullscreenTracer = tracerCards.get(node.id);
    if (fullscreenTracer) {
      fullscreenTracer.host.className = 'tracer-fullscreen-host';
      bodyEl.replaceChildren(fullscreenTracer.host);
    }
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
      <div class="markdown-body" data-model-answer style="font-size: 13.5px; line-height: 1.75;">
        ${answerHistory(node)}
        ${node.response ? renderMarkdown(node.response) : '<p style="color: #64748b; font-style: italic;">(该节点暂未生成解答，可在右侧审查器中生成回答)</p>'}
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
  document.getElementById('modal-btn-copy').onclick = async () => {
    const code = node.kind === 'source_code' ? sourceText(node) : node.code;
    const fullText = `# ${node.title || node.id}\n\n` +
      (origin ? `${excerptLabel(origin)} · 来源 #${origin.node_id}，仅供参考\n\n` : '') +
      (node.question ? `**课题问题**: ${node.question}\n\n` : '') +
      (isSlice(node) ? `${sliceLabel(node)}\n\n${materialText(node)}\n\n出处: ${node.citation || ''}\n\n` :
        node.excerpt ? `> ${node.excerpt}\n\n出处: ${node.citation || ''}\n\n` : '') +
      (code ? `\`\`\`${node.language || 'c'}\n${code}\n\`\`\`\n\n出处: ${node.citation || ''}\n\n` : '') +
      (node.disassembly ? `### 反汇编\n\`\`\`assembly\n${node.disassembly}\n\`\`\`\n\n` : '') +
      (node.response ? `### 推演结论\n\n${node.response}` : '');
    if (await copyCardText(fullText)) alert("已将卡片 Markdown 全文复制到剪贴板！");
  };

  modal.showModal();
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

function canvasViewport() {
  const container = document.getElementById('canvas-container');
  const panel = drawer.classList.contains('open') ? drawer.offsetWidth : 0;
  const width = container.clientWidth - panel;
  return { width: width > 100 ? width : container.clientWidth, height: container.clientHeight };
}

function zoomCanvas(factor, x, y) {
  const oldZoom = zoom;
  // Zooming out after fitting a very large graph must not zoom back in.
  zoom = Math.max(Math.min(0.05, zoom), Math.min(2.5, zoom * factor));
  pan.x = x - (x - pan.x) * (zoom / oldZoom);
  pan.y = y - (y - pan.y) * (zoom / oldZoom);
  world.style.transform = `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`;
  updateZoomIndicator();
}

// Reserve room for the bottom controls and the open reading drawer.
function fitView() {
  if (!nodeElements.size) return;
  const { width, height } = canvasViewport();
  const availW = Math.max(1, width - 48);
  const availH = Math.max(1, height - 96);
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const el of nodeElements.values()) {
    minX = Math.min(minX, el.offsetLeft);
    minY = Math.min(minY, el.offsetTop);
    maxX = Math.max(maxX, el.offsetLeft + el.offsetWidth);
    maxY = Math.max(maxY, el.offsetTop + el.offsetHeight);
  }
  const graphW = Math.max(1, maxX - minX);
  const graphH = Math.max(1, maxY - minY);
  zoom = Math.min(availW / graphW, availH / graphH, 1);
  pan.x = 24 - minX * zoom + (availW - graphW * zoom) / 2;
  pan.y = 24 - minY * zoom + (availH - graphH * zoom) / 2;
  world.style.transform = `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`;
  updateZoomIndicator();
  renderEdges();
}

function updateZoomIndicator() {
  const el = document.getElementById('zoom-indicator');
  if (el) el.innerText = zoom < 0.01 ? '<1%' : `${Math.round(zoom * 100)}%`;
}

function deleteNode(id) {
  if (confirm(`确定删除节点 #${id} 吗？`)) {
    cancelOcr(id);
    graphHistory.length = 0;
    graph.nodes = graph.nodes.filter(n => n.id !== id);
    graph.edges = graph.edges.filter(e => e.source !== id && e.target !== id);
    if (selectedNodeId === id) selectedNodeId = null;
    updateContextInspector(true);
    saveGraph();
    renderNodes();
    requestAnimationFrame(() => renderEdges());
  }
}

function deleteEdge(id) {
  deleteEdges(new Set([id]));
}

function deleteEdges(ids, recordHistory = true) {
  if (recordHistory) pushGraphHistory(ids);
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
    const raw = currentConfig.vision_model || currentConfig.model;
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
  // Keep CRLF together before wrapping line comments in syntax spans.
  code = code.replace(/\r\n?/g, '\n');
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

    strings.forEach((s, i) => { str = str.replace(`___STR${i}___`, () => s); });
    comments.forEach((c, i) => { str = str.replace(`___COMM${i}___`, () => c); });
    return str;
  } else if (safeLang === 'assembly' || safeLang === 'asm' || safeLang === 'x86' || safeLang === 'x86_64') {
    str = str.replace(/\b(movq|movl|movw|movb|pushq|popq|callq|call|retq|ret|jmp|je|jne|js|jns|jg|jge|jl|jle|ja|jae|jb|jbe|test|testq|testl|cmp|cmpq|cmpl|addq|addl|subq|subl|leaq|leal|xorq|xorl|andq|andl|orq|orl|nop|syscall|int)\b/gi, '<span class="tok-kw">$1</span>');
    str = str.replace(/(%[a-z0-9]+)/gi, '<span class="tok-reg">$1</span>');
    str = str.replace(/(\$(?:0x[0-9a-fA-F]+|\d+))/g, '<span class="tok-num">$1</span>');
    str = str.replace(/(#[^\n]*|\/\/[^\n]*)/g, '<span class="tok-comm">$1</span>');
    return str;
  } else if (['python', 'py', 'bash', 'sh', 'shell'].includes(safeLang)) {
    // Separate strings/comments before inserting spans. Running the Python
    // keyword matcher over generated HTML would also highlight its "class".
    const python = safeLang === 'python' || safeLang === 'py';
    const keywords = python
      ? /\b(def|class|import|from|return|if|elif|else|while|for|in|try|except|finally|with|as|pass|break|continue|lambda|yield|async|await|None|True|False|is|not|and|or)\b/g
      : /\b(echo|cd|ls|export|source|if|then|fi|elif|else|for|in|do|done|while|case|esac|exit|set|shift)\b/g;
    return code.split(/(#[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')/g).map((part, index) => {
      const text = escapeHtml(part);
      if (index % 2) {
        const type = part.startsWith('#') ? 'comm' : 'str';
        return '<span class="tok-' + type + '">' + text + '</span>';
      }
      const marked = text.replace(keywords, '<span class="tok-kw">$1</span>');
      return python ? marked.replace(/\b(0x[0-9a-fA-F]+|\d+)\b/g, '<span class="tok-num">$1</span>') : marked;
    }).join('');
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

function sourceText(node) {
  return node.code ?? node.content ?? '';
}

async function copyCardText(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Respect a rejected clipboard request, and keep the original selection.
    }
  } else {
    const field = document.createElement('textarea');
    const previous = document.activeElement;
    field.value = text;
    field.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
    (previous?.closest('dialog[open]') || document.body).appendChild(field);
    try {
      field.select();
      if (document.execCommand('copy')) return true;
    } catch {
      // The browser does not support legacy copying.
    } finally {
      field.remove();
      previous?.focus({ preventScroll: true });
    }
  }
  alert("复制失败，请手动选择复制。");
  return false;
}

window.copySnippetText = async function(nodeId, event) {
  if (event) event.stopPropagation();
  const node = graph.nodes.find(n => n.id === nodeId);
  if (!node) return;
  if (await copyCardText(sourceText(node))) updateStatus("已复制源码片段至剪贴板！");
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
  document.body.inert = false;
  const dialog = document.createElement('dialog');
  dialog.className = 'startup-error';
  dialog.innerHTML = `<h2>无法打开工作区</h2><p></p>
    <button type="button" class="btn btn-primary">重新载入</button>
    <button type="button" class="btn">新建空白课题</button>`;
  const message = dialog.querySelector('p');
  message.textContent = error.message;
  const [retry, create] = dialog.querySelectorAll('button');
  retry.onclick = () => window.location.reload();
  create.hidden = !sessionsList.length;
  create.onclick = async () => {
    create.disabled = true;
    try {
      await requestJson('/api/sessions/new', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '新研究课题' })
      });
      window.location.reload();
    } catch (err) {
      message.textContent = err.message;
      create.disabled = false;
    }
  };
  dialog.oncancel = event => event.preventDefault();
  document.body.append(dialog);
  dialog.showModal();
}).finally(() => { document.body.inert = false; });
