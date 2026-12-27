import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const python = process.env.JLC_CAD_PYTHON ?? resolve('.project/cad', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const region = (min, max) => ({min, max});
const material = {youngMPa: 1600, poisson: .36, densityKgM3: 1070, meshMm: 1.5};

test('通过实际 MCP 创建外壳并核对几何、薄板和实体响应', {
  skip: existsSync(python) ? false : '安装 tools/mechanical-requirements.txt 后运行',
}, async t => {
  const client = new Client({name:'mechanical-test', version:'1'});
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [resolve('dist/index.js')],
    env: {...process.env, JLC_BRIDGE_PORT:'18963', JLC_CAD_PYTHON:python},
  }));
  t.after(() => client.close());
  const call = async (name, args) => {
    const r = await client.callTool({name, arguments:args}, undefined, {timeout:200000});
    assert.ok(!r.isError, r.content[0].text);
    return JSON.parse(r.content[0].text);
  };
  assert.ok((await call('mech_status', {})).versions.gmsh);
  const dir = (await call('pcb_create_enclosure', {board:{width:30,height:15},above:5,below:3})).directory;
  const file = join(dir,'lid.step');
  const cad = await call('mech_inspect',{file,preview:true,densityKgM3:1070});
  assert.ok(existsSync(cad.preview));
  assert.ok(Math.abs(cad.volumeMm3-1400)<.01);
  const mesh = await call('mech_inspect',{file:join(dir,'lid.stl')});
  assert.ok(Math.abs(mesh.volumeMm3-cad.volumeMm3)<.01);
  const path = await call('mech_clearance',{file:join(dir,'base.step'),other:file,
    offset:[0,0,1],travel:[0,0,-2],samples:3});
  assert.equal(path.passed,false);
  assert.ok(Math.abs(path.samples[0].gapMm-1)<1e-5 && path.samples[2].overlapMm3>0);
  const fixed = region([-3,-3,4],[-1,18,8]);
  const end = region([31,-3,4],[33,18,8]);
  const loaded = {file,...material,supports:[fixed],forces:[{region:end,newtons:[0,0,-1]}],
    masses:[{region:end,grams:2}],sweep:{fromHz:1,toHz:500,damping:.03,accelerationG:[0,0,1],probe:end}};
  for (const model of ['solid','plate']) {
    const r = await call('mech_simulate',{...loaded,model});
    assert.ok(Math.abs(r.massG-3.498)<.001);
    // 长约 33 mm、宽 20 mm、厚 2 mm 的悬臂，端部 1 N 的梁理论挠度约 0.56 mm。
    assert.ok(Math.abs(r.maxDisplacementMm-.56)<.14, JSON.stringify(r));
    assert.ok(r.peakRelativeMm>0 && r.frequenciesHz[0]>0);
    assert.equal(JSON.parse(readFileSync(join(r.directory,'result.json'))).model,model);
  }
  const snap = await call('mech_snap',{file,...material,supports:[fixed],hooks:[{region:end,direction:[0,1]}],
    forces:[{region:end,newtons:[0,1,0]}],sweep:{...loaded.sweep,accelerationG:[0,5,0]},
    travelMm:.3,engagementMm:.201,allowanceMm:.2});
  assert.ok(snap.pushPerHookN>0 && snap.peakStrainPct>0);
  assert.ok(snap.staticTipMm>0 && snap.peakRelativeMm>0);
  assert.ok(Math.abs(snap.remainingMm-(.001-snap.staticTipMm-snap.peakRelativeMm))<1e-9);
  assert.equal(snap.positiveMargin,false);
  const free = await call('mech_simulate',{file,...material,model:'plate'});
  assert.equal(free.frequenciesHz.length,8);
  assert.ok(free.frequenciesHz[0]>1);
  const invalid = await client.callTool({name:'mech_simulate',arguments:{...loaded,model:'plate',supports:[]}});
  assert.ok(invalid.isError);
  const dense = await client.callTool({name:'mech_simulate',arguments:{...loaded,model:'solid',meshMm:.3}});
  assert.ok(dense.isError && dense.content[0].text.includes('表面离散规模过大'));
});
