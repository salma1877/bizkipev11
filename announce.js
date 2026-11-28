/* BizKipe site announcement: a slim, dismissible bar at the top of the page. Set from the admin page. */
(function () {
  'use strict';
  function esc(s) { var d = document.createElement('div'); d.textContent = s; return d.innerHTML; }
  function safeLink(u) { return typeof u === 'string' && (/^\/(?!\/)/.test(u) || /^https:\/\//i.test(u)); }
  var xhr;
  try { xhr = fetch('/api/announcement', { headers: { Accept: 'application/json' } }); } catch (e) { return; }
  xhr.then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
    var a = d && d.announcement;
    if (!a || !a.message || document.getElementById('siteAnnouncement')) return;
    var key = 'bizkipe_ann_' + a.key;
    try { if (localStorage.getItem(key)) return; } catch (e) {}
    var pal = { info: ['#eee9ff', '#3b2a86', '#d9d0f7'], success: ['#e2f8ec', '#0f5c39', '#bfe9d1'], warning: ['#fff4d6', '#7a4d00', '#f0dfb3'] }[a.level] || ['#eee9ff', '#3b2a86', '#d9d0f7'];
    var bar = document.createElement('div');
    bar.id = 'siteAnnouncement';
    bar.setAttribute('role', 'status');
    bar.style.cssText = 'box-sizing:border-box;width:100%;background:' + pal[0] + ';color:' + pal[1] + ';border-bottom:1px solid ' + pal[2] + ';padding:9px 44px 9px 14px;position:relative;font:600 14px/1.4 system-ui,-apple-system,Segoe UI,sans-serif;text-align:center';
    var html = '<span>' + esc(a.message) + '</span>';
    if (a.link_url && safeLink(a.link_url)) {
      var ext = /^https:/i.test(a.link_url);
      html += ' <a href="' + esc(a.link_url).replace(/"/g, '&quot;') + '"' + (ext ? ' target="_blank" rel="noopener noreferrer"' : '') + ' style="color:inherit;text-decoration:underline;white-space:nowrap">' + esc(a.link_label || 'Learn more') + '</a>';
    }
    bar.innerHTML = html;
    var x = document.createElement('button');
    x.type = 'button'; x.setAttribute('aria-label', 'Dismiss announcement'); x.textContent = '×';
    x.style.cssText = 'position:absolute;right:6px;top:50%;transform:translateY(-50%);background:none;border:0;color:inherit;font-size:22px;line-height:1;width:36px;height:36px;cursor:pointer;padding:0';
    x.addEventListener('click', function () { try { localStorage.setItem(key, '1'); } catch (e) {} if (bar.parentNode) bar.parentNode.removeChild(bar); });
    bar.appendChild(x);
    document.body.insertBefore(bar, document.body.firstChild);
  }).catch(function () {});
})();
