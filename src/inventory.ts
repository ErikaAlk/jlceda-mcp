import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, readFile } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { isLcsc, lcscCode } from './lcsc.js';

const file = join(homedir(), '.config', 'jlceda-mcp', 'inventory.json');
const config = z.object({
  host: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/),
  user: z.string().regex(/^[a-z_][a-z0-9_-]*$/),
  database: z.string().regex(/^\/[a-zA-Z0-9_./-]+$/),
  programData: z.string().min(1).optional(),
  corePath: z.string().refine(path => isAbsolute(path) && basename(path) === 'core.js' &&
    (process.platform !== 'win32' || /^[a-z]:[/\\]/i.test(path))).optional(),
}).strict();
const textField = z.string().nullable().transform(value => value ?? '');
const item = z.object({
  name: textField, alias: textField, value: textField, footprint: textField,
  brand: textField, mpn: textField, lcsc: textField, location: textField,
  qty: z.number().int().safe().nonnegative(), cls: textField, sub: textField,
  voltage: z.number().nullable(), power: z.number().nullable(), tolerance: z.number().nullable(),
  current: z.number().nullable(), dielectric: textField, color: textField, load_cap: z.number().nullable(),
});
export type Stock = z.infer<typeof item>;

export const stockKey = (value: string) => value.normalize('NFKC').trim().toLowerCase();

export function batchIdentity(batches: Stock[]) {
  const models = [...new Set(batches.map(row => row.mpn.trim()).filter(Boolean))];
  const footprints = [...new Set(batches.map(row => row.footprint.trim()).filter(Boolean))];
  const conflicts = [];
  if (new Set(models.map(stockKey)).size > 1) conflicts.push('库存批次型号不同，请分批核对');
  if (new Set(footprints.map(stockKey)).size > 1) conflicts.push('库存批次封装不同，请分批核对');
  const fields = { brand: '品牌', value: '标称值记录', color: '颜色', dielectric: '介质',
    voltage: '耐压', power: '功率', current: '电流', tolerance: '误差', load_cap: '负载电容' };
  for (const key of Object.keys(fields) as (keyof typeof fields)[]) {
    const values = batches.map(row => row[key]).filter(value => value !== null)
      .map(value => String(value).normalize('NFKC').trim()).filter(Boolean);
    if (new Set(key === 'value' ? values : values.map(stockKey)).size > 1) {
      conflicts.push(`库存批次${fields[key]}不同，请分批核对`);
    }
  }
  return { models, footprints, conflicts };
}
export const expectedRevision = z.string().regex(/^[0-9a-f]{64}$/).optional()
  .describe('传入同一查询返回的 revision，结果变化时终止翻页');

export function inventoryRevision(data: unknown[], expected: string | undefined, message: string) {
  const revision = createHash('sha256').update(JSON.stringify(data)).digest('hex');
  if (expected && expected !== revision) throw new Error(message);
  return revision;
}

export function conflictingBatchesByCode(items: Stock[]) {
  const groups = new Map<string, Stock[]>();
  for (const item of items) {
    const code = lcscCode(item.lcsc);
    if (!code || !item.qty) continue;
    if (!groups.has(code)) groups.set(code, []);
    groups.get(code)!.push(item);
  }
  const result = new Map<string, string[]>();
  for (const [code, batches] of groups) {
    if (batches.length < 2) continue;
    const { conflicts } = batchIdentity(batches);
    if (conflicts.length) result.set(code, conflicts);
  }
  return result;
}

export function stockByCode(items: Stock[]) {
  const quantities = new Map<string, number>();
  for (const row of items) {
    const code = lcscCode(row.lcsc);
    if (!code) continue;
    const total = (quantities.get(code) ?? 0) + row.qty;
    if (!Number.isSafeInteger(total)) throw new Error('同一料号的库存数量合计超出安全整数范围');
    quantities.set(code, total);
  }
  return (supplier: string, part: string) => {
    if (!isLcsc(supplier)) return undefined;
    return quantities.get(lcscCode(part));
  };
}
export const inventoryConfigured = () => existsSync(file);
async function loadParser() {
  const { Ajv } = await import('ajv/dist/jtd.js');
  return new Ajv().compileParser({});
}
let parser: Awaited<ReturnType<typeof loadParser>> | undefined;

export async function readInventory() {
  return (await readStockSnapshot()).items;
}

let inFlight: ReturnType<typeof queryStock> | undefined;

export function readStockSnapshot() {
  // 重叠请求共享一次只读查询，结束后立即释放，下一次重新读取库存。
  return inFlight ??= queryStock().finally(() => { inFlight = undefined; });
}

async function queryStock() {
  const parse = parser ??= await loadParser();
  const raw = await new Promise<string>((resolve, reject) => {
    readFile(file, 'utf8', (error, data) => {
      if (error) return reject(new Error(`无法读取库存配置（${error.code}）`));
      resolve(data);
    });
  });
  const settings = config.safeParse(parse(raw));
  if (!settings.success) throw new Error('库存配置格式错误，请检查 inventory.json');
  const { host, user, database, programData } = settings.data;
  // 仅传固定列名，搜索条件和工程数据留在本机。
  const query = "SELECT json_group_array(json_object(" +
    Object.keys(item.shape).map(key => `'${key}',${key}`).join(',') + ')) FROM items';
  const args = [
    '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=5',
    host, 'runuser', '-u', user, '--', 'sqlite3', '-readonly', database, `"${query}"`,
  ];
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile('ssh', args, { timeout: 12000, windowsHide: true, maxBuffer: 8 * 1024 * 1024,
      env: programData ? { ...process.env, ProgramData: programData } : process.env },
    (error, output) => {
      // MCP 会向调用者展示异常消息，原始错误包含完整连接命令。
      if (error) return reject(new Error(`库存查询失败（${error.signal ?? error.code}），请检查 SSH 连接与数据库读取权限`));
      resolve(output);
    });
  });
  const rows = item.array().safeParse(parse(stdout));
  if (!rows.success) throw new Error('库存数据格式错误，请核对库存管家字段和 SSH 输出');
  return { items: rows.data, corePath: settings.data.corePath };
}
