# 按 PCB 板框生成上下盖

在仓库根目录安装独立的建模环境。Windows 使用以下命令，Linux 和 macOS 将第二条命令的解释器路径换成 `.project/cad/bin/python`。

```powershell
uv venv --python 3.12 .project/cad
uv pip install --python .project/cad/Scripts/python.exe -r tools/mechanical-requirements.txt
```

已有对应环境时，可将 MCP 服务的 `JLC_CAD_PYTHON` 指向解释器绝对路径。建模全部在本机进行，无需启动 EDA。

生成后可直接[调用仿真工具](mechanical.md)。用 `mech_clearance` 检查 base.step 和 lid.step，用 `mech_simulate` 分别计算上下盖的载荷响应。assembly.step 用于整体查看。

## 调用 pcb_create_enclosure

在已打开的 PCB 上可传 `"board":{"documentUuid":"当前 PCB 标识","mountingHole":3.2,"postDiameter":6}`。自动识别单条闭合直线多边形以及直径相差不超过 0.01 毫米的非金属化圆孔。多段圆弧板框请自行提供毫米顶点。上盖开孔可传 `"lidOpenings":[{"x":15.24,"y":14,"width":12,"height":8}]`，位置为开孔中心。上盖及侧壁开孔应计入插头外壳与拔插空间。

从 PCB 设计取实际板框、安装孔和接口位置。`pcb_get_state` 的 `boardBounds` 根据元件范围估算，无法反映准确板边。所有参数使用毫米，EDA 的 mil 数值乘以 0.0254。以 PCB 顶面为 z = 0，向上为正。

```json
{
  "board": {"width": 60, "height": 40},
  "thickness": 1.6,
  "above": 12,
  "below": 4,
  "wall": 2,
  "clearance": 0.5,
  "posts": [
    {"x": 12, "y": 5, "diameter": 6, "hole": 3.2},
    {"x": 55, "y": 6, "diameter": 6, "hole": 3.2}
  ],
  "openings": [{"edge": 0, "offset": 30, "width": 10, "height": 5, "z": 0}]
}
```

矩形左下角为原点，从下边开始逆时针编号。异形板将 `board` 换成以下对象，按实际坐标依次连接各顶点，最后自动闭合。支持单条简单多边形轮廓，圆弧需用折线近似。

```json
{"points":[{"x":0,"y":0},{"x":60,"y":0},{"x":60,"y":40},{"x":35,"y":40},{"x":35,"y":20},{"x":10,"y":20}]}
```

- `above` 和 `below` 分别从 PCB 顶面和底面量到对应盖板内表面，需计入元件高度和装配余量。`wall` 同时指定侧壁和盖板厚度，`clearance` 指定板边到内壁的水平间距。
- `posts` 对应已有的 PCB 安装孔。上下柱分别贴住板的两面，贯通孔供长螺丝配合螺母固定。省略时需另行固定 PCB 和上盖。
- `openings` 在侧壁切出矩形通孔。`edge` 从 0 开始，`offset` 沿该边从起点量到开口中心。`z` 表示开口底边高度。示例在下边中点开出 10 × 5 mm 的窗口。

## 取回并修改模型

每次调用都在仓库的 `.project/enclosures/` 下新建独立目录。返回结果中的 `directory` 是其绝对路径。修改 `parameters.json` 的内容并作为工具参数重新调用，即可生成另一组模型。

- `assembly.step` 包含按装配位置放置的上下盖两个实体。
- `base.step`、`lid.step` 可在 CAD 软件中继续编辑。`base.stl`、`lid.stl` 用于切片，导入后按毫米设置单位并选择打印朝向。

工具重新载入 STEP 核实实体数量、几何有效性和体积，重新载入 STL 检查闭合、连通和体积。结果中的体积单位为立方毫米。生产前仍需依据实际器件检查螺丝柱周边空间、接口伸出量和装配公差。
