/**
 * API 介面層（連線 Google Apps Script 後端）
 */
(function () {
  const CFG = window.APP_CONFIG;

  class RemoteApi {
    constructor(url) {
      this.url = url;
      this.mode = url ? 'google' : 'unconfigured';
    }
    async call(action, payload = {}) {
      if (!this.url) {
        throw new Error('尚未設定系統連線網址（請檢查 js/config.js 的 API_URL）');
      }
      let res;
      try {
        res = await fetch(this.url, {
          method: 'POST',
          // 使用 text/plain 避免 CORS preflight（Apps Script 不支援 OPTIONS）
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          body: JSON.stringify(Object.assign({ action }, payload)),
          redirect: 'follow',
        });
      } catch (e) {
        throw new Error('無法連線到伺服器，請檢查網路或 API_URL 設定');
      }
      if (!res.ok) {
        throw new Error(`伺服器忙碌或回應異常（HTTP ${res.status}），請稍後再試`);
      }
      let j;
      try {
        j = await res.json();
      } catch (_) {
        throw new Error('伺服器回應格式異常，請稍後再試或聯絡管理員');
      }
      if (!j.ok) throw new Error(j.error || '未知錯誤');
      return j.data;
    }
  }

  window.API = new RemoteApi(CFG.API_URL);
})();
