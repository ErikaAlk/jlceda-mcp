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
interface Demand {
  designator: string;
  comment: string;
  value: string;
  footprint: string;
  mpn: string;
}

export function suggestStock(corePath: string, inventory: Stock[], reserved: Map<string, number>,
  demands: Demand[], boards: number) {
  if (!statSync(corePath, { throwIfNoEntry: false })?.isFile()) throw new Error('找不到库存管家的本地匹配模块');
  const core: Core = createRequire(import.meta.url)(corePath);
  if (typeof core?.normalizePart !== 'function' || typeof core?.checkSpecs !== 'function') {
    throw new Error('库存管家的本地匹配模块缺少规格核对接口');
  }
  // 优先满足有明确料号的需求。所有余量只在本次核对中有效。
  const remaining = new Map(reserved);
  const stock = inventory.map(item => {
    const code = lcscCode(item.lcsc);
    const required = remaining.get(code) ?? 0;
    const used = Math.min(item.qty, required);
    remaining.set(code, required - used);
    const part = core.normalizePart({ ...item, loadCap: item.load_cap });
    return { part, item, free: item.qty - used };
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
  const result = new Map<number, { quantity: number; item: Stock; match: string; review: string[] }[]>();
  let suggestedQuantity = 0;
  for (const { index, need, candidates } of requests) {
    let pending = boards;
    const suggestions = [];
    for (const { batch, sameModel, check } of candidates) {
      if (!pending) break;
      const quantity = Math.min(pending, batch.free);
      if (!quantity) continue;
      const { item, part } = batch;
      suggestions.push({ quantity, item, match: sameModel ? '同型号' : '同规格',
        review: [...need.warnings, ...part.warnings, ...check.reasons, '请核对封装、引脚和器件额定参数'] });
      batch.free -= quantity;
      pending -= quantity;
      suggestedQuantity += quantity;
    }
    result.set(index, suggestions);
  }
  return { byRow: result, suggestedQuantity };
}
