import { statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { lcscCode, type Stock } from './inventory.js';

interface Part {
  cls: string;
  pkg: string;
  key: string;
  valueKey: string;
  mpnReal: string;
  unitAssumed: boolean;
  warnings: string[];
}
interface Core {
  normalizePart(raw: object): Part;
  checkSpecs(need: Part, have: Part): { ok: boolean | 'unknown'; reasons: string[] };
}
export interface Demand {
  required: number;
  designator: string;
  comment: string;
  value: string;
  footprint: string;
  mpn: string;
}

// 每条边记录剩余数量。反向边允许把先前的候选换到另一批兼容库存。
interface Edge { to: number; capacity: number; reverse: number }
function connect(graph: Edge[][], from: number, to: number, capacity: number) {
  const edge = { to, capacity, reverse: graph[to].length };
  graph[to].push({ to: from, capacity: 0, reverse: graph[from].length });
  graph[from].push(edge);
  return edge;
}

function allocate(graph: Edge[][], source: number, sink: number) {
  const level = new Int32Array(graph.length);
  const next = new Int32Array(graph.length);
  function send(node: number, quantity: number): number {
    if (node === sink) return quantity;
    const edges = graph[node];
    for (; next[node] < edges.length; next[node]++) {
      const edge = edges[next[node]];
      if (!edge.capacity || level[edge.to] !== level[node] + 1) continue;
      const sent = send(edge.to, Math.min(quantity, edge.capacity));
      if (sent) {
        edge.capacity -= sent;
        graph[edge.to][edge.reverse].capacity += sent;
        return sent;
      }
    }
    return 0;
  }
  for (;;) {
    level.fill(-1);
    level[source] = 0;
    const queue = [source];
    for (const node of queue) {
      for (const edge of graph[node]) {
        if (edge.capacity && level[edge.to] < 0) {
          level[edge.to] = level[node] + 1;
          queue.push(edge.to);
        }
      }
    }
    if (level[sink] < 0) return;
    next.fill(0);
    while (send(source, Number.MAX_SAFE_INTEGER)) { /* 用完当前层的路径 */ }
  }
}

export function suggestStock(corePath: string, inventory: Stock[], reserved: Map<string, number>,
  demands: Demand[]) {
  if (!statSync(corePath, { throwIfNoEntry: false })?.isFile()) throw new Error('找不到库存管家的本地匹配模块');
  const core: Core = createRequire(import.meta.url)(corePath);
  if (typeof core?.normalizePart !== 'function' || typeof core?.checkSpecs !== 'function') {
    throw new Error('库存管家的本地匹配模块缺少规格核对接口');
  }
  // 优先满足有明确料号的需求。所有余量只在本次核对中有效。
  const remaining = new Map(reserved);
  const stock = inventory.map((item, index) => {
    const code = lcscCode(item.lcsc);
    const required = remaining.get(code) ?? 0;
    const used = Math.min(item.qty, required);
    remaining.set(code, required - used);
    const part = core.normalizePart({ ...item, loadCap: item.load_cap });
    return { part, item, free: item.qty - used, node: demands.length + index };
  });

  const requests = demands.map((demand, index) => {
    const need = core.normalizePart(demand);
    const candidates = stock.flatMap(batch => {
      const { part, free } = batch;
      if (!free || !need.pkg || need.pkg !== part.pkg || need.cls !== part.cls) return [];
      const sameModel = !!need.mpnReal && !/^(NA|NONE|NULL|TBD|DNP|UNKNOWN)$/.test(need.mpnReal)
        && need.mpnReal === part.mpnReal;
      const equivalent = ['R', 'C', 'L', 'XTAL'].includes(need.cls) &&
        !!need.valueKey && need.key === part.key && !need.unitAssumed && !part.unitAssumed;
      if (!sameModel && !equivalent) return [];
      if (need.valueKey && part.valueKey && need.valueKey !== part.valueKey) return [];
      const check = core.checkSpecs(need, part);
      if (check.ok === false) return [];
      return [{ batch, sameModel, check }];
    });
    candidates.sort((a, b) => Number(b.check.ok === true) - Number(a.check.ok === true)
      || Number(b.sameModel) - Number(a.sameModel) || b.batch.free - a.batch.free);
    return { index, need, candidates };
  });
  requests.sort((a, b) => a.candidates.length - b.candidates.length);
  const source = demands.length + stock.length;
  const sink = source + 1;
  const graph: Edge[][] = Array.from({ length: sink + 1 }, () => []);
  for (const batch of stock) connect(graph, batch.node, sink, batch.free);
  const assignments = requests.map(({ index, need, candidates }) => {
    const quantity = demands[index].required;
    connect(graph, source, index, quantity);
    return { index, need, candidates: candidates.map(candidate => ({
      ...candidate, edge: connect(graph, index, candidate.batch.node, quantity),
    })) };
  });
  allocate(graph, source, sink);
  const result = new Map<number, { quantity: number; item: Stock; match: string; review: string[] }[]>();
  let suggestedQuantity = 0;
  for (const { index, need, candidates } of assignments) {
    const suggestions = [];
    for (const { batch, sameModel, check, edge } of candidates) {
      const quantity = demands[index].required - edge.capacity;
      if (!quantity) continue;
      const { item, part } = batch;
      suggestions.push({ quantity, item, match: sameModel ? '同型号' : '同规格',
        review: [...need.warnings, ...part.warnings, ...check.reasons, '请核对封装、引脚和器件额定参数'] });
      suggestedQuantity += quantity;
    }
    result.set(index, suggestions);
  }
  return { byRow: result, suggestedQuantity };
}
