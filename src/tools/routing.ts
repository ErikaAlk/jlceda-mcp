import { z } from 'zod';
import { BridgeLink } from '../link.js';
import { checkedPcbCommand } from './pcb-target.js';

export function registerRoutingTools(server: any, bridge: BridgeLink) {
  server.tool('pcb_route_track', '画走线', {
    documentUuid: z.string().trim().min(1).optional().describe('目标 PCB 文档，省略时使用当前 PCB'),
    net: z.string().describe('网络名称'),
    points: z.array(z.object({ x: z.number().finite(), y: z.number().finite() })).min(2).describe('走线路径点 (mil)'),
    layer: z.number().int().positive().describe('层号 (1=顶层, 2=底层)'),
    width: z.number().finite().positive().describe('线宽 (mil)'),
  }, (params: Record<string, unknown>) => checkedPcbCommand(bridge, 'route_track_verified', params));

  server.tool('pcb_create_via', '创建过孔', {
    documentUuid: z.string().trim().min(1).optional().describe('目标 PCB 文档，省略时使用当前 PCB'),
    net: z.string().trim().min(1).describe('网络名称'),
    x: z.number().finite().describe('X 坐标 (mil)'),
    y: z.number().finite().describe('Y 坐标 (mil)'),
    drill: z.number().finite().positive().describe('钻孔直径 (mil)，按 0.2 mil 递增'),
    diameter: z.number().finite().positive().describe('过孔外径 (mil)，按 0.2 mil 递增且必须大于钻孔直径'),
  }, (params: Record<string, unknown>) => checkedPcbCommand(bridge, 'create_via_verified', params));

  for (const [action, label] of [['delete_tracks', '走线'], ['delete_via', '过孔']] as const) {
    server.tool(`pcb_${action}`, `核对目标 PCB 后批量删除${label}，并检查删除结果`, {
      documentUuid: z.string().trim().min(1).optional().describe('目标 PCB 文档，省略时使用当前 PCB'),
      primitiveIds: z.array(z.string().trim().min(1)).min(1).describe(`${label}图元 ID 列表`),
    }, (params: Record<string, unknown>) => checkedPcbCommand(bridge, `${action}_verified`, params));
  }
}
