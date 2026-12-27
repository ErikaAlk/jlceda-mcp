// PCB 写操作：元件搬移、走线、过孔、禁布区、铺铜、差分对/等长组。
//
// 这里几个 create 用了「候选参数组合逐个试」的笨办法（keepout / pour）。
// 不是写着玩的：pcb_PrimitiveRegion.create / pcb_PrimitivePour.create 的签名在
// 不同 EDA 小版本之间变过，多边形对象的构造方式也有两套（createPolygon / 直接给数组），
// 试一遍是唯一能跨版本工作的做法。别「优化」成只试一种。

import { edaApi } from '../eda';
import { primitiveBox } from './pcb-state';
import {
  getPrimitiveId,
  makeRectPolygonSource,
  makeRectPolygonSourceR,
  parsePrimitiveIds,
  getRectParams,
  toFinite,
} from './util';

// ─── 元件 ───

type ComponentMove = { x: number; y: number; rotation?: number };
type Placement = Required<ComponentMove>;

function placement(row: IPCB_PrimitiveComponent): Placement {
  const current = { x: row.getState_X(), y: row.getState_Y(), rotation: row.getState_Rotation() };
  if (!Object.values(current).every(Number.isFinite)) throw new Error('元件位置或角度无效，请核对画布');
  return current;
}

function samePlacement(a: Placement, b: Placement) {
  const delta = (a.rotation % 360) - (b.rotation % 360);
  return Math.abs(a.x - b.x) < 1e-7 && Math.abs(a.y - b.y) < 1e-7 &&
    Math.abs(delta - 360 * Math.round(delta / 360)) < 1e-7;
}

async function findComponentRow(
  designator: string,
): Promise<{ id: string; row: IPCB_PrimitiveComponent }> {
  if (!designator?.trim()) throw new Error('元件位号不能为空');
  const api = edaApi();
  if (!api?.pcb_PrimitiveComponent?.getAll) throw new Error('这版 嘉立创EDA 不支持查询元件');
  const rows: IPCB_PrimitiveComponent[] = await api.pcb_PrimitiveComponent.getAll();
  const matches = rows.filter(row => row.getState_Designator() === designator);
  if (!matches.length) throw new Error(`找不到元件：${designator}`);
  if (matches.length > 1) throw new Error(`位号 ${designator} 对应 ${matches.length} 个元件，请先修正重复位号`);
  const [row] = matches;
  return { id: row.getState_PrimitiveId(), row };
}

/** setState_* 不检查参数：缺 x 时 EDA 只是不改 x，照样回成功；角度不是数时元件的角度会被写成 NaN */
function readComponentMove(params: ComponentMove): ComponentMove {
  if (!Number.isFinite(params?.x) || !Number.isFinite(params?.y)) throw new Error('x/y 必须是数字');
  if (params.rotation !== undefined && !Number.isFinite(params.rotation)) {
    throw new Error('rotation 必须是数字');
  }
  return { x: params.x, y: params.y, rotation: params.rotation };
}

/**
 * 把元件挪到新位置，写回画布，返回写回后的角度。
 * 不调 pcb_PrimitiveComponent.modify：api.js 里它调 done() 时没有 await，
 * EDA 拒绝写入时 done() 抛的「对象参数不正确，无法应用到画布」没人接，调用方照样拿到成功。
 * 这里改完坐标直接 await 图元对象的 done()，发的是同一个 modify 请求，写入失败会抛到调用方。
 * done() 发的是对象的全部字段（层、坐标、角度、锁定、位号、BOM 标记和其它属性，不含封装和焊盘），
 * 所以写之前先 reset() 读回画布现状，免得拿查询时的旧值盖掉用户这段时间里改过的内容；
 * 元件已经被删掉时 reset() 直接抛错。锁定按 reset() 读回的状态判断，查询之后才锁上的元件也不动。
 *
 * reset() 读 BOM 标记用的是 !!attrsMap['Add into BOM']，不加入 BOM 的元件（值是 "no"）也读成 true。
 * 照这个值写回，pcb.js 会先把属性改成 "yes"，再靠 otherProperty 改回 "no"；元件上挂着
 * 「Add into BOM」属性文字时，改回这一步走属性文字的 value setter，它看值没变就返回，BOM 标记停在 "yes"。
 * 所以 reset() 之后按属性表里的原值重新设 BOM 标记，写回时就不会先改再改回。
 */
async function writeComponentMove(
  designator: string,
  row: IPCB_PrimitiveComponent,
  move: ComponentMove,
  guard?: () => Promise<unknown>,
  expected?: Placement,
): Promise<number> {
  // getAll 给的对象本来就是异步模式。同步模式下 reset() 和 setState_* 每改一个字段都会调一次 done()，同样不 await
  row.toAsync();
  await row.reset();
  if (row.getState_Designator() !== designator || (expected && !samePlacement(placement(row), expected))) {
    throw new Error('元件位号、位置或角度已改变，请重新预览');
  }
  if (row.getState_PrimitiveLock()) throw new Error(`元件被锁定：${designator}`);
  // reset() 之后 otherProperty 是画布上完整的属性表
  const attrs = row.getState_OtherProperty();
  if (!attrs) throw new Error(`读回的元件 ${designator} 没有属性表，没法确定 BOM 标记`);
  row.setState_AddIntoBom(attrs['Add into BOM'] === 'yes');
  row.setState_X(move.x);
  row.setState_Y(move.y);
  if (move.rotation !== undefined) row.setState_Rotation(move.rotation);
  if (guard) await guard();
  await row.done();
  return row.getState_Rotation();
}

export async function moveComponent(params: {
  guard?: () => Promise<unknown>;
  designator: string;
  x: number;
  y: number;
  rotation?: number;
}): Promise<any> {
  const move = readComponentMove(params);
  const { row } = await findComponentRow(params.designator);
  return moveKnown(row, params, move);
}

async function moveKnown(row: IPCB_PrimitiveComponent, params: {
  designator: string; guard?: () => Promise<unknown>;
}, move: ComponentMove) {
  const primitiveId = row.getState_PrimitiveId();
  const before = placement(row);
  const layer = row.getState_Layer();
  await writeComponentMove(params.designator, row, move, params.guard, before);
  if (params.guard) await params.guard();
  const read: IPCB_PrimitiveComponent | undefined = await edaApi().pcb_PrimitiveComponent.get(primitiveId);
  if (params.guard) await params.guard();
  if (!read || read.getState_PrimitiveId() !== primitiveId || read.getState_Designator() !== params.designator ||
      read.getState_Layer() !== layer || !samePlacement(placement(read), { ...move, rotation: move.rotation ?? before.rotation })) {
    throw new Error(`无法确认 ${params.designator} 的移动结果，请核对画布`);
  }
  return { moved: params.designator, primitiveId, layer, ...placement(read) };
}

export async function batchMove(params: {
  moves: (ComponentMove & { designator: string })[];
  expectedMoves?: { designator: string; primitiveId: string; from: Placement; to: Placement; layer: number }[];
  guard: () => Promise<unknown>;
}, preview = false) {
  if (typeof params.guard !== 'function' || !params.moves?.length) throw new Error('请指定目标 PCB 和移动清单');
  const components: IPCB_PrimitiveComponent[] = await edaApi().pcb_PrimitiveComponent.getAll();
  const index = new Map<string, IPCB_PrimitiveComponent[]>();
  for (const row of components) {
    const key = row.getState_Designator();
    if (!key) continue;
    const group = index.get(key) ?? [];
    group.push(row);
    index.set(key, group);
  }
  const seen = new Set<string>();
  const plan = params.moves.map(item => {
    const { designator } = item;
    if (!designator?.trim() || seen.has(designator)) throw new Error(`位号为空或重复：${designator}`);
    seen.add(designator);
    const rows = index.get(designator);
    if (rows?.length !== 1) throw new Error(`元件 ${designator} 不存在或位号不唯一`);
    const [row] = rows;
    if (!preview && row.getState_PrimitiveLock()) throw new Error(`元件被锁定：${designator}`);
    placement(row);
    return { row, designator, move: readComponentMove(item) };
  });
  if (preview || params.expectedMoves) {
    const rows = [];
    for (const { row, designator, move } of plan) {
      await params.guard();
      const from = placement(row);
      const to = { ...move, rotation: move.rotation ?? from.rotation };
      const unchanged = samePlacement(from, to);
      const primitiveId = row.getState_PrimitiveId();
      const connections = [];
      if (!unchanged) {
        const pins: IPCB_PrimitiveComponentPad[] | undefined =
          await edaApi().pcb_PrimitiveComponent.getAllPinsByPrimitiveId(primitiveId);
        for (const pin of pins ?? []) {
          const items = await pin.getConnectedPrimitives(false);
          if (items.length) connections.push({
            padId: pin.getState_PrimitiveId(), net: pin.getState_Net(),
            items: items.map(item => ({ id: item.getState_PrimitiveId(), type: item.getState_PrimitiveType() })),
          });
        }
      }
      rows.push({ designator, primitiveId, layer: row.getState_Layer(), from, to, unchanged, locked: row.getState_PrimitiveLock(), connections });
    }
    await params.guard();
    const reviewCount = rows.filter(row => row.locked || row.connections.length).length;
    const expectedMoves = rows.map(({ designator, primitiveId, layer, from, to }) => ({ designator, primitiveId, layer, from, to }));
    if (preview) return { rows, reviewCount, expectedMoves: reviewCount ? null : expectedMoves,
      note: '连接按焊盘列出，包含穿过焊盘的走线。另查目标位置间距、板边和铺铜。' };
    if (reviewCount) throw new Error('存在锁定或已连接的元件，请重新预览并单独复核');
    const expected = params.expectedMoves;
    if (!expected || expected.length !== rows.length || rows.some((row, i) => {
      const prior = expected[i];
      return row.primitiveId !== prior.primitiveId || row.designator !== prior.designator ||
        row.layer !== prior.layer || !samePlacement(row.from, prior.from) || !samePlacement(row.to, prior.to);
    })) throw new Error('元件或移动方案已变化，请重新预览');
  }
  const placements = [];
  for (const { row, designator, move } of plan) {
    await params.guard();
    placements.push(await moveKnown(row, { designator, guard: params.guard }, move));
  }
  return { success: placements.map(p => p.moved), failed: [], placements };
}

/**
 * 搬迁元件：移动元件，并删掉直接连到它焊盘上的走线，避免留下一堆斜拉的残线。
 *
 * 焊盘图元 IPCB_PrimitivePad 没有位号和父元件 ID，这里用 getAllPinsByPrimitiveId() 直接拿元件的焊盘，
 * 给的是完整图元 ID，不含封装自带的过孔。
 * 哪些走线连着焊盘先交给 EDA 判断：getConnectedPrimitives() 走的是 EDA 的连接检查，只看同一网络，
 * 贴片焊盘只看同层、通孔焊盘各层都算，走线铜皮碰到焊盘铜皮就算，端点不在焊盘中心也算
 * （真机上通孔焊盘、大焊盘的走线端点常常离中心好几 mil）。
 * 其中只删端点落在焊盘外框（四边放宽半个线宽）里的直线和圆弧：从焊盘上横穿过去的同网络走线两头还连着别处，
 * 删了会把那条连接断掉。外框比铜皮大（圆形、旋转过的焊盘），横穿走线的拐点正好落在外框角上时仍会被删。
 * 过孔、填充区域不删。
 *
 * 先移动、后删：pcb.js 里移动元件只改元件自己的位置和属性，不碰走线，按移动前记下的 ID 照样删得到；
 * 移动失败时一条走线都还没删。
 */
export async function relocateComponent(params: {
  expectedComponentId?: string;
  expectedTrackIds?: string[];
  guard?: () => Promise<unknown>;
  designator: string;
  x: number;
  y: number;
  rotation?: number;
}, preview = false): Promise<any> {
  const move = readComponentMove(params);
  const api = edaApi();
  if (!api?.pcb_PrimitiveComponent?.getAllPinsByPrimitiveId) {
    throw new Error('这版 嘉立创EDA 不支持查询元件焊盘，没法找出连到元件上的走线');
  }
  if (!api?.pcb_PrimitiveLine?.delete || !api?.pcb_PrimitiveArc?.delete) {
    throw new Error('这版 嘉立创EDA 不支持删除走线');
  }
  const { id: targetId, row: targetRow } = await findComponentRow(params.designator);
  if (params.expectedComponentId !== undefined && params.expectedComponentId !== targetId) {
    throw new Error('当前元件与预览的元件 ID 不符，请重新预览');
  }
  function verifyTracks(ids: string[]) {
    const expected = params.expectedTrackIds;
    if (expected === undefined) return;
    const current = new Set(ids);
    if (expected.length !== current.size || new Set(expected).size !== current.size ||
        !expected.every(id => current.has(id))) {
      throw new Error('受影响的走线与预览不符，请重新预览');
    }
  }
  const componentLocked = targetRow.getState_PrimitiveLock();
  const from = placement(targetRow);
  const to = { ...move, rotation: move.rotation ?? from.rotation };
  const unchanged = samePlacement(from, to);
  if (unchanged) {
    verifyTracks([]);
    if (params.guard) await params.guard();
    if (preview) return { designator: params.designator, componentId: targetId, from, to,
      unchanged, componentLocked, lockedTracks: [], canMove: !componentLocked, affectedTracks: [], netsToReroute: [] };
    return { moved: null, designator: params.designator, unchanged, ...from,
      deletedTracks: [], deletedTrackCount: 0, netsToReroute: [] };
  }
  if (componentLocked && !preview) throw new Error(`元件被锁定：${params.designator}`);

  // 元件一个焊盘都没有时 EDA 返回 undefined
  const pins: IPCB_PrimitiveComponentPad[] =
    (await api.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(targetId)) ?? [];

  // 两个焊盘可能连着同一条线，按 ID 去重
  const lines = new Map<string, IPCB_PrimitiveLine>();
  const arcs = new Map<string, IPCB_PrimitiveArc>();
  for (const pin of pins) {
    // 类型包只公开了 false 这个重载；它比 true 只多给填充区域，下面按类型跳过
    const connected: Array<
      IPCB_PrimitiveLine | IPCB_PrimitiveArc | IPCB_PrimitiveVia | IPCB_PrimitivePolyline | IPCB_PrimitiveFill
    > = await pin.getConnectedPrimitives(false);
    // 外框放在连接查询之后取：连接检查会先刷新焊盘外框，元件刚被挪过时先取可能拿到旧位置
    const padBox = await primitiveBox('焊盘', pin.getState_PrimitiveId());
    // 端点离焊盘外框不到半个线宽，线头的圆帽就压在焊盘上
    const endsOnPad = (t: IPCB_PrimitiveLine | IPCB_PrimitiveArc) => {
      const margin = t.getState_LineWidth() / 2;
      const inside = (x: number, y: number) =>
        x >= padBox.minX - margin &&
        x <= padBox.maxX + margin &&
        y >= padBox.minY - margin &&
        y <= padBox.maxY + margin;
      return inside(t.getState_StartX(), t.getState_StartY()) || inside(t.getState_EndX(), t.getState_EndY());
    };
    for (const item of connected) {
      const type: string = item.getState_PrimitiveType();
      if (type === 'Line') {
        const line = item as IPCB_PrimitiveLine;
        if (endsOnPad(line)) lines.set(line.getState_PrimitiveId(), line);
      } else if (type === 'Arc') {
        const arc = item as IPCB_PrimitiveArc;
        if (endsOnPad(arc)) arcs.set(arc.getState_PrimitiveId(), arc);
      }
    }
  }

  const tracks = [...lines.values(), ...arcs.values()];
  verifyTracks([...lines.keys(), ...arcs.keys()]);
  const locked = tracks.filter((t) => t.getState_PrimitiveLock()).map((t) => t.getState_PrimitiveId());
  const uniqueNets = Array.from(
    new Set(pins.map((pin) => pin.getState_Net() ?? '').filter(Boolean)),
  );
  if (preview) {
    if (params.guard) await params.guard();
    return {
      designator: params.designator, componentId: targetId,
      from, to, unchanged,
      componentLocked, lockedTracks: locked, canMove: !componentLocked && locked.length === 0,
      affectedTracks: tracks.map(track => ({ id: track.getState_PrimitiveId(),
        type: track.getState_PrimitiveType(), net: track.getState_Net(), layer: track.getState_Layer() })),
      netsToReroute: uniqueNets,
    };
  }
  if (locked.length > 0) {
    throw new Error(
      `连到 ${params.designator} 焊盘上的走线被锁定：${locked.join('、')}。解锁之后再搬，这次没有删任何走线，元件也没动`,
    );
  }
  const rotation = await writeComponentMove(params.designator, targetRow, move, params.guard, params.guard && from);
  if (params.guard) {
    await params.guard();
    const read: IPCB_PrimitiveComponent | undefined = await api.pcb_PrimitiveComponent.get(targetId);
    const actual = read && placement(read);
    if (!actual || read?.getState_Designator() !== params.designator ||
        samePlacement(actual, from) || !samePlacement(actual, to)) {
      throw new Error('无法确认元件已移动到目标位置，已停止删除走线，请核对画布');
    }
  }
  async function removeTracks(service: PCB_PrimitiveLine | PCB_PrimitiveArc, ids: string[]) {
    if (!ids.length) return;
    if (params.guard) await params.guard();
    if (!await service.delete(ids)) throw new Error(`元件已移动，删除走线失败，请检查：${ids.join('、')}`);
    if (params.guard) {
      await params.guard();
      const remaining = new Set(await service.getAllPrimitiveId());
      const failed = ids.filter(id => remaining.has(id));
      if (failed.length) throw new Error(`元件已移动，仍有走线未删除：${failed.join('、')}`);
    }
  }
  await removeTracks(api.pcb_PrimitiveLine, [...lines.keys()]);
  await removeTracks(api.pcb_PrimitiveArc, [...arcs.keys()]);
  const deletedTracks = tracks.map((t) => t.getState_PrimitiveId());

  return {
    moved: params.designator,
    x: move.x,
    y: move.y,
    rotation,
    deletedTracks,
    deletedTrackCount: deletedTracks.length,
    netsToReroute: uniqueNets,
  };
}

export async function selectComponent(params: { designator: string; guard: () => Promise<unknown> }) {
  if (typeof params.guard !== 'function') throw new Error('请先指定选中元件的目标 PCB');
  const { id } = await findComponentRow(params.designator);
  const selection = edaApi().pcb_SelectControl;
  await params.guard();
  if (!await selection.clearSelected()) throw new Error('EDA 未能清空当前选区');
  await params.guard();
  if (!await selection.doSelectPrimitives([id])) throw new Error('EDA 未能选中指定元件');
  await params.guard();
  const ids: string[] = await selection.getAllSelectedPrimitives_PrimitiveId();
  if (ids.length !== 1 || ids[0] !== id) throw new Error('当前选区与指定元件不符，请核对画布');
  return { selected: params.designator, primitiveId: id };
}

type SelectedPrimitive = IPCB_Primitive & {
  getState_PrimitiveLock?: () => boolean;
  getState_Designator?: () => string;
  getState_Net?: () => string;
  getState_Layer?: () => number;
};

export async function inspectSelection(params: { guard: () => Promise<unknown> }) {
  if (typeof params.guard !== 'function') throw new Error('请先指定读取选区的目标 PCB');
  const selection = edaApi().pcb_SelectControl;
  const selected: SelectedPrimitive[] = await selection.getAllSelectedPrimitives();
  const rows = selected.map(row => ({
    primitiveId: row.getState_PrimitiveId(), type: row.getState_PrimitiveType(),
    locked: row.getState_PrimitiveLock?.() ?? null, designator: row.getState_Designator?.(),
    net: row.getState_Net?.(), layer: row.getState_Layer?.(),
  }));
  const ids: string[] = await selection.getAllSelectedPrimitives_PrimitiveId();
  await params.guard();
  const known = new Set(rows.map(row => row.primitiveId));
  if (known.size !== rows.length || new Set(ids).size !== ids.length ||
      ids.length !== rows.length || ids.some(id => !id || !known.has(id))) {
    throw new Error('选区已变化或存在无法识别的图元，请重新选择');
  }
  return { count: rows.length, primitiveIds: ids, rows };
}

export async function deleteSelected(params: { guard: () => Promise<unknown>; expectedIds: string[] }) {
  const { expectedIds } = params;
  if (!Array.isArray(expectedIds) || !expectedIds.length || new Set(expectedIds).size !== expectedIds.length) {
    throw new Error('请先读取选区并提供完整且无重复的图元编号');
  }
  const { rows, primitiveIds } = await inspectSelection(params);
  const ids = new Set(primitiveIds);
  if (ids.size !== expectedIds.length || expectedIds.some(id => !ids.has(id))) throw new Error('选区已变化，请重新核对');
  if (rows.some(row => row.locked !== false)) throw new Error('选区中有锁定状态未知或已锁定的图元');
  const type = rows[0].type;
  if (rows.some(row => row.type !== type)) throw new Error('请按图元类型分别选择和删除');
  const supported = ['Component', 'Line', 'Arc', 'Via', 'String', 'Fill', 'Polyline', 'Pour', 'Region', 'Image', 'Dimension', 'Object'];
  if (!supported.includes(type)) throw new Error(`无法直接删除选中的 ${type}，请核对图元归属`);
  const service = edaApi()[`pcb_Primitive${type}`];
  const current = new Set(await service.getAllPrimitiveId());
  if (expectedIds.some(id => !current.has(id))) throw new Error('选区含有无法独立操作的图元，请重新核对');
  await params.guard();
  if (!await service.delete(expectedIds)) throw new Error('EDA 未确认删除结果，请核对画布');
  await params.guard();
  const remaining = new Set(await service.getAllPrimitiveId());
  await params.guard();
  if (expectedIds.some(id => remaining.has(id))) throw new Error('选中图元仍存在，请核对画布');
  return { deleted: true, type, deletedIds: expectedIds };
}

export async function createPcbComponent(params: {
  guard?: () => Promise<unknown>;
  component: { libraryUuid: string; uuid: string };
  layer: number;
  x: number;
  y: number;
  rotation?: number;
}): Promise<any> {
  const api = edaApi();
  if (!api?.pcb_PrimitiveComponent?.create) throw new Error('这版 嘉立创EDA 不支持放置元件');
  const { component, layer, x, y, rotation } = params;
  readComponentMove(params);
  if (layer !== 1 && layer !== 2) throw new Error('请指定元件安装面，1 顶面或 2 底面');
  if (!component?.libraryUuid || !component?.uuid) {
    throw new Error('需要 component.libraryUuid 和 component.uuid');
  }
  if (params.guard) await params.guard();
  const result: IPCB_PrimitiveComponent | undefined = await api.pcb_PrimitiveComponent.create(
    { libraryUuid: component.libraryUuid, uuid: component.uuid },
    layer,
    x,
    y,
    rotation ?? 0,
    false,
  );
  const primitiveId = result?.getState_PrimitiveId();
  if (!primitiveId) throw new Error('放置后未取得图元编号，请核对画布，避免重复放置');
  if (params.guard) await params.guard();
  const row: IPCB_PrimitiveComponent | undefined = await api.pcb_PrimitiveComponent.get(primitiveId);
  if (params.guard) await params.guard();
  if (!row || row.getState_PrimitiveId() !== primitiveId) throw new Error(`未能读回新元件 ${primitiveId}，请核对画布`);
  const actual = placement(row);
  if (row.getState_Layer() !== layer || !samePlacement(actual, { x, y, rotation: rotation ?? 0 })) {
    throw new Error(`新元件 ${primitiveId} 的安装面、位置或角度与要求不同，请核对画布，避免重复放置`);
  }
  return { primitiveId, designator: row.getState_Designator(), layer, ...actual, footprint: row.getState_Footprint() };
}

// ─── 走线 / 过孔 ───

export async function routeTrack(params: {
  guard?: () => Promise<unknown>;
  net: string;
  points: Array<{ x: number; y: number }>;
  layer: number;
  width?: number;
}): Promise<any> {
  const api = edaApi();
  if (!api?.pcb_PrimitiveLine?.create) throw new Error('这版 嘉立创EDA 不支持画走线');

  const points = Array.isArray(params?.points) ? params.points : [];
  if (points.length < 2) throw new Error('points 至少要两个点');

  const width = params.width ?? 10;
  if (!Number.isFinite(width) || width <= 0) throw new Error('线宽必须是正数');
  if (!points.every(point => Number.isFinite(point?.x) && Number.isFinite(point?.y))) {
    throw new Error('走线坐标必须是有限数字');
  }
  for (let i = 1; i < points.length; i++) {
    if (points[i].x === points[i - 1].x && points[i].y === points[i - 1].y) {
      throw new Error(`第 ${i} 段走线端点重合`);
    }
  }
  const layers: IPCB_LayerItem[] = await api.pcb_Layer.getAllLayers();
  if (!layers.some(layer => layer.id === params.layer && layer.type === 'SIGNAL' && layer.layerStatus !== 0 && !layer.locked)) {
    throw new Error('请选择当前 PCB 已启用且未锁定的信号层');
  }
  const created: string[] = [];
  const near = (u: number, v: number) => Math.abs(u - v) < 0.001;
  for (let i = 0; i < points.length - 1; i += 1) {
    const p1 = points[i];
    const p2 = points[i + 1];
    if (params.guard) await params.guard();
    const line = await api.pcb_PrimitiveLine.create(
      params.net, params.layer, p1.x, p1.y, p2.x, p2.y, width, false);
    const id = line?.getState_PrimitiveId();
    if (!id) throw new Error(`第 ${i + 1} 段未返回走线 ID，已核实 ${created.length} 段，请检查画布`);
    if (params.guard) await params.guard();
    const read: IPCB_PrimitiveLine | undefined = await api.pcb_PrimitiveLine.get(id);
    if (!read) throw new Error(`未读回第 ${i + 1} 段走线 ${id}，请检查画布`);
    const same = (a: typeof p1, b: typeof p2) => near(read.getState_StartX(), a.x) &&
      near(read.getState_StartY(), a.y) && near(read.getState_EndX(), b.x) && near(read.getState_EndY(), b.y);
    if (read.getState_Layer() !== params.layer || read.getState_Net() !== params.net ||
        !near(read.getState_LineWidth(), width) || !(same(p1, p2) || same(p2, p1))) {
      throw new Error(`第 ${i + 1} 段走线读回结果与请求不符，请核对 ${id}`);
    }
    created.push(id);
  }

  return {
    createdSegments: created.length,
    primitiveIds: created,
    failedSegments: [],
  };
}

export async function deleteTracks(params: DeleteParams) {
  const api = edaApi();
  const layers: IPCB_LayerItem[] = await api.pcb_Layer.getAllLayers();
  const allowed = new Set(layers.filter(layer => layer.type === 'SIGNAL' && layer.layerStatus !== 0 && !layer.locked)
    .map(layer => layer.id));
  return deleteVerified(api.pcb_PrimitiveLine, params, '走线', item => {
    if (!('getState_Layer' in item) || !allowed.has(item.getState_Layer())) {
      throw new Error(`只能删除已启用且未锁定的信号层走线：${item.getState_PrimitiveId()}`);
    }
  });
}

/** 创建过孔，钻孔直径支持 holeDiameter 和 drill。 */
export async function createVia(params: {
  net: string;
  x: number;
  y: number;
  holeDiameter?: number;
  drill?: number;
  diameter?: number;
  viaType?: number;
  primitiveLock?: boolean;
  guard?: () => Promise<unknown>;
}): Promise<any> {
  const api = edaApi();
  if (!api?.pcb_PrimitiveVia?.create) throw new Error('这版 嘉立创EDA 不支持建过孔');

  const net = String(params?.net || '').trim();
  if (!net) throw new Error('需要 net');

  const { x, y, diameter, viaType, primitiveLock = false } = params;
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('过孔坐标必须是有限数字');
  const holeDiameter = params.holeDiameter ?? params.drill;
  if (params.drill !== undefined && params.drill !== holeDiameter) throw new Error('两处钻孔直径不一致');
  if (holeDiameter === undefined || !Number.isFinite(holeDiameter) || holeDiameter <= 0) throw new Error('钻孔直径必须是正数');
  if (diameter === undefined || !Number.isFinite(diameter) || diameter <= holeDiameter) throw new Error('过孔外径必须大于钻孔直径');
  // 4.1.140 按 0.1 mil 保存半径，写入前检查直径能否精确表示。
  for (const [label, value] of [['钻孔直径', holeDiameter], ['过孔外径', diameter]] as const) {
    const steps = value * 5;
    if (!Number.isSafeInteger(Math.round(steps))) throw new Error(`${label}超出数值范围`);
    if (Math.round(steps) > 0 && Math.abs(steps - Math.round(steps)) < 1e-9) continue;
    const choices = [Math.floor(steps) / 5, Math.ceil(steps) / 5]
      .filter(d => label === '钻孔直径' ? d > 0 && d * 5 < Math.round(diameter * 5) : d * 5 > Math.round(holeDiameter * 5));
    const hint = choices.length ? `，相邻可选值为 ${choices.join(' 或 ')} mil` : '，请同时调整钻孔直径和外径';
    throw new Error(`${label}必须是 0.2 mil 的整数倍${hint}`);
  }
  if (Math.round(diameter * 5) <= Math.round(holeDiameter * 5)) throw new Error('过孔外径与钻孔直径至少相差 0.2 mil');
  if (viaType !== undefined && ![0, 1, 2].includes(viaType)) throw new Error('过孔类型无效');
  if (typeof primitiveLock !== 'boolean') throw new Error('过孔锁定状态必须是布尔值');

  if (params.guard) await params.guard();
  const via = await api.pcb_PrimitiveVia.create(
    net,
    x,
    y,
    holeDiameter,
    diameter,
    viaType,
    undefined,
    undefined,
    primitiveLock,
  );
  const primitiveId = via?.getState_PrimitiveId();
  if (!primitiveId) throw new Error('创建过孔未返回图元 ID，请检查画布');
  if (params.guard) await params.guard();
  const read: IPCB_PrimitiveVia | undefined = await api.pcb_PrimitiveVia.get(primitiveId);
  if (!read) throw new Error(`未读回过孔 ${primitiveId}，请检查画布`);
  const near = (a: number, b: number) => Math.abs(a - b) < 0.001;
  if (read.getState_PrimitiveId() !== primitiveId || read.getState_Net() !== net ||
      !near(read.getState_X(), x) || !near(read.getState_Y(), y) ||
      !near(read.getState_HoleDiameter(), holeDiameter) || !near(read.getState_Diameter(), diameter) ||
      read.getState_ViaType() !== (viaType ?? 0) || read.getState_PrimitiveLock() !== primitiveLock) {
    throw new Error(`过孔读回结果与请求不符，请核对 ${primitiveId}`);
  }
  return { primitiveId, net, x: read.getState_X(), y: read.getState_Y(), holeDiameter: read.getState_HoleDiameter(),
    diameter: read.getState_Diameter(), viaType: read.getState_ViaType(), primitiveLock: read.getState_PrimitiveLock() };
}

interface DeleteParams {
  primitiveIds?: unknown;
  primitiveId?: unknown;
  id?: unknown;
  guard?: () => Promise<unknown>;
}

function deletionIds(params: DeleteParams) {
  const values = params.primitiveIds ?? [params.primitiveId ?? params.id];
  if (!Array.isArray(values) || !values.length || values.some(id => typeof id !== 'string' || !id.trim())) {
    throw new Error('请提供非空图元 ID 列表');
  }
  const ids: string[] = values.map(id => id.trim());
  if (new Set(ids).size !== ids.length) throw new Error('删除列表中有重复图元 ID');
  return ids;
}

async function deleteVerified(service: PCB_PrimitiveVia | PCB_PrimitiveLine, params: DeleteParams,
  label: '走线' | '过孔', check?: (item: IPCB_PrimitiveLine | IPCB_PrimitiveVia) => void) {
  const primitiveIds = deletionIds(params);
  if (params.guard) await params.guard();
  const items = await service.get(primitiveIds);
  const found = new Set(items.map(item => item.getState_PrimitiveId()));
  const missing = primitiveIds.filter(id => !found.has(id));
  if (missing.length) throw new Error(`找不到指定${label}：${missing.join('、')}`);
  if (items.length !== primitiveIds.length) throw new Error('读回图元数量与删除列表不符');
  for (const item of items) {
    if (item.getState_PrimitiveType() !== (label === '走线' ? 'Line' : 'Via')) {
      throw new Error(`图元类型与${label}不符：${item.getState_PrimitiveId()}`);
    }
    if (item.getState_PrimitiveLock()) throw new Error(`${label}已锁定：${item.getState_PrimitiveId()}`);
    check?.(item);
  }
  if (params.guard) await params.guard();
  const deleted = await service.delete(primitiveIds);
  if (params.guard) await params.guard();
  const current = await service.getAllPrimitiveId();
  if (!Array.isArray(current)) throw new Error(`无法核对${label}删除结果，请检查画布`);
  const remaining = new Set(current);
  const failed = primitiveIds.filter(id => remaining.has(id));
  if (failed.length) throw new Error(`仍有${label}未删除：${failed.join('、')}`);
  if (!deleted) throw new Error(`EDA 报告删除${label}失败，但已查不到目标 ID，请核对画布`);
  return { deleted: true, primitiveIds };
}

export function deleteVia(params: DeleteParams) {
  return deleteVerified(edaApi().pcb_PrimitiveVia, params, '过孔');
}

// ─── 禁布区 / 铺铜 ───

function buildRectPolygonCandidates(rect: {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}): any[] {
  const api = edaApi();
  const sourceLine = makeRectPolygonSource(rect.x1, rect.y1, rect.x2, rect.y2);
  const sourceRect = makeRectPolygonSourceR(rect.x1, rect.y1, rect.x2, rect.y2);
  const list: any[] = [];
  const add = (item: any) => {
    if (item) list.push(item);
  };
  add(api?.pcb_MathPolygon?.createPolygon?.(sourceLine as any));
  add(api?.pcb_MathPolygon?.createPolygon?.(sourceRect as any));
  add(api?.pcb_MathPolygon?.createComplexPolygon?.(sourceLine as any));
  add(api?.pcb_MathPolygon?.createComplexPolygon?.(sourceRect as any));
  add(sourceLine as any);
  add(sourceRect as any);
  return list;
}

export async function createKeepoutRect(params: any): Promise<any> {
  const api = edaApi();
  if (!api?.pcb_PrimitiveRegion?.create || !api?.pcb_MathPolygon?.createPolygon) {
    throw new Error('这版 嘉立创EDA 不支持建禁布区');
  }

  const rect = getRectParams(params);
  const requestedLayer = Number.isFinite(Number(params?.layer)) ? Number(params.layer) : 12;
  const ruleTypes =
    Array.isArray(params?.ruleTypes) && params.ruleTypes.length > 0
      ? params.ruleTypes.map((i: any) => Number(i)).filter((i: number) => Number.isFinite(i))
      : [2, 3, 5, 6, 7];
  const regionName = String(params?.regionName || `KEEP_OUT_${Date.now()}`);
  const lineWidth = Math.max(0, toFinite(params?.lineWidth, 4));
  const primitiveLock = Boolean(params?.primitiveLock);

  const attempt = await tryCombinations(
    [
      Array.from(new Set([requestedLayer, 12, 1, 2])),
      buildRectPolygonCandidates(rect),
      [ruleTypes, [5], [2, 3, 5, 6, 7], undefined],
      [regionName, undefined],
      [lineWidth, undefined],
    ],
    ([layer, polygon, rt, rn, lw]) =>
      api.pcb_PrimitiveRegion.create(layer, polygon, rt, rn, lw, primitiveLock),
    '建禁布区失败',
  );

  const [usedLayer, , usedRuleTypes, usedName, usedLineWidth] = attempt.args;
  return {
    primitiveId: getPrimitiveId(attempt.value),
    layer: usedLayer,
    ruleTypes: Array.isArray(usedRuleTypes) ? usedRuleTypes : [],
    regionName: usedName || '',
    lineWidth: Number.isFinite(Number(usedLineWidth)) ? Number(usedLineWidth) : null,
    rect,
  };
}

export async function deleteRegion(params: any): Promise<any> {
  const api = edaApi();
  if (!api?.pcb_PrimitiveRegion?.delete) throw new Error('这版 嘉立创EDA 不支持删除禁布区');
  const primitiveIds = parsePrimitiveIds(params);
  const ok = await api.pcb_PrimitiveRegion.delete(primitiveIds as any);
  return { deleted: Boolean(ok), primitiveIds: toArray(primitiveIds) };
}

export async function createPourRect(params: any): Promise<any> {
  const api = edaApi();
  if (!api?.pcb_PrimitivePour?.create || !api?.pcb_MathPolygon?.createPolygon) {
    throw new Error('这版 嘉立创EDA 不支持铺铜');
  }

  const net = String(params?.net || '').trim();
  if (!net) throw new Error('需要 net');
  const rect = getRectParams(params);
  const requestedLayer = Number.isFinite(Number(params?.layer)) ? Number(params.layer) : 1;
  const fillMethod = String(params?.fillMethod || 'solid').trim().toLowerCase();
  const preserveSilos = Boolean(params?.preserveSilos);
  const pourName = String(params?.pourName || `POUR_${net}_${Date.now()}`);
  const pourPriority = Math.max(1, Math.floor(toFinite(params?.pourPriority, 1)));
  const lineWidth = Math.max(0, toFinite(params?.lineWidth, 8));
  const primitiveLock = Boolean(params?.primitiveLock);

  const attempt = await tryCombinations(
    [
      Array.from(new Set([requestedLayer, 1, 2])),
      buildRectPolygonCandidates(rect),
      Array.from(new Set([fillMethod, 'solid', undefined])),
      Array.from(new Set([preserveSilos, false, true])),
      [pourName, undefined],
      [pourPriority, undefined],
      [lineWidth, undefined],
    ],
    ([layer, polygon, fm, ps, pn, pp, lw]) =>
      api.pcb_PrimitivePour.create(net, layer, polygon, fm, ps, pn, pp, lw, primitiveLock),
    '铺铜失败',
  );

  const [usedLayer, , usedFill, usedPreserve, usedName, usedPriority, usedLineWidth] = attempt.args;
  return {
    primitiveId: getPrimitiveId(attempt.value),
    net,
    layer: usedLayer,
    fillMethod: usedFill || '',
    preserveSilos: Boolean(usedPreserve),
    pourName: usedName || '',
    pourPriority: Number.isFinite(Number(usedPriority)) ? Number(usedPriority) : null,
    lineWidth: Number.isFinite(Number(usedLineWidth)) ? Number(usedLineWidth) : null,
    rect,
  };
}

export async function deletePour(params: any): Promise<any> {
  const api = edaApi();
  if (!api?.pcb_PrimitivePour?.delete) throw new Error('这版 嘉立创EDA 不支持删除铺铜');
  const primitiveIds = parsePrimitiveIds(params);
  const ok = await api.pcb_PrimitivePour.delete(primitiveIds as any);
  return { deleted: Boolean(ok), primitiveIds: toArray(primitiveIds) };
}

// ─── 差分对 / 等长组 ───

export async function createDifferentialPair(params: any): Promise<any> {
  const api = edaApi();
  if (!api?.pcb_Drc?.createDifferentialPair) throw new Error('这版 嘉立创EDA 不支持差分对');

  const name = String(params?.name || '').trim();
  // posNet/negNet 是 MCP 侧一直在用的名字；旧版这边只认 positiveNet/negativeNet，
  // 于是这个工具从来没成功过，每次都报「缺参数」。两套名字都收。
  const positiveNet = String(params?.positiveNet ?? params?.posNet ?? '').trim();
  const negativeNet = String(params?.negativeNet ?? params?.negNet ?? '').trim();
  if (!name || !positiveNet || !negativeNet) {
    throw new Error('需要 name / positiveNet(posNet) / negativeNet(negNet)');
  }
  const ok = await api.pcb_Drc.createDifferentialPair(name, positiveNet, negativeNet);
  return { created: Boolean(ok), name, positiveNet, negativeNet };
}

export async function deleteDifferentialPair(params: { name: string }): Promise<any> {
  const api = edaApi();
  if (!api?.pcb_Drc?.deleteDifferentialPair) throw new Error('这版 嘉立创EDA 不支持差分对');
  const name = String(params?.name || '').trim();
  if (!name) throw new Error('需要 name');
  return { deleted: Boolean(await api.pcb_Drc.deleteDifferentialPair(name)), name };
}

export async function listDifferentialPairs(): Promise<any> {
  const api = edaApi();
  if (!api?.pcb_Drc?.getAllDifferentialPairs) throw new Error('这版 嘉立创EDA 不支持差分对');
  const rows = await api.pcb_Drc.getAllDifferentialPairs();
  const pairs = (Array.isArray(rows) ? rows : []).map((row: any) => ({
    name: String(row?.name || ''),
    positiveNet: String(row?.positiveNet || ''),
    negativeNet: String(row?.negativeNet || ''),
  }));
  return { totalPairs: pairs.length, pairs };
}

export async function createEqualLengthGroup(params: any): Promise<any> {
  const api = edaApi();
  if (!api?.pcb_Drc?.createEqualLengthNetGroup) throw new Error('这版 嘉立创EDA 不支持等长组');
  const name = String(params?.name || '').trim();
  const nets = Array.isArray(params?.nets)
    ? params.nets.map((i: any) => String(i || '').trim()).filter(Boolean)
    : [];
  if (!name || nets.length === 0) throw new Error('需要 name 和 nets');
  const color = params?.color || { r: 255, g: 128, b: 0, alpha: 1 };
  return {
    created: Boolean(await api.pcb_Drc.createEqualLengthNetGroup(name, nets, color)),
    name,
    nets,
    color,
  };
}

export async function deleteEqualLengthGroup(params: { name: string }): Promise<any> {
  const api = edaApi();
  if (!api?.pcb_Drc?.deleteEqualLengthNetGroup) throw new Error('这版 嘉立创EDA 不支持等长组');
  const name = String(params?.name || '').trim();
  if (!name) throw new Error('需要 name');
  return { deleted: Boolean(await api.pcb_Drc.deleteEqualLengthNetGroup(name)), name };
}

export async function listEqualLengthGroups(): Promise<any> {
  const api = edaApi();
  if (!api?.pcb_Drc?.getAllEqualLengthNetGroups) throw new Error('这版 嘉立创EDA 不支持等长组');
  const rows = await api.pcb_Drc.getAllEqualLengthNetGroups();
  const groups = (Array.isArray(rows) ? rows : []).map((row: any) => ({
    name: String(row?.name || ''),
    nets: Array.isArray(row?.nets) ? row.nets : [],
    color: row?.color || null,
  }));
  return { totalGroups: groups.length, groups };
}

// ─── 文档 ───

export async function getBoardInfo(): Promise<any> {
  const api = edaApi();
  if (!api?.dmt_Board?.getCurrentBoardInfo) {
    throw new Error('这版 嘉立创EDA 不支持读取工程信息');
  }
  const info = await api.dmt_Board.getCurrentBoardInfo();

  // EDA 实际给的是 info.schematic.uuid，不是 info.sch.uuid ——
  // 真机上一调就发现 schematicUuid 是空串，而 sch_* 那几个工具和
  // 「切到原理图」全靠它。又一个不报错但结果是错的字段名。
  const pages = Array.isArray(info?.schematic?.page) ? info.schematic.page : [];

  return {
    name: String(info?.name || info?.title || ''),
    schematicUuid: String(
      info?.schematicUuid || info?.schUuid || info?.schematic?.uuid || info?.sch?.uuid || '',
    ),
    pcbUuid: String(info?.pcbUuid || info?.pcb?.uuid || ''),
    projectUuid: String(info?.parentProjectUuid || info?.projectUuid || ''),
    /** 原理图分页。open_document 要的是**页的 uuid**，不是原理图本身的 */
    schematicPages: pages.map((p: any) => ({
      uuid: String(p?.uuid || ''),
      name: String(p?.name || ''),
    })),
    raw: info ?? null,
  };
}

export async function openDocument(params: { uuid: string }): Promise<any> {
  const api = edaApi();
  if (!api?.dmt_EditorControl?.openDocument) throw new Error('这版 嘉立创EDA 不支持切换文档');
  const uuid = String(params?.uuid || '').trim();
  if (!uuid) throw new Error('需要 uuid');
  const control = api.dmt_EditorControl;
  const tab = await control.openDocument(uuid);
  if (!tab) throw new Error('文档打开失败');
  if (control.waitForDocumentReady && !(await control.waitForDocumentReady(tab, 20000))) {
    throw new Error('文档尚未就绪');
  }
  await control.activateDocument(tab);
  const current = await api.dmt_SelectControl.getCurrentDocumentInfo();
  if (current?.uuid !== uuid) throw new Error('活动文档与请求不符');
  return { opened: uuid };
}

// ─── 内部 ───

function toArray(ids: string | string[]): string[] {
  return Array.isArray(ids) ? ids : [ids];
}

/**
 * 笛卡尔积逐个试，第一个不抛异常且返回真值的组合胜出。
 * 全试完还不行就把最后一次的异常抛出去 —— 别静默返回 null，那样上层完全不知道发生了什么。
 */
async function tryCombinations(
  candidateLists: any[][],
  invoke: (args: any[]) => Promise<any>,
  failMessage: string,
): Promise<{ value: any; args: any[] }> {
  let lastError: unknown = null;
  const total = candidateLists.reduce((acc, list) => acc * Math.max(1, list.length), 1);

  for (let index = 0; index < total; index += 1) {
    const args: any[] = [];
    let rest = index;
    for (const list of candidateLists) {
      const size = Math.max(1, list.length);
      args.push(list[rest % size]);
      rest = Math.floor(rest / size);
    }
    try {
      const value = await invoke(args);
      if (value) return { value, args };
    } catch (error) {
      lastError = error;
    }
  }

  if (lastError) {
    const detail = lastError instanceof Error ? lastError.message : String(lastError);
    throw new Error(`${failMessage}：${detail}`);
  }
  throw new Error(`${failMessage}：所有参数组合都被 嘉立创EDA 拒绝了`);
}
