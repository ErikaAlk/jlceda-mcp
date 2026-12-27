import { z } from 'zod';
import { BridgeLink } from '../link.js';

export function registerComponentTools(server: any, bridge: BridgeLink) {
  server.tool('pcb_move_component', '移动元件到指定坐标 (mil)', {
    designator: z.string().describe('元件位号，如 U1, R1'),
    x: z.number().describe('X 坐标 (mil)'),
    y: z.number().describe('Y 坐标 (mil)'),
    rotation: z.number().optional().describe('旋转角度'),
  }, async ({ designator, x, y, rotation }: { designator: string; x: number; y: number; rotation?: number }) => {
    const params: Record<string, unknown> = { designator, x, y };
    if (rotation !== undefined) params.rotation = rotation;
    const data = await bridge.command('move_component', params);
    return { content: [{ type: 'text' as const, text: JSON.stringify(data ?? { success: true }, null, 2) }] };
  });

  server.tool('pcb_preview_relocation', '只读预览搬迁元件会影响的走线、网络和锁定情况。坐标单位 mil，不检查目标间距。', {
    designator: z.string().trim().min(1), x: z.number().finite(), y: z.number().finite(),
    rotation: z.number().finite().optional(),
  }, async (params: Record<string, unknown>) => {
    const data = await bridge.command('preview_relocation', params);
    return { content: [{ type: 'text', text: JSON.stringify(data) }] };
  });

  server.tool('pcb_relocate_component', '搬迁元件并删除连接焊盘的走线，建议先用 pcb_preview_relocation 预览', {
    designator: z.string().describe('元件位号'),
    x: z.number().describe('X 坐标 (mil)'),
    y: z.number().describe('Y 坐标 (mil)'),
    rotation: z.number().optional().describe('旋转角度'),
  }, async ({ designator, x, y, rotation }: { designator: string; x: number; y: number; rotation?: number }) => {
    const params: Record<string, unknown> = { designator, x, y };
    if (rotation !== undefined) params.rotation = rotation;
    const data = await bridge.command('relocate_component', params);
    return { content: [{ type: 'text' as const, text: JSON.stringify(data ?? { success: true }, null, 2) }] };
  });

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
    libraryUuid: z.string().describe('库 UUID'),
    componentUuid: z.string().describe('元件 UUID'),
    layer: z.number().describe('层号 (1=顶层, 2=底层)'),
    x: z.number().describe('X 坐标 (mil)'),
    y: z.number().describe('Y 坐标 (mil)'),
    rotation: z.number().optional().describe('旋转角度'),
  }, async ({ libraryUuid, componentUuid, layer, x, y, rotation }: { libraryUuid: string; componentUuid: string; layer: number; x: number; y: number; rotation?: number }) => {
    const params: Record<string, unknown> = {
      component: { libraryUuid, uuid: componentUuid },
      layer, x, y,
    };
    if (rotation !== undefined) params.rotation = rotation;
    const data = await bridge.command('create_pcb_component', params);
    return { content: [{ type: 'text' as const, text: JSON.stringify(data ?? { success: true }, null, 2) }] };
  });
}
