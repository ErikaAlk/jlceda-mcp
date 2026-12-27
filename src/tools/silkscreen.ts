import { execFile } from 'node:child_process';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { BridgeLink } from '../link.js';
import { checkedPcbCommand } from './pcb-target.js';
import { occupiedZones } from './assembly.js';

type GerberOptions = { documentUuid?: string; padClearance: number; edgeClearance?: number; drillClearance?: number; maskBridge?: number };

async function reviewGerber(data: Buffer, { padClearance, edgeClearance, drillClearance, maskBridge }: GerberOptions) {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const python = process.env.JLC_GERBER_PYTHON ?? join(root, '.project', 'gerber',
    process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  if (!isAbsolute(python)) throw new Error('JLC_GERBER_PYTHON 需要解释器绝对路径');
  const stdout = await new Promise<string>((resolve, reject) => {
    const args = ['-I', '-X', 'utf8', join(root, 'tools', 'gerber.py'), String(padClearance)];
    if (edgeClearance !== undefined) args.push('--edge', String(edgeClearance));
    if (drillClearance !== undefined) args.push('--drill', String(drillClearance));
    if (maskBridge !== undefined) args.push('--mask-bridge', String(maskBridge));
    const child = execFile(python, args,
      { windowsHide: true, timeout: 90000, maxBuffer: 1024 ** 2 }, (error, stdout, stderr) => {
        if (error) return reject(new Error(`制造层检查失败，请核对本机 Gerber 依赖与图层：${stderr.trim().split('\n').at(-1) || error.code}`));
        resolve(stdout);
      });
    child.stdin!.on('error', () => reject(new Error('无法向本机制造层检查进程传送数据')));
    child.stdin!.end(data);
  });
  return JSON.parse(stdout);
}

function checkLabels(bridge: BridgeLink, action: 'review_pin_labels' | 'review_wire_labels', params: Record<string, unknown>) {
  const labels = z.array(z.object({ padId: z.string().optional(), padNumber: z.string().optional(), text: z.string() })).parse(params.labels);
  const zones = occupiedZones.parse(params.occupiedZones);
  return checkedPcbCommand(bridge, action, params, data => {
    const match = z.object({ otherNearby: z.array(z.unknown()), blockedBy: z.array(z.unknown()), conflicts: z.array(z.unknown()) });
    const row = z.object({ padId: z.string(), padNumber: z.string().optional(), text: z.string(), matches: match.array() });
    const report = z.object({ rows: row.array().length(labels.length), uncheckedPads: z.array(z.unknown()),
      occupied: z.array(z.unknown()).length(zones?.length ?? 0) }).safeParse(data);
    if (!report.success || report.data.rows.some((result, i) => result.text !== labels[i].text ||
      (action === 'review_pin_labels' ? result.padNumber !== labels[i].padNumber : result.padId !== labels[i].padId))) {
      throw new Error('丝印结果缺少焊盘对应关系、相邻焊盘或遮挡信息，请更新 JLC MCP 扩展后重新检查');
    }
  });
}

export function registerSilkscreenTools(server: any, bridge: BridgeLink) {
  const padClearance = z.number().finite().nonnegative().default(0.5).describe('文字与焊盘外框最小间距 (mil)，请按工艺要求填写');
  const documentUuid = z.string().trim().min(1).optional().describe('目标 PCB 文档，省略时使用当前 PCB');
  server.tool('pcb_review_gerber', '只读导出当前 PCB 的 Gerber，在本机逐面检查丝印图形与阻焊开窗的间距。坐标和距离结果为毫米。', {
    documentUuid, padClearance,
    edgeClearance: z.number().finite().nonnegative().optional().describe('检查与板框及闭合内切口的间距 (mil)，0 检查接触和越界'),
    drillClearance: z.number().finite().nonnegative().optional().describe('检查与贯穿钻孔的间距 (mil)，0 检查接触和覆盖'),
    maskBridge: z.number().finite().nonnegative().optional().describe('独立阻焊开窗之间的最小阻焊桥宽度 (mil)，按制造要求提供'),
  }, async (params: GerberOptions) => {
    const reply = await checkedPcbCommand(bridge, 'gerber_layers', params);
    const { base64, size, projectUuid, documentUuid } = z.object({
      base64: z.string(), size: z.number().int().positive().max(16 * 1024 ** 2),
      projectUuid: z.string(), documentUuid: z.string(),
    }).parse(JSON.parse(reply.content[0].text));
    const data = Buffer.from(base64, 'base64');
    if (data.length !== size) throw new Error('Gerber 数据长度不符');
    const report = await reviewGerber(data, params);
    return { content: [{ type: 'text' as const, text: JSON.stringify({ projectUuid, documentUuid, ...report }) }] };
  });
  server.tool('pcb_review_silkscreen', '只读核对缺失、重复和未关联元件的位号，列出可精简参数及文字冲突', {
    documentUuid, padClearance,
    minFontSize: z.number().finite().positive().optional().describe('最小字号设置 (mil)'),
    minLineWidth: z.number().finite().positive().optional().describe('最小笔画线宽设置 (mil)'),
    requiredTexts: z.array(z.object({
      text: z.string().trim().min(1).describe('必须保留的完整文字，区分大小写'),
      layer: z.union([z.literal(3), z.literal(4)]).optional().describe('3 顶面，4 底面，省略时两面合计'),
      count: z.number().int().positive().safe().default(1).describe('期望出现次数'),
    })).min(1).max(100).optional().describe('板名、版本、电压、开关功能等必要标注'),
  }, (params: Record<string, unknown>) => checkedPcbCommand(bridge,
    params.requiredTexts ? 'review_silkscreen_content' : 'review_silkscreen', params));
  server.tool('pcb_review_pin_labels', '只读核对一个接口的逐脚丝印，查找缺失、网络不符、靠近相邻焊盘和文字冲突', {
    documentUuid, padClearance,
    designator: z.string().trim().min(1).describe('接口位号'),
    occupiedZones,
    layer: z.union([z.literal(3), z.literal(4)]).describe('丝印层，3 顶面，4 底面'),
    maxDistance: z.number().finite().nonnegative().describe('文字外框到对应焊盘外框的最大距离 (mil)'),
    labels: z.array(z.object({
      padNumber: z.string().trim().min(1), text: z.string().trim().min(1).describe('预期完整文字，区分大小写'),
      expectedNet: z.string().trim().min(1).optional().describe('原理图确认的网络名称'),
    })).min(1).max(100),
  }, (params: Record<string, unknown>) => checkLabels(bridge, 'review_pin_labels', params));
  server.tool('pcb_review_wire_labels', '按独立接线焊盘的图元编号核对网络、丝印位置和冲突', {
    documentUuid: z.string().trim().min(1), padClearance,
    layer: z.union([z.literal(3), z.literal(4)]).describe('丝印层，3 顶面，4 底面'),
    maxDistance: z.number().finite().nonnegative().describe('文字到焊盘外框的最大距离 (mil)'),
    labels: z.array(z.object({
      padId: z.string().trim().min(1).describe('独立焊盘的 primitiveId'),
      text: z.string().trim().min(1), expectedNet: z.string().trim().min(1),
    })).min(1).max(100),
  }, (params: Record<string, unknown>) => checkLabels(bridge, 'review_wire_labels', params));
  server.tool('pcb_move_silkscreen', '移动可见丝印文字并检查焊盘间距', {
    padClearance,
    documentUuid, primitiveId: z.string().trim().min(1).describe('丝印图元 ID'),
    x: z.number().finite().describe('X 坐标 (mil)'),
    y: z.number().finite().describe('Y 坐标 (mil)'),
    rotation: z.number().finite().optional().describe('旋转角度'),
  }, (params: Record<string, unknown>) => checkedPcbCommand(bridge, 'move_silkscreen_checked', params));

  const placement = {
    padClearance,
    documentUuid, onlyConflicted: z.boolean().default(true).describe('仅检查有冲突的移动目标'),
    maxMoves: z.number().int().positive().default(80).describe('最多移动的位号数量'),
    maxRadius: z.number().finite().min(0).max(768).optional().describe('位号锚点最大位移 (mil)，默认 96，0 仅允许旋转'),
    allowedRotations: z.array(z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]))
      .min(1).max(4).optional().describe('移动后允许的阅读角度（度），按偏好顺序列出'),
  };
  server.tool('pcb_preview_silkscreen', '只读预览位号避让，返回预计位置、外框和当前冲突', placement,
    (params: Record<string, unknown>) => checkedPcbCommand(bridge, 'preview_silkscreen', params));
  const position = z.object({ x: z.number().finite(), y: z.number().finite(), rotation: z.number().finite() });
  server.tool('pcb_auto_silkscreen', '自动避让元件位号，保留接口标注和方向提示，返回剩余冲突', {
    ...placement,
    expectedMoves: z.array(z.object({
      primitiveId: z.string().min(1), text: z.string(), layer: z.number().int(), from: position, to: position,
    })).optional().describe('原样传入预览返回的 moves，重新规划结果有变化时拒绝整组写入'),
  }, (params: Record<string, unknown>) => checkedPcbCommand(bridge,
    params.expectedMoves !== undefined ? 'auto_silkscreen_planned' :
      params.allowedRotations || params.maxRadius !== undefined ? 'auto_silkscreen_oriented' : 'auto_silkscreen_checked', params));

  server.tool('pcb_get_silkscreens', '查询丝印文字，可顺带检测压焊盘/出板框/互相重叠', {
    documentUuid, padClearance,
    limit: z.number().int().min(1).max(10000).optional().describe('每页文字数量，省略时返回全部匹配项'),
    offset: z.number().int().safe().nonnegative().default(0).describe('筛选后跳过的文字数量'),
    includeConflicts: z.boolean().optional().describe('是否一并返回冲突检测结果'),
    onlyConflicted: z.boolean().optional().describe('只返回有冲突的（隐含开启检测）'),
  }, async (params: Record<string, unknown>) => {
    const reply = await checkedPcbCommand(bridge, 'get_silkscreens_checked', params);
    const result = JSON.parse(reply.content[0].text);
    if (result.offset !== params.offset) throw new Error('请更新扩展以支持丝印分页');
    if ((params.includeConflicts || params.onlyConflicted) &&
        result.padClearance !== params.padClearance) throw new Error('请更新扩展以核对焊盘间距');
    return reply;
  });
}
