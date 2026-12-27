from io import BytesIO
from itertools import groupby
from pathlib import PurePosixPath
from zipfile import ZipFile
import json
import sys
import warnings

from gerbonara import GerberFile
from gerbonara.utils import MM
import shapely as geo


# 按 Gerber 极性顺序还原曝光区域。圆弧离散时保留误差带。
ERROR_MM = 0.0005


def layer(archive, suffix):
    files = [f for f in archive.infolist() if PurePosixPath(f.filename).suffix.upper() == suffix]
    if len(files) != 1 or files[0].file_size > 32 * 1024**2:
        raise ValueError(f'{suffix} 层缺失、重复或超过 32 MiB')
    data = archive.read(files[0]).decode('utf-8-sig')
    with warnings.catch_warnings():
        warnings.simplefilter('error')
        gerber = GerberFile.from_string(data)
    shapes = (p for obj in gerber.objects for p in obj.to_primitives(MM))
    area = geo.Polygon()
    count = 0
    for dark, group in groupby(shapes, key=lambda p: p.polarity_dark):
        polygons = []
        for shape in group:
            outline = shape.to_arc_poly().approximate_arcs(max_error=ERROR_MM).outline
            polygon = geo.Polygon(outline)
            if not polygon.is_valid or polygon.is_empty:
                raise ValueError(f'{suffix} 层有无法核对的图形')
            polygons.append(polygon)
            count += 1
        region = geo.union_all(polygons)
        area = area.union(region) if dark else area.difference(region)
    return area, count


def review(archive, silk_ext, mask_ext, minimum):
    ink, strokes = layer(archive, silk_ext)
    mask, openings = layer(archive, mask_ext)
    result = dict(silk=silk_ext, mask=mask_ext, silkPrimitives=strokes, maskPrimitives=openings)
    if ink.is_empty or mask.is_empty:
        return dict(result, status='丝印为空' if ink.is_empty else '阻焊开窗为空', issues=[], issueCount=0)
    regions = geo.get_parts(mask)
    distances = geo.distance(regions, ink)
    issues = []
    for index in distances.argsort():
        distance = float(distances[index])
        if distance > minimum + 2 * ERROR_MM:
            break
        opening = regions[index]
        segment = geo.shortest_line(opening, ink)
        overlap = opening.intersection(ink)
        point = overlap.representative_point() if not overlap.is_empty else geo.Point(segment.coords[0])
        kind = '接触或重叠' if distance == 0 else '间距不足' if distance < minimum - 2 * ERROR_MM else '接近误差边界'
        issues.append(dict(kind=kind, distanceMm=distance, positionMm=[point.x, point.y],
                           openingBoundsMm=opening.bounds, overlapMm2=overlap.area))
    return dict(result, status='需要复核' if issues else '未发现冲突', minimumMm=float(distances.min()),
                issueCount=len(issues), issues=issues[:100])


def main():
    minimum = float(sys.argv[1]) * 0.0254
    with ZipFile(BytesIO(sys.stdin.buffer.read())) as archive:
        result = dict(requiredMm=minimum, arcToleranceMm=ERROR_MM,
                      top=review(archive, '.GTO', '.GTS', minimum),
                      bottom=review(archive, '.GBO', '.GBS', minimum))
    print(json.dumps(result, ensure_ascii=False, allow_nan=False))


if __name__ == '__main__':
    main()
