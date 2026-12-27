/**
 * AxiomFlow Sugiyama / Topological Rank Auto-Layout Algorithm
 * 依据科研因果逻辑实现有向无环图分层、重心启发式连线交叉最小化与包围盒防重叠排布
 */
import { buildDag } from './dag.js';

export function calculateSugiyamaLayout(nodes, edges, options = {}) {
  const { incoming, outgoing, order } = buildDag(nodes, edges);
  if (!nodes.length) return { positions: {}, bounds: { width: 0, height: 0 } };

  const {
    nodeWidth = 360,
    hGap = 130,
    vGap = 36,
    startX = 60,
    startY = 60,
    domHeightsMap = {},
    domWidthsMap = {}
  } = options;

  // 一次读取卡片尺寸，供排序、列宽和最终坐标共同使用。
  const sizes = new Map();
  for (const node of nodes) {
    const defaultW = ['source_code', 'hardware_probe'].includes(node.kind) ? 440 : nodeWidth;
    const defaultH = node.kind === 'material' ? 200 : 260;
    sizes.set(node.id, {
      width: Number(domWidthsMap[node.id]) || Number(node.width) || defaultW,
      height: Math.max(160, Number(domHeightsMap[node.id]) || defaultH)
    });
  }

  // 层级分配 (Layer Assignment / Rank Calculation)
  const ranks = new Map();
  const isGrounding = n => n.kind === 'material' || n.kind === 'source_code' || n.kind === 'hardware_probe' || n.id.startsWith('n_mat') || n.id.startsWith('n_snip') || n.id.startsWith('n_code') || n.id.startsWith('n_probe');
  const hasGrounding = nodes.some(isGrounding);

  // 初始基准层判定
  nodes.forEach(n => {
    if (isGrounding(n)) {
      ranks.set(n.id, 0);
    } else if (n.kind === 'question') {
      // 若包含实证素材，则核心课题从 Layer 1 开始；否则从 Layer 0 开始
      ranks.set(n.id, hasGrounding ? 1 : 0);
    } else {
      ranks.set(n.id, hasGrounding ? 2 : 1);
    }
  });

  // 拓扑序确保每个前驱已确定层级，无需反复遍历全部连线。
  for (const source of order) {
    for (const { target } of outgoing.get(source)) {
      ranks.set(target, Math.max(ranks.get(target), ranks.get(source) + 1));
    }
  }

  // 3. 将节点归类到对应层级桶
  const layerBuckets = new Map();
  nodes.forEach(n => {
    const r = ranks.get(n.id) || 0;
    if (!layerBuckets.has(r)) layerBuckets.set(r, []);
    layerBuckets.get(r).push(n);
  });

  const sortedLayerKeys = Array.from(layerBuckets.keys()).sort((a, b) => a - b);

  // 4. 重心启发式排序 (Barycenter Ordering) 减少连线交叉
  // 先排 Layer 0
  if (sortedLayerKeys.length > 0) {
    const layer0 = layerBuckets.get(sortedLayerKeys[0]);
    layer0.sort((a, b) => {
      // 提取引用页码或原 Y 坐标排序
      const aPage = extractPageNum(a);
      const bPage = extractPageNum(b);
      if (aPage !== bPage) return aPage - bPage;
      return (a.y || 0) - (b.y || 0);
    });
  }

  // 从前向后逐层基于前驱节点重心排布
  const tempYMap = new Map();
  sortedLayerKeys.forEach(layerIdx => {
    const layerNodes = layerBuckets.get(layerIdx);
    if (layerIdx > 0 && layerNodes.length > 1) {
      const centers = new Map();
      for (const node of layerNodes) {
        const parents = incoming.get(node.id);
        const center = parents.length
          ? parents.reduce((sum, e) => sum + tempYMap.get(e.source), 0) / parents.length
          : (node.y || 0);
        centers.set(node.id, center);
      }
      layerNodes.sort((a, b) => centers.get(a.id) - centers.get(b.id));
    }

    // 记录本层基准 Y 供下一层计算重心
    let currY = startY;
    layerNodes.forEach(n => {
      const h = sizes.get(n.id).height;
      tempYMap.set(n.id, currY + h / 2);
      currY += h + vGap;
    });
  });

  // 5. 坐标精准赋值与包围盒计算（动态列宽累加，彻底规避宽卡片与后续列重叠）
  const columnWidths = new Map();
  const columnHeights = new Map();
  let maxColumnHeight = 0;

  sortedLayerKeys.forEach((layerIdx, colIndex) => {
    const layerNodes = layerBuckets.get(layerIdx);
    let maxW = nodeWidth;
    let totalHeight = 0;
    layerNodes.forEach(n => {
      const { width, height: h } = sizes.get(n.id);
      maxW = Math.max(maxW, width);
      totalHeight += h + vGap;
    });
    columnWidths.set(colIndex, maxW);
    totalHeight = Math.max(0, totalHeight - vGap);
    columnHeights.set(colIndex, totalHeight);
    if (totalHeight > maxColumnHeight) maxColumnHeight = totalHeight;
  });

  // 计算每列起始 colX (动态累加前列最大宽度 + 水平间距)
  const columnXMap = new Map();
  let accumulatedX = startX;
  sortedLayerKeys.forEach((layerIdx, colIndex) => {
    columnXMap.set(colIndex, accumulatedX);
    const colW = columnWidths.get(colIndex) || nodeWidth;
    accumulatedX += colW + hGap;
  });

  const positions = Object.create(null);
  let maxX = startX;
  let maxY = startY;

  sortedLayerKeys.forEach((layerIdx, colIndex) => {
    const layerNodes = layerBuckets.get(layerIdx);
    const colX = columnXMap.get(colIndex);
    const colHeight = columnHeights.get(colIndex) || 0;
    
    // 微调纵向对齐（居中或自顶向下平滑分布）
    let currY = startY;
    if (colHeight < maxColumnHeight * 0.5 && layerNodes.length <= 2) {
      currY = startY + (maxColumnHeight - colHeight) * 0.15;
    }

    layerNodes.forEach(n => {
      const { width: w, height: h } = sizes.get(n.id);
      positions[n.id] = {
        x: Math.round(colX),
        y: Math.round(currY),
        width: w,
        height: h
      };
      if (colX + w > maxX) maxX = colX + w;
      if (currY + h > maxY) maxY = currY + h;
      currY += h + vGap;
    });
  });

  return {
    positions,
    bounds: {
      minX: startX,
      minY: startY,
      maxX,
      maxY,
      width: maxX - startX,
      height: maxY - startY
    }
  };
}

function extractPageNum(node) {
  const text = (node.title || '') + ' ' + (node.citation || '') + ' ' + (node.question || '') + ' ' + (node.content || '');
  const match = text.match(/P\.(\d+)/i) || text.match(/第\s*(\d+)\s*页/i);
  return match ? parseInt(match[1], 10) : 9999;
}
