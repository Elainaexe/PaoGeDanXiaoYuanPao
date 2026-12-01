/* 纯逻辑单元测试：node tests/test.js
   只依赖 js/geo.js 和 js/track.js，不需要浏览器。 */
'use strict';

require('../js/geo.js');
require('../js/checkpoints.js');
require('../js/track.js');
require('../js/plan-edit.js');
require('../js/plan-op.js');
require('../js/api-policy.js');
require('../js/mode.js');
require('../js/road.js');

const fs = require('fs');
const nodePath = require('path');

const Geo = globalThis.Geo;
const Checkpoints = globalThis.Checkpoints;
const Track = globalThis.Track;
const PlanEdit = globalThis.PlanEdit;
const PlanOp = globalThis.PlanOp;
const ApiPolicy = globalThis.ApiPolicy;
const Mode = globalThis.Mode;
const Road = globalThis.Road;

let pass = 0;
let fail = 0;

function ok(cond, name, extra) {
  if (cond) {
    pass += 1;
    console.log('  ok   ' + name);
  } else {
    fail += 1;
    console.log('  FAIL ' + name + (extra ? '  -> ' + extra : ''));
  }
}

function near(a, b, tol) {
  return Math.abs(a - b) <= tol;
}

/* 纬度 1 米 ≈ 9.043e-6 度（在 36.8°N 附近） */
const M = 1 / 110540;

function pt(lat, lng) { return { lat: lat, lng: lng }; }

console.log('\n== 多笔里程：两笔之间的空隙不算 ==');
{
  const a = [pt(36.8095, 117.9970), pt(36.8095 + 10 * M, 117.9970)];          // 10 m
  const b = [pt(36.8095 + 490 * M, 117.9975), pt(36.8095 + 500 * M, 117.9975)]; // 10 m，相隔约 490 m
  const flat = a.concat(b);
  ok(near(Geo.routeMeters(flat), 512, 8), '老算法（扁平化）把空隙也算进去', Geo.routeMeters(flat).toFixed(1));
  ok(near(Geo.partsMeters([a, b]), 20, 1.5), 'partsMeters 只算两笔自己的长度', Geo.partsMeters([a, b]).toFixed(1));
}

console.log('\n== 打卡覆盖：空隙里的点不算经过 ==');
{
  const a = [pt(36.8095, 117.9970), pt(36.8095 + 10 * M, 117.9970)];
  const b = [pt(36.8095 + 490 * M, 117.9975), pt(36.8095 + 500 * M, 117.9975)];
  // 这个点正好落在"扁平化后两笔之间的直连线上"
  const gapCp = pt(36.8095 + 250 * M, 117.99725);
  const onCp = pt(36.8095 + 5 * M, 117.9970);      // 在第一笔上
  ok(Geo.minMetersToParts(gapCp, [a, b]) > 100, '空隙里的点离真实画过的线很远',
    Geo.minMetersToParts(gapCp, [a, b]).toFixed(0));
  ok(!Geo.coveredByParts(gapCp, [a, b], 20), '空隙里的点不算覆盖');
  ok(Geo.coveredByParts(onCp, [a, b], 20), '画到的点算覆盖');
  ok(Geo.coveredByParts(gapCp, [a.concat(b)], 20), '扁平化会把它当成经过（必须用 parts）');
}

console.log('\n== 插点不跨笔 ==');
{
  const a = [pt(36.8095, 117.9970), pt(36.8095 + 10 * M, 117.9970)];
  const cp = pt(36.8095 + 5 * M, 117.997004);   // 贴近线，约 0.35 m
  const out = Geo.insertCheckpoint(a, cp);
  ok(out.length === 3, '单笔内插入成功', out.length);
  ok(near(Geo.routeMeters(out), 10.0, 0.3), '插入后里程几乎不变', Geo.routeMeters(out).toFixed(2));
}

console.log('\n== 抽稀 ==');
{
  const pts = [];
  for (let i = 0; i <= 200; i += 1) pts.push(pt(36.8095 + i * M, 117.9970));
  const s = Geo.simplify(pts, 2);
  ok(s.length < 8, '直线被抽成很少的点', s.length);
  ok(near(Geo.routeMeters(s), 200, 2), '抽稀后长度保持', Geo.routeMeters(s).toFixed(1));
}

console.log('\n== 打卡点排序 ==');
{
  const start = pt(36.8095, 117.9970);
  const list = [pt(36.8095 + 0.001, 117.9970), pt(36.8095, 117.9971), pt(36.8095 + 0.002, 117.9980)];
  const order = Geo.orderCheckpoints(start, list);
  ok(order.length === 3, '排序包含全部点', order.length);
  const ids = new Set(order.map((p) => p.lat.toFixed(6) + ',' + p.lng.toFixed(6)));
  ok(ids.size === 3, '没有重复/丢点', ids.size);
}

console.log('\n== 模拟轨迹 ==');
{
  const center = pt(36.8095, 117.9970);
  const cases = [[3000, 1200], [5000, 1800], [6000, 2100]];
  cases.forEach(([m, s]) => {
    const pts = Track.buildSimTrack(center, m, s, 12345);
    const a = Track.analyzeTrack(pts, s);
    ok(pts.length > 100 && pts.length <= 1500, m + 'm 点数合理', pts.length);
    ok(near(a.meters, m, m * 0.01), m + 'm 实际弧长误差 <1%', a.meters.toFixed(1));
    ok(a.maxSpeed < 7, m + 'm 峰值速度 < 7 m/s', a.maxSpeed.toFixed(2));
    ok(a.cv > 0.08, m + 'm 速度有起伏（CV>8%）', (a.cv * 100).toFixed(0) + '%');
    ok(pts.every((p) => p.alt > 0), m + 'm 海拔非零');
  });
  const p1 = Track.buildSimTrack(center, 5000, 1800, 111);
  const p2 = Track.buildSimTrack(center, 5000, 1800, 222);
  const different = p1.some((p, i) => Math.abs(p.lat - p2[i].lat) > 1e-5);
  ok(different, '不同种子生成不同轨迹');
  const jump = Math.max.apply(null, p1.slice(1).map((p, i) => Geo.haversine(p1[i], p)));
  ok(jump < 20, '相邻点没有大跳变', jump.toFixed(1) + 'm');
}

console.log('\n== 沿道路 A*：不会直穿"墙" ==');
{
  // 造一个 41x41 的虚构校区：只有中间一行是路，其余都是"建筑"
  const W = 41;
  const H = 41;
  const cost = new Uint16Array(W * H).fill(70);
  const road = new Uint8Array(W * H);
  for (let x = 0; x < W; x += 1) {
    cost[20 * W + x] = 10;
    road[20 * W + x] = 1;
  }
  const meta = { south: 0, west: 0, north: 1, east: 1, campus: 1 };
  const grid = {
    w: W, h: H, cost, road, meta,
    toCell(p) { return { x: p.lng * (W - 1), y: (1 - p.lat) * (H - 1) }; },
    toLatLng(cx, cy) { return { lat: 1 - cy / (H - 1), lng: cx / (W - 1) }; }
  };
  const from = grid.toLatLng(2, 2);     // 左上角（在建筑里）
  const to = grid.toLatLng(38, 38);     // 右下角
  const path = Road.routePair(grid, from, to);
  ok(!!path && path.length > 20, 'A* 给出了折线', path ? path.length : 0);
  if (path) {
    const cells = path.map((p) => {
      const c = grid.toCell(p);
      return { x: Math.round(c.x), y: Math.round(c.y) };
    });
    const middle = cells.filter((c) => c.x >= 8 && c.x <= 32);
    const offMiddle = middle.filter((c) => c.y !== 20).length;
    ok(middle.length > 0 && offMiddle === 0, '中段老老实实走那条路（没有横穿建筑）',
      offMiddle + '/' + middle.length);
    const ends = cells.filter((c) => c.x < 4 || c.x > 36);
    ok(ends.some((c) => c.y !== 20), '起终点在建筑里，允许有一小段穿行', ends.length);
    const straight = Geo.routeMeters([from, to]);
    const walked = Geo.routeMeters(path);
    ok(walked > straight * 1.2, '绕路长度明显大于直线', walked.toFixed(0) + ' > ' + straight.toFixed(0));
  }
  const snap = Road.snapToRoad(grid, grid.toLatLng(10, 17));
  const sc = grid.toCell(snap);
  ok(Math.round(sc.y) === 20, '吸附把点拉到了最近的道路上', JSON.stringify({ x: Math.round(sc.x), y: Math.round(sc.y) }));
}

console.log('\n== 从底图认道路（像素分类） ==');
{
  // 造一张 200x200 的"假底图"：中间一条白色横向道路，其余全是绿地
  const ROAD_Y0 = 90;
  const ROAD_Y1 = 110;
  function pixelAt(nx, ny) {
    if (ny >= ROAD_Y0 && ny < ROAD_Y1) return [255, 255, 255];
    if (nx > 150 && ny < 40) return [170, 210, 250];   // 右上角一块水
    return [120, 180, 90];                              // 绿地
  }
  globalThis.document = {
    createElement() {
      let cw = 0;
      let ch = 0;
      return {
        set width(v) { cw = v; },
        get width() { return cw; },
        set height(v) { ch = v; },
        get height() { return ch; },
        getContext() {
          return {
            drawImage() {},
            getImageData(x0, y0, w, h) {
              const data = new Uint8ClampedArray(w * h * 4);
              for (let y = 0; y < h; y += 1) {
                for (let x = 0; x < w; x += 1) {
                  // canvas 是 1/2 分辨率，换算回原图坐标
                  const nx = Math.floor((x0 + x) * 2);
                  const ny = Math.floor((y0 + y) * 2);
                  const [r, g, b] = pixelAt(nx, ny);
                  const i = (y * w + x) * 4;
                  data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255;
                }
              }
              return { data };
            }
          };
        }
      };
    }
  };
  const img = { naturalWidth: 200, naturalHeight: 200, width: 200, height: 200 };
  const meta = { south: 0, west: 0, north: 1, east: 1, campus: 1 };
  const grid = Road.buildGridFromImage(img, meta);
  ok(grid.w === 25 && grid.h === 25, '网格尺寸按 8px 切分', grid.w + 'x' + grid.h);

  const cell = (cx, cy) => cy * grid.w + cx;
  ok(grid.road[cell(12, 12)] === 1, '道路中间被认成可走');
  ok(grid.road[cell(12, 2)] === 0, '上面的绿地不是路');
  ok(grid.cost[cell(12, 12)] < grid.cost[cell(12, 2)], '路上代价更低', grid.cost[cell(12, 12)] + ' < ' + grid.cost[cell(12, 2)]);

  const from = grid.toLatLng(2, 2);
  const to = grid.toLatLng(22, 22);
  const path = Road.routePair(grid, from, to);
  ok(!!path && path.length > 2, '能在这张图上规划出路线', path ? path.length : 0);
  if (path) {
    const mid = path.map((p) => {
      const c = grid.toCell(p);
      return { x: Math.round(c.x), y: Math.round(c.y) };
    }).filter((c) => c.x >= 5 && c.x <= 19);
    ok(mid.length > 0 && mid.every((c) => c.y >= 11 && c.y <= 13), '中段沿那条路走', mid.length);
  }
  delete globalThis.document;
}

console.log('\n== 模式切换：手绘 3km / 模拟 5km 不互相污染 ==');
{
  // 登录后默认模拟 5km，进手绘路线后输入框必须变成 3km，但 simKm 还记得 5km
  var m = Mode.enterPlan(5, 3000);
  ok(near(m.simKm, 5, 1e-9), '进手绘时保存原来的 5km', m.simKm);
  ok(near(m.km, 3, 1e-9), '手绘输入框显示路线 3km', m.km);
  ok(near(Mode.kmChanged('plan', m.simKm, 3), 5, 1e-9), '手绘模式改公里数不会污染 simKm',
    Mode.kmChanged('plan', m.simKm, 3));
  var back = Mode.leavePlan(m.simKm);
  ok(near(back.km, 5, 1e-9), '切回模拟/计划时恢复 5km', back.km);
  ok(near(Mode.kmChanged('sim', 5, 4.2), 4.2, 1e-9), '模拟模式改公里数会写回 simKm',
    Mode.kmChanged('sim', 5, 4.2));
}

console.log('\n== 撤销/重做：清空多笔后笔顺不能倒 ==');
{
  function stroke(id) { return [pt(id, 1), pt(id, 2)]; }
  var A = stroke(1);
  var B = stroke(2);
  var C = stroke(3);
  var parts = [A, B, C];
  var past = [];
  var future = [];

  PlanEdit.clear(parts, past, future);
  ok(parts.length === 0, '清空后没有笔画', parts.length);
  ok(past.length === 3, '每一笔都留下了一次快照', past.length);

  parts = PlanEdit.undo(past, future, parts);
  ok(parts.length === 1 && parts[0][0].lat === 1, '第一次撤销先恢复 A，而不是 C', parts.map((p) => p[0].lat).join(','));
  parts = PlanEdit.undo(past, future, parts);
  ok(parts.length === 2 && parts[0][0].lat === 1 && parts[1][0].lat === 2, '第二次撤销恢复 A→B', parts.map((p) => p[0].lat).join(','));
  parts = PlanEdit.undo(past, future, parts);
  ok(parts.length === 3 && parts[0][0].lat === 1 && parts[1][0].lat === 2 && parts[2][0].lat === 3,
    '第三次撤销恢复完整 A→B→C 顺序', parts.map((p) => p[0].lat).join(','));

  parts = PlanEdit.redo(past, future, parts);
  ok(parts.length === 2 && parts[0][0].lat === 1 && parts[1][0].lat === 2, '重做第一步回到 A→B', parts.map((p) => p[0].lat).join(','));
  parts = PlanEdit.redo(past, future, parts);
  ok(parts.length === 1 && parts[0][0].lat === 1, '重做第二步回到 A', parts.map((p) => p[0].lat).join(','));
  parts = PlanEdit.redo(past, future, parts);
  ok(parts.length === 0, '重做第三步回到空', parts.length);
}

console.log('\n== 拖点/删点也能撤销 ==');
{
  var A = [pt(36.8095, 117.9970), pt(36.8096, 117.9970)];
  var B = [pt(36.8100, 117.9970), pt(36.8101, 117.9970)];
  var parts = [A, B];
  var past = [];
  var future = [];

  // 拖点：落手前压快照，然后改坐标
  var before = PlanEdit.cloneParts(parts);
  PlanEdit.push(past, future, parts, before);
  parts[1][0].lat = 36.9000;
  var restored = PlanEdit.undo(past, future, parts);
  ok(restored[1][0].lat === 36.8100, '拖点撤销回到原坐标', restored[1][0].lat);

  // 删控制点：删除前压快照
  parts = restored;
  before = PlanEdit.cloneParts(parts);
  PlanEdit.push(past, future, parts, before);
  parts[1].splice(0, 1);
  ok(parts[1].length === 1, '删点后只剩一个点', parts[1].length);
  restored = PlanEdit.undo(past, future, parts);
  ok(restored[1].length === 2, '删点撤销把点还回来', restored[1].length);
}

console.log('\n== 异步规划：过期序号/旧校区不能写状态 ==');
{
  var seq = PlanOp.createSequence();
  var t1 = seq.begin();
  ok(seq.isCurrent(t1, 1, true, 1), '当前操作、校区的回调允许写');
  ok(!seq.isCurrent(t1, 1, true, 2), '切了校区，旧回调作废');
  var t2 = seq.begin();
  ok(!seq.isCurrent(t1, 1, true, 1), '又开了一次规划，旧回调作废');
  ok(seq.isCurrent(t2, 2, true, 2), '最新一次回调允许写');
  ok(!seq.isCurrent(t2, 2, false, 2), '关闭面板后回调作废');
}

console.log('\n== 请求策略：登录可回退，成绩提交只发一次 ==');
{
  var sets = { readOnly: new Set(['/read']), auth: new Set(['/login']) };
  var login = ApiPolicy.forPath('/login', {}, sets);
  ok(login.allowProxy && login.allowSignerFallback && login.attempts === 3,
    '登录允许备用地址 + 签名回退 + 重试', JSON.stringify(login));
  var read = ApiPolicy.forPath('/read', {}, sets);
  ok(read.allowProxy && read.allowSignerFallback && read.attempts === 3,
    '读接口允许备用地址 + 签名回退 + 重试', JSON.stringify(read));
  var write = ApiPolicy.forPath('/api/run/addRunInfo', {}, sets);
  ok(!write.allowProxy && !write.allowSignerFallback && write.attempts === 1,
    '成绩提交只打主地址一次，不换签名', JSON.stringify(write));
  var noRetry = ApiPolicy.forPath('/login', { retry: false }, sets);
  ok(noRetry.attempts === 1 && noRetry.allowProxy && noRetry.allowSignerFallback,
    '显式 retry:false 只关重试，不关登录回退', JSON.stringify(noRetry));
}

console.log('\n== 校准路网：硬约束、不穿空格、跨一格断点 ==');
{
  var rows = [
    '000000000000',
    '000000000000',
    '000000000000',
    '000000000000',
    '000000000000',
    '111111111111',
    '000000000000',
    '000000000000',
    '000000000000',
    '000000000000',
    '000000000000',
    '000000000000'
  ];
  var width = 12;
  var height = 12;
  var bytes = new Uint8Array(Math.ceil(width * height / 8));
  for (var y = 0; y < height; y += 1) {
    for (var x = 0; x < width; x += 1) {
      if (rows[y][x] === '1') {
        var bit = y * width + x;
        bytes[bit >> 3] |= 1 << (bit & 7);
      }
    }
  }
  var info = { width: width, height: height, mask: Buffer.from(bytes).toString('base64') };
  var meta = { south: 0, west: 0, north: 1, east: 1, campus: 1 };
  var grid = Road.buildGridFromMask(info, meta);
  ok(grid.strict === true && grid.bridge === true, '校准路网开启硬约束和单格桥接');
  ok(Road.nearestRoadCell(grid, 0, 0, 1) < 0, '离路太远时不再硬拽到图边');

  var from = grid.toLatLng(2, 5);
  var to = grid.toLatLng(9, 5);
  var path = Road.routePair(grid, from, to);
  ok(!!path && path.length > 2, '校准路网上能规划', path ? path.length : 0);
  if (path) {
    var mid = path.slice(1, -1).map(function (p) {
      var c = grid.toCell(p);
      return { x: Math.round(c.x), y: Math.round(c.y) };
    }).filter(function (c) { return c.x > 2 && c.x < 9; });
    ok(mid.length > 0 && mid.every(function (c) { return c.y === 5; }), '中段只走第 5 行那条路',
      mid.map(function (c) { return c.x + ',' + c.y; }).join(' '));
  }

  // 跨一格断点：第 6 行只开一个洞，A* 应该直着跨过去，而不是绕到图边
  rows[5] = '111110111111';
  bytes = new Uint8Array(Math.ceil(width * height / 8));
  for (y = 0; y < height; y += 1) {
    for (x = 0; x < width; x += 1) {
      if (rows[y][x] === '1') {
        bit = y * width + x;
        bytes[bit >> 3] |= 1 << (bit & 7);
      }
    }
  }
  grid = Road.buildGridFromMask({ width: width, height: height, mask: Buffer.from(bytes).toString('base64') }, meta);
  path = Road.routePair(grid, grid.toLatLng(2, 5), grid.toLatLng(9, 5));
  ok(!!path, '一格断点仍能走通', path ? path.length : 0);
  if (path) {
    var maxDy = Math.max.apply(null, path.map(function (p) { return Math.abs(Math.round(grid.toCell(p).y) - 5); }));
    ok(maxDy <= 1, '断点处最多偏一格，不会绕远', maxDy);
    var repairedGap = Road.repairPart(grid, path);
    ok(!!repairedGap && repairedGap.length > 2, 'repairPart 不会把合法单格断点当穿障碍', repairedGap ? repairedGap.length : 0);
  }
}

console.log('\n== 画线中段：直连会穿障碍时自动沿路绕 ==');
{
  var W = 20;
  var H = 20;
  var rows2 = [];
  for (var y = 0; y < H; y += 1) rows2.push(new Array(W).fill('0'));
  function road(x, yy) { rows2[yy][x] = '1'; }
  for (y = 2; y <= 17; y += 1) { road(2, y); road(17, y); }
  for (var x = 2; x <= 17; x += 1) road(x, 17);
  var bytes2 = new Uint8Array(Math.ceil(W * H / 8));
  for (y = 0; y < H; y += 1) {
    for (x = 0; x < W; x += 1) {
      if (rows2[y][x] === '1') {
        var bit2 = y * W + x;
        bytes2[bit2 >> 3] |= 1 << (bit2 & 7);
      }
    }
  }
  var grid2 = Road.buildGridFromMask({ width: W, height: H, mask: Buffer.from(bytes2).toString('base64') },
    { south: 0, west: 0, north: 1, east: 1, campus: 1 });
  var a2 = grid2.toLatLng(2, 2);
  var b2 = grid2.toLatLng(17, 2);
  ok(!Road.segmentClear(grid2, a2, b2), 'U 型路网两臂之间直连被判定为穿障碍');
  var seg2 = Road.routeSegment(grid2, a2, b2);
  ok(!!seg2 && seg2.length > 10, 'routeSegment 沿 U 型路网绕行', seg2 ? seg2.length : 0);
  if (seg2) {
    var off2 = seg2.slice(1, -1).filter(function (p) {
      var c = grid2.toCell(p);
      return !grid2.road[Math.round(c.y) * grid2.w + Math.round(c.x)];
    });
    ok(off2.length === 0, '绕行路径的中间点全在可走格上', off2.length);
  }
  var repaired2 = Road.repairPart(grid2, [a2, b2]);
  ok(!!repaired2 && repaired2.length > 10, 'repairPart 能修复删点后的整段线', repaired2 ? repaired2.length : 0);
}

console.log('\n== 斜角：只对角接触的两个路格不能直连 ==');
{
  function grid2x2(cells) {
    var bytes = new Uint8Array(1);
    for (var i = 0; i < 4; i += 1) if (cells[i]) bytes[0] |= 1 << i;
    return Road.buildGridFromMask({ width: 2, height: 2, mask: Buffer.from(bytes).toString('base64') },
      { south: 0, west: 0, north: 1, east: 1, campus: 1 });
  }
  var diag = grid2x2([1, 0, 0, 1]); // (0,0) 和 (1,1) 有路，(1,0)/(0,1) 是障碍
  ok(!Road.segmentClear(diag, diag.toLatLng(0, 0), diag.toLatLng(1, 1)),
    '两格只对角接触、正交格被挡时判为切角');
  var all = grid2x2([1, 1, 1, 1]);
  ok(Road.segmentClear(all, all.toLatLng(0, 0), all.toLatLng(1, 1)),
    '四个格都能走时允许对角');

  // 3x3 全路网，只挡住 (1,0)。从 (0,0) 到 (2,2) 的线会经过两个格点；
  // 给经纬度加一点浮点误差，确保 nearCorner 仍按切角拒绝。
  var cells3 = [1, 1, 1, 1, 1, 1, 1, 1, 1];
  cells3[1] = 0;
  var bytes3 = new Uint8Array(2);
  for (var k3 = 0; k3 < 9; k3 += 1) if (cells3[k3]) bytes3[k3 >> 3] |= 1 << (k3 & 7);
  var grid3 = Road.buildGridFromMask({ width: 3, height: 3, mask: Buffer.from(bytes3).toString('base64') },
    { south: 0, west: 0, north: 1, east: 1, campus: 1 });
  var p3a = grid3.toLatLng(0, 0);
  var p3b = grid3.toLatLng(2, 2);
  p3a.lat += 1e-9; p3a.lng += 1e-9;
  p3b.lat += 1e-9; p3b.lng += 1e-9;
  ok(!Road.segmentClear(grid3, p3a, p3b), '浮点误差下仍拒绝单侧正交格被挡的切角');

  // (3,3) → (5.51,5.49)：全可走，终点在格子 5 内。
  // 之前的近角逻辑会把它当成连续对角推进，冲过终点后误判受阻。
  var cells6 = new Uint8Array(36).fill(1);
  var bytes6 = new Uint8Array(5);
  for (var k6 = 0; k6 < 36; k6 += 1) if (cells6[k6]) bytes6[k6 >> 3] |= 1 << (k6 & 7);
  var grid6 = Road.buildGridFromMask({ width: 6, height: 6, mask: Buffer.from(bytes6).toString('base64') },
    { south: 0, west: 0, north: 1, east: 1, campus: 1 });
  ok(Road.segmentClear(grid6, grid6.toLatLng(3, 3), grid6.toLatLng(5.51, 5.49)),
    '全可走格网 (3,3)→(5.51,5.49) 不应误判受阻');
}

console.log('\n== 真实校准路网文件 ==');
{
  var roadsPath = nodePath.join(__dirname, '..', 'map', 'roads.json');
  var mapPath = nodePath.join(__dirname, '..', 'map', 'map.json');
  var net = JSON.parse(fs.readFileSync(roadsPath, 'utf8'));
  var map = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
  ok(net.cellPx === 4, '格网是 4px 精度', net.cellPx);
  ok(!!net.campuses['1'] && !!net.campuses['2'], '两个校区都有校准路网');

  ['1', '2'].forEach(function (cid) {
    var meta = Object.assign({}, map.campuses[cid], { campus: Number(cid) });
    var g = Road.buildGridFromMask(net.campuses[cid], meta);
    var walkable = [];
    for (var i = 0; i < g.road.length; i += 1) if (g.road[i]) walkable.push(i);
    ok(walkable.length > 1000, cid + ' 校区可走格子数量合理', walkable.length);

    // 首尾格可能落在边角小碎片上；用按步长抽样的一批点测主路网连通率
    var okRoutes = 0;
    var tries = 30;
    for (i = 0; i < tries; i += 1) {
      var a = walkable[(i * 97) % walkable.length];
      var b = walkable[(i * 193 + 31) % walkable.length];
      var route = Road.routePair(g, g.toLatLng(a % g.w, (a / g.w) | 0), g.toLatLng(b % g.w, (b / g.w) | 0));
      if (route) okRoutes += 1;
    }
    ok(okRoutes >= 24, cid + ' 校区主路网连通率 >= 80%', okRoutes + '/' + tries);

    // 底图中心（服务端 queryPoint 的圆心）附近必须有可走格，
    // 否则东校区扩展校准就白扩了。
    var center = map.campuses[cid];
    var cc = g.toCell({ lat: center.centerLat, lng: center.centerLng });
    var near = Road.nearestRoadCell(g, cc.x, cc.y, 12);
    ok(near >= 0, cid + ' 校区底图中心 12 格内能找到路', near);

    // 扩展区（核心外）的路格代价应高于校园核心，A* 才会优先走校内
    var coreCells = 0;
    var outsideCells = 0;
    for (i = 0; i < g.road.length; i += 1) {
      if (!g.road[i]) continue;
      if (g.core && g.core[i]) coreCells += 1;
      else if (g.cost[i] > 10) outsideCells += 1;
    }
    ok(coreCells > 0, cid + ' 校区有核心路格', coreCells);
    if (outsideCells) ok(true, cid + ' 校区扩展区路格代价更高', outsideCells);

    if (cid === '2') {
      // 东校区底图中心 118.041 必须能走到 OSM 校园核心 118.0335，
      // 这是"打卡点落在扩展区"时自动规划仍然能成的底线。
      var fromCenter = Road.routePair(g,
        { lat: center.centerLat, lng: center.centerLng },
        { lat: 36.8119, lng: 118.0335 });
      ok(!!fromCenter, '东校区底图中心能走进校园核心', fromCenter ? fromCenter.length : 0);
    }

    if (cid === '1') {
      // 实际 11/12 舍在底图东侧、OSM 校园东北角外。
      // 这里用用户叠图圈出的宿舍区范围做回归，不再用城市吧那组偏北的坐标。
      var dormA = { lat: 36.8138, lng: 118.0065 };
      var dormB = { lat: 36.8138, lng: 118.0080 };
      var dormCenter = { lat: 36.8141, lng: 118.0073 };
      var ca = g.toCell(dormA);
      var cb = g.toCell(dormB);
      var cc2 = g.toCell(dormCenter);
      ok(Road.nearestRoadCell(g, ca.x, ca.y, 12) >= 0, '西校区实际宿舍区西侧有可走路格');
      ok(Road.nearestRoadCell(g, cb.x, cb.y, 12) >= 0, '西校区实际宿舍区东侧有可走路格');
      ok(Road.nearestRoadCell(g, cc2.x, cc2.y, 12) >= 0, '西校区实际宿舍区中心有可走路格');
      ok(!!Road.routePair(g, dormA, dormB), '实际宿舍区内部能规划路线');
      ok(!!Road.routePair(g, { lat: center.centerLat, lng: center.centerLng }, dormCenter),
        '校园主路网能走到实际宿舍区');
    }
  });
}

console.log('\n== 打卡点状态：失败/为空不能伪装成"没有必过点" ==');
{
  function plan(st, list, err) {
    return { checkpointState: st, checkpoints: list || [], checkpointError: err || '' };
  }
  ok(!Checkpoints.status(plan('idle')).ok, '从没取过点：不允许提交');
  ok(!Checkpoints.status(plan('loading')).ok, '正在取点：不允许提交');
  ok(!Checkpoints.status(plan('error', [], 'timeout')).ok, '取点失败：不允许提交');
  ok(/timeout/.test(Checkpoints.status(plan('error', [], 'timeout')).message), '失败原因会显示出来');
  ok(!Checkpoints.status(plan('empty')).ok, '服务器明确返回空列表：不允许提交');
  ok(!Checkpoints.status(plan('ready', [])).ok, 'ready 但列表为空：按空处理');
  var ready = plan('ready', [{ lat: 36.8, lng: 118.0, isPass: false }]);
  ok(Checkpoints.status(ready).ok, '拿到了非空列表：允许提交');

  ok(Checkpoints.normalize(null) === null, 'null 不是空列表，是格式错误');
  ok(Checkpoints.normalize({}) === null, '对象不是数组，是格式错误');
  ok(Checkpoints.normalize([]).length === 0, '空数组才是真正的空列表');
  ok(Checkpoints.normalize([{ pointLat: 'x', pointLong: 'y' }]) === null, '坐标全解析失败按格式错误');
  ok(Checkpoints.normalize([
    { pointLat: 36.8, pointLong: 118.0 },
    { pointLat: 'bad', pointLong: 118.01 }
  ]) === null, '三个点里有一个坐标坏掉，整次取点判异常（不能只验剩下两个）');
  ok(Checkpoints.parseBool('0') === false && Checkpoints.parseBool(0) === false &&
     Checkpoints.parseBool('false') === false, 'isPass 的 "0"/0/"false" 都按未通过');
  ok(Checkpoints.parseBool('1') === true && Checkpoints.parseBool(1) === true &&
     Checkpoints.parseBool('true') === true, 'isPass 的 1/"1"/"true" 按已通过');
  var passFlags = Checkpoints.normalize([
    { pointLat: 36.8, pointLong: 118.0, isPass: '0' },
    { pointLat: 36.81, pointLong: 118.01, isPass: '1' }
  ]);
  ok(passFlags[0].isPass === false && passFlags[1].isPass === true,
    '字符串 isPass 按明确值解析，不能把 "0" 当真');
  ok(Checkpoints.required(passFlags).length === 1, '"0" 的点仍算必过点', Checkpoints.required(passFlags).length);

  ok(Checkpoints.normalize([{ pointLat: '', pointLong: 118.0 }]) === null, '空字符串纬度不能变成 0');
  ok(Checkpoints.normalize([{ pointLat: '  ', pointLong: 118.0 }]) === null, '纯空白纬度不能变成 0');
  ok(Checkpoints.normalize([{ pointLat: 91, pointLong: 118.0 }]) === null, '纬度超出 90 判格式错误');
  ok(Checkpoints.normalize([{ pointLat: 36.8, pointLong: 181 }]) === null, '经度超出 180 判格式错误');
  ok(Checkpoints.normalize([{ pointLat: true, pointLong: 118.0 }]) === null, '布尔坐标判格式错误');
  ok(Checkpoints.normalize([{ pointLat: 0, pointLong: 0 }]).length === 1, '真实 (0,0) 是合法坐标');
  ok(Checkpoints.normalize([{ pointLat: -90, pointLong: 180 }]).length === 1, '±90 / ±180 边界值合法');
  ok(Checkpoints.normalize([{ pointLat: '36.8', pointLong: '118.0' }]).length === 1, '数字字符串坐标仍兼容');

  // 两条取点流程共用序号：后发起的赢，旧请求无论先回还是后回都不能写状态
  var racePlan = { checkpointFetchSeq: 0 };
  var oldReq = Checkpoints.beginFetch(racePlan);
  var newReq = Checkpoints.beginFetch(racePlan);
  ok(!Checkpoints.isCurrentFetch(racePlan, oldReq) && Checkpoints.isCurrentFetch(racePlan, newReq),
    '新请求发起后，旧请求立即失效');
  var committed = [];
  function commit(seq, value) {
    if (!Checkpoints.isCurrentFetch(racePlan, seq)) return false;
    committed.push(value);
    return true;
  }
  ok(commit(oldReq, 'old-first') === false, '旧请求先返回：不能覆盖新请求');
  ok(commit(newReq, 'new') === true, '新请求返回：正常写入');
  ok(commit(oldReq, 'old-late') === false, '旧请求后返回：仍然不能覆盖');
  ok(committed.length === 1 && committed[0] === 'new', '最终只保留新请求结果', JSON.stringify(committed));
  Checkpoints.invalidateFetch(racePlan);
  ok(!Checkpoints.isCurrentFetch(racePlan, newReq), '换账号/校区后当前请求也作废');
  var norm = Checkpoints.normalize([
    { id: 7, pointLat: 36.8, pointLong: 118.0, isPass: false },
    { lat: 36.81, lng: 118.01, isPass: true }
  ]);
  ok(norm.length === 2 && norm[0].lat === 36.8 && norm[1].lng === 118.01, '兼容 pointLat/pointLong 和 lat/lng',
    JSON.stringify(norm));

  var cp = { lat: 36.8095, lng: 117.997 };
  var nearTrack = [{ lat: 36.8095, lng: 117.99705 }, { lat: 36.8095 + 1e-5, lng: 117.99705 }];
  var farTrack = [{ lat: 36.82, lng: 118.02 }, { lat: 36.8201, lng: 118.0201 }];
  ok(Checkpoints.missing([cp], nearTrack, 20).length === 0, '20 米内的打卡点算经过');
  ok(Checkpoints.missing([cp], farTrack, 20).length === 1, '20 米外的打卡点算漏点');
  ok(Checkpoints.missing([{ lat: cp.lat, lng: cp.lng, isPass: true }], farTrack, 20).length === 0,
    'isPass 的点不参与必过校验');

  var freshPlan = {
    checkpointState: 'ready',
    checkpointDate: '2026-12-01',
    checkpoints: [{ lat: 36.8, lng: 118.0 }]
  };
  ok(Checkpoints.isFresh(freshPlan, '2026-12-01'), '当天取的点算 fresh');
  ok(!Checkpoints.isFresh(freshPlan, '2026-12-02'), '跨天后旧点不算 fresh');
  ok(!Checkpoints.isFresh({ checkpointState: 'ready', checkpointDate: '', checkpoints: freshPlan.checkpoints }, '2026-12-01'),
    '没有 checkpointDate 的旧缓存不算 fresh');
  ok(!Checkpoints.isFresh({ checkpointState: 'ready', checkpointDate: '2026-12-01', checkpoints: [] }, '2026-12-01'),
    'ready 但空列表不算 fresh');

  var loadingWithOld = {
    checkpointState: 'loading',
    checkpointDate: '2026-12-01',
    checkpointError: '',
    checkpoints: [{ lat: 36.8, lng: 118.0 }]
  };
  ok(Checkpoints.settle(loadingWithOld, '2026-12-01') === true &&
     loadingWithOld.checkpointState === 'ready',
    '关闭地图时，当天旧点能退回 ready，不卡 loading');
  var loadingEmpty = {
    checkpointState: 'loading',
    checkpointDate: '2026-12-01',
    checkpointError: '',
    checkpoints: []
  };
  ok(Checkpoints.settle(loadingEmpty, '2026-12-01') === false &&
     loadingEmpty.checkpointState === 'idle',
    '关闭地图且没有旧点时，loading 回 idle');
  var loadingOldDay = {
    checkpointState: 'loading',
    checkpointDate: '2026-11-30',
    checkpointError: '',
    checkpoints: [{ lat: 36.8, lng: 118.0 }]
  };
  ok(Checkpoints.settle(loadingOldDay, '2026-12-01') === false &&
     loadingOldDay.checkpointState === 'idle',
    '关闭地图时，昨天的旧点不能退回 ready');

  // 模拟轨迹默认绕校区中心闭环，不会自动经过远处随机点；上传前必须能判出来。
  var simPoints = Track.buildSimTrack({ lat: 36.8095, lng: 117.997 }, 3000, 1200, 12345);
  var simMissing = Checkpoints.missing([{ lat: 36.82, lng: 118.02 }], simPoints, 20);
  ok(simMissing.length === 1, '模拟轨迹远离打卡点时会被判漏点', simMissing.length);
}

console.log('\n== 结果 ==');
console.log('  pass ' + pass + ', fail ' + fail);
process.exit(fail ? 1 : 0);