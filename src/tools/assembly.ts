import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { BridgeLink } from '../link.js';
import { checkedPcbCommand } from './pcb-target.js';

const size = z.number().finite().positive();
const allowance = z.number().finite().nonnegative();
const range = (dimension: typeof size) => z.object({ min: dimension, max: dimension })
  .refine(v => v.min <= v.max, '下限不得大于上限');
const projection = z.object({
  lead: range(size).describe('从安装侧板面到脚尖的有效长度范围，扣除垫高 (mm)'),
  board: range(size).describe('成品板厚范围 (mm)'),
  allowed: range(allowance).describe('按焊接工艺与背面净空确定的允许伸出范围 (mm)'),
});

function reviewProjection({ lead, board, allowed }: z.infer<typeof projection>) {
  const minMm = lead.min - board.max;
  const maxMm = lead.max - board.min;
  const epsilon = 8 * Number.EPSILON * Math.max(lead.max, board.max);
  const reasons = [];
  if (minMm <= epsilon) reasons.push('最短引脚可能无法伸出板面');
  else if (allowed.min - minMm > epsilon) reasons.push('焊脚伸出量可能不足');
  if (maxMm - allowed.max > epsilon) reasons.push('焊脚可能超出背面允许空间');
  return { minMm, maxMm, allowed, reasons };
}
const name = z.string().trim().min(1);
const footprintBox = z.object({
  padNumber: name.describe('定位焊盘编号，以焊盘外框中心为原点'),
  dxMm: z.number().finite().describe('中心沿 PCB X 轴的偏移 (mm)'),
  dyMm: z.number().finite().describe('中心沿 PCB Y 轴的偏移 (mm)'),
  widthMm: size.describe('沿 X 轴的宽度 (mm)'),
  heightMm: size.describe('沿 Y 轴的长度 (mm)'),
});
export const occupiedZones = z.array(footprintBox.extend({
  label: name.describe('障碍物名称，例如相邻插头或安装柱'),
  designator: name.optional().describe('定位焊盘所属位号，默认当前目标'),
})).max(100).optional().describe('仅填写本次操作面上实际占用的区域，按 PCB 坐标定位');
const hole = z.object({
  shape: z.enum(['ROUND', 'SLOT']), diameter: size, metallization: z.boolean(),
  offsetX: z.number().finite(), offsetY: z.number().finite(),
});
const padsResult = z.object({
  projectUuid: name, documentUuid: name, nextOffset: z.null(),
  pads: z.array(z.object({
    primitiveId: name, parentPrimitiveId: name, padNumber: z.string(), net: z.string(),
    x: z.number().finite(), y: z.number().finite(), hole: hole.nullable(),
  })),
});
const pin = z.discriminatedUnion('shape', [
  z.object({ shape: z.literal('round'), maxDiameterMm: size }),
  z.object({ shape: z.literal('rect'), maxWidthMm: size, maxThicknessMm: size }),
]);

export function registerAssemblyTools(server: McpServer, bridge: BridgeLink) {
  server.tool('pcb_review_connector_access', '按端子、排针的实际接线方向检查进线、插拔、紧固和退线区域的二维遮挡', {
    documentUuid: name, designator: name,
    side: z.union([z.literal(1), z.literal(2)]).describe('操作面，1 顶面，2 底面'),
    occupiedZones,
    zones: z.array(footprintBox.extend({
      purpose: name.describe('操作用途，例如进线、螺丝刀、按压解锁'),
    })).min(1).max(100),
  }, params => checkedPcbCommand(bridge, 'connector_access', params, data => {
    const row = z.object({ purpose: name, padNumber: name, blockedBy: z.array(z.unknown()) });
    const report = z.object({ rows: row.array().length(params.zones.length),
      occupied: z.array(z.unknown()).length(params.occupiedZones?.length ?? 0) }).safeParse(data);
    if (!report.success || report.data.rows.some((zone, i) =>
      zone.purpose !== params.zones[i].purpose || zone.padNumber !== params.zones[i].padNumber)) {
      throw new Error('接线检查结果未完整对应操作区域和占用区域，请更新 JLC MCP 扩展后重新检查');
    }
  }));
  server.tool('pcb_review_solder_access', '只读筛查手焊和返修的烙铁接近方向，按焊盘列出邻件与其他焊盘的遮挡', {
    documentUuid: name, designator: name,
    side: z.union([z.literal(1), z.literal(2)]).describe('烙铁所在面，1 顶面，2 底面'),
    occupiedZones,
    reachMm: size.describe('从焊盘外框向外检查的长度 (mm)'),
    widthMm: size.describe('烙铁头或吸锡带需要的操作宽度 (mm)'),
    body: footprintBox.optional().describe('元件安装面上本体的实际占用范围，按 PCB 坐标填写'),
    minContactMm: size.optional().describe('手焊所需最小接触长度，沿进烙铁方向从焊盘外缘向内量，适用轴向直角矩形贴片焊盘'),
  }, params => checkedPcbCommand(bridge, 'solder_access', params, data => {
    const direction = z.object({ blockedBy: z.array(z.unknown()), insufficientContact: z.boolean(),
      contactMm: params.minContactMm === undefined ? allowance.optional() : allowance });
    const row = z.union([z.object({ review: name }), z.object({ directions: direction.array().length(4) })]);
    const report = z.object({ rows: row.array().min(1), componentLayer: z.number(), bodyChecked: z.boolean(),
      occupied: z.array(z.unknown()).length(params.occupiedZones?.length ?? 0) }).safeParse(data);
    if (!report.success || data.minContactMm !== params.minContactMm ||
        data.bodyChecked !== (!!params.body && data.componentLayer === params.side)) {
      throw new Error('手焊检查结果缺少本体、接触长度或占用区域信息，请更新 JLC MCP 扩展后重新检查');
    }
  }));
  server.tool('pcb_review_insertion', '只读核对端子和排针的圆孔插装余量，按最大引脚截面和最小成品孔计算。尺寸单位为毫米。', {
    documentUuid: name, designator: name.describe('端子或排针位号'),
    padNumbers: z.array(name).min(1).optional().describe('相同截面的引脚编号，省略时逐项检查全部焊盘'),
    rowPitchMm: size.optional().describe('每排相邻引脚的标称间距，单排按顺序提供至少两个连续的 padNumbers'),
    rowDirection: z.object({
      angleDeg: z.number().finite().describe('从 PCB 顶面看，首排首脚指向末脚的角度，+X 为 0°，逆时针为正'),
      toleranceDeg: allowance.max(90).describe('允许的最大方向偏差，单位为度'),
    }).optional().describe('根据安装图核对排针朝向，需填写 rowPitchMm'),
    grid: z.object({
      rows: z.array(z.array(name).min(2)).min(2).describe('按物理次序列出等长各排，同一列的脚号放在相同位置'),
      spacingMm: size.describe('相邻两排中心线间距 (mm)'),
      orientation: z.object({
        view: z.enum(['top', 'bottom']).describe('图纸观察面，顶面或底面'),
        nextRow: z.enum(['left', 'right']).describe('沿首排给出的脚号顺序看，下一排应在左侧还是右侧'),
      }).optional().describe('从独立的接线图或器件图纸核对排布方向'),
    }).optional().describe('多排矩形阵列，须同时填写 rowPitchMm，省略 padNumbers'),
    pin: pin.describe('圆针填最大直径，矩形针填最大宽度、厚度，方针两项相同'),
    holeReductionMm: allowance.describe('设计孔径到最小成品孔径的最大减小量，按板厂资料填写'),
    radialOffsetMm: allowance.describe('孔与引脚中心最大相对偏差，包含孔位和引脚位置公差'),
    minClearanceMm: allowance.describe('考虑偏差后要求的最小直径余量'),
    projection: projection.optional().describe('核对本组引脚伸出量，按实际安装状态填写'),
  }, async args => {
    const { documentUuid, designator, grid, pin, rowPitchMm } = args;
    if (args.rowDirection && !rowPitchMm) throw new Error('核对排针朝向需要指定 rowPitchMm 和引脚顺序');
    if (grid && (!rowPitchMm || args.padNumbers)) throw new Error('多排检查需要 rowPitchMm 和 grid，请省略 padNumbers');
    if (grid && grid.rows.some(row => row.length !== grid.rows[0].length)) throw new Error('矩形阵列各排的引脚数量必须相同');
    const padNumbers = grid ? grid.rows.flat() : args.padNumbers;
    const leadProjection = args.projection && reviewProjection(args.projection);
    if (rowPitchMm && (!padNumbers || padNumbers.length < 2)) throw new Error('检查排距时需按物理顺序提供至少两个连续引脚');
    const reply = await checkedPcbCommand(bridge, 'get_pads_checked', { documentUuid, designator });
    const data = padsResult.parse(JSON.parse(reply.content[0].text));
    if (!data.pads.length) throw new Error(`未找到 ${designator} 的焊盘`);
    if (new Set(data.pads.map(p => p.parentPrimitiveId)).size !== 1) throw new Error('位号对应多个元件');
    if (padNumbers && new Set(padNumbers).size !== padNumbers.length) throw new Error('请去除重复的焊盘编号');
    const selected = padNumbers ? padNumbers.map(number => {
      const matches = data.pads.filter(p => p.padNumber === number);
      if (matches.length !== 1) throw new Error(`焊盘 ${number} 不存在或不唯一`);
      return matches[0];
    }) : data.pads;
    const pinDiameterMm = pin.shape === 'round' ? pin.maxDiameterMm : Math.hypot(pin.maxWidthMm, pin.maxThicknessMm);
    const requiredHoleMm = pinDiameterMm + args.holeReductionMm + 2 * args.radialOffsetMm + args.minClearanceMm;
    if (!Number.isFinite(requiredHoleMm)) throw new Error('请核对引脚尺寸及公差');
    // 以首排两端确定方向，整个阵列共用一个中心和一组坐标轴。
    const columns = grid ? grid.rows[0].length : selected.length;
    const first = selected[0], last = selected[columns - 1];
    const dx = last.x - first.x, dy = last.y - first.y;
    const span = Math.hypot(dx, dy);
    if (rowPitchMm && !span) throw new Error('首尾焊盘重合，无法确定引脚排列方向');
    const angleDeg = Math.atan2(dy, dx) * 180 / Math.PI;
    const delta = args.rowDirection ? Math.abs(angleDeg - args.rowDirection.angleDeg % 360) % 360 : 0;
    const deviationDeg = Math.min(delta, 360 - delta);
    const rowDirection = args.rowDirection && {
      expectedDeg: args.rowDirection.angleDeg, toleranceDeg: args.rowDirection.toleranceDeg,
      measuredDeg: angleDeg, deviationDeg, matches: deviationDeg <= args.rowDirection.toleranceDeg + 1e-10,
    };
    const rowGeometry = !grid && rowPitchMm ? {
      rowPitchMm, padSpanMm: span * 0.0254, pinSpanMm: (selected.length - 1) * rowPitchMm,
      adjacentMm: selected.slice(1).map((p, i) => Math.hypot(p.x - selected[i].x, p.y - selected[i].y) * 0.0254),
    } : undefined;
    const far = selected[selected.length - 1];
    const cross = dx * (far.y - first.y) - dy * (far.x - first.x);
    if (grid && !cross) throw new Error('无法确定行间方向，请核对首排与末排的脚号');
    const orientation = grid?.orientation;
    const observed = (orientation?.view === 'bottom' ? -cross : cross) > 0 ? 'left' : 'right';
    const orientationMatches = orientation ? observed === orientation.nextRow : null;
    const gridGeometry = grid && {
      ...grid, rowPitchMm, columnCount: columns,
      measuredSpacingMm: Math.abs(cross) * 0.0254 / span / (grid.rows.length - 1),
      view: orientation?.view ?? 'top', observed, orientationMatches,
      direction: observed === 'left' ? '沿首排首脚到末脚方向的左侧' : '沿首排首脚到末脚方向的右侧',
    };
    const cx = (first.x + far.x) / 2, cy = (first.y + far.y) / 2;
    const rows = selected.map(({ primitiveId, padNumber, net, hole, x, y }, i) => {
      const reasons = [];
      const pad = { primitiveId, padNumber, net };
      if (!hole) return { ...pad, reasons: ['无钻孔，请核对是否为贴片焊盘'] };
      if (orientationMatches === false) reasons.push('排布方向与图纸不符，请核对观察面和镜像脚序');
      if (rowDirection && !rowDirection.matches) reasons.push('首排方向与安装图不符，请核对首脚和出线方向');
      if (leadProjection) reasons.push(...leadProjection.reasons);
      if (!hole.metallization) reasons.push('非金属化孔，请核对用途和电气连接');
      if (hole.shape !== 'ROUND') return { ...pad, reasons: [...reasons, '槽孔需要按长轴、短轴和方向单独核对'] };
      const designHoleMm = hole.diameter * 0.0254;
      const minFinishedHoleMm = designHoleMm - args.holeReductionMm;
      const along = rowPitchMm ? (i % columns - (columns - 1) / 2) * rowPitchMm : 0;
      const across = grid ? (Math.floor(i / columns) - (grid.rows.length - 1) / 2) * grid.spacingMm * Math.sign(cross) : 0;
      const rowOffsetMm = rowPitchMm ? Math.hypot(
        (x - cx) * 0.0254 - (along * dx - across * dy) / span,
        (y - cy) * 0.0254 - (along * dy + across * dx) / span,
      ) : 0;
      const holeOffsetMm = rowPitchMm ? Math.hypot(hole.offsetX, hole.offsetY) * 0.0254 : 0;
      const extra = 2 * (rowOffsetMm + holeOffsetMm);
      const clearanceMm = minFinishedHoleMm - pinDiameterMm - 2 * args.radialOffsetMm - extra;
      const epsilon = 8 * Number.EPSILON * Math.max(designHoleMm, requiredHoleMm + extra);
      if (clearanceMm <= epsilon || args.minClearanceMm - clearanceMm > epsilon) reasons.push('圆孔插装余量不足');
      return { ...pad, designHoleMm, minFinishedHoleMm, clearanceMm, reasons,
        rowOffsetMm, holeOffsetMm, requiredHoleMm: requiredHoleMm + extra };
    });
    const result = { projectUuid: data.projectUuid, documentUuid, designator, pinDiameterMm, requiredHoleMm,
      rows, rowGeometry, gridGeometry, rowDirection, leadProjection, reviewCount: rows.filter(r => r.reasons.length).length,
      uncheckedPads: data.pads.filter(p => !selected.includes(p)).map(p => p.padNumber),
      note: (grid && !orientation ? '未提供图纸方向，尚未检查镜像脚序。' : '') +
        (grid ? '按首排方向与对角中心估算矩形阵列，孔偏移按最不利方向计入。' :
        rowGeometry ? '单排居中估算，孔偏移按最不利方向计入。' : '另查整排孔距。') +
        (leadProjection ? '伸出量按板厚和有效引脚长度的极限组合估算。' : '尚未检查板厚和焊脚伸出量。') +
        '另查首脚方向、未检查的定位结构、焊点高度和工具空间，需实物试装。' };
    return { content: [{ type: 'text', text: JSON.stringify(result) }] };
  });
}
