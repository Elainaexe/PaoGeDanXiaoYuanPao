/* ==========================================================================
 * road.js —— 从底图里认道路，然后用 A* 沿路规划
 *
 * 为什么这么做：
 *   底图是高德拼接的静态图，没有矢量路网。但这类图的配色是固定的：
 *   道路 = 纯白/浅黄，水面 = 蓝，绿地 = 绿，建筑 = 大片米灰。
 *   所以可以在运行时把底图画进 canvas，按像素分类出"可走格"，再在格子上跑 A*。
 *   这样"自动经过"就不会再拿直线穿楼穿湖。
 *
 * 约束：
 *   - 需要同源图片（HTTP/HTTPS 或 PWA 缓存）；file:// 下 canvas 会被污染，
 *     此时 buildGrid 会抛错，调用方退回直线连线，不影响其它功能。
 *   - 一次构建约 10~40ms，之后缓存在内存里。
 * ========================================================================== */
(function (global) {
  'use strict';

  var CELL_PX = 8;        // 每个格子对应底图 8px（约 5m）
  var SAMPLE_SCALE = 0.5; // 读像素时用 1/2 分辨率，够用且省内存

  var COST_ROAD = 10;
  var COST_OFF = 70;
  var COST_WATER = 400;
  var COST_OUTSIDE = 32;    // 校准范围扩展区（校园核心外）的路，能走但更贵
  var COST_BRIDGE = 45;     // 只跨一格的断点（树冠/斑马线），比绕路便宜，比正常路贵
  var CORNER_EPS = 0.01;    // 格点容差（约 2.5cm）；经纬度转格子的浮点误差都按"正好切角"处理
  var MAX_EXPAND = 320000;

  function makeGrid(gw, gh, cost, road, meta, strict) {
    var grid = {
      w: gw,
      h: gh,
      cost: cost,
      road: road,
      meta: meta,
      strict: !!strict,
      // 离线路网只允许走在校准过的格子上；跨一格断点由 A* 特殊处理
      bridge: !!strict,
      snapRadius: strict ? 12 : 8,
      // 像素坐标 ↔ 经纬度
      toCell: function (p) {
        return {
          x: (p.lng - meta.west) / (meta.east - meta.west) * gw,
          y: (meta.north - p.lat) / (meta.north - meta.south) * gh
        };
      },
      toLatLng: function (cx, cy) {
        return {
          lat: meta.north - (cy / gh) * (meta.north - meta.south),
          lng: meta.west + (cx / gw) * (meta.east - meta.west)
        };
      }
    };
    return grid;
  }

  function decodeBase64(str) {
    if (typeof atob === 'function') {
      var bin = atob(str);
      var out = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
      return out;
    }
    // Node 测试环境兜底
    var buf = Buffer.from(str, 'base64');
    var arr = new Uint8Array(buf.length);
    arr.set(buf);
    return arr;
  }

  /* 离线校准的可走格网：1 = 可走，0 = 建筑/水面/绿地/校园外。 */
  function buildGridFromMask(info, meta) {
    var gw = Number(info.width) | 0;
    var gh = Number(info.height) | 0;
    if (!gw || !gh) throw new Error('路网格子尺寸无效');
    var bytes = decodeBase64(info.mask || '');
    var n = gw * gh;
    if (bytes.length * 8 < n) throw new Error('路网掩码长度不足');
    var road = new Uint8Array(n);
    for (var i = 0; i < n; i += 1) {
      road[i] = (bytes[i >> 3] >> (i & 7)) & 1;
    }
    var core = null;
    if (info.core) {
      var coreBytes = decodeBase64(info.core);
      if (coreBytes.length * 8 >= n) {
        core = new Uint8Array(n);
        for (var j = 0; j < n; j += 1) core[j] = (coreBytes[j >> 3] >> (j & 7)) & 1;
      }
    }
    var cost = new Float32Array(n);
    for (var k = 0; k < n; k += 1) {
      if (!road[k]) cost[k] = Infinity;
      else cost[k] = (core && !core[k]) ? COST_OUTSIDE : COST_ROAD;
    }
    var grid = makeGrid(gw, gh, cost, road, meta, true);
    grid.core = core;
    return grid;
  }

  function makeCanvas(w, h) {
    var c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  }

  function loadImage(src) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.onload = function () { resolve(img); };
      img.onerror = function () { reject(new Error('底图加载失败：' + src)); };
      img.src = src;
    });
  }

  /* 单像素分类：0 = 陆地, 1 = 路, 2 = 水, 3 = 绿 */
  function classifyPixel(r, g, b, out, i) {
    var mx = Math.max(r, g, b);
    var mn = Math.min(r, g, b);
    var s = mx === 0 ? 0 : (mx - mn) / mx;
    if (b > r + 12 && b > g + 6 && s > 0.10) { out[i] = 2; return; }
    if (g > r + 8 && g > b + 6 && s > 0.10) { out[i] = 3; return; }
    if (mx >= 250 && s <= 0.12) { out[i] = 1; return; }
    if (r >= 200 && g >= 165 && b <= 150 && (r - b) >= 55) { out[i] = 1; return; }
    out[i] = 0;
  }

  function buildGridFromImage(img, meta) {
    var natW = img.naturalWidth || img.width;
    var natH = img.naturalHeight || img.height;
    var gw = Math.floor(natW / CELL_PX);
    var gh = Math.floor(natH / CELL_PX);
    var sw = Math.max(1, Math.floor(natW * SAMPLE_SCALE));
    var sh = Math.max(1, Math.floor(natH * SAMPLE_SCALE));

    var canvas = makeCanvas(sw, sh);
    var ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('无法创建 canvas 上下文');
    ctx.drawImage(img, 0, 0, sw, sh);
    var data;
    try {
      data = ctx.getImageData(0, 0, sw, sh).data;
    } catch (e) {
      throw new Error('底图跨域被污染，无法读像素');
    }

    var pxPerCellX = sw / gw;
    var pxPerCellY = sh / gh;
    var cellW = Math.max(1, Math.round(pxPerCellX));
    var cellH = Math.max(1, Math.round(pxPerCellY));
    var road = new Uint8Array(gw * gh);
    var water = new Uint8Array(gw * gh);
    var kinds = new Uint8Array(4);

    for (var gy = 0; gy < gh; gy += 1) {
      for (var gx = 0; gx < gw; gx += 1) {
        var x0 = Math.floor(gx * pxPerCellX);
        var y0 = Math.floor(gy * pxPerCellY);
        var counts = [0, 0, 0, 0];
        var n = 0;
        for (var y = y0; y < Math.min(sh, y0 + cellH); y += 1) {
          for (var x = x0; x < Math.min(sw, x0 + cellW); x += 1) {
            var i = (y * sw + x) * 4;
            classifyPixel(data[i], data[i + 1], data[i + 2], kinds, 0);
            counts[kinds[0]] += 1;
            n += 1;
          }
        }
        if (!n) continue;
        var idx = gy * gw + gx;
        if (counts[1] / n >= 0.25) road[idx] = 1;
        if (counts[2] / n >= 0.45) water[idx] = 1;
      }
    }

    // 把 1~2 格的碎片噪声压掉：只保留至少 2 个邻居的路格
    var road2 = new Uint8Array(road.length);
    for (var yy = 0; yy < gh; yy += 1) {
      for (var xx = 0; xx < gw; xx += 1) {
        var ii = yy * gw + xx;
        if (!road[ii]) continue;
        var nb = 0;
        for (var dy = -1; dy <= 1; dy += 1) {
          for (var dx = -1; dx <= 1; dx += 1) {
            if (!dx && !dy) continue;
            var nx2 = xx + dx;
            var ny2 = yy + dy;
            if (nx2 < 0 || ny2 < 0 || nx2 >= gw || ny2 >= gh) continue;
            nb += road[ny2 * gw + nx2];
          }
        }
        if (nb >= 2) road2[ii] = 1;
      }
    }

    var cost = new Float32Array(gw * gh);
    for (var k = 0; k < cost.length; k += 1) {
      cost[k] = road2[k] ? COST_ROAD : (water[k] ? COST_WATER : COST_OFF);
    }

    return makeGrid(gw, gh, cost, road2, meta, false);
  }

  /* ---------- A* ---------- */

  function Heap() {
    this.items = [];
    this.prio = [];
  }
  Heap.prototype.push = function (node, prio) {
    var items = this.items;
    var prioArr = this.prio;
    var i = items.length;
    items.push(node);
    prioArr.push(prio);
    while (i > 0) {
      var p = (i - 1) >> 1;
      if (prioArr[p] <= prioArr[i]) break;
      var t = items[p]; items[p] = items[i]; items[i] = t;
      var tp = prioArr[p]; prioArr[p] = prioArr[i]; prioArr[i] = tp;
      i = p;
    }
  };
  Heap.prototype.pop = function () {
    var items = this.items;
    var prioArr = this.prio;
    if (!items.length) return -1;
    var top = items[0];
    var lastNode = items.pop();
    var lastPrio = prioArr.pop();
    if (items.length) {
      items[0] = lastNode;
      prioArr[0] = lastPrio;
      var i = 0;
      var n = items.length;
      for (;;) {
        var l = i * 2 + 1;
        var r = l + 1;
        var smallest = i;
        if (l < n && prioArr[l] < prioArr[smallest]) smallest = l;
        if (r < n && prioArr[r] < prioArr[smallest]) smallest = r;
        if (smallest === i) break;
        var t = items[i]; items[i] = items[smallest]; items[smallest] = t;
        var tp = prioArr[i]; prioArr[i] = prioArr[smallest]; prioArr[smallest] = tp;
        i = smallest;
      }
    }
    return top;
  };

  function nearestRoadCell(grid, cx, cy, radius) {
    var w = grid.w;
    var h = grid.h;
    var best = -1;
    var bestD = Infinity;
    var r = radius || 6;
    var x0 = Math.max(0, Math.round(cx));
    var y0 = Math.max(0, Math.round(cy));
    for (var dy = -r; dy <= r; dy += 1) {
      for (var dx = -r; dx <= r; dx += 1) {
        var x = x0 + dx;
        var y = y0 + dy;
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        var i = y * w + x;
        if (!grid.road[i]) continue;
        var d = dx * dx + dy * dy;
        if (d < bestD) { bestD = d; best = i; }
      }
    }
    if (best < 0) {
      // 校准路网是硬约束：附近没路就如实返回 -1，让调用方退回直线并提示，
      // 而不是随便找张图边缘的格子硬接过去。
      if (grid.strict) return -1;
      var bx = Math.max(0, Math.min(w - 1, x0));
      var by = Math.max(0, Math.min(h - 1, y0));
      return by * w + bx;
    }
    return best;
  }

  function aStar(grid, startIdx, goalIdx) {
    var w = grid.w;
    var h = grid.h;
    var cost = grid.cost;
    var n = w * h;
    var gScore = new Float32Array(n);
    gScore.fill(Infinity);
    var came = new Int32Array(n);
    came.fill(-1);
    var closed = new Uint8Array(n);
    var heap = new Heap();

    var gx = goalIdx % w;
    var gy = (goalIdx / w) | 0;
    function hEst(idx) {
      var dx = Math.abs((idx % w) - gx);
      var dy = Math.abs(((idx / w) | 0) - gy);
      return (dx + dy) * COST_ROAD;
    }

    gScore[startIdx] = 0;
    heap.push(startIdx, hEst(startIdx));
    var expanded = 0;
    var dirs = [
      [1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1],
      [1, 1, 1.4142], [1, -1, 1.4142], [-1, 1, 1.4142], [-1, -1, 1.4142]
    ];

    while (expanded < MAX_EXPAND) {
      var cur = heap.pop();
      if (cur < 0) break;
      if (closed[cur]) continue;
      closed[cur] = 1;
      expanded += 1;
      if (cur === goalIdx) break;
      var cx = cur % w;
      var cy = (cur / w) | 0;
      for (var d = 0; d < dirs.length; d += 1) {
        var nx = cx + dirs[d][0];
        var ny = cy + dirs[d][1];
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        var ni = ny * w + nx;
        if (closed[ni]) continue;
        var step;
        if (grid.road[ni]) {
          step = cost[ni] * dirs[d][2];
        } else if (grid.strict && grid.bridge && dirs[d][2] === 1) {
          // 只允许跨过"两边都是路"的单格断点：树冠、斑马线、细线被压掉一格。
          // 建筑/水面是大片连续空格，跨不过去。
          var beyondX = cx + dirs[d][0] * 2;
          var beyondY = cy + dirs[d][1] * 2;
          if (beyondX < 0 || beyondY < 0 || beyondX >= w || beyondY >= h) continue;
          if (!grid.road[beyondY * w + beyondX]) continue;
          step = COST_BRIDGE;
        } else if (grid.strict) {
          continue;
        } else {
          step = cost[ni] * dirs[d][2];
        }
        // 斜着切角时，严格路网必须两个正交邻格都能走，避免穿过建筑角落
        if (dirs[d][2] > 1) {
          var orthA = grid.road[cy * w + nx];
          var orthB = grid.road[ny * w + cx];
          if (grid.strict) {
            if (!orthA || !orthB) continue;
          } else if (!orthA && !orthB) {
            step += COST_OFF * 0.8;
          }
        }
        var tentative = gScore[cur] + step;
        if (tentative < gScore[ni]) {
          gScore[ni] = tentative;
          came[ni] = cur;
          heap.push(ni, tentative + hEst(ni));
        }
      }
    }

    if (came[goalIdx] < 0 && goalIdx !== startIdx) return null;
    var path = [];
    var node = goalIdx;
    var guard = 0;
    while (node >= 0 && guard < n) {
      path.push(node);
      if (node === startIdx) break;
      node = came[node];
      guard += 1;
    }
    path.reverse();
    return path;
  }

  /* 两个经纬度点之间，沿路走一条折线 */
  function routePair(grid, from, to) {
    var a = grid.toCell(from);
    var b = grid.toCell(to);
    var radius = grid.snapRadius || 8;
    var sa = nearestRoadCell(grid, a.x, a.y, radius);
    var sb = nearestRoadCell(grid, b.x, b.y, radius);
    if (sa < 0 || sb < 0) return null;
    if (sa === sb) return [{ lat: from.lat, lng: from.lng }, { lat: to.lat, lng: to.lng }];
    var path = aStar(grid, sa, sb);
    if (!path || path.length < 2) return null;
    var out = [];
    for (var i = 0; i < path.length; i += 1) {
      var idx = path[i];
      out.push(grid.toLatLng(idx % grid.w, (idx / grid.w) | 0));
    }
    // 首尾接到真实点，避免偏离
    out[0] = { lat: from.lat, lng: from.lng };
    out[out.length - 1] = { lat: to.lat, lng: to.lng };
    return out;
  }

  /* 整条路线：起点 → 若干点 → 回到起点 */
  function routeThrough(grid, points, closeLoop) {
    if (!grid || !points || points.length < 2) return null;
    var seq = points.slice();
    if (closeLoop) seq = seq.concat([seq[0]]);
    var out = [];
    for (var i = 1; i < seq.length; i += 1) {
      var seg = routePair(grid, seq[i - 1], seq[i]);
      if (!seg) return null;
      if (i > 1) seg = seg.slice(1);
      out = out.concat(seg);
    }
    return out;
  }

  /* 两个点之间的直线是否全程落在可走格上。
     用 Amanatides-Woo 网格遍历，不再等距采样：两个路格只对角接触、
     两个正交格都被挡时，这条线会经过那个角，必须判为不可走。
     只用于手绘采样：直着走没问题就省一次 A*，撞到障碍才绕路。 */
  function segmentClear(grid, from, to) {
    if (!grid || !grid.strict) return true;
    var a = grid.toCell(from);
    var b = grid.toCell(to);
    // toCell 的整数坐标对应格子左/上边界，直接 floor 就是格子索引
    var x0 = a.x;
    var y0 = a.y;
    var x1 = b.x;
    var y1 = b.y;
    var x = Math.floor(x0);
    var y = Math.floor(y0);
    var endX = Math.floor(x1);
    var endY = Math.floor(y1);

    function walkable(cx, cy) {
      if (cx < 0 || cy < 0 || cx >= grid.w || cy >= grid.h) return false;
      return !!grid.road[cy * grid.w + cx];
    }
    if (!walkable(x, y) || !walkable(endX, endY)) return false;

    var dx = x1 - x0;
    var dy = y1 - y0;
    var stepX = dx > 0 ? 1 : (dx < 0 ? -1 : 0);
    var stepY = dy > 0 ? 1 : (dy < 0 ? -1 : 0);
    var adx = Math.abs(dx);
    var ady = Math.abs(dy);
    var tMaxX = stepX === 0 ? Infinity : ((stepX > 0 ? (x + 1 - x0) : (x0 - x)) / adx);
    var tMaxY = stepY === 0 ? Infinity : ((stepY > 0 ? (y + 1 - y0) : (y0 - y)) / ady);
    var tDeltaX = stepX === 0 ? Infinity : 1 / adx;
    var tDeltaY = stepY === 0 ? Infinity : 1 / ady;
    var guard = 0;
    var maxSteps = grid.w + grid.h + 2;

    // 起点和终点只隔一个对角格：不管浮点误差让线从哪个正交格擦过去，
    // 都按 A* 的斜角规则要求两个正交格都能走。
    if (stepX !== 0 && stepY !== 0 &&
        Math.abs(endX - x) === 1 && Math.abs(endY - y) === 1) {
      if (!walkable(x + stepX, y) || !walkable(x, y + stepY)) return false;
    }

    while ((x !== endX || y !== endY) && guard < maxSteps) {
      guard += 1;
      var nearCorner = Math.abs(tMaxX - tMaxY) <= CORNER_EPS;
      if (nearCorner && stepX !== 0 && stepY !== 0) {
        // 两个正交格都要能走；但只推进先到边界的那一轴。
        // 同时推进两轴会在"接近角点但终点不在对角格"时冲过终点，
        // 把全可走的直线误判成受阻。
        if (!walkable(x + stepX, y) || !walkable(x, y + stepY)) return false;
        if (tMaxX <= tMaxY) {
          x += stepX;
          tMaxX += tDeltaX;
        } else {
          y += stepY;
          tMaxY += tDeltaY;
        }
      } else if (tMaxX < tMaxY) {
        x += stepX;
        tMaxX += tDeltaX;
      } else if (tMaxY < tMaxX) {
        y += stepY;
        tMaxY += tDeltaY;
      } else {
        return false;
      }
      if (!walkable(x, y)) return false;
    }
    return x === endX && y === endY;
  }

  /* 画线用：直着能走就直着走，直着会穿障碍就沿校准路网绕。
     返回 null 表示两点之间接不上路，调用方应当拒绝落这个点。 */
  function routeSegment(grid, from, to) {
    if (!grid || !grid.strict) return [{ lat: from.lat, lng: from.lng }, { lat: to.lat, lng: to.lng }];
    if (segmentClear(grid, from, to)) {
      return [{ lat: from.lat, lng: from.lng }, { lat: to.lat, lng: to.lng }];
    }
    return routePair(grid, from, to);
  }

  /* 把一条手绘线逐段修成"直着能走就直走、撞障碍就沿路绕"。
     返回 null 表示某一段接不上路，调用方应拒绝删除/完成。 */
  function repairPart(grid, part) {
    if (!part || part.length < 2) return part ? part.slice() : null;
    if (!grid || !grid.strict) return part.slice();
    var out = [{ lat: part[0].lat, lng: part[0].lng }];
    for (var i = 1; i < part.length; i += 1) {
      var seg = routeSegment(grid, out[out.length - 1], part[i]);
      if (!seg) return null;
      for (var j = 1; j < seg.length; j += 1) out.push({ lat: seg[j].lat, lng: seg[j].lng });
    }
    return out;
  }

  function snapToRoad(grid, p) {
    if (!grid) return p;
    var c = grid.toCell(p);
    var i = nearestRoadCell(grid, c.x, c.y, grid.snapRadius || 3);
    if (i < 0) return p;
    return grid.toLatLng(i % grid.w, (i / grid.w) | 0);
  }

  var cache = {};
  var networkCache = {};

  function buildGrid(src, meta, key) {
    if (key && cache[key]) return Promise.resolve(cache[key]);
    return loadImage(src).then(function (img) {
      var g = buildGridFromImage(img, meta);
      if (key) cache[key] = g;
      return g;
    });
  }

  function loadRoads(url) {
    if (networkCache[url]) return networkCache[url];
    networkCache[url] = fetch(url, { cache: 'no-cache' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .catch(function () { return null; });
    return networkCache[url];
  }

  /* 优先用 map/roads.json 的人工校准格网；没有就退回运行时认颜色。 */
  function buildCampusGrid(meta, campus, key, networkUrl) {
    if (key && cache[key]) return Promise.resolve(cache[key]);
    return loadRoads(networkUrl || 'map/roads.json').then(function (net) {
      var info = net && net.campuses && net.campuses[String(campus)];
      if (info) {
        var g = buildGridFromMask(info, meta);
        if (key) cache[key] = g;
        return g;
      }
      return loadImage('map/' + meta.image).then(function (img) {
        var g2 = buildGridFromImage(img, meta);
        if (key) cache[key] = g2;
        return g2;
      });
    });
  }

  global.Road = {
    buildGrid: buildGrid,
    buildCampusGrid: buildCampusGrid,
    buildGridFromImage: buildGridFromImage,
    buildGridFromMask: buildGridFromMask,
    loadRoads: loadRoads,
    routeThrough: routeThrough,
    routePair: routePair,
    routeSegment: routeSegment,
    repairPart: repairPart,
    segmentClear: segmentClear,
    snapToRoad: snapToRoad,
    nearestRoadCell: nearestRoadCell,
    CELL_PX: CELL_PX
  };
})(typeof window !== 'undefined' ? window : globalThis);
