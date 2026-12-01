#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""把高德底图离线校准成"可走格子"路网。

为什么不在运行时认颜色：
  - 细路在 8px 格子里只有一两个像素，比例阈值一卡就漏；
  - 浅蓝场地会被当成水，建筑/水面又只是"加代价"，A* 为了近路照样穿；
  - 底图是静态的，两校区固定，完全可以离线做一次，人工检查后随仓库发布。

产物 map/roads.json：
  {
    "version": 1,
    "cellPx": 4,
    "attribution": "...",
    "campuses": {
      "1": { "width": 576, "height": 896, "mask": "<base64 bitmask>", "polygon": [...] },
      ...
    }
  }

运行：
  python tools/build_roads.py
  python tools/build_roads.py --ascii        # 额外打印 72 列的格子图，方便人工核对
"""

import argparse
import base64
import json
import math
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

ROOT = Path(__file__).resolve().parent.parent
MAP_JSON = ROOT / "map" / "map.json"
OUT_JSON = ROOT / "map" / "roads.json"

# 山东理工大学两个校区在 OSM 里的校园边界（WGS84，已用 Nominatim/Overpass 核对）。
# 底图 bbox 比校园大得多；不裁掉外围，路线就会沿着城市道路绕校园一圈。
CAMPUS_POLYGONS = {
    1: [
        (36.8146545, 118.0047193),
        (36.8150470, 117.9998266),
        (36.8159911, 117.9880606),
        (36.8150603, 117.9879212),
        (36.8133618, 117.9876669),
        (36.8112295, 117.9873476),
        (36.8062715, 117.9866052),
        (36.8045087, 118.0039894),
        (36.8102090, 118.0043995),
        (36.8146545, 118.0047193),
    ],
    2: [
        (36.8102633, 118.0332018),
        (36.8102720, 118.0311176),
        (36.8135983, 118.0311390),
        (36.8135782, 118.0359682),
        (36.8076082, 118.0359287),
        (36.8076200, 118.0331842),
        (36.8102633, 118.0332018),
    ],
}

# 东校区底图中心在 118.041，OSM 校园多边形只到 118.036。服务端打卡点如果落在
# 底图东侧，只裁 OSM 多边形就会整条自动规划失败。这里把“校准范围”扩到
# 118.031–118.047 / 36.8055–36.8138，但 OSM 校园核心仍然单独标出来：
# 核心内路格代价 10，核心外路格代价 32，A* 会优先走校园内部，只有端点真在
# 外面时才用外围道路，不会没事绕着城市道路跑。
EXTENDED_POLYGONS = {
    1: CAMPUS_POLYGONS[1],
    2: [
        (36.8138000, 118.0310000),
        (36.8138000, 118.0470000),
        (36.8055000, 118.0470000),
        (36.8055000, 118.0310000),
        (36.8138000, 118.0310000),
    ],
}

# 实际 11/12 舍在底图东侧、OSM 校园东北角外（约 118.0045–118.0095 /
# 36.8118–36.8162，按用户圈出的实际楼区叠图定位）。OSM 东边界只到 118.0047，
# 底图裁剪时这一带被切掉，开启吸附后就全是不可走格。
# 核心仍是 OSM 校园，扩展区代价更高，只用于把宿舍和校园主路网接起来。
EXTRA_ROAD_POLYGONS = {
    1: [[
        (36.8118, 118.0045),
        (36.8162, 118.0045),
        (36.8162, 118.0095),
        (36.8118, 118.0095),
        (36.8118, 118.0045),
    ]],
    2: [],
}

CELL_PX = 4          # 每个格子 4px（约 2.5m），足够保住 2px 的细路
ROAD_COLOR_MIN = 250  # 高德路面几乎是纯白；底图空地是 248/248/240，不能一起收
YELLOW_ROAD_MIN = 190


def load_campus_meta():
    with open(MAP_JSON, "r", encoding="utf-8") as f:
        return json.load(f)["campuses"]


def latlng_to_px(lat, lng, meta, width, height):
    x = (lng - meta["west"]) / (meta["east"] - meta["west"]) * width
    y = (meta["north"] - lat) / (meta["north"] - meta["south"]) * height
    return x, y


def road_mask(img):
    """只取路面：亮白/浅灰，外加高德的浅黄主干道。"""
    arr = np.asarray(img.convert("RGB")).astype(np.int16)
    r, g, b = arr[:, :, 0], arr[:, :, 1], arr[:, :, 2]
    mx = np.maximum(np.maximum(r, g), b)
    mn = np.minimum(np.minimum(r, g), b)
    sat = np.where(mx == 0, 0.0, (mx - mn) / np.maximum(mx, 1))

    white = (mn >= ROAD_COLOR_MIN - 3) & (mx >= ROAD_COLOR_MIN) & (sat <= 0.10)
    # 高德主干道：偏黄、红绿高蓝低；和米色建筑的区别是黄得更多、饱和更高
    yellow = (r >= YELLOW_ROAD_MIN) & (g >= 158) & (b <= 168) & ((r - b) >= 42) & ((g - b) >= 22)
    # 248/248/248 是中性灰的路面/铺装；248/248/240 是带黄调的底图空地，
    # 用饱和度把两者分开，避免把整片空地收成可走广场。
    gray = (mx >= 244) & (mx < 250) & (sat <= 0.025) & (mn >= 240)
    mask = white | yellow | gray
    return mask.astype(np.uint8)


def remove_building_blobs(mask):
    """白色屋顶/大片浅色铺装会被误当路：用局部白密度把"成片"的区域抠掉。"""
    im = Image.fromarray((mask * 255).astype(np.uint8), mode="L")
    # 9x9 邻域白占比；细路即使 3px 宽，密度也远低于 0.6
    density = np.asarray(im.filter(ImageFilter.BoxBlur(4))).astype(np.float32) / 255.0
    blob = density >= 0.72
    if blob.any():
        # 把 blob 稍微放大，连同屋顶边缘一起抠掉
        blob_img = Image.fromarray((blob * 255).astype(np.uint8), mode="L").filter(ImageFilter.MaxFilter(5))
        blob = np.asarray(blob_img) > 127
        mask = mask & (~blob).astype(np.uint8)
    return mask


def clip_to_polygon(mask, meta, polygon, width, height):
    poly_px = [latlng_to_px(lat, lng, meta, width, height) for lat, lng in polygon]
    clip = Image.new("L", (width, height), 0)
    ImageDraw.Draw(clip).polygon(poly_px, fill=255)
    return mask & (np.asarray(clip) > 0).astype(np.uint8)


def downsample_cells(mask, cell_px):
    h, w = mask.shape
    gh, gw = h // cell_px, w // cell_px
    block = mask[:gh * cell_px, :gw * cell_px].reshape(gh, cell_px, gw, cell_px)
    # 一个 4x4 块里只要有两个路面像素就算可走，保住 1~2px 的细路
    return (block.sum(axis=(1, 3)) >= 2).astype(np.uint8)


def clean_cells(cells):
    h, w = cells.shape
    # 去掉完全孤立的单格噪点（保留端点：至少 1 个邻居）
    padded = np.pad(cells, 1)
    nb = sum(
        padded[1 + dy:1 + dy + h, 1 + dx:1 + dx + w]
        for dy in (-1, 0, 1)
        for dx in (-1, 0, 1)
        if not (dx == 0 and dy == 0)
    )
    cells = np.where(cells & (nb >= 1), 1, 0).astype(np.uint8)
    # 闭运算：先膨胀一格补断点，再腐蚀回原宽度；不做纯膨胀，避免把路变粗后
    # A* 在建筑边上蹭过去。
    im = Image.fromarray((cells * 255).astype(np.uint8), mode="L")
    im = im.filter(ImageFilter.MaxFilter(3)).filter(ImageFilter.MinFilter(3))
    cells = (np.asarray(im) > 127).astype(np.uint8)
    # 小块噪点（广告牌、白色屋顶边角）直接丢掉；保留主路网和尽端支路
    cells = drop_small_components(cells, 8)
    return cells


def drop_small_components(cells, min_size):
    h, w = cells.shape
    seen = np.zeros_like(cells, dtype=bool)
    out = cells.copy()
    for y in range(h):
        for x in range(w):
            if not cells[y, x] or seen[y, x]:
                continue
            stack = [(x, y)]
            seen[y, x] = True
            pts = []
            while stack:
                cx, cy = stack.pop()
                pts.append((cx, cy))
                for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                    nx, ny = cx + dx, cy + dy
                    if 0 <= nx < w and 0 <= ny < h and cells[ny, nx] and not seen[ny, nx]:
                        seen[ny, nx] = True
                        stack.append((nx, ny))
            if len(pts) < min_size:
                for px, py in pts:
                    out[py, px] = 0
    return out


def largest_component(cells):
    h, w = cells.shape
    seen = np.zeros_like(cells, dtype=bool)
    best = 0
    best_pts = None
    for y in range(h):
        for x in range(w):
            if not cells[y, x] or seen[y, x]:
                continue
            stack = [(x, y)]
            seen[y, x] = True
            pts = []
            while stack:
                cx, cy = stack.pop()
                pts.append((cx, cy))
                for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                    nx, ny = cx + dx, cy + dy
                    if 0 <= nx < w and 0 <= ny < h and cells[ny, nx] and not seen[ny, nx]:
                        seen[ny, nx] = True
                        stack.append((nx, ny))
            if len(pts) > best:
                best = len(pts)
                best_pts = pts
    return best, best_pts


def components(cells):
    h, w = cells.shape
    seen = np.zeros_like(cells, dtype=bool)
    out = []
    for y in range(h):
        for x in range(w):
            if not cells[y, x] or seen[y, x]:
                continue
            stack = [(x, y)]
            seen[y, x] = True
            pts = []
            while stack:
                cx, cy = stack.pop()
                pts.append((cx, cy))
                for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                    nx, ny = cx + dx, cy + dy
                    if 0 <= nx < w and 0 <= ny < h and cells[ny, nx] and not seen[ny, nx]:
                        seen[ny, nx] = True
                        stack.append((nx, ny))
            out.append(pts)
    return out


def draw_line(cells, a, b):
    # 用 4 邻接折线，不要用只做 8 邻接的 Bresenham 斜线：
    # 斜着相邻的两格在组件 BFS（4 邻接）里仍然是断开的。
    x0, y0 = a
    x1, y1 = b
    sx = 1 if x0 < x1 else -1
    sy = 1 if y0 < y1 else -1
    while x0 != x1 or y0 != y1:
        if x0 != x1:
            x0 += sx
            cells[y0, x0] = 1
        if y0 != y1:
            y0 += sy
            cells[y0, x0] = 1
    cells[y0, x0] = 1


def nearest_pair(a, b, step=3):
    # 全程用距离平方比较；最后再开方返回，避免“平方和普通距离混比”
    best_d2 = float("inf")
    best_a = None
    best_b = None
    for ax, ay in a[::step]:
        for bx, by in b[::step]:
            d2 = (ax - bx) ** 2 + (ay - by) ** 2
            if d2 < best_d2:
                best_d2 = d2
                best_a = (ax, ay)
                best_b = (bx, by)
    return (best_d2 ** 0.5, best_a, best_b)


def keep_extra_components(cells, keep_mask, min_size=800, max_bridge=30):
    """保留主校园路网 + 与扩展区相交的大组件，并在最近处补一条短连接线。
    实际宿舍区在 OSM 多边形边界外，底图路网和校园主网之间可能有缺口；
    不补这条线，最大连通块会只保留校园、把宿舍区整个丢掉。"""
    comps = components(cells)
    if not comps:
        return cells
    comps.sort(key=len, reverse=True)
    main = comps[0]
    selected = [main]
    for p in comps[1:]:
        if len(p) < min_size:
            continue
        if any(keep_mask[y, x] for x, y in p[::2]):
            selected.append(p)
    out = np.zeros_like(cells)
    for p in selected:
        for x, y in p:
            out[y, x] = 1
    for p in selected[1:]:
        dist, pa, pb = nearest_pair(main, p)
        if dist <= max_bridge:
            draw_line(out, pa, pb)
            print(f"  连接扩展区路网：{pa} -> {pb}（{dist:.1f} 格）")
        else:
            print(f"  警告：扩展区组件距主路网 {dist:.1f} 格，超过 {max_bridge} 格，未连接")
    return out


def pack_mask(cells):
    flat = cells.reshape(-1).astype(np.uint8)
    packed = np.packbits(flat, bitorder="little")
    return base64.b64encode(packed.tobytes()).decode("ascii")


def ascii_preview(cells, cols=72):
    h, w = cells.shape
    rows = max(1, int(round(cols * h / w / 2)))
    for ry in range(rows):
        y0, y1 = ry * h // rows, (ry + 1) * h // rows
        line = []
        for rx in range(cols):
            x0, x1 = rx * w // cols, (rx + 1) * w // cols
            block = cells[y0:y1, x0:x1]
            line.append("#" if block.mean() >= 0.28 else ("+" if block.any() else "."))
        print("".join(line))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ascii", action="store_true", help="打印格子预览")
    args = ap.parse_args()

    campuses = load_campus_meta()
    out = {
        "version": 1,
        "cellPx": CELL_PX,
        "attribution": "底图 © 高德地图；校园边界 © OpenStreetMap contributors (ODbL)；可走格网离线人工校准",
        "campuses": {},
    }

    for cid, meta in campuses.items():
        cid = int(cid)
        image_path = ROOT / "map" / meta["image"]
        img = Image.open(image_path).convert("RGB")
        width, height = img.size
        print(f"\n== 校区 {cid} {meta['name']} {width}x{height} ==")

        road_pixels = remove_building_blobs(road_mask(img))
        print("  去成片白色后 %.1f%%" % (100.0 * road_pixels.mean()))
        core_mask = clip_to_polygon(road_pixels, meta, CAMPUS_POLYGONS[cid], width, height)
        mask = clip_to_polygon(road_pixels, meta, EXTENDED_POLYGONS[cid], width, height)
        extra_mask = np.zeros_like(mask)
        for poly in EXTRA_ROAD_POLYGONS.get(cid, []):
            extra_mask = extra_mask | clip_to_polygon(road_pixels, meta, poly, width, height)
        mask = mask | extra_mask
        print("  裁到校准边界后 %.1f%%（其中校园核心 %.1f%%）" % (
            100.0 * mask.mean(), 100.0 * core_mask.mean()))

        cells = downsample_cells(mask, CELL_PX)
        cells = clean_cells(cells)
        extra_cells = downsample_cells(extra_mask, CELL_PX)
        if extra_cells.any():
            cells = keep_extra_components(cells, extra_cells)
            comp = int(cells.sum())
            pts = None
        else:
            comp, pts = largest_component(cells)
            # 只保留最大连通块：小碎片会让吸附点落到一条死路上，A* 必然失败。
            # 校园里真正连不到主路网的独立场地，本来也不该参与"自动经过"。
            if pts:
                main = np.zeros_like(cells)
                for px, py in pts:
                    main[py, px] = 1
                cells = main
        core_cells = downsample_cells(core_mask, CELL_PX)
        core_cells = (core_cells & cells).astype(np.uint8)
        if EXTENDED_POLYGONS[cid] == CAMPUS_POLYGONS[cid] and not EXTRA_ROAD_POLYGONS.get(cid):
            core_cells = cells.copy()
        print(f"  格子 {cells.shape[1]}x{cells.shape[0]}，可走 {int(cells.sum())}，主连通块 {comp}，核心 {int(core_cells.sum())}")
        ys, xs = np.nonzero(cells)
        if len(xs):
            print(f"  连通块范围 x[{xs.min()},{xs.max()}] y[{ys.min()},{ys.max()}]")

        if args.ascii:
            print("  --- 预览（# 密，+ 稀）---")
            ascii_preview(cells)

        out["campuses"][str(cid)] = {
            "width": int(cells.shape[1]),
            "height": int(cells.shape[0]),
            "polygon": [[round(lat, 7), round(lng, 7)] for lat, lng in EXTENDED_POLYGONS[cid]],
            "extraPolygons": [[[round(lat, 7), round(lng, 7)] for lat, lng in poly]
                              for poly in EXTRA_ROAD_POLYGONS.get(cid, [])],
            "corePolygon": [[round(lat, 7), round(lng, 7)] for lat, lng in CAMPUS_POLYGONS[cid]],
            "mask": pack_mask(cells),
            "core": pack_mask(core_cells),
        }

    OUT_JSON.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"\n写入 {OUT_JSON}（{OUT_JSON.stat().st_size} 字节）")


if __name__ == "__main__":
    main()