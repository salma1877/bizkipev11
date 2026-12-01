/* Small notice when there is no internet. The invoice builder keeps working; cloud features pause. */
(function () {
  'use strict';
  var bar = null;
  function show() {
    if (bar || !document.body) return;
    bar = document.createElement('div');
    bar.id = 'offlineNotice';
    bar.setAttribute('role', 'status');
    bar.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);bottom:calc(14px + env(safe-area-inset-bottom));z-index:9998;max-width:min(92vw,420px);box-sizing:border-box;background:#241b3d;color:#fff;border-radius:999px;padding:9px 16px;font:600 13px/1.35 system-ui,-apple-system,Segoe UI,sans-serif;text-align:center;box-shadow:0 6px 20px rgba(36,27,61,.3)';
    bar.textContent = /^\/dashboard/.test(location.pathname)
      ? "You're offline. You can view and print your saved data. Changes are paused."
      : "You're offline. You can still make invoices. Documents you save are kept on this phone and upload when you're back online.";
    document.body.appendChild(bar);
  }
  function hide() { if (bar && bar.parentNode) bar.parentNode.removeChild(bar); bar = null; }
  function sync() { if (navigator.onLine === false) show(); else hide(); }
  window.addEventListener('offline', sync);
  window.addEventListener('online', sync);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', sync); else sync();
})();
