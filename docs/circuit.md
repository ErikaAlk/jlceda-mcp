# 电路设计与仿真流程

## 从需求到测点

1. 确认工程、文档、版本和可恢复副本。把每个工况写成输入范围、负载、温度、持续时间、测点、通过条件、依据。分别列出上电、稳态、关断、异常与并发负载。记录哪些数字来自实测、手册保证值或假设。
2. 按电源路径计算峰值功耗、压降和热余量。检查反接、回灌、欠压、复位、驱动默认状态、接口电平和上拉。用 device_search、device_get、sch_get_bom 核对订货号、符号、封装方向、实际焊盘、模型端口和替代料。库存可用时用 inventory_bom 复核数量。
3. 原理图按电源、主控、通信、传感和执行机构分区。信号从左到右，电源在上，地在下，重复通道统一方向。留出位号、数值和排线通道。用 sch_get_pins 获取实际端点，比较两种直角路线与绕行路线，排除穿越符号、文字、其他引脚或重叠异网的方案。用 sch_connect_pins 的 via 指定折点。分支采用错开的 T 形连接。逐区回读 sch_get_wires 和 sch_trace_pin，核查交叉处、跨页标签、隐藏电源脚、未接引脚。用 sch_review_nets、sch_run_drc 和图面复核，再保存并仿真。
4. PCB 导入前检查变更范围。固定板边、孔位、接口、禁布区与装配方向。按回路摆放电源开关、去耦与保护器件。先处理大电流和高速回路、差分线、时钟、模拟采样，再处理普通信号。检查换层回流、参考平面、过孔能力、窄颈和焊接空间。重建覆铜，运行 pcb_verify_nets、pcb_run_drc、pcb_route_stats。检查未布线和丝印方向，重新仿真。
5. 检查生产文件与板厂规则，核对 BOM、贴片坐标、旋转、极性和测试点可达性。用 [机械工具](mechanical.md)核对装配、插拔、弹臂和扫频。样板按断电检查、分路限流、复位与下载、接口、负载和失效保护顺序验证。保留触发条件、原始波形和仪器信息。修改一个因素后重复对应工况，并复测相邻功能。

## 库存优先选料

用 `inventory_search` 核对批次，按每板用量乘板数计算总需求。用 `inventory_devices` 筛选同料号合计数量充足的器件。例如查找至少 5 个 100 nF、耐压至少 16 V 的电容，可传入 `{"nominal":{"cls":"C","value":1e-7},"minVoltage":16,"minQuantity":5}`。标称值查询需要配置库存管家的 `corePath`。

把返回的 `rows[].devices[].device` 交给 `device_get`，复核料号、封装、符号和电气条件。需要补查时用 `device_search`，将 `quantity` 设为总需求。库存排序只覆盖当前页。核实前将无料号匹配和替代料单列为候选。

### 核对整单用料

用 `sch_get_bom` 核实装配范围和不装件。调用 `inventory_bom` 时把 `boards` 设为生产板数。整单核对原料号可取件数、待核对候选件数和未覆盖件数，三者合计应等于 `required`。用 `view: "picking"` 按库位和位号取料，候选单独复核。用 `view: "uncovered"` 区分原料号数量不足和库存记录待查。库存工具只读，不预留也不扣减数量。

装配时用 `view: "designators"` 按位号查找批次，检查 `stockConflicts`。遇到料号相同、规格冲突的记录，对照工程参数、原厂资料和实物标签查明原因。复核前保留为待确认项。

翻页时把相同工具首次返回的 `revision` 传入 `expectedRevision`，按 `nextOffset` 继续。切换备料视图时沿用版本，将 `offset` 设为 0。结果变化后从第一页重新核对。

## 丝印排版与验收

接线时能看清电源电压、接口用途和逐脚顺序，装配时能识别位号、首脚、正负极和阴极，调试时能找到测试点、指示灯与开关。板名和版本集中保留一次。重复参数、长型号、采购编号转入装配图或 BOM，保留跳线配置和检修所需的值。接口按实际插接方向标注，成组引脚共用标题。优先水平或竖直阅读，底面以翻板后的方向核对。

逐脚标注使用 `pcb_review_pin_labels`。从原理图和接口定义确认 `padNumber`、`text` 和 `expectedNet`，按实际装配面指定 `layer`，根据引脚间距和标注位置设定 `maxDistance`（mil）。逐项复核 `reasons` 与 `nearby`，检查 `uncheckedPads` 中是否有漏标引脚。共用标题、引线和封装内的方向图形另行查看。

精简前把板名、版本、电压、配置和操作提示等必须保留的文字列入 `requiredTexts`，指定完整文字、装配面和期望次数。精简前后用同一份清单调用 `pcb_review_silkscreen`，检查每项的 `actual`、`matches` 和 `reasons`。多个接口都需要的电源或接地标记应按实际用途保留。

核对目标 PCB 和工艺要求，将同一个 `padClearance`（mil）传给丝印检查与移动工具。用 `pcb_review_silkscreen` 检查位号完整性、重复文字和可精简参数，按工程要求传入 `minFontSize`、`minLineWidth`。再用 `pcb_get_silkscreens` 开启 `includeConflicts` 定位问题。

指定 `documentUuid`，根据装配视角选择 `allowedRotations`，按器件间距限制 `maxRadius`，用 `pcb_preview_silkscreen` 预览。逐项核对建议外框与所属器件、相邻引脚和板边的关系。确认可以修改且建议位置无歧义后，沿用预览参数，将返回的 `moves` 原样传入 `pcb_auto_silkscreen` 的 `expectedMoves`。方案变化时重新预览，中途停止时先重新读取画布。核对所属引脚后再用 `pcb_move_silkscreen` 调整单条标注。空间不足时预留标注区域或用短引线，保持字高和笔画符合工艺要求。锁定项仍冲突时保留锁定并记录位置。

复查 `unresolved`、全板文字外框与 DRC。制造前逐面叠看丝印、阻焊开窗、焊盘和板框，检查封装线、极性图形和标志，确保没有覆盖焊盘、开窗或跨过槽孔。再单独查看丝印层，检查裁切和可读性，确认装配后关键提示可见。仅有文字检查结果时，图形丝印和制造层仍待核验。

制造层检查使用 `pcb_review_gerber`。指定 `documentUuid`，沿用相同的 `padClearance`，按工艺设置板边间距 `edgeClearance` 和贯穿钻孔间距 `drillClearance`（均为 mil）。若尚无间距要求，传入 0 筛查接触、覆盖和越界，工艺间距仍待确认。查看 `unchecked` 和两面的 `reviewRequired`，核对闭合内切口、金属化孔和非金属化安装孔。按输出的毫米坐标在 Gerber 查看器中检查问题区域，确认空层、孔层和孔数符合设计预期，再与最终提交生产的文件逐面比对。工具安装与结果说明见[制造文件核对](../README.md#核对制造文件)。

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
