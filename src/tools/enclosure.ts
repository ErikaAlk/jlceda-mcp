import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { BridgeLink } from '../link.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const run = promisify(execFile);
const coordinate = z.number().finite().min(-10000).max(10000);
const dimension = z.number().finite().min(0.1).max(2000);
const point = z.object({ x: coordinate, y: coordinate }).strict();
const shape = {
  board: z.union([
    z.object({ documentUuid: z.string().min(1),
      mountingHole: dimension.optional().describe('读取该直径的非金属化圆孔作为柱位，毫米，允许误差 0.01'),
      postDiameter: dimension.default(6) }).strict(),
    z.object({ width: dimension, height: dimension }).strict(),
    z.object({ points: z.array(point).min(3).max(256) }).strict(),
  ]).describe('矩形从左下角原点起逆时针编号。多边形按给定顶点顺序编号，末尾省略起点。'),
  thickness: dimension.max(20).default(1.6).describe('PCB 厚度'),
  above: dimension.describe('PCB 顶面至上盖内表面的净高，含装配余量'),
  below: dimension.describe('PCB 底面至下盖内表面的净高，含装配余量'),
  wall: dimension.max(50).default(2).describe('侧壁和盖板厚度'),
  clearance: dimension.max(50).default(0.5).describe('板边与内壁的水平间隙'),
  posts: z.array(point.extend({
    diameter: dimension.default(6),
    hole: dimension.default(3.2),
  })).max(64).default([]).describe('PCB 安装孔中心、螺丝柱外径和上下盖贯通孔直径。留空时另行固定。'),
  openings: z.array(z.object({
    edge: z.number().int().min(0).max(255),
    offset: dimension.max(30000),
    z: coordinate,
    width: dimension,
    height: dimension,
  }).strict()).max(64).default([]).describe('侧壁开口。edge 从 0 开始，offset 沿边从起点量至开口中心，z 是开口底边相对 PCB 顶面的高度。'),
  lidOpenings: z.array(point.extend({ width: dimension, height: dimension })).max(64).default([])
    .describe('上盖矩形通孔，按 PCB 坐标指定中心及宽高，毫米'),
};

const geometry = z.object({
  frame: z.object({
    lines: z.array(z.unknown()).length(0), arcs: z.array(z.unknown()).length(0),
    polylines: z.array(z.object({source: z.tuple([z.number(), z.number(), z.literal('L')]).rest(z.number())})).length(1),
  }),
  holes: z.array(z.object({x: z.number(), y: z.number(), hole: z.number()})),
});

export function registerEnclosureTools(server: McpServer, bridge: BridgeLink) {
  server.tool('pcb_create_enclosure',
    '按实际 PCB 板框生成可编辑上下盖，导出并复核 STEP、STL。全部尺寸为毫米，mil 需乘 0.0254。使用本机 CadQuery，安装方法见 docs/enclosure.md。',
    shape,
    async (parameters) => {
      const spec = parameters.board;
      if ('documentUuid' in spec) {
        const { frame, holes } = geometry.parse(await bridge.command('pcb_case_geometry', {
          documentUuid: spec.documentUuid,
        }));
        const [x, y, , ...coords] = frame.polylines[0].source;
        if (coords.length % 2 || coords.at(-2) !== x || coords.at(-1) !== y) {
          throw new Error('自动取板框需要一条闭合的直线多边形');
        }
        const mm = (v: number) => Number((v * 0.0254).toFixed(7));
        const points = [{x: mm(x), y: mm(y)}];
        for (let i = 0; i < coords.length - 2; i += 2) points.push({x: mm(coords[i]), y: mm(coords[i+1])});
        parameters.board = z.object({points: z.array(point).min(3).max(256)}).parse({points});
        const diameter = spec.mountingHole;
        if (diameter !== undefined) {
          if (parameters.posts.length) throw new Error('自动读取孔位时请省略手工柱位');
          parameters.posts = holes.filter(h => Math.abs(mm(h.hole) - diameter) <= 0.01)
            .map(h => ({ x: mm(h.x), y: mm(h.y), hole: mm(h.hole), diameter: spec.postDiameter }));
          if (!parameters.posts.length || parameters.posts.length > 64) throw new Error('匹配的安装孔数量须在 1 至 64 之间');
        }
      }
      const python = process.env.JLC_CAD_PYTHON ?? join(root, '.project', 'cad',
        process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
      const output = join(root, '.project', 'enclosures');
      await mkdir(output, { recursive: true });
      const cwd = await mkdtemp(join(output, 'case-'));
      await writeFile(join(cwd, 'parameters.json'), JSON.stringify(parameters, null, 2), { flag: 'wx' });
      const { stdout } = await run(python, ['-I', '-X', 'utf8', join(root, 'tools', 'enclosure.py')], {
        cwd, timeout: 120_000, windowsHide: true,
      });
      return { content: [{ type: 'text' as const, text: stdout.trim() }] };
    },
  );
}
