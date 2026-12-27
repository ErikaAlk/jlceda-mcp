import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

const file = join(homedir(), '.config', 'jlceda-mcp', 'inventory.json');
const config = z.object({
  host: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/),
  user: z.string().regex(/^[a-z_][a-z0-9_-]*$/),
  database: z.string().regex(/^\/[a-zA-Z0-9_./-]+$/),
  programData: z.string().min(1).optional(),
}).strict();
const textField = z.string().nullable().transform(value => value ?? '');
const item = z.object({
  name: textField, alias: textField, value: textField, footprint: textField,
  brand: textField, mpn: textField, lcsc: textField, location: textField,
  qty: z.number().int().nonnegative(), cls: textField, sub: textField,
  voltage: z.number().nullable(), power: z.number().nullable(), tolerance: z.number().nullable(),
  current: z.number().nullable(), dielectric: textField, color: textField, load_cap: z.number().nullable(),
});
export type Stock = z.infer<typeof item>;
export function lcscCode(input: string) {
  const code = input.trim();
  return /^[CcＣｃ][0-9０-９]{3,}$/.test(code) ? code.normalize('NFKC').toUpperCase() : '';
}
export function stockByCode(items: Stock[]) {
  const quantities = new Map<string, number>();
  for (const row of items) {
    const code = lcscCode(row.lcsc);
    if (code) quantities.set(code, (quantities.get(code) ?? 0) + row.qty);
  }
  return (supplier: string, part: string) => {
    if (!/^(LCSC|立创商城)$/i.test(supplier.trim())) return undefined;
    return quantities.get(lcscCode(part));
  };
}
export const inventoryConfigured = () => existsSync(file);

export async function readInventory(): Promise<Stock[]> {
  const { host, user, database, programData } = config.parse(JSON.parse(readFileSync(file, 'utf8')));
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
  return item.array().parse(JSON.parse(stdout));
}
