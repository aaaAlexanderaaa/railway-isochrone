// Role: Side Panel 侧离线引擎 Worker 生命周期、超时与请求队列管理。
// 契约：docs/specs/extension.md；独立封装 Worker 通信，不接触 DOM 或 Chrome tabs。
'use strict';

(function (globalScope) {
  function createWorkerClient(onFatalError) {
    let worker = null;
    let seq = 0;
    const pending = new Map();

    function stop(err) {
      if (worker) worker.terminate();
      worker = null;
      for (const p of pending.values()) {
        clearTimeout(p.timer);
        p.reject(err || new Error('计算进程已重置'));
      }
      pending.clear();
    }

    function call(method, args = {}) {
      if (!worker) return Promise.reject(new Error('计算引擎尚未就绪'));
      const id = ++seq;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error('计算超时'));
        }, 60000);
        pending.set(id, { resolve, reject, timer });
        worker.postMessage({ id, method, args });
      });
    }

    async function boot(bootInfo) {
      stop();
      worker = new Worker(chrome.runtime.getURL('engine-worker.js'));
      worker.onerror = () => {
        if (onFatalError) onFatalError('计算引擎异常，请刷新侧边栏');
      };
      worker.onmessage = ({ data }) => {
        const p = pending.get(data.id);
        if (!p) return;
        pending.delete(data.id);
        clearTimeout(p.timer);
        if (data.ok) p.resolve(data.result);
        else p.reject(new Error(data.error || '计算失败'));
      };
      try {
        return await call('boot', { netUrl: bootInfo.netUrl });
      } finally {
        if (bootInfo.revokeUrl) URL.revokeObjectURL(bootInfo.revokeUrl);
      }
    }

    return { boot, call, stop };
  }

  globalScope.RailWorkerClient = { createWorkerClient };
})(typeof globalThis !== 'undefined' ? globalThis : self);
