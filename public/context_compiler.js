/**
 * ThoughtDAG Context Compiler
 * 移植自 ThoughtDAG 核心算法：Wires are the context.
 * 逆向后序遍历 (Post-order DFS) 入边，将图结构编译为确定性上下文数据包。
 */
import { buildDag, DagError } from './dag.js';

/**
 * 拓扑后序 DFS 遍历所有连入节点的上游祖先
 */
export function walkUpAncestors(startId, nodes, edges) {
  const { nodesById, incoming } = buildDag(nodes, edges);
  if (!nodesById.has(startId)) throw new DagError('所选节点不存在');
  const ordered = [];
  const visited = new Set([startId]);
  const visitedEdgeIds = new Set();
  // 显式栈保留原 DFS 的入边顺序，深链不占用 JS 调用栈。
  const stack = [{ id: startId, next: 0 }];
  while (stack.length) {
    const frame = stack[stack.length - 1];
    const edge = incoming.get(frame.id)[frame.next++];
    if (!edge) {
      ordered.push(nodesById.get(frame.id));
      stack.pop();
      continue;
    }
    visitedEdgeIds.add(edge.id);
    if (!visited.has(edge.source)) {
      visited.add(edge.source);
      stack.push({ id: edge.source, next: 0 });
    }
  }
  return { ordered, visitedEdgeIds };
}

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
  if (node.status === 'pending' || node.status === 'generating') return '(等待新解答)';
  return node.response || '(暂无结论)';
}

/**
 * 编译成最终输入模型的纯净 Context Prompt
 */
export function compilePrompt(partition) {
  const { materials, codes = [], probes = [], references, chainTurns, targetNode } = partition;
  const sections = [];

  // 1. 文献素材块 (Materials)
  if (materials.length > 0) {
    sections.push("### 【客观文献与证据素材 (Grounding Materials)】");
    materials.forEach((m, idx) => {
      const cite = m.citation ? ` (${m.citation})` : '';
      sections.push(`[Evidence #${idx + 1}: ${m.title || m.id}${cite}]\n${m.excerpt ?? m.content ?? ''}`);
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
      sections.push(`[Reference #${idx + 1}: ${r.title || r.question || r.id}]\nQ: ${r.question || ''}\nA: ${answerForContext(r)}`);
    });
    sections.push("---");
  }

  // 4. 主干逻辑链条 (Solid Edge Dialogue Chain)
  if (chainTurns.length > 0) {
    sections.push("### 【主干推演历史 (Conversation Chain)】");
    chainTurns.forEach((t, idx) => {
      sections.push(`[Turn #${idx + 1}]\n提问: ${t.question || t.title || ''}\n结论: ${answerForContext(t)}`);
    });
    sections.push("---");
  }

  // 5. 当前目标问题与自适应推演指令
  sections.push("### 【当前待解答课题】");
  const qText = targetNode?.question || '';
  sections.push(`问题: ${qText}`);

  const hasSystemsEvidence = codes.length > 0 || probes.length > 0;
  const isSystemsKeyword = /\b(?:eval|fork)\s*\(|\b(?:sigchld|sigprocmask|setpgid|execve|race\s*conditions?)\b|并发竞态|信号掩码|进程组|寄存器|反汇编/i.test(qText);

  if (hasSystemsEvidence || isSystemsKeyword) {
    sections.push(`【底层微观机制与时序深度推导要求】：
请聚焦当前问题，说明关键步骤和因果关系。若涉及并发或信号，分析可能的执行顺序及竞态条件。若提供了源码、寄存器、反汇编或栈帧记录，请用具体内容核对推断，明确区分观测结果与假设。`);
  } else if (materials.length > 0) {
    sections.push("【解答要求】：引用具体文献片段时标明对应的 Evidence 编号及已提供的出处。区分原文、推论和未确定的信息，证据不足时说明缺失内容，不要虚构页码。");
  } else if (chainTurns.length > 0 || references.length > 0) {
    sections.push("【解答要求】：请结合上述上下文，通俗直观、深入浅出地解释该概念的核心定义、主要内涵与实际应用。请用通顺生动的语言帮助读者快速建立直观认知，无需堆砌复杂的底层数学公式与繁复的微观机理推导。");
  } else {
    sections.push("【解答要求】：请用清晰通俗、直观易懂的语言系统解释该课题的核心概念、基本原理与典型应用场景，重点在于帮助读者建立透彻直观的理解，无需展开复杂的底层物理机理与长篇数学公式推导。");
  }

  const fullText = sections.join("\n\n");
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
