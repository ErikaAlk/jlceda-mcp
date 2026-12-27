import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const cli = process.env.JLC_EDA_CLI ?? (process.platform === 'win32'
  ? 'C:/Program Files/lceda-pro/lceda-pro.exe' : 'lceda-pro');
const entry = fileURLToPath(new URL('../jlc-bridge/dist/session.js', import.meta.url));

async function execute(args: string[]) {
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(cli, args, { windowsHide: true, timeout: 65000, maxBuffer: 32 * 1024 * 1024 },
      (error, data, stderr) => {
        if (error) reject(new Error(stderr.trim() || `EDA 命令执行失败，错误码 ${error.code}`));
        else resolve(data);
      });
  });
  const reply = JSON.parse(stdout);
  if (reply.ok !== true) throw new Error(JSON.stringify(reply.error));
  return reply.value;
}

export function sessions() {
  return execute(['session', 'list']).then(value => z.array(z.object({
    sessionId: z.string(), title: z.string().nullable().optional(), status: z.string(),
    path: z.string().nullable().optional(), mode: z.string().optional(),
  })).parse(value));
}

export async function invoke(id: string, action: string, params: Record<string, unknown>) {
  const data = JSON.stringify({ action, params });
  if (data.length > 15000) throw new Error('命令参数过长，请分批提交');
  return execute(['invoke', '--session', id, '--code-file', entry, '--args', data]);
}
