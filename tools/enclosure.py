import json
from math import dist, isclose
from pathlib import Path

import cadquery as cq
import trimesh
from shapely.geometry import Point, Polygon, box


def prism(polygon, z, height):
    return (cq.Workplane("XY", origin=(0, 0, z))
            .polyline(list(polygon.exterior.coords)[:-1]).close().extrude(height))


def outline(board, margin):
    result = board.buffer(margin, join_style="mitre")
    if result.geom_type != "Polygon" or result.interiors or not result.is_valid:
        raise ValueError("板框扩展后出现孤岛或孔，请核对内凹处和壁厚")
    return result


def opening_tool(vertices, opening, clearance, wall, floor, ceiling):
    index = opening["edge"]
    if not 0 <= index < len(vertices):
        raise ValueError(f"找不到编号为 {index} 的板边")
    a, b = vertices[index], vertices[(index + 1) % len(vertices)]
    length = dist(a, b)
    x, z = opening["offset"], opening["z"]
    width, height = opening["width"], opening["height"]
    if x - width / 2 < 0 or x + width / 2 > length or z < floor or z + height > ceiling:
        raise ValueError(f"开口超过第 {index} 号板边或上下盖内表面")
    dx, dy = (b[0] - a[0]) / length, (b[1] - a[1]) / length
    sign = 1 if Polygon(vertices).exterior.is_ccw else -1
    # 沿板边切向定位，沿外法线穿透侧壁。
    corners = [(a[0] + dx * u + sign * dy * v, a[1] + dy * u - sign * dx * v)
               for u, v in [(x - width / 2, 0), (x + width / 2, 0),
                            (x + width / 2, clearance + wall + 0.01),
                            (x - width / 2, clearance + wall + 0.01)]]
    return prism(Polygon(corners), z, height)


def build(params):
    spec = params["board"]
    if "points" in spec:
        vertices = [(p["x"], p["y"]) for p in spec["points"]]
    else:
        w, h = spec["width"], spec["height"]
        vertices = [(0, 0), (w, 0), (w, h), (0, h)]
    board = Polygon(vertices)
    if not board.is_valid or len(set(vertices)) != len(vertices) or board.area <= 0:
        raise ValueError("板框应为无自交、无重复顶点的简单多边形")
    wall, gap = params["wall"], params["clearance"]
    ceiling, below, thickness = params["above"], params["below"], params["thickness"]
    floor = -thickness - below
    inner = outline(board, gap)
    outer = outline(inner, wall)
    base = prism(outer, floor - wall, ceiling - floor + wall).cut(
        prism(inner, floor, ceiling - floor + 1))
    lid = prism(outer, ceiling, wall)
    for opening in params["openings"]:
        cutter = opening_tool(vertices, opening, gap, wall, floor, ceiling)
        before = base.val().Volume()
        base = base.cut(cutter)
        expected = opening["width"] * opening["height"] * wall
        if not isclose(before - base.val().Volume(), expected, rel_tol=1e-6, abs_tol=1e-7):
            raise ValueError(f"开口与转角或其他开口干涉，或未完全贯通侧壁 {opening}")

    posts = []
    for post in params["posts"]:
        x, y = post["x"], post["y"]
        radius, bore = post["diameter"] / 2, post["hole"] / 2
        center = Point(x, y)
        if bore >= radius or not board.contains(center) or center.distance(board.boundary) < radius:
            raise ValueError(f"螺丝柱外径必须大于孔径且完全位于板框内 {post}")
        if any(center.distance(point) <= radius + r for point, r in posts):
            raise ValueError(f"螺丝柱相交 {post}")
        posts.append((center, radius))
        # 上下柱分别贴合 PCB 两面，长螺丝穿过盖板、安装孔和底板。
        drill = cq.Workplane("XY", origin=(x, y, floor - wall - 1)).circle(bore).extrude(
            ceiling - floor + 2 * wall + 2)
        base = base.union(cq.Workplane("XY", origin=(x, y, floor)).circle(radius).extrude(below)).cut(drill)
        lid = lid.union(cq.Workplane("XY", origin=(x, y, 0)).circle(radius).extrude(ceiling)).cut(drill)
    for cut in params["lidOpenings"]:
        x, y = cut["x"], cut["y"]
        w, h = cut["width"] / 2, cut["height"] / 2
        window = box(x - w, y - h, x + w, y + h)
        if not inner.contains(window) or any(window.distance(c) <= r for c, r in posts):
            raise ValueError("上盖开口超出内壁或与螺丝柱相交")
        before = lid.val().Volume()
        lid = lid.cut(prism(window, ceiling - 1, wall + 2))
        if not isclose(before - lid.val().Volume(), 4 * w * h * wall, rel_tol=1e-6):
            raise ValueError("上盖开口重叠或未贯通")
    return base, lid


def export_step(name, part, count):
    path = Path(name + ".step")
    if path.exists() or path.is_symlink():
        raise FileExistsError(path)
    cq.exporters.export(part, str(path))
    opened = cq.importers.importStep(str(path))
    solids = opened.solids().vals()
    volume = sum(s.Volume() for s in solids)
    if (len(solids) != count or not all(s.isValid() and s.Volume() > 0 for s in solids)
            or not isclose(volume, part.val().Volume(), rel_tol=1e-6)):
        raise ValueError(f"{name} 的 STEP 实体数量、有效性或体积异常")
    return volume


def export_part(name, part):
    volume = export_step(name, part, 1)
    path = Path(name + ".stl")
    if path.exists() or path.is_symlink():
        raise FileExistsError(path)
    cq.exporters.export(part, str(path), tolerance=0.01, angularTolerance=0.08)
    mesh = trimesh.load_mesh(path)
    if not mesh.is_volume or mesh.body_count != 1 or not isclose(mesh.volume, volume, rel_tol=0.001):
        raise ValueError(f"{name} 的 STL 未闭合、存在分离实体或体积异常")
    return {"step": name + ".step", "stl": str(path), "volumeMm3": volume, "triangles": len(mesh.faces)}


def main():
    base, lid = build(json.loads(Path("parameters.json").read_text(encoding="utf-8")))
    result = {"directory": str(Path.cwd()), "parameters": "parameters.json",
              "base": export_part("base", base), "lid": export_part("lid", lid)}
    assembly = cq.Compound.makeCompound([base.val(), lid.val()])
    export_step("assembly", cq.Workplane(obj=assembly), 2)
    result["assembly"] = "assembly.step"
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
