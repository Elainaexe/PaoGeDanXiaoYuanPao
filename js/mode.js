/* ==========================================================================
 * mode.js —— 轨迹模式切换时的公里数归属
 *
 * 规则：
 *   - 进「手绘路线」前，把当前模拟公里数存进 simKm；
 *   - 手绘模式下输入框显示路线长度，用户改不了，也不能污染 simKm；
 *   - 退出到手绘/真实/模拟时，把 simKm 还回去，而不是留着路线长度的 5km。
 * ========================================================================== */
(function (global) {
  'use strict';

  function num(v, fallback) {
    var n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : (fallback || 0);
  }

  function enterPlan(currentKm, routeMeters) {
    var simKm = num(currentKm, 0);
    return {
      simKm: simKm,
      km: Math.max(0, num(routeMeters, 0) / 1000)
    };
  }

  function leavePlan(simKm) {
    return { km: num(simKm, 0) };
  }

  /* 只有非手绘模式的输入才写回 simKm；手绘模式的公里数来自路线本身。 */
  function kmChanged(mode, simKm, km) {
    return mode === 'plan' ? num(simKm, 0) : num(km, 0);
  }

  global.Mode = {
    enterPlan: enterPlan,
    leavePlan: leavePlan,
    kmChanged: kmChanged
  };
})(typeof window !== 'undefined' ? window : globalThis);