/*
 * 「全球找对象」通知用 Service Worker
 * ------------------------------------------------------------
 * 为什么需要这个独立文件：
 *   浏览器规范不允许用 blob: URL 注册 Service Worker（会直接抛
 *   "The URL protocol of the script ('blob:...') is not supported"），
 *   因此必须是一个真实的、与本页同源的脚本文件。
 *
 * 它做三件事：
 *   ① 让页面能用 registration.showNotification() 弹系统通知。
 *      为什么不用 new Notification()：页面被切到后台时，构造器会抛
 *      InvalidStateError（Illegal constructor），只有 SW 的通知不受影响。
 *   ② 接收服务端推来的 push（v6.9.91 起）。这是「网页关掉也能收到」的关键：
 *      页面不在跑，浏览器也会把推送交给 SW 唤醒它。
 *   ③ 订阅过期时自动重新订阅，并把新订阅交回页面同步到服务器。
 *
 * 本文件不缓存任何资源、不拦截任何请求，纯粹用来承载通知。
 */

self.addEventListener('install', function (e) {
  self.skipWaiting();
});

self.addEventListener('activate', function (e) {
  e.waitUntil(self.clients.claim());
});

// ---------- 服务端推送 ----------
// 载荷约定：{ title, body, url, tag, icon }
// 解析失败也要弹，宁可显示一句通用文案，也别让用户以为没收到。
self.addEventListener('push', function (e) {
  var d = {};
  if (e.data) {
    try { d = e.data.json(); }
    catch (err) {
      try { d = { body: e.data.text() }; } catch (e2) { d = {}; }
    }
  }
  var title = d.title || '全球找对象';
  var opts = {
    body: d.body || '有新消息，点开看看',
    icon: d.icon || './apple-touch-icon.png',
    badge: './apple-touch-icon.png',
    tag: d.tag || 'cpdd-push',
    data: { url: d.url || './' },
    vibrate: [14, 60, 14],
    // 同一 tag 覆盖而不是叠一屏；不同 tag 才各自堆叠
    renotify: !!d.tag
  };
  e.waitUntil(self.registration.showNotification(title, opts));
});

// 订阅失效（常见于浏览器轮换端点、清缓存、长时间未打开）时自动重订，
// 并把新订阅 postMessage 给页面，由页面写回数据库。
self.addEventListener('pushsubscriptionchange', function (e) {
  e.waitUntil(
    self.registration.pushManager.subscribe(e.oldSubscription ? e.oldSubscription.options : { userVisibleOnly: true })
      .then(function (sub) {
        return self.clients.matchAll({ includeUncontrolled: true }).then(function (cs) {
          cs.forEach(function (c) {
            c.postMessage({ type: 'push-resubscribed', subscription: sub.toJSON() });
          });
        });
      })
      .catch(function () { })
  );
});

// 点击通知：优先聚焦已打开的页面，没有就按推送里带的 url 新开一个
self.addEventListener('notificationclick', function (e) {
  e.notification.close();
  var target = (e.notification.data && e.notification.data.url) || './';
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      .then(function (cs) {
        for (var i = 0; i < cs.length; i++) {
          var c = cs[i];
          if (!c) continue;
          // 有已打开的窗口：能导航就导航过去，再聚焦
          if ('focus' in c) {
            try {
              if ('navigate' in c && target !== './') {
                return c.navigate(target).then(function (cc) { return cc && cc.focus ? cc.focus() : cc; }).catch(function () { return c.focus(); });
              }
            } catch (err) { }
            return c.focus();
          }
        }
        if (self.clients.openWindow) return self.clients.openWindow(target);
      })
      .catch(function () { })
  );
});
