import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const cli = process.env.JLC_EDA_CLI ?? (process.platform === 'win32'
  ? 'C:/Program Files/lceda-pro/lceda-pro.exe' : 'lceda-pro');
const entry = fileURLToPath(new URL('../jlc-bridge/dist/session.js', import.meta.url));

async function execute(args: string[], timeout = 65000) {
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(cli, args, { windowsHide: true, timeout, maxBuffer: 32 * 1024 * 1024 },
      (error, data, stderr) => {
        if (error && (error.killed || stderr.trimStart().startsWith('REQUEST_TIMEOUT:'))) {
          return reject(new Error('等待 EDA 响应超时，操作可能仍在执行。请先核对画布和任务状态，避免重复写入。'));
        }
        if (error && stderr.trimStart().startsWith('SESSION_CLOSED:')) {
          return reject(new Error('目标 EDA 会话已关闭，请用 eda_sessions 查看当前窗口，再用 eda_select_session 选择目标工程。'));
        }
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

export async function invoke(id: string, action: string, params: Record<string, unknown>, timeoutMs = 60000) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 86400000) throw new Error('EDA 超时时间应为 1 至 86400000 毫秒的整数');
  const data = JSON.stringify({ action, params });
  const args = ['invoke', '--session', id, '--code-file', entry, '--timeout', String(timeoutMs), '--args', data];
  // Windows 命令行按 UTF-16 计数，计入路径、分隔符、外层引号、转义和结尾空字符。
  const units = [cli, ...args].reduce((sum, arg) =>
    sum + arg.length + 3 + (arg.match(/["\\]/g)?.length ?? 0), 0);
  if (units > 32767) throw new Error('命令参数过长，请减少单次操作数量后重新预览或分批查询');
  return execute(args, timeoutMs + 5000);
}
