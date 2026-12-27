# 本机结构仿真

已有模型时可直接调用 MCP，无需启动 EDA。设计新外壳可先用 [pcb_create_enclosure](enclosure.md)，把返回的 directory 与 base.step、lid.step、assembly.step 分别拼成绝对路径。模型来自其他 CAD 软件时也可以使用这些工具。

## 安装与验证

在仓库根目录执行。已有 Python 3.12 环境时保留环境，直接安装依赖。Linux 和 macOS 使用 `.project/cad/bin/python`。也可以把 MCP 服务的 `JLC_CAD_PYTHON` 配置为已装依赖的 Python 解释器绝对路径。

```powershell
uv venv --python 3.12 .project/cad
uv pip install --python .project/cad/Scripts/python.exe -r tools/mechanical-requirements.txt
npm run build
node --test tests/mechanical.test.mjs
```

重启 MCP 服务，用 `mech_status` 传入 `{}` 查看实际解释器和模块版本。已有连接的客户端需要重新加载工具列表。仿真脚本随服务端运行，扩展无需重新安装。模型保存在 MCP 所在的计算机上。每个进程同时接受一个计算，单次最长 180 秒，客户端超时需覆盖计算时间。

每次调用在 `.project/simulations/run-*` 下保存输入 input.json，成功后保存 result.json，返回值中的 directory 是本次目录。输入模型保持原位，需要另行保留对应版本。使用本地绝对路径，单文件最大 100 MiB。坐标和尺寸为毫米，坐标原点沿用模型。STL 按毫米解释。

## 查看模型和试装

用 `mech_inspect` 读取 STEP、STP 或闭合 STL。返回包围盒 boundsMm、尺寸 sizeMm、实体数量 bodies、体积 volumeMm3 和均质质心 centerMm。指定密度后返回 massG。启用 preview 会用 VTK 生成 PNG。多实体模型按各实体体积累加，重叠部分会重复计入。

```json
{"file":"D:/cad/lid.step","preview":true,"densityKgM3":1070}
```

用 `mech_clearance` 检查两个 STEP。固定 file，将 other 从 offset 移动到 offset 加 travel 的位置，均匀采样并包含两端。省略 travel 时只检查 offset，默认偏移为零。每个位置返回间隙 gapMm 和交叠体积 overlapMm3。任一交叠超过 0.0000001 mm³ 或间隙小于 minimumMm 时，passed 为 false。默认允许接触。离散采样会漏掉两点之间的碰撞，窄槽和小卡扣应减小步长。旋转、材料变形和摩擦需要另行检查。

```json
{"file":"D:/cad/base.step","other":"D:/cad/lid.step","offset":[0,0,5],"travel":[0,0,-5],"samples":21,"minimumMm":0}
```

## 板件和外壳

`mech_simulate` 接受单个封闭 STEP 实体。plate 使用 Morley 三角形薄板单元，适用于等厚、平行 XY 平面、有单一顶面的直拉伸板，只计算 Z 向弯曲。solid 使用二次四面体，适用于带螺丝柱、加强筋或壁厚变化的外壳。装配体请分件计算，支承和连接需根据实际情况设置。

只求自由模态时可省略 supports。求解会排除板件的三个或实体的六个刚体模态。下面给出等效均质板的示例参数，实际板材应采用自己的数据。

```json
{"file":"D:/cad/Board.step","model":"plate","meshMm":2,"youngMPa":20000,"poisson":0.15,"densityKgM3":1850,"modes":8}
```

下例使用 `pcb_create_enclosure` 输入 `{"board":{"width":30,"height":15},"above":5,"below":3}` 生成的上盖。将 lid.step 路径替换为实际路径。左端固定，右端附加 2 g 质量和 1 N 向下载荷，同时计算基座扫频。可把 model 改为 plate 交叉检查这块等厚盖板。

```json
{
  "file":"D:/cad/lid.step","model":"solid","meshMm":1.5,
  "youngMPa":1600,"poisson":0.36,"densityKgM3":1070,
  "supports":[{"min":[-3,-3,4],"max":[-1,18,8]}],
  "masses":[{"region":{"min":[31,-3,4],"max":[33,18,8]},"grams":2}],
  "forces":[{"region":{"min":[31,-3,4],"max":[33,18,8]},"newtons":[0,0,-1]}],
  "sweep":{"fromHz":1,"toHz":500,"damping":0.03,"accelerationG":[0,0,1],
           "probe":{"min":[31,-3,4],"max":[33,18,8]}}
}
```

- youngMPa、poisson、densityKgM3 分别为弹性模量、泊松比和密度。supports 是完全固定的区域。区域用包含边界的 min 和 max 坐标指定，平面模型忽略 Z 坐标。forces 和 masses 中每项都是区域总量，按选中的节点均分。选区为空或载荷与支承重叠会报错。
- frequenciesHz 为固有频率，massG 包含附加质量。静载返回最大节点位移 maxDisplacementMm 及坐标 maxAtMm。sweep 中的 damping 为阻尼比，accelerationG 为各轴基座加速度，以重力加速度为单位。扫频默认 400 点，外加频带内各阶固有频率。peakRelativeMm 是测量区域相对基座的位移幅值上界估计，peakHz 是对应采样频率。
- coversBand 为 false 时，最高计算模态低于扫频上限。增大 modes（默认 8，最多 30）或缩小频段后再判断。覆盖频带仍需复核截断误差。网格过密时先调大 meshMm。三维上限 42000 个总自由度，平面上限 45000 个顶点，求解上限 110000 个自由度。建议至少使用两种网格比较关键结果。

## 弹性卡扣

`mech_snap` 用 XY 平面应力计算等厚、平放且在平面内弯曲的单臂或双臂卡扣。先用 mech_inspect 和 CAD 确认弹臂方向与扣钩位置。以下为双臂示例，选区和尺寸必须换成实际模型的数据。supports 固定横梁中部，两处 hooks 向外等力张开。此例另加轴向拉力和横向扫频。

```json
{
  "file":"D:/cad/MotorClip.step","meshMm":0.2,"youngMPa":1600,"poisson":0.36,"densityKgM3":1070,
  "supports":[{"min":[-2,-2,0],"max":[2,-0.001,3]}],
  "hooks":[
    {"region":{"min":[6.19,16.749,0],"max":[7.26,16.751,3]},"direction":[1,0]},
    {"region":{"min":[-7.26,16.749,0],"max":[-6.19,16.751,3]},"direction":[-1,0]}
  ],
  "forces":[
    {"region":{"min":[6.19,16.749,0],"max":[7.26,16.751,3]},"newtons":[0,0.4905,0]},
    {"region":{"min":[-7.26,16.749,0],"max":[-6.19,16.751,3]},"newtons":[0,0.4905,0]}
  ],
  "travelMm":1.2,"engagementMm":1.05,"allowanceMm":0.4,"modes":10,
  "sweep":{"fromHz":10,"toHz":1734,"samples":1725,"damping":0.02,"accelerationG":[5,0,0],
           "probe":{"min":[6.19,16.749,0],"max":[7.26,16.751,3]}}
}
```

travelMm 是装入所需的平均单侧张开量，pushPerHookN 是沿张开方向的单钩力，peakStrainPct 是装入时的峰值主应变绝对值百分比。剩余咬合量 remainingMm 从单侧设计值 engagementMm 中扣除活动和制造余量 allowanceMm、钩面静位移模长以及扫频峰值。扫频测量包括所有钩面和 probe。省略 forces 或 sweep 时对应贡献为零。positiveMargin 只判断计算余量是否为正。

以上计算采用小变形线弹性和均质材料假设。实物还受打印方向、温度、间隙、连接方式、接触摩擦和疲劳影响。用实测数据校正边界条件，分别记录装配、振动和反复拆装的验证结果。
