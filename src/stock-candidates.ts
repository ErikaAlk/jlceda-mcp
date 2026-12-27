import { statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import type { Stock } from './inventory.js';
import { lcscCode } from './lcsc.js';

interface Part {
  cls: string;
  pkg: string;
  key: string;
  valueKey: string;
  valueNum: number | null;
  valueDisp: string;
  color: string | null;
  mpnReal: string;
  unitAssumed: boolean;
  warnings: string[];
}
interface Core {
  extractSpecs(text: string, cls: string): { color: string | null };
  parseFrequency(value: string): { hz: number } | null;
  normalizePart(raw: object): Part;
  checkSpecs(need: Part, have: Part): { ok: boolean | 'unknown'; reasons: string[] };
}
export interface Demand {
  gap?: { quantity: number };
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

export function planPicking(inventory: Stock[], reserved: Map<string, number>) {
  const remaining = new Map(reserved);
  const picks = new Map<string, { location: string; quantity: number; mpn: string }[]>();
  // 优先用完余量少的批次，相同数量按库位顺序取料。
  const batches = [...inventory].sort((a, b) => a.qty - b.qty || a.location.localeCompare(b.location));
  const surplus = [];
  for (const item of batches) {
    const code = lcscCode(item.lcsc);
    const required = remaining.get(code) ?? 0;
    const quantity = Math.min(item.qty, required);
    if (quantity) {
      remaining.set(code, required - quantity);
      if (!picks.has(code)) picks.set(code, []);
      picks.get(code)!.push({ location: item.location, quantity, mpn: item.mpn });
    }
    if (item.qty > quantity) surplus.push({ item, free: item.qty - quantity });
  }
  return { picks, surplus };
}

// 规格分配不阻塞桥接心跳，模块的日志和错误路径也不进入 MCP 通道。
export function matchStock(...args: Parameters<typeof suggestStock>) {
  return runStockWorker({ action: 'suggest', args });
}

export interface Nominal { cls: 'R' | 'C' | 'L' | 'XTAL'; value: number }

function normalizeForMatch<T extends { value: string; comment?: string }>(core: Core, raw: T) {
  const part = core.normalizePart(raw);
  if (part.cls !== 'XTAL') return part;
  // 晶振描述常把封装尺寸写在频率前面，单独的数字不能当成赫兹。
  const text = [raw.value, raw.comment].join(' ').normalize('NFKC').trim();
  if (!text) return part;
  const frequencies = new Map<number, string>();
  for (const token of text.matchAll(/(?<![\d.])\d+(?:\.\d+)?\s*[kmg]?hz(?![a-z0-9])/gi)) {
    const parsed = core.parseFrequency(token[0]);
    if (parsed && Number.isFinite(parsed.hz) && parsed.hz > 0) frequencies.set(parsed.hz, token[0]);
  }
  if (frequencies.size !== 1) return { ...part, unitAssumed: true, valueKey: '', valueNum: null,
    warnings: [...part.warnings, '请核对晶振频率和单位'] };
  const frequency = core.normalizePart({ cls: 'XTAL', value: [...frequencies.values()][0], footprint: part.pkg });
  return { ...part, valueKey: frequency.valueKey, valueNum: frequency.valueNum,
    valueDisp: frequency.valueDisp, key: frequency.key };
}

export function filterNominal(corePath: string, items: Stock[], nominal: Nominal) {
  const core = loadCore(corePath);
  return items.filter(item => {
    const part = normalizeForMatch(core, item);
    return part.cls === nominal.cls && !part.unitAssumed && part.valueNum !== null &&
      Number(part.valueNum.toPrecision(12)) === Number(nominal.value.toPrecision(12));
  });
}

export function searchNominal(...args: Parameters<typeof filterNominal>) {
  return runStockWorker({ action: 'nominal', args });
}

interface ModelRequest { mpn: string; footprint: string; designator: string; value: string; comment: string }

function normalizeStock(core: Core, item: Stock) {
  return normalizeForMatch(core, { ...item, loadCap: item.load_cap });
}

function conflictReason(core: Core, need: Part, part: Part) {
  if (need.valueKey && part.valueKey && need.valueKey !== part.valueKey) {
    return `标称值不符，工程要求 ${need.valueDisp}，库存为 ${part.valueDisp}`;
  }
  if (need.cls !== 'LED' || !need.color || !part.color) return;
  const color = (value: string) => core.extractSpecs(value, 'LED').color ?? value;
  if (color(need.color) !== color(part.color)) return `颜色不符，工程要求 ${need.color}，库存为 ${part.color}`;
}

export function modelCandidates(corePath: string, items: Stock[], devices: ModelRequest[]) {
  const core = loadCore(corePath);
  const stock = items.filter(item => item.qty > 0 && !item.lcsc.trim() && item.mpn && item.footprint)
    .map(item => ({ item, part: normalizeStock(core, item) }));
  return devices.map(device => {
    const need = normalizeForMatch(core, device);
    if (!need.pkg || !need.mpnReal || /^(NA|NONE|NULL|TBD|DNP|UNKNOWN)$/.test(need.mpnReal)) return [];
    return stock.flatMap(({ item, part }) => {
      if (part.mpnReal !== need.mpnReal || part.pkg !== need.pkg || part.cls !== need.cls) return [];
      if (conflictReason(core, need, part)) return [];
      const check = core.checkSpecs(need, part);
      if (check.ok === false) return [];
      return [{ mpn: item.mpn, brand: item.brand, footprint: item.footprint, quantity: item.qty,
        review: [...part.warnings, ...need.warnings, ...check.reasons] }];
    });
  });
}

export function searchModels(...args: Parameters<typeof modelCandidates>) {
  return runStockWorker({ action: 'models', args });
}

export function checkCodes(corePath: string, items: Stock[], requests: (ModelRequest & { code: string })[]) {
  const core = loadCore(corePath);
  const batches = new Map<string, Part[]>();
  for (const item of items) {
    const code = lcscCode(item.lcsc);
    if (!code || !item.qty) continue;
    if (!batches.has(code)) batches.set(code, []);
    batches.get(code)!.push(normalizeStock(core, item));
  }
  const conflicts = new Map<string, string[]>();
  for (const request of requests) {
    const stock = batches.get(request.code);
    if (!stock) continue;
    const need = normalizeForMatch(core, request);
    const reasons = new Set<string>();
    for (const part of stock) {
      const reason = conflictReason(core, need, part);
      if (reason) reasons.add(reason);
      const check = core.checkSpecs(need, part);
      if (check.ok === false) for (const reason of check.reasons) reasons.add(reason);
    }
    if (reasons.size) conflicts.set(request.designator, [...reasons]);
  }
  return conflicts;
}

export function checkStockCodes(...args: Parameters<typeof checkCodes>) {
  return runStockWorker({ action: 'codes', args });
}

type Operations = { suggest: typeof suggestStock; nominal: typeof filterNominal; models: typeof modelCandidates; codes: typeof checkCodes };
export type StockJob = { [K in keyof Operations]: { action: K; args: Parameters<Operations[K]> } }[keyof Operations];

function runStockWorker<T extends StockJob>(job: T) {
  return new Promise<ReturnType<Operations[T['action']]>>((resolve, reject) => {
    const worker = new Worker(new URL('./stock-worker.js', import.meta.url), {
      workerData: job, stdout: true, stderr: true,
    });
    worker.stdout.resume();
    worker.stderr.resume();
    const timer = setTimeout(() => {
      reject(new Error('库存规格匹配超时'));
      void worker.terminate();
    }, 30000);
    worker.once('message', result => {
      resolve(result);
      void worker.terminate();
    });
    worker.once('error', (error: NodeJS.ErrnoException) => {
      const reason = new Map([
        ['ERR_WORKER_OUT_OF_MEMORY', '工作线程内存不足'],
        ['MODULE_NOT_FOUND', '找不到本地匹配模块或其依赖'],
        ['ERR_MODULE_NOT_FOUND', '找不到本地匹配模块或其依赖'],
        ['ENOENT', '找不到本地匹配模块文件'],
        ['EACCES', '没有权限读取本地匹配模块'],
        ['EPERM', '没有权限读取本地匹配模块'],
        ['SyntaxError', '本地匹配模块语法错误'],
        ['TypeError', '本地匹配模块接口或数据类型不符'],
        ['RangeError', '本地匹配模块处理的数据超出范围'],
      ]).get(error?.code ?? error?.name ?? '');
      reject(new Error(`库存规格匹配失败，${reason ?? '请检查本地匹配模块及其依赖'}`));
    });
    worker.once('exit', () => {
      clearTimeout(timer);
      reject(new Error('库存规格匹配进程已退出，未返回结果'));
    });
  });
}

function loadCore(corePath: string) {
  if (!statSync(corePath).isFile()) throw new TypeError('本地匹配模块必须是文件');
  const core: Core = createRequire(import.meta.url)(corePath);
  if (typeof core?.normalizePart !== 'function' || typeof core?.checkSpecs !== 'function') {
    throw new TypeError('库存管家的本地匹配模块缺少规格核对接口');
  }
  return core;
}

export function suggestStock(corePath: string, surplus: ReturnType<typeof planPicking>['surplus'],
  demands: Demand[]) {
  const core = loadCore(corePath);
  const stock = surplus.map(({ item, free }, index) => {
    const part = normalizeStock(core, item);
    return { part, item, free, node: demands.length + index };
  });

  const requests = demands.map((demand, index) => {
    const need = normalizeForMatch(core, demand);
    const candidates = stock.flatMap(batch => {
      const { part, free } = batch;
      if (!free || !need.pkg || need.pkg !== part.pkg || need.cls !== part.cls) return [];
      const sameModel = !!need.mpnReal && !/^(NA|NONE|NULL|TBD|DNP|UNKNOWN)$/.test(need.mpnReal)
        && need.mpnReal === part.mpnReal;
      const equivalent = ['R', 'C', 'L', 'XTAL'].includes(need.cls) &&
        !!need.valueKey && need.key === part.key && !need.unitAssumed && !part.unitAssumed;
      if (!sameModel && !equivalent) return [];
      if (conflictReason(core, need, part)) return [];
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
  const groupNodes = new Map<NonNullable<Demand['gap']>, number>();
  const remaining = stock.map(batch => connect(graph, batch.node, sink, batch.free));
  const assignments = requests.map(({ index, need, candidates }) => {
    const { required: quantity, gap } = demands[index];
    // 同料号的位号共享缺口，原装件留给缺少替代选择的位号。
    if (gap && !groupNodes.has(gap)) {
      const node = graph.length;
      graph.push([]);
      groupNodes.set(gap, node);
      connect(graph, source, node, gap.quantity);
    }
    connect(graph, gap ? groupNodes.get(gap)! : source, index, quantity);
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
  return { byRow: result, suggestedQuantity, remaining: remaining.map(edge => edge.capacity) };
}
