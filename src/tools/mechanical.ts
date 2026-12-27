import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

const root = fileURLToPath(new URL('../../', import.meta.url));
const run = promisify(execFile);
const number = z.number().finite();
const positive = number.positive();
const coord = number.min(-1e6).max(1e6);
const xyz = z.tuple([coord, coord, coord]);
const region = z.object({ min: xyz, max: xyz }).strict();
const step = z.string().regex(/\.(step|stp)$/i);
const material = {
  youngMPa: positive.max(1e6).describe('弹性模量 MPa'),
  poisson: number.min(-0.9).max(0.499),
  densityKgM3: positive.max(50000),
  meshMm: positive.min(0.02).max(500).describe('最大网格边长目标，毫米'),
  supports: z.array(region).max(32).default([]).describe('固定区域的最小、最大坐标，毫米。留空为自由模态'),
};
const loads = {
  forces: z.array(z.object({ region, newtons: xyz }).strict()).max(32).default([])
    .describe('各区域总力 [Fx,Fy,Fz]，单位 N，按选中节点均分'),
  masses: z.array(z.object({ region, grams: positive.max(1e6) }).strict()).max(64).default([])
    .describe('附加质量，克，按选中节点均分'),
};
const vibration = {
  modes: z.number().int().min(1).max(30).default(8),
  sweep: z.object({
    fromHz: positive, toHz: positive.max(1e6), damping: positive.max(1),
    accelerationG: xyz, probe: region, samples: z.number().int().min(10).max(2000).default(400),
  }).strict().optional().describe('固定支承的基座加速度扫频，阻尼比 0.02 表示 2%'),
};

async function localModel(path: string) {
  if (!isAbsolute(path) || /^[\\/]{2}/.test(path)) throw new Error('请提供本地模型绝对路径');
  const file = await realpath(path);
  const info = await stat(file);
  if (!info.isFile() || !/\.(step|stp|stl)$/i.test(file) || info.size > 100 * 1024 ** 2)
    throw new Error('仅接受最大 100 MiB 的 STEP 或 STL 文件');
  return file;
}

let busy = false;
async function compute(operation: string, params: {file?: string; other?: string} & Record<string, unknown>) {
  if (busy) throw new Error('本进程正在执行结构计算，请在当前调用结束后重试');
  busy = true;
  try {
    const python = process.env.JLC_CAD_PYTHON ?? join(root, '.project', 'cad',
      process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
    if (!isAbsolute(python)) throw new Error('JLC_CAD_PYTHON 需要解释器绝对路径');
    const input = { ...params, operation };
    if (params.file) input.file = await localModel(params.file);
    if (params.other) input.other = await localModel(params.other);
    const base = join(root, '.project', 'simulations');
    await mkdir(base, {recursive: true});
    const cwd = await mkdtemp(join(base, 'run-'));
    await writeFile(join(cwd, 'input.json'), JSON.stringify(input, null, 2), {flag: 'wx'});
    const {stdout} = await run(python, ['-I', '-X', 'utf8', join(root, 'tools', 'mechanical.py')], {
      cwd, timeout: 180000, windowsHide: true, maxBuffer: 2 ** 20,
    });
    const result = JSON.parse(stdout);
    return {content: [{type: 'text' as const, text: JSON.stringify({directory: cwd, ...result})}]};
  } finally {
    busy = false;
  }
}

export function registerMechanicalTools(server: McpServer) {
  server.tool('mech_status', '检查本机 CAD、预览与有限元环境。安装方法见 docs/mechanical.md。', {},
    async () => compute('status', {}));
  server.tool('mech_inspect', '检查本地 STEP 或 STL 的尺寸、体积、质心和质量，可生成 PNG。STL 按毫米读取。', {
    file: z.string().regex(/\.(step|stp|stl)$/i), densityKgM3: positive.optional(), preview: z.boolean().default(false),
  }, async p => compute('inspect', p));
  server.tool('mech_clearance', '检查两个 STEP 在同一坐标系中的间隙和相交体积。沿直线采样移动第二件，尺寸单位为毫米。', {
    file: step, other: step, offset: xyz.default([0,0,0]), travel: xyz.optional(),
    samples: z.number().int().min(2).max(101).default(11), minimumMm: number.nonnegative().default(0),
  }, async p => compute('clearance', p));
  server.tool('mech_simulate', '单实体 STEP 有限元。solid 用于三维外壳，plate 用于等厚水平 PCB。输出固有频率，可加静载、附加质量和基座扫频。区域坐标为模型原始毫米。', {
    file: step, model: z.enum(['solid','plate']), ...material, ...loads, ...vibration,
  }, async p => compute('simulate', p));
  server.tool('mech_snap', '等厚平放的单实体 STEP 卡扣。计算装入应变、静载和扫频下的剩余咬合量，使用 XY 平面应力。固定区必填。', {
    file: step, ...material, ...loads, ...vibration,
    hooks: z.array(z.object({region, direction: z.tuple([coord,coord])}).strict()).min(1).max(2)
      .describe('钩面选区和向外张开方向，双钩按等力同时张开'),
    travelMm: positive.describe('每钩平均装入张开量'), engagementMm: positive.describe('单侧设计咬合量'),
    allowanceMm: number.nonnegative().describe('合计活动间隙及制造误差'),
  }, async p => compute('snap', p));
}
