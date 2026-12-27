import { z } from 'zod';
import type { BridgeLink } from '../link.js';

const directReads = new Set(['get_pads_checked', 'get_tracks_checked', 'get_silkscreens_checked',
  'solder_access', 'connector_access', 'review_pin_labels', 'review_silkscreen', 'review_silkscreen_content']);
const record = z.record(z.unknown());

function result(target: { projectUuid: string; documentUuid: string }, data: Record<string, unknown>) {
  if ((data.documentUuid !== undefined && data.documentUuid !== target.documentUuid) ||
      (data.projectUuid !== undefined && data.projectUuid !== target.projectUuid)) {
    throw new Error('返回的工程或文档与目标 PCB 不符，请重新确认当前窗口');
  }
  return { content: [{ type: 'text' as const, text: JSON.stringify({ ...data, ...target }) }] };
}

export function checkedPcbCommand(bridge: BridgeLink, action: string, args: Record<string, unknown>,
  verify?: (data: Record<string, unknown>) => void) {
  return bridge.withinSession(async () => {
    const { documentUuid, ...params } = args;
    if (bridge.sessionId && directReads.has(action)) {
      const { data, ...target } = z.object({
        projectUuid: z.string().min(1), documentUuid: z.string().min(1), data: record,
      }).parse(await bridge.command('pcb_read_current', { action, documentUuid, params }));
      if (documentUuid && target.documentUuid !== documentUuid) throw new Error('当前文档与指定 PCB 不符');
      verify?.(data);
      return result(target, data);
    }
    const context = await bridge.command('design_context') as {
      projectUuid: string; document?: { uuid: string; documentType: number };
    };
    if (context.document?.documentType !== 3) throw new Error('请打开目标 PCB');
    if (documentUuid && context.document.uuid !== documentUuid) throw new Error('当前文档与指定 PCB 不符');
    const target = { projectUuid: context.projectUuid, documentUuid: context.document.uuid };
    const data = record.parse(await bridge.command('pcb_agent_checked', { ...target, action, params }));
    verify?.(data);
    return result(target, data);
  });
}
