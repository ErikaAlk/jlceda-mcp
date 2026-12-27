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

  const batch = {
    documentUuid: move.shape.documentUuid,
    moves: z.array(move.omit({ documentUuid: true })).min(1).describe('移动列表 [{designator, x, y, rotation?}]'),
  };
  server.tool('pcb_preview_batch_move', '只读核对批量移动的位号、锁定和焊盘连接风险，未检查目标位置间距', batch,
    (params: Record<string, unknown>) => checkedPcbCommand(bridge, 'preview_batch_move', params));
  const position = move.pick({ x: true, y: true, rotation: true }).required();
  server.tool('pcb_batch_move', '批量移动元件，预先核对全组位号与锁定状态，逐件读回，出错时停止并需检查画布', {
    ...batch,
    expectedMoves: z.array(z.object({
      designator: move.shape.designator, primitiveId: z.string().min(1), layer: z.number().int(),
      from: position, to: position,
    })).min(1).optional().describe('预览返回的完整 expectedMoves，执行前核对位置并确保没有新增焊盘连接'),
  },
    (params: Record<string, unknown>) => checkedPcbCommand(bridge, 'batch_move_verified', params));

  server.tool('pcb_select_component', '按位号查找唯一元件，替换当前选区并读回图元编号', {
    documentUuid: move.shape.documentUuid, designator: move.shape.designator,
  }, (params: Record<string, unknown>) => checkedPcbCommand(bridge, 'select_component', params));

  server.tool('pcb_get_selection', '只读核对当前 PCB 选中的图元编号、类型和锁定状态', {
    documentUuid: move.shape.documentUuid,
  }, (params: Record<string, unknown>) => checkedPcbCommand(bridge, 'inspect_selection', params));

  server.tool('pcb_delete_selected', '核对选区后按编号删除同类型未锁定图元，再读回确认', {
    documentUuid: z.string().trim().min(1).describe('pcb_get_selection 返回的目标 PCB 文档'),
    expectedIds: z.array(z.string().trim().min(1)).min(1).describe('pcb_get_selection 返回的完整 primitiveIds'),
  }, (params: Record<string, unknown>) => checkedPcbCommand(bridge, 'delete_selection_verified', params));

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
