import { delay, edaApi } from '../eda';
import { getPads } from './pcb-state';
import { moveComponent, openDocument, routeTrack } from './pcb-edit';
import { getNetlist } from './schematic';
import { encodeBase64FromArrayBuffer } from './util';

type Params = Record<string, any>;
type Point = { x: number; y: number };
type End = { designator: string; pin: string };

function requireValue<T>(value: T | undefined | null, message: string): T {
  if (!value) throw new Error(message);
  return value;
}

async function active(p: Params, type?: 1 | 3) {
  if (p.projectUuid && (await edaApi().dmt_Project.getCurrentProjectInfo())?.uuid !== p.projectUuid) {
    throw new Error('当前工程已改变');
  }
  const doc = await edaApi().dmt_SelectControl.getCurrentDocumentInfo();
  if (!p.documentUuid || doc?.uuid !== p.documentUuid || ![1, 3].includes(doc.documentType) ||
      (type && doc.documentType !== type)) {
    throw new Error('活动文档或类型与目标不符，请用 design_context 核对原理图页或 PCB');
  }
  return doc;
}

export { active as assertTarget };

async function context() {
  const api = edaApi();
  const project = requireValue(await api.dmt_Project.getCurrentProjectInfo(), '请先打开工程');
  const boards = await api.dmt_Board.getAllBoardsInfo();
  const document = await api.dmt_SelectControl.getCurrentDocumentInfo();
  return { projectUuid: project.uuid, projectName: project.name, boards, document };
}

async function newBoard(p: Params) {
  const api = edaApi();
  const before = await context();
  if (!p.projectUuid || before.projectUuid !== p.projectUuid) throw new Error('当前工程与目标不符');
  const name = requireValue(await api.dmt_Board.createBoard(), '未能新建板子');
  const board = await api.dmt_Board.getBoardInfo(name);
  if (board?.parentProjectUuid !== p.projectUuid || !board.pcb?.uuid ||
      !board.schematic?.page?.[0]?.uuid || before.boards.some((b: any) => b.name === name)) {
    throw new Error(`请核对已创建的板子 ${name} 及其配套文档，避免重复创建`);
  }
  return board;
}

async function pins(p: Params, designator: string) {
  await active(p, 1);
  const api = edaApi().sch_PrimitiveComponent;
  const rows = (await api.getAll()).filter((c: ISCH_PrimitiveComponent) =>
    c.getState_Designator()?.toUpperCase() === designator.toUpperCase());
  if (rows.length !== 1) throw new Error(`当前页位号 ${designator} 匹配到 ${rows.length} 个元件`);
  const primitiveId = rows[0].getState_PrimitiveId();
  const list: ISCH_PrimitiveComponentPin[] = requireValue(
    await api.getAllPinsByPrimitiveId(primitiveId), `无法读取 ${designator} 的引脚`);
  return { designator, primitiveId, pins: list.map(pin => ({
    pin: String(pin.getState_PinNumber()), name: pin.getState_PinName(),
    x: pin.getState_X(), y: pin.getState_Y(), rotation: pin.getState_Rotation(),
    noConnected: pin.getState_NoConnected(),
  })) };
}

async function place(p: Params) {
  await active(p, 1);
  const api = edaApi().sch_PrimitiveComponent;
  const all: ISCH_PrimitiveComponent[] = await api.getAll(undefined, true);
  if (all.some(c => c.getState_Designator()?.toUpperCase() === p.designator.toUpperCase())) {
    throw new Error(`位号 ${p.designator} 已存在`);
  }
  await active(p, 1);
  const row = requireValue(await api.create(p.device, p.x, p.y, p.subPartName, p.rotation, false, true, true),
    '放置失败，请核对库、器件和子部件');
  if (row.getState_Designator() !== p.designator) {
    row.toAsync();
    await row.reset();
    row.setState_Designator(p.designator);
    await active(p, 1);
    await row.done();
  }
  const result = await pins(p, p.designator);
  if (result.primitiveId !== row.getState_PrimitiveId()) throw new Error('新放置的图元 ID 与位号不匹配');
  return result;
}

function path(from: Point, middle: Point[], to: Point) {
  const points = [from, ...middle, to];
  if (!points.every(v => Number.isFinite(v.x) && Number.isFinite(v.y))) throw new Error('坐标无效');
  if (from.x === to.x && from.y === to.y) throw new Error('两个端点重合');
  return points.filter((v, i) => !i || v.x !== points[i-1].x || v.y !== points[i-1].y);
}

function wireInfo(w: ISCH_PrimitiveWire) {
  return { primitiveId: w.getState_PrimitiveId(), net: w.getState_Net(), line: w.getState_Line() };
}

interface NetComponent {
  designator: string;
  pins: { pin: string; net: string }[];
}

async function endpointNets(p: Params) {
  await active(p, 1);
  const report = await getNetlist({ designators: [p.from.designator, p.to.designator] });
  if (report.format !== 'json' || !Array.isArray(report.components)) throw new Error('无法核对原理图引脚网络');
  const components: NetComponent[] = report.components;
  return [p.from, p.to].map((end: End) => {
    const rows = components.filter(c => c.designator.toUpperCase() === end.designator.toUpperCase());
    const pins = rows.flatMap(c => c.pins.filter(pin => pin.pin === end.pin));
    if (pins.length !== 1) throw new Error(`网表中无法唯一定位 ${end.designator}.${end.pin}`);
    return pins[0].net;
  });
}

async function connect(p: Params) {
  const locate = async (end: End) => {
    const matches = (await pins(p, end.designator)).pins.filter(pin => pin.pin === end.pin);
    if (matches.length !== 1 || matches[0].noConnected) {
      throw new Error(`${end.designator}.${end.pin} 无法唯一定位或标记为不连接`);
    }
    return matches[0];
  };
  const a = await locate(p.from), b = await locate(p.to);
  const vertices = path(a, p.via ?? [{ x: b.x, y: a.y }], b);
  if (vertices.some((v, i) => i && v.x !== vertices[i-1].x && v.y !== vertices[i-1].y)) {
    throw new Error('原理图导线每一段都需要水平或垂直');
  }
  const line = vertices.flatMap(v => [v.x, v.y]);
  const nets = new Set([...(await endpointNets(p)), p.net].filter(Boolean));
  if (nets.size > 1) throw new Error(`引脚或指定网络冲突：${[...nets].join('、')}`);
  await active(p, 1);
  const api = edaApi().sch_PrimitiveWire;
  const wire = requireValue(await api.create(line, p.net), '导线创建失败');
  const id = wire.getState_PrimitiveId();
  await active(p, 1);
  const read = wireInfo(requireValue(await api.get(id), `导线创建后无法读回，请核对 ${id}`));
  return { ...read, expectedNet: [...nets][0], projectUuid: (await edaApi().dmt_Project.getCurrentProjectInfo()).uuid };
}

// 4.1 的网表在创建导线的命令结束后才刷新。
async function verifyConnection(p: Params) {
  const [fromNet, toNet] = await endpointNets(p);
  await active(p, 1);
  const read = wireInfo(requireValue(await edaApi().sch_PrimitiveWire.get(p.primitiveId),
    `导线创建后无法读回，请核对 ${p.primitiveId}`));
  if (!fromNet || fromNet !== toNet || (p.expectedNet && fromNet !== p.expectedNet) || (read.net && read.net !== fromNet)) {
    throw new Error(`已创建导线 ${p.primitiveId}，引脚网络读回不符（${fromNet || '未连接'}、${toNet || '未连接'}），请检查画布`);
  }
  return { ...read, verifiedNet: fromNet };
}

async function outline(p: Params) {
  await active(p, 3);
  const api = edaApi();
  const lines: IPCB_PrimitiveLine[] = await api.pcb_PrimitiveLine.getAll(undefined, 11);
  const arcs: IPCB_PrimitiveArc[] = await api.pcb_PrimitiveArc.getAll(undefined, 11);
  const polys: IPCB_PrimitivePolyline[] = await api.pcb_PrimitivePolyline.getAll(undefined, 11);
  const segment = (s: IPCB_PrimitiveLine | IPCB_PrimitiveArc) => ({
    primitiveId: s.getState_PrimitiveId(), start: [s.getState_StartX(), s.getState_StartY()],
    end: [s.getState_EndX(), s.getState_EndY()],
  });
  return { unit: 'mil', lines: lines.map(segment),
    arcs: arcs.map(a => ({ ...segment(a), angle: a.getState_ArcAngle() })),
    polylines: polys.map(s => ({ primitiveId: s.getState_PrimitiveId(), source: s.getState_Polygon().getSource() })) };
}

async function createOutline(p: Params) {
  const existing = await outline(p);
  if (existing.lines.length || existing.arcs.length || existing.polylines.length) throw new Error('当前 PCB 已有板框图元');
  const points: Point[] = p.points;
  if (new Set(points.map(v => JSON.stringify([v.x, v.y]))).size !== points.length) throw new Error('板框顶点重复');
  const cross = (a: Point, b: Point, c: Point) => (b.x-a.x)*(c.y-a.y)-(b.y-a.y)*(c.x-a.x);
  const edges = points.map((a, i) => [a, points[(i+1)%points.length]]);
  if (!edges.reduce((area, [a,b]) => area + a.x*b.y - b.x*a.y, 0)) throw new Error('板框面积为零');
  for (const [i, [a,b]] of edges.entries()) {
    for (let j=i+2; j<edges.length; j++) {
      if (!i && j === edges.length-1) continue;
      const [c,d] = edges[j];
      if (cross(a,b,c)*cross(a,b,d) <= 0 && cross(c,d,a)*cross(c,d,b) <= 0 &&
          Math.max(Math.min(a.x,b.x),Math.min(c.x,d.x)) <= Math.min(Math.max(a.x,b.x),Math.max(c.x,d.x)) &&
          Math.max(Math.min(a.y,b.y),Math.min(c.y,d.y)) <= Math.min(Math.max(a.y,b.y),Math.max(c.y,d.y))) {
        throw new Error('板框存在自交');
      }
    }
  }
  const api = edaApi();
  const source = [points[0].x, points[0].y, 'L', ...edges.flatMap(([, b]) => [b.x, b.y])];
  const polygon = requireValue(api.pcb_MathPolygon.createPolygon(source), '板框几何无效');
  await active(p, 3);
  requireValue(await api.pcb_PrimitivePolyline.create('', 11, polygon, p.width, false), '板框创建失败');
  const after = await outline(p);
  if (!after.polylines.length && !after.lines.length) throw new Error('未读回板框');
  return after;
}

async function routePads(p: Params) {
  await active(p, 3);
  const { pads } = await getPads({ limit: Number.MAX_SAFE_INTEGER });
  const locate = (end: End) => {
    const rows = pads.filter((v: any) => v.designator === end.designator && String(v.padNumber) === end.pin);
    if (rows.length !== 1 || !rows[0].net || (rows[0].layer !== p.layer && rows[0].layer !== 12)) {
      throw new Error(`${end.designator}.${end.pin} 焊盘不唯一、没有网络或不在指定层`);
    }
    return rows[0];
  };
  const a = locate(p.from), b = locate(p.to);
  if (a.net !== b.net) throw new Error('两个焊盘所属网络不同');
  const points = path(a, p.via, b);
  const { primitiveIds } = await routeTrack({ net: a.net, layer: p.layer, points, width: p.width,
    guard: () => active(p, 3) });
  return { net: a.net, primitiveIds };
}

export const designCommands: Record<string, (p: Params) => Promise<unknown>> = {
  gerber_layers: async p => {
    if (typeof p.guard !== 'function') throw new Error('请指定检查制造层的目标 PCB');
    await p.guard();
    const file: File = requireValue(await edaApi().pcb_ManufactureData.getGerberFile('Board', false), '无法生成 Gerber 文件');
    if (!file.size || file.size > 16 * 1024 * 1024) throw new Error('Gerber 压缩包为空或超过 16 MiB');
    const base64 = encodeBase64FromArrayBuffer(await file.arrayBuffer());
    await p.guard();
    return { size: file.size, base64 };
  },
  design_context: context,
  pcb_net_snapshot: async ({ documentUuid }) => {
    const { projectUuid, boards, document } = await context();
    const board = boards.find((b: { pcb?: { uuid: string } }) => b.pcb?.uuid === documentUuid);
    const pages: { uuid: string }[] | undefined = board?.schematic?.page;
    const fromPcb = document?.documentType === 3 && document.uuid === documentUuid;
    const pageUuid = fromPcb ? pages?.[0]?.uuid :
      document?.documentType === 1 && pages?.find(p => p.uuid === document.uuid)?.uuid;
    if (!projectUuid || !documentUuid || !pageUuid) throw new Error('请打开目标 PCB 或同板原理图页，并核对原理图关联');
    const pcb = { projectUuid, documentUuid };
    const page = { projectUuid, documentUuid: pageUuid };
    if (fromPcb) {
      await active(pcb, 3);
      await openDocument({ uuid: pageUuid });
    }
    await active(page, 1);
    const { netlist } = await getNetlist({ type: 'JLCEDA', raw: true });
    await active(page, 1);
    await openDocument({ uuid: documentUuid });
    await active(pcb, 3);
    const { pads, totalPads } = await getPads({ limit: Number.MAX_SAFE_INTEGER });
    await active(pcb, 3);
    return { projectUuid, documentUuid, pageUuid, netlist, pads, totalPads };
  },
  design_new_board: newBoard,
  design_save: async p => {
    const doc = await active(p);
    const api = doc.documentType === 1 ? edaApi().sch_Document : edaApi().pcb_Document;
    return { saved: requireValue(await api.save(), '文档保存失败'), documentUuid: doc.uuid };
  },
  device_search: async p => {
    const found: ILIB_DeviceSearchItem[] = await edaApi().lib_Device.search(
      p.keyword, p.libraryUuid, undefined, undefined, p.limit, p.page);
    return found.map(d => ({ name: d.name, uuid: d.uuid, libraryUuid: d.libraryUuid,
      symbol: d.symbol, footprint: d.footprint, model3D: d.model3D, description: d.description,
      supplier: d.supplier, supplierId: d.supplierId, properties: d.otherProperty }));
  },
  device_get: async p => requireValue(await edaApi().lib_Device.get(p.device.uuid, p.device.libraryUuid), '未找到器件'),
  sch_place_device: place,
  sch_get_pins: p => pins(p, p.designator),
  sch_connect_pins: connect,
  sch_connect_pins_checked: connect,
  sch_verify_connection: verifyConnection,
  sch_get_wires: async p => {
    await active(p, 1);
    return (await edaApi().sch_PrimitiveWire.getAll(p.net)).map(wireInfo);
  },
  sch_remove_primitive: async p => {
    await active(p, 1);
    const api = p.kind === 'wire' ? edaApi().sch_PrimitiveWire : edaApi().sch_PrimitiveComponent;
    if (!(await api.getAllPrimitiveId()).includes(p.primitiveId)) throw new Error('当前页找不到指定图元');
    await active(p, 1);
    requireValue(await api.delete(p.primitiveId), '删除失败');
    const deadline = Date.now() + 3000;
    while ((await api.getAllPrimitiveId()).includes(p.primitiveId)) {
      if (Date.now() >= deadline) throw new Error('图元仍然存在');
      await delay(80);
      await active(p, 1);
    }
    return { deleted: p.primitiveId };
  },
  pcb_import_schematic: async p => {
    await active(p, 3);
    const board = await edaApi().dmt_Board.getCurrentBoardInfo();
    if (board?.pcb?.uuid !== p.documentUuid || board?.schematic?.uuid !== p.schematicUuid) {
      throw new Error('原理图和当前 PCB 不属于同一块板子');
    }
    await active(p, 3);
    if (p.apply) {
      if (!edaApi().dmt_EditorControl.waitForDocumentReady) throw new Error('自动同步需要 EDA 4.1.140');
      requireValue(await edaApi().pcb_Document.importChanges(p.schematicUuid, true), '自动导入失败');
      await active(p, 3);
      const { pads } = await getPads({ limit: Number.MAX_SAFE_INTEGER });
      const mismatches = p.apply.filter((end: End & { net: string }) => {
        const found = pads.filter((v: any) => v.designator === end.designator && String(v.padNumber) === end.pin);
        return !found.length || found.some((v: any) => v.net !== end.net);
      });
      return { checked: p.apply.length, verified: !mismatches.length, mismatches, padCount: pads.length };
    }
    requireValue(await edaApi().pcb_Document.importChanges(p.schematicUuid), '导入变更请求失败');
    return { status: '请在 EDA 中确认变更并核对焊盘网络', verified: false };
  },
  pcb_get_outline: outline,
  pcb_rebuild_copper: async p => {
    await active(p, 3);
    const api = edaApi().pcb_PrimitivePour;
    if (!api.rebuildAllCopperRegions) throw new Error('当前 EDA 尚未支持重建覆铜');
    const changed: string[] = [];
    if (p.removeIslands === true) {
      const pours: IPCB_PrimitivePour[] = await api.getAll();
      const pending = pours.filter(pour => pour.getState_PreserveSilos());
      const locked = pending.filter(pour => pour.getState_PrimitiveLock());
      if (locked.length) {
        throw new Error(`待修改的铺铜区域已锁定：${locked.map(pour => pour.getState_PrimitiveId()).join('、')}`);
      }
      for (const pour of pending) {
        await active(p, 3);
        pour.toAsync();
        await pour.reset();
        if (!pour.getState_PreserveSilos()) continue;
        if (pour.getState_PrimitiveLock()) throw new Error('请核对被锁定的铺铜区域');
        pour.setState_PreserveSilos(false);
        await active(p, 3);
        await pour.done();
        changed.push(pour.getState_PrimitiveId());
      }
      await active(p, 3);
      if ((await api.getAll()).some((v: IPCB_PrimitivePour) => v.getState_PreserveSilos())) {
        throw new Error('仍有区域保留孤岛，请检查铺铜设置');
      }
    }
    await active(p, 3);
    const regions = await api.rebuildAllCopperRegions();
    await active(p, 3);
    return { rebuilt: regions.length, changed };
  },
  pcb_move_checked: async p => {
    await active(p, 3);
    return moveComponent({ designator: p.designator, x: p.x, y: p.y, rotation: p.rotation, guard: () => active(p, 3) });
  },
  pcb_case_geometry: async p => {
    const frame = await outline(p);
    const pads: IPCB_PrimitivePad[] = await edaApi().pcb_PrimitivePad.getAll();
    const holes = pads.filter(v => !v.getState_Metallization() && v.getState_Hole()?.[0] === 'ROUND')
      .map(v => ({ x: v.getState_X(), y: v.getState_Y(), hole: v.getState_Hole()![1] }));
    await active(p, 3);
    return { frame, holes };
  },
  pcb_mounting_hole: async p => {
    await active(p, 3);
    const api = edaApi().pcb_PrimitivePad;
    const created = requireValue(await api.create(12, '', p.x, p.y, 0, ['ELLIPSE', p.diameter, p.diameter],
      '', ['ROUND', p.diameter], 0, 0, 0, false), '未能创建安装孔');
    const primitiveId = created.getState_PrimitiveId();
    const pad = requireValue(await api.get(primitiveId), '无法读回安装孔');
    return { primitiveId, x: pad.getState_X(), y: pad.getState_Y(), hole: pad.getState_Hole(),
      metallization: pad.getState_Metallization() };
  },
  pcb_create_outline: createOutline,
  pcb_route_pads: routePads,
  pcb_auto_route: async p => {
    await active(p, 3);
    return requireValue(await edaApi().pcb_Document.startAutoRouting({ RoutingNets: p.nets }), '自动布线未启动');
  },
  pcb_auto_layout: async p => {
    await active(p, 3);
    return requireValue(await edaApi().pcb_Document.startAutoLayout(), '自动布局未启动');
  },
  pcb_job: async p => {
    await active(p, 3);
    const api = edaApi().pcb_Document;
    if (p.operation === 'cancel') return { cancelled: await api.cancelAutoJob(p.jobId) };
    if (p.operation === 'log') return api.getAutoJobLog(p.jobId);
    return requireValue(await api.getAutoJobStatus(p.jobId), '找不到指定的布局或布线任务');
  },
};
