/* ==========================================================================
 * geo.js —— 纯几何工具（不碰 DOM、不碰状态，可在 Node 里直接测）
 *
 * 关键约定：路线由"多笔"组成，一个 part 是一条连续折线。
 * 两笔之间没有画过的地方不算路，也不能被算进里程或打卡覆盖。
 * 老代码把所有点当成一条连续线，才会出现"两笔各 10 米、相距 490 米、算成 510 米"。
 * ========================================================================== */
(function (global) {
  'use strict';

  var R = 6371000;
  var KX = 111320;   // 每度经度（赤道）
  var KY = 110540;   // 每度纬度

  function rad(d) { return d * Math.PI / 180; }

  function haversine(a, b) {
    var dLat = rad(b.lat - a.lat);
    var dLng = rad(b.lng - a.lng);
    var h = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  function routeMeters(points) {
    if (!points || points.length < 2) return 0;
    var sum = 0;
    for (var i = 1; i < points.length; i += 1) sum += haversine(points[i - 1], points[i]);
    return sum;
  }

  /* 多笔总里程：每笔单独累加，笔与笔之间的空隙不计 */
  function partsMeters(parts) {
    if (!parts || !parts.length) return 0;
    var sum = 0;
    for (var i = 0; i < parts.length; i += 1) sum += routeMeters(parts[i]);
    return sum;
  }

  function pointSegmentMeters(p, a, b) {
    var lat0 = (a.lat + b.lat + p.lat) / 3 * Math.PI / 180;
    var kx = KX * Math.cos(lat0);
    var ky = KY;
    var ax = (a.lng - p.lng) * kx;
    var ay = (a.lat - p.lat) * ky;
    var bx = (b.lng - p.lng) * kx;
    var by = (b.lat - p.lat) * ky;
    var dx = bx - ax;
    var dy = by - ay;
    var len2 = dx * dx + dy * dy;
    var t = len2 > 0 ? -(ax * dx + ay * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    var x = ax + t * dx;
    var y = ay + t * dy;
    return Math.sqrt(x * x + y * y);
  }

  /* 点到"多笔路线"的最短距离：只在线段上算，不跨笔 */
  function minMetersToParts(p, parts) {
    if (!parts || !parts.length) return Infinity;
    var best = Infinity;
    for (var k = 0; k < parts.length; k += 1) {
      var part = parts[k];
      if (!part || !part.length) continue;
      if (part.length === 1) {
        var d1 = haversine(p, part[0]);
        if (d1 < best) best = d1;
        continue;
      }
      for (var i = 1; i < part.length; i += 1) {
        var d = pointSegmentMeters(p, part[i - 1], part[i]);
        if (d < best) best = d;
        if (best <= 0.6) return best;
      }
    }
    return best;
  }

  function coveredByParts(p, parts, radius) {
    return minMetersToParts(p, parts) <= (radius == null ? 20 : radius);
  }

  function clonePart(part) {
    return (part || []).map(function (p) { return { lat: p.lat, lng: p.lng }; });
  }

  function cloneParts(parts) {
    return (parts || []).map(clonePart);
  }

  /* 多笔扁平化，只用于预览/上传这种"当一条线用"的场景 */
  function flattenParts(parts) {
    var out = [];
    (parts || []).forEach(function (part) {
      (part || []).forEach(function (p) { out.push({ lat: p.lat, lng: p.lng }); });
    });
    return out;
  }

  /* Douglas-Peucker，按米算，避免经纬度各向异性 */
  function simplify(points, tolMeters) {
    if (!points || points.length <= 2) return (points || []).slice();
    var tol = tolMeters > 0 ? tolMeters : 2;
    var lat0 = points[0].lat;
    var kx = KX * Math.cos(rad(lat0));
    var xy = points.map(function (p) {
      return { x: p.lng * kx, y: p.lat * KY, lat: p.lat, lng: p.lng };
    });
    var keep = new Array(points.length);
    keep[0] = true;
    keep[points.length - 1] = true;
    var stack = [[0, points.length - 1]];
    while (stack.length) {
      var seg = stack.pop();
      var a = seg[0];
      var b = seg[1];
      if (b - a < 2) continue;
      var maxD = -1;
      var idx = -1;
      var ax = xy[a].x, ay = xy[a].y, bx = xy[b].x, by = xy[b].y;
      var dx = bx - ax, dy = by - ay;
      var len2 = dx * dx + dy * dy;
      for (var i = a + 1; i < b; i += 1) {
        var px = xy[i].x - ax, py = xy[i].y - ay;
        var t = len2 > 0 ? (px * dx + py * dy) / len2 : 0;
        t = Math.max(0, Math.min(1, t));
        var ex = px - t * dx, ey = py - t * dy;
        var d = Math.sqrt(ex * ex + ey * ey);
        if (d > maxD) { maxD = d; idx = i; }
      }
      if (maxD > tol && idx > 0) {
        keep[idx] = true;
        stack.push([a, idx]);
        stack.push([idx, b]);
      }
    }
    var out = [];
    for (var j = 0; j < points.length; j += 1) {
      if (keep[j]) out.push({ lat: points[j].lat, lng: points[j].lng });
    }
    return out;
  }

  function densify(points, step) {
    if (!points || points.length < 2) return (points || []).slice();
    var total = routeMeters(points);
    var st = Math.max(5, Number(step) || 10);
    if (total / st > 1200) st = total / 1200;
    var out = [{ lat: points[0].lat, lng: points[0].lng }];
    for (var i = 1; i < points.length; i += 1) {
      var a = points[i - 1];
      var b = points[i];
      var d = haversine(a, b);
      if (d < 0.3) continue;
      var n = Math.max(1, Math.ceil(d / st));
      for (var k = 1; k <= n; k += 1) {
        out.push({
          lat: a.lat + (b.lat - a.lat) * k / n,
          lng: a.lng + (b.lng - a.lng) * k / n
        });
      }
    }
    return out;
  }

  /* 把打卡点插到最近的一段里（只在单笔内部插，不跨笔） */
  function insertCheckpoint(points, cp) {
    if (!points || !points.length) return [{ lat: cp.lat, lng: cp.lng }];
    for (var i = 0; i < points.length; i += 1) {
      if (haversine(points[i], cp) < 1) return points;
    }
    if (points.length < 2) return points.concat([{ lat: cp.lat, lng: cp.lng }]);
    var best = Infinity;
    var idx = 1;
    for (var j = 1; j < points.length; j += 1) {
      var d = pointSegmentMeters(cp, points[j - 1], points[j]);
      if (d < best) { best = d; idx = j; }
    }
    var out = points.slice();
    out.splice(idx, 0, { lat: cp.lat, lng: cp.lng });
    return out;
  }

  /* 最近邻 + 2-opt，给"自动经过"一个不太离谱的访问顺序 */
  function orderCheckpoints(start, list) {
    var pts = (list || []).slice();
    if (!pts.length) return [];
    var order = [];
    var cur = start;
    while (pts.length) {
      var bi = 0;
      var bd = Infinity;
      for (var i = 0; i < pts.length; i += 1) {
        var d = haversine(cur, pts[i]);
        if (d < bd) { bd = d; bi = i; }
      }
      cur = pts.splice(bi, 1)[0];
      order.push(cur);
    }
    // 2-opt：逆转子段能变短就翻过来
    var improved = true;
    var guard = 0;
    while (improved && guard < 40) {
      improved = false;
      guard += 1;
      for (var a = 0; a < order.length - 2; a += 1) {
        for (var b = a + 2; b < order.length; b += 1) {
          var cur1 = haversine(a === 0 ? start : order[a - 1], order[a]) +
            haversine(order[b], b + 1 < order.length ? order[b + 1] : start);
          var cur2 = haversine(a === 0 ? start : order[a - 1], order[b]) +
            haversine(order[a], b + 1 < order.length ? order[b + 1] : start);
          if (cur2 + 1e-6 < cur1) {
            var seg = order.slice(a, b + 1).reverse();
            order = order.slice(0, a).concat(seg).concat(order.slice(b + 1));
            improved = true;
          }
        }
      }
    }
    return order;
  }

  global.Geo = {
    haversine: haversine,
    routeMeters: routeMeters,
    partsMeters: partsMeters,
    pointSegmentMeters: pointSegmentMeters,
    minMetersToParts: minMetersToParts,
    coveredByParts: coveredByParts,
    clonePart: clonePart,
    cloneParts: cloneParts,
    flattenParts: flattenParts,
    simplify: simplify,
    densify: densify,
    insertCheckpoint: insertCheckpoint,
    orderCheckpoints: orderCheckpoints
  };
})(typeof window !== 'undefined' ? window : globalThis);
