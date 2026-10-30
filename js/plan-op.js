/* ==========================================================================
 * plan-op.js —— 异步规划的"操作序号"
 *
 * 问题：打开西校区自动规划，回调还没回来就关掉并切到东校区，
 *       旧回调醒来后会把西校区的打卡点/路网写进当前状态。
 *
 * 做法：每次开关/切校区都 begin() 一个新序号；异步回调拿着旧序号回来时，
 *       只有"序号仍是最新 + 规划器还开着 + 校区没变"才允许写状态。
 * ========================================================================== */
(function (global) {
  'use strict';

  function createSequence() {
    var seq = 0;
    return {
      begin: function () {
        seq += 1;
        return seq;
      },
      current: function () {
        return seq;
      },
      isCurrent: function (token, campus, active, currentCampus) {
        return token === seq && !!active && Number(campus) === Number(currentCampus);
      }
    };
  }

  global.PlanOp = { createSequence: createSequence };
})(typeof window !== 'undefined' ? window : globalThis);