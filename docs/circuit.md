# 电路设计与仿真流程

## 从需求到测点

1. 确认工程、文档、版本和可恢复副本。把每个工况写成输入范围、负载、温度、持续时间、测点、通过条件、依据。分别列出上电、稳态、关断、异常与并发负载。记录哪些数字来自实测、手册保证值或假设。
2. 按电源路径计算峰值功耗、压降和热余量。检查反接、回灌、欠压、复位、驱动默认状态、接口电平和上拉。用 device_search、device_get、sch_get_bom 核对订货号、符号、封装方向、实际焊盘、模型端口和替代料。库存可用时用 inventory_bom 复核数量。
3. 原理图按电源、主控、通信、传感和执行机构分区。信号从左到右，电源在上，地在下，重复通道统一方向。留出位号、数值和排线通道。用 sch_get_pins 获取实际端点，比较两种直角路线与绕行路线，排除穿越符号、文字、其他引脚或重叠异网的方案。用 sch_connect_pins 的 via 指定折点。分支采用错开的 T 形连接。逐区回读 sch_get_wires 和 sch_trace_pin，核查交叉处、跨页标签、隐藏电源脚、未接引脚。用 sch_review_nets、sch_run_drc 和图面复核，再保存并仿真。
4. PCB 导入前检查变更范围。固定板边、孔位、接口、禁布区与装配方向。按回路摆放电源开关、去耦与保护器件。先处理大电流和高速回路、差分线、时钟、模拟采样，再处理普通信号。检查换层回流、参考平面、过孔能力、窄颈和焊接空间。重建覆铜，运行 pcb_verify_nets、pcb_run_drc、pcb_route_stats。检查未布线和丝印方向，重新仿真。
5. 检查生产文件与板厂规则，核对 BOM、贴片坐标、旋转、极性和测试点可达性。用 [机械工具](mechanical.md)核对装配、插拔、弹臂和扫频。样板按断电检查、分路限流、复位与下载、接口、负载和失效保护顺序验证。保留触发条件、原始波形和仪器信息。修改一个因素后重复对应工况，并复测相邻功能。

## 手焊与返修

从同板原理图或 PCB 调用 `pcb_verify_nets`。查看 `differences` 和 `unmappedReviewCount`，用 `view: "unmapped"` 分页查看未映射的焊盘。对独立接线焊盘和测试点，按图元编号核对用途、网络、接线面和标注。独立无网络非金属化孔需核对机械用途。

调整元件间距前，调用 `pcb_preview_batch_move` 查看锁定状态、起止位置和各焊盘已有连接。检查目标位置及板边后，将有效的 `expectedMoves`、`documentUuid` 与原清单传给 `pcb_batch_move`。已连接的元件用 `pcb_preview_relocation` 单独复核。执行后检查 `placements`、重建铺铜并核对网络。

手焊项目在选型时核对库存和焊接工具。满足电气、空间和回路要求时，优先选用便于夹持、焊点外露且方便返修的封装。核实封装单位、引脚间距、焊盘外伸、阻焊桥和通孔成品尺寸。方针按引脚最大对角线与最小成品孔径核对。检查大铜面吸热和焊盘附近过孔吸锡。底部焊点和散热焊盘需明确供热和检查方法。

按实际顺序检查烙铁、焊锡丝、镊子和吸锡带的操作空间。先安排低矮、容易被遮挡的器件，再评估安装高件、端子和排针的时机。检查翻板支撑、背面剪脚、塑料件受热、测试探针接触和单件拆换路径。

核对端子和排针的引出线时，在 `pcb_route_stats` 指定 PCB、单位及通用线宽门限，按设计要求在 `netWidths` 填写各网络的门限。检查 `checkedSegments` 和 `netsWithoutSegments`，用 `detail` 定位过窄线段。另查铜皮、圆弧、过孔和焊盘连接处的窄颈。

用 `pcb_get_pads` 核对孔型、偏移和孔壁金属化。用 `pcb_review_insertion` 逐组核对圆孔余量，单排按实物顺序给出连续脚号和针距。按有效脚长、成品板厚及允许伸出量填写 `projection`，核对最短焊脚能否穿出、最长焊脚是否碰壳。需要剪脚时预留剪钳空间。

双排及多排矩形插针按实物顺序填写 `grid.rows`，区分排内针距 `rowPitchMm` 和排间距 `grid.spacingMm`。用 `grid.orientation` 核对观察面与镜像脚序，单排和多排均可用 `rowDirection` 核对首排方向。输入依据独立安装图，另查首脚、键位和实际插接方向。

用 `pcb_review_solder_access` 按实际焊接面和工具尺寸检查焊盘周围的遮挡。同面焊接时填入器件本体范围 `body`，若 `bodyOverlap` 为 null，逐脚复核本体遮挡。另查焊盘露出面积、高度和夹具。详见[手焊插装检查](../README.md#手焊插装检查)。

对于无圆角且边缘与 PCB 坐标轴平行的矩形贴片焊盘，按实际烙铁头宽度和工艺要求设置 `widthMm`、`minContactMm`。逐方向检查 `contactMm`，结合端头尺寸和阻焊开窗核实可接触长度。

## 接线端子与排针

分别按装配、插线和返修状态给 `pcb_review_connector_access` 和 `pcb_review_solder_access` 填写 `occupiedZones`。按当前操作面标出配套插头、线束、固定柱和夹具，检查各区域或方向的 `blockedBy`。排查两个插头同时在位时的解锁和退线空间。

按外接对象、线径、电流、插拔频率和振动条件选择接口。可拆裸线评估螺钉或弹簧端子，常拆线束评估有防反插结构的连接器，调试和模块插接评估排针或排母。按原厂资料核实适用导线、端头、额定参数、配套线端、压接工具、排距与针脚尺寸。线端物料另列清单，直接焊线时预留固定位置并检查散股短接风险。

先确定进线面和紧固方向，再选直立或弯角封装。相邻插头同时在位、外壳安装后，检查线束弯曲、螺丝刀紧固、按压解锁和退线。对照插合面和翻板后的焊接面复核引脚顺序，双排排针检查奇偶编号、反插及错开一列的情况。保留接线后可读的标注。

按实际尺寸用 `pcb_review_connector_access` 分别检查各操作区域与邻件、安装孔的关系。用 `mech_clearance` 核对配合件直线运动的采样位置，另查线束弯曲和工具转动。缺少实物试装时明确标记未验证的操作。

## 库存优先选料

用 `inventory_search` 核对批次，按每板用量乘板数计算总需求。用 `inventory_devices` 筛选同料号合计数量充足的器件。例如查找至少 5 个 100 nF、耐压至少 16 V 的电容，可传入 `{"nominal":{"cls":"C","value":1e-7},"minVoltage":16,"minQuantity":5}`。标称值查询需要配置库存管家的 `corePath`。

已知封装时用 `footprint` 精确匹配，再按类别或型号查找未填写封装的现货。检查 `review`、`models` 和 `footprints`。把返回的 `rows[].devices[].device` 交给 `device_get`，复核料号、封装、符号和电气条件。需要补查时用 `device_search`，将 `quantity` 设为总需求。库存排序只覆盖当前页。

按连接器类别查询板端和线端物料时，检查 `uncodedPreview`，用 `inventory_search` 查全批次。缺少料号或器件绑定的现货单列待核实。相同针数仍需核对间距、触点类型、防反插结构和配合型号。

按 `nextOffset` 翻页。逐批核对 `conflictingBatches` 中的型号和封装，核实前不计入可用量。`footprintNameMatches` 只检查名称，按器件图纸复核封装尺寸、脚数和方向。

### 核对整单用料

用 `sch_get_bom` 核实装配范围和不装件。调用 `inventory_bom` 时把 `boards` 设为生产板数。整单核对原料号可取件数、待核对候选件数和未覆盖件数，三者合计应等于 `required`。用 `view: "picking"` 按库位和位号取料，候选单独复核。用 `view: "uncovered"` 区分原料号数量不足和库存记录待查。库存工具只读，不预留也不扣减数量。

在 `extras` 填写板上 BOM 以外的线束、插头和备件，按用途分别填写每板用量 `perBoard` 和整批固定数量 `quantity`。有料号时用 `part`，无料号时用完整型号 `uncodedMpn`。用 `view: "extras"` 复核板上需求分配后的可用批次、待核实数量和缺口。缺少封装或料号时另查实物尺寸和配合关系。

装配时用 `view: "designators"` 按位号查找批次，检查 `stockConflicts`。遇到料号相同、规格冲突的记录，对照工程参数、原厂资料和实物标签查明原因。复核前保留为待确认项。

翻页时把相同工具首次返回的 `revision` 传入 `expectedRevision`，按 `nextOffset` 继续。切换备料视图时沿用版本，将 `offset` 设为 0。结果变化后从第一页重新核对。

## 丝印排版与验收

接线时能看清电源电压、接口用途和逐脚顺序，装配时能识别位号、首脚、正负极和阴极，调试时能找到测试点、指示灯与开关。板名和版本集中保留一次。重复参数、长型号、采购编号转入装配图或 BOM，保留跳线配置和检修所需的值。接口按实际插接方向标注，成组引脚共用标题。优先水平或竖直阅读，底面以翻板后的方向核对。

逐脚标注使用 `pcb_review_pin_labels`。从原理图和接口定义确认 `padNumber`、`text` 和 `expectedNet`，按实际装配面指定 `layer`，根据引脚间距和标注位置设定 `maxDistance`（mil）。逐项复核 `reasons` 与 `nearby`，检查 `uncheckedPads` 中是否有漏标引脚。共用标题、引线和封装内的方向图形另行查看。

对独立接线焊盘与测试点，调用 `pcb_review_wire_labels`，将未映射焊盘的 `primitiveId` 作为 `padId`，逐项提供 `text`、`expectedNet`。两种标注检查的 `otherNearby` 会提示距离更近或相同的外部焊盘，需核实文字指向。

按实际观察面复用接线检查的 `occupiedZones`（毫米），分别核对焊好接口、插好线束两种状态的 `matches[].blockedBy`。调整标注后再查逐脚对应关系、焊盘间距和文字冲突。

精简前把板名、版本、电压、配置和操作提示等必须保留的文字列入 `requiredTexts`，指定完整文字、装配面和期望次数。精简前后用同一份清单调用 `pcb_review_silkscreen`，检查每项的 `actual`、`matches` 和 `reasons`。多个接口都需要的电源或接地标记应按实际用途保留。

核对目标 PCB 和工艺要求，将同一个 `padClearance`（mil）传给丝印检查与移动工具。用 `pcb_review_silkscreen` 检查位号完整性、重复文字和可精简参数，按工程要求传入 `minFontSize`、`minLineWidth`。再用 `pcb_get_silkscreens` 开启 `includeConflicts` 定位问题。

指定 `documentUuid`，根据装配视角选择 `allowedRotations`，按器件间距限制 `maxRadius`，用 `pcb_preview_silkscreen` 预览。逐项核对建议外框与所属器件、相邻引脚和板边的关系。确认可以修改且建议位置无歧义后，沿用预览参数，将返回的 `moves` 原样传入 `pcb_auto_silkscreen` 的 `expectedMoves`。方案变化时重新预览，中途停止时先重新读取画布。核对所属引脚后再用 `pcb_move_silkscreen` 调整单条标注。空间不足时预留标注区域或用短引线，保持字高和笔画符合工艺要求。锁定项仍冲突时保留锁定并记录位置。

复查 `unresolved`、全板文字外框与 DRC。制造前逐面叠看丝印、阻焊开窗、焊盘和板框，检查封装线、极性图形和标志，确保没有覆盖焊盘、开窗或跨过槽孔。再单独查看丝印层，检查裁切和可读性，确认装配后关键提示可见。仅有文字检查结果时，图形丝印和制造层仍待核验。

制造层检查使用 `pcb_review_gerber`。指定 `documentUuid`，沿用相同的 `padClearance`，按工艺设置板边间距 `edgeClearance` 和贯穿钻孔间距 `drillClearance`（均为 mil）。若尚无间距要求，传入 0 筛查接触、覆盖和越界，工艺间距仍待确认。查看 `unchecked` 和两面的 `reviewRequired`，核对闭合内切口、金属化孔和非金属化安装孔。按输出的毫米坐标在 Gerber 查看器中检查问题区域，确认空层、孔层和孔数符合设计预期，再与最终提交生产的文件逐面比对。工具安装与结果说明见[制造文件核对](../README.md#核对制造文件)。

按板厂资料填写 `maskBridge`（mil），逐面复核独立开窗最近间距与 `sharedOpenings` 指出的共用开窗。未知门限时可传入 0 读取最近距离，保留工艺待确认项。手焊密脚器件和端子时特别检查相邻引脚之间的阻焊桥，连续铜区上的多个焊盘另查。

## 采集与比较

安装依赖并运行 npm run build，重启 MCP 服务。服务通过 [EEcircuit Engine](https://github.com/eelab-dev/EEcircuit-engine) 在本机独立线程执行 [ngspice](https://ngspice.sourceforge.io/docs.html)。无需另外启动仿真软件。仅使用结构化输入。

- 在目标原理图调用 `circuit_prepare`，例如 `{"filter":["R4","R5","C6"]}`。离线可传 netlist，值为 JLCEDA JSON 原文。filter 只影响返回列表，默认显示前 80 个器件。automatic 列出可识别的双端 R、L、C，needsModel 列出其余器件。核对单位、标称值及装配状态。
- PCB 阶段在对应原理图传 pcbUuid，或直接在 PCB 调用。工具会切换图页并停留在 PCB。按位号和脚号核对网络，发现差异就停止。完整数据见返回目录的 snapshot.json。检查对应板和图页覆盖，采集时保持文档不变。
- `circuit_compare` 的 before 和 after 填两次 snapshotId。按位号和引脚比较，改名也会列出。splits 和 merges 只统计两次都有网络的同一引脚，新增、删除、悬空变化另查 pins。重编号后需先核实身份。该工具不比较布线几何。
- 同一进程保留最近 12 个快照。工程修改和服务重启后重新采集。快照固定，仿真期间不会读取变动。目录位于服务根目录 .project/circuits，包含完整工程网表，按项目保密要求管理。

## 运行 circuit_simulate

以 100 kΩ、10 kΩ 和 100 nF 的分压滤波为例。替换 snapshotId、位号和网络名。4.35 V 是此例的分析条件。

```json
{
  "snapshotId": "填入实际快照编号",
  "ground": "GND",
  "include": ["R4", "R5", "C6"],
  "extra": [{"id":"supply","nodes":["VBAT","GND"],"model":{"kind":"V","dc":4.35,"ac":1}}],
  "analysis": {"type":"op"},
  "probes": [{"node":"VBAT-T","min":0.39,"max":0.40},{"current":"supply"}]
}
```

工作点应约为 4.35/11 V，时间常数约 0.909 ms。窗口仅演示判断语法。更换 analysis 后按实际工况调整阈值。

- 直流扫描用 `{"type":"dc","source":"supply","start":3,"stop":4.35,"points":28}`。
- 线性扫频用 `{"type":"ac","startHz":1,"stopHz":349.14,"points":101}`，激励 ac 为 1 V 时检查中点约 175 Hz 处的幅值和相位。
- 瞬态用 `{"type":"tran","step":0.00001,"stop":0.006}`，电源模型替换为 `{"kind":"V","dc":0,"pulse":{"low":0,"high":4.35,"delay":1e-8,"rise":1e-9,"fall":1e-9,"width":0.01,"period":0.02}}`。dc 与 low 保持一致。步长同时作为最大步长，细化后检查结果稳定性。每次最多 50000 个指定步长，每个脉冲源最多 2000 周期。服务每次运行一个仿真，限时 15 秒。
- 检查 3.3 V 总线的上升时间时，测点可写 `{"node":"SDA","rise":{"low":0.99,"high":2.31,"maxSeconds":3e-7}}`。取首个完整上升沿，按采样点线性插值。min/max 检查所有采样值，交流使用幅值。电压源电流以流入正端为正。未指定限值时不返回 withinLimits。原始结果与输入分别保存在 result.json、params.json 和 circuit.cir。

## 模型与范围

至少选择一个工程器件。include 使用标称值，mapped 指定模型和引脚顺序，例如 `{"ref":"R4","pins":["1","2"],"model":{"kind":"R","value":101000},"reason":"100 kΩ 正偏差 1%"}`。同一位号只选一次。extra 按 nodes 添加电源、负载和等效器件，辅助节点使用 @ 前缀。检查 omitted 及所有被截断支路的负载。温度 temperatureC 默认 27 ℃，温度设置不能补齐缺少的温度系数。

| kind | 参数和端口 |
|---|---|
| R、L、C | value，单位 Ω、H、F。按实际单位填写数字 |
| V、I | dc，可选 ac、pulse，单位 V、A、s，正端在前 |
| D | is、n、rs，阳极、阴极 |
| NPN、PNP | is、bf，集电极、基极、发射极 |
| NMOS、PMOS | 一级模型 vto、kp、w、l，单位 V、A/V²、m、m。漏、栅、源、衬底，确认内部连接后可复用源极脚 |

分立器件为基础模型。转换器控制、固件、传感器内部行为、电机换向和电池动态需要另外建立有依据的模型或实测。当前接口不加载厂商子电路文件。保存模型出处和参数范围。分别复算容差、供电和负载边界。

PCB 快照可增加 `"copper":{"nets":["VBAT-T"],"thicknessUm":35}`，测点改为 `{"node":"U5.14"}`。35 µm 为示例假设。每段按电阻率乘以长度再除以截面积计算，默认电阻率 1.724×10⁻⁸ Ω·m。指定网络用位号.脚号连接。仅适合端点连续、同层、焊盘中心与唯一端点相距不超过 0.1 mil 的直线网络。检查铺铜、过孔、弧线、外部支路与中段相交，存在这些路径时另做提取。参考地理想，无法据此判断整条电源回路压降、温升、串扰或电磁兼容性。
