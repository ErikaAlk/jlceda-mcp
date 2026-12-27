import { z } from 'zod';
import type { Snapshot } from './circuit-input.js';

const number=z.number().finite().min(-1e15).max(1e15);
const positive=number.positive();
const name=z.string().trim().min(1).max(256);
const pinList=z.array(name).min(2).max(4);
const passive=z.object({kind:z.enum(['R','L','C']),value:positive}).strict();
const device=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('D'),is:positive,n:positive,rs:number.nonnegative()}).strict(),
  z.object({kind:z.enum(['NPN','PNP']),is:positive,bf:positive}).strict(),
  z.object({kind:z.enum(['NMOS','PMOS']),vto:number,kp:positive,w:positive,l:positive}).strict(),
]);
const source=z.object({kind:z.enum(['V','I']),dc:number,ac:positive.optional(),
  pulse:z.object({low:number,high:number,delay:number.nonnegative(),rise:positive,fall:positive,
    width:positive,period:positive}).strict().optional()}).strict();
const model=z.union([passive,device,source]);
const analysis=z.discriminatedUnion('type',[
  z.object({type:z.literal('op')}).strict(),
  z.object({type:z.literal('dc'),source:name,start:number,stop:number,points:z.number().int().min(2).max(10001)}).strict(),
  z.object({type:z.literal('ac'),startHz:positive,stopHz:positive,points:z.number().int().min(2).max(10001)}).strict(),
  z.object({type:z.literal('tran'),stop:positive,step:positive}).strict(),
]);
export const runSchema=z.object({
  snapshotId:z.string().uuid(), ground:name.default('GND'),
  include:z.array(name).max(1000).default([]).describe('按工程标称值导入的 R、L、C 位号'),
  mapped:z.array(z.object({ref:name,pins:pinList,model,reason:name}).strict()).max(500).default([])
    .describe('按模型端口顺序给出原理图引脚号和建模依据'),
  extra:z.array(z.object({id:name,nodes:pinList,model}).strict()).max(200).default([])
    .describe('外部电源、负载和等效元件。端点填原网名、铜线网络上的位号.脚号或 @辅助节点'),
  copper:z.object({nets:z.array(name).min(1).max(16),thicknessUm:positive,
    resistivity:positive.default(1.724e-8)}).strict().optional().describe('从 PCB 同层直线段生成电阻网络，指定铜厚和电阻率 Ω·m'),
  analysis, temperatureC:number.min(-100).max(200).default(27),
  probes:z.array(z.object({node:name.optional(),current:name.optional(),min:number.optional(),max:number.optional(),
    rise:z.object({low:number,high:number,maxSeconds:positive}).strict().optional()
      .describe('瞬态首个完整上升沿的两个绝对阈值及时间上限')} ).strict())
    .min(1).max(24).describe('每项指定 node 或电压源 current，min/max 检查整条曲线，AC 使用幅值'),
});
export type Run = z.infer<typeof runSchema>;

export function compile(snapshot:Snapshot,p:Run) {
  const parts=new Map(snapshot.parts.map(a=>[a.ref,a]));
  const nets=new Set(snapshot.parts.flatMap(a=>a.pins.map(pin=>pin.net).filter(Boolean)));
  if(!nets.has(p.ground)) throw new Error('找不到参考地网络');
  const selected=new Set([...p.include,...p.mapped.map(a=>a.ref)]);
  if(!selected.size || selected.size!==p.include.length+p.mapped.length) throw new Error('请选择至少一个工程器件且位号不能重复');
  const codes=new Map<string,string>([[p.ground,'0']]);
  const aliases=new Map<string,string>();
  const lines=['JLC MCP simulation', '.temp '+p.temperatureC];
  const copperReports=[];
  const copper=new Set(p.copper?.nets);
  const intern=(key:string)=>{
    if(!codes.has(key)) codes.set(key,'n'+codes.size);
    return codes.get(key)!;
  };
  const copperNodes=new Set<string>();
  const usedCopper=new Set<string>();
  if(p.copper){
    if(!snapshot.pcb || copper.has(p.ground) || copper.size!==p.copper.nets.length)
      throw new Error('需要已核对的 PCB 快照和不重复的非参考地网络');
    let serial=0;
    for(const net of copper){
      const tracks=snapshot.pcb.tracks.filter(t=>t.net===net);
      const pads=snapshot.pcb.pads.filter(a=>a.net===net);
      if(!tracks.length || pads.length<2 || tracks.some(t=>t.layer!==tracks[0].layer || !(t.width>0)) ||
        pads.some(a=>a.layer!==tracks[0].layer)) throw new Error(net+' 需要同层、正线宽、至少两个焊盘的走线');
      const points:{x:number;y:number;id:string;links:Set<string>}[]=[];
      function endpoint(x:number,y:number) {
        const nearest=points.find(a=>Math.hypot(a.x-x,a.y-y)<1e-5);
        if(nearest) return nearest;
        const pt={x,y,id:'t'+copperNodes.size,links:new Set<string>()};
        points.push(pt);
        copperNodes.add(pt.id);
        return pt;
      }
      let lengthMm=0;
      for(const t of tracks){
        const a=endpoint(t.startX,t.startY), b=endpoint(t.endX,t.endY);
        if(a===b || a.links.has(b.id) || ++serial>2000) throw new Error('走线重复、长度为零或超过 2000 段');
        a.links.add(b.id); b.links.add(a.id);
        const mil=Math.hypot(a.x-b.x,a.y-b.y);
        lengthMm+=mil*.0254;
        const ohms=p.copper.resistivity*mil/(t.width*p.copper.thicknessUm*1e-6);
        if(!Number.isFinite(ohms) || ohms<=0) throw new Error('铜线电阻无效');
        lines.push('Rtrace'+serial+' '+a.id+' '+b.id+' '+ohms);
      }
      const reached=new Set([points[0].id]);
      const graph=new Map(points.map(pt=>[pt.id,pt.links]));
      for(const id of reached) for(const other of graph.get(id)!) reached.add(other);
      if(reached.size!==points.length) throw new Error(net+' 存在端点不连通的线段，不能推断过孔或铺铜');
      for(const a of pads){
        const key=a.designator+'.'+a.padNumber;
        const matches=points.filter(pt=>Math.hypot(pt.x-a.x,pt.y-a.y)<=.1);
        if(matches.length!==1 || aliases.has(key) || nets.has(key)) throw new Error(key+' 焊盘中心 0.1 mil 范围内需要唯一端点及唯一引脚');
        aliases.set(key,matches[0].id);
      }
      copperReports.push({net,lengthMm,segments:tracks.length,layer:tracks[0].layer});
    }
  }
  function node(key:string) {
    if(aliases.has(key)) return aliases.get(key)!;
    if(copper.has(key)) throw new Error(key+' 已分段，请用位号.脚号选择端点');
    if(!nets.has(key) && !key.startsWith('@')) throw new Error('找不到网络 '+key);
    return intern(key);
  }
  const ids=new Map<string,string>();
  const connected=new Set<string>();
  const applied=[];
  function emit(id:string,nodes:string[],m:z.infer<typeof model>){
    if(ids.has(id)) throw new Error('重复元件标识 '+id);
    const index=ids.size+1;
    const count={R:2,L:2,C:2,V:2,I:2,D:2,NMOS:4,PMOS:4,NPN:3,PNP:3}[m.kind];
    if(nodes.length!==count || nodes[0]===nodes[1] && count===2) throw new Error(id+' 模型端口不匹配或两端短接');
    const prefix=m.kind.endsWith('MOS')?'M':m.kind==='NPN'||m.kind==='PNP'?'Q':m.kind;
    const code=prefix.toLowerCase()+index;
    ids.set(id,code);
    nodes.forEach(n=>connected.add(n));
    const card=code+' '+nodes.join(' ')+' ';
    const tag='model'+index;
    if('value' in m) lines.push(card+m.value);
    else if('dc' in m){
      const q=m.pulse;
      if(q && q.rise+q.width+q.fall>q.period) throw new Error('脉冲宽度与边沿超过周期');
      if(q && p.analysis.type==='tran' && (q.low!==m.dc || p.analysis.stop/q.period>2000 ||
        Math.min(q.width,q.rise,q.fall)<p.analysis.stop*1e-12))
        throw new Error('脉冲初值需与直流值一致，每次最多 2000 周期，边沿和宽度不得小于仿真时长的万亿分之一');
      lines.push(card+'DC '+m.dc+(m.ac?' AC '+m.ac:'')+
        (q?' PULSE('+[q.low,q.high,q.delay,q.rise,q.fall,q.width,q.period].join(' ')+')':''));
    }else{
      lines.push(card+tag+('w' in m?' W='+m.w+' L='+m.l:''));
      const params='n' in m?'IS='+m.is+' N='+m.n+' RS='+m.rs:
        'bf' in m?'IS='+m.is+' BF='+m.bf:'LEVEL=1 VTO='+m.vto+' KP='+m.kp;
      lines.push('.model '+tag+' '+m.kind+'('+params+')');
    }
  }
  for(const ref of selected){
    const part=parts.get(ref);
    if(!part) throw new Error('未知位号 '+ref);
    const mapped=p.mapped.find(a=>a.ref===ref);
    if(!mapped && !part.auto) throw new Error(ref+' 需要明确模型、引脚顺序和依据');
    const pins=mapped?.pins ?? part.pins.map(a=>a.number);
    const modelUsed=mapped?.model ?? passive.parse(part.auto);
    if(new Set(pins).size!==pins.length && !(modelUsed.kind.endsWith('MOS') && pins[2]===pins[3] && new Set(pins).size===3))
      throw new Error(ref+' 引脚号重复');
    const nodes=pins.map(number=>{
      const hits=part.pins.filter(pin=>pin.number===number);
      if(hits.length!==1 || !hits[0].net || !number) throw new Error(ref+'.'+number+' 引脚缺失、重复或悬空');
      const net=hits[0].net;
      if(copper.has(net)) usedCopper.add(net);
      return node(copper.has(net)?ref+'.'+number:net);
    });
    emit(ref,nodes,modelUsed);
    applied.push({ref,pins,model:modelUsed,reason:mapped?.reason ?? part.label});
  }
  if(usedCopper.size!==copper.size) throw new Error('选定的工程器件未使用全部指定铜线网络');
  for(const x of p.extra){
    if(parts.has(x.id)) throw new Error('外部元件不能复用工程位号 '+x.id);
    emit(x.id,x.nodes.map(node),x.model);
  }
  if(!connected.has('0')) throw new Error('选定电路缺少参考地');
  const a=p.analysis;
  if(a.type==='dc'){
    const code=ids.get(a.source);
    if(!code || !/^[vi]/.test(code) || a.start===a.stop) throw new Error('直流扫描需要独立源和不同的起止值');
    lines.push('.dc '+[code,a.start,a.stop,(a.stop-a.start)/(a.points-1)].join(' '));
  }else if(a.type==='ac'){
    if(a.stopHz<=a.startHz || !lines.some(l=>l.includes(' AC '))) throw new Error('交流分析需要非零交流激励和递增频率');
    lines.push('.ac lin '+[a.points,a.startHz,a.stopHz].join(' '));
  }else if(a.type==='tran'){
    if(a.stop/a.step>50000 || a.stop<a.step) throw new Error('瞬态预计步数须在 1 到 50000 之间');
    lines.push('.tran '+[a.step,a.stop,0,a.step].join(' '));
  }else lines.push('.op');
  const probes=p.probes.map(q=>{
    if(q.rise && (a.type!=='tran' || q.rise.low>=q.rise.high)) throw new Error('上升时间需要瞬态分析和递增的两个阈值');
    if(!!q.current===!!q.node || (q.min!==undefined && q.max!==undefined && q.max<q.min))
      throw new Error('请选择一个电压节点或电压源电流，并核对上下限');
    if(q.current){
      const id=ids.get(q.current);
      if(!id?.startsWith('v')) throw new Error('支路电流需要电压源标识');
      return 'i('+id+')';
    }
    const key=node(q.node!);
    if(key==='0' || !(connected.has(key) || copperNodes.has(key))) throw new Error('测点未接入电路或为参考地');
    return 'v('+key+')';
  });
  lines.push('.save '+[...new Set(probes)].join(' '),'.end','');
  return {deck:lines.join('\n'),probes,applied,copperReports,
    omitted:snapshot.parts.filter(part=>!selected.has(part.ref)).map(a=>a.ref),
    nodes:Object.fromEntries([...codes,...aliases]),elements:Object.fromEntries(ids)};
}
