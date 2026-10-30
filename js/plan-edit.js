/* ==========================================================================
 * plan-edit.js —— 手绘路线的撤销/重做核心
 *
 * 单独抽出来的原因：
 *   清空多笔路线时，旧实现把 parts 一次性拼进 redo，重做时从后往前 pop，
 *   笔顺会整个反过来（A→B→C 变成 C→B→A）。撤销/重做本质是一个快照栈，
 *   不是"点的集合"，所以这里只做快照，不猜点。
 *
 * 约定：
 *   past / future 都是"改动前的 parts 快照"栈，栈顶是最近一次。
 *   parts 的每个点是 {lat, lng}，这里只复制坐标，不引用原对象。
 * ========================================================================== */
(function (global) {
  'use strict';

  var MAX = 60;

  function clonePoint(p) {
    return { lat: Number(p.lat), lng: Number(p.lng) };
  }

  function cloneParts(parts) {
    var out = [];
    for (var i = 0; i < (parts || []).length; i += 1) {
      var src = parts[i] || [];
      var line = [];
      for (var j = 0; j < src.length; j += 1) line.push(clonePoint(src[j]));
      out.push(line);
    }
    return out;
  }

  function push(past, future, parts, before, max) {
    var limit = max || MAX;
    past.push(cloneParts(before || parts));
    while (past.length > limit) past.shift();
    future.length = 0;
  }

  function undo(past, future, parts) {
    if (!past.length) return null;
    future.push(cloneParts(parts));
    return past.pop();
  }

  function redo(past, future, parts, max) {
    if (!future.length) return null;
    past.push(cloneParts(parts));
    while (past.length > (max || MAX)) past.shift();
    return future.pop();
  }

  /* 清空 = 从最后一笔开始一笔一笔删。
     每一笔删除前都压一次快照，这样「重做」会按 C→B→A 的反向恢复，
     最终笔顺仍然是 A→B→C，不会倒过来。 */
  function clear(parts, past, future, max) {
    var next = parts || [];
    for (var i = next.length - 1; i >= 0; i -= 1) {
      if (!next[i] || next[i].length < 2) continue;
      push(past, future, next, null, max);
      next.splice(i, 1);
    }
    next.length = 0;
    return next;
  }

  function reset(past, future) {
    if (past) past.length = 0;
    if (future) future.length = 0;
  }

  global.PlanEdit = {
    cloneParts: cloneParts,
    push: push,
    undo: undo,
    redo: redo,
    clear: clear,
    reset: reset,
    MAX: MAX
  };
})(typeof window !== 'undefined' ? window : globalThis);