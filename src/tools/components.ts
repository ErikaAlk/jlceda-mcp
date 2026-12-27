import { z } from 'zod';
import { BridgeLink } from '../link.js';
import { checkedPcbCommand } from './pcb-target.js';

export function registerComponentTools(server: any, bridge: BridgeLink) {
  const move = z.object({
    designator: z.string().trim().min(1).describe('元件位号，如 U1, R1'),
    x: z.number().finite().describe('X 坐标 (mil)'),
    y: z.number().finite().describe('Y 坐标 (mil)'),
    rotation: z.number().finite().optional().describe('旋转角度'),
    documentUuid: z.string().trim().min(1).optional().describe('指定预览时的 PCB 文档，省略时使用当前 PCB'),
  });
  function componentTool(name: string, description: string, action: string) {
    const schema = action === 'relocate_component_with_readback' ? move.extend({
      expectedComponentId: z.string().trim().min(1).optional().describe('预览返回的 componentId'),
      expectedTrackIds: z.array(z.string().trim().min(1)).optional().describe('预览中 affectedTracks 的全部 id，变化时停止'),
    }) : move;
    server.tool(name, description, schema.shape, (params: z.infer<typeof schema>) =>
      checkedPcbCommand(bridge, action, params));
  }
  componentTool('pcb_move_component', '移动元件到指定坐标 (mil)', 'move_component');
  componentTool('pcb_preview_relocation', '只读预览搬迁元件会影响的走线、网络和锁定情况，不检查目标间距。', 'preview_relocation');
  componentTool('pcb_relocate_component', '搬迁元件并删除连接焊盘的走线，建议传入 pcb_preview_relocation 返回的 documentUuid', 'relocate_component_with_readback');

  server.tool('pcb_batch_move', '批量移动多个元件', {
    moves: z.array(z.object({
      designator: z.string(),
      x: z.number(),
      y: z.number(),
      rotation: z.number().optional(),
    })).describe('移动列表 [{designator, x, y, rotation?}]'),
  }, async ({ moves }: { moves: { designator: string; x: number; y: number; rotation?: number }[] }) => bridge.withinSession(async () => {
    const context = await bridge.command('design_context') as { projectUuid: string; document?: { uuid: string; documentType: number } };
    if (context.document?.documentType !== 3) throw new Error('请打开目标 PCB');
    const results = { success: [] as string[], failed: [] as { designator: string; error: string }[] };
    for (const m of moves) {
      try {
        const params: Record<string, unknown> = { designator: m.designator, x: m.x, y: m.y };
        if (m.rotation !== undefined) params.rotation = m.rotation;
        await bridge.command('pcb_move_checked', { ...params, projectUuid: context.projectUuid, documentUuid: context.document.uuid });
        results.success.push(m.designator);
      } catch (e: any) {
        results.failed.push({ designator: m.designator, error: e.message });
      }
    }
    return { content: [{ type: 'text' as const, text: JSON.stringify(results, null, 2) }] };
  }));

  server.tool('pcb_select_component', '在编辑器中选中元件', {
    designator: z.string().describe('元件位号'),
  }, async ({ designator }: { designator: string }) => {
    const data = await bridge.command('select_component', { designator });
    return { content: [{ type: 'text' as const, text: JSON.stringify(data ?? { success: true }, null, 2) }] };
  });

  server.tool('pcb_delete_selected', '删除当前选中的对象', {}, async () => {
    const data = await bridge.command('delete_selected');
    return { content: [{ type: 'text' as const, text: JSON.stringify(data ?? { success: true }, null, 2) }] };
  });

  server.tool('pcb_create_component', '从库中放置元件到 PCB', {
    documentUuid: z.string().trim().min(1).optional().describe('目标 PCB 文档，省略时使用当前 PCB'),
    libraryUuid: z.string().trim().min(1).describe('库 UUID'),
    componentUuid: z.string().trim().min(1).describe('元件 UUID'),
    layer: z.union([z.literal(1), z.literal(2)]).describe('层号 (1=顶层, 2=底层)'),
    x: z.number().describe('X 坐标 (mil)'),
    y: z.number().describe('Y 坐标 (mil)'),
    rotation: z.number().optional().describe('旋转角度'),
  }, async ({ documentUuid, libraryUuid, componentUuid, layer, x, y, rotation }: { documentUuid?: string; libraryUuid: string; componentUuid: string; layer: number; x: number; y: number; rotation?: number }) => {
    const params: Record<string, unknown> = {
      component: { libraryUuid, uuid: componentUuid },
      layer, x, y,
    };
    if (rotation !== undefined) params.rotation = rotation;
    return checkedPcbCommand(bridge, 'create_component_verified', { documentUuid, ...params });
  });
}
