import { edaApi } from '../eda';
import { getPads, primitiveBox } from './pcb-state';
import { type Box, boxIntersects } from './util';

type Pad = {
  primitiveId: string; parentPrimitiveId: string; padNumber: string; designator: string;
  net: string; layer: number; bbox: Box; hole: { metallization: boolean } | null;
};
type Component = { primitiveId: string; designator: string; layer: number; bbox: Box };

export type OccupiedZone = FootprintBox & { label: string; designator?: string };
type Anchor = Pick<Pad, 'primitiveId' | 'parentPrimitiveId' | 'designator' | 'padNumber'> & { bbox?: Box };

export function padsOf<T extends Anchor>(pads: T[], designator: string) {
  const targets = pads.filter(p => p.designator.toUpperCase() === designator.toUpperCase());
  if (!targets.length) throw new Error(`找不到 ${designator} 的焊盘`);
  if (new Set(targets.map(p => p.parentPrimitiveId)).size !== 1) throw new Error(`位号 ${designator} 对应多个元件`);
  return targets;
}

export function locateOccupied(pads: Anchor[], targets: Anchor[], occupiedZones: OccupiedZone[] = []) {
  return occupiedZones.map((zone, index) => {
    const anchors = zone.designator ? padsOf(pads, zone.designator) : targets;
    return { index, label: zone.label, designator: anchors[0].designator, ...locate(anchors, zone) };
  });
}

async function readAssembly(designator: string, side: number, occupiedZones: OccupiedZone[] = []) {
  const { pads }: { pads: Pad[] } = await getPads({ includeBBox: true, limit: Number.MAX_SAFE_INTEGER });
  const targets = padsOf(pads, designator);
  const occupied = locateOccupied(pads, targets, occupiedZones);
  const owner = targets[0].parentPrimitiveId;
  const components: Component[] = [];
  const rows: IPCB_PrimitiveComponent[] = await edaApi().pcb_PrimitiveComponent.getAll();
  for (const row of rows) {
    const primitiveId = row.getState_PrimitiveId();
    const layer = row.getState_Layer();
    if (primitiveId !== owner && layer !== side) continue;
    components.push({ primitiveId, layer, designator: row.getState_Designator() ?? '',
      bbox: await primitiveBox('元件', primitiveId) });
  }
  const target = components.find(c => c.primitiveId === owner);
  if (!target || target.designator !== targets[0].designator) throw new Error('元件信息已变化，请重新检查');
  return { targets, target, occupied, components: components.filter(c => c !== target),
    pads: pads.filter(p => p.layer === side || p.hole !== null || p.layer === 12) };
}

function obstacles(box: Box, assembly: Awaited<ReturnType<typeof readAssembly>>, exclude: Set<string>) {
  const components = assembly.components.filter(c => boxIntersects(box, c.bbox))
    .map(({ primitiveId, designator }) => ({ primitiveId, designator }));
  const pads = assembly.pads.filter(p => !exclude.has(p.primitiveId) && boxIntersects(box, p.bbox))
    .map(({ primitiveId, designator, padNumber, net }) => ({ primitiveId, designator, padNumber, net }));
  const blockedBy = assembly.occupied.filter(o => boxIntersects(box, o.boundsMil))
    .map(({ index, label }) => ({ index, label }));
  return { components, pads, blockedBy };
}

type FootprintBox = {
  padNumber: string; dxMm: number; dyMm: number; widthMm: number; heightMm: number;
};

function locate(targets: Anchor[], zone: FootprintBox) {
  const anchors = targets.filter(p => String(p.padNumber) === zone.padNumber);
  if (anchors.length !== 1) throw new Error(`定位焊盘 ${zone.padNumber} 不存在或不唯一`);
  const anchor = anchors[0];
  if (!anchor.bbox) throw new Error('定位焊盘缺少外框，请重新检查');
  const x = (anchor.bbox.minX + anchor.bbox.maxX) / 2 + zone.dxMm / 0.0254;
  const y = (anchor.bbox.minY + anchor.bbox.maxY) / 2 + zone.dyMm / 0.0254;
  const hx = zone.widthMm / 0.0254 / 2, hy = zone.heightMm / 0.0254 / 2;
  const boundsMil = { minX: x - hx, maxX: x + hx, minY: y - hy, maxY: y + hy };
  if (!Object.values(boundsMil).every(Number.isFinite)) throw new Error('请核对区域尺寸和偏移');
  return { anchorId: anchor.primitiveId, boundsMil };
}

export async function connectorAccess(params: {
  designator: string; side: number; zones: (FootprintBox & { purpose: string })[];
  occupiedZones?: OccupiedZone[];
}) {
  const { designator, side, zones } = params;
  const assembly = await readAssembly(designator, side, params.occupiedZones);
  const exclude = new Set(assembly.targets.map(p => p.primitiveId));
  const rows = zones.map(zone => {
    const position = locate(assembly.targets, zone);
    return { ...zone, ...position, ...obstacles(position.boundsMil, assembly, exclude) };
  });
  const reasons = side === assembly.target.layer ? [] : ['操作面与元件安装面不同，请核对反向安装及实际插接方向'];
  return { designator, side, componentLayer: assembly.target.layer, rows, reasons,
    occupied: assembly.occupied,
    reviewCount: rows.filter(row => reasons.length || row.components.length || row.pads.length || row.blockedBy.length).length,
    note: '目标接口自身和板外物件仅按提供的占用范围检查。请另查高度、工具转动、线束弯曲和插拔路径。' };
}

export async function solderAccess(params: {
  designator: string; side: number; reachMm: number; widthMm: number;
  body?: FootprintBox;
  occupiedZones?: OccupiedZone[];
}) {
  const { designator, side, reachMm, widthMm } = params;
  const assembly = await readAssembly(designator, side, params.occupiedZones);
  const reach = reachMm / 0.0254;
  const body = params.body && locate(assembly.targets, params.body);
  const sameSide = side === assembly.target.layer;
  const halfWidth = widthMm / 0.0254 / 2;
  const rows = assembly.targets.map(p => {
    const pad = { primitiveId: p.primitiveId, padNumber: p.padNumber, net: p.net };
    if (!assembly.pads.includes(p)) return { ...pad, review: '焊盘位于另一面' };
    if (p.hole && !p.hole.metallization) return { ...pad, review: '非金属化孔，请核对用途' };
    const { minX, minY, maxX, maxY } = p.bbox;
    const x = (minX + maxX) / 2, y = (minY + maxY) / 2;
    const zones: Record<string, Box> = {
      '+X': { minX: maxX, maxX: maxX + reach, minY: y - halfWidth, maxY: y + halfWidth },
      '-X': { minX: minX - reach, maxX: minX, minY: y - halfWidth, maxY: y + halfWidth },
      '+Y': { minX: x - halfWidth, maxX: x + halfWidth, minY: maxY, maxY: maxY + reach },
      '-Y': { minX: x - halfWidth, maxX: x + halfWidth, minY: minY - reach, maxY: minY },
    };
    const exclude = new Set([p.primitiveId]);
    const directions = Object.entries(zones).map(([direction, zone]) => ({
      direction, ...obstacles(zone, assembly, exclude),
      bodyOverlap: sameSide ? (body ? boxIntersects(zone, body.boundsMil) : null) : false,
    }));
    return { ...pad, directions,
      candidates: directions.filter(d => !d.bodyOverlap && !d.components.length && !d.pads.length && !d.blockedBy.length)
        .map(d => d.direction) };
  });
  return { designator, side, reachMm, widthMm, rows, componentLayer: assembly.target.layer,
    body, bodyChecked: sameSide && !!body, occupied: assembly.occupied,
    note: (sameSide && !body ? '尚未检查本体遮挡，请提供 body 或逐脚复核。' : '') +
      '按 PCB 坐标从焊盘外框向外检查。另查焊盘露出面积、引脚高度、工具角度和夹具。' };
}
