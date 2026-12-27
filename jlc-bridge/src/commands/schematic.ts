// 原理图侧：读状态、导网表、跑 DRC。
//
// ⚠ 这一整个文件的前提：**原理图的 API 只在「当前打开的文档是原理图页」时才工作。**
// 当前是 PCB 页的话，sch_Drc.check() 直接被 EDA 挡回来（错误里写着 doctype(3) not support，
// 3 就是 PCB），sch_PrimitiveComponent.getAll() 也读不到东西。
// 所以下面每个入口都先 ensureSchematicActive()。

import { edaApi, delay, errText } from '../eda';
import { openDocument } from './pcb-edit';
import { readFirstNumberValue, readFirstStringValue } from './util';

/** EDMT_EditorDocumentType.SCHEMATIC_PAGE */
const DOCTYPE_SCHEMATIC_PAGE = 1;

/**
 * ESCH_PrimitiveComponentType.COMPONENT。
 *
 * **不传这个参数的后果**：getAll 会把网络标识(netflag)、网络端口(netport)、
 * 网络标签(netlabel)、图纸(sheet) 全都当成「器件」返回。真机上量过：
 * 311 条里只有 164 条是真元件，其余全是没有位号的标识类图元 ——
 * 表现就是「元件字段全是空的」。
 */
const COMPONENT_TYPE_PART = 'part';

async function currentDocumentType(): Promise<number | undefined> {
  try {
    const info = await edaApi()?.dmt_SelectControl?.getCurrentDocumentInfo?.();
    const raw = Number(info?.documentType);
    return Number.isFinite(raw) ? raw : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 保证当前打开的是原理图页；不是就切过去。
 *
 * 故意选择「自动切」而不是「报错让人去切」：调用方是 AI，让它为了读个网表
 * 先自己想起来要调 open_document，多半会卡在一句看不懂的 doctype(3) 上。
 * 切了会在返回值里说明（switchedToSchematic），不是偷偷摸摸干的。
 */
async function ensureSchematicActive(): Promise<{ switched: boolean; pageUuid: string }> {
  const api = edaApi();
  if ((await currentDocumentType()) === DOCTYPE_SCHEMATIC_PAGE) {
    return { switched: false, pageUuid: '' };
  }

  if (!api?.dmt_EditorControl?.openDocument || !api?.dmt_Board?.getCurrentBoardInfo) {
    throw new Error('当前打开的不是原理图页，而这版 嘉立创EDA 也不支持自动切换文档。请先手动打开原理图。');
  }

  let pageUuid = '';
  try {
    const info = await api.dmt_Board.getCurrentBoardInfo();
    const pages = info?.schematic?.page;
    if (Array.isArray(pages) && pages.length > 0) pageUuid = String(pages[0]?.uuid || '');
  } catch (error) {
    throw new Error(`当前不是原理图页，尝试查找原理图时失败：${errText(error)}`);
  }

  if (!pageUuid) {
    throw new Error('当前打开的不是原理图页，而且这个工程里没找到原理图。先在 EDA 里打开原理图再试。');
  }

  if (api.dmt_EditorControl.waitForDocumentReady) {
    await openDocument({ uuid: pageUuid });
  } else {
    await api.dmt_EditorControl.openDocument(pageUuid);
    await waitUntilLoaded(pageUuid);
  }
  const ready = await api.dmt_SelectControl.getCurrentDocumentInfo();
  if (ready?.uuid !== pageUuid || ready.documentType !== DOCTYPE_SCHEMATIC_PAGE) throw new Error('未能激活目标原理图页');
  return { switched: true, pageUuid };
}

/**
 * 等切过去的原理图真的加载完。
 *
 * **不能用固定的 sleep。** 真机上栽过：切完页只 sleep 600ms 就去读，
 * `getAll('part', true)` 只返回 49 个元件；等文档加载完再读是 164 个。
 * 少掉的那些不会报错，就是静悄悄地没有 —— 这种「读到一半」比读不到危险得多。
 *
 * 判据分两层：先等目标页真的成为当前文档，再等元件数连续两次读一样（稳定了）。
 */
async function waitUntilLoaded(pageUuid: string): Promise<void> {
  const api = edaApi();

  // ① 等 tab 真的切过去
  for (let i = 0; i < 40; i += 1) {
    try {
      const info = await api?.dmt_SelectControl?.getCurrentDocumentInfo?.();
      const uuid = String(info?.uuid || '');
      if (Number(info?.documentType) === DOCTYPE_SCHEMATIC_PAGE && (!pageUuid || uuid === pageUuid)) {
        break;
      }
    } catch {
      /* 继续等 */
    }
    await delay(100);
  }

  // ② 等元件数「不再变了」。
  //
  // 注意**不能只要两次读一样就收工** —— 加载中途的那份半截数据也可能连着两次一样，
  // 于是把 49 个当成全部（真机上就是这么读岔的）。要求连着 STABLE_HITS 次都一样，
  // 也就是至少 STABLE_HITS × POLL_MS 这么久没有变化，才认定加载完了。
  const POLL_MS = 150;
  const STABLE_HITS = 3;
  await delay(300); // 刚发出切换指令时读到的一定不作数

  let previous = -1;
  let stable = 0;
  for (let i = 0; i < 40; i += 1) {
    let count = -1;
    try {
      const rows = await api?.sch_PrimitiveComponent?.getAll?.(COMPONENT_TYPE_PART, true);
      count = Array.isArray(rows) ? rows.length : -1;
    } catch {
      /* 继续等 */
    }
    stable = count > 0 && count === previous ? stable + 1 : 0;
    if (stable >= STABLE_HITS - 1) return;
    previous = count;
    await delay(POLL_MS);
  }
  if (previous !== 0) throw new Error('原理图尚未加载完成');
}

/** 元件上的自定义属性（值/精度/耐压这些）都在 otherProperty 里，EDA 没有 getState_Value() */
function readOtherProperty(row: any): Record<string, string> {
  try {
    const raw = row?.getState_OtherProperty?.();
    if (!raw || typeof raw !== 'object') return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (v === undefined || v === null || v === '') continue;
      out[String(k)] = String(v);
    }
    return out;
  } catch {
    return {};
  }
}

/** 从自定义属性里挑出「值」。不同库里这一栏叫法不一样，都收 */
function pickValue(props: Record<string, string>): string {
  for (const key of ['Value', 'value', '值', 'VALUE']) {
    if (props[key]) return props[key];
  }
  return '';
}

function readLibRef(row: any, getter: string): { libraryUuid: string; uuid: string; name: string } | undefined {
  try {
    const ref = row?.[getter]?.();
    if (!ref || typeof ref !== 'object') return undefined;
    const uuid = String((ref as any).uuid || '');
    if (!uuid) return undefined;
    return {
      libraryUuid: String((ref as any).libraryUuid || ''),
      uuid,
      name: String((ref as any).name || ''),
    };
  } catch {
    return undefined;
  }
}

export async function getSchematicState(params?: {
  designators?: string[];
  includeProperties?: boolean;
  limit?: number;
}): Promise<any> {
  const api = edaApi();
  if (!api?.sch_PrimitiveComponent?.getAll) {
    throw new Error('这版 嘉立创EDA 不支持读取原理图元件');
  }

  const { switched, pageUuid } = await ensureSchematicActive();

  // 第一个参数一定要给 'part'，否则会混进一堆没有位号的标识类图元（见常量注释）
  const rows = await api.sch_PrimitiveComponent.getAll(COMPONENT_TYPE_PART, true);

  const wanted = new Set(
    (Array.isArray(params?.designators) ? params!.designators! : [])
      .map((d) => String(d || '').trim().toUpperCase())
      .filter(Boolean),
  );
  const includeProperties = params?.includeProperties !== false;
  const limitRaw = Number(params?.limit);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : 5000;

  const components: any[] = [];
  let skippedWithoutDesignator = 0;
  let totalWithDesignator = 0;

  for (const row of Array.isArray(rows) ? rows : []) {
    const primitiveId = readFirstStringValue(row, ['getState_PrimitiveId']);
    if (!primitiveId) continue;

    const designator = readFirstStringValue(row, ['getState_Designator']);
    if (!designator) {
      skippedWithoutDesignator += 1;
      continue;
    }
    totalWithDesignator += 1;
    if (wanted.size > 0 && !wanted.has(designator.toUpperCase())) continue;

    // 属性表**永远要读**：值就藏在里面（EDA 没有 getState_Value()）。
    // includeProperties 只决定要不要把整张表带回去，不能连值一起吞掉——
    // 真机上传 includeProperties:false 时 value 全空，就是这么来的。
    const props = readOtherProperty(row);
    const item: any = {
      primitiveId,
      designator,
      name: readFirstStringValue(row, ['getState_Name']),
      value: pickValue(props),
      x: readFirstNumberValue(row, ['getState_X']),
      y: readFirstNumberValue(row, ['getState_Y']),
      rotation: readFirstNumberValue(row, ['getState_Rotation']),
    };

    const device = readLibRef(row, 'getState_Component');
    if (device) item.component = device;
    const footprint = readLibRef(row, 'getState_Footprint');
    if (footprint) item.footprint = footprint;

    const mpn = readFirstStringValue(row, ['getState_ManufacturerId']);
    if (mpn) item.manufacturerId = mpn;
    const manufacturer = readFirstStringValue(row, ['getState_Manufacturer']);
    if (manufacturer) item.manufacturer = manufacturer;
    const supplierId = readFirstStringValue(row, ['getState_SupplierId']);
    if (supplierId) item.supplierId = supplierId;
    const uniqueId = readFirstStringValue(row, ['getState_UniqueId']);
    if (uniqueId) item.uniqueId = uniqueId;

    if (includeProperties && Object.keys(props).length > 0) item.properties = props;

    components.push(item);
    if (components.length >= limit) break;
  }

  const { nets, netSource, netScope } = await collectNets();

  return {
    componentCount: components.length,
    /** 过滤/截断之前，这张原理图上一共有多少个真元件。少了它没法判断返回的是不是全部 */
    totalComponents: totalWithDesignator,
    netCount: nets.length,
    components,
    nets,
    /** 网络是从哪儿来的、覆盖范围多大 —— 不同来源覆盖面不一样，别让调用方以为都是全工程的 */
    netSource,
    netScope,
    /** getAll 里那些没有位号的标识类图元（网络标识/端口/标签）被丢掉了多少条 */
    skippedNonPartSymbols: skippedWithoutDesignator,
    switchedToSchematic: switched || undefined,
    schematicPageUuid: pageUuid || undefined,
  };
}

/**
 * 收集网络名。三条路依次试，因为**在 EDA 3.2.166 上前两条都是空的**：
 *
 *   ① sch_Net.getAllNets()          —— 接口标着 @alpha，真机实测返回空数组
 *   ② 网络标识/端口/标签这类图元     —— getAll 支持跨图页，能拿到全工程的网络名
 *   ③ 当前页的导线                   —— 实测 83 根导线里 76 根带网络名，能用但只覆盖当前页
 *
 * 旧版读的是 sch_PrimitivePin.getAll()，那拿的是**符号编辑器里的引脚**，
 * 在原理图页上恒为 0 条 —— 这就是「读不出网络」的由来。
 */
async function collectNets(): Promise<{ nets: any[]; netSource: string; netScope: string }> {
  const api = edaApi();

  // ① 官方的网络接口
  try {
    const rows = await api?.sch_Net?.getAllNets?.();
    if (Array.isArray(rows) && rows.length > 0) {
      const nets = rows
        .map((n: any) => {
          const name = String(n?.net || '').trim();
          if (!name) return null;
          const wires = Array.isArray(n?.wires) ? n.wires : [];
          return {
            name,
            wireCount: wires.length,
            pages: Array.from(
              new Set(wires.map((w: any) => String(w?.pageName || '')).filter(Boolean)),
            ),
          };
        })
        .filter(Boolean);
      if (nets.length > 0) return { nets, netSource: 'sch_Net', netScope: 'allPages' };
    }
  } catch {
    /* 试下一条 */
  }

  // ② 网络标识 / 端口 / 标签 —— 这些是「器件」，所以能跨图页拿
  const byName = new Map<string, { name: string; symbolCount: number }>();
  for (const type of ['netlabel', 'netflag', 'netport']) {
    try {
      const rows = await api?.sch_PrimitiveComponent?.getAll?.(type, true);
      for (const row of Array.isArray(rows) ? rows : []) {
        const name = readFirstStringValue(row, ['getState_Net']);
        if (!name) continue;
        const hit = byName.get(name);
        if (hit) hit.symbolCount += 1;
        else byName.set(name, { name, symbolCount: 1 });
      }
    } catch {
      /* 这一类拿不到就算了 */
    }
  }
  if (byName.size > 0) {
    return { nets: Array.from(byName.values()), netSource: 'netLabels', netScope: 'allPages' };
  }

  // ③ 当前页的导线兜底
  try {
    const rows = await api?.sch_PrimitiveWire?.getAll?.();
    const counter = new Map<string, number>();
    for (const row of Array.isArray(rows) ? rows : []) {
      const name = readFirstStringValue(row, ['getState_Net', 'getState_NetName']);
      if (!name) continue;
      counter.set(name, (counter.get(name) || 0) + 1);
    }
    if (counter.size > 0) {
      return {
        nets: Array.from(counter.entries()).map(([name, wireCount]) => ({ name, wireCount })),
        netSource: 'wires',
        netScope: 'currentPage',
      };
    }
  } catch {
    /* ignore */
  }

  return { nets: [], netSource: 'none', netScope: 'none' };
}

/**
 * 导网表。
 *
 * ⚠ **别用 `sch_Netlist.getNetlist()`**：官方已经把它标成 `@deprecated`，
 * 真机上调它会**永远不返回**（等满 60 秒被上层超时掐掉，而且期间整条链路被占着）。
 * 官方指定的替代是 `sch_ManufactureData.getNetlistFile()`，返回一个 File。
 */
export async function getNetlist(params?: {
  type?: string;
  /** 原样返回整份网表文本。**慎用**：真实板子上是 35 万字符，够把调用方的上下文撑爆 */
  raw?: boolean;
  /** 只看这些网络上挂了哪些引脚 */
  nets?: string[];
  /** 只看这些元件的引脚接到哪些网络 */
  designators?: string[];
  limit?: number;
}): Promise<any> {
  const api = edaApi();
  const { switched } = await ensureSchematicActive();
  const type = params?.type || 'JLCEDA';

  if (!api?.sch_ManufactureData?.getNetlistFile) {
    throw new Error(
      '这版 嘉立创EDA 没有 sch_ManufactureData.getNetlistFile。' +
        '老的 sch_Netlist.getNetlist 已被官方废弃且实测会卡死，所以不再退回去用它。',
    );
  }

  const file = await api.sch_ManufactureData.getNetlistFile('netlist', type);
  if (!file || typeof file.text !== 'function') {
    throw new Error(`导出网表失败：getNetlistFile 没有返回文件（type=${type}）`);
  }
  const text = await file.text();

  const base = {
    type,
    bytes: text.length,
    source: 'sch_ManufactureData.getNetlistFile',
    switchedToSchematic: switched || undefined,
  };

  // 只有 JLCEDA / EasyEDA 格式是 JSON，能拆开查；别的格式（Protel2、PADS…）原样给
  const parsed = parseJlcNetlist(text);
  if (!parsed) return { ...base, format: 'text', netlist: text };

  const summary = summarizeNetlist(parsed, params);
  return { ...base, format: 'json', ...summary, netlist: params?.raw ? text : undefined };
}

function parseJlcNetlist(text: string): any | undefined {
  const head = text.slice(0, 200).trimStart();
  if (!head.startsWith('{')) return undefined;
  try {
    const json = JSON.parse(text);
    return json && typeof json.components === 'object' ? json : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 把网表拆成能用的形状。
 *
 * 真实板子的网表是 35 万字符 —— 整份丢给调用方等于没法用（实测直接把上下文撑爆）。
 * 所以默认只给「有哪些网络、各挂了几个引脚」，要细节再按网络名或位号点查。
 */
function summarizeNetlist(
  netlist: any,
  params?: { nets?: string[]; designators?: string[]; limit?: number },
): any {
  const comps: Record<string, any> = netlist.components || {};
  const wantNets = new Set(
    (params?.nets || []).map((n) => String(n || '').trim().toUpperCase()).filter(Boolean),
  );
  const wantDes = new Set(
    (params?.designators || []).map((d) => String(d || '').trim().toUpperCase()).filter(Boolean),
  );
  const limit = Math.max(1, Math.floor(toFiniteNumber(params?.limit, 3000)));

  const netPins = new Map<string, Array<{ designator: string; pin: string; pinName: string }>>();
  const perComponent: any[] = [];

  for (const entry of Object.values(comps)) {
    const designator = String(entry?.props?.Designator || '').trim();
    const pinMap: Record<string, any> = entry?.pinInfoMap || {};
    const pins: Array<{ pin: string; pinName: string; net: string }> = [];

    for (const pin of Object.values(pinMap)) {
      const net = String((pin as any)?.net || '').trim();
      const number = String((pin as any)?.number ?? '').trim();
      const pinName = String((pin as any)?.name ?? '').trim();
      if (net) {
        if (!netPins.has(net)) netPins.set(net, []);
        netPins.get(net)!.push({ designator, pin: number, pinName });
      }
      pins.push({ pin: number, pinName, net });
    }

    if (wantDes.size > 0 && designator && wantDes.has(designator.toUpperCase())) {
      perComponent.push({ designator, pins });
    }
  }

  const allNets = Array.from(netPins.entries())
    .map(([name, pins]) => ({ name, pinCount: pins.length, pins }))
    .sort((a, b) => b.pinCount - a.pinCount);

  const picked = wantNets.size > 0 ? allNets.filter((n) => wantNets.has(n.name.toUpperCase())) : allNets;

  return {
    componentCount: Object.keys(comps).length,
    netCount: allNets.length,
    // 没点名要哪个网络时只给概览（名字 + 引脚数），点了名才把引脚清单摊开
    nets:
      wantNets.size > 0
        ? picked.slice(0, limit)
        : picked.slice(0, limit).map(({ name, pinCount }) => ({ name, pinCount })),
    components: wantDes.size > 0 ? perComponent : undefined,
    hint:
      wantNets.size > 0 || wantDes.size > 0
        ? undefined
        : '默认只给概览。要看某个网络挂了哪些引脚就传 nets，要看某个元件的引脚接到哪儿就传 designators；raw:true 才返回整份网表文本（很大）。',
  };
}

function toFiniteNumber(value: any, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export async function runSchDrc(params: { strict?: boolean }): Promise<any> {
  const api = edaApi();
  if (!api?.sch_Drc?.check) throw new Error('这版 嘉立创EDA 不支持原理图 DRC');

  // 不先切过去的话，EDA 会回一句 "doctype(3) not support"（3 = PCB），
  // 光看那句话完全猜不到是「当前标签页不对」。
  const { switched } = await ensureSchematicActive();

  const strict = params?.strict !== false;
  const issues = await api.sch_Drc.check(strict, false, true);
  if (!Array.isArray(issues)) throw new Error('原理图 DRC 未返回检查明细');
  return { passed: issues.length === 0, totalCount: issues.length, issues,
    switchedToSchematic: switched || undefined };
}
