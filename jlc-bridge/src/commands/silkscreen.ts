// 丝印：查询、冲突检测、单个移动、自动避让。

import { edaApi } from '../eda';
import { locateOccupied, padsOf, type OccupiedZone } from './assembly';
import { boxInside, boxIntersects, round3, toFinite, type Box } from './util';
import { getBoardBoundingBox, getPads, getSelectedPrimitiveIdSet, primitiveBox } from './pcb-state';

/** EDA 的层 ID：3 顶层丝印，4 底层丝印 */
const SILKSCREEN_LAYERS = new Set<number>([3, 4]);

/**
 * 丝印上的字来自两种图元，挪位置时写回各自的图元对象：
 * - 文本 IPCB_PrimitiveString：直接放在板上的文字。pcb_PrimitiveString.getAll() 只给这种（pcb.js 里按 !getParent() 过滤了）。
 * - 属性 IPCB_PrimitiveAttribute：挂在元件上的文字，位号、值都是这种，由 pcb_PrimitiveAttribute.getAll() 给出。
 */
/** 丝印图元，属性多带所属元件的位号 */
type SilkRow =
  | { kind: 'string'; row: IPCB_PrimitiveString }
  | { kind: 'attribute'; row: IPCB_PrimitiveAttribute; designator: string };

type SilkMove = { x: number; y: number; rotation?: number };
type PlannedMove = {
  primitiveId: string; text: string; layer: number;
  from: Required<SilkMove>; to: Required<SilkMove>;
};

/** 属性在画布上有没有字。EDA 自己挪属性文字前也是这么判断的（pcb.js 的 modifyAttrPosition） */
function attributeShowsText(row: IPCB_PrimitiveAttribute): boolean {
  return (
    (row.getState_KeyVisible() && Boolean(row.getState_Key())) ||
    (row.getState_ValueVisible() && Boolean(row.getState_Value()))
  );
}

/** 属性在画布上显示的字，和 pcb.js 的 getText() 一致：Key、Value 都显示时是「Key:Value」 */
function attributeText(row: IPCB_PrimitiveAttribute): string {
  const key = row.getState_Key();
  const value = row.getState_Value();
  if (row.getState_KeyVisible()) return row.getState_ValueVisible() ? `${key}:${value}` : key;
  return value;
}

/** 顶层、底层丝印上的文本，加上丝印层上显示出字来的元件属性（位号等） */
async function collectSilkscreenRows(): Promise<SilkRow[]> {
  const api = edaApi();
  if (!api?.pcb_PrimitiveString?.getAll) throw new Error('这版 嘉立创EDA 不支持文本查询');
  if (!api?.pcb_PrimitiveAttribute?.getAll) throw new Error('这版 嘉立创EDA 不支持元件属性查询，读不到位号');
  if (!api?.pcb_PrimitiveComponent?.getAll) {
    throw new Error('这版 嘉立创EDA 不支持元件查询，查不出属性属于哪个元件');
  }

  const rows: SilkRow[] = [];
  const strings: IPCB_PrimitiveString[] = await api.pcb_PrimitiveString.getAll();
  for (const row of strings) {
    if (SILKSCREEN_LAYERS.has(row.getState_Layer())) rows.push({ kind: 'string', row });
  }

  const components: IPCB_PrimitiveComponent[] = await api.pcb_PrimitiveComponent.getAll();
  const designators = new Map<string, string | undefined>();
  for (const component of components) {
    designators.set(component.getState_PrimitiveId(), component.getState_Designator());
  }
  // 列表里是全部元件的全部属性，多数是隐藏的（Key、Value 都不显示），
  // 隐藏属性可能没有摆放位置，这时 pcb.js 把位置记成原点
  const attributes: IPCB_PrimitiveAttribute[] = await api.pcb_PrimitiveAttribute.getAll();
  for (const row of attributes) {
    if (!SILKSCREEN_LAYERS.has(row.getState_Layer()) || !attributeShowsText(row)) continue;
    const primitiveId = row.getState_PrimitiveId();
    const parentId = row.getState_ParentPrimitiveId();
    // pcb.js 里这两个接口遍历的是同一批元件，对不上说明 EDA 的数据变了
    if (!designators.has(parentId)) {
      throw new Error(`属性 ${primitiveId} 的父图元 ${parentId} 不在元件列表里`);
    }
    const designator = designators.get(parentId);
    if (designator === undefined) {
      throw new Error(`元件 ${parentId} 没有位号，认不出丝印上的 ${row.getState_Key()} 属性 ${primitiveId} 属于谁`);
    }
    rows.push({ kind: 'attribute', row, designator });
  }
  return rows;
}

/** 文本和属性各自的字段，属性多带 Key、Value 和所属元件；label 用在报错里 */
function ownFields(silk: SilkRow): { label: string; fields: Record<string, unknown> } {
  if (silk.kind === 'string') {
    const { row } = silk;
    return {
      label: '丝印',
      fields: { kind: 'string', text: row.getState_Text(), x: row.getState_X(), y: row.getState_Y() },
    };
  }

  const { row, designator } = silk;
  const key = row.getState_Key();
  const x = row.getState_X();
  const y = row.getState_Y();
  // api-types 里属性坐标的类型是 number | null。pcb.js 只会把隐藏的属性标成没有摆放位置（positionIsNull），
  // 显示着的属性拿到 null 说明 EDA 的数据格式变了
  if (x === null || y === null) {
    throw new Error(`元件 ${designator} 的 ${key} 属性 ${row.getState_PrimitiveId()} 显示在丝印上，却没有坐标`);
  }
  return {
    label: `元件 ${designator} 的 ${key} 属性`,
    fields: {
      kind: 'attribute',
      text: attributeText(row),
      key,
      value: row.getState_Value(),
      valueVisible: row.getState_ValueVisible(),
      parentPrimitiveId: row.getState_ParentPrimitiveId(),
      designator,
      x,
      y,
    },
  };
}

async function buildSilkscreenItem(silk: SilkRow, selectedSet: Set<string>): Promise<any> {
  const { row } = silk;
  const primitiveId = row.getState_PrimitiveId();
  const { label, fields } = ownFields(silk);
  const bbox = await primitiveBox(label, primitiveId);
  return {
    primitiveId,
    ...fields,
    rotation: row.getState_Rotation(),
    mirror: row.getState_Mirror(),
    fontSize: row.getState_FontSize(),
    layer: row.getState_Layer(),
    locked: row.getState_PrimitiveLock(),
    selected: selectedSet.has(primitiveId),
    bbox,
    width: bbox.maxX - bbox.minX,
    height: bbox.maxY - bbox.minY,
  };
}

type Obstacle = { primitiveId: string; net: string; box: Box; layer?: number };

function padOnSide(pad: Obstacle, layer: number) {
  return pad.layer === 1 ? layer === 3 : pad.layer === 2 ? layer === 4 : true;
}

async function toObstacle(kind: string, row: IPCB_PrimitivePad | IPCB_PrimitiveVia): Promise<Obstacle> {
  const primitiveId = row.getState_PrimitiveId();
  return { primitiveId, net: row.getState_Net() ?? '', box: await primitiveBox(kind, primitiveId) };
}

async function collectAllObstacles(): Promise<{ pads: Obstacle[]; vias: Obstacle[] }> {
  const api = edaApi();
  if (!api?.pcb_PrimitivePad?.getAll || !api?.pcb_PrimitiveVia?.getAll) {
    throw new Error('这版 嘉立创EDA 不支持焊盘或过孔查询，没法判断丝印压没压到它们');
  }
  const padRows: IPCB_PrimitivePad[] = await api.pcb_PrimitivePad.getAll();
  const viaRows: IPCB_PrimitiveVia[] = await api.pcb_PrimitiveVia.getAll();
  const pads: Obstacle[] = [];
  for (const row of padRows) pads.push({ ...await toObstacle('焊盘', row), layer: row.getState_Layer() });
  const vias: Obstacle[] = [];
  for (const row of viaRows) vias.push(await toObstacle('过孔', row));
  return { pads, vias };
}

function clearance(value = 0.5) {
  if (!Number.isFinite(value) || value < 0) throw new Error('焊盘间距必须是非负的有限数字');
  return value;
}

function padDistance(a: Box, b: Box) {
  return Math.hypot(Math.max(0, a.minX - b.maxX, b.minX - a.maxX),
    Math.max(0, a.minY - b.maxY, b.minY - a.maxY));
}

function padConflict(box: Box, layer: number, pad: Obstacle, minimum: number) {
  if (!padOnSide(pad, layer)) return false;
  const distance = padDistance(box, pad.box);
  return distance === 0 || distance < minimum;
}

async function detectConflicts(silkscreens: any[], minimum: number): Promise<{
  pads: Obstacle[];
  vias: Obstacle[];
  perSilk: Map<string, any[]>;
  stats: { totalConflicts: number; byType: Record<string, number> };
  boardBox?: Box;
}> {
  const { pads, vias } =
    silkscreens.length > 0 ? await collectAllObstacles() : { pads: [], vias: [] };
  const boardBox = await getBoardBoundingBox();
  const perSilk = new Map<string, any[]>();
  const byType: Record<string, number> = {};
  let totalConflicts = 0;

  const push = (silkId: string, conflict: any) => {
    if (!perSilk.has(silkId)) perSilk.set(silkId, []);
    perSilk.get(silkId)!.push(conflict);
    const key = String(conflict.type || 'unknown');
    byType[key] = (byType[key] || 0) + 1;
    totalConflicts += 1;
  };

  for (const silk of silkscreens) {
    const silkBox: Box | undefined = silk?.bbox;
    const silkId = String(silk?.primitiveId || '');
    if (!silkBox || !silkId) continue;

    if (boardBox && !boxInside(silkBox, boardBox, 0)) {
      push(silkId, { type: 'out_of_board', targetId: 'BOARD', description: '丝印超出板框' });
    }
    for (const pad of pads) {
      if (padConflict(silkBox, silk.layer, pad, minimum)) {
        const distance = padDistance(silkBox, pad.box);
        push(silkId, {
          type: distance === 0 ? 'overlap_pad' : 'pad_clearance',
          distance, minimum,
          targetId: pad.primitiveId,
          net: pad.net || '',
          description: distance === 0 ? '丝印外框与焊盘外框接触或重叠' : '丝印与焊盘间距不足',
        });
      }
    }
    for (const via of vias) {
      if (boxIntersects(silkBox, via.box, 0.5)) {
        push(silkId, {
          type: 'overlap_via',
          targetId: via.primitiveId,
          net: via.net || '',
          description: '丝印压在过孔上',
        });
      }
    }
  }

  for (let i = 0; i < silkscreens.length; i += 1) {
    const a = silkscreens[i];
    if (!a?.bbox || !a?.primitiveId) continue;
    for (let j = i + 1; j < silkscreens.length; j += 1) {
      const b = silkscreens[j];
      if (!b?.bbox || !b?.primitiveId) continue;
      if (a.layer !== b.layer || !boxIntersects(a.bbox, b.bbox, 0.5)) continue;
      push(a.primitiveId, {
        type: 'overlap_silkscreen',
        targetId: b.primitiveId,
        description: '两条丝印互相重叠',
      });
      push(b.primitiveId, {
        type: 'overlap_silkscreen',
        targetId: a.primitiveId,
        description: '两条丝印互相重叠',
      });
    }
  }

  return { perSilk, pads, vias, stats: { totalConflicts, byType }, boardBox: boardBox || undefined };
}

type SilkQuery = { includeConflicts?: boolean; onlyConflicted?: boolean; limit?: number; offset?: number; padClearance?: number };

/** 查丝印，连同每条丝印的图元对象一起给出（自动避让要拿它写回画布） */
async function readSilkscreens(params?: SilkQuery): Promise<{
  result: any;
  rowsById: Map<string, SilkRow>;
  obstacles?: Awaited<ReturnType<typeof detectConflicts>>;
}> {
  const rows = await collectSilkscreenRows();
  const selectedSet = await getSelectedPrimitiveIdSet();
  const limit = Math.max(1, Math.floor(toFinite(params?.limit, rows.length)));
  const offset = params?.offset ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('丝印起始位置需要非负整数');
  const paging = (matchedSilkscreens: number) => ({
    offset, matchedSilkscreens, nextOffset: offset + limit < matchedSilkscreens ? offset + limit : null,
  });
  const check = params?.includeConflicts || params?.onlyConflicted;

  const silkscreens: any[] = [];
  const rowsById = new Map<string, SilkRow>();
  for (const row of check ? rows : rows.slice(offset, offset + limit)) {
    const item = await buildSilkscreenItem(row, selectedSet);
    silkscreens.push(item);
    rowsById.set(item.primitiveId, row);
  }

  if (!check) {
    const result = {
      ...paging(rows.length), totalSilkscreens: rows.length,
      returnedSilkscreens: silkscreens.length, silkscreens,
    };
    return { result, rowsById };
  }

  const padClearance = clearance(params?.padClearance);
  const conflictResult = await detectConflicts(silkscreens, padClearance);
  const onlyConflicted = Boolean(params?.onlyConflicted);
  const output = [];
  let matched = 0;
  for (const item of silkscreens) {
    const conflicts = conflictResult.perSilk.get(item.primitiveId) || [];
    if (onlyConflicted && !conflicts.length) continue;
    matched++;
    if (matched <= offset || output.length >= limit) continue;
    const next = { ...item, hasConflict: conflicts.length > 0, conflicts, conflictCount: conflicts.length };
    output.push(next);
  }

  const result = {
    ...paging(matched), totalSilkscreens: silkscreens.length,
    returnedSilkscreens: output.length,
    conflictSummary: conflictResult.stats, padClearance,
    boardBox: conflictResult.boardBox || null,
    silkscreens: output,
  };
  return { result, rowsById, obstacles: conflictResult };
}

export async function getSilkscreens(params?: SilkQuery): Promise<any> {
  return (await readSilkscreens(params)).result;
}

type PinLabel = { padNumber?: string; padId?: string; text: string; expectedNet?: string };

export async function reviewPinLabels(params: {
  guard?: Guard; designator?: string; layer: number; labels: PinLabel[];
  occupiedZones?: OccupiedZone[];
  maxDistance: number; padClearance: number;
}) {
  if (!params.guard) throw new Error('请指定接口标注所在的 PCB');
  const { result, obstacles } = await readSilkscreens({ includeConflicts: true, padClearance: params.padClearance });
  if (!obstacles) throw new Error('缺少丝印外框检查结果');
  await params.guard();
  const { pads }: { pads: { primitiveId: string; parentPrimitiveId: string; designator: string; padNumber: string; net: string;
    layer: number; hole: { metallization: boolean } | null; bbox?: Box }[] } =
    await getPads({ limit: Number.MAX_SAFE_INTEGER,
      includeBBox: !!params.occupiedZones?.length && !result.silkscreens.length });
  const boxes = new Map(obstacles.pads.map(pad => [pad.primitiveId, pad.box]));
  const anchors = pads.map(pad => ({ ...pad, padNumber: String(pad.padNumber), bbox: boxes.get(pad.primitiveId) ?? pad.bbox }));
  const pins = params.designator ? padsOf(anchors, params.designator) :
    anchors.filter(pad => !pad.parentPrimitiveId && (pad.net || pad.hole?.metallization !== false));
  const occupied = locateOccupied(anchors, pins, params.occupiedZones);
  const ownIds = new Set(pins.map(pin => pin.primitiveId));
  const external = anchors.filter(pin => !ownIds.has(pin.primitiveId) &&
    (pin.net || pin.hole?.metallization !== false) && (pin.layer === 12 || pin.layer === params.layer - 2));
  const requested = new Set(params.labels.map(label => params.designator ? label.padNumber : label.padId));
  if (requested.size !== params.labels.length) throw new Error('检查清单中存在重复的焊盘编号');
  const uncheckedPads = pins.filter(pin => !requested.has(params.designator ? pin.padNumber : pin.primitiveId))
    .map(({ primitiveId, padNumber, net }) => ({ primitiveId, padNumber, net }));
  function distanceTo(box: Box, pin: typeof pins[number]) {
    const target = boxes.get(pin.primitiveId);
    if (!target) throw new Error('焊盘列表已变化，请重新检查');
    return padDistance(box, target);
  }
  const rows = params.labels.map(label => {
    const targets = pins.filter(pin => params.designator ? pin.padNumber === label.padNumber : pin.primitiveId === label.padId);
    if (targets.length !== 1) throw new Error(params.designator ?
      `${params.designator} 的焊盘 ${label.padNumber} 不存在或不唯一` : `未找到独立接线焊盘 ${label.padId}`);
    const target = targets[0];
    const reasons: string[] = [];
    if (label.expectedNet !== undefined && target.net !== label.expectedNet) reasons.push('焊盘网络与要求不符');
    if (!params.designator && target.layer !== 12 && target.layer !== params.layer - 2) reasons.push('接线焊盘位于另一面');
    const matches = [];
    for (const item of result.silkscreens) {
      if (item.layer !== params.layer || item.text.trim() !== label.text) continue;
      const distance = distanceTo(item.bbox, target);
      if (distance > params.maxDistance) continue;
      const nearby = pins.filter(pin => pin !== target && (params.designator || pin.layer === 12 || pin.layer === params.layer - 2))
        .map(pin => ({ padId: pin.primitiveId, padNumber: pin.padNumber, net: pin.net, distance: distanceTo(item.bbox, pin) }))
        .filter(pin => pin.distance <= distance + 0.001);
      const blockedBy = occupied.filter(o => boxIntersects(item.bbox, o.boundsMil)).map(({ index, label }) => ({ index, label }));
      const otherNearby = [];
      for (const pin of external) {
        const gap = distanceTo(item.bbox, pin);
        if (gap <= distance + 0.001) otherNearby.push({ padId: pin.primitiveId, designator: pin.designator,
          padNumber: pin.padNumber, net: pin.net, distance: gap });
      }
      matches.push({ primitiveId: item.primitiveId, locked: item.locked, distance, nearby, otherNearby,
        conflicts: item.conflicts, blockedBy });
    }
    if (!matches.length) reasons.push('指定面与距离内缺少完整标注');
    if (matches.length > 1) reasons.push('附近存在多条同名标注');
    if (matches.some(m => m.nearby.length)) reasons.push(params.designator ?
      '同一元件的其他焊盘更近或等距' : '其他独立焊盘更近或等距');
    if (matches.some(m => m.conflicts.length)) reasons.push('标注存在几何冲突');
    if (matches.some(m => m.otherNearby.length)) reasons.push('接口以外的焊盘更近或等距，请核对标注指向');
    if (matches.some(m => m.blockedBy.length)) reasons.push('标注可能被已安装的物件遮挡');
    return { ...label, net: target.net, padId: target.primitiveId, matches, reasons };
  });
  await params.guard();
  return { designator: params.designator, layer: params.layer, maxDistance: params.maxDistance,
    padClearance: result.padClearance, rows, occupied, uncheckedPads, reviewCount: rows.filter(row => row.reasons.length).length };
}

export async function reviewSilkscreen(params: {
  guard?: Guard; padClearance?: number; minFontSize?: number; minLineWidth?: number;
  requiredTexts?: { text: string; layer?: number; count: number }[];
}) {
  if (!params.guard) throw new Error('请指定检查丝印的目标 PCB');
  const { result, rowsById } = await readSilkscreens({ includeConflicts: true, padClearance: params.padClearance });
  await params.guard();
  const components: IPCB_PrimitiveComponent[] = await edaApi().pcb_PrimitiveComponent.getAll();
  const labels = new Map<string, { primitiveId: string; layer: number; kind: string; parentPrimitiveId?: string }[]>();
  const normalize = (text: string) => text.normalize('NFKC').trim().toUpperCase();
  const conflicts = [];
  const parameters = [];
  const typography = [];
  const directions = new Map<string, Set<number>>();
  for (const item of result.silkscreens) {
    const angle = ((item.rotation % 360) + 360) % 360;
    if (angle % 90) continue;
    const axis = `${item.layer}:${angle % 180}`;
    if (!directions.has(axis)) directions.set(axis, new Set());
    directions.get(axis)!.add(angle);
  }
  for (const item of result.silkscreens) {
    const { primitiveId, layer, kind, parentPrimitiveId, text, key, designator } = item;
    const { row } = rowsById.get(primitiveId)!;
    const lineWidth = row.getState_LineWidth();
    const fontSize = row.getState_FontSize();
    const reasons = [];
    if (params.minLineWidth !== undefined && !(lineWidth >= params.minLineWidth)) reasons.push('笔画设置低于要求或无法读取');
    if (params.minFontSize !== undefined && !(fontSize >= params.minFontSize)) reasons.push('字号低于要求或无法读取');
    if (item.rotation % 90 !== 0) reasons.push('请核对倾斜文字的阅读方向');
    const axis = `${layer}:${((item.rotation % 180) + 180) % 180}`;
    if (directions.get(axis)?.size === 2) reasons.push('同面存在阅读方向相反的文字，请核对装配视角');
    if (item.mirror !== (layer === 4)) reasons.push('请从装配面核对镜像设置');
    if (reasons.length) typography.push({ primitiveId, layer, text, fontSize, lineWidth,
      rotation: item.rotation, mirror: item.mirror, reasons });
    if (item.hasConflict) conflicts.push({ primitiveId, layer, text, locked: item.locked, conflicts: item.conflicts });
    if (kind === 'attribute' && !item.valueVisible) continue;
    if (kind === 'attribute' && key !== 'Designator') {
      if (['Name', 'Value', 'Device', 'Footprint', 'Manufacturer Part', 'Supplier Part'].includes(key)) {
        parameters.push({ primitiveId, layer, text, key, designator });
      }
      continue;
    }
    const label = normalize(kind === 'attribute' ? item.value : text);
    if (!labels.has(label)) labels.set(label, []);
    labels.get(label)!.push({ primitiveId, layer, kind, parentPrimitiveId });
  }
  const missing = [], duplicate = [], detached = [], oppositeSide = [];
  for (const component of components) {
    const designator = component.getState_Designator();
    const primitiveId = component.getState_PrimitiveId();
    const matches = designator ? labels.get(normalize(designator)) ?? [] : [];
    const owner = { designator, primitiveId, layer: component.getState_Layer() };
    if (!matches.length) missing.push(owner);
    if (matches.length > 1) duplicate.push({ ...owner, matches });
    const attached = matches.filter(label => label.parentPrimitiveId === primitiveId);
    if (matches.length && !attached.length) detached.push({ ...owner, matches });
    const expectedLayer = owner.layer === 1 ? 3 : owner.layer === 2 ? 4 : undefined;
    if (expectedLayer && attached.length && !attached.some(label => label.layer === expectedLayer)) {
      oppositeSide.push({ ...owner, matches: attached });
    }
  }
  const protectedIds = new Set<string>();
  const typeIssues = new Set(typography.map(row => row.primitiveId));
  const requiredTexts = params.requiredTexts?.map(requirement => {
    const matches = [];
    for (const item of result.silkscreens) {
      if (item.text.trim() !== requirement.text || (requirement.layer && item.layer !== requirement.layer)) continue;
      protectedIds.add(item.primitiveId);
      matches.push({ primitiveId: item.primitiveId, layer: item.layer, locked: item.locked,
        hasConflict: item.hasConflict, typographyIssue: typeIssues.has(item.primitiveId) });
    }
    const reasons = [];
    if (matches.length < requirement.count) reasons.push('必要标注数量不足');
    if (matches.length > requirement.count) reasons.push('请核对重复标注的用途');
    if (matches.some(item => item.hasConflict)) reasons.push('存在几何冲突');
    if (matches.some(item => item.typographyIssue)) reasons.push('请核对字号、笔画或阅读方向');
    return { ...requirement, actual: matches.length, matches, reasons };
  });
  await params.guard();
  return { componentCount: components.length, textCount: result.totalSilkscreens, padClearance: result.padClearance,
    missing, duplicate, detached, oppositeSide, requiredTexts,
    parameters: parameters.filter(item => !protectedIds.has(item.primitiveId)), typography, conflicts, conflictSummary: result.conflictSummary,
    minFontSize: params.minFontSize, minLineWidth: params.minLineWidth,
    review: '核对独立文字、接口标注、极性和首脚。参数仅供精简参考，另查封装图形、阻焊开窗和制造文件。' };
}

/**
 * 把丝印图元挪到新位置，写回画布。
 * 不调 pcb_PrimitiveString.modify / pcb_PrimitiveAttribute.modify：api.js 里这两个方法调 done() 时没有 await，
 * EDA 拒绝写入时 done() 抛的「对象参数不正确，无法应用到画布」没人接，调用方照样拿到成功。
 * 这里改完坐标直接 await 图元对象的 done()，发的是同一个 modify 请求，写入失败会抛到调用方。
 * done() 发的是对象的全部字段，所以写之前先 reset() 读回画布现状，免得拿查询时的旧值
 * 盖掉用户这段时间里改过的内容（比如位号）；图元已经被删掉时 reset() 直接抛错。
 */
type Guard = () => Promise<unknown>;
async function writeMove(silk: SilkRow, item: Awaited<ReturnType<typeof buildSilkscreenItem>>, move: SilkMove, guard?: Guard) {
  const { row } = silk;
  if (guard) await guard();
  // getAll 给的对象本来就是异步模式；同步模式下 setState_* 会自己调 done()，同样不 await
  row.toAsync();
  await row.reset();
  if (row.getState_PrimitiveLock()) throw new Error('丝印已锁定');
  const current = await buildSilkscreenItem(silk, new Set());
  if (current.layer !== item.layer || current.text !== item.text || current.mirror !== item.mirror ||
      current.x !== item.x || current.y !== item.y || current.rotation !== item.rotation ||
      (silk.kind === 'attribute' && !attributeShowsText(silk.row)) ||
      (['minX', 'minY', 'maxX', 'maxY'] as const).some(k => Math.abs(current.bbox[k] - item.bbox[k]) > 0.001)) {
    throw new Error(`丝印 ${item.primitiveId} 已变化，请重新查询后移动`);
  }
  row.setState_X(move.x);
  row.setState_Y(move.y);
  if (move.rotation !== undefined) row.setState_Rotation(move.rotation);
  if (guard) await guard();
  await row.done();
  if (guard) await guard();
  await row.reset();
  const actual = await buildSilkscreenItem(silk, new Set());
  const angle = Math.abs(actual.rotation - (move.rotation ?? item.rotation)) % 360;
  if (actual.layer !== item.layer || actual.text !== item.text || actual.mirror !== item.mirror ||
      !(Math.min(angle, 360 - angle) < 0.001 && Math.abs(actual.x - move.x) < 0.001 && Math.abs(actual.y - move.y) < 0.001)) {
    throw new Error(`丝印 ${item.primitiveId} 的移动结果不符，请核对画布`);
  }
  if (guard) await guard();
  return actual;
}

function checkPads(box: Box, layer: number, pads: Obstacle[], minimum: number) {
  const pad = pads.find(pad => padConflict(box, layer, pad, minimum));
  if (pad) throw new Error(`丝印与焊盘 ${pad.primitiveId} 的间距不足`);
}

/** 挪一条丝印。primitiveId 可以是文本，也可以是元件属性（位号等） */
export async function moveSilkscreen(params: {
  padClearance?: number;
  guard?: Guard;
  primitiveId: string;
  x: number;
  y: number;
  rotation?: number;
}): Promise<any> {
  if (!params?.primitiveId) throw new Error('需要 primitiveId');
  if (!Number.isFinite(Number(params?.x)) || !Number.isFinite(Number(params?.y))) {
    throw new Error('x/y 必须是数字');
  }
  if (params.rotation !== undefined && !Number.isFinite(Number(params.rotation))) {
    throw new Error('rotation 必须是数字');
  }

  const primitiveId = String(params.primitiveId);
  const move: SilkMove = { x: Number(params.x), y: Number(params.y) };
  if (params.rotation !== undefined) move.rotation = Number(params.rotation);

  const rows = await collectSilkscreenRows();
  const silk = rows.find(s => s.row.getState_PrimitiveId() === primitiveId);
  if (!silk) throw new Error(`找不到可见丝印 ${primitiveId}`);
  const item = await buildSilkscreenItem(silk, new Set());
  if (item.locked) throw new Error('丝印已锁定');
  const { pads, vias } = await collectAllObstacles();
  const minimum = clearance(params.padClearance);
  const boardBox = await getBoardBoundingBox();
  if (!boardBox) throw new Error('无法核对板框范围，请先检查板框');
  const neighbours: { id: string; box: Box }[] = [];
  for (const other of rows) {
    if (other === silk || other.row.getState_Layer() !== item.layer) continue;
    const id = other.row.getState_PrimitiveId();
    neighbours.push({ id, box: await primitiveBox('丝印', id) });
  }
  const checkPosition = (box: Box) => {
    if (!boxInside(box, boardBox)) throw new Error('丝印外框超出板框范围');
    checkPads(box, item.layer, pads, minimum);
    const via = vias.find(other => boxIntersects(box, other.box, 0.5));
    if (via) throw new Error(`丝印与过孔 ${via.primitiveId} 重叠或间距不足`);
    const overlap = neighbours.find(other => boxIntersects(box, other.box, 0.5));
    if (overlap) throw new Error(`丝印与同面文字 ${overlap.id} 重叠或间距不足`);
  };
  checkPosition(candidateBox(item, move.x, move.y, move.rotation ?? item.rotation));
  const actual = await writeMove(silk, item, move, params.guard);
  checkPosition(actual.bbox);
  return { primitiveId, kind: silk.kind, x: actual.x, y: actual.y, rotation: actual.rotation, bbox: actual.bbox };
}

/** 自动避让结果里认图元用的字段，属性多给所属元件的位号 */
function describeItem(item: any): Record<string, unknown> {
  const base = { primitiveId: item.primitiveId, kind: item.kind, text: item.text };
  return item.kind === 'attribute' ? { ...base, designator: item.designator } : base;
}

/** pcb.js 的 gs()：底层的层 ID */
const BOTTOM_LAYERS = new Set<number>([2, 4, 6, 8, 10, 59]);

/**
 * 丝印锚点挪到 (x, y)、转到 rotation 度时的外框。
 *
 * 文本、属性的 x/y 是对齐锚点，不一定是外框中心。pcb.js 的 TextModel 用
 * getMatrix4(对齐偏移, 弧度, 翻转 ? -1 : 1, 锚点) 摆字：字框按对齐方式放到锚点一侧，绕锚点转，
 * 翻转时再把相对锚点的 x 取反。翻转由 Lc() 判断：底层上没勾镜像、顶层上勾了镜像的字是翻转的。
 * 坐标 y 轴向上，角度逆时针为正（api.js 只把坐标乘 10、把弧度换成度）。翻转的字转 Δ，外框绕锚点转的是 -Δ。
 *
 * 所以候选框从 EDA 给的真实外框推：四个角绕原锚点转过角度差，取外接框，再平移到新锚点。
 * 原角度或角度差是 90° 的整数倍时和 EDA 的外框一样。两者都不是时候选框只会偏大，字越细长偏得越多
 * （斜 45° 的 40×10 的字转到 0° 算成 50×50），这种丝印换角度的候选容易被判成冲突，多半只会平移。
 */
function candidateBox(item: any, x: number, y: number, rotation: number): Box {
  const flipped = BOTTOM_LAYERS.has(item.layer) !== item.mirror;
  const turn = ((flipped ? -1 : 1) * (rotation - item.rotation) * Math.PI) / 180;
  const cos = Math.cos(turn);
  const sin = Math.sin(turn);
  const { minX, minY, maxX, maxY } = item.bbox as Box;
  const xs: number[] = [];
  const ys: number[] = [];
  for (const [cornerX, cornerY] of [
    [minX, minY],
    [minX, maxY],
    [maxX, minY],
    [maxX, maxY],
  ]) {
    const dx = cornerX - item.x;
    const dy = cornerY - item.y;
    xs.push(x + dx * cos - dy * sin);
    ys.push(y + dx * sin + dy * cos);
  }
  return { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) };
}

/** 仅在目标位置通过全部几何检查时移动。 */
export async function autoSilkscreen(params?: {
  expectedMoves?: PlannedMove[];
  preview?: boolean;
  allowedRotations?: number[];
  padClearance?: number;
  guard?: Guard;
  designatorsOnly?: boolean;
  maxMoves?: number;
  step?: number;
  maxRadius?: number;
  tryAngles?: number[];
  onlyConflicted?: boolean;
}): Promise<any> {
  const maxMoves = Math.max(1, Math.floor(toFinite(params?.maxMoves, 80)));
  const step = Math.max(2, toFinite(params?.step, 12));
  const maxRadius = params?.maxRadius ?? 96;
  if (!Number.isFinite(maxRadius) || maxRadius < 0 || maxRadius / step > 64) {
    throw new Error('位号搜索半径须为非负数且不超过 64 个网格间距');
  }
  const allowed = params?.allowedRotations;
  if (allowed !== undefined && (!Array.isArray(allowed) || !allowed.length ||
      allowed.some(angle => ![0, 90, 180, 270].includes(angle)))) {
    throw new Error('请从 0、90、180、270 度中选择允许的位号阅读角度');
  }
  const angleCandidates =
    Array.isArray(params?.tryAngles) && params!.tryAngles!.length > 0
      ? params!.tryAngles!.map((a) => toFinite(a, 0))
      : [0, 90, 180, -90];

  const padClearance = clearance(params?.padClearance);
  const { result: silkResult, rowsById, obstacles } = await readSilkscreens({
    includeConflicts: true, padClearance,
  });
  const items: any[] = Array.isArray(silkResult?.silkscreens) ? silkResult.silkscreens : [];
  if (!obstacles) throw new Error('缺少丝印避让所需的障碍物信息');
  const { pads, vias, boardBox } = obstacles;
  if (items.length && !boardBox) throw new Error('无法核对板框范围，请先检查板框');

  const fixedBoxes = new Map<string, Box>();
  const layers = new Map(items.map(item => [item.primitiveId, item.layer]));
  for (const item of items) {
    if (item?.primitiveId && item?.bbox) fixedBoxes.set(String(item.primitiveId), item.bbox as Box);
  }

  const score = (selfId: string, candidate: Box): number => {
    let total = 0;
    for (const pad of pads) if (padConflict(candidate, layers.get(selfId), pad, padClearance)) total += 20;
    for (const via of vias) if (boxIntersects(candidate, via.box, 0.5)) total += 18;
    for (const [otherId, otherBox] of fixedBoxes.entries()) {
      if (otherId === selfId || layers.get(otherId) !== layers.get(selfId)) continue;
      if (boxIntersects(candidate, otherBox, 0.5)) total += 12;
    }
    if (boardBox && !boxInside(candidate, boardBox, 0)) total += 50;
    return total;
  };

  const sorted = items.filter(item => !params?.onlyConflicted || item.hasConflict).sort(
    (a, b) => Number(b?.conflictCount || 0) - Number(a?.conflictCount || 0),
  );
  const details: any[] = [];
  let moved = 0;
  const moves: { silk: SilkRow; item: any; move: Required<SilkMove>; detail: number }[] = [];
  let skipped = 0;

  const extent = Math.floor(maxRadius / step);
  const offsets = [];
  for (let i = -extent; i <= extent; i++) {
    for (let j = -extent; j <= extent; j++) {
      const distance = Math.hypot(i * step, j * step);
      if (distance <= maxRadius) offsets.push({ dx: i * step, dy: j * step, distance });
    }
  }
  offsets.sort((a, b) => a.distance - b.distance || b.dx - a.dx || b.dy - a.dy);

  for (const item of sorted) {
    if (moves.length >= maxMoves) break;
    const primitiveId = String(item?.primitiveId || '');
    if (!primitiveId || item?.locked || (params?.designatorsOnly &&
      (item.kind !== 'attribute' || item.key !== 'Designator' || item.text !== item.designator))) {
      skipped += 1;
      continue;
    }

    const ox: number = item.x;
    const oy: number = item.y;
    const orot: number = item.rotation;
    const originalScore = score(primitiveId, item.bbox);
    if (!originalScore) {
      skipped++;
      details.push({ ...describeItem(item), from: { x: ox, y: oy, rotation: orot, score: 0 }, skipped: true });
      continue;
    }

    let best = { x: ox, y: oy, rotation: orot, score: originalScore, distance: 0 };
    const angles = Array.from(new Set(allowed ?? [orot, ...angleCandidates]));

    for (const offset of offsets) {
      if (best.score === 0 && offset.distance > best.distance + 0.001) break;
      const x = offset.dx ? round3(ox + offset.dx) : ox;
      const y = offset.dy ? round3(oy + offset.dy) : oy;
      const distance = Math.hypot(x - ox, y - oy);
      if (distance > maxRadius + 1e-9 || (best.score === 0 && distance >= best.distance)) continue;
      for (const rotation of angles) {
        if (score(primitiveId, candidateBox(item, x, y, rotation)) === 0) {
          best = { x, y, rotation, score: 0, distance };
          break;
        }
      }
    }

    if (best.score === 0) {
      const silk = rowsById.get(primitiveId);
      if (!silk) throw new Error(`丝印 ${primitiveId} 在查询结果里却没有对应的图元对象`);
      const move = { x: best.x, y: best.y, rotation: best.rotation };
      const bbox = candidateBox(item, best.x, best.y, best.rotation);
      fixedBoxes.set(primitiveId, bbox);
      moves.push({ silk, item, move, detail: details.length });
      details.push({
        ...describeItem(item), layer: item.layer,
        from: { x: ox, y: oy, rotation: orot, score: originalScore, bbox: item.bbox },
        to: { ...move, score: 0, bbox },
      });
    } else {
      skipped += 1;
      details.push({
        ...describeItem(item),
        from: { x: ox, y: oy, rotation: orot, score: originalScore },
        skipped: true,
      });
    }
  }

  const proposed: PlannedMove[] = moves.map(({ item, move }) => ({
    primitiveId: item.primitiveId, text: item.text, layer: item.layer,
    from: { x: item.x, y: item.y, rotation: item.rotation }, to: move,
  }));
  const expected = params?.expectedMoves;
  if (expected) {
    const same = (a: Required<SilkMove>, b: Required<SilkMove>) =>
      a.x === b.x && a.y === b.y && a.rotation === b.rotation;
    if (expected.length !== proposed.length || proposed.some((actual, i) => {
      const prior = expected[i];
      return prior.primitiveId !== actual.primitiveId || prior.text !== actual.text || prior.layer !== actual.layer ||
        !same(prior.from, actual.from) || !same(prior.to, actual.to);
    })) throw new Error('位号避让方案已变化，请重新预览并核对位置');
  }
  if (!params?.preview) {
    for (const { silk, item, move, detail } of moves) {
      const read = await writeMove(silk, item, move, params?.guard);
      moved += 1;
      if (score(item.primitiveId, read.bbox) !== 0) {
        throw new Error(`丝印 ${item.primitiveId} 实际外框与避让方案冲突，已停止自动避让`);
      }
      fixedBoxes.set(item.primitiveId, read.bbox);
      details[detail].to = { x: read.x, y: read.y, rotation: read.rotation, score: 0, bbox: read.bbox };
    }
  }
  const final = moved ? await getSilkscreens({ onlyConflicted: true, padClearance }) : silkResult;
  if (params?.guard) await params.guard();
  const unresolved = final.silkscreens.filter((item: any) => item.hasConflict).map((item: any) => ({
    ...describeItem(item), layer: item.layer, locked: item.locked, conflicts: item.conflicts,
  }));
  if (params?.preview) return { total: sorted.length, planned: moves.length, moves: proposed, moved, skipped, details, currentConflicts: unresolved };
  return { total: sorted.length, moved, improved: moved, skipped, details,
    remainingConflicts: unresolved.length, unresolved };
}
