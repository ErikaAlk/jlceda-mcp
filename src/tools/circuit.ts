import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ResultType } from 'eecircuit-engine';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { BridgeLink } from '../link.js';
import { capture, prepare, type Snapshot } from '../circuit-input.js';
import { compile, runSchema, type Run } from '../circuit.js';

const root=fileURLToPath(new URL('../../.project/circuits/',import.meta.url));
const json=(data:unknown)=>({content:[{type:'text' as const,text:JSON.stringify(data)}]});

async function solve(deck:string){
  const worker=new Worker(new URL('../spice-worker.js',import.meta.url),{
    workerData:deck,stdout:true,stderr:true,resourceLimits:{maxOldGenerationSizeMb:256},
  });
  worker.stdout.resume();
  worker.stderr.resume();
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<{result:ResultType;info:string}>((resolve,reject)=>{
      timer=setTimeout(()=>reject(new Error('电路仿真超过 15 秒')),15000);
      worker.once('message',resolve);
      worker.once('error',reject);
      worker.once('exit',code=>reject(new Error('仿真提前退出 '+code)));
    });
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}

function measure(p:Run,names:string[],result:ResultType){
  const a=p.analysis;
  const size=result.numPoints;
  if((a.type==='ac')!==(result.dataType==='complex') || (a.type==='op' && size!==1) ||
    ('points' in a && a.points!==size)) throw new Error('分析类型或采样数量不符');
  for(const v of result.data){
    if(v.values.length!==size || v.values.some(x=>typeof x==='number'?!Number.isFinite(x):
      !Number.isFinite(Math.hypot(x.real,x.img)))) throw new Error('波形缺失或数值无效');
  }
  const axis=a.type==='op'?[0]:result.data[0].values.map(x=>typeof x==='number'?x:x.real);
  if(a.type!=='op'){
    const start=a.type==='ac'?a.startHz:a.type==='dc'?a.start:0;
    const stop=a.type==='ac'?a.stopHz:a.stop;
    const tol=Math.abs(stop-start)*1e-7;
    if(Math.abs(axis[0]-start)>tol || Math.abs(axis[size-1]-stop)>tol ||
      axis.some((x,i)=>i>0 && (x-axis[i-1])*Math.sign(stop-start)<=0))
      throw new Error('扫描区间不完整或横轴顺序错误');
  }
  return names.map((name,i)=>{
    const v=result.data.find(d=>d.name===name);
    if(!v) throw new Error('缺少测点 '+name);
    const spec=p.probes[i];
    const values=v.values.map(x=>typeof x==='number'?x:Math.hypot(x.real,x.img));
    const min=values.reduce((x,y)=>Math.min(x,y)),max=values.reduce((x,y)=>Math.max(x,y));
    const sample=(index:number)=>{
      const x=v.values[index];
      return {axis:axis[index],value:values[index],phaseDeg:typeof x==='number'?undefined:Math.atan2(x.img,x.real)*180/Math.PI};
    };
    let riseSeconds:number|undefined;
    if(spec.rise){
      const {low,high}=spec.rise;
      let from:number|undefined;
      for(let j=1;j<size;j++){
        const prev=values[j-1],now=values[j];
        const crossing=(threshold:number)=>axis[j-1]+(threshold-prev)/(now-prev)*(axis[j]-axis[j-1]);
        if(now<=low) from=undefined;
        if(prev<=low && now>low) from=crossing(low);
        if(from!==undefined && prev<high && now>=high){
          riseSeconds=crossing(high)-from;
          break;
        }
      }
      if(riseSeconds===undefined) throw new Error('没有找到完整上升沿，请检查阈值和分析区间');
    }
    return {spec,name,min,max,riseSeconds,first:sample(0),middle:sample(Math.floor(size/2)),last:sample(size-1),
      withinLimits:spec.min===undefined && spec.max===undefined && !spec.rise?undefined:
        min>=(spec.min??-Infinity) && max<=(spec.max??Infinity) && (!spec.rise || riseSeconds!<=spec.rise.maxSeconds)};
  });
}

export function registerCircuitTools(server:McpServer,bridge:BridgeLink){
  const snapshots=new Map<string,Snapshot>();
  server.tool('circuit_prepare','读取原理图网表，可核对同板 PCB 引脚并保存走线。返回当前服务进程内可复用的快照。',prepare,
    async ({filter,...spec})=>bridge.withinSession(async()=>{
      const snapshot=await capture(bridge,spec);
      const snapshotId=randomUUID();
      const directory=join(root,snapshotId);
      await mkdir(directory,{recursive:true});
      await writeFile(join(directory,'snapshot.json'),JSON.stringify(snapshot));
      if(snapshots.size>=12) snapshots.delete(snapshots.keys().next().value!);
      snapshots.set(snapshotId,snapshot);
      const {parts,projectUuid,page,pcb}=snapshot;
      return json({snapshotId,directory,projectUuid,page,total:parts.length,
        pcb:pcb && {uuid:pcb.pcbUuid,pins:pcb.pins,tracks:pcb.tracks.length,pads:pcb.pads.length},
        automatic:parts.filter(a=>a.auto).map(a=>a.ref),needsModel:parts.filter(a=>!a.auto).map(a=>a.ref),
        parts:parts.filter(a=>!filter || filter.includes(a.ref)).slice(0,filter?200:80)});
    }));
  server.tool('circuit_compare','比较两次原理图快照，逐脚检查网络变化、合并和拆分，列出型号和标称变化。',{
    before:z.string().uuid(),after:z.string().uuid(),
  },async ({before,after})=>{
    const index=(id:string)=>{
      const s=snapshots.get(id);
      if(!s) throw new Error('快照不存在或已过期');
      const parts=new Map<string,string[]>(),pins=new Map<string,string>();
      for(const part of s.parts){
        parts.set(part.ref,[part.label,part.mpn,part.mounted]);
        for(const pin of part.pins){
          const key=part.ref+'.'+pin.number;
          if(!pin.number || pins.has(key)) throw new Error('引脚号缺失或重复 '+key);
          pins.set(key,pin.net);
        }
      }
      return {parts,pins};
    };
    const a=index(before),b=index(after);
    function diff<T>(left:Map<string,T>,right:Map<string,T>){
      return [...new Set([...left.keys(),...right.keys()])].filter(k=>JSON.stringify(left.get(k))!==JSON.stringify(right.get(k)))
        .map(key=>({key,before:left.get(key)??null,after:right.get(key)??null}));
    }
    function split(left:Map<string,string>,right:Map<string,string>){
      const groups=new Map<string,Set<string>>();
      for(const [key,net] of left){
        const dest=right.get(key);
        if(!net || !dest) continue;
        if(!groups.has(net)) groups.set(net,new Set());
        groups.get(net)!.add(dest);
      }
      return [...groups].filter(([,set])=>set.size>1).map(([net,set])=>({net,related:[...set]}));
    }
    return json({parts:diff(a.parts,b.parts),pins:diff(a.pins,b.pins),
      splits:split(a.pins,b.pins),merges:split(b.pins,a.pins)});
  });
  let busy=false;
  server.tool('circuit_simulate','在 circuit_prepare 快照上运行本地 ngspice 工作点、直流扫描、交流扫频或瞬态分析。仅检查显式选择的电路及测点。',runSchema.shape,
    async (input:Run)=>{
      if(busy) throw new Error('已有仿真正在执行');
      const p=runSchema.strict().parse(input);
      const snapshot=snapshots.get(p.snapshotId);
      if(!snapshot) throw new Error('快照不存在或已过期，请重新调用 circuit_prepare');
      const circuit=compile(snapshot,p);
      busy=true;
      try {
        const {result,info}=await solve(circuit.deck);
        const measurements=measure(p,circuit.probes,result);
        const directory=join(root,p.snapshotId,randomUUID());
        await mkdir(directory);
        await writeFile(join(directory,'circuit.cir'),circuit.deck);
        await writeFile(join(directory,'params.json'),JSON.stringify(p,null,2));
        await writeFile(join(directory,'result.json'),JSON.stringify({result,info,circuit,measurements}));
        return json({directory,points:result.numPoints,analysis:p.analysis,measurements,
          applied:circuit.applied,omitted:circuit.omitted,copper:circuit.copperReports,
          scope:'仅覆盖所列模型。铜线仅含指定直线段电阻，参考地理想，未计算过孔、铺铜、温升与高频寄生。'});
      } finally { busy=false; }
    });
}
