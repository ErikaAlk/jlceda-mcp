import { z } from 'zod';
import type { BridgeLink } from './link.js';
import { readDesign, comparePins } from './tools/analysis.js';

const text = z.union([z.string(),z.number()]).nullish().transform(v=>String(v??'').trim());
const n = z.number().finite();
const padData = z.object({totalPads:n, pads:z.array(z.object({
  designator:text, padNumber:text, net:text, layer:n, x:n, y:n,
}))});
const trackData = z.object({count:n, tracks:z.array(z.object({
  net:z.string(), layer:n, width:n, startX:n, startY:n, endX:n, endY:n,
}))});
const context = z.object({projectUuid:z.string().min(1),document:z.object({uuid:z.string(),documentType:n}),
  boards:z.array(z.object({pcb:z.object({uuid:z.string()}).nullish(),
    schematic:z.object({page:z.array(z.object({uuid:z.string()}))}).nullish()}))});

export const prepare = {
  netlist: z.string().min(1).max(16000000).optional().describe('可选的离线 JLCEDA 原始 JSON。留空读取当前文档'),
  pcbUuid: z.string().min(1).optional().describe('从原理图进入同板 PCB 时提供。当前为 PCB 时自动核对'),
  filter: z.array(z.string().min(1)).max(200).optional().describe('仅过滤展示的位号，快照仍保存全板'),
};

function passive(ref:string, label:string) {
  const kind = /^([RCL])\d+$/i.exec(ref)?.[1].toUpperCase();
  if (!kind) return;
  // 仅采信带明确前缀的单个标称值。大写 M 表示兆，m 表示毫。
  const m = /^(\d+(?:\.\d+)?|\.\d+)\s*(meg|[pPnNuUµμmkKMG]?)(Ω|ohms?|[FfHhRr])?(?:\s+±?\d+(?:\.\d+)?%)?$/.exec(label);
  if (!m || (m[3] && !({R:/^(Ω|ohms?|r)$/i,C:/^f$/i,L:/^h$/i}[kind]!.test(m[3])))) return;
  if(kind!=='R' && !m[2] && !m[3]) return;
  const factor:Record<string,number> = {'':1,p:1e-12,n:1e-9,u:1e-6,µ:1e-6,μ:1e-6,m:1e-3,k:1e3,meg:1e6,g:1e9};
  const value=Number(m[1])*(m[2]==='M'?1e6:factor[m[2].toLowerCase()]);
  if (value>0 && Number.isFinite(value)) return {kind,value};
}

export async function capture(bridge:BridgeLink, spec:{netlist?:string;pcbUuid?:string}) {
  if (spec.netlist && spec.pcbUuid) throw new Error('离线网表不能与在线 PCB 混用');
  const current=async()=>context.parse(await bridge.command('design_context'));
  const start=spec.netlist ? undefined : await current();
  const pcbUuid=spec.pcbUuid ?? start?.boards.find(b=>b.pcb?.uuid===start.document.uuid)?.pcb?.uuid;
  const board=start?.boards.find(b=>pcbUuid ? b.pcb?.uuid===pcbUuid : b.schematic?.page.some(p=>p.uuid===start.document.uuid));
  const page=board?.schematic?.page.find(p=>p.uuid===start?.document.uuid)?.uuid ?? board?.schematic?.page[0]?.uuid;
  const check=async(uuid:string)=>{
    const now=await current();
    if(now.projectUuid!==start!.projectUuid || now.document.uuid!==uuid) throw new Error('工程或文档已切换，请重新读取');
  };
  if(start){
    if(!page || !(start.document.uuid===page || start.document.uuid===pcbUuid)) throw new Error('请打开目标板的原理图或 PCB');
    if(start.document.uuid!==page) await bridge.command('open_document',{uuid:page});
    await check(page);
  }
  const design=await readDesign(bridge,spec.netlist);
  if(start) await check(page!);
  let pcb;
  if(pcbUuid){
    await bridge.command('open_document',{uuid:pcbUuid});
    await check(pcbUuid);
    const {pads,totalPads}=padData.parse(await bridge.command('get_pads',{limit:Number.MAX_SAFE_INTEGER}));
    const {tracks,count}=trackData.parse(await bridge.command('get_tracks',{}));
    await check(pcbUuid);
    if(!pads.length || pads.length!==totalPads || count!==tracks.length) throw new Error('未获取完整焊盘或走线');
    const {issues,pins}=comparePins(design.parts,pads);
    if(issues.length) throw new Error('原理图与 PCB 的引脚网络不一致，请运行 pcb_verify_nets：'+JSON.stringify(issues.slice(0,4)));
    pcb={pcbUuid,pads,tracks,pins};
  }
  const parts=design.parts.map(({designator:ref,props,pins})=>{
    const label=props.Value || props.Name;
    const auto=pins.length===2 && !/^(no|false|0)$/i.test(props.Mounted) ? passive(ref,label) : undefined;
    return {ref,label,mpn:props['Manufacturer Part'],mounted:props.Mounted,pins,auto};
  });
  if(!parts.length || parts.some(p=>!p.ref) || new Set(parts.map(p=>p.ref)).size!==parts.length)
    throw new Error('需要非空网表和唯一位号，请先核对编号及多单元元件');
  return {projectUuid:start?.projectUuid,page,pcb,parts};
}

export type Snapshot = Awaited<ReturnType<typeof capture>>;
