import { z } from 'zod';
import { BridgeLink } from '../link.js';
import { checkedPcbCommand } from './pcb-target.js';

export function registerSilkscreenTools(server: any, bridge: BridgeLink) {
  const padClearance = z.number().finite().nonnegative().default(0.5).describe('文字与焊盘外框最小间距 (mil)，请按工艺要求填写');
  const documentUuid = z.string().trim().min(1).optional().describe('目标 PCB 文档，省略时使用当前 PCB');
  server.tool('pcb_review_silkscreen', '只读核对缺失、重复和未关联元件的位号，列出可精简参数及文字冲突', {
    documentUuid, padClearance,
    minFontSize: z.number().finite().positive().optional().describe('最小字号设置 (mil)'),
    minLineWidth: z.number().finite().positive().optional().describe('最小笔画线宽设置 (mil)'),
  }, (params: Record<string, unknown>) => checkedPcbCommand(bridge, 'review_silkscreen', params));
  server.tool('pcb_move_silkscreen', '移动可见丝印文字并检查焊盘间距', {
    padClearance,
    documentUuid, primitiveId: z.string().trim().min(1).describe('丝印图元 ID'),
    x: z.number().finite().describe('X 坐标 (mil)'),
    y: z.number().finite().describe('Y 坐标 (mil)'),
    rotation: z.number().finite().optional().describe('旋转角度'),
  }, (params: Record<string, unknown>) => checkedPcbCommand(bridge, 'move_silkscreen_checked', params));

  server.tool('pcb_auto_silkscreen', '自动避让元件位号，保留接口标注和方向提示，返回剩余冲突', {
    padClearance,
    documentUuid, onlyConflicted: z.boolean().default(true).describe('仅检查有冲突的移动目标'),
    maxMoves: z.number().int().positive().default(80).describe('最多移动的位号数量'),
  }, (params: Record<string, unknown>) => checkedPcbCommand(bridge, 'auto_silkscreen_checked', params));

  server.tool('pcb_get_silkscreens', '查询丝印文字，可顺带检测压焊盘/出板框/互相重叠', {
    padClearance,
    includeConflicts: z.boolean().optional().describe('是否一并返回冲突检测结果'),
    onlyConflicted: z.boolean().optional().describe('只返回有冲突的（隐含开启检测）'),
  }, async (params: Record<string, unknown>) => {
    const data = await bridge.command('get_silkscreens', params);
    if ((params.includeConflicts || params.onlyConflicted) &&
        (data as { padClearance?: number }).padClearance !== params.padClearance) throw new Error('请更新扩展以核对焊盘间距');
    return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
  });
}
