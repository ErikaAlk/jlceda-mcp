// action 名 → 处理函数。
//
// 旧版是一个 120 行的 switch，加一条命令要动三处（switch、类型、文档），
// 而且拼错 action 名只会得到 `unknown action: xxx` 这一句，看不出有哪些能用。
// 现在是一张表：未知动作会把「你可以用哪些」一起报出来。
//
// 这张表也是 MCP 侧工具与扩展之间的契约。改名字要两边一起改，
// 相关的坑（drill vs holeDiameter、posNet vs positiveNet）见 commands/pcb-edit.ts。

import { APP_VERSION } from './config';
import { getHub } from './hub';
import { connectorAccess, solderAccess } from './commands/assembly';
import {
  getFeatureSupport,
  getNetPrimitives,
  getPCBState,
  getPads,
  getTracks,
  runDRC,
  takeScreenshot,
} from './commands/pcb-state';
import {
  createDifferentialPair,
  createEqualLengthGroup,
  createKeepoutRect,
  createPcbComponent,
  createPourRect,
  createVia,
  deleteDifferentialPair,
  deleteEqualLengthGroup,
  deletePour,
  deleteRegion,
  deleteSelected,
  deleteTracks,
  deleteVia,
  getBoardInfo,
  listDifferentialPairs,
  listEqualLengthGroups,
  moveComponent,
  batchMove,
  openDocument,
  relocateComponent,
  routeTrack,
  selectComponent,
  inspectSelection,
} from './commands/pcb-edit';
import { autoSilkscreen, getSilkscreens, moveSilkscreen, reviewPinLabels, reviewSilkscreen } from './commands/silkscreen';
import { getNetlist, getSchematicState, runSchDrc } from './commands/schematic';
import { assertTarget, designCommands } from './commands/design';
import { edaApi } from './eda';

type Handler = (params: Record<string, any>) => Promise<any> | any;

function checkedRead(read: Handler): Handler {
  return async params => {
    if (typeof params.guard !== 'function') throw new Error('请先指定读取目标 PCB');
    const result = await read(params);
    await params.guard();
    return result;
  };
}

const checkedRelocation: Handler = p => {
  if (typeof p.guard !== 'function') throw new Error('请先指定搬迁目标 PCB');
  return relocateComponent(p as any);
};

const HANDLERS: Record<string, Handler> = {
  ...designCommands,
  pcb_rebuild_copper_checked: designCommands.pcb_rebuild_copper,
  pcb_read_current: async ({ action, params, documentUuid }) => {
    if (!['get_pads_checked', 'get_tracks_checked', 'get_silkscreens_checked', 'solder_access',
      'connector_access', 'review_pin_labels', 'review_silkscreen', 'review_silkscreen_content'].includes(action)) {
      throw new Error('该操作不支持直接读取当前 PCB');
    }
    const projectUuid = (await edaApi().dmt_Project.getCurrentProjectInfo())?.uuid;
    const document = await edaApi().dmt_SelectControl.getCurrentDocumentInfo();
    if (!projectUuid || !document?.uuid || document.documentType !== 3) throw new Error('请打开目标 PCB');
    if (documentUuid && document.uuid !== documentUuid) throw new Error('当前文档与指定 PCB 不符');
    const target = { projectUuid, documentUuid: document.uuid };
    const data = await HANDLERS.pcb_agent_checked({ ...target, action, params });
    await assertTarget(target, 3);
    return { ...target, data };
  },
  pcb_agent_checked: async ({ action, params, projectUuid, documentUuid }) => {
    if (!projectUuid || !documentUuid || !Object.prototype.hasOwnProperty.call(HANDLERS, action) ||
        action === 'pcb_agent_checked' || action === 'pcb_read_current') {
      throw new Error('代理动作或目标无效');
    }
    const guard = () => assertTarget({ projectUuid, documentUuid }, 3);
    if (['open_document', 'get_netlist', 'run_sch_drc'].includes(action)) {
      const ctx = await designCommands.design_context({}) as {
        projectUuid: string; boards: any[]; document?: { uuid: string };
      };
      const board = ctx.boards.find((b: any) => b.pcb?.uuid === documentUuid);
      const belongs = (id: string | undefined) => id === documentUuid ||
        board?.schematic?.page?.some((v: any) => v.uuid === id);
      if (ctx.projectUuid !== projectUuid || !board || !belongs(ctx.document?.uuid) ||
          (action === 'open_document' && !belongs(params.uuid))) {
        throw new Error('只能打开目标板的文档');
      }
    } else await guard();
    return HANDLERS[action]({ ...params, guard });
  },
  // 链路自检
  ping: () => {
    const hub = getHub();
    return {
      message: 'pong',
      timestamp: Date.now(),
      bridgeVersion: APP_VERSION,
      commandsHandled: hub.commandCount,
      onlineSinceMs: hub.onlineSince ? Date.now() - hub.onlineSince : 0,
    };
  },

  // PCB 读
  get_state: () => getPCBState(),
  get_feature_support: () => getFeatureSupport(),
  get_pads: (p) => getPads(p),
  get_pads_checked: checkedRead(p => getPads(p)),
  solder_access: checkedRead(p => solderAccess(p as any)),
  connector_access: checkedRead(p => connectorAccess(p as any)),
  get_tracks: (p) => getTracks(p),
  get_tracks_checked: checkedRead(p => getTracks(p)),
  get_net_primitives: (p) => getNetPrimitives(p as any),
  get_board_info: () => getBoardInfo(),
  run_drc: () => runDRC(),
  run_drc_checked: checkedRead(() => runDRC()),
  screenshot: () => takeScreenshot(),

  // PCB 写
  move_component: (p) => moveComponent(p as any),
  batch_move_verified: p => batchMove(p as any),
  preview_batch_move: p => batchMove(p as any, true),
  relocate_component: (p) => relocateComponent(p as any),
  relocate_component_verified: checkedRelocation,
  relocate_component_with_readback: checkedRelocation,
  preview_relocation: (p) => relocateComponent(p as any, true),
  select_component: (p) => selectComponent(p as any),
  inspect_selection: p => inspectSelection(p as any),
  delete_selection_verified: p => deleteSelected(p as any),
  create_pcb_component: (p) => createPcbComponent(p as any),
  create_component_verified: p => {
    if (typeof p.guard !== 'function') throw new Error('请先指定放置元件的目标 PCB');
    return createPcbComponent(p as any);
  },
  route_track: (p) => routeTrack(p as any),
  route_track_verified: (p) => {
    if (typeof p.guard !== 'function') throw new Error('请先指定布线目标 PCB');
    return routeTrack(p as any);
  },
  delete_tracks: (p) => deleteTracks(p),
  delete_tracks_verified: (p) => {
    if (typeof p.guard !== 'function') throw new Error('请先指定删除走线的目标 PCB');
    return deleteTracks(p);
  },
  create_via: (p) => createVia(p as any),
  create_via_verified: (p) => {
    if (typeof p.guard !== 'function') throw new Error('请先指定创建过孔的目标 PCB');
    return createVia(p as any);
  },
  delete_via: (p) => deleteVia(p),
  delete_via_verified: (p) => {
    if (typeof p.guard !== 'function') throw new Error('请先指定删除过孔的目标 PCB');
    return deleteVia(p);
  },
  create_keepout_rect: (p) => createKeepoutRect(p),
  delete_region: (p) => deleteRegion(p),
  create_pour_rect: (p) => createPourRect(p),
  delete_pour: (p) => deletePour(p),

  // 规则
  create_differential_pair: (p) => createDifferentialPair(p),
  delete_differential_pair: (p) => deleteDifferentialPair(p as any),
  list_differential_pairs: () => listDifferentialPairs(),
  create_equal_length_group: (p) => createEqualLengthGroup(p),
  delete_equal_length_group: (p) => deleteEqualLengthGroup(p as any),
  list_equal_length_groups: () => listEqualLengthGroups(),

  // 丝印
  get_silkscreens: (p) => getSilkscreens(p),
  get_silkscreens_checked: checkedRead(p => getSilkscreens(p)),
  review_silkscreen: p => reviewSilkscreen(p),
  review_silkscreen_content: p => reviewSilkscreen(p),
  review_pin_labels: p => reviewPinLabels(p as any),
  review_wire_labels: p => reviewPinLabels({ ...p, designator: undefined } as any),
  move_silkscreen: (p) => moveSilkscreen(p as any),
  auto_silkscreen: (p) => autoSilkscreen(p),
  move_silkscreen_checked: p => {
    if (typeof p.guard !== 'function') throw new Error('请先指定移动丝印的目标 PCB');
    return moveSilkscreen(p as any);
  },
  preview_silkscreen: p => {
    if (typeof p.guard !== 'function') throw new Error('请先指定预览丝印的目标 PCB');
    return autoSilkscreen({ ...p, designatorsOnly: true, preview: true });
  },
  auto_silkscreen_oriented: p => {
    if (typeof p.guard !== 'function') throw new Error('请先指定自动避让的目标 PCB');
    return autoSilkscreen({ ...p, designatorsOnly: true });
  },
  auto_silkscreen_planned: p => {
    if (typeof p.guard !== 'function' || !Array.isArray(p.expectedMoves)) throw new Error('请指定目标 PCB 和预览移动清单');
    return autoSilkscreen({ ...p, designatorsOnly: true });
  },
  auto_silkscreen_checked: p => {
    if (typeof p.guard !== 'function') throw new Error('请先指定自动避让的目标 PCB');
    return autoSilkscreen({ ...p, designatorsOnly: true });
  },

  // 原理图 / 文档
  get_schematic_state: (p) => getSchematicState(p as any),
  get_netlist: (p) => getNetlist(p as any),
  run_sch_drc: (p) => runSchDrc(p as any),
  open_document: (p) => openDocument(p as any),
};

export const ACTIONS = Object.keys(HANDLERS).sort();

/**
 * 单条命令的上限。
 *
 * 存在的理由：**EDA 的 API 真的会永远不返回**。实测 `sch_Netlist.getNetlist()`
 * （官方已废弃的那个）调下去就再也没有下文，而 mcp 侧要等满 60 秒才超时——
 * 这期间整条链路被这一条命令占着，别的命令也发不动。
 *
 * 取 45 秒：比 mcp 侧的 60 秒短，这样超时报出来的是**扩展这边知道动作名的那条消息**，
 * 而不是一句笼统的「命令超时」。真正的重活（大板 DRC、自动排丝印）实测都在十几秒内。
 */
const COMMAND_TIMEOUT_MS = 45_000;

export async function execute(action: string, params: Record<string, any>): Promise<any> {
  const handler = HANDLERS[action];
  if (!handler) {
    throw new Error(
      `不认识的动作 '${action}'。这个扩展（v${APP_VERSION}）支持：${ACTIONS.join(', ')}`,
    );
  }

  let timer: any;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new Error(
            `动作 '${action}' 超过 ${COMMAND_TIMEOUT_MS / 1000} 秒还没返回，判定 嘉立创EDA 那边卡住了。` +
              `（EDA 的部分接口确实会永不返回，比如已废弃的 sch_Netlist.getNetlist）`,
          ),
        ),
      COMMAND_TIMEOUT_MS,
    );
  });

  try {
    return await Promise.race([Promise.resolve(handler(params || {})), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
