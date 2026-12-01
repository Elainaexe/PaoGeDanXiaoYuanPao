/* ==========================================================================
 * checkpoints.js —— 打卡点的"是否真的拿到了"和"是否真的经过"
 *
 * 背景：
 *   旧流程在 queryPoint 失败或返回格式不对时，把 checkpoints 清空，
 *   后面 requiredCheckpoints() 就变成空数组——"没有必过点"，路线/模拟轨迹
 *   都能直接完成并上传。这是把"获取失败"伪装成了"本次不需要打卡"。
 *
 * 约定：
 *   checkpointState:
 *     idle    还没请求过（登录后、切校区后）
 *     loading 正在请求
 *     ready   拿到了非空列表
 *     empty   服务器明确返回空列表
 *     error   网络/业务/格式错误
 *   只有 ready 才允许完成路线和上传；empty/error/idle 都必须拦住。
 * ========================================================================== */
(function (global) {
  'use strict';

  function status(plan) {
    var st = plan && plan.checkpointState;
    var list = (plan && plan.checkpoints) || [];
    if (st === 'loading') {
      return { ok: false, code: 'loading', message: '正在获取本次打卡点，稍等一下。' };
    }
    if (st === 'error') {
      return {
        ok: false,
        code: 'error',
        message: '本次打卡点获取失败' + (plan && plan.checkpointError ? '：' + plan.checkpointError : '') +
          '。没拿到打卡点就不能提交，请重试。'
      };
    }
    if (st === 'empty' || (st === 'ready' && !list.length)) {
      return {
        ok: false,
        code: 'empty',
        message: '服务器本次没有下发打卡点。没有必过点就无法确认成绩有效，不能提交。'
      };
    }
    if (st !== 'ready') {
      return {
        ok: false,
        code: 'idle',
        message: '还没有获取本次打卡点。先点「开始跑步 · 路线规划」取点，再上传。'
      };
    }
    return { ok: true, code: 'ready', message: '' };
  }

  function parseBool(v) {
    if (v === true || v === 1) return true;
    if (typeof v === 'string') {
      var s = v.trim().toLowerCase();
      return s === 'true' || s === '1' || s === 'yes' || s === 'y';
    }
    return false;
  }

  function parseCoord(v) {
    if (v === null || v === undefined) return null;
    if (typeof v === 'boolean') return null;
    if (typeof v !== 'number' && typeof v !== 'string') return null;
    if (typeof v === 'string' && v.trim() === '') return null;
    var n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  /* 把服务器返回的数组转成内部结构。
     返回 null 表示格式不对；返回 [] 表示服务器明确给了空列表。
     字段兼容 pointLat/pointLong 和 lat/lng 两种写法。
     任何一个点坐标非法都判整次失败：不能悄悄丢掉一个点，
     否则三个必过点会变成两个，最后出现"少经过一个也能传"。 */
  function normalize(list) {
    if (!Array.isArray(list)) return null;
    var out = [];
    for (var i = 0; i < list.length; i += 1) {
      var p = list[i];
      if (!p || typeof p !== 'object') return null;
      var lat = parseCoord(p.pointLat != null ? p.pointLat : p.lat);
      var lng = parseCoord(p.pointLong != null ? p.pointLong : p.lng);
      // 空字符串不能因为 Number('') === 0 被当成 (0,0)；
      // 超范围坐标同样判格式错误，避免把路线规划到地图外。
      if (lat === null || lng === null) return null;
      if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
      out.push({
        id: p.id != null ? p.id : i,
        lat: lat,
        lng: lng,
        // "0" / "false" / 0 都必须是未通过；只有明确 true/1/"1"/"true" 才算已通过
        isPass: parseBool(p.isPass)
      });
    }
    return out;
  }

  function required(list) {
    return (Array.isArray(list) ? list : []).filter(function (cp) {
      return cp && !cp.isPass;
    });
  }

  /* 路线规划取点和上传前取点共用的请求序号。
     后发起的请求赢；旧请求的成功/失败回调都不能写状态。 */
  function beginFetch(plan) {
    var next = (Number(plan && plan.checkpointFetchSeq) || 0) + 1;
    if (plan) plan.checkpointFetchSeq = next;
    return next;
  }

  function isCurrentFetch(plan, seq) {
    return !!(plan && plan.checkpointFetchSeq === seq);
  }

  function invalidateFetch(plan) {
    if (plan) plan.checkpointFetchSeq = (Number(plan.checkpointFetchSeq) || 0) + 1;
  }

  /* 打卡点必须是"今天取的、拿到非空列表"才算 ready。
     页面跨天不关时，内存里和缓存里的旧点都不能继续用。 */
  function isFresh(plan, today) {
    return !!(plan &&
      plan.checkpointState === 'ready' &&
      plan.checkpointDate &&
      plan.checkpointDate === today &&
      Array.isArray(plan.checkpoints) &&
      plan.checkpoints.length);
  }

  /* 取点请求被关闭/作废时调用：有当天旧点就退回 ready，没有就回 idle。
     返回最终是否 ready。 */
  function settle(plan, today) {
    if (!plan || plan.checkpointState !== 'loading') return isFresh(plan, today);
    if (Array.isArray(plan.checkpoints) && plan.checkpoints.length &&
        plan.checkpointDate === today) {
      plan.checkpointState = 'ready';
      plan.checkpointError = '';
      return true;
    }
    plan.checkpoints = [];
    plan.checkpointState = 'idle';
    plan.checkpointError = '';
    plan.checkpointDate = '';
    return false;
  }

  /* 返回没被轨迹覆盖的必过打卡点；points 是一整条连续轨迹。 */
  function missing(list, points, radius) {
    var req = required(list);
    if (!Array.isArray(points) || points.length < 2) return req.slice();
    var r = radius == null ? 20 : radius;
    return req.filter(function (cp) {
      return !global.Geo.coveredByParts(cp, [points], r);
    });
  }

  global.Checkpoints = {
    status: status,
    normalize: normalize,
    parseBool: parseBool,
    required: required,
    beginFetch: beginFetch,
    isCurrentFetch: isCurrentFetch,
    invalidateFetch: invalidateFetch,
    isFresh: isFresh,
    settle: settle,
    missing: missing
  };
})(typeof window !== 'undefined' ? window : globalThis);