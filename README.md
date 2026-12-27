# jlceda-mcp

通过 MCP 在嘉立创 EDA 专业版中选器件、绘制原理图、导入 PCB、布局布线和复查设计。还可以生成可打印外壳，在本机检查装配间隙、板件振动和卡扣变形。

```
Claude Code ⇄ mcp-server（内含 broker） ⇄ 嘉立创EDA 的 JLC MCP 扩展
```

启动 MCP 服务会同时启动本机桥接。4.1.140 还可以通过 EDA 自带的命令行选定工程窗口。

---

## 快速开始

在仓库根目录构建服务和扩展。

```powershell
npm ci
npm --prefix jlc-bridge ci
npm run build:all
```

### 1. 选定 EDA 连接方式

**专业版 4.1.140** 打开目标工程，完成第 2 步后调用 `eda_sessions`，再用 `eda_select_session` 指定对应的 `sessionId`。此模式直接调用本机 EDA，跳过扩展安装。会话绑定在当前 MCP 进程，窗口重新打开后要重新选择。也可以设置环境变量 `JLC_EDA_SESSION` 和 `JLC_EDA_CLI`，分别指定会话 ID 和可执行文件。传入 `{"sessionId":null}` 切回扩展。

命令行默认等待 60 秒。超时后 EDA 中的操作可能仍在执行。写入前先重新读取画布，自动布局和布线需通过 `pcb_job` 核对任务状态，避免重复执行。

绑定命令行会话后，焊盘、走线、丝印和手焊空间的只读查询在一次调用内完成，并在读取前后核对工程和 PCB。指定 `documentUuid` 可避免查到其他板子。

长参数会在启动命令前连同程序路径和转义字符检查长度。位号移动清单超过命令行限制时，减小 `maxMoves` 重新预览。完成一批后重新读取画布，再规划下一批。

**扩展模式** 适用于 3.2.166 等使用 WebSocket 桥接的窗口。

专业版 4.1.140 需要安装本地扩展时，可把 `.eext` 放到 EDA 配置的工程目录，使用 `lceda-pro extension install --session <会话ID> --path <安装包绝对路径>`。安装后用 `lceda-pro functions --session <会话ID>` 核对该窗口的安装时间、文件大小和启用状态。安装状态与 WebSocket 连通性需要分别核实。命令行窗口直接通过 `eda_select_session` 绑定工程。

嘉立创EDA → 顶部菜单 **高级 → 扩展管理器 → 导入**，选：

```
jlc-bridge/build/jlc-bridge.eext
```

装完在「配置」里确认 **允许外部交互** 是勾上的（默认就是勾上的）。
没有这个权限扩展连不出去，重试多少次都没用。

已经装过、要换成新版时，先点菜单 **JLC MCP → 暂停桥接**，再导入，点掉「安全提示」后点 **JLC MCP → 恢复桥接**。
扩展连着的时候直接导入会失败：嘉立创EDA 3.2.166 卸载旧扩展时报错中断，新包装不进去，JLC MCP 菜单也会消失，只能重启 EDA 再来。

### 2. 配 Claude Code（只做一次）

用户级 `~/.claude.json` 里加：

```json
{
  "mcpServers": {
    "jlceda": {
      "type": "stdio",
      "command": "node",
      "args": ["C:/Users/你的用户名/Documents/jlcmcp/dist/index.js"]
    }
  }
}
```

改完 **重启 Claude Code** 才生效。

### 3. 用

打开 EDA，打开一个 PCB，看顶部菜单 **JLC MCP** 第一行：

| 显示 | 意思 |
|---|---|
| ● 已连接 · Claude 可以操作这块板 | 好了，直接让 Claude 干活 |
| ○ 未连接 · Claude Code 开着吗 | Claude Code 没开，或它的 MCP 进程没起来 |
| ⚠ 缺少「外部交互」权限 | 去扩展管理器把那个勾勾上 |
| ⏸ 已暂停 | 你自己按的暂停，点「恢复桥接」 |

**状态就写在菜单标题上，不用点开任何窗口。** 连上一般在 3 秒内自动完成。

---

## 它能做什么

### 从原理图到外壳

按[电路设计与仿真流程](docs/circuit.md)安排器件选型、分区排线、测试点与复验。原理图完成时调用 `circuit_prepare` 和 `circuit_simulate`。PCB 完成后重新采集，用 `circuit_compare` 核对改动，加入实际走线电阻复算。安装项目依赖后即可离线运行 ngspice。

1. 用 `design_context` 读取目标工程、板子和文档标识。在已有工程中用 `design_new_board` 新建原理图和 PCB。用 `pcb_open_document` 切换到所需的图页。写入前保存工程副本。
2. 用 `device_search` 和 `device_get` 核对型号、封装与引脚，调用 `sch_place_device`、`sch_get_pins`、`sch_connect_pins` 放置与连接器件。用 `sch_get_wires` 定位导线，`sch_remove_primitive` 会删除整个导线组或器件。运行 `sch_run_drc`、`sch_review_nets`、`sch_trace_pin` 和 `sch_get_bom` 复核，再用 `design_save` 保存。
3. 打开 PCB 后调用 `pcb_import_schematic`。默认由编辑器显示变更。4.1.140 传入 `apply` 会自动应用全部变更，清单中的位号、引脚和网络仅供写入后核对。检查新器件位置及原有走线、泪滴的网络。
4. 用 `pcb_create_outline` 建立板框，`pcb_mounting_hole` 添加安装孔。`pcb_get_outline` 读取实际板边。坐标和线宽使用 mil。用 `pcb_batch_move` 摆放器件，`pcb_route_pads` 连接同网络焊盘。4.1.140 支持 `pcb_auto_layout` 和 `pcb_auto_route`，用 `pcb_job` 等待任务完成。
5. 用 `pcb_rebuild_copper` 重建覆铜，`removeIslands: true` 同时关闭保留孤岛。结合 `pcb_run_drc` 和 `pcb_route_stats` 修正连接及间距，检查通过后保存。用 [pcb_create_enclosure](docs/enclosure.md) 输出 STEP、STL。载流、温升和机械配合仍需实测。
6. 已有 STEP 时可以直接[运行结构仿真](docs/mechanical.md)，无需打开 EDA。用 `mech_status` 核实环境，`mech_inspect` 核对模型尺寸和方向，`mech_clearance` 检查装配。用 `mech_simulate` 计算板件或外壳的固有频率、载荷挠度和扫频响应，用 `mech_snap` 估算卡扣的装入应变和剩余咬合量。修改几何后用新文件复算。

复查连接时，打开目标 PCB 或同板原理图页，向 `pcb_verify_nets` 传入 PCB 的 `documentUuid`。从 PCB 开始时会打开同板第一张原理图页读取网表，完成后停在目标 PCB。返回的 `pageUuid` 标明读取网表时的图页。工具按位号和引脚编号核对网络名称，包括大小写和空网络，列出映射差异。独立安装孔等没有位号的焊盘不参与比对。物理通断仍由 DRC 检查。

查看 `comparedPads`、`unmappedPads` 和 `unmappedReviewCount`。用 `view: "unmapped"` 分页核对未参与比对的焊盘，坐标单位为 mil。独立无网络非金属化孔单列说明，其他未比对焊盘会使 `verified` 为 false。检查接线焊盘、测试点和固定脚用途，另查 `differences` 中的网络差异数量。

### 原理图引脚连线

`sch_connect_pins` 在创建导线前根据网表核对两个引脚及可选的 `net`。已有网络名不一致，或无法在网表中唯一定位引脚时，工具会停止写入。扩展模式需更新扩展包。

创建后会重新导出网表，核对两个引脚与预期网络，返回实际网络名 `verifiedNet`。如果提示已创建导线但核对失败，请检查原理图再决定如何处理。

### 连接库存管家

在运行 MCP 的用户主目录创建 `.config/jlceda-mcp/inventory.json`，然后重启 MCP。示例使用已配置密钥和主机指纹的 SSH 别名。

```json
{ "host": "inventory-server", "user": "parts", "database": "/srv/inventory/parts.db" }
```

远端登录账户需能通过 `runuser` 以指定的服务账户运行支持 JSON 的 SQLite 命令行。服务以只读模式查询库存管家的 `items` 表，在本机筛选。并发请求共享进行中的查询，后续请求重新读取库存。未配置时隐藏库存工具。Windows 客户端若过滤了 OpenSSH 需要的环境变量，在配置中加入 `"programData": "C:/ProgramData"`，路径按本机实际位置填写。

#### 查询库存与匹配器件

选料时先调用 `inventory_search`，例如 `{"footprint":"0603","keyword":"10k","minQuantity":4}`。多个关键词需要同时匹配，按库存数量降序返回，可用 `offset` 和 `limit` 翻页。用返回的立创料号查询器件库，放置前核对参数、封装和引脚。

`inventory_search` 和 `inventory_devices` 的 `footprint` 精确匹配库存封装字段，统一全角半角、大小写和首尾空白。例如指定 `SOT-23` 会排除 `SOT-23-5` 和未填封装的批次。`inventory_devices` 只累计符合筛选条件的数量，同时检查同料号的全部在库批次。出现规格差异时在 `conflictingBatches` 列出明细。相同名称仍需按实物核对尺寸、脚序和手焊空间。

`device_search` 默认根据立创商城料号合并各批次数量，按可用数量从多到少排列当前页。传入 `quantity` 指定需求量（默认 1），查看 `inventory.sufficient`。没有匹配记录或同料号在库批次规格冲突时 `inventory` 为 `null`，冲突原因见 `stockConflicts`。传入 `preferStock: false` 可跳过库存查询并保留器件库原始顺序。

用 `inventory_bom` 核对当前工程，或传入 `netlist` 离线网表 JSON 原文。例如 `{"boards":5,"issuesOnly":true}` 检查五块板。工具排除明确标为不安装或不加入 BOM 的元件，合并同一立创料号后计算已确认的缺料数量 `confirmedShortage`。无法匹配的需求单列为 `uncheckedQuantity`，这些行的库存和缺口均为 `null`，需要按规格人工核对。查询不会预留或扣减库存。

关键词可以省略。按额定参数筛选时使用 `minVoltage`（V）、`minCurrent`（A）、`minPower`（W）和 `maxTolerance`（百分数）。例如 `{"keyword":"0603","minVoltage":16,"maxTolerance":5}` 只返回已记录耐压至少 16 V 且误差不超过 ±5% 的库存。关键词采用文本包含匹配，数值限制请使用对应参数。

如需查找待核对物料的替代候选，可在库存配置中设置 `corePath`，指向本机库存管家的 `assets/core.js` 绝对路径。MCP 会执行这个模块，只使用可信的本地文件。重启后，`inventory_bom` 在 `suggestions` 中列出封装一致的同型号库存，以及电阻、电容、电感和晶振的同规格候选。计算会先扣除原料号需求，再按剩余数量分配候选。候选仍需复核，不计入已确认库存。

配置 `corePath` 后，`inventory_search` 和 `inventory_devices` 可按标称值筛选。例如 `{"nominal":{"cls":"C","value":1e-7}}` 查找 100 nF（0.1 µF）的电容。R、C、L、XTAL 依次使用欧姆、法拉、亨利、赫兹。工具按 12 位有效数字比较，跳过需要猜测单位的库存。可叠加封装关键词、数量及额定参数限制。

`inventory_bom` 发现同料号在库批次的型号、封装、品牌或规格记录互相矛盾时，将相关位号转入待核对清单。配置 `corePath` 后还会检查库存与工程的标称值、颜色及额定参数。查看 `stockConflicts` 中的位号与原因。参数缺失、封装和引脚仍需单独确认。

配置 `corePath` 后，`device_search` 还会在本机比对缺少立创料号的库存。类别、厂家型号和封装匹配且没有已知规格冲突时，`modelCandidate.batches` 列出待核对批次。已确认数量相同时优先显示有候选的器件。候选数量不计入 `inventory`，同一库存批次可能匹配多个器件，选用前请核对品牌、封装、参数和引脚。

库存型号匹配会结合商城品名检查额定参数。器件搜索和 BOM 匹配都会排除晶振负载电容或 LED 颜色与需求冲突的候选。

启用规格匹配后，`suggestedQuantity` 是待核对需求中已有候选的件数，`withoutCandidate` 是尚未找到候选的件数。两者相加等于 `uncheckedQuantity`，汇总数字覆盖整板所有分页。

原料号库存为零或数量不足时，工具也会为短缺部分查找候选。相关数量单列在 `shortageCandidateQuantity` 中，保留原料号的缺口 `confirmedShortage`。同一批库存只能分配一次。

匹配原料号的行还会返回取料清单 `picks`，按批次注明存放位置、厂家型号和应取数量，优先用完余量较少的批次。缺货时只列出实际可取的数量。

要从现有库存直接选型，调用 `inventory_devices`，例如 `{"keyword":"0603","minQuantity":5}`。它先按库存条件筛选，再合计同一料号各批次数量。仅将立创料号发给 EDA 检索，每次查询最多 5 个料号。每个料号检查前 50 条结果，列出料号一致且有符号和封装的器件。可把 `devices` 中的 `device` 传给 `device_get` 复核，再用于 `sch_place_device`。空列表表示未找到可用绑定，`uncodedBatches` 表示缺少有效料号的匹配批次数。

#### 按库位备料与核对缺口

手焊备件和线端配件在 `inventory_bom` 的 `extras` 中单列，每项填写立创料号 `part`、用途 `purpose`，按需要填写每板用量 `perBoard` 和整单固定备件数 `quantity`。例如三块板每板两套插头，整批另备一套，输入 `perBoard: 2` 和 `quantity: 1`，返回固定数 `fixed: 1` 和总需求 `quantity: 7`。按原料号和候选完成板上分配后，再按输入顺序分配剩余库存。重复料号共享余量，冲突批次需要人工核对。

用 `view: "extras"` 查看各项的 `picks`、`uncovered` 和 `conflicts`。各视图分别返回额外需求 `extraRequired` 与未覆盖数量 `extraUncovered`，不计入板上需求。切换视图或翻页时保持同一份 `extras`。工具只读，不会扣减库存。

备件分配和 `inventory_devices` 会核对批次的品牌、型号、封装、标称值记录、颜色、介质及额定参数。标称值写法不同也会提示复核，例如 `10kΩ` 与 `10000Ω`。备件检查包含本次已分配给板上器件的批次，同料号存在板上规格冲突时暂停该料号的备件分配。

未填立创料号的线束可用 `uncodedMpn` 指定库存完整型号，省略 `part`。仅匹配料号栏为空的批次。型号匹配的分配量单列在 `extraReviewQuantity`，即使数量足够也会标记 `needsReview`。核对品牌、插头规格、间距、线径、线序及配合图后再取料。

缺少封装的配件也计入待核实数量。按每个取料批次的 `needsReview` 统计各项的 `reviewQuantity`，根据 `review` 逐一复查。`extraRequired` 减去 `extraUncovered` 和 `extraReviewQuantity` 得到按料号和已有封装记录分配的数量。

排除不装件后，所有待装配元件都需要非空、唯一的位号。位号按大小写无关的方式比较，重复时工具会指出需要核对的位号。

手工装配时调用 `inventory_bom` 并传入 `{"boards":5,"view":"designators"}`，按位号自然排序查看型号、封装、标称值和取料位置。每行列出原料号可取数量 `confirmed`、待核对数量 `pending`、未覆盖数量 `uncovered` 和对应批次 `batches`。加上 `issuesOnly: true` 只看原料号未配齐的位号。

`inventory_bom` 每页均返回整单数量。原料号可取件数 `confirmedPickQuantity`、待核对候选件数 `reviewPickQuantity` 和未覆盖件数 `uncoveredQuantity` 相加等于需求 `required`。候选尚未确认，不能直接计入可取数量。`candidatesChecked: false` 表示未进行候选匹配。

按库位备料时调用 `inventory_bom`，例如 `{"boards":5,"view":"picking"}`。清单按库位自然排序，未填写库位的批次排在末尾。原料号批次列出适用位号，`confirmedPickQuantity` 是整单实际可取的原料号数量。标记为 `needsReview: true` 的候选按批次合计，`targets` 逐项列出位号、数量和核对事项，`reviewPickQuantity` 单独统计候选总数。缺料详情使用默认 BOM 视图查询。

每个取料批次的 `targets` 都注明各位号应取数量。原料号分配会扣除已经列为候选的位号需求，跨批次分配也不会重复计算。

调用 `inventory_bom` 并传入 `{"view":"uncovered"}`，可查看扣除原料号和待核对候选后仍未覆盖的需求。`confirmed: true` 表示原料号有库存记录但数量不足，`false` 表示还需要核对库存记录。后者按相同供应商、厂家、料号、型号、名称、备注、标称值和封装合并。`uncoveredQuantity` 统计整单未覆盖件数。`candidatesChecked: false` 表示未启用候选匹配。

未覆盖清单的 `targets` 只列出仍有缺口的位号和数量。把两个视图中同一位号的原料号数量、候选数量、未覆盖数量相加，即可核对该位号的总需求。

确认原料号不足时，`targets` 按位号列出工程中的型号、封装、标称值和备注，便于核对采购规格。更改这些规格后需重新查询整单。
位号视图还会列出厂家、器件名称和封装标识。备料版本会跟随这些字段变化，同名封装可通过 `footprintUuid` 区分。

#### 翻页与切换视图

核对多页或多个备料视图时，把首次返回的 `revision` 作为后续请求的 `expectedRevision`。每次查询都会重新计算，板数或备料结果发生变化时会提示重新查询。切换 `view` 或修改 `issuesOnly` 时保留版本标识，将 `offset` 重置为 `0`，从新列表的第一行开始读取。

翻阅 `inventory_search` 或 `inventory_devices` 的结果时，把 `nextOffset` 填入下一次请求的 `offset`，并把同一工具的 `revision` 填入 `expectedRevision`。当 `nextOffset` 为 `null` 时已读完。选型版本检查覆盖匹配的库存、数量门槛和指定库，EDA 器件绑定仍按当前页实时查询。

`inventory_devices` 的 `models` 和 `footprints` 来自匹配批次，`review` 提示库存封装缺失、器件绑定缺失等情况。`uncodedPreview` 固定展示最多五个缺少有效料号的批次，`sufficient` 按单批数量计算。翻页时不要重复累计。需要全部批次时用 `inventory_search` 查询，按实物和完整订货号核对。

当匹配批次的同一料号出现多个不同的非空型号或封装时，该料号单列在 `conflictingBatches`，逐批显示数量，暂不用于放置。`total` 和 `nextOffset` 按待核对的料号计算，包含这些冲突项。即使 `rows` 为空也应检查下一页。

每个绑定的 `footprintNameMatches` 仅比较 EDA 和已填写的库存封装名称。缺少任一侧名称时为 null。名称不同可能源于尺寸后缀或命名习惯，按实物与封装图核对尺寸、脚数、间距和方向后再放置。

### 手焊插装检查

手焊空间检查会核对扩展返回的本体检查状态、占用区域数量及指定的接触长度。返回信息不完整时请更新扩展并重新检查。

调用 `pcb_review_insertion` 时指定 `documentUuid` 和 `designator`。同一元件中截面不同的引脚分组传入 `padNumbers`。圆针使用 `{"shape":"round","maxDiameterMm":0.6}`，方针使用 `{"shape":"rect","maxWidthMm":0.6,"maxThicknessMm":0.6}`。示例仅演示输入，实际尺寸取自器件图纸。

全部尺寸按毫米输入。根据加工资料填写设计孔径与最小成品孔径之差 `holeReductionMm`。按孔位和引脚公差填写最大相对偏心 `radialOffsetMm`，另给出最小直径余量 `minClearanceMm`。工具用最小成品孔径减去圆针最大直径或矩形针最大对角线，再减去两倍偏心，得到 `clearanceMm`。检查 `reasons` 和 `uncheckedPads`，槽孔、贴片和非金属化孔均需另行核对。

单排端子或排针可按物理顺序传入连续的 `padNumbers`，并填写针距 `rowPitchMm`。查看 `rowGeometry` 中的相邻焊盘中心距、首尾跨度与引脚跨度。计算时使整排首尾连线的中点重合，逐脚扣除偏离理想位置和孔中心偏移所需的余量。按每行的 `requiredHoleMm` 复核。多排结构、定位柱与安装公差需要结合实物另验。

等距矩形阵列使用 `grid` 和 `rowPitchMm`，省略 `padNumbers`。例如两排各三脚可按实物给出 `{"rowPitchMm":2.54,"grid":{"spacingMm":2.54,"rows":[["1","3","5"],["2","4","6"]]}}`。每排按相同方向列出连续引脚。`spacingMm` 为两排中心线间距。所有引脚共用首排方向和首末对角的中点，逐孔扣除偏差。`gridGeometry` 返回方向和按首末排投影估算的平均排距。脚序、镜像、防反插和定位柱另行核对。

按独立图纸填写 `grid.orientation`。例如 `{"view":"top","nextRow":"left"}` 表示从板顶观察，沿第一排给定的脚号顺序看，第二排位于左侧。从板底观察时使用 `bottom` 并按该视角确定左右。`orientationMatches` 为 null 时尚未检查镜像。旋转 180° 不会改变左右关系，仍需核对首脚、键位、出线方向与网络。

单排和多排均可用 `rowDirection` 检查装反。按安装图填写首排首脚到末脚的 `angleDeg` 和允许偏差 `toleranceDeg`。角度统一采用 PCB 顶视坐标，正 X 轴为 0°，逆时针为正，底面器件也先换算成顶视角度。结果给出最小角度差 `deviationDeg`。

按有效脚长和截面分组，传入 `projection` 核对焊脚伸出量。`lead` 为从安装侧板面到脚尖的长度，需扣除垫高，`board` 为成品板厚，`allowed` 为满足手焊和背面空间要求的伸出范围。三项均用 `{min, max}` 给出毫米上下限。`leadProjection` 用最短脚减最厚板、最长脚减最薄板，分别检查能否露出足够长度、是否超出背面空间。另查焊点高度和剪脚工具空间。

### 手焊工具空间

`pcb_review_solder_access` 指定 `documentUuid`、元件位号 `designator` 和焊接面 `side`（1 顶面，2 底面）。根据实际烙铁头或吸锡带填写操作宽度 `widthMm` 和从焊盘边缘向外的检查长度 `reachMm`。各方向按 PCB 坐标表示，翻板后注意观察方向。

同面焊接时按实物提供 `body`，用 `padNumber` 定位焊盘外框中心，`dxMm`、`dyMm` 表示本体中心偏移，`widthMm`、`heightMm` 表示沿 PCB 两轴的占用尺寸。`directions` 列出各方向的同面邻件、焊盘、贯穿孔及本体遮挡。`bodyOverlap` 为 null 时本体尚未检查。背面焊接通孔件时，安装面的本体不参与检查。

`candidates` 列出二维检查中未发现遮挡的方向。结合装配顺序及实物复核焊盘露出面积、工具倾角、器件高度和夹具。

返修时用 `occupiedZones` 填入焊接面上的夹具、线束和已安装插头，格式与接线检查相同。被占用的方向会在 `directions[].blockedBy` 列出具体障碍物，并从候选中排除。翻板后按新的焊接面重新确定占用范围。

对于边缘平行 PCB 坐标轴、无圆角的矩形贴片焊盘，同面提供 `body` 后可查看 `contactMm`。从各边中点按 `widthMm` 向内检查，量到本体、占用区域或焊盘另一边为止。操作宽度超过该边长度时按零计算。填写 `minContactMm` 后排除接触长度不足的方向，其他形状和通孔列为待复核。此数值按焊盘外框估算，仍须结合阻焊开窗、端头及实际烙铁头复核。

### 接线与插拔空间

用 `pcb_review_connector_access` 指定 `documentUuid`、接口位号 `designator`、操作面 `side`（1 顶面，2 底面）。按实际配合图和工具尺寸在 `zones` 中分别列出进线、插拔、紧固和解锁所需的矩形。

每个区域填写用途 `purpose` 和定位焊盘 `padNumber`。从焊盘外框中心沿 PCB 坐标轴偏移 `dxMm`、`dyMm` 得到区域中心，`widthMm`、`heightMm` 分别为沿 X、Y 的尺寸。所有输入均为毫米，底面也沿用 PCB 坐标。返回的 `boundsMil` 可直接与画布坐标比较。邻件和其他焊盘的外框只作二维筛查，另核实插头、外壳和工具的完整运动。
当操作面与安装面不同时，`reasons` 会提示核实实际插接方向，所有区域仍按指定面检查并列入复核数量。

检查插好相邻线束后的可操作性时，把当前操作面上已占用的区域填入 `occupiedZones`。每项填写 `label`、定位焊盘和相同的偏移与尺寸，可用 `designator` 指定其他元件作为定位基准。按实物提供插头、固定柱和壳体等投影。返回的 `occupied` 列出位置，各操作区的 `blockedBy` 列出接触或重叠的项目及从零开始的序号。

### 走线查询

`pcb_route_stats` 可指定 `documentUuid`，返回 `projectUuid` 和 `documentUuid`。按网络和层统计带网络名的直线，`minWidth` 与结果共用 `unit`，默认毫米。指定门限和 `detail: true` 时列出低于门限的线段。

用 `netWidths` 按完整网络名填写各网络的 `net` 和 `minWidth`，优先于通用门限。若设置了 `nets`，其中须包含全部设定门限的网络。省略 `nets` 时统计所选层的全部网络。仅设置了门限的线段计入 `checkedSegments`。

`netsWithoutSegments` 列出在所选层没有匹配直线的指定网络。检查网络名称、选层、圆弧、铺铜和实际连通性。仅凭 `narrow: 0` 无法确认这些网络达标。

`pcb_get_tracks` 可指定目标 `documentUuid`，传入 `net` 和 `layer` 筛选走线。使用 `offset`、`limit` 分页时，`matchedTracks` 为筛选总数，`count` 是本页条数。按 `nextOffset` 继续查询，直到返回 `null`。

### 丝印检查与避让

`pcb_run_drc`、`pcb_get_silkscreens` 和 `pcb_get_pads` 支持指定 `documentUuid`，检查前后核对目标工程和 PCB。验收时确认返回的 `projectUuid` 和 `documentUuid` 与设计目标一致。

`pcb_get_pads` 先按位号和网络筛选，再用 `offset`、`limit` 分页。全板数量为 `totalPads`，匹配数量为 `matchedPads`，本页数量为 `returnedPads`。将 `nextOffset` 传给下一页的 `offset`，直到它为 `null`。网络统计和可选外框仅覆盖当前页。翻页期间若修改画布，请重新查询。

带孔焊盘的 `hole` 包含孔壁金属化设置 `metallization`、孔偏移 `offsetX` 和 `offsetY`（mil），以及相对焊盘的旋转角 `rotation`（度）。无孔时 `hole` 为 `null`。成品孔尺寸需结合加工公差核对。

`pcb_review_silkscreen` 只读检查整板文字。用 `missing` 查找缺少可见位号的元件，`duplicate` 查找重复显示的位号，`detached` 查找有同名文字但缺少关联位号的元件。正反两面重复标记可能有装配用途，需逐项判断。`parameters` 列出可考虑移到装配图或 BOM 的参数，`conflicts` 列出有几何冲突的文字。封装图形、极性和阻焊开窗另按[制造层检查流程](docs/circuit.md#丝印排版与验收)核对。

用 `pcb_review_pin_labels` 逐脚核对接口文字。先从原理图确认网络和插接方向，再按实际间距填写检查范围。例如核对 J1 的第 1 脚可传入 `{"designator":"J1","layer":3,"maxDistance":80,"padClearance":5,"labels":[{"padNumber":"1","text":"GND","expectedNet":"GND"}]}`。图层 3 为顶面，4 为底面，距离按外框计算，单位为 mil。示例间距仅用于演示。

复用接线检查的 `occupiedZones`，按观察面传入已安装的端子、插头和线束投影，尺寸与偏移使用毫米。逐脚查看 `matches[].blockedBy`，按实际插线状态确认极性和功能标注仍然可读。

无位号的独立接线焊盘用 `pcb_review_wire_labels`。指定 `documentUuid`、丝印层 `layer`、`maxDistance` 和 `padClearance`（mil）。从 `pcb_verify_nets` 的 `unmapped` 视图取得焊盘编号 `primitiveId`，在 `labels` 中逐项填写 `padId`、`expectedNet` 和 `text`。复核另一面焊盘、网络不符、同名标注和相邻焊盘歧义。

两种标注检查都会列出同面或贯穿板子的其他焊盘。若 `matches[].otherNearby` 中有距离更近或相同的焊盘，检查相邻接口和独立焊盘之间的标注指向，即使网络同名也需确认。

工具按完整文字匹配，区分大小写。`reviewCount` 统计需要复核的标注，`nearby` 列出同一元件上更近或等距的焊盘。`uncheckedPads` 列出检查清单未涉及的焊盘，核对是否遗漏必要信息。组名、引线标注、封装图形和实际插接方向需另行核对。

给 `pcb_review_silkscreen` 传入 `requiredTexts` 可以在精简前后核对必要信息。例如 `[{"text":"REV A"},{"text":"GND","layer":3,"count":2}]` 表示两面合计一条 REV A，顶面两条 GND。按完整文字区分大小写，结果包含实际数量、图元、冲突和复核原因。匹配的必要文字从可精简参数中排除。清单仅用于本次检查，不会锁定图元。

`pcb_get_silkscreens` 传入 `includeConflicts: true` 可检查文字外框。顶面和底面文字分别检查，只避让同面的贴片焊盘，通孔焊盘两面都要避让。

`pcb_get_silkscreens` 也可传入 `offset` 和 `limit`，按 `nextOffset` 继续查询。`matchedSilkscreens` 统计筛选后的文字总数。冲突检查始终使用整板的可见文字，其他页面的文字仍作为避让对象。

指定 `documentUuid` 后，用 `pcb_preview_silkscreen` 只读预览位号避让。`planned` 是建议移动数量，`details` 列出图层、原位置、建议位置和外框，`currentConflicts` 保留当前画布上的冲突。检查位号与元件的对应关系后，用相同参数调用 `pcb_auto_silkscreen`。执行时会根据当时的画布重新计算。

将预览的 `moves` 原样传给执行参数 `expectedMoves`，可在第一条写入前核对整组位号、图元、顺序、图层、起止坐标和角度。任一项发生变化时需重新预览。执行期间逐条写入并读回，中途失败时需重新读取画布查看已移动的位号。

预览和自动避让可传入 `allowedRotations`，例如 `[0, 90]`。只在允许的角度中选择移动目标，相同位置按列表顺序尝试。用 `maxRadius` 限制位号锚点的最大位移，默认 96 mil。工具从近到远搜索圆内间隔 12 mil 的网格，设为 0 时仅尝试原地旋转。没有合适位置时保留原位，未发生冲突的文字保持原方向。

手动移动仅接受未锁定的可见丝印。工具会在写入前检查目标外框与焊盘的距离，拒绝与过孔或同面文字外框重叠或在两个坐标方向上间距均不超过 0.5 mil 的目标，写入后再读取实际外框复核。

手动移动与自动避让均要求读到板框外接矩形，拒绝超出该范围的位置。凹边、倒角、槽孔和板边工艺间距仍需结合实际轮廓检查。

自动避让仅写入通过全部外框检查的位置。无法消除冲突时保留原位置。移动后按实际外框重新检查，`remainingConflicts` 统计仍有冲突的文字数量，`unresolved` 列出这些文字和受影响的图元。

自动避让只移动元件位号。接口名、电压、极性和其他独立文字保留原位，需要时核实对应引脚后按 ID 手动调整。两个移动工具均支持指定 `documentUuid`，扩展模式需更新扩展包。

丝印检查与移动工具共用 `padClearance`（mil），请按工程和板厂要求设置。默认 0.5 mil 仅为几何筛查值。外框接触或重叠会报告 `overlap_pad`，间距不足会报告 `pad_clearance`，均返回实际外框距离和要求值。

写入前重新核对目标丝印的图层、内容、位置和外框，发现变化时停止。移动结果使用画布实际读回的位置和角度。

位号属性只有在显示实际编号时才计入检查。仅显示属性名称 `Designator` 的元件仍会提示缺少位号。

传入 `minFontSize` 和 `minLineWidth`（mil）可检查字号和笔画设置。`typography` 列出低于要求或需要复核阅读方向的文字。最终字形尺寸与笔画还需核对制造文件。

`oppositeSide` 列出关联位号只显示在元件背面的情况。请根据装配方向判断是否需要补充标注。

同面阅读方向相反或镜像设置需要确认的文字会列入 `typography`，供对照装配视角复查。工具不会自动翻转文字。

### 核对制造文件

`pcb_review_gerber` 使用当前 PCB 导出的普通 Gerber，在本机按顶面和底面比较实际丝印与阻焊开窗，包含文字、封装线和标记。需更新扩展或使用专业版命令行。在项目根目录安装检查环境。

```powershell
uv venv .project/gerber --python 3.12
uv pip install --python .project/gerber/Scripts/python.exe -r tools/gerber-requirements.txt
```

也可通过 `JLC_GERBER_PYTHON` 指定装有上述依赖的解释器绝对路径。请求传入 `documentUuid` 与 `padClearance`（mil）。返回的坐标和间距以 Gerber 原点为准，单位为毫米。每面按距离列出最接近的 100 个问题区域。圆弧按 0.0005 mm 离散，距离接近误差边界时需要人工核对。缺层、空层、彩色丝印及导出裁切需单独确认。

检查时先处理每个光圈内部的透明孔，再按曝光顺序合成整层，保留孔内已有的独立图形。整圆描线按实际线宽计算内外边界，线宽达到直径时覆盖圆心。
矩形光圈直线按矩形平移经过的范围计算。带孔光圈描线、非圆光圈圆弧等无法核对的图形会中止检查并指出图层。

先查看 `unchecked` 中未启用的检查，以及 `top.reviewRequired` 和 `bottom.reviewRequired` 中有冲突或图层为空的项目。每面的 `status` 和 `issueCount` 只描述阻焊开窗检查。

按板厂要求填写 `maskBridge`（mil），查看两面各自的 `maskBridge.minimumMm`。对每个独立开窗检查一个最近邻，按开窗对去重，列出最窄的 100 处及两侧端点 `endpointsMm`。

启用阻焊桥检查时同时读取顶底铜层，`sharedOpenings` 列出同一开窗内出现多块分离铜区的位置。逐项核对是否为设计要求的共用开窗。铜区连成一片时仍需按焊盘图检查，铜区数量无法直接表示焊盘数或网络数。

传入 `edgeClearance`（mil）可按 `.GKO` 的切割中心线检查板边，设为 0 时检查接触和越界。支持直线、圆弧、凹边和闭合内切口。未闭合或相交的轮廓会中止检查。分别查看 `top.edges` 和 `bottom.edges`，每面按连通的丝印区域计数，优先列出越界区域。
完全位于板外或切口内的图形会标记为越界，距离表示图形到最近轮廓的实际距离。

传入 `drillClearance`（mil）检查贯穿钻孔，设为 0 时检查接触和覆盖。按面查看 `drills.PTH`（金属化孔）和 `drills.NPTH`（非金属化孔）。仅列出制造文件中实际包含的孔层，核对层别及图元数量是否符合设计。`absoluteModeAfterHeader` 表示文件在头部之后声明 G90 绝对坐标。无钻孔文件、重复层或无法识别的钻孔层会中止此项检查。

### 创建过孔

`pcb_create_via` 可传入 `documentUuid` 指定目标 PCB，省略时使用当前 PCB。创建和读回前都会检查工程及文档。扩展模式需更新扩展包。

创建过孔时，`drill` 和 `diameter` 均使用 mil。专业版 4.1.140 实测直径按 0.2 mil 递增，工具会在写入前检查并提示相邻尺寸。钻孔直径必须大于零，按画布精度计算的外径至少比钻孔直径大 0.2 mil。板厂工艺限制仍需单独核对。

创建后会按过孔 ID 读回画布，核对网络、位置、钻孔直径、外径、类型和锁定状态。读回失败时请检查画布，避免重复创建。

`pcb_get_net_primitives` 的 `vias` 会列出过孔位置、钻孔直径、外径、类型和锁定状态。查询失败时工具会报告错误。

`pcb_get_tracks` 和 `pcb_get_net_primitives` 返回的直线走线均包含锁定状态。按网络查询时，当前 EDA 未提供查询接口的图元类别返回 `null`，空数组表示已查询且没有匹配项。

### 批量删除

删除走线或过孔时可传入 `documentUuid`，省略时使用当前 PCB。检查图元、删除和核对结果时均会检查工程与文档。扩展模式需更新扩展包。

`pcb_delete_via` 会在删除前核对整批过孔。空白、重复、找不到的 ID 或锁定过孔会阻止整批操作。删除后会读回画布核对剩余 ID。

`pcb_delete_tracks` 只允许删除已启用、未锁定的信号层上的直线走线。整批检查图元类型、ID 和锁定状态后才会删除，随后核对剩余 ID。

删除前会逐个核对图元类型。即使 EDA 返回删除失败，工具也会核对画布并列出仍存在的目标 ID。

### 放置和批量移动元件

`pcb_create_component` 可指定 `documentUuid`，放置后按图元编号读取安装面、位置、角度和封装。结果不确定时先检查目标 PCB，避免重复放置。直接在 PCB 上放置的器件需另查原理图同步和网络连接。

1. 向 `pcb_preview_batch_move` 传入 `documentUuid` 和 `moves`。逐件检查 `locked`、`unchanged` 以及各焊盘的 `connections`。连接清单包含横穿焊盘的线段。另查目标位置间距和铺铜。
2. `expectedMoves` 为 null 时先处理需要复核的元件。已布线的器件用 `pcb_preview_relocation` 单独核对断线清单。
3. 将有效的 `expectedMoves`、`documentUuid` 和原移动清单传给 `pcb_batch_move`。执行前重新核对元件编号、安装面、起点、目标和焊盘连接。逐件移动后读回实际位置，见 `placements`。执行中断时已移动的元件保留当前位置，重新读取画布后再处理剩余元件。

### 选中和删除图元

`pcb_select_component` 按位号替换选区。`pcb_get_selection` 返回图元编号、类型、锁定状态和可用的位号、网络及图层。锁定状态为 null 时无法确认是否允许编辑。

确认删除范围后，向 `pcb_delete_selected` 传入选区的 `documentUuid`，把完整 `primitiveIds` 填入 `expectedIds`。仅处理同类型、未锁定且支持独立删除的图元。选区变化时停止。删除后检查 `deletedIds` 和相关连接，移除器件会同时移除附属焊盘和标注。

### 预览 PCB 元件搬迁

扩展模式请先更新同一版本的扩展包。新版服务使用带文档检查的搬迁命令，旧扩展会拒绝执行。4.1 命令行模式直接使用构建后的命令。

调用 `pcb_preview_relocation`，例如 `{"designator":"R1","x":700,"y":300}`，单位为 mil。查看受影响的走线 ID、网络、层和锁定状态。预览只读，`canMove` 仅表示锁定检查结果。确认后使用 `pcb_relocate_component`，再检查目标间距和需要重布的网络。

预览、移动和搬迁均可传入 `documentUuid`。把预览返回的文档标识传给搬迁工具，可以防止切换 PCB 后误操作其他板子。执行时也会核对当前工程与文档。位置不变且角度相同（含整圈旋转）时，预览和搬迁均返回 `unchanged: true`，保留原有走线。

搬迁时还可传入 `expectedComponentId`（预览中的 `componentId`）和 `expectedTrackIds`（`affectedTracks` 中的全部 `id`）。元件 ID 或即将删除的走线 ID 集合发生变化时会在写入前停止。空数组表示不允许删除任何走线。搬迁会读回元件位置和角度，确认后才删除走线并复查图元 ID。删除失败时元件可能已移动，请先核对画布。

### 常用工具

| 组 | 工具 |
|---|---|
| 读状态 | `pcb_get_state` `pcb_get_pads` `pcb_get_tracks` `pcb_get_net_primitives` `pcb_get_board_info` `pcb_get_silkscreens` `pcb_screenshot` |
| [库存与选型](#连接库存管家) | `inventory_search` `inventory_devices` `inventory_bom`（配置库存后启用） |
| [元件](#放置和批量移动元件) | `pcb_create_component` `pcb_move_component` `pcb_preview_batch_move` `pcb_batch_move` `pcb_preview_relocation` `pcb_relocate_component`（自动断线） |
| [选区](#选中和删除图元) | `pcb_select_component` `pcb_get_selection` `pcb_delete_selected` |
| [手焊与接线](#手焊插装检查) | `pcb_review_insertion` `pcb_review_solder_access` `pcb_review_connector_access` |
| 布线 | `pcb_route_track` `pcb_create_via` `pcb_delete_tracks` `pcb_delete_via` |
| 铜箔 | `pcb_create_copper_pour` `pcb_create_keepout` `pcb_delete_pour` `pcb_delete_keepout` |
| 规则 | `pcb_create_diff_pair` `pcb_create_equal_length` + 各自的 list / delete |
| [丝印](#丝印检查与避让) | `pcb_review_silkscreen` `pcb_review_pin_labels` `pcb_review_wire_labels` `pcb_move_silkscreen` `pcb_preview_silkscreen` `pcb_auto_silkscreen` |
| 检查 | `pcb_run_drc` `sch_run_drc` `pcb_verify_nets` `pcb_route_stats` [`pcb_review_gerber`](#核对制造文件) |
| [本机结构仿真](docs/mechanical.md) | `mech_status` `mech_inspect` `mech_clearance` `mech_simulate` `mech_snap` |
| [电路仿真与网表比较](docs/circuit.md) | `circuit_prepare` `circuit_compare` `circuit_simulate` |
| 原理图 | `sch_get_state`（元件+网络，可按位号过滤）`sch_get_netlist`（连接关系，可按网络/位号点查）`pcb_open_document` |
| 计算 | `calc_impedance`（含反算线宽）`calc_trace_width`（IPC-2221） |
| 诊断 | `pcb_ping` `pcb_get_feature_support` `bridge_status` |

`bridge_status` **不需要 EDA 在线也能回答**，专门用来分辨「是 EDA 没连上」还是「命令本身失败」。

另有 `pcb_agent`（黑箱自动模式），需要额外的 `ANTHROPIC_API_KEY`，默认不注册。

---

## 出问题时

菜单里有四个自查入口，从上往下用：

1. 状态：秒开，显示连了多久、收发了多少、最近的错误是什么
2. 自检：读一次当前 PCB，不碰网络。它成功而链路没通 ⇒ 问题在 Claude Code 那侧
3. 查看运行日志：扩展自己的日志，连不上时把它发给 Claude 看
4. 连不上怎么办：按顺序列出四种常见原因

命令行侧：

```bash
npm run live                # 对着真开着的 EDA 跑一遍完整链路自检
npm run live -- --watch     # 每 5 秒重试直到通过（边改边看最省事）
```

### 常见情况

| 现象 | 原因 |
|---|---|
| 菜单显示「未连接」 | Claude Code 没开。桥接服务就跑在它的 MCP 进程里 |
| 菜单显示「缺少外部交互权限」 | 扩展管理器 → 配置 → 勾「允许外部交互」 |
| 端口被占 | 菜单「连接端口…」改一个，同时给 Claude Code 设 `JLC_BRIDGE_PORT` |
| 工具报「嘉立创EDA 没有接进来」 | EDA 没开、没装扩展，或菜单第一行不是「已连接」 |
| 扩展管理器里点「导入 / 卸载」毫无反应，JLC MCP 菜单消失 | 扩展连着的时候 嘉立创EDA 3.2.166 卸载旧扩展会报错中断。重启 EDA，先点「JLC MCP → 暂停桥接」再导入，导入后点「恢复桥接」 |
| JLC MCP 菜单点了不展开 | EDA 自己的内部通信卡住了（连续导入几次之后遇到过）。重启 嘉立创EDA 即可 |

---

## 开发

```bash
npm run build         # 编 mcp-server（TypeScript → dist/）
npm run build:ext     # 类型检查 + 打包扩展 → jlc-bridge/build/*.eext
npm run build:all     # 两个一起
npm test              # 70 项自动化测试
npm run check         # build + test
npm run broker        # 单独跑一个常驻 broker（平时不需要，排障时看得清楚）
```

测试分四层，一层比一层接近真机：

- `tests/extension.test.mjs`：把**真实打包产物**装进一个复刻的 EDA 沙箱里跑
  （`tests/eda-sandbox.mjs` 照着 EDA 安装目录里 `api.js` 的 `Tg` / `xg` / `Ta` 逐段抄的，
  包括「每次调用都重新求值整个 bundle」这条最要命的行为）。
  用户报过的每个症状都在这里有一条断言钉着。
- `tests/broker.test.mjs`：真端口、真 WebSocket，只有 EDA 那头是假的。
  覆盖转发、竞选、断线、网页来源拦截。
- `tests/reconnect-live.test.mjs`：把上面两半接起来，**真实扩展产物 + 真 socket + 真 broker**，
  按「先开 EDA、后开 Claude Code」的顺序跑通一条真命令。唯一缺的只有 EDA 本体。
- `tests/server.test.mjs`：真起 `dist/index.js` 走 stdio，验证构建产物能被 Claude Code 加载。

改了协议要**同时**改 `src/protocol.ts` 和 `jlc-bridge/src/protocol.ts`（两份逐字对齐）。

架构细节、EDA 沙箱的坑、不许破坏的不变量 → 见 [CLAUDE.md](CLAUDE.md)。

---

## 更新记录

### 未发布

扩展构建 `0.2.0+957dcb486c14` 支持手焊、接线及丝印检查。服务端会核对返回的检查范围，缺失接触长度、遮挡信息或焊盘对应关系时提示更新扩展。

`inventory_bom` 支持单独核对线束、配件及手焊备件。板上用料优先，剩余库存按清单顺序分配。

手焊与接线检查支持核对成品孔、针距、排距、焊脚伸出量、首脚方向、烙铁接触空间和插头遮挡。丝印可逐脚检查，按预览清单移动位号，并在 Gerber 中复核阻焊开窗、板边、钻孔和阻焊桥。

库存支持按精确封装和标称值选型，列出缺少料号、绑定或封装的批次，并单列冲突批次。PCB 走线统计可分别指定各网络的线宽门限。

批量移动支持预览已连接的图元并核对实际位置。`pcb_delete_selected` 需要提供 `documentUuid` 和 `expectedIds`，请先用 `pcb_get_selection` 读取目标选区。

新增 `inventory_devices`，按现有库存查找可用于原理图的器件。
器件搜索同时核对供应商和料号的顶层字段与属性字段，信息有冲突时不关联库存。
库存查询与 BOM 同规格匹配会检查晶振描述中的频率单位，跳过只有封装数字或包含多个不同频率的描述。

重建覆铜并关闭保留孤岛时，先检查所有需要修改的铺铜区域。存在锁定区域时列出其 ID 并停止写入。

`pcb_route_track` 可传入目标 PCB 的 `documentUuid`，写入前会检查全部坐标、相邻点、线宽和信号层状态。坐标布线和焊盘布线均会逐段核对文档、端点、网络、线宽和层。执行中遇到错误将停止，已写入的线段会保留，请先核对画布。

新增原理图和 PCB 快照、引脚差异、同层走线电阻、工作点、直流扫描、交流扫频、瞬态分析与上升时间检查。

新增 `pcb_preview_relocation`，支持在移动前检查需要断开的走线和锁定情况。修复原位搬迁会删除走线的问题。移动和搬迁前会拒绝空位号和重复位号。

整板核对可按库位列出原料号取料清单，并调用本地库存管家的规格匹配模块查询替代候选。多个位号需要同一批库存时，会在符合条件的批次间重新分配，尽量满足更多需求。

新增五个本机机械设计工具，支持 STEP 和 STL 检查、装配预览、间隙采样、板件与实体有限元分析、卡扣计算。依赖安装与调用示例见[结构仿真](docs/mechanical.md)。

新增库存管家只读检索，支持按最低数量、额定参数和误差筛选。器件库搜索优先显示库存充足的器件，整板核对可按生产数量计算缺料。

增加指定工程窗口、器件库、原理图编辑、布线、覆铜重建和外壳生成。修复半离线客户端连接及错误文档上的 PCB 检查，展开分组的 DRC 结果。

**2026-09-29** `pcb_move_component`、`pcb_relocate_component`（以及逐个调用前者的 `pcb_batch_move`）在 EDA 拒绝写入时照样报成功。
`pcb_PrimitiveComponent.modify` 在 `api.js` 里调 `done()` 时没有 await，EDA 报的「对象参数不正确，无法应用到画布」没人接；
`pcb_relocate_component` 是先挪元件再删走线，元件没挪成，连着它的走线照样被删掉。
现在取到元件图元对象后先 `reset()` 读回画布现状，改完坐标和角度再 await 它的 `done()`，写入失败直接报错，搬迁时一条走线都不删。
`done()` 会把元件的全部字段（层、锁定、位号、BOM 标记和其它属性）写回画布，先 `reset()` 是为了不拿查询时的旧值
盖掉用户在这段时间里改过的内容；没传 `rotation` 时保持画布上现在的角度，原来用的是查询时读到的角度。
锁定改按 `reset()` 读回的状态判断，查询之后才被锁上的元件也不动。
`reset()` 会把不加入 BOM 的元件读成加入 BOM，照这个值写回，元件上挂着「Add into BOM」属性文字时 BOM 标记会被改掉，
所以写回前按属性表里的原值重新设 BOM 标记。
`x`、`y` 不是有限数、`rotation` 传了却不是有限数时直接报错：缺 `x` 时 EDA 只是不改 `x`，照样回成功；角度不是数时元件角度会被写成 NaN。
返回的 `rotation` 是写回后的角度，EDA 会把它换算到 0～360°（比如 -90 返回 270）。
改的是扩展，要在 EDA 里重新导入 `jlc-bridge/build/jlc-bridge.eext` 才生效。

**2026-09-29** 扩展靠构建标识 `CODE_BUILD` 认出挂在 `globalThis` 上的链路状态是上一版代码留下的，
而它原来只取 `extension.json` 的版本号，改了扩展代码、版本号没变时认不出来。
现在 `CODE_BUILD` 是「版本号+代码哈希」：`npm run build:ext` 先把哈希留空打包一遍，对产物取 SHA-256 前 12 位，再把哈希注入正式打包。
改了代码哈希就变，源码没变时重新构建哈希不变，`npm --prefix jlc-bridge run watch` 也一样注入哈希。
新代码第一次运行时发现构建标识变了，关掉旧连接重新连接，运行日志里记一条「检测到扩展代码已更新（旧 → 新）」，从这一条能看出 EDA 里跑的是哪一版。
真机验证时发现，扩展连着的时候覆盖导入在 嘉立创EDA 3.2.166 上必然失败：EDA 卸载旧扩展时调 `WebSocket.close(undefined, 原因)`，
浏览器拒绝这个调用，卸载中途停下，新包装不进去，JLC MCP 菜单消失，只能重启 EDA。卸载、停用扩展也一样。
更新扩展要先点「JLC MCP → 暂停桥接」，再在扩展管理器里导入，点掉「安全提示」，最后点「恢复桥接」。
按这个顺序连续导入三次都成功，版本号不变、只改一行代码的那次，日志里也记下了两个不同的哈希。快速开始和常见情况里补了这些步骤。
改的是扩展，要在 EDA 里按上面的步骤重新导入 `jlc-bridge/build/jlc-bridge.eext` 才生效。

**2026-09-29** `pcb_auto_silkscreen` 给候选位置打分时，把丝印的 `x`、`y` 当成外框中心画框，换角度时当成绕中心转。
EDA 里文本和元件属性的坐标是对齐锚点（对齐方式有 9 种，只有居中对齐时锚点才在外框中心），字也是绕锚点转的，
冲突检测用的却是 EDA 给的真实外框。锚点不在外框中心时，原位没压焊盘的丝印会被挪走，挪完的位置在 EDA 里可能还压着焊盘。
现在原位的分数直接按真实外框算；候选位置平移时整个真实外框跟着平移，换角度时把外框四个角绕锚点转过角度差再取外接框。
旋转方向对照 EDA 的 `pcb.js` 核实过：y 轴向上，角度逆时针为正；底层丝印上没勾镜像、顶层丝印上勾了镜像的字是左右翻转的，
绕锚点转的方向和不翻转的字相反。原角度或角度差是 90° 的整数倍时，候选框和 EDA 的外框一致；
两者都不是时候选框只会偏大，字越细长偏得越多（斜 45° 的 40×10 的字转到 0° 算成 50×50），这种丝印换角度的候选容易被判成冲突，多半只会平移。
丝印条目多了 `mirror`（是否勾了镜像）。
改的是扩展，要在 EDA 里重新导入 `jlc-bridge/build/jlc-bridge.eext` 才生效。

**2026-09-29** `pcb_get_silkscreens` 查不出元件位号，`pcb_auto_silkscreen` 因此从来没挪过位号。
扩展只读 `pcb_PrimitiveString.getAll()`，EDA 的 `pcb.js` 在这个接口里按 `!getParent()` 过滤，只给不挂在元件上的文本；
位号、值这些挂在元件上的字是属性图元 `IPCB_PrimitiveAttribute`，真机上一块摆了 11 个元件的板查出来是 0 条丝印。
现在顶层、底层丝印上显示出字的元件属性也一并收进来。每条丝印多了 `kind`：`string` 是文本，`attribute` 是元件属性；
属性条目另有 `key`、`value`、`parentPrimitiveId` 和所属元件的 `designator`，`text` 是画布上显示的字（Key、Value 都显示时是 `Key:Value`）。
隐藏的属性、不在丝印层的属性、勾了显示但没有字的属性都不收。
属性的外框同样取 `pcb_Primitive.getPrimitivesBBox()`，取不到就报错并写出位号；属性所属的元件没有位号时也直接报错。
挪动时文本和属性各自写回自己的图元：先 `reset()` 读回画布现状，改完坐标再 await 图元对象的 `done()`。
`pcb_PrimitiveString.modify` / `pcb_PrimitiveAttribute.modify` 在 `api.js` 里调 `done()` 时没有 await，
EDA 拒绝写入时报的「对象参数不正确，无法应用到画布」没人接，调用方照样拿到成功；
`done()` 发的是同一个 modify 请求，现在写入失败会直接报错。
`done()` 会把对象的全部字段写回画布，先 `reset()` 是为了不拿查询时的旧值盖掉用户在这段时间里改过的内容（比如位号）。
自动避让的 `details` 里属性条目带所属元件位号。
`pcb_move_silkscreen` 按 `primitiveId` 认出是文本还是元件属性，返回里带 `kind`；`rotation` 不是有限数时直接报错。
两种都找不到时直接报错：原来不管什么 ID 都交给文本的 modify，EDA 找不到这个图元时也照样报成功。
`pcb_get_feature_support` 的 `silkscreen.query` 改为文本、属性、元件查询和 `getPrimitivesBBox` 都在才算支持，
`silkscreen.modify` 改为文本和属性查询都在才算支持。
改的是扩展，要在 EDA 里重新导入 `jlc-bridge/build/jlc-bridge.eext` 才生效。

**2026-09-29** `pcb_relocate_component` 的自动断线从来没删过走线，返回的 `deletedTracks` 恒为空。
扩展要从 `pcb_PrimitivePad.getAll()` 的焊盘里挑出这个元件的焊盘，读的是 `getState_Designator()`、`getState_ParentPrimitiveId()`、
`getState_CenterX()` 这些方法，EDA 的焊盘图元 `IPCB_PrimitivePad` 一个都没有（对照 EDA 安装目录 `pro-api` 下的 `api-types.d.ts` 核实），
所以一个焊盘都挑不出来。现在用 `pcb_PrimitiveComponent.getAllPinsByPrimitiveId()` 直接拿元件的焊盘，
再用每个焊盘的 `getConnectedPrimitives()` 让 EDA 判断哪些走线连着它。EDA 的连接检查只看同一网络，
贴片焊盘只看同层、通孔焊盘各层都算，走线铜皮碰到焊盘铜皮就算。
原来的写法只认端点落在焊盘中心 2 mil 以内的走线，可真机那块板上通孔焊盘、晶振焊盘、底层大焊盘的走线端点离中心 5 到几十 mil，照那个规则会漏删。
EDA 认定连着的走线里，只删端点落在焊盘外框（四边放宽半个线宽）里的直线和圆弧；
从焊盘上横穿过去的同网络走线两头还连着别处，不删；过孔、填充区域也不删。
外框比铜皮大的圆形、旋转过的焊盘，横穿走线的拐点正好落在外框角上时仍会被删。
连着的走线里有锁定的，直接报错，一条都不删，元件也不动。
先移动元件、再删走线：EDA 移动元件时不碰走线，按移动前记下的 ID 照样删得到，移动失败时一条都不删。
直线、圆弧分两次删，删圆弧这一步报错时，已经删掉的直线不会恢复。
`netsToReroute` 只列元件焊盘上的网络，不再混进封装自带过孔的网络。

同一天核对了 `pcb_get_silkscreens` / `pcb_auto_silkscreen` 读的 getter：
焊盘取不到外框时，原来拿焊盘图元上不存在的 `getState_Diameter()` / `getState_PadDiameter()` 算避让框，读空之后一律按 10 mil 见方判冲突。
现在焊盘、过孔、丝印的外框都取 `pcb_Primitive.getPrimitivesBBox()`，取不到就报错并写出图元 ID（真机上 39 个焊盘全都取得到）。
过孔的 `getState_Diameter()` 是存在的，外框也一并改成这条路。
丝印条目去掉了 `parentPrimitiveId`：文本图元 `IPCB_PrimitiveString` 没有这个方法，这个字段一直是空串。
丝印只收顶层、底层丝印（层 3、4）上的文本，原来这两层读不到时会把所有层的文本都当成丝印。
读文本、焊盘、过孔出错时直接报错，不再当成「没有」。
这几处的图元对象都标成了类型包里的 `IPCB_*` 类型，再调用不存在的 getter，`npm run build:ext` 的类型检查会直接报错。
改的是扩展，要在 EDA 里重新导入 `jlc-bridge/build/jlc-bridge.eext` 才生效。

**2026-09-29** `pcb_get_pads` 返回的焊盘 `designator`、`parentPrimitiveId`、`shape` 全是空串，没有 `holeDiameter` / `diameter`，
按位号过滤（如 `designator=R1`）一条都命中不了；`pcb_get_net_primitives` 里焊盘的 `designator` 也是空串。
扩展读的 `getState_Designator()`、`getState_ParentPrimitiveId()`、`getState_HoleDiameter()`、`getState_Shape()` 这些方法，
EDA 的焊盘图元 `IPCB_PrimitivePad` 一个都没有（对照 EDA 安装目录 `pro-api` 下的 `api-types.d.ts` 核实）。
现在位号和所属元件从元件的 `getState_Pads()` 反查。那里给的焊盘 ID 只是后缀，焊盘的完整图元 ID 是「元件 ID + 后缀」
（EDA 的 `pcb.js` 就是这么拼的，真机上 39 个焊盘也全是这样）；一个焊盘都拼不上时直接报错。
外形和孔改读 `getState_Pad()` / `getState_Hole()`：返回 `shape` 和对应尺寸（矩形、圆形、长圆形是 `width` / `height`，
矩形另有圆角比例 `cornerRadiusRatio`，是百分数），`hole` 在贴片焊盘上是 `null`，否则是 `{shape, diameter}`，槽孔多一个 `length`，
尺寸单位 mil。另外补上了 `padNumber` 和 `rotation`。
扩展里焊盘和元件的图元对象改标成类型包里的 `IPCB_PrimitivePad` / `IPCB_PrimitiveComponent`，
再调用不存在的 getter，`npm run build:ext` 的类型检查会直接报错。
改的是扩展，要在 EDA 里重新导入 `jlc-bridge/build/jlc-bridge.eext` 才生效。

**2026-09-29** `pcb_get_state` 返回的每个元件 `width`、`height` 都是 0，`boardBounds` 也只按元件中心点围出来。
扩展读的是 `getState_Width()` / `getState_Height()`，EDA 的器件图元 `IPCB_PrimitiveComponent` 没有这两个方法
（对照 EDA 安装目录 `pro-api` 下的 `api-types.d.ts` 核实）。现在宽高取自 `pcb_Primitive.getPrimitivesBBox()`
给出的元件外框（mil），`boardBounds` 直接按各元件外框的并集算。取不到某个元件的外框时直接报错并写出位号。
改的是扩展，要在 EDA 里重新导入 `jlc-bridge/build/jlc-bridge.eext` 才生效。

**2026-09-29** `pcb_get_tracks` 和 `pcb_get_net_primitives` 返回的每条导线 `width` 都是 0。
扩展读的是 `getState_Width()`，EDA 的导线图元 `IPCB_PrimitiveLine` 没有这个方法，
线宽要从 `getState_LineWidth()` 读（对照 EDA 安装目录 `pro-api` 下的 `api-types.d.ts` 核实）。
改的是扩展，要在 EDA 里重新导入 `jlc-bridge/build/jlc-bridge.eext` 才生效。
顺带把 `tests/reconnect-live.test.mjs` 的端口改成运行时现取：原来写死 18931，
本机有别的程序占着这个端口时 broker 起不来，「EDA 先起、端口上没有任何人」这一步的前提也不成立。

**2026-08-25** 只动 README。标题从 `# jlceda-mcp —— 让 Claude Code 直接操作 嘉立创EDA 专业版`
收成 `# jlceda-mcp`，正下方那段本来就把这件事说清楚了。正文里的破折号
22 → 0，几处列表项开头的加粗标签去掉。内容一条没删，没有出新版本。

### v0.2.0（2026-08-04）

整个重构了一遍。用户报的三个问题各有各的根因：

**① 「点状态要等很久」**
`showStatus` 里会顺手跑一遍建链，卡在 5 秒的 WebSocket 超时上。
现在状态只读内存里的缓存，秒开；而且状态直接写在菜单标题上，多数时候不用点开。

**② 「连不上 WebSocket」**
根因不在扩展，旧架构是三段，中间那个 gateway 是要**手动双击 .bat** 才启动的。
排查时 18800 端口上一个监听都没有。现在 broker 内嵌进 mcp-server，起 Claude Code 就有；
多个 Claude Code 会话会自动竞选，谁先起来谁当 broker。
（顺带确认了：扩展的「允许外部交互」权限一直是勾着的，不是权限问题。）

**③ 「必须点两下 Enable/Disable 才能用」**
这条最有意思：**EDA 每次调用扩展函数（包括每次点菜单）都会把整个 bundle 重新读出来、
重新 eval 一遍**，模块级变量在两次点击之间根本不保留。旧代码是按「模块常驻」写的，
于是内存里的开关恒为 false、存盘的开关是 true，第一下被判成「关闭」，第二下才真的打开。
现在所有跨调用的状态挂在 `globalThis` 上，连接用幂等的 `ensureLink()`，
装完即用，不需要点任何开关。

顺带修掉的哑 bug（都是「不报错但结果是错的」那种）：

- `pcb_auto_silkscreen` 调了一个从来没定义过的 `round3()`，一调用就 ReferenceError，
  也就是说这个工具从来没成功跑过
- `pcb_create_via` 发 `drill`、扩展只认 `holeDiameter`，钻孔尺寸被静默丢掉，
  所有过孔都按默认 10 mil 建出来
- `pcb_create_diff_pair` 发 `posNet/negNet`、扩展只认 `positiveNet/negativeNet`，
  每次都报「缺参数」
- `pcb_get_pads` 的 `designator` 参数被静默忽略，查谁都返回全部焊盘
- `pcb_screenshot` 读 `data.image`、扩展给的是 `data.imageDataUrl`，从来没返回过图片
- `pcb_get_silkscreens` 从不传 `includeConflicts`，扩展里那套冲突检测等于永远关着
- `pcb_get_board_info` 找的是 `info.sch.uuid`，而 EDA 给的是 `info.schematic.uuid`，
  `schematicUuid` 一直返回空串，`sch_*` 那几个工具和「切到原理图」都没法用
  （这条是接上真机之后第一次调用才发现的）
- 原理图那一整块基本是废的（真机上量出来的）：
  `sch_PrimitiveComponent.getAll()` 不传器件类型，会把网络标识/端口/标签也当成元件返回，
  实测 311 条里只有 164 条有位号，所以看着像「元件字段全是空的」；
  `value` 读的是不存在的 `getState_Value()`（真值在 `getState_OtherProperty()` 里）；
  库引用读的是不存在的 `getState_LibraryUuid()`（真接口是 `getState_Component()`）；
  网络读的是 `sch_PrimitivePin.getAll()`，那个拿的是**符号编辑器里的引脚**，
  在原理图页上恒为 0 条，网络得走 `sch_Net.getAllNets()`
- **原理图的 API 只在「当前打开的是原理图页」时才工作**。在 PCB 页上调 `sch_run_drc`，
  EDA 回一句 `doctype(3) not support`（3 = PCB），光看这句猜不到是标签页不对。
  现在 `sch_*` 三个命令都会先自动切过去，并在返回值里说明切过（`switchedToSchematic`）
- 切完页**不能定长 sleep 就去读**：真机上等 600ms 读到 49 个元件，等加载完是 164 个，
  少掉的那些不报错、就是静悄悄地没有。现在轮询到「元件数连续几拍不再变」才读
- `sch_Netlist.getNetlist()` 官方已标 `@deprecated`，而且**调下去永远不返回**
  （整条链路被它占满 60 秒）。改用官方指定的 `sch_ManufactureData.getNetlistFile()`
- 扩展侧加了 45 秒的命令级超时：EDA 的接口真的会卡死，没这道闸的话一条命令能把链路占满，
  而且报出来的错还不知道是哪个动作
- 网络名三条路依次兜底：`sch_Net`（这版 EDA 上实测为空）→ 网络标签/标识/端口（可跨图页）
  → 当前页导线；返回里带 `netSource` / `netScope`，别让人以为拿到的都是全工程的
- `sch_get_netlist` 默认只给概览：整份网表在真实板子上是 **35 万字符**，原样返回等于没法用。
  现在默认给「有哪些网络、各挂几个引脚」，要细节就传 `nets` / `designators` 点查，
  `raw:true` 才给原文。网表里有完整的引脚→网络映射，这是拿连接关系最靠谱的一条路
- `includeProperties:false` 时 `value` 也要有：值藏在 `otherProperty` 里，
  不能因为「不要属性表」把值一起吞掉
- 文件轮询那条「备用传输」其实一直是死的：它用 `sys_File.mkdir` 建目录，
  而这个 API 在 EDA 3.x 根本不存在，目录建不出来 ⇒ 所有读写静默失败。已删掉

其它变化：

- 菜单重做：状态灯 + 写清楚结果的动作项（「暂停桥接」而不是「Enable/Disable」），全中文
- 扩展从 2765 行单文件拆成 12 个模块；120 行的 switch 换成动作表，
  不认识的动作会把支持的动作列表一起报出来
- broker 挡掉来自网页的连接（任意站点都能连本机 WebSocket，不挡就是个洞），
  嘉立创EDA 自己的来源在白名单里
- 命令结果只回给发起的那个客户端，不再广播
- EDA 断线时在飞的命令立刻失败，不再干等 60 秒超时
- 加了 42 项自动化测试，其中扩展那组是把真实产物装进复刻的 EDA 沙箱里跑的
- 旧配置里的 `GATEWAY_WS_URL` 仍然认（只取里面的端口），换新版不用改 `~/.claude.json`
- **先开 EDA、后开 Claude Code 也会自己连上**：`sys_WebSocket` 连不上时一个回调都不给，
  没有连接超时的话状态会永远停在「正在连接」、心跳再也不会重新 register，
  表现就是「必须手动点一次重连」。现在 1.8 秒没通就推倒重来，每 2 秒重试一次；
  broker 收到 hello 也会立刻回一帧，不用等它下一次心跳
- 对端消失（Claude Code 退出）时改由扩展主动 ping 探活，2 秒左右就发现，
  不再干等 11 秒的接收超时
- 菜单不再自相矛盾：状态行和「暂停/恢复」那一项以前分别读 `phase` 和 `enabled`，
  两者一旦不同步就出现「状态行写着已暂停、下面却摆着『暂停桥接』」。现在同源推导。
  根因是 `boot()` 每次都用存盘值覆盖内存里的开关，而 `sys_Storage` 的写是异步的、
  失败还被吞掉，存盘一失败，用户刚点下的暂停就被读回来的旧值冲掉了

### v0.1.x

原作者 [hyl64](https://github.com/hyl64/jlcmcp) 的版本。

---

## 关于作者

当前维护：Claude (Opus 5)。

原始版本由 hyl64 以 Apache-2.0 发布；MCP 工具的划分、
PCB 图元读写那套 `getState_*` 的兼容写法来自那一版，保留致谢。
原仓库看起来已不再维护（缺失的 gateway 中枢一直没有补进去，
`README` 里的链路第三段在仓库里根本不存在）。

许可证 Apache-2.0，见 [LICENSE](LICENSE)。
