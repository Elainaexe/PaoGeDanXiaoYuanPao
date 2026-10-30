/* ==========================================================================
 * track.js —— 模拟轨迹生成与自检（纯计算，可在 Node 里测）
 *
 * 目标：生成的 markList 不像"程序画出来的"。
 *   1) 形状：3 个衰减谐波扰动半径 + 随机旋转/压扁，每次都不一样；
 *   2) 多圈：大里程拆成 2~4 圈，每圈走位连续偏移，不会在接缝处跳几十米；
 *   3) 速度：OU 过程 + 热身/收尾 + 0~2 次停顿，采样间隔 1.6~2.5 秒不固定；
 *   4) 噪声：相关随机游走 + 偶发漂移，海拔随位置变化；
 *   5) 长度：两遍按弧长归一，实际里程与填写里程误差 < 1%。
 * ========================================================================== */
(function (global) {
  'use strict';

  var KX = 111320;
  var KY = 110540;

  function mulberry32(a) {
    a = a >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) >>> 0;
      var t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function gauss01(rnd) {
    var u = Math.max(1e-9, rnd());
    var v = Math.max(1e-9, rnd());
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }

  function haversine(a, b) {
    var R = 6371000;
    var rad = function (d) { return d * Math.PI / 180; };
    var dLat = rad(b.lat - a.lat);
    var dLng = rad(b.lng - a.lng);
    var h = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  function routeMeters(points) {
    var sum = 0;
    for (var i = 1; i < points.length; i += 1) sum += haversine(points[i - 1], points[i]);
    return sum;
  }

  function buildLoopPath(seed, lapMeters, laps) {
    var rnd = mulberry32((seed ^ 0x5f356495) >>> 0);
    var harmonics = [];
    for (var k = 1; k <= 3; k += 1) {
      harmonics.push({ k: k, a: (0.055 + rnd() * 0.09) / k, p: rnd() * Math.PI * 2 });
    }
    var squash = 0.66 + rnd() * 0.46;
    var rot = rnd() * Math.PI * 2;
    var cosR = Math.cos(rot);
    var sinR = Math.sin(rot);
    var N = 720;
    var xs = new Float64Array(N);
    var ys = new Float64Array(N);

    for (var i = 0; i < N; i += 1) {
      var th = i / N * Math.PI * 2;
      var r = 1;
      for (var h = 0; h < harmonics.length; h += 1) {
        r += harmonics[h].a * Math.cos(harmonics[h].k * th + harmonics[h].p);
      }
      var px = r * Math.cos(th) * squash;
      var py = r * Math.sin(th);
      xs[i] = px * cosR - py * sinR;
      ys[i] = px * sinR + py * cosR;
    }

    var cum = new Float64Array(N + 1);
    for (var j = 0; j < N; j += 1) {
      var jj = (j + 1) % N;
      cum[j + 1] = cum[j] + Math.hypot(xs[jj] - xs[j], ys[jj] - ys[j]);
    }
    var scale = lapMeters / (cum[N] || 1);
    for (var m = 0; m < N; m += 1) {
      xs[m] *= scale;
      ys[m] *= scale;
    }
    for (var q = 0; q <= N; q += 1) cum[q] *= scale;

    var lapLen = cum[N];
    var totalLen = lapLen * laps;
    var k1 = 2 * Math.PI * 3 / totalLen;
    var k2 = 2 * Math.PI * 7 / totalLen;
    var amp1 = 1.4 + rnd() * 0.8;
    var amp2 = 0.5 + rnd() * 0.4;

    function at(dist) {
      var d = ((dist % totalLen) + totalLen) % totalLen;
      var local = d - Math.floor(d / lapLen) * lapLen;
      var lo = 0;
      var hi = N;
      while (lo + 1 < hi) {
        var mid = (lo + hi) >> 1;
        if (cum[mid] <= local) lo = mid; else hi = mid;
      }
      var seg = (cum[lo + 1] - cum[lo]) || 1e-6;
      var t = (local - cum[lo]) / seg;
      var n2 = (lo + 1) % N;
      var qx = xs[lo] + (xs[n2] - xs[lo]) * t;
      var qy = ys[lo] + (ys[n2] - ys[lo]) * t;
      return {
        x: qx + Math.sin(d * k1) * amp1 + Math.sin(d * k2) * amp2,
        y: qy + Math.cos(d * k1) * amp1 + Math.cos(d * k2) * amp2
      };
    }

    return { at: at, length: totalLen };
  }

  function buildSpeedCurve(seed, seconds) {
    var rnd = mulberry32((seed ^ 0x27d4eb2f) >>> 0);
    var n = Math.max(60, Math.min(7200, Math.round(seconds)));
    var v = new Float64Array(n);
    var w = 0;
    for (var i = 0; i < n; i += 1) {
      w = w * 0.988 + gauss01(rnd) * 0.030;
      v[i] = Math.exp(w);
    }
    var warm = Math.max(8, Math.round(n * 0.06));
    var cool = Math.max(8, Math.round(n * 0.05));
    for (var a = 0; a < warm; a += 1) v[a] *= 0.72 + 0.28 * (a / warm);
    for (var b = 0; b < cool; b += 1) v[n - 1 - b] *= 0.80 + 0.20 * (b / cool);
    var pauses = Math.floor(rnd() * 3);
    for (var p = 0; p < pauses; p += 1) {
      var at = Math.floor(n * (0.16 + rnd() * 0.64));
      var len = Math.floor(10 + rnd() * 36);
      for (var s = at; s < Math.min(n, at + len); s += 1) v[s] *= 0.05 + rnd() * 0.05;
    }
    return v;
  }

  function synthesizeTrack(center, meters, seconds, seed, pass) {
    var rnd = mulberry32((seed ^ (0x9e3779b9 * (pass + 1))) >>> 0);
    var laps = meters <= 2200 ? 1 : Math.max(2, Math.round(meters / 1700));
    var path = buildLoopPath(seed + pass * 7919, meters / laps, laps);
    var curve = buildSpeedCurve(seed + pass * 104729, seconds);
    var n = curve.length;
    var progress = new Float64Array(n + 1);
    var sum = 0;
    for (var i = 0; i < n; i += 1) sum += curve[i];
    var acc = 0;
    for (var j = 0; j < n; j += 1) {
      acc += curve[j] / (sum || 1);
      progress[j + 1] = acc;
    }

    var cosLat = Math.cos(center.lat * Math.PI / 180) || 1;
    var phase = rnd() * Math.PI * 2;
    var baseAlt = 38 + rnd() * 22;
    var pts = [];
    var nx = 0;
    var ny = 0;
    var t = 0;
    var guard = 0;

    while (t <= n && guard < 4000) {
      guard += 1;
      var i0 = Math.min(n - 1, Math.floor(t));
      var frac = t - i0;
      var u = progress[i0] + (progress[i0 + 1] - progress[i0]) * frac;
      var p = path.at(u * path.length);

      nx = nx * 0.88 + gauss01(rnd) * 0.72;
      ny = ny * 0.88 + gauss01(rnd) * 0.72;
      if (rnd() < 0.004) {
        nx += gauss01(rnd) * 3.2;
        ny += gauss01(rnd) * 3.2;
      }

      pts.push({
        lat: Number((center.lat + (p.y + ny) / KY).toFixed(6)),
        lng: Number((center.lng + (p.x + nx) / (KX * cosLat)).toFixed(6)),
        alt: Number((baseAlt + Math.sin(t / 210 + phase) * 7.5 + gauss01(rnd) * 1.3).toFixed(1))
      });

      t += 1.6 + rnd() * 0.9;
    }
    return pts;
  }

  function buildSimTrack(center, meters, seconds, seed) {
    meters = Math.max(0, Number(meters) || 0);
    if (meters <= 0) return [];
    var secs = Math.max(60, Number(seconds) || Math.round(meters / 2.6));
    var target = meters;
    var pts = [];
    for (var pass = 0; pass < 2; pass += 1) {
      pts = synthesizeTrack(center, target, secs, seed >>> 0, pass);
      var len = routeMeters(pts);
      if (!len || Math.abs(len - meters) / meters < 0.003) break;
      target = target * meters / len;
    }
    if (pts.length > 1500) {
      var keep = [];
      var stepIdx = pts.length / 1500;
      for (var i = 0; i < 1500; i += 1) keep.push(pts[Math.floor(i * stepIdx)]);
      keep[keep.length - 1] = pts[pts.length - 1];
      pts = keep;
    }
    return pts;
  }

  function analyzeTrack(points, seconds) {
    if (!points || points.length < 2) return null;
    var segs = [];
    for (var i = 1; i < points.length; i += 1) segs.push(haversine(points[i - 1], points[i]));
    var total = segs.reduce(function (a, b) { return a + b; }, 0);
    var mean = total / segs.length;
    var varSum = 0;
    var maxSeg = 0;
    var minSeg = Infinity;
    for (var j = 0; j < segs.length; j += 1) {
      var d = segs[j] - mean;
      varSum += d * d;
      if (segs[j] > maxSeg) maxSeg = segs[j];
      if (segs[j] < minSeg) minSeg = segs[j];
    }
    var cv = mean > 0 ? Math.sqrt(varSum / segs.length) / mean : 0;
    var secs = Math.max(1, Number(seconds) || 1);
    var dt = secs / segs.length;
    var speeds = segs.map(function (x) { return x / dt; });
    speeds.sort(function (a, b) { return a - b; });
    return {
      meters: total,
      points: points.length,
      cv: cv,
      meanSpeed: total / secs,
      p95Speed: speeds[Math.min(speeds.length - 1, Math.floor(speeds.length * 0.95))],
      maxSpeed: speeds[speeds.length - 1],
      minSeg: minSeg,
      maxSeg: maxSeg
    };
  }

  global.Track = {
    mulberry32: mulberry32,
    buildSimTrack: buildSimTrack,
    analyzeTrack: analyzeTrack,
    routeMeters: routeMeters
  };
})(typeof window !== 'undefined' ? window : globalThis);
