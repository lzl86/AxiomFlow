/**
 * ThoughtDAG Context Compiler
 * 移植自 ThoughtDAG 核心算法：Wires are the context.
 * 逆向后序遍历 (Post-order DFS) 入边，将图结构编译为确定性上下文数据包。
 */
import { walkUpAncestors } from './dag.js';
import { isSlice, sliceLabel, sliceTranscription, withoutImageData } from './ocr.js';
export { walkUpAncestors };

/**
 * 将祖先节点集合按语义类型进行分区分流 (Partitioning)
 */
export function partitionContext(targetNodeId, nodes, edges) {
  const { ordered } = walkUpAncestors(targetNodeId, nodes, edges);

  // 后序遍历的最后一项是目标节点。
  const targetNode = ordered.pop();

  const materials = [];
  const codes = [];
  const probes = [];
  const references = [];
  const chainTurns = [];

  const directReferences = new Set(edges
    .filter(e => e.target === targetNodeId && e.kind === 'dashed')
    .map(e => e.source));

  for (const node of ordered) {
    if (node.kind === 'material') {
      materials.push(node);
    } else if (node.kind === 'source_code') {
      codes.push(node);
    } else if (node.kind === 'hardware_probe') {
      probes.push(node);
    } else if (directReferences.has(node.id)) {
      references.push(node);
    } else {
      chainTurns.push(node);
    }
  }

  return {
    materials,
    codes,
    probes,
    references,
    chainTurns,
    targetNode
  };
}

// Editing a question marks it pending. Its previous answer belongs to the old question.
function answerForContext(node) {
  if (node.status === 'stale') return '(依据已变化，旧回答未纳入)';
  if (node.status === 'pending' || node.status === 'generating') return '(等待新解答)';
  return node.response || '(暂无结论)';
}

// Annotation questions can carry both a selected passage and a personal note.
// Keep these separate, including for legacy annotation cards and follow-ups.
function annotationQuote(node) {
  if (!node || node.source_anchor || !(node.annotation_ref || node.id?.startsWith('n_ann_'))) return '';
  const note = node.annotation_note?.trim();
  const extra = note && note !== node.question?.trim() ? `个人笔记（非原文）：${note}\n` : '';
  return `【批注原文 · ${node.citation || '未记录出处'}】\n${node.excerpt || '(未保存原文)'}\n${extra}`;
}

// Older selections from the inspector or an answer were saved with a reverse
// link into the source node and a generated citation, but no provenance field.
export function excerptOrigin(node) {
  if (node.kind !== 'material') return null;
  if (node.excerpt_origin) return node.excerpt_origin;
  if (!node.id?.startsWith('n_mat_')) return null;
  const legacy = /^提取自 #(.+?) \(/.exec(node.citation || '');
  return legacy ? { kind: 'canvas', node_id: legacy[1] } : null;
}

export function excerptLabel(origin) {
  if (origin.kind === 'answer') return '回答摘录';
  if (origin.kind === 'ocr') return '转录摘录';
  return '画布摘录';
}

// Overlapping neighborhoods often carry several identical pages. Only split
// snapshots whose metadata agrees with every header produced by evidence.py.
function readingBlocks(anchor) {
  if (!anchor?.excerpt?.trim()) return [];
  const pages = anchor.included_pages;
  const blocks = anchor.excerpt.split(/\n\n(?=^=== 第 \d+ 页 ===$)/m);
  return Array.isArray(pages) && pages.length === blocks.length &&
    blocks.every((text, i) => text.startsWith(`=== 第 ${pages[i]} 页 ===\n`))
    ? blocks : [anchor.excerpt];
}

function upstreamReadings(nodes, targetNode) {
  const seen = new Set();
  function uniqueBlocks(anchor) {
    return readingBlocks(anchor).filter(text => {
      const key = JSON.stringify([anchor.doc_name, text]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
  // The server attaches the target's own snapshot exactly once.
  uniqueBlocks(targetNode?.source_anchor);
  const readings = [];
  for (const node of nodes) {
    const anchor = node.source_anchor;
    const parts = uniqueBlocks(anchor);
    if (!parts.length) continue;
    const unit = anchor.lines_per_page ? `（每 ${anchor.lines_per_page} 行一页）` : '';
    readings.push(`[上游研读 #${node.id} · ${anchor.doc_name || '未记录文献名'} · 目标页 ${anchor.target_page || '?'}${unit}]\n${parts.join('\n\n')}`);
  }
  return readings;
}

/**
 * 编译成最终输入模型的纯净 Context Prompt
 */
export function compilePrompt(partition) {
  const { materials, codes = [], probes = [], references, chainTurns, targetNode } = partition;
  const sections = [];

  // 1. 文献素材块 (Materials)
  const passages = [], slices = [], selections = [];
  const present = new Set([targetNode, ...chainTurns, ...references, ...materials, ...codes, ...probes].map(n => n?.id));
  for (const m of materials) {
    if (isSlice(m)) {
      if (sliceTranscription(m)) slices.push(m);
      continue;
    }
    const origin = excerptOrigin(m);
    // Avoid feeding a response back into its own question or reintroducing
    // a stale answer when the source is already present in this branch.
    if (!origin) passages.push(m);
    else if (!present.has(origin.node_id)) {
      selections.push(`[${excerptLabel(origin)} · 来源节点 #${origin.node_id}]\n${m.excerpt ?? m.content ?? ''}`);
    }
  }
  if (passages.length > 0) {
    sections.push("### 【客观文献与证据素材 (Grounding Materials)】");
    passages.forEach((m, idx) => {
      const cite = m.citation ? ` (${m.citation})` : '';
      const label = m.annotation_ref ? '文献批注' : (m.title || m.id);
      const note = m.annotation_note ? `\n个人笔记（非原文）：${m.annotation_note}` : '';
      sections.push(`[Evidence #${idx + 1}: ${label}${cite}]\n${m.excerpt ?? m.content ?? ''}${note}`);
    });
    sections.push("---");
  }

  const readings = upstreamReadings([...references, ...chainTurns], targetNode);
  if (readings.length) {
    sections.push('### 【上游研读原文】\n引用时注明文献和实际页码，区分原文、上游回答和个人推断。', ...readings, '---');
  }

  if (selections.length) {
    sections.push('### 【画布摘录】\n以下内容可能来自模型回答或个人笔记，仅供参考，不能作为文献原文或独立证据。', ...selections, '---');
  }

  if (slices.length) {
    sections.push("### 【图表转录与解读】\n以下文字可能包含识别或解释错误。请标明转录来源，勿当作文献原句或已核实的结果。");
    slices.forEach((m, idx) => {
      const source = m.ocrSource;
      const page = source?.doc_name ? source.doc_name + ' P.' + source.target_page : '';
      const defaultCitation = source && `${source.doc_name} (P.${source.target_page} 视觉切片)`;
      const cite = m.citation === defaultCitation ? page : [page, m.citation].filter(Boolean).join(' · ');
      sections.push(`[OCR #${idx + 1} · ${sliceLabel(m)} · ${cite || '未记录出处'}]\n${sliceTranscription(m)}`);
    });
    sections.push("---");
  }

  // 2. 底层源码与硬件探针公理实证 (Source Code & Hardware Probes)
  if (codes.length > 0 || probes.length > 0) {
    sections.push("### 【底层源码与硬件探针公理实证 (Source Code & Hardware Probes)】");
    codes.forEach((c, idx) => {
      const cite = c.citation ? ` (${c.citation})` : '';
      const lang = c.language ? c.language.toLowerCase().replace(/[^a-z0-9_]/g, '') : 'c';
      sections.push(`[Code Evidence #${idx + 1}: ${c.title || c.id}${cite}]\n\`\`\`${lang}\n${c.code ?? c.content ?? ''}\n\`\`\``);
    });
    probes.forEach((p, idx) => {
      const loc = p.location ? ` [断点位置: ${p.location}]` : '';
      let regStr = '';
      if (p.registers) {
        if (typeof p.registers === 'object') {
          regStr = Object.entries(p.registers).map(([k, v]) => `${k} = ${v}`).join('  |  ');
        } else {
          regStr = String(p.registers);
        }
      }
      sections.push(
        `[Hardware Probe #${idx + 1}: ${p.title || p.id}${loc}]\n` +
        `【通用寄存器状态】:\n${regStr || '(无寄存器记录)'}\n` +
        `【反汇编指令流 ($pc)】:\n\`\`\`assembly\n${p.disassembly || '(无汇编记录)'}\n\`\`\`\n` +
        `【栈顶内存 Dump ($rsp)】:\n\`\`\`text\n${p.stack || '(无堆栈记录)'}\n\`\`\`` +
        (p.notes ? `\n【调试断点备注】: ${p.notes}` : '')
      );
    });
    sections.push("---");
  }

  // 3. 外部隔离引用块 (Dashed Edge References)
  if (references.length > 0) {
    sections.push("### 【参考论断 (Reference Blocks)】");
    references.forEach((r, idx) => {
      sections.push(`[Reference #${idx + 1}: ${r.title || r.question || r.id}]\n${annotationQuote(r)}Q: ${r.question || ''}\nA: ${answerForContext(r)}`);
    });
    sections.push("---");
  }

  // 4. 主干逻辑链条 (Solid Edge Dialogue Chain)
  if (chainTurns.length > 0) {
    sections.push("### 【主干推演历史 (Conversation Chain)】");
    chainTurns.forEach((t, idx) => {
      sections.push(`[Turn #${idx + 1}]\n${annotationQuote(t)}提问: ${t.question || t.title || ''}\n结论: ${answerForContext(t)}`);
    });
    sections.push("---");
  }

  // 5. 当前目标问题与自适应推演指令
  sections.push("### 【当前待解答课题】");
  const qText = targetNode?.question || '';
  const quote = annotationQuote(targetNode);
  if (quote) sections.push(quote);
  sections.push(`${quote ? '个人提问' : '问题'}: ${qText}`);

  const hasSystemsEvidence = codes.length > 0 || probes.length > 0;
  const isSystemsKeyword = /\b(?:eval|fork)\s*\(|\b(?:sigchld|sigprocmask|setpgid|execve|race\s*conditions?)\b|并发竞态|信号掩码|进程组|寄存器|反汇编/i.test(qText);

  if (hasSystemsEvidence || isSystemsKeyword) {
    sections.push(`【底层微观机制与时序深度推导要求】：
请聚焦当前问题，说明关键步骤和因果关系。若涉及并发或信号，分析可能的执行顺序及竞态条件。若提供了源码、寄存器、反汇编或栈帧记录，请用具体内容核对推断，明确区分观测结果与假设。`);
  } else if (quote) {
    sections.push("【解答要求】：结合所标出的原文和出处解答，区分文献陈述与个人笔记，证据不足时说明缺失内容。");
  } else if (passages.length > 0) {
    sections.push("【解答要求】：引用具体文献片段时标明对应的 Evidence 编号及已提供的出处。区分原文、推论和未确定的信息，证据不足时说明缺失内容，不要虚构页码。");
  } else if (chainTurns.length > 0 || references.length > 0) {
    sections.push("【解答要求】：请结合上述上下文，通俗直观、深入浅出地解释该概念的核心定义、主要内涵与实际应用。请用通顺生动的语言帮助读者快速建立直观认知，无需堆砌复杂的底层数学公式与繁复的微观机理推导。");
  } else {
    sections.push("【解答要求】：请用清晰通俗、直观易懂的语言系统解释该课题的核心概念、基本原理与典型应用场景，重点在于帮助读者建立透彻直观的理解，无需展开复杂的底层物理机理与长篇数学公式推导。");
  }

  const fullText = withoutImageData(sections.join("\n\n"));
  // 简易 Token 预估（汉字约 1.5 token，英文约 0.75 token）
  const estimatedTokens = Math.round(fullText.length * 1.1);

  return {
    fullText,
    estimatedTokens,
    fingerprint: hashString(fullText)
  };
}

/**
 * 简易字符串指纹计算 (DJB2 变体)
 */
export function hashString(str) {
  let hash = 5381;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) + hash) + str.charCodeAt(i);
    hash |= 0;
  }
  return (hash >>> 0).toString(36);
}
