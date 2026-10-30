/* ==========================================================================
 * api-policy.js —— 请求重试/回退策略
 *
 * 背景：
 *   为了避免重复提交成绩，旧实现把所有"非读接口"都当成写操作：
 *   不换备用地址、不换签名、只发一次。结果登录也被一起锁死——
 *   模拟签名失效时，登录本来该自动探测下一种签名，却直接提示登录失败。
 *
 * 正确分类：
 *   - 读接口：可重试、可换地址、可换签名；
 *   - 登录：可重试、可换地址、可换签名（鉴权失败不会产生业务数据）；
 *   - 其它写接口（addRunInfo 等）：只打主地址一次，不换签名。
 * ========================================================================== */
(function (global) {
  'use strict';

  function forPath(path, opts, sets) {
    var options = opts || {};
    var readOnly = sets && sets.readOnly;
    var auth = sets && sets.auth;
    var isAuth = !!(auth && auth.has && auth.has(path));
    var isRead = !!(readOnly && readOnly.has && readOnly.has(path));
    var retryable = isRead || isAuth;
    var canRetry = options.retry !== false && retryable;
    var maxRetries = typeof options.maxRetries === 'number' ? options.maxRetries : 2;

    return {
      isRead: isRead,
      isAuth: isAuth,
      retryable: retryable,
      attempts: canRetry ? maxRetries + 1 : 1,
      allowProxy: retryable,
      allowSignerFallback: retryable && options.noSignerFallback !== true
    };
  }

  global.ApiPolicy = { forPath: forPath };
})(typeof window !== 'undefined' ? window : globalThis);