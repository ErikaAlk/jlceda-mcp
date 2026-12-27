import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

// RC 分压低通，解析解为 1 / (2 + jωRC)。
function filter(ground) {
  function part(Designator,Value,a,b){
    return {props:{Designator,Value},pinInfoMap:{a:{number:'1',net:a},b:{number:'2',net:b}}};
  }
  return JSON.stringify({components:{
    a:part('R1','1kΩ','IN','OUT'), b:part('R2','1K','OUT','GND'),
    c:part('C1','1uF','OUT',ground),d:part('C2','104','IN','GND'),
  }});
}

test('通过 MCP 核对网络变动和 ngspice 波形',async t=>{
  const client=new Client({name:'rc',version:'1'});
  await client.connect(new StdioClientTransport({command:process.execPath,
    args:[fileURLToPath(new URL('../dist/index.js',import.meta.url))],env:{...process.env,JLC_BRIDGE_PORT:'18975'}}));
  t.after(()=>client.close());
  const call=async(name,args)=>{
    const r=await client.callTool({name,arguments:args});
    if(r.isError) throw new Error(r.content[0].text);
    return JSON.parse(r.content[0].text);
  };
  const {snapshotId,needsModel}=await call('circuit_prepare',{netlist:filter('GND')});
  assert.deepEqual(needsModel,['C2']);
  const second=await call('circuit_prepare',{netlist:filter('IN')});
  const diff=await call('circuit_compare',{before:snapshotId,after:second.snapshotId});
  assert.deepEqual(diff.pins,[{key:'C1.2',before:'GND',after:'IN'}]);
  assert.equal(diff.splits[0].net,'GND');
  assert.equal(diff.merges[0].net,'IN');
  const source=model=>[{id:'vin',nodes:['IN','GND'],model:{kind:'V',...model}}];
  const run=(analysis,params={})=>call('circuit_simulate',{snapshotId,analysis,include:['R1','R2','C1'],
    extra:source({dc:5,ac:1}),probes:[{node:'OUT',min:2,max:3},{current:'vin'}],...params});
  const op=await run({type:'op'});
  assert.equal(op.measurements[0].withinLimits,true);
  assert.equal(op.measurements[1].first.value,-.0025);
  assert.equal(JSON.parse(await readFile(join(op.directory,'result.json'),'utf8')).result.numPoints,1);
  const dc=await run({type:'dc',source:'vin',start:5,stop:0,points:6});
  assert.equal(dc.measurements[0].withinLimits,false);
  assert.equal(dc.measurements[0].last.value,0);
  const ac=await run({type:'ac',startHz:1,stopHz:2000/Math.PI-1,points:3});
  assert.ok(Math.abs(ac.measurements[0].middle.phaseDeg+45)<1e-6);
  const tr=await run({type:'tran',step:1e-6,stop:.002},{
    extra:source({dc:0,pulse:{low:0,high:5,delay:1e-6,rise:1e-8,fall:1e-8,width:.003,period:.005}}),
    probes:[{node:'OUT',rise:{low:.75,high:1.75,maxSeconds:.0004}}]});
  assert.ok(Math.abs(tr.measurements[0].riseSeconds-.0005*Math.log(7/3))<1e-8);
  assert.equal(tr.measurements[0].withinLimits,false);
  await assert.rejects(run({type:'op'},{include:['C2']}),/明确模型/);
  await assert.rejects(run({type:'op'},{copper:{nets:['OUT'],thicknessUm:35}}),/PCB/);
  await assert.rejects(run({type:'op'},{probes:[{node:'unknown'}]}),/找不到网络/);
});
