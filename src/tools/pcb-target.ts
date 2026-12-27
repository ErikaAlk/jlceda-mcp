import { z } from 'zod';
import type { BridgeLink } from '../link.js';

export function checkedPcbCommand(bridge: BridgeLink, action: string, args: Record<string, unknown>) {
  return bridge.withinSession(async () => {
    const { documentUuid, ...params } = args;
    const context = await bridge.command('design_context') as {
      projectUuid: string; document?: { uuid: string; documentType: number };
    };
    if (context.document?.documentType !== 3) throw new Error('请打开目标 PCB');
    if (documentUuid && context.document.uuid !== documentUuid) throw new Error('当前文档与指定 PCB 不符');
    const target = { projectUuid: context.projectUuid, documentUuid: context.document.uuid };
    const data = z.record(z.unknown()).parse(await bridge.command('pcb_agent_checked', { ...target, action, params }));
    if ((data.documentUuid !== undefined && data.documentUuid !== target.documentUuid) ||
        (data.projectUuid !== undefined && data.projectUuid !== target.projectUuid)) {
      throw new Error('返回的工程或文档与目标 PCB 不符，请重新确认当前窗口');
    }
    return { content: [{ type: 'text' as const, text: JSON.stringify({ ...data, ...target }) }] };
  });
}
