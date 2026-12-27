import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { BridgeLink } from '../link.js';
import { batchIdentity, conflictingBatchesByCode, expectedRevision, inventoryConfigured, inventoryRevision, readStockSnapshot, stockByCode, stockKey } from '../inventory.js';
import { searchModels, searchNominal } from '../stock-candidates.js';
import { isLcsc, lcscCode } from '../lcsc.js';

const name = z.string().trim().min(1);
const number = z.number().finite();
const point = z.object({ x: number, y: number });
const endpoint = z.object({ designator: name, pin: name });
const target = { documentUuid: name.describe('当前原理图页或 PCB 的 UUID，由 design_context 获取') };
const device = z.object({ libraryUuid: name, uuid: name });
const rotation = z.number().finite().default(0);
const supplierFields = z.object({
  supplier: z.string().nullish(), supplierId: z.string().nullish(), properties: z.record(z.unknown()).nullish(),
});

function deviceCode(row: z.infer<typeof supplierFields>) {
  const suppliers = [row.supplier, row.properties?.Supplier].map(s => String(s ?? '').trim()).filter(Boolean);
  const codes = [row.supplierId, row.properties?.['Supplier Part']].map(s => String(s ?? '').trim()).filter(Boolean).map(lcscCode);
  if (!suppliers.length || !suppliers.every(isLcsc) || new Set(codes).size !== 1) return '';
  return codes[0];
}

const inventoryFilter = z.object({
  footprint: name.optional().describe('精确匹配库存封装字段，例如 SOT-23，不含 SOT-23-5'),
  nominal: z.object({ cls: z.enum(['R', 'C', 'L', 'XTAL']), value: number.nonnegative() })
    .optional().describe('精确标称值，电阻用 Ω、电容用 F、电感用 H、晶振用 Hz。例如 100nF 填 {"cls":"C","value":1e-7}，需配置 corePath'),
  keyword: name.optional(), minQuantity: z.number().int().safe().nonnegative().default(1),
  minVoltage: number.nonnegative().optional().describe('最低耐压，V'),
  minPower: number.nonnegative().optional().describe('最低额定功率，W'),
  minCurrent: number.nonnegative().optional().describe('最低额定电流，A'),
  maxTolerance: number.nonnegative().optional().describe('最大允许误差，百分数，1 表示 ±1%'),
});
const offset = z.number().int().safe().nonnegative().default(0);
const spec = (value: number | null, unit: string) => value === null ? '' : value + unit;

async function searchStock({ keyword, footprint, minQuantity, minVoltage, minPower, minCurrent, maxTolerance, nominal }: z.infer<typeof inventoryFilter>) {
  const requestedPackage = footprint && stockKey(footprint);
  const terms = keyword?.normalize('NFKC').toLowerCase().split(/\s+/) ?? [];
  const { items, corePath } = await readStockSnapshot();
  const matches = items.filter(row => {
    if (requestedPackage && stockKey(row.footprint) !== requestedPackage) return false;
    if (minVoltage !== undefined && (row.voltage === null || row.voltage < minVoltage)) return false;
    if (minPower !== undefined && (row.power === null || row.power < minPower)) return false;
    if (minCurrent !== undefined && (row.current === null || row.current < minCurrent)) return false;
    if (maxTolerance !== undefined && (row.tolerance === null || row.tolerance > maxTolerance)) return false;
    const text = [row.name, row.alias, row.value, row.footprint, row.brand, row.mpn,
      spec(row.voltage, 'V'), spec(row.power, 'W'), spec(row.current, 'A'), spec(row.tolerance, '%'),
      spec(row.load_cap, 'pF'), row.lcsc, row.location, row.cls, row.sub, row.color, row.dielectric]
      .join(' ').normalize('NFKC').toLowerCase();
    return row.qty >= minQuantity && terms.every(term => text.includes(term));
  }).sort((a, b) => b.qty - a.qty);
  if (!nominal) return { matches, items };
  if (!corePath) throw new Error('按标称值筛选需配置库存管家的 corePath');
  return { matches: await searchNominal(corePath, matches, nominal), items };
}

export function registerDesignTools(server: McpServer, bridge: BridgeLink) {
  if (inventoryConfigured()) server.tool('inventory_search',
    '只读查询库存管家。选料前先按型号、料号、参数、封装或别名检索，再用立创料号搜索器件库。空格分隔多个关键词。',
    { ...inventoryFilter.shape, limit: z.number().int().min(1).max(100).default(20), offset, expectedRevision },
    async ({ limit, offset, expectedRevision, ...filter }) => {
      const { matches } = await searchStock(filter);
      const revision = inventoryRevision(['search', matches], expectedRevision, '库存搜索结果已变化，请从第一页重新查询');
      return { content: [{ type: 'text', text: JSON.stringify({
        revision, total: matches.length, items: matches.slice(offset, offset + limit),
        nextOffset: offset + limit < matches.length ? offset + limit : null,
      }) }] };
    });
  if (inventoryConfigured()) server.tool('inventory_devices',
    '优先从库存选型。按条件筛选后，仅用立创料号查询 EDA，返回可供 device_get 和 sch_place_device 使用的器件标识。请核对引脚。',
    { ...inventoryFilter.shape, minQuantity: z.number().int().positive().safe().default(1),
      limit: z.number().int().min(1).max(5).default(3), offset, libraryUuid: name.optional(), expectedRevision },
    async ({ offset, limit, libraryUuid, minQuantity, expectedRevision, ...filter }) => bridge.withinSession(async () => {
      if (!filter.keyword && !filter.nominal && !filter.footprint) throw new Error('请提供库存关键词、封装或标称值');
      const { matches, items } = await searchStock({ ...filter, minQuantity: 1 });
      const lookup = stockByCode(matches);
      const codes = [...new Set(matches.map(row => lcscCode(row.lcsc)).filter(Boolean))]
        .map(code => ({ code, available: lookup('LCSC', code)! }))
        .filter(row => row.available >= minQuantity).sort((a, b) => b.available - a.available);
      const conflictsByCode = conflictingBatchesByCode(items);
      const disputed = new Set(codes.filter(({ code }) => conflictsByCode.has(code)).map(({ code }) => code));
      const disputedItems = items.filter(item => item.qty && disputed.has(lcscCode(item.lcsc)));
      const revision = inventoryRevision(['devices', libraryUuid, minQuantity, matches, disputedItems], expectedRevision,
        '库存选型结果已变化，请从第一页重新查询');
      const rows = [];
      const conflictingBatches = [];
      for (const { code, available } of codes.slice(offset, offset + limit)) {
        const conflicts = conflictsByCode.get(code);
        if (conflicts) {
          const batches = disputedItems.filter(item => lcscCode(item.lcsc) === code);
          conflictingBatches.push({ code, conflicts, batches });
          continue;
        }
        const batches = matches.filter(row => lcscCode(row.lcsc) === code);
        const { models, footprints } = batchIdentity(batches);
        const found = await bridge.command('device_search', { keyword: code, libraryUuid, limit: 50, page: 1 });
        const entries = supplierFields.extend({ uuid: name, libraryUuid: name, name: z.string(),
          symbol: z.unknown(), footprint: z.unknown() }).array().parse(found);
        const devices = entries.filter(entry => device.safeParse(entry.symbol).success && device.safeParse(entry.footprint).success &&
          deviceCode(entry) === code)
          .map(({ uuid, libraryUuid, name, symbol, footprint }) => {
            const label = z.object({ name: z.string().nullish() }).parse(footprint).name;
            const footprintNameMatches = !label?.trim() || !footprints.length ? null :
              footprints.every(value => stockKey(value) === stockKey(label));
            return { device: { uuid, libraryUuid }, name, symbol, footprint, footprintNameMatches };
          });
        const review = [];
        if (!devices.length) review.push('当前检索未找到该料号的完整符号与封装绑定，请按型号核对');
        if (batches.some(row => !row.footprint.trim())) review.push('部分库存批次未填写封装，请按实物和器件图纸核对');
        if (devices.some(d => d.footprintNameMatches === false)) review.push('EDA 与库存封装名称不同，请核对尺寸、脚数、间距和方向');
        if (footprints.length && devices.some(d => d.footprintNameMatches === null)) review.push('EDA 未提供封装名称，请按封装标识核对');
        rows.push({ code, available, devices, review, models, footprints });
      }
      const uncoded = matches.filter(row => !lcscCode(row.lcsc));
      return { content: [{ type: 'text', text: JSON.stringify({ revision, total: codes.length,
        nextOffset: offset + limit < codes.length ? offset + limit : null,
        conflictingBatches, uncodedBatches: uncoded.length,
        uncodedPreview: uncoded.slice(0, 5).map(({ name, alias, mpn, footprint, qty }) =>
          ({ name, alias, mpn, footprint, qty, sufficient: qty >= minQuantity })),
        rows }) }] };
    }));
  function tool(action: string, description: string, schema: z.ZodRawShape) {
    server.tool(action, description, schema, async params => ({
      content: [{ type: 'text' as const, text: JSON.stringify(await bridge.command(action, params)) }],
    }));
  }
  tool('design_context', '读取当前工程、所有板子、原理图页及 PCB 的 UUID 和活动文档', {});
  tool('design_new_board', '在当前工程中新建独立板子及配套原理图、PCB，返回文档标识', { projectUuid: name });
  tool('design_save', '保存指定的当前文档，包括文档中的其他未保存修改', target);
  server.tool('device_search', '搜索嘉立创器件库。连接库存管家后优先显示当前页立创料号匹配且数量充足的器件。选料前可用 inventory_search 查找库存料号。', {
    keyword: name, libraryUuid: name.optional(), limit: z.number().int().min(1).max(50).default(10),
    page: z.number().int().positive().default(1),
    preferStock: z.boolean().default(inventoryConfigured()),
    quantity: z.number().int().positive().safe().default(1).describe('需要的元件数量'),
  }, async ({ preferStock, quantity, ...params }) => {
    if (preferStock && !inventoryConfigured()) throw new Error('请先配置库存管家');
    const [devices, stock] = await Promise.all([
      bridge.command('device_search', params), preferStock ? readStockSnapshot() : undefined,
    ]);
    if (!stock) return { content: [{ type: 'text', text: JSON.stringify(devices) }] };
    const lookup = stockByCode(stock.items);
    const conflicts = conflictingBatchesByCode(stock.items);
    const rows = supplierFields.passthrough().array().parse(devices);
    const models = stock.corePath ? await searchModels(stock.corePath, stock.items, rows.map(({ properties }) => ({
      mpn: String(properties?.['Manufacturer Part'] ?? ''), footprint: String(properties?.['Supplier Footprint'] ?? ''),
      designator: String(properties?.Designator ?? ''), value: String(properties?.Value ?? ''),
      comment: String(properties?.['LCSC Part Name'] ?? ''),
    }))) : undefined;
    const ranked = rows.map((row, index) => {
      const code = deviceCode(row);
      const stockConflicts = conflicts.get(code);
      const available = stockConflicts ? undefined : lookup('LCSC', code);
      const batches = models?.[index];
      return { ...row, modelCandidate: batches?.length ? { batches, review: '请核对品牌、封装、参数和引脚' } : null,
        stockConflicts, inventory: available === undefined ? null :
        { available, required: quantity, sufficient: available >= quantity } };
    }).sort((a, b) => (b.inventory?.available ?? 0) - (a.inventory?.available ?? 0)
      || Number(!!b.modelCandidate) - Number(!!a.modelCandidate));
    return { content: [{ type: 'text', text: JSON.stringify(ranked) }] };
  });
  tool('device_get', '按库和器件 UUID 读取器件参数、子部件和封装绑定', { device });
  tool('sch_place_device', '从器件库放置原理图元件，返回实际引脚编号和坐标。坐标使用原理图单位。', {
    ...target, device, designator: name, ...point.shape, rotation, subPartName: name.optional(),
  });
  tool('sch_get_pins', '读取当前原理图页指定元件的实际引脚位置、编号、名称及方向', {
    ...target, designator: name,
  });
  server.tool('sch_connect_pins', '核对两个引脚和指定网络，网络冲突时停止。可指定折点，默认使用水平再垂直的路径。', {
    ...target, from: endpoint, to: endpoint, net: name.optional().describe('新网络指定名称，接入已有导线时省略并继承网络'),
    via: z.array(point).max(128).optional(),
  }, params => bridge.withinSession(async () => {
    const created = z.object({ primitiveId: name, projectUuid: name, expectedNet: name.optional() })
      .parse(await bridge.command('sch_connect_pins_checked', params));
    const verified = await bridge.command('sch_verify_connection', { ...params, ...created });
    return { content: [{ type: 'text' as const, text: JSON.stringify(verified) }] };
  }));
  tool('sch_get_wires', '按网络查看原理图导线 ID 和折点', { ...target, net: name.optional() });
  tool('sch_remove_primitive', '按图元 ID 删除当前页的整个导线组或单个器件。删除器件后需复核相连导线。', {
    ...target, kind: z.enum(['wire', 'device']), primitiveId: name,
  });
  tool('pcb_import_schematic', '导入同板原理图。默认打开确认窗口，4.1.140 支持指定预期引脚网络后自动全量应用变更。', {
    ...target, schematicUuid: name,
    apply: z.array(endpoint.extend({net: name})).min(1).optional().describe('自动应用并逐项核对这些焊盘网络，已有布局和连线可能改变'),
  });
  tool('pcb_create_outline', '绘制闭合板框。按顺序给出顶点，单位 mil，无需重复首点。已有板框时停止。', {
    ...target, points: z.array(point).min(3).max(256), width: number.positive().default(4),
  });
  tool('pcb_get_outline', '读取板框层的折线、直线及圆弧，单位 mil', target);
  server.tool('pcb_rebuild_copper', '重建指定 PCB 全部覆铜，之后重新检查 DRC。需要 EDA 4.1.140。', {
    ...target, removeIslands: z.boolean().optional().describe('关闭所有铺铜区域的保留孤岛设置，再重新铺铜'),
  }, async params => {
    const action = params.removeIslands ? 'pcb_rebuild_copper_checked' : 'pcb_rebuild_copper';
    return { content: [{ type: 'text', text: JSON.stringify(await bridge.command(action, params)) }] };
  });
  tool('pcb_mounting_hole', '新建非金属化圆形安装孔，中心坐标和直径单位 mil。完成后检查间距。', {
    ...target, ...point.shape, diameter: number.positive(),
  });
  tool('pcb_route_pads', '按位号和焊盘编号连接同网络焊盘。坐标和线宽单位 mil，指定折点或直接连接。', {
    ...target, from: endpoint, to: endpoint, via: z.array(point).max(128).default([]),
    layer: z.number().int().positive().default(1), width: number.positive(),
  });
  tool('pcb_auto_route', '启动 EDA 4.1.140 自动布线，可指定网络。用 pcb_job 查询完成状态后检查 DRC。', {
    ...target, nets: z.array(name).min(1).optional(),
  });
  tool('pcb_auto_layout', '启动 EDA 4.1.140 自动布局，将调整当前板上器件位置。用 pcb_job 查询进度。', target);
  tool('pcb_job', '查询自动布局或布线的进度、读取日志或取消任务', {
    ...target, jobId: name, operation: z.enum(['status', 'log', 'cancel']).default('status'),
  });
}
