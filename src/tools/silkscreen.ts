import { z } from 'zod';
import { BridgeLink } from '../link.js';
import { checkedPcbCommand } from './pcb-target.js';

export function registerSilkscreenTools(server: any, bridge: BridgeLink) {
  const documentUuid = z.string().trim().min(1).optional().describe('目标 PCB 文档，省略时使用当前 PCB');
  server.tool('pcb_move_silkscreen', '移动可见丝印文字并检查焊盘间距', {
    documentUuid, primitiveId: z.string().trim().min(1).describe('丝印图元 ID'),
    x: z.number().finite().describe('X 坐标 (mil)'),
    y: z.number().finite().describe('Y 坐标 (mil)'),
    rotation: z.number().finite().optional().describe('旋转角度'),
  }, (params: Record<string, unknown>) => checkedPcbCommand(bridge, 'move_silkscreen_checked', params));

  server.tool('pcb_auto_silkscreen', '自动避让元件位号，保留接口标注和方向提示，返回剩余冲突', {
    documentUuid, onlyConflicted: z.boolean().default(true).describe('仅检查有冲突的移动目标'),
    maxMoves: z.number().int().positive().default(80).describe('最多移动的位号数量'),
  }, (params: Record<string, unknown>) => checkedPcbCommand(bridge, 'auto_silkscreen_checked', params));

  server.tool('pcb_get_silkscreens', '查询丝印文字，可顺带检测压焊盘/出板框/互相重叠', {
    includeConflicts: z.boolean().optional().describe('是否一并返回冲突检测结果'),
    onlyConflicted: z.boolean().optional().describe('只返回有冲突的（隐含开启检测）'),
  }, async ({ includeConflicts, onlyConflicted }: { includeConflicts?: boolean; onlyConflicted?: boolean }) => {
    // 旧版这里一个参数都不传，扩展里那套冲突检测等于永远关着，白写。
    const params: Record<string, unknown> = {};
    if (includeConflicts !== undefined) params.includeConflicts = includeConflicts;
    if (onlyConflicted !== undefined) params.onlyConflicted = onlyConflicted;
    const data = await bridge.command('get_silkscreens', params);
    return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
  });
}
