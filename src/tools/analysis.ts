import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { BridgeLink } from '../link.js';
import { checkedPcbCommand } from './pcb-target.js';
import { batchIdentity, conflictingBatchesByCode, expectedRevision, inventoryConfigured, inventoryRevision, readStockSnapshot, stockByCode, stockKey, type Stock } from '../inventory.js';
import { lcscCode } from '../lcsc.js';
import { checkStockCodes, planPicking, matchStock, type Demand } from '../stock-candidates.js';

const page = {
  offset: z.number().int().nonnegative().default(0),
  limit: z.number().int().min(1).max(200).default(40),
};
type Page = { offset: number; limit: number };
function result<T>(rows: T[], { offset, limit }: Page, summary: object) {
  const data = {
    ...summary, total: rows.length, offset,
    nextOffset: offset + limit < rows.length ? offset + limit : null,
    rows: rows.slice(offset, offset + limit),
  };
  return { content: [{ type: 'text' as const, text: JSON.stringify(data) }] };
}

const source = {
  netlist: z.string().min(1).optional().describe('离线分析时传入 JLCEDA 网表 JSON 原文，省略时读取当前工程并按需切换原理图'),
};
const field = z.union([z.string(), z.number(), z.boolean()]).nullish()
  .transform(value => String(value ?? '').trim());
const document = z.object({
  components: z.record(z.object({
    props: z.object({
      Designator: field, Value: field, Name: field, DeviceName: field, Mounted: field,
      FootprintName: field, Footprint: field,
      Manufacturer: field, 'Manufacturer Part': field, Supplier: field,
      'Supplier Part': field, 'Add into BOM': field,
    }),
    pinInfoMap: z.record(z.object({ number: field, name: field, net: field })),
  })),
});
const order = new Intl.Collator('en', { numeric: true }).compare;

export async function readDesign(bridge: BridgeLink, netlist?: string) {
  const live = netlist === undefined
    ? z.object({ netlist: z.string(), switchedToSchematic: z.boolean().optional() })
      .parse(await bridge.command('get_netlist', { type: 'JLCEDA', raw: true }))
    : undefined;
  const { components } = document.parse(JSON.parse(live ? live.netlist : netlist!));
  const parts = Object.entries(components).map(([id, { props, pinInfoMap }]) => ({
    id, props, designator: props.Designator,
    pins: Object.values(pinInfoMap),
  }));
  parts.sort((a, b) => order(a.designator, b.designator));
  return {
    parts,
    meta: { source: live ? 'EDA' : 'JSON', switchedToSchematic: !!live?.switchedToSchematic,
      componentCount: parts.length },
  };
}

type Endpoint = { id: string; designator: string; pin: string; pinName: string; net: string };
const size = z.number().finite();
const board = z.object({ projectUuid: z.string().min(1), documentUuid: z.string().min(1),
  nextOffset: z.null(), tracks: z.array(z.object({
  primitiveId: z.string(), net: z.string(), layer: size, width: size.nonnegative(),
  startX: size, startY: size, endX: size, endY: size,
})) });

export function comparePins(parts: Awaited<ReturnType<typeof readDesign>>['parts'],
  pads: {designator:string; padNumber:string; net:string}[]) {
  type Pair = { designator: string; pin: string; schematic: string[]; pcb: string[] };
  const index = new Map<string, Pair>();
  function record(designator: string, pin: string, net: string, side: 'schematic' | 'pcb') {
    const key = JSON.stringify([designator, pin]);
    if (!index.has(key)) index.set(key, { designator, pin, schematic: [], pcb: [] });
    index.get(key)![side].push(net);
  }
  let pins = 0;
  for (const part of parts) for (const pin of part.pins) {
    record(part.designator, pin.number, pin.net, 'schematic');
    pins++;
  }
  if (!pins) throw new Error('网表缺少引脚');
  for (const pad of pads) {
    if (pad.designator && (pad.padNumber || pad.net)) record(pad.designator, pad.padNumber, pad.net, 'pcb');
  }
  const issues = [...index.values()].filter(row => !row.designator || !row.pin ||
    row.schematic.length !== 1 || !row.pcb.length || row.pcb.some(n => n !== row.schematic[0]));
  return {pins, issues};
}

export function registerAnalysisTools(server: McpServer, bridge: BridgeLink) {
  if (inventoryConfigured()) server.tool('inventory_bom',
    '按立创商城料号核对整板库存，合并同料号需求，排除不安装和不加入 BOM 的器件。无匹配记录时需要人工核对。',
    { ...source, ...page, boards: z.number().int().positive().max(100000).default(1),
      extras: z.array(z.object({
        part: z.string().trim().refine(s => !!lcscCode(s), '请填写完整立创料号').optional(),
        uncodedMpn: z.string().trim().min(1).optional().describe('仅匹配未填料号的库存完整型号，需核实实物'),
        purpose: z.string().trim().min(1).describe('用途，例如手焊备件、线端配件'),
        quantity: z.number().int().positive().max(1000000).optional().describe('整单固定数量，不乘板数'),
        perBoard: z.number().int().positive().max(1000000).optional().describe('每块板使用的配件数量'),
      }).refine(row => !!row.part !== !!row.uncodedMpn, '每项填写 part 或 uncodedMpn 其中一个')
        .refine(row => !!row.quantity || !!row.perBoard, '请填写整单固定数量 quantity 或每板用量 perBoard'))
        .min(1).max(200).optional().describe('按输入次序从板上用料分配后的剩余库存取料'),
      view: z.enum(['bom', 'picking', 'uncovered', 'designators', 'extras']).default('bom')
        .describe('picking 按库位备料，uncovered 列出未覆盖需求，designators 按位号查取料位置和数量，extras 单列备件和配件'),
      expectedRevision,
      issuesOnly: z.boolean().default(false).describe('仅列出缺料或需要人工核对的物料') },
    async args => {
      if (args.view === 'picking' && args.issuesOnly) throw new Error('按库位备料时请关闭 issuesOnly');
      if (args.view === 'extras' && !args.extras) throw new Error('请在 extras 中填写备件和配件需求');
      const [{ parts, meta }, { items: stock, corePath }] = await Promise.all([readDesign(bridge, args.netlist), readStockSnapshot()]);
      const lookup = stockByCode(stock);
      type Spec = Demand & { footprintUuid: string; manufacturer: string; deviceName: string };
      const groups = new Map<string, { available: number; specs: Spec[]; missing: number[] }>();
      const demands: Demand[] = [];
      const unchecked = [];
      let excluded = 0;
      const seen = new Set<string>();
      const included = [];
      for (const { designator, props: p } of parts) {
        if ([p['Add into BOM'], p.Mounted].some(v => /^(no|false|0)$/i.test(v))) { excluded++; continue; }
        if (!designator) throw new Error('待装配元件位号为空，请补齐位号后再备料');
        const key = designator.toUpperCase();
        if (seen.has(key)) throw new Error(`待装配元件位号重复：${designator}，请核对后再备料`);
        seen.add(key);
        const part = lcscCode(p['Supplier Part']) || p['Supplier Part'];
        const spec = { designator, footprint: p.FootprintName, footprintUuid: p.Footprint,
          manufacturer: p.Manufacturer, deviceName: p.DeviceName, value: p.Value,
          comment: p.Name, mpn: p['Manufacturer Part'] };
        included.push({ spec, part, supplier: p.Supplier, available: lookup(p.Supplier, part) });
      }
      const batchConflicts = conflictingBatchesByCode(stock);
      const conflictingParts = new Set<string>();
      const conflicts = corePath ? await checkStockCodes(corePath, stock, included
        .filter(row => row.available !== undefined).map(({ spec, part }) => ({ ...spec, code: part }))) : new Map<string, string[]>();
      for (const { spec, part, supplier, available: recorded } of included) {
        const mismatch = recorded === undefined ? undefined : batchConflicts.get(part);
        if (mismatch) conflicts.set(spec.designator, [...mismatch, ...(conflicts.get(spec.designator) ?? [])]);
        const stockConflicts = conflicts.get(spec.designator);
        if (stockConflicts) conflictingParts.add(part);
        const available = stockConflicts ? undefined : recorded;
        if (available === undefined) {
          unchecked.push({ ...spec, part, supplier, stockConflicts,
            name: spec.mpn || spec.deviceName || spec.comment, index: demands.length });
          demands.push({ ...spec, required: args.boards });
          continue;
        }
        if (!groups.has(part)) groups.set(part, { available, specs: [], missing: [] });
        groups.get(part)!.specs.push({ ...spec, required: args.boards });
      }
      const reservations = new Map<string, number>();
      for (const [part, group] of groups) {
        const required = group.specs.length * args.boards;
        reservations.set(part, required);
        if (required <= group.available) continue;
        const gap = { quantity: required - group.available };
        for (const spec of group.specs) {
          group.missing.push(demands.length);
          demands.push({ ...spec, gap });
        }
      }
      const { picks, surplus } = planPicking(stock, reservations);
      const suggestions = corePath ? await matchStock(corePath, surplus, demands) : undefined;
      const remaining = args.extras ? surplus.map(({ item, free }, i) =>
        ({ item, free: suggestions ? suggestions.remaining[i] : free })) : [];
      const extras = args.extras?.map(request => {
        const part = request.part && lcscCode(request.part);
        const model = request.uncodedMpn && stockKey(request.uncodedMpn);
        const matches = (item: Stock) => part ?
          lcscCode(item.lcsc) === part : !item.lcsc.trim() && stockKey(item.mpn) === model;
        const originals = stock.filter(item => item.qty > 0 && matches(item));
        const batches = remaining.filter(({ item, free }) => free > 0 && matches(item));
        const { conflicts } = batchIdentity(originals);
        if (part && conflictingParts.has(part)) {
          conflicts.push('同料号的板上器件与库存规格有冲突，请核实后再分配备件');
        }
        const fixed = request.quantity ?? 0;
        const required = fixed + (request.perBoard ?? 0) * args.boards;
        let uncovered = required;
        const picks = [];
        if (!conflicts.length) for (const batch of batches) {
          const quantity = Math.min(batch.free, uncovered);
          const { location, mpn, footprint, brand, alias } = batch.item;
          picks.push({ location, mpn, footprint, brand, alias, quantity, needsReview: !part || !footprint.trim() });
          batch.free -= quantity;
          uncovered -= quantity;
          if (!uncovered) break;
        }
        const review = [...conflicts];
        if (!part) review.push('仅按型号匹配，请核对实物、线序和配合关系');
        if (picks.some(pick => !pick.footprint.trim())) review.push('库存未填写封装，请核对实物和安装尺寸');
        const reviewQuantity = picks.reduce((sum, pick) => sum + (pick.needsReview ? pick.quantity : 0), 0);
        return { ...request, part, fixed, quantity: required, picks, uncovered, conflicts, review, reviewQuantity, needsReview: !!review.length };
      });
      let shortageCandidateQuantity = 0;
      const checked = [...groups].map(([part, { available, specs, missing }]) => {
        const designators = specs.map(spec => spec.designator);
        const required = args.boards * designators.length;
        const alternatives = suggestions && missing.flatMap(index => suggestions.byRow.get(index)!.map(candidate =>
          ({ ...candidate, designator: demands[index].designator })));
        for (const row of alternatives ?? []) shortageCandidateQuantity += row.quantity;
        return { part, designators, required, available, shortage: Math.max(0, required - available),
          picks: picks.get(part) ?? [], suggestions: alternatives };
      }).sort((a, b) => b.shortage - a.shortage);
      const suggestedQuantity = suggestions && suggestions.suggestedQuantity - shortageCandidateQuantity;
      const rows = [
        ...checked.filter(row => row.shortage > 0),
        ...unchecked.map(({ designator, index, ...info }) => ({ ...info, designators: [designator],
          suggestions: suggestions?.byRow.get(index),
          required: args.boards, available: null, shortage: null })),
        ...checked.filter(row => row.shortage === 0),
      ];
      const revision = inventoryRevision([args.boards, excluded, rows, checked.map(row => groups.get(row.part)!.specs), !!suggestions, extras], args.expectedRevision,
        '备料结果已变化，请从第一页重新查询，并核对工程、库存及板数');
      const required = (parts.length - excluded) * args.boards;
      const confirmedPickQuantity = checked.reduce((total, row) =>
        total + row.picks.reduce((n, pick) => n + pick.quantity, 0), 0);
      const reviewPickQuantity = suggestions?.suggestedQuantity ?? 0;
      const uncoveredQuantity = required - confirmedPickQuantity - reviewPickQuantity;
      if (uncoveredQuantity < 0) throw new Error('库存分配超过整单需求，请检查备料结果');
      const summary = { ...meta, revision, boards: args.boards, excluded,
        extraRequired: extras?.reduce((sum, row) => sum + row.quantity, 0),
        extraReviewQuantity: extras?.reduce((sum, row) => sum + row.reviewQuantity, 0),
        extraUncovered: extras?.reduce((sum, row) => sum + row.uncovered, 0),
        stockConflicts: corePath || conflicts.size ? Object.fromEntries(conflicts) : undefined,
        required, confirmedPickQuantity, reviewPickQuantity, uncoveredQuantity, candidatesChecked: !!suggestions,
        uncheckedQuantity: unchecked.length * args.boards,
        suggestedQuantity, shortageCandidateQuantity: suggestions && shortageCandidateQuantity,
        withoutCandidate: suggestedQuantity === undefined ? undefined : unchecked.length * args.boards - suggestedQuantity,
        confirmedShortage: checked.reduce((sum, row) => sum + row.shortage, 0) };
      if (args.view === 'extras' && extras) return result(args.issuesOnly ? extras.filter(row => row.uncovered || row.needsReview) : extras,
        args, { ...summary, view: args.view });
      if (args.view === 'bom') return result(args.issuesOnly ? rows.filter(row => row.shortage !== 0) : rows, args, summary);
      type Allocation = { designator: string; quantity: number };
      const afterCandidates = (index?: number) => {
        const candidates = index === undefined ? undefined : suggestions?.byRow.get(index);
        return args.boards - (candidates?.reduce((sum, c) => sum + c.quantity, 0) ?? 0);
      };
      if (args.view === 'uncovered') {
        const gaps = checked.flatMap(row => {
          if (!row.shortage) return [];
          let available = row.available;
          const targets = groups.get(row.part)!.missing.flatMap(index => {
            const required = afterCandidates(index);
            const picked = Math.min(available, required);
            available -= picked;
            const { designator, mpn, footprint, value, comment } = demands[index];
            return required > picked ? [{ designator, mpn, footprint, value, comment, quantity: required - picked }] : [];
          });
          const quantity = targets.reduce((sum, target) => sum + target.quantity, 0);
          return quantity ? [{ part: row.part, designators: targets.map(t => t.designator), targets, quantity, confirmed: true }] : [];
        });
        type Pending = Omit<typeof unchecked[number], 'index' | 'designator'>;
        const pending = new Map<string, Pending & { designators: string[]; targets: Allocation[]; quantity: number; confirmed: boolean }>();
        for (const { index, designator, ...info } of unchecked) {
          const quantity = afterCandidates(index);
          if (!quantity) continue;
          const key = info.part || info.mpn || info.value || info.name ? JSON.stringify(info) : String(index);
          if (!pending.has(key)) pending.set(key, { ...info, designators: [], targets: [], quantity: 0, confirmed: false });
          const group = pending.get(key)!;
          group.designators.push(designator);
          group.targets.push({ designator, quantity });
          group.quantity += quantity;
        }
        const uncovered = [...gaps, ...pending.values()].sort((a, b) =>
          Number(b.confirmed) - Number(a.confirmed) || b.quantity - a.quantity);
        if (uncovered.reduce((n, row) => n + row.quantity, 0) !== uncoveredQuantity) {
          throw new Error('未覆盖明细数量与整单需求不符');
        }
        return result(uncovered, args, { ...summary, view: args.view });
      }
      const confirmed = checked.flatMap(row => {
        const group = groups.get(row.part)!;
        const remaining = group.specs.map((_, index) => afterCandidates(group.missing[index]));
        let index = 0;
        return row.picks.map(pick => {
          const targets = [];
          let left = pick.quantity;
          while (left > 0) {
            if (index >= remaining.length) throw new Error('取料批次数量超过位号需求');
            const quantity = Math.min(left, remaining[index]);
            if (quantity) targets.push({ designator: group.specs[index].designator, quantity });
            remaining[index] -= quantity;
            left -= quantity;
            if (!remaining[index]) index++;
          }
          return { ...pick, part: row.part, designators: targets.map(t => t.designator), targets, needsReview: false };
        });
      });
      type Target = { designator: string; quantity: number; match: string; review: string[] };
      // 工作线程一次返回整份分配表，同一批库存的各次分配共享同一个对象。
      const batches = new Map<Stock, Target[]>();
      for (const [index, candidates] of suggestions?.byRow ?? []) {
        for (const { item, ...candidate } of candidates) {
          if (!batches.has(item)) batches.set(item, []);
          batches.get(item)!.push({ designator: demands[index].designator, ...candidate });
        }
      }
      const pending = [...batches].map(([item, targets]) => ({
        location: item.location, part: item.lcsc, mpn: item.mpn, needsReview: true, item, targets,
        quantity: targets.reduce((sum, target) => sum + target.quantity, 0),
      }));
      const picking = [...confirmed, ...pending].sort((a, b) =>
        Number(!a.location) - Number(!b.location) || order(a.location, b.location)
        || Number(a.needsReview) - Number(b.needsReview) || order(a.part, b.part));
      if (confirmed.reduce((n, row) => n + row.quantity, 0) !== confirmedPickQuantity ||
          pending.reduce((n, row) => n + row.quantity, 0) !== reviewPickQuantity) {
        throw new Error('取料明细数量与整单需求不符');
      }
      if (args.view === 'designators') {
        type Batch = { location: string; part: string; mpn: string; quantity: number; needsReview: boolean; review?: string[] };
        const allocations = new Map<string, Batch[]>();
        for (const batch of picking) {
          for (const target of batch.targets) {
            const { location, part, mpn, needsReview } = batch;
            if (!allocations.has(target.designator)) allocations.set(target.designator, []);
            allocations.get(target.designator)!.push({ location, part, mpn, needsReview, quantity: target.quantity,
              review: 'review' in target ? target.review : undefined });
          }
        }
        const byDesignator = [...groups].flatMap(([part, group]) => group.specs.map(spec => ({ part, ...spec })));
        for (const { part, index, name, supplier, ...spec } of unchecked) byDesignator.push({ part, ...spec, required: args.boards });
        const placements = byDesignator.map(({ designator, required, ...spec }) => {
          const batches = allocations.get(designator) ?? [];
          let confirmed = 0, pending = 0;
          for (const batch of batches) {
            if (batch.needsReview) pending += batch.quantity;
            else confirmed += batch.quantity;
          }
          const uncovered = required - confirmed - pending;
          if (uncovered < 0) throw new Error(`位号 ${designator} 取料数量超过需求`);
          return { designator, ...spec, required, confirmed, pending, uncovered, batches };
        }).sort((a, b) => order(a.designator, b.designator));
        return result(args.issuesOnly ? placements.filter(row => row.confirmed < row.required) : placements,
          args, { ...summary, view: args.view });
      }
      return result(picking, args, { ...summary, view: args.view });
    });
  server.tool('pcb_verify_nets', '从目标 PCB 或同板原理图页开始，按位号和引脚编号逐一核对网络。返回差异，完成后停在 PCB。', {
    ...page, documentUuid: z.string().min(1).describe('同一块板子的 PCB UUID'),
    view: z.enum(['differences', 'unmapped']).default('differences').describe('查看网络差异或没有参与引脚比对的焊盘'),
  }, args => bridge.withinSession(async () => {
    const { projectUuid, pageUuid, netlist, pads, totalPads } = z.object({
      projectUuid: z.string().min(1), documentUuid: z.literal(args.documentUuid),
      pageUuid: z.string().min(1), netlist: z.string().min(1),
      totalPads: z.number(),
      pads: z.array(z.object({ designator: field, padNumber: field, net: field,
        primitiveId: z.string().min(1), parentPrimitiveId: field, layer: size, x: size, y: size,
        hole: z.object({ metallization: z.boolean() }).nullable(),
      })),
    }).parse(await bridge.command('pcb_net_snapshot', { documentUuid: args.documentUuid }));
    const { parts } = await readDesign(bridge, netlist);
    if (pads.length !== totalPads || !parts.length || !pads.length) throw new Error('缺少完整网表或焊盘');
    const { pins, issues } = comparePins(parts, pads);
    const unmapped = pads.filter(p => !p.designator || (!p.padNumber && !p.net)).map(p => {
      const mechanical = !p.net && !p.parentPrimitiveId && p.hole?.metallization === false;
      return { ...p, requiresReview: !mechanical, reason: mechanical ? '独立无网络非金属化孔' :
        !p.designator ? '缺少元件位号，核对接线焊盘或测试点用途' : '缺少焊盘编号和网络，核对机械固定用途' };
    });
    const unmappedReviewCount = unmapped.filter(p => p.requiresReview).length;
    const summary = { projectUuid, documentUuid: args.documentUuid, pageUuid,
      pins, totalPads, comparedPads: totalPads - unmapped.length, unmappedPads: unmapped.length, unmappedReviewCount,
      differences: issues.length, view: args.view, verified: issues.length === 0 && !unmappedReviewCount };
    return args.view === 'unmapped' ? result(unmapped, args, summary) : result(issues, args, summary);
  }));

  server.tool('sch_trace_pin', '按位号和引脚号查询同一网络的全部引脚，支持离线网表。', {
    ...source, ...page, designator: z.string().trim().min(1), pin: z.string().trim().min(1),
  }, async args => {
    const { parts, meta } = await readDesign(bridge, args.netlist);
    const hits = parts.filter(p => p.designator.toUpperCase() === args.designator.toUpperCase());
    if (hits.length !== 1) throw new Error(`位号 ${args.designator} 匹配到 ${hits.length} 个元件，需要唯一位号`);
    const pins = hits[0].pins.filter(p => p.number === args.pin);
    if (pins.length !== 1) throw new Error(`引脚号 ${args.pin} 匹配到 ${pins.length} 个引脚，需要唯一引脚号`);
    const [pin] = pins;
    const peers: Endpoint[] = [];
    if (pin.net) {
      for (const part of parts) {
        for (const other of part.pins) {
          if (other !== pin && other.net === pin.net) {
            peers.push({ id: part.id, designator: part.designator, pin: other.number,
              pinName: other.name, net: other.net });
          }
        }
      }
    }
    return result(peers, args, { ...meta, designator: hits[0].designator, pin });
  });

  server.tool('sch_review_nets', '筛选单引脚网络、无网络记录的引脚和重复位号，供人工复核。', {
    ...source, ...page, kind: z.enum(['single', 'unnamed', 'duplicate']).optional(),
  }, async args => {
    const { parts, meta } = await readDesign(bridge, args.netlist);
    const nets = new Map<string, Endpoint[]>();
    const refs = new Map<string, string[]>();
    const unnamed: Endpoint[] = [];
    for (const { id, designator, pins } of parts) {
      const ref = designator.toUpperCase();
      if (ref) {
        if (!refs.has(ref)) refs.set(ref, []);
        refs.get(ref)!.push(id);
      }
      for (const { number, name, net } of pins) {
        const end = { id, designator, pin: number, pinName: name, net };
        if (!net) unnamed.push(end);
        else {
          if (!nets.has(net)) nets.set(net, []);
          nets.get(net)!.push(end);
        }
      }
    }
    const single = [...nets.values()].filter(group => group.length === 1).flat();
    const duplicate = [...refs].filter(([, ids]) => ids.length > 1);
    const rows = [
      ...duplicate.map(([designator, ids]) => ({ kind: 'duplicate', designator, ids })),
      ...single.map(pin => ({ kind: 'single', ...pin })),
      ...unnamed.map(pin => ({ kind: 'unnamed', ...pin })),
    ];
    return result(rows.filter(r => !args.kind || r.kind === args.kind), args, {
      ...meta, netCount: nets.size, single: single.length, unnamed: unnamed.length,
      duplicate: duplicate.length, note: '网表未记录网络的引脚可能有意留空，需核对原理图。',
    });
  });

  server.tool('sch_get_bom', '按规格、封装和料号分组统计物料，支持搜索位号、型号和供应商料号。', {
    ...source, ...page, search: z.string().trim().min(1).optional(),
    missingSupplierPart: z.boolean().default(false),
  }, async args => {
    const { parts, meta } = await readDesign(bridge, args.netlist);
    const groups = new Map<string, { fields: Record<string, string>; designators: string[] }>();
    let excluded = 0;
    let missingDesignator = 0;
    for (const { id, designator, props: p } of parts) {
      if (['no', 'false', '0'].includes(p['Add into BOM'].toLowerCase())) { excluded++; continue; }
      if (!designator) { missingDesignator++; continue; }
      const fields = { name: p.Name, device: p.DeviceName, value: p.Value,
        footprint: p.FootprintName, footprintId: p.Footprint, mounted: p.Mounted,
        manufacturer: p.Manufacturer, mpn: p['Manufacturer Part'],
        supplier: p.Supplier, supplierPart: p['Supplier Part'] };
      if (args.missingSupplierPart && fields.supplierPart) continue;
      const key = fields.mpn || fields.supplierPart || (fields.value && fields.footprintId)
        ? JSON.stringify(fields) : JSON.stringify([id]);
      if (!groups.has(key)) groups.set(key, { fields, designators: [] });
      groups.get(key)!.designators.push(designator);
    }
    const query = args.search?.toLowerCase();
    const rows = [...groups.values()].filter(g => !query ||
      [...g.designators, ...Object.values(g.fields)].some(v => v.toLowerCase().includes(query)))
      .map(g => ({ ...g.fields, designators: g.designators, quantity: g.designators.length }))
      .sort((a, b) => b.quantity - a.quantity);
    return result(rows, args, { ...meta, excluded, missingDesignator,
      quantity: rows.reduce((n, g) => n + g.quantity, 0) });
  });

  server.tool('pcb_route_stats', '按网络和层统计直线走线长度、线宽和段数，筛选小于指定线宽的线段。请先打开 PCB。', {
    documentUuid: z.string().trim().min(1).optional().describe('指定目标 PCB，省略时使用当前 PCB'),
    ...page, nets: z.array(z.string().min(1)).min(1).optional(),
    layer: z.number().int().positive().optional(), unit: z.enum(['mil', 'mm']).default('mm'),
    minWidth: z.number().finite().positive().optional().describe('线宽门限，单位由 unit 指定'),
    netWidths: z.array(z.object({
      net: z.string().min(1), minWidth: z.number().finite().positive(),
    })).min(1).optional().describe('按完整网络名指定最小线宽，覆盖通用门限。省略 nets 时检查全板'),
    detail: z.boolean().default(false).describe('逐段返回图元 ID 和坐标，设定门限时仅列出低于门限的线段'),
  }, async args => {
    const widths = new Map<string, number>();
    for (const { net, minWidth } of args.netWidths ?? []) {
      if (widths.has(net)) throw new Error(`网络 ${net} 重复设置了线宽`);
      if (args.nets && !args.nets.includes(net)) throw new Error(`设置线宽的网络 ${net} 未包含在 nets 中`);
      widths.set(net, minWidth);
    }
    const response = await checkedPcbCommand(bridge, 'get_tracks_checked', { documentUuid: args.documentUuid });
    const { tracks, projectUuid, documentUuid } = board.parse(JSON.parse(response.content[0].text));
    const scale = args.unit === 'mm' ? 0.0254 : 1;
    const convert = (v: number) => Number((v * scale).toFixed(10));
    const groups = new Map<string, { net: string; layer: number; length: number;
      segments: number; widths: Set<number>; narrow: number }>();
    const nets = new Set(args.nets);
    const matchedNets = new Set<string>();
    const details = [];
    let length = 0, segments = 0, narrow = 0, checkedSegments = 0;
    for (const t of tracks) {
      if (!t.net || (nets.size && !nets.has(t.net)) ||
          (args.layer !== undefined && args.layer !== t.layer)) continue;
      matchedNets.add(t.net);
      const key = JSON.stringify([t.net, t.layer]);
      if (!groups.has(key)) groups.set(key, { net: t.net, layer: t.layer, length: 0,
        segments: 0, widths: new Set(), narrow: 0 });
      const g = groups.get(key)!;
      const distance = Math.hypot(t.endX - t.startX, t.endY - t.startY);
      g.length += distance;
      length += distance;
      segments++;
      g.segments++;
      const width = convert(t.width);
      g.widths.add(width);
      const minWidth = widths.get(t.net) ?? args.minWidth;
      if (minWidth !== undefined) checkedSegments++;
      const below = minWidth !== undefined && width < minWidth;
      if (below) {
        narrow++;
        g.narrow++;
      }
      if (args.detail && ((args.minWidth === undefined && !widths.size) || below)) {
        details.push({ primitiveId: t.primitiveId, net: t.net, layer: t.layer,
          width, minWidth, length: convert(distance),
          start: [convert(t.startX), convert(t.startY)], end: [convert(t.endX), convert(t.endY)] });
      }
    }
    const rows = [...groups.values()].sort((a, b) => b.length - a.length)
      .map(g => ({ ...g, length: convert(g.length), widths: [...g.widths].sort((a, b) => a - b),
        minWidth: widths.get(g.net) ?? args.minWidth }));
    const summary = { projectUuid, documentUuid, unit: args.unit, length: convert(length), segments, narrow,
      checkedSegments, netsWithoutSegments: [...(nets.size ? nets : widths.keys())].filter(net => !matchedNets.has(net)),
      minWidth: args.minWidth, note: '只统计带网络名的直线，圆弧和过孔未计入长度。' };
    return args.detail ? result(details, args, summary) : result(rows, args, summary);
  });
}
