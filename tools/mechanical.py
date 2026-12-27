from pathlib import Path
import json
import sys
import cadquery as cq
import numpy as np
import trimesh
import vtk
import gmsh
import scipy
import skfem
from scipy.sparse import diags
from scipy.sparse.linalg import eigsh, splu
from skfem import Basis, MeshTri, MeshTet, ElementTriMorley, ElementVector, ElementTriP1, ElementTetP2, BilinearForm, asm
from skfem.helpers import dd, ddot, trace, dot
from skfem.models.elasticity import linear_elasticity
from skfem.models.poisson import mass


def require(value, message):
    if not value:
        raise ValueError(message)


def step(path):
    require(Path(path).suffix.lower() in ('.step', '.stp'), '需要 STEP 模型')
    obj = cq.importers.importStep(path)
    solids = obj.solids().vals()
    require(solids and all(s.isValid() and s.Volume() > 0 for s in solids), '需要有效的封闭实体')
    return cq.Compound.makeCompound(solids)


def preview(poly):
    mapper = vtk.vtkPolyDataMapper()
    mapper.SetInputData(poly)
    mapper.ScalarVisibilityOff()
    actor = vtk.vtkActor()
    actor.SetMapper(mapper)
    actor.GetProperty().SetColor(.12, .46, .53)
    renderer = vtk.vtkRenderer()
    renderer.SetBackground(.95, .97, .98)
    renderer.AddActor(actor)
    camera = renderer.GetActiveCamera()
    camera.SetPosition(1, -1.4, 1.25)
    camera.SetViewUp(0, 0, 1)
    camera.ParallelProjectionOn()
    win = vtk.vtkRenderWindow()
    win.SetOffScreenRendering(1)
    win.SetSize(1000, 800)
    win.AddRenderer(renderer)
    renderer.ResetCamera()
    win.Render()
    capture = vtk.vtkWindowToImageFilter()
    capture.SetInput(win)
    capture.Update()
    writer = vtk.vtkPNGWriter()
    writer.SetInputConnection(capture.GetOutputPort())
    writer.SetFileName('preview.png')
    writer.Write()
    win.Finalize()
    require(Path('preview.png').stat().st_size > 0, '预览生成失败')
    return str(Path('preview.png').resolve())


def inspect(p):
    if Path(p['file']).suffix.lower() == '.stl':
        obj = trimesh.load_mesh(p['file'], file_type='stl')
        require(obj.is_volume, 'STL 需要闭合、法向一致且体积为正')
        bounds, volume, center, count = obj.bounds, obj.volume, obj.center_mass, obj.body_count
        if p['preview']:
            reader = vtk.vtkSTLReader()
            reader.SetFileName(p['file'])
            reader.Update()
            poly = reader.GetOutput()
            require(poly.GetNumberOfCells() > 0, '无法读取 STL 预览网格')
    else:
        obj = step(p['file'])
        box = obj.BoundingBox()
        bounds = np.array([[box.xmin, box.ymin, box.zmin], [box.xmax, box.ymax, box.zmax]])
        volume, center, count = obj.Volume(), obj.Center().toTuple(), len(obj.Solids())
        if p['preview']:
            poly = obj.toVtkPolyData(.02, .12)
    result = dict(boundsMm=bounds.tolist(), sizeMm=(bounds[1]-bounds[0]).tolist(),
                  volumeMm3=float(volume), centerMm=list(center), bodies=int(count))
    if 'densityKgM3' in p:
        result['massG'] = float(volume*p['densityKgM3']*1e-6)
    if p['preview']:
        result['preview'] = preview(poly)
    return result


def clearance(p):
    a, b = step(p['file']), step(p['other'])
    rows = []
    n = p['samples'] if 'travel' in p else 1
    for t in np.linspace(0, 1, n):
        shift = np.array(p['offset']) + t*np.array(p.get('travel', [0, 0, 0]))
        moved = b.translate(tuple(shift))
        common = a.intersect(moved)
        require(common.isValid(), '求交失败')
        volume = sum(s.Volume() for s in common.Solids())
        gap = 0. if volume > 0 else a.distance(moved)
        rows.append(dict(offsetMm=shift.tolist(), gapMm=gap, overlapMm3=volume))
    return dict(samples=rows, minimumGapMm=min(r['gapMm'] for r in rows),
                passed=all(r['overlapMm3'] <= 1e-7 and r['gapMm'] >= p['minimumMm'] for r in rows))


def mesh(p, kind):
    obj = step(p['file'])
    require(len(obj.Solids()) == 1, '每次仿真只接受一个实体')
    box = obj.BoundingBox()
    solid = kind == 'solid'
    h = box.zlen
    size = p['meshMm']
    dim = 3 if solid else 2
    require(obj.Volume() / (1 if solid else h) / size**dim < 60000, '网格过密，请增大 meshMm')
    # 薄壁和细长件的体积不足以估计表面与边界的离散成本。
    limit = 10000 if solid else 45000
    edges = obj.Edges()
    require(len(edges) <= limit and sum(e.Length() for e in edges)/size <= limit*3,
            '边界离散规模过大，请增大 meshMm 或减少细小特征')
    require(obj.Area()/size**2 <= limit*(1.5 if solid else 3), '表面离散规模过大，请增大 meshMm')
    gmsh.initialize()
    gmsh.option.setNumber('General.Terminal', 0)
    gmsh.model.occ.importShapes(p['file'])
    gmsh.model.occ.synchronize()
    require(len(gmsh.model.getEntities(3)) == 1, '网格需要一个连续实体')
    if solid:
        tag = gmsh.model.getEntities(3)[0][1]
    else:
        faces = [t for _, t in gmsh.model.getEntities(2)
                 if abs(gmsh.model.getBoundingBox(2, t)[2]-box.zmax) < 1e-4]
        require(len(faces) == 1 and abs(gmsh.model.occ.getMass(2, faces[0])*h/obj.Volume()-1) < 1e-5,
                '平面模型需要等厚水平直拉伸件和单一顶面')
        tag = faces[0]
        # 同一竖直侧壁可由不同 STEP 导出器写成平面、圆柱面或样条面。
        top = max(obj.Faces(), key=lambda f: f.BoundingBox().zmin)
        prism = cq.Solid.extrudeLinear(top.outerWire(), top.innerWires(), cq.Vector(0, 0, -h))
        require(prism.isValid() and abs(prism.intersect(obj).Volume()/obj.Volume()-1) < 1e-5,
                '实体与顶面直拉伸轮廓不符，请使用 solid')
    gmsh.option.setNumber('Mesh.MeshSizeMax', size)
    gmsh.option.setNumber('Mesh.MeshSizeMin', size*.15)
    gmsh.option.setNumber('Mesh.MinimumCircleNodes', 12)
    # 逐维检查，在生成面或体单元之前拒绝超限的低维网格。
    for stage in range(1, dim+1):
        gmsh.model.mesh.generate(stage)
        require(len(gmsh.model.mesh.getNodes()[0]) <= (limit if solid else limit*4),
                '边界或表面网格过密，请增大 meshMm')
    tags, coords, _ = gmsh.model.mesh.getNodes()
    indices, mapping = np.unique(gmsh.model.mesh.getElementsByType(4 if solid else 2, tag)[1], return_inverse=True)
    require(0 < len(indices) <= limit, '节点数量超出范围，请增大 meshMm 或减少细小特征')
    points = coords.reshape(-1, 3)[np.argsort(tags)[np.searchsorted(np.sort(tags), indices)]]
    gmsh.finalize()
    cls = MeshTet if solid else MeshTri
    domain = cls(np.ascontiguousarray(points[:, :dim].T*.001),
                 np.ascontiguousarray(mapping.reshape(-1, dim+1).T))
    return domain, h*.001, obj.Volume()


@BilinearForm
def vector_mass(u, v, w):
    return dot(u, v)


def system(p, kind, domain, thickness):
    E, nu = p['youngMPa']*1e6, p['poisson']
    if kind == 'plate':
        @BilinearForm
        def bend(u, v, w):
            return (1-nu)*ddot(dd(u), dd(v)) + nu*trace(dd(u))*trace(dd(v))
        basis = Basis(domain, ElementTriMorley())
        K = asm(bend, basis)*E*thickness**3/(12*(1-nu**2))
        M = asm(mass, basis)*thickness
    else:
        solid = kind == 'solid'
        # 一次四面体在薄壁弯曲中偏硬，实体使用带边中点的二次单元。
        if solid:
            require(3*(domain.nvertices+domain.nedges) <= 42000, '实体自由度超过 42000，请增大 meshMm')
        basis = Basis(domain, ElementVector(ElementTetP2() if solid else ElementTriP1()))
        lam = E*nu/((1+nu)*(1-2*nu)) if solid else E*nu/(1-nu**2)
        factor = 1 if solid else thickness
        K = asm(linear_elasticity(lam, E/(2*(1+nu))), basis)*factor
        M = asm(vector_mass, basis)*factor
    return basis, K, M*p['densityKgM3']


def simulate(p):
    kind = p.get('model', 'snap')
    plate = kind == 'plate'
    snap = kind == 'snap'
    domain, h, volume = mesh(p, kind)
    basis, K, M = system(p, kind, domain, h)
    dofs = basis.nodal_dofs if plate else np.array(basis.split_indices())
    axes = [2] if plate else list(range(domain.dim()))
    xyz = basis.doflocs[:, dofs[0]].T*1000
    selected = []

    def select(box):
        low, high = np.array(box['min']), np.array(box['max'])
        require(np.all(low <= high), '区域最小坐标不能超过最大坐标')
        ids = np.flatnonzero(np.all((xyz >= low[:domain.dim()]-1e-6) &
                                    (xyz <= high[:domain.dim()]+1e-6), axis=1))
        require(len(ids), f'区域内没有网格节点，请核实坐标或网格大小 {box}')
        return ids

    def vector(v):
        require(all(x == 0 for i, x in enumerate(v) if i not in axes), '力或加速度包含模型不支持的方向')
        return np.array(v)[axes]

    fixed = np.zeros(basis.N, dtype=bool)
    for box in p['supports']:
        ids = select(box)
        fixed[dofs[:, ids]] = True
        if plate:
            # Morley 单元的边自由度为边法向斜率。
            edges = np.all(np.isin(domain.facets, ids), axis=0)
            fixed[basis.facet_dofs[:, edges]] = True
    free = np.flatnonzero(~fixed)
    held = bool(p['supports'])
    require(held or not (snap or p['forces'] or 'sweep' in p), '静载、扫频及卡扣计算需要固定支承')
    require(0 < len(free) <= 110000, '自由度超限或全部固定，请调整支承和网格')

    def active(box):
        ids = select(box)
        require(not fixed[dofs[:, ids]].any(), '载荷、质量、钩面或测量区域与固定节点重叠')
        selected.append(len(ids))
        return dofs[:, ids]

    extra = np.zeros(basis.N)
    for item in p['masses']:
        nodes = active(item['region'])
        extra[nodes] += item['grams']*.001/nodes.shape[1]
    M = M + diags(extra)
    direction = np.zeros(basis.N)
    direction[dofs[0]] = 1
    total = direction @ (M @ direction)
    nominal = volume*1e-9*p['densityKgM3']
    require(abs(total-sum(item['grams']*.001 for item in p['masses'])-nominal) <= nominal*.05,
            '网格与 CAD 体积偏差超过 5%，请减小 meshMm')
    k, m = [a[free][:, free].tocsc() for a in (K, M)]
    rigid = 0 if held else (6 if kind == 'solid' else 3)
    count = p['modes']+rigid
    require(count < len(free), '模态数量须小于自由度')
    # 自由体刚度矩阵奇异，负移位避开零特征值。按首个弹性特征值衡量刚体残差。
    values, shapes = eigsh(k, k=count, M=m, sigma=-1000., v0=np.random.default_rng(0).normal(size=len(free)))
    require((not rigid or np.max(abs(values[:rigid])) < values[rigid]*1e-5) and values[rigid] > 1.,
            f'请检查实体连接、材料和支承，最低特征值为 {values[:rigid+1]}')
    values, shapes = values[rigid:], shapes[:, rigid:]
    hz = np.sqrt(values)/(2*np.pi)
    result = dict(model=kind, nodes=len(xyz), elements=domain.nelements, freeDofs=len(free),
                  massG=total*1000, frequenciesHz=hz.tolist(), selectedNodes=selected)
    if not held:
        return result
    force = np.zeros(basis.N)
    for item in p['forces']:
        nodes = active(item['region'])
        force[nodes] += vector(item['newtons'])[:, None]/nodes.shape[1]
    displacement = np.zeros(basis.N)
    if p['forces'] or snap:
        factor = splu(k)
        displacement[free] = factor.solve(force[free])
    if p['forces']:
        norms = np.linalg.norm(displacement[dofs], axis=0)
        result.update(maxDisplacementMm=norms.max()*1000, maxAtMm=xyz[norms.argmax()].tolist())
    hooks = []
    if snap:
        unit = np.zeros(basis.N)
        for hook in p['hooks']:
            nodes = active(hook['region'])
            v = np.array(hook['direction'])
            require(np.linalg.norm(v) > 0, '卡扣张开方向不能为零')
            require(not unit[nodes].any(), '两处扣钩区域不能重叠')
            v = v/np.linalg.norm(v)
            unit[nodes] = v[:, None]/nodes.shape[1]
            hooks.append(nodes)
        u = np.zeros(basis.N)
        u[free] = factor.solve(unit[free])
        push = p['travelMm']*.001*len(hooks)/(unit@u)
        gradient = basis.interpolate(u*push).grad.mean(axis=-1)
        strain = np.linalg.eigvalsh(((gradient+gradient.swapaxes(0, 1))/2).transpose(2, 0, 1))
        tips = np.concatenate(hooks, axis=1)
        opening = np.linalg.norm(displacement[tips], axis=0).max()*1000
        result.update(pushPerHookN=push, peakStrainPct=abs(strain).max()*100,
                      staticTipMm=opening, remainingMm=p['engagementMm']-p['allowanceMm']-opening)
    if 'sweep' in p:
        sweep = p['sweep']
        low, high = sweep['fromHz'], sweep['toHz']
        require(low < high, '扫频上限必须高于下限')
        probe = active(sweep['probe'])
        if snap:
            probe = np.concatenate([probe, tips], axis=1)
        require(probe.size <= 5000, '测量节点过多，请缩小测量区域')
        acceleration = np.zeros(basis.N)
        acceleration[dofs] = vector(sweep['accelerationG'])[:, None]*9.80665
        require(acceleration.any(), '激励加速度不能为零')
        freq = np.unique(np.r_[np.linspace(low, high, sweep['samples']), hz[(hz >= low) & (hz <= high)]])
        omega = 2*np.pi*freq
        modal = (shapes.T @ ((M @ acceleration)[free]))[:, None]
        response = modal/(values[:, None]-omega**2+2j*sweep['damping']*np.sqrt(values[:, None])*omega)
        view = shapes[np.searchsorted(free, probe.ravel())]
        peaks = []
        for block in np.array_split(response, (len(freq)+63)//64, axis=1):
            u = (view @ block).reshape(*probe.shape, -1)
            peaks.extend(np.linalg.norm(u, axis=0).max(axis=0)*1000)
        peak = max(peaks)
        result.update(peakRelativeMm=peak, peakHz=freq[np.argmax(peaks)], coversBand=bool(hz[-1] >= high))
        if snap:
            result['remainingMm'] -= peak
    if snap:
        result['positiveMargin'] = bool(result['remainingMm'] > 0)
    return result


def main():
    p = json.loads(Path('input.json').read_text(encoding='utf8'))
    op = p['operation']
    if op == 'status':
        result = dict(python=sys.executable, versions={lib.__name__: lib.__version__
                      for lib in (cq, np, gmsh, trimesh, scipy, skfem, vtk)})
    else:
        result = {'inspect': inspect, 'clearance': clearance, 'simulate': simulate, 'snap': simulate}[op](p)
    data = json.dumps(result, ensure_ascii=False, allow_nan=False, indent=2, default=lambda n: n.item())
    Path('result.json').write_text(data, encoding='utf8')
    print(data)


if __name__ == '__main__':
    main()
