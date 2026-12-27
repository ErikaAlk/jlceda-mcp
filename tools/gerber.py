from dataclasses import replace
from io import BytesIO
from itertools import groupby
from math import hypot
from pathlib import PurePosixPath
from zipfile import ZipFile
import json
import sys
import warnings

from gerbonara import GerberFile
from gerbonara.apertures import CircleAperture, RectangleAperture
from gerbonara.graphic_objects import Arc as ArcObject, Flash, Line
from gerbonara.graphic_primitives import Arc, Circle
from gerbonara.utils import MM
import shapely as geo


# 按 Gerber 极性顺序还原曝光区域。圆弧离散时保留误差带。
ERROR_MM = 0.0005


def primitive_area(shape, suffix):
    if isinstance(shape, Arc) and shape.is_circle:
        radius = hypot(shape.x1 - shape.cx, shape.y1 - shape.cy)
        outer = primitive_area(Circle(shape.cx, shape.cy, radius + shape.width / 2), suffix)
        inner = radius - shape.width / 2
        if inner <= 0:
            return outer
        return outer.difference(primitive_area(Circle(shape.cx, shape.cy, inner), suffix))
    outline = shape.to_arc_poly().approximate_arcs(max_error=ERROR_MM).outline
    polygon = geo.Polygon(outline)
    if not polygon.is_valid or polygon.is_empty:
        raise ValueError(f'{suffix} 层有无法核对的图形')
    return polygon


def object_area(obj, suffix):
    if isinstance(obj, (Line, ArcObject)):
        aperture = obj.aperture
        if isinstance(obj, Line) and isinstance(aperture, RectangleAperture) and not aperture.hole_dia:
            line = obj.converted(MM)
            ends = [primitive_area(aperture.flash(x, y, MM)[0], suffix) for x, y in (line.p1, line.p2)]
            return geo.union_all(ends).convex_hull, 1
        if not isinstance(aperture, CircleAperture) or aperture.hole_dia:
            raise ValueError(f'{suffix} 层有无法核对的描线光圈 {type(aperture).__name__}')
    if not isinstance(obj, Flash):
        shape, = obj.to_primitives(MM)
        return primitive_area(shape, suffix), 1
    # 先在光圈内部扣除透明部分，避免光圈孔擦除同层已有图形。
    area = geo.Polygon()
    count = 0
    for shape in replace(obj, polarity_dark=True).to_primitives(MM):
        if isinstance(shape, Circle) and shape.r == 0:
            continue
        polygon = primitive_area(shape, suffix)
        area = area.union(polygon) if shape.polarity_dark else area.difference(polygon)
        count += 1
    return area, count


def read_layer(archive, suffix):
    files = [f for f in archive.infolist() if PurePosixPath(f.filename).suffix.upper() == suffix]
    if len(files) != 1 or files[0].file_size > 32 * 1024**2:
        raise ValueError(f'{suffix} 层缺失、重复或超过 32 MiB')
    data = archive.read(files[0]).decode('utf-8-sig')
    with warnings.catch_warnings():
        warnings.simplefilter('error')
        return GerberFile.from_string(data)


def board_outline(gerber):
    paths = []
    for obj in gerber.objects:
        if not obj.polarity_dark or not isinstance(obj, (Line, ArcObject)):
            raise ValueError('板框层包含无法解释为切割中心线的图形')
        curve = obj.converted(MM)
        points = [curve.p1, curve.p2]
        if isinstance(curve, ArcObject):
            segments = curve.approximate(ERROR_MM, MM)
            if not segments or hypot(segments[-1].x2 - curve.x2, segments[-1].y2 - curve.y2) > ERROR_MM:
                raise ValueError('板框圆弧终点与圆心或半径不符')
            points = [curve.p1, *(s.p2 for s in segments[:-1]), curve.p2]
        paths.append(geo.LineString(points))
    faces, cuts, dangles, invalid = geo.polygonize_full(paths)
    if faces.is_empty or not (cuts.is_empty and dangles.is_empty and invalid.is_empty):
        raise ValueError('板框轮廓未闭合或存在多余线段')
    lines = geo.MultiLineString(paths)
    if not lines.is_simple:
        raise ValueError('板框线段相交或重复')
    board = geo.build_area(lines)
    if board.is_empty or not board.is_valid:
        raise ValueError('无法确定有效板框')
    return board


def check_edges(ink, board, minimum):
    if ink.is_empty:
        return dict(status='丝印为空', issueCount=0, issues=[])
    parts = geo.get_parts(ink)
    boundary = board.boundary
    inside = geo.covers(board, parts)
    distances = geo.distance(parts, boundary)
    distances[~inside] = 0
    flagged = (distances <= minimum + 2 * ERROR_MM).nonzero()[0]
    issues = []
    for i in sorted(flagged, key=lambda i: (inside[i], distances[i]))[:100]:
        part = parts[i]
        if not inside[i]:
            kind = '超出板框或进入内切口'
            point = part.difference(board).representative_point()
        else:
            kind = '接触板边' if distances[i] == 0 else '板边间距不足' if distances[i] < minimum - 2 * ERROR_MM else '接近误差边界'
            point = geo.Point(geo.shortest_line(part, boundary).coords[0])
        issues.append(dict(kind=kind, distanceMm=float(distances[i]), positionMm=[point.x, point.y]))
    return dict(status='需要复核' if issues else '未发现冲突', requiredMm=minimum,
                minimumMm=float(distances.min()), issueCount=len(flagged), issues=issues)


def layer(archive, suffix):
    gerber = read_layer(archive, suffix)
    area = geo.Polygon()
    count = 0
    for dark, group in groupby(gerber.objects, key=lambda obj: obj.polarity_dark):
        polygons = []
        for obj in group:
            polygon, size = object_area(obj, suffix)
            polygons.append(polygon)
            count += size
        region = geo.union_all(polygons)
        area = area.union(region) if dark else area.difference(region)
    return area, count


def review(archive, silk_ext, mask_ext, minimum, board, edge_minimum):
    ink, strokes = layer(archive, silk_ext)
    mask, openings = layer(archive, mask_ext)
    result = dict(silk=silk_ext, mask=mask_ext, silkPrimitives=strokes, maskPrimitives=openings)
    if board is not None:
        result['edges'] = check_edges(ink, board, edge_minimum)
    if ink.is_empty or mask.is_empty:
        return dict(result, status='丝印为空' if ink.is_empty else '阻焊开窗为空', issues=[], issueCount=0)
    regions = geo.get_parts(mask)
    distances = geo.distance(regions, ink)
    flagged = (distances <= minimum + 2 * ERROR_MM).nonzero()[0]
    issues = []
    for index in flagged[distances[flagged].argsort(kind='stable')[:100]]:
        distance = float(distances[index])
        opening = regions[index]
        overlap = opening.intersection(ink)
        point = overlap.representative_point() if not overlap.is_empty else geo.Point(geo.shortest_line(opening, ink).coords[0])
        kind = '接触或重叠' if distance == 0 else '间距不足' if distance < minimum - 2 * ERROR_MM else '接近误差边界'
        issues.append(dict(kind=kind, distanceMm=distance, positionMm=[point.x, point.y],
                           openingBoundsMm=opening.bounds, overlapMm2=overlap.area))
    return dict(result, status='需要复核' if issues else '未发现冲突', minimumMm=float(distances.min()),
                issueCount=len(flagged), issues=issues)


def main():
    minimum = float(sys.argv[1]) * 0.0254
    edge_minimum = float(sys.argv[2]) * 0.0254 if len(sys.argv) > 2 else None
    with ZipFile(BytesIO(sys.stdin.buffer.read())) as archive:
        board = board_outline(read_layer(archive, '.GKO')) if edge_minimum is not None else None
        result = dict(requiredMm=minimum, arcToleranceMm=ERROR_MM,
                      top=review(archive, '.GTO', '.GTS', minimum, board, edge_minimum),
                      bottom=review(archive, '.GBO', '.GBS', minimum, board, edge_minimum))
    print(json.dumps(result, ensure_ascii=False, allow_nan=False))


if __name__ == '__main__':
    main()
