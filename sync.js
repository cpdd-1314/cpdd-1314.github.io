/* ============================================================================
 *  sync.js — 数据同步层
 * ----------------------------------------------------------------------------
 *  设计目标：把「数据从哪来、往哪写」和「页面怎么用」彻底分开。
 *
 *  之前数据和同步逻辑是长在 index.html 里的：轮询 GitHub 上的 data.json，
 *  每 15 秒一次。问题是 GitHub Pages 本身有 CDN 缓存，一次改动从写到所有人
 *  看到往往要几十秒到几分钟，而且每写一次就是一次 git commit，仓库只涨不缩。
 *
 *  现在换成三层：
 *      页面逻辑  →  SyncLayer  →  Supabase（实时）/ GitHub（降级与文件存储）
 *
 *  Supabase 负责结构化数据和实时推送（秒级），GitHub 负责媒体文件和整库快照。
 *  —— 前者快但免费额度有限，后者慢但几乎无上限，正好互补。
 *
 *  ⚠️ 一条硬约束：本文件**不能依赖任何外部 CDN**。
 *     站点的用户里有相当一部分在微信内置浏览器里打开，网络环境复杂，
 *     任何第三方域名都可能加载失败。所以 Supabase 的 Realtime 协议是
 *     手写的（约 150 行），而不是引入 supabase-js（压缩后仍有 100KB+）。
 * ========================================================================== */

(function (global) {
  'use strict';

  // ---------------------------------------------------------------------------
  // 配置
  // ---------------------------------------------------------------------------
  var CFG = {
    url: '',
    anonKey: '',
    writeKey: '',        // 写入密钥：后台登录时由 admin_login 换回，存在浏览器里；与 app_secrets 一致
    table: 'site_state',
    enabled: false,
    // 降级轮询间隔（毫秒）。只有在实时连接不可用时才按这个频率兜底。
    pollMs: 30000,
    // 实时连接断了之后，多久重连
    reconnectMs: 3000,
    maxReconnectMs: 60000
  };

  var STATE = {
    mode: 'github',      // 'supabase' | 'github'
    version: null,       // 最近一次读到的乐观锁版本
    connected: false,
    lastError: '',
    lastSyncAt: 0,
    reconnectAttempt: 0
  };

  var listeners = [];
  var ws = null;
  var hbTimer = null;
  var pollTimer = null;
  var refSeq = 0;
  var joinRef = null;
  var manualClose = false;

  // ---------------------------------------------------------------------------
  // 小工具
  // ---------------------------------------------------------------------------
  function log() {
    var a = Array.prototype.slice.call(arguments);
    a.unshift('[sync]');
    try { console.log.apply(console, a); } catch (e) { }
  }

  function warn() {
    var a = Array.prototype.slice.call(arguments);
    a.unshift('[sync]');
    try { console.warn.apply(console, a); } catch (e) { }
  }

  // 密钥有两种形态，处理方式不同：
  //   · 老项目：anon 是 JWT（eyJ 开头），放 apikey 和 Authorization 都行
  //   · 2025-11 之后新建的项目：密钥是 sb_publishable_ / sb_secret_ 开头，
  //     它不是 JWT。若仍塞进 Authorization: Bearer，服务端会试图按 JWT 解析，
  //     直接回 401 Invalid JWT —— 报错信息完全看不出是这里的问题。
  // 所以只有确认是 JWT 才加 Authorization，其余一律只发 apikey。
  function isJwtKey(k) {
    return /^eyJ[A-Za-z0-9_-]*\./.test(k || '');
  }

  function baseHeaders() {
    var h = {
      'apikey': CFG.anonKey,
      'Content-Type': 'application/json'
    };
    if (isJwtKey(CFG.anonKey)) h['Authorization'] = 'Bearer ' + CFG.anonKey;
    return h;
  }

  function nextRef() {
    refSeq += 1;
    return String(refSeq);
  }

  function emit(evt) {
    for (var i = 0; i < listeners.length; i++) {
      try { listeners[i](evt); } catch (e) { warn('listener error', e); }
    }
  }

  // ---------------------------------------------------------------------------
  // 初始化
  // ---------------------------------------------------------------------------
  // 后台登录成功后会把 write_key 存进浏览器（键名和 admin.html 里的 KEY_STORE 一致）。
  // 首页必须也认这把钥匙，否则会出现：后台能改、同一浏览器的前台一投稿就报
  // 「写入密钥未配置」—— 明明是同一个人、同一台设备。
  var KEY_STORE = 'admin_write_key';

  function storedWriteKey() {
    try {
      return sessionStorage.getItem(KEY_STORE) || localStorage.getItem(KEY_STORE) || '';
    } catch (e) {
      return '';
    }
  }

  function init(opts) {
    opts = opts || {};

    // 配置来源优先级：显式传参 > 本机登录留下的密钥 > window.__SITE_CONFIG__ > 内置空
    var c = global.__SITE_CONFIG__ || {};
    CFG.url = (opts.url || c.supabaseUrl || '').replace(/\/+$/, '');
    CFG.anonKey = opts.anonKey || c.supabaseAnonKey || '';
    CFG.writeKey = opts.writeKey || storedWriteKey() || c.supabaseWriteKey || '';
    CFG.pollMs = Number(opts.pollMs || c.syncPollMs || 30000) || 30000;

    // 只有 url 与 anonKey 都像样才启用。少一个就老老实实退回 GitHub 模式，
    // 不然会出现「以为在秒同步、其实一条都没写进去」这种最难查的故障。
    CFG.enabled = !!(/^https?:\/\/.+/.test(CFG.url) && CFG.anonKey && CFG.anonKey.length > 20);

    STATE.mode = CFG.enabled ? 'supabase' : 'github';

    if (CFG.enabled) {
      log('Supabase 模式已启用 →', CFG.url);
    } else {
      log('未配置 Supabase，使用 GitHub 降级模式（15 秒轮询）');
    }
    return STATE.mode;
  }

  // ---------------------------------------------------------------------------
  // 读：整份状态
  // ---------------------------------------------------------------------------
  // 返回 { data, version, source }
  // 读不到就抛错，让调用方决定是降级还是提示。
  function readRemote() {
    if (!CFG.enabled) return Promise.reject(new Error('supabase_disabled'));

    var url = CFG.url + '/rest/v1/' + CFG.table +
      '?id=eq.main&select=data,version,updated_at';

    return fetch(url, { headers: baseHeaders(), cache: 'no-store' })
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (rows) {
        if (!Array.isArray(rows) || rows.length === 0) {
          // 表里还没有 main 行 —— 返回空对象，让上层用静态 data.json 兜底
          return { data: null, version: 0, source: 'supabase-empty' };
        }
        var row = rows[0];
        STATE.version = Number(row.version) || 0;
        STATE.lastSyncAt = Date.now();
        return { data: row.data || {}, version: STATE.version, source: 'supabase' };
      })
      .catch(function (e) {
        STATE.lastError = String(e && e.message || e);
        throw e;
      });
  }

  // ---------------------------------------------------------------------------
  // 写：带乐观锁
  // ---------------------------------------------------------------------------
  // data     : 要写入的完整状态对象
  // version  : 读到的版本号；null 表示不校验（首次写入用）
  // 返回新的 version
  function writeRemote(data, version, msg) {
    if (!CFG.enabled) return Promise.reject(new Error('supabase_disabled'));
    if (!CFG.writeKey) return Promise.reject(new Error('写入密钥未配置'));

    var url = CFG.url + '/rest/v1/rpc/put_site_state';
    var body = {
      p_key: CFG.writeKey,
      p_data: data,
      p_version: (version === null || version === undefined) ? null : version
    };

    return fetch(url, {
      method: 'POST',
      headers: baseHeaders(),
      body: JSON.stringify(body)
    })
      .then(function (r) {
        return r.text().then(function (txt) {
          if (!r.ok) {
            // 版本冲突单独抛，好让上层重读后重试
            if (txt.indexOf('version_conflict') >= 0) {
              var e = new Error('version_conflict');
              e.code = 'VERSION_CONFLICT';
              throw e;
            }
            if (txt.indexOf('unauthorized') >= 0) {
              var e2 = new Error('写入密钥不正确（Supabase app_secrets 里那个和 config.js 里填的要一致）');
              e2.code = 'UNAUTHORIZED';
              throw e2;
            }
            throw new Error('写入失败 HTTP ' + r.status + ' ' + txt.slice(0, 160));
          }
          var v = parseInt(txt, 10);
          STATE.version = isNaN(v) ? (STATE.version || 0) + 1 : v;
          STATE.lastSyncAt = Date.now();
          return STATE.version;
        });
      });
  }

  // ---------------------------------------------------------------------------
  // 实时订阅
  // ---------------------------------------------------------------------------
  // Supabase Realtime 走 Phoenix Channels 协议：
  //   连接 → 发 phx_join → 等服务端回 phx_reply → 之后收 postgres_changes
  // 心跳必须发，否则 60 秒无消息会被服务端断开。
  function connectRealtime() {
    if (!CFG.enabled || typeof WebSocket === 'undefined') return;

    var wsUrl = CFG.url.replace(/^http/, 'ws') +
      '/realtime/v1/websocket?apikey=' + encodeURIComponent(CFG.anonKey) + '&vsn=1.0.0';

    try {
      ws = new WebSocket(wsUrl);
    } catch (e) {
      warn('实时连接创建失败，降级轮询', e);
      startPolling();
      return;
    }

    var topic = 'realtime:site-state-' + Math.random().toString(36).slice(2, 8);
    joinRef = nextRef();

    ws.onopen = function () {
      STATE.connected = true;
      STATE.reconnectAttempt = 0;
      log('实时连接已建立');

      // 加入频道并声明要订阅的 postgres 变更
      // access_token 同样只在 JWT 形态下才带，新版 sb_ 密钥带了会被拒连。
      var joinPayload = {
        config: {
          broadcast: { ack: false, self: false },
          presence: { key: '' },
          postgres_changes: [
            { event: '*', schema: 'public', table: CFG.table }
          ]
        }
      };
      if (isJwtKey(CFG.anonKey)) joinPayload.access_token = CFG.anonKey;

      ws.send(JSON.stringify({
        topic: topic,
        event: 'phx_join',
        payload: joinPayload,
        ref: joinRef,
        join_ref: joinRef
      }));

      // 心跳：20 秒一次，留足余量（服务端 60 秒超时）
      clearInterval(hbTimer);
      hbTimer = setInterval(function () {
        if (ws && ws.readyState === 1) {
          ws.send(JSON.stringify({
            topic: 'phoenix', event: 'heartbeat', payload: {}, ref: nextRef()
          }));
        }
      }, 20000);

      // 实时通了，把兜底轮询拉长（不关掉：订阅偶尔会静默失效）
      startPolling(120000);

      emit({ type: 'connected' });
    };

    ws.onmessage = function (ev) {
      var msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }

      if (msg.event === 'phx_reply') {
        var st = msg.payload && msg.payload.status;
        if (st === 'ok') {
          log('已订阅 site_state 变更');
          emit({ type: 'subscribed' });
        } else if (st === 'error') {
          warn('订阅被拒绝', msg.payload);
          // 订阅被拒通常是因为没在 Realtime 里启用这张表
          STATE.lastError = '订阅被拒绝（检查 site_state 是否加入 supabase_realtime 发布）';
          emit({ type: 'error', error: STATE.lastError });
        }
        return;
      }

      // 数据变更。不同版本的 payload 结构略有差异，两种都兼容。
      if (msg.event === 'postgres_changes') {
        var p = msg.payload || {};
        var d = p.data || p;
        var rec = d.record || (d.new || {});
        var typ = d.type || d.eventType || 'UPDATE';

        // 自己刚写完也会收到一次回环，version 相同就没必要再拉一遍
        var incomingVer = Number(rec.version);
        if (!isNaN(incomingVer) && STATE.version !== null && incomingVer === STATE.version) {
          return;
        }
        if (incomingVer) STATE.version = incomingVer;

        STATE.lastSyncAt = Date.now();
        emit({ type: 'change', payload: rec, eventType: typ });
        return;
      }

      if (msg.event === 'phx_error') {
        warn('频道错误', msg.payload);
        return;
      }
    };

    ws.onerror = function () {
      STATE.lastError = '实时连接出错';
    };

    ws.onclose = function () {
      STATE.connected = false;
      clearInterval(hbTimer);
      if (manualClose) return;

      STATE.reconnectAttempt += 1;
      // 指数退避，但有上限，避免无限拉长导致彻底失联
      var wait = Math.min(
        CFG.reconnectMs * Math.pow(1.8, STATE.reconnectAttempt - 1),
        CFG.maxReconnectMs
      );
      warn('实时连接断开，' + Math.round(wait / 1000) + ' 秒后重连（第 ' + STATE.reconnectAttempt + ' 次）');
      startPolling();   // 断线期间先靠轮询顶着，别让数据停更
      setTimeout(connectRealtime, wait);
    };
  }

  // ---------------------------------------------------------------------------
  // 兜底轮询
  // ---------------------------------------------------------------------------
  // 有两个作用：① 实时彻底不可用时保证数据仍在更新
  //           ② 实时正常时也保留一个低频检查，防止订阅静默失效而无人察觉
  function startPolling(intervalMs) {
    var iv = intervalMs || CFG.pollMs;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (!CFG.enabled) return;
    pollTimer = setInterval(function () {
      emit({ type: 'poll' });
    }, iv);
  }

  function stopPolling() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  }

  // ---------------------------------------------------------------------------
  // 订阅入口
  // ---------------------------------------------------------------------------
  function subscribe(cb) {
    if (typeof cb === 'function') listeners.push(cb);
  }

  function start() {
    if (!CFG.enabled) return;
    connectRealtime();
    if (!pollTimer) startPolling();
  }

  function destroy() {
    manualClose = true;
    clearInterval(hbTimer);
    stopPolling();
    if (ws) { try { ws.close(); } catch (e) { } }
    ws = null;
    STATE.connected = false;
  }

  // ---------------------------------------------------------------------------
  // 访问记录与统计（走独立表，不跟主状态抢锁）
  // ---------------------------------------------------------------------------
  function addVisit(record) {
    if (!CFG.enabled) return Promise.reject(new Error('supabase_disabled'));
    return fetch(CFG.url + '/rest/v1/rpc/add_visit', {
      method: 'POST',
      headers: baseHeaders(),
      body: JSON.stringify({ p_record: record })
    }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return true;
    });
  }

  // 上传图片 / 视频到 Supabase Storage。
  // 访客手里只有公开密钥，所以桶的写入策略必须允许匿名上传；
  // 桶本身是公开读的，返回的地址可直接放进资料里。
  function uploadFile(file) {
    if (!CFG.enabled) return Promise.reject(new Error('supabase_disabled'));
    var bucket = CFG.bucket || 'media';
    var safe = String(file.name || 'file').replace(/[^\w.\-]/g, '_');
    var path = Date.now() + '_' + safe;

    // 注意：上传是二进制体，不能带 baseHeaders 里的 application/json，
    // 否则服务端会当成 JSON 解析直接 400。
    var h = { 'apikey': CFG.anonKey, 'x-upsert': 'true' };
    if (isJwtKey(CFG.anonKey)) h['Authorization'] = 'Bearer ' + CFG.anonKey;
    if (file.type) h['Content-Type'] = file.type;

    return fetch(CFG.url + '/storage/v1/object/' + bucket + '/' + encodeURIComponent(path), {
      method: 'POST',
      headers: h,
      body: file
    }).then(function (r) {
      return r.text().then(function (txt) {
        if (!r.ok) {
          var msg = txt;
          try { var j = JSON.parse(txt); msg = j.message || j.error || txt; } catch (e) {}
          throw new Error(msg || ('上传失败 HTTP ' + r.status));
        }
        return {
          url: CFG.url + '/storage/v1/object/public/' + bucket + '/' + encodeURIComponent(path),
          type: file.type || 'image/jpeg'
        };
      });
    });
  }

  // 访客免密提交一条资料。
  // 走 submit_profile：服务端只做「追加一条」，状态与编号都由服务端定，
  // 所以这里不需要写入密钥，拿到公开密钥就能用。
  function submitProfile(profile) {
    if (!CFG.enabled) return Promise.reject(new Error('supabase_disabled'));
    return fetch(CFG.url + '/rest/v1/rpc/submit_profile', {
      method: 'POST',
      headers: baseHeaders(),
      body: JSON.stringify({ p_profile: profile })
    }).then(function (r) {
      return r.text().then(function (txt) {
        var j = null;
        try { j = txt ? JSON.parse(txt) : null; } catch (e) {}
        if (!r.ok) {
          var raw = (j && (j.message || j.hint)) || ('HTTP ' + r.status);
          var msg = raw;
          if (raw.indexOf('login required') >= 0) msg = '登录状态已失效，请重新登录后再提交';
          else if (raw.indexOf('column "k" does not exist') >= 0) msg = '提交通道的 SQL 还没更新，请在 Supabase 里重跑 apply_v2.sql';
          else if (r.status === 404 || raw.indexOf('Could not find the function') >= 0) msg = '提交通道还没建好，请在 Supabase 里跑一遍 apply_v2.sql';
          else if (raw.indexOf('payload too large') >= 0) msg = '资料内容太长了，精简一下再提交';
          else if (raw.indexOf('bad media list') >= 0) msg = '媒体文件数量超限（最多 20 个）';
          throw new Error(msg);
        }
        return j || {};
      });
    });
  }

  // 修改自己上传的资料。和 submit_profile 一样不需要写入密钥，
  // 服务端用 uploaderUid 校验归属，只覆盖白名单字段（改不了别人的、也改不了审核状态）。
  function updateProfile(id, patch, actorUid) {
    if (!CFG.enabled) return Promise.reject(new Error('supabase_disabled'));
    return fetch(CFG.url + '/rest/v1/rpc/update_profile', {
      method: 'POST',
      headers: baseHeaders(),
      body: JSON.stringify({ p_id: String(id), p_patch: patch, p_actor_uid: String(actorUid || '') })
    }).then(function (r) {
      return r.text().then(function (txt) {
        var j = null;
        try { j = txt ? JSON.parse(txt) : null; } catch (e) {}
        if (!r.ok) {
          var raw = (j && (j.message || j.hint)) || ('HTTP ' + r.status);
          var msg = raw;
          if (raw.indexOf('not your profile') >= 0) msg = '这份资料不是你上传的，只有上传者本人能修改';
          else if (raw.indexOf('login required') >= 0) msg = '登录状态已失效，请重新登录后再改';
          else if (raw.indexOf('profile not found') >= 0) msg = '这份资料已被删除';
          throw new Error(msg);
        }
        return j || {};
      });
    });
  }

  // 修改自己的账号资料（昵称 / 群名 / 头像 / 简介 / 城市）。
  // 和 update_profile 同理：服务端只改自己这一条，顺带把发过的资料落款、
  // 留过的言里的昵称一起同步，不需要管理员写入密钥。
  function updateUser(uid, patch) {
    if (!CFG.enabled) return Promise.reject(new Error('supabase_disabled'));
    return fetch(CFG.url + '/rest/v1/rpc/update_user', {
      method: 'POST',
      headers: baseHeaders(),
      body: JSON.stringify({ p_uid: String(uid || ''), p_patch: patch || {} })
    }).then(function (r) {
      return r.text().then(function (txt) {
        var j = null;
        try { j = txt ? JSON.parse(txt) : null; } catch (e) {}
        if (!r.ok) {
          var raw = (j && (j.message || j.hint)) || ('HTTP ' + r.status);
          var msg = raw;
          if (raw.indexOf('name taken') >= 0) msg = '这个昵称已经被别人用了，换一个吧';
          else if (raw.indexOf('name required') >= 0) msg = '昵称不能为空';
          else if (raw.indexOf('name too long') >= 0) msg = '昵称最多 16 个字';
          else if (raw.indexOf('group name too long') >= 0) msg = '群名最多 20 个字';
          else if (raw.indexOf('bio too long') >= 0) msg = '简介最多 120 个字';
          else if (raw.indexOf('city too long') >= 0) msg = '城市最多 30 个字';
          else if (raw.indexOf('avatar too large') >= 0) msg = '头像图片太大了，换一张小一点的';
          else if (raw.indexOf('login required') >= 0) msg = '登录状态已失效，请重新登录';
          else if (raw.indexOf('user not found') >= 0) msg = '账号不存在，请重新登录';
          else if (raw.indexOf('nothing to update') >= 0) msg = '没有需要保存的改动';
          else if (r.status === 404 || raw.indexOf('Could not find the function') >= 0)
            msg = '账号资料通道还没建好，请先跑一遍 update-user.sql';
          throw new Error(msg);
        }
        return j || {};
      });
    });
  }

  // 互动操作（点赞 / 收藏 / 留言 / 删自己的留言 / 举报）。
  // 这些以前都靠「读整份 state → 改 → 写回」，而写回需要管理员密钥，
  // 普通登录用户没有，于是点赞一律报「写入密钥未配置」。
  // 现在交给服务端的 interact 函数：只改这一条，权限按 p_uid 校验。
  function interact(op, profileId, uid, name, extra) {
    if (!CFG.enabled) return Promise.reject(new Error('supabase_disabled'));
    return fetch(CFG.url + '/rest/v1/rpc/interact', {
      method: 'POST',
      headers: baseHeaders(),
      body: JSON.stringify({
        p_op: op,
        p_profile_id: String(profileId),
        p_uid: String(uid || ''),
        p_name: String(name || ''),
        p_extra: extra || {}
      })
    }).then(function (r) {
      return r.text().then(function (txt) {
        var j = null;
        try { j = txt ? JSON.parse(txt) : null; } catch (e) {}
        if (!r.ok) {
          var raw = (j && (j.message || j.hint)) || ('HTTP ' + r.status);
          var msg = raw;
          if (raw.indexOf('login required') >= 0) msg = '登录状态已失效，请重新登录';
          else if (raw.indexOf('profile not found') >= 0) msg = '这份资料已被删除';
          else if (raw.indexOf('not your comment') >= 0) msg = '只能删除自己留的言';
          else if (r.status === 404 || raw.indexOf('Could not find the function') >= 0)
            msg = '互动通道还没建好，请在 Supabase 里跑一遍 interact.sql';
          else if (raw.indexOf('comment empty') >= 0) msg = '留言内容不能为空';
          else if (raw.indexOf('comment too long') >= 0) msg = '留言太长了（最多 500 字）';
          throw new Error(msg);
        }
        return j || {};
      });
    });
  }

  // 个人账号操作（注册 / 签到 / 兑换码 / 改密 / 兑红包 / 送金币）。
  //
  // 这六件事以前是同一个写法：读整份 site_state → 改一个字段 → 整份写回。
  // 整份写回要管理员写入密钥，普通访客手里只有公开密钥，于是：
  //   · 注册   → 「注册失败：保存失败：写入密钥未配置」  ← 新用户根本进不来
  //   · 签到 / 兑换 / 兑红包 / 送金币 / 改密码 → 同样的错
  // 现在交给服务端 user_action：一次事务只动 users 数组里的自己那一条，
  // 金币金额、连签天数都由数据库算，客户端改不了别人的、也刷不出钱。
  var USER_ACTION_MSG = [
    ['name taken',       '这个昵称已经被别人用了，换一个吧'],
    ['name required',    '请填写昵称'],
    ['name too long',    '昵称最长 16 个字'],
    ['group required',   '请填写「群名」（你在群里的名字）'],
    ['group name too long', '群名最长 20 个字'],
    ['password too short',  '密码至少 4 位'],
    ['avatar too large', '头像图片太大了，换一张小一点的'],
    ['user not found',   '账号不存在，请重新登录'],
    ['banned',           '账号处于封号状态，暂时无法操作'],
    ['already checked in', '今天已经签到过啦'],
    ['old password wrong', '当前密码不正确'],
    ['code not found',   '兑换码不存在'],
    ['code expired',     '兑换码已过期（生成后 7 天有效）'],
    ['code used',        '这个兑换码已经被领完了'],
    ['code self used',   '你已经领过这个兑换码了'],
    ['recipient not found', '对方账号不存在'],
    ['recipient banned', '对方账号处于封号状态，暂时无法接收赠送'],
    ['cannot gift self', '不能送给自己'],
    ['not enough coins', '金币不足'],
    ['login required',   '登录状态已失效，请重新登录'],
    ['bad amount',       '金额不正确'],
    ['state missing',    '站点数据还没初始化，请联系站长']
  ];

  function userAction(op, uid, extra) {
    if (!CFG.enabled) return Promise.reject(new Error('supabase_disabled'));
    return fetch(CFG.url + '/rest/v1/rpc/user_action', {
      method: 'POST',
      headers: baseHeaders(),
      body: JSON.stringify({
        p_op: op,
        p_uid: String(uid || ''),
        p_extra: extra || {}
      })
    }).then(function (r) {
      return r.text().then(function (txt) {
        var j = null;
        try { j = txt ? JSON.parse(txt) : null; } catch (e) {}
        if (!r.ok) {
          var raw = (j && (j.message || j.hint)) || ('HTTP ' + r.status);
          var msg = raw;
          if (r.status === 404 || raw.indexOf('Could not find the function') >= 0) {
            msg = '账号功能还没开通，请在 Supabase 里跑一遍 5-注册与金币.sql';
          } else {
            for (var i = 0; i < USER_ACTION_MSG.length; i++) {
              if (raw.indexOf(USER_ACTION_MSG[i][0]) >= 0) { msg = USER_ACTION_MSG[i][1]; break; }
            }
          }
          var e = new Error(msg);
          e.raw = raw;          // 调用方偶尔要按原始错误码分流（兑换码的已用/过期）
          throw e;
        }
        return j || {};
      });
    });
  }

  // 内部管理员隐藏 / 恢复档案。
  // 前台 staff 登录只拿到身份，不拿到写密钥，整份写入一定失败（「写入密钥未配置」），
  // 所以这里也走服务端单条改：函数里校验 p_actor_uid 是否属于 staffs，再只动这一条的 isHidden。
  function staffSetHidden(profileId, hidden, uid, name) {
    if (!CFG.enabled) return Promise.reject(new Error('supabase_disabled'));
    return fetch(CFG.url + '/rest/v1/rpc/staff_set_hidden', {
      method: 'POST',
      headers: baseHeaders(),
      body: JSON.stringify({
        p_id: String(profileId),
        p_hidden: !!hidden,
        p_actor_uid: String(uid || ''),
        p_actor_name: String(name || '')
      })
    }).then(function (r) {
      return r.text().then(function (txt) {
        var j = null;
        try { j = txt ? JSON.parse(txt) : null; } catch (e) {}
        if (!r.ok) {
          var raw = (j && (j.message || j.hint)) || ('HTTP ' + r.status);
          var msg = raw;
          if (raw.indexOf('not staff') >= 0) msg = '当前账号不是内部管理员，无权隐藏档案';
          else if (raw.indexOf('login required') >= 0) msg = '登录状态已失效，请重新登录';
          else if (raw.indexOf('profile not found') >= 0) msg = '这份资料已被删除';
          else if (r.status === 404 || raw.indexOf('Could not find the function') >= 0)
            msg = '隐藏通道还没建好，请在 Supabase 里跑一遍 staff-flags.sql';
          throw new Error(msg);
        }
        return j || {};
      });
    });
  }

  function bumpStats(pages, daily) {
    if (!CFG.enabled) return Promise.reject(new Error('supabase_disabled'));
    return fetch(CFG.url + '/rest/v1/rpc/bump_stats', {
      method: 'POST',
      headers: baseHeaders(),
      body: JSON.stringify({ p_pages: pages, p_daily: daily })
    }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return true;
    });
  }

  // ---------------------------------------------------------------------------
  // 私信 / 关注（v6.9.83）
  // ---------------------------------------------------------------------------
  // 走独立的两张表 dm_messages / dm_follows，不经过 site_state。
  // 理由：site_state 是「整份读 → 整份写」的 jsonb，每发一条私信都要把
  // 全部资料和全部用户重写一遍，还要给所有在线的人推一次全量数据。
  // 聊天是高频写入，塞进去会把整站拖慢。
  //
  // ⚠️ 权限边界（不藏着）：本站没有后端，浏览器手里只有公开密钥，
  //    所以这两张表对匿名是「可读可写」。任何人只要知道会话的两个 uid，
  //    就能读到里面的消息 —— 这是「纯前端 + 公开密钥」这个架构的硬限制，
  //    不是哪里配置漏了。真要密到端到端，必须上 Supabase Auth 让
  //    RLS 按 auth.uid() 授权，那是另一次改造，这里不假装做到了。
  var DM_TABLE = 'dm_messages';
  var FOLLOW_TABLE = 'dm_follows';

  function dmHeaders(extra) {
    var h = baseHeaders();
    if (extra) for (var k in extra) h[k] = extra[k];
    return h;
  }

  // 会话 id：两个 uid 排序后拼起来。A 找 B 和 B 找 A 必须落到同一个会话。
  function dmConv(a, b) {
    return [String(a), String(b)].sort().join('|');
  }

  function dmGuard() {
    if (!CFG.enabled) return Promise.reject(new Error('supabase_disabled'));
    return null;
  }

  // 拉「跟我有关」的最近消息。会话列表、未读数、火花都从这一份里算出来，
  // 所以只发一次请求 —— 聊天页只多拉一次全量会话。
  function dmList(uid, limit) {
    var bad = dmGuard(); if (bad) return bad;
    var n = Math.min(Math.max(parseInt(limit, 10) || 300, 1), 1000);
    var u = encodeURIComponent(String(uid));
    var url = CFG.url + '/rest/v1/' + DM_TABLE +
      '?select=id,conv,sender,receiver,body,created_at,read_at' +
      '&or=(sender.eq.' + u + ',receiver.eq.' + u + ')' +
      '&order=id.desc&limit=' + n;
    return fetch(url, { headers: baseHeaders(), cache: 'no-store' })
      .then(function (r) {
        if (!r.ok) {
          return r.text().then(function (t) {
            throw new Error('读取私信失败 HTTP ' + r.status + ' ' + String(t).slice(0, 120));
          });
        }
        return r.json();
      })
      .then(function (rows) { return Array.isArray(rows) ? rows.reverse() : []; });
  }

  // 拉某一个会话的完整往来（聊天页用），按时间正序返回
  function dmThread(conv, limit) {
    var bad = dmGuard(); if (bad) return bad;
    var n = Math.min(Math.max(parseInt(limit, 10) || 200, 1), 500);
    var url = CFG.url + '/rest/v1/' + DM_TABLE +
      '?select=id,conv,sender,receiver,body,created_at,read_at' +
      '&conv=eq.' + encodeURIComponent(conv) +
      '&order=id.desc&limit=' + n;
    return fetch(url, { headers: baseHeaders(), cache: 'no-store' })
      .then(function (r) {
        if (!r.ok) throw new Error('读取会话失败 HTTP ' + r.status);
        return r.json();
      })
      .then(function (rows) { return Array.isArray(rows) ? rows.reverse() : []; });
  }

  // 撤回：把 body 换成固定标记（软撤回），只动自己发的那条。
  // 不删行：删了之后对方轮询只会发现「少了一条」，界面不会告诉你发生了什么。
  function dmRevoke(conv, uid, id) {
    var bad = dmGuard(); if (bad) return bad;
    var url = CFG.url + '/rest/v1/' + DM_TABLE +
      '?id=eq.' + encodeURIComponent(String(id)) +
      '&sender=eq.' + encodeURIComponent(String(uid)) +
      '&conv=eq.' + encodeURIComponent(String(conv));
    return fetch(url, {
      method: 'PATCH',
      headers: dmHeaders({ 'Prefer': 'return=minimal' }),
      body: JSON.stringify({ body: '::revoke::' })
    }).then(function (r) {
      if (!r.ok) throw new Error('撤回失败 HTTP ' + r.status);
      return true;
    });
  }

  function dmSend(from, to, body) {
    var bad = dmGuard(); if (bad) return bad;
    var txt = String(body == null ? '' : body).trim().slice(0, 1000);
    if (!txt) return Promise.reject(new Error('消息不能为空'));
    var payload = [{
      conv: dmConv(from, to),
      sender: String(from),
      receiver: String(to),
      body: txt
    }];
    return fetch(CFG.url + '/rest/v1/' + DM_TABLE, {
      method: 'POST',
      headers: dmHeaders({ 'Prefer': 'return=representation' }),
      body: JSON.stringify(payload)
    }).then(function (r) {
      return r.text().then(function (t) {
        if (!r.ok) {
          var msg = t;
          try { var j = JSON.parse(t); msg = j.message || j.hint || t; } catch (e) {}
          if (r.status === 404 || String(msg).indexOf('does not exist') >= 0) {
            throw new Error('私信通道还没开通，请在 Supabase 里跑一遍 4-私信与关注.sql');
          }
          throw new Error(msg || ('发送失败 HTTP ' + r.status));
        }
        var arr = null;
        try { arr = JSON.parse(t); } catch (e) {}
        return Array.isArray(arr) && arr[0] ? arr[0] : null;
      });
    });
  }

  // 把「我收到的、还没读的」标成已读。只动 receiver=我 且 read_at 为空的行，
  // 不会误改别人发给别人的消息。
  function dmMarkRead(conv, uid) {
    var bad = dmGuard(); if (bad) return bad;
    var url = CFG.url + '/rest/v1/' + DM_TABLE +
      '?conv=eq.' + encodeURIComponent(String(conv)) +
      '&receiver=eq.' + encodeURIComponent(String(uid)) +
      '&read_at=is.null';
    return fetch(url, {
      method: 'PATCH',
      headers: dmHeaders({ 'Prefer': 'return=minimal' }),
      body: JSON.stringify({ read_at: new Date().toISOString() })
    }).then(function (r) {
      if (!r.ok) throw new Error('标记已读失败 HTTP ' + r.status);
      return true;
    });
  }

  function dmUnread(uid) {
    var bad = dmGuard(); if (bad) return bad;
    var url = CFG.url + '/rest/v1/' + DM_TABLE +
      '?select=conv&receiver=eq.' + encodeURIComponent(String(uid)) + '&read_at=is.null';
    return fetch(url, { headers: dmHeaders({ 'Prefer': 'count=exact' }), cache: 'no-store' })
      .then(function (r) {
        if (!r.ok) return [];
        var cr = r.headers.get('content-range') || '';
        var m = /\/(\d+)/.exec(cr);
        return m ? parseInt(m[1], 10) : 0;
      });
  }

  // ---- 关注 ----
  function follow(me, target) {
    var bad = dmGuard(); if (bad) return bad;
    return fetch(CFG.url + '/rest/v1/' + FOLLOW_TABLE, {
      method: 'POST',
      headers: dmHeaders({ 'Prefer': 'resolution=merge-duplicates,return=minimal' }),
      body: JSON.stringify([{ follower: String(me), followee: String(target) }])
    }).then(function (r) {
      if (!r.ok) {
        return r.text().then(function (t) {
          if (r.status === 404) throw new Error('关注功能还没开通，请跑 4-私信与关注.sql');
          throw new Error(String(t).slice(0, 120) || ('关注失败 HTTP ' + r.status));
        });
      }
      return true;
    });
  }

  function unfollow(me, target) {
    var bad = dmGuard(); if (bad) return bad;
    var url = CFG.url + '/rest/v1/' + FOLLOW_TABLE +
      '?follower=eq.' + encodeURIComponent(String(me)) +
      '&followee=eq.' + encodeURIComponent(String(target));
    return fetch(url, { method: 'DELETE', headers: dmHeaders({ 'Prefer': 'return=minimal' }) })
      .then(function (r) {
        if (!r.ok) throw new Error('取消关注失败 HTTP ' + r.status);
        return true;
      });
  }

  // 一次拿齐「我关注的」和「关注我的」，主页两个数字都靠它
  function followGraph(uid) {
    var bad = dmGuard(); if (bad) return bad;
    var u = encodeURIComponent(String(uid));
    var base = CFG.url + '/rest/v1/' + FOLLOW_TABLE +
      '?select=follower,followee&or=(follower.eq.' + u + ',followee.eq.' + u + ')&limit=2000';
    return fetch(base, { headers: baseHeaders(), cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : []; })
      .then(function (rows) {
        var following = [], followers = [];
        (rows || []).forEach(function (x) {
          if (String(x.follower) === String(uid)) following.push(String(x.followee));
          if (String(x.followee) === String(uid)) followers.push(String(x.follower));
        });
        return { following: following, followers: followers, rows: rows || [] };
      });
  }

  // ---------------------------------------------------------------------------
  // 群聊 + 表情包（v6.9.95）
  // ---------------------------------------------------------------------------
  // 三张表：dm_groups（群）、dm_group_members（成员 + 读到哪）、dm_group_msgs（消息）；
  // 表情包一张表：dm_stickers（每个用户自己的收藏，图片本体在 Storage）。
  // 建表脚本见 supabase/9-群聊与表情.sql。
  //
  // 群消息为什么不塞进 dm_messages：那边每条消息都有 sender / receiver 两个人，
  // 会话 id 也是「两个 uid 排序拼起来」。群是 N 个人、N 个会话 id，塞进去会让
  // 所有按会话取历史的代码都要改一遍，还容易漏。分开一张表，逻辑干净得多。
  var GRP_TABLE = 'dm_groups';
  var GRP_MEMBER = 'dm_group_members';
  var GRP_MSG = 'dm_group_msgs';
  var STK_TABLE = 'dm_stickers';
  var GRP_HINT = '9-群聊与表情.sql';

  function grpReq(path, method, body, prefer) {
    if (!CFG.enabled) return Promise.reject(new Error('supabase_disabled'));
    var opt = {
      method: method || 'GET',
      headers: dmHeaders(prefer ? { 'Prefer': prefer } : {}),
      cache: 'no-store'
    };
    if (body !== undefined) opt.body = JSON.stringify(body);
    return fetch(CFG.url + '/rest/v1/' + path, opt).then(function (r) {
      return r.text().then(function (t) {
        if (!r.ok) {
          var msg = t;
          try { var j = JSON.parse(t); msg = j.message || j.hint || t; } catch (e) {}
          var s = String(msg);
          if (r.status === 404 || s.indexOf('does not exist') >= 0 || s.indexOf('schema cache') >= 0) {
            throw new Error('群聊 / 表情包还没开通，请在 Supabase 里跑一遍「' + GRP_HINT + '」');
          }
          throw new Error(s.slice(0, 160) || ('HTTP ' + r.status));
        }
        if (!t) return null;
        try { return JSON.parse(t); } catch (e) { return null; }
      });
    });
  }

  function idList(ids) {
    var seen = {};
    var out = [];
    (ids || []).forEach(function (x) {
      var s = String(x == null ? '' : x);
      if (!s || seen[s]) return;
      seen[s] = 1;
      out.push(s);
    });
    return out;
  }

  // 建群：先插群，再插成员（群主排第一、role=owner）。
  // 成员没写进去就把空群删掉，别在库里留一堆没人进的群。
  function grpCreate(owner, name, uids) {
    var me = String(owner);
    var all = idList([me].concat(uids || []));
    var payload = [{ name: String(name || '新群聊').trim().slice(0, 40) || '新群聊', owner: me }];
    return grpReq(GRP_TABLE, 'POST', payload, 'return=representation').then(function (rows) {
      var g = (rows && rows[0]) || null;
      if (!g) throw new Error('建群失败：没拿到群信息');
      var ms = all.map(function (u) {
        return { gid: g.id, uid: u, role: (u === me ? 'owner' : 'member') };
      });
      return grpReq(GRP_MEMBER, 'POST', ms, 'resolution=merge-duplicates,return=minimal')
        .then(function () { return g; })
        .catch(function (e) {
          return grpReq(GRP_TABLE + '?id=eq.' + g.id, 'DELETE', undefined, 'return=minimal')
            .then(function () { throw e; }, function () { throw e; });
        });
    });
  }

  // 我加入的群：[{gid, role, last_read}]
  function grpMine(uid) {
    var u = encodeURIComponent(String(uid));
    return grpReq(GRP_MEMBER + '?select=gid,role,last_read,muted&uid=eq.' + u + '&order=gid.desc&limit=200')
      .then(function (rows) { return Array.isArray(rows) ? rows : []; });
  }

  // 群资料（名字 / 群主 / 公告 / 是否上广场 / 简介）
  function grpMeta(ids) {
    var list = idList(ids);
    if (!list.length) return Promise.resolve([]);
    return grpReq(GRP_TABLE + '?select=id,name,owner,avatar,notice,intro,kind,listed,join_mode,created_at&id=in.(' + list.join(',') + ')')
      .then(function (rows) { return Array.isArray(rows) ? rows : []; });
  }

  // 官方群：全站只有一个，用 kind 认，不用把 id 写死在代码里
  function grpOfficial() {
    return grpReq(GRP_TABLE + '?select=id,name,owner,avatar,notice,intro,kind,listed,join_mode,created_at&kind=eq.official&limit=1')
      .then(function (rows) { return (Array.isArray(rows) && rows[0]) || null; });
  }

  // 群广场：群主公开发布出来的群 + 官方群（官方群永远在列表里）
  function grpList(limit) {
    var n = Math.min(Math.max(parseInt(limit, 10) || 60, 1), 100);
    return grpReq(GRP_TABLE + '?select=id,name,owner,avatar,notice,intro,kind,listed,join_mode,created_at'
      + '&or=(listed.eq.true,kind.eq.official)&order=created_at.desc&limit=' + n)
      .then(function (rows) { return Array.isArray(rows) ? rows : []; });
  }

  // 一次把一批群的人数数出来（广场卡片用）。
  // 只 select gid 一列，比「每个群发一个 count 请求」省得多。
  function grpMemberCounts(ids) {
    var list = idList(ids);
    if (!list.length) return Promise.resolve({});
    return grpReq(GRP_MEMBER + '?select=gid&gid=in.(' + list.join(',') + ')&limit=5000')
      .then(function (rows) {
        var m = {};
        (rows || []).forEach(function (r) {
          var k = String(r.gid);
          m[k] = (m[k] || 0) + 1;
        });
        return m;
      });
  }

  // 我这些群里 id 大于 since 的消息（轮询用，正序）
  function grpMsgs(ids, since, limit) {
    var list = idList(ids);
    if (!list.length) return Promise.resolve([]);
    var n = Math.min(Math.max(parseInt(limit, 10) || 300, 1), 1000);
    var from = Math.max(parseInt(since, 10) || 0, 0);
    return grpReq(GRP_MSG + '?select=id,gid,sender,body,created_at&gid=in.(' + list.join(',') + ')'
      + '&id=gt.' + from + '&order=id.asc&limit=' + n)
      .then(function (rows) { return Array.isArray(rows) ? rows : []; });
  }

  // 某个群的完整历史（进群聊时拉一次，倒序取最近 N 条再翻正）
  function grpThread(gid, limit) {
    var n = Math.min(Math.max(parseInt(limit, 10) || 200, 1), 500);
    return grpReq(GRP_MSG + '?select=id,gid,sender,body,created_at&gid=eq.' + encodeURIComponent(String(gid))
      + '&order=id.desc&limit=' + n)
      .then(function (rows) { return Array.isArray(rows) ? rows.reverse() : []; });
  }

  // 我这些群里「最近的」N 条（跨群，按 id 倒序取完再翻正）。
  // 和 grpMsgs 的区别：那个是 since 之后的正序增量（轮询用），这个是首屏用。
  // 官方群消息一多，如果还用 asc + limit，拿到的会是最早的几百条，列表预览全错。
  function grpRecent(ids, limit) {
    var list = idList(ids);
    if (!list.length) return Promise.resolve([]);
    var n = Math.min(Math.max(parseInt(limit, 10) || 400, 1), 800);
    return grpReq(GRP_MSG + '?select=id,gid,sender,body,created_at&gid=in.(' + list.join(',') + ')'
      + '&order=id.desc&limit=' + n)
      .then(function (rows) { return Array.isArray(rows) ? rows.reverse() : []; });
  }

  function grpSend(gid, sender, body) {
    var txt = String(body == null ? '' : body).trim().slice(0, 1200);
    if (!txt) return Promise.reject(new Error('消息不能为空'));
    return grpReq(GRP_MSG, 'POST', [{ gid: Number(gid), sender: String(sender), body: txt }],
      'return=representation')
      .then(function (rows) { return (rows && rows[0]) || null; });
  }

  function grpMembers(gid) {
    return grpReq(GRP_MEMBER + '?select=uid,role,joined_at&gid=eq.' + encodeURIComponent(String(gid))
      + '&order=joined_at.asc&limit=300')
      .then(function (rows) { return Array.isArray(rows) ? rows : []; });
  }

  // 撤回群消息：和私信一样是「软撤回」，把 body 换成固定标记，不删行。
  // 条件里带 gid + sender，防止改到别人群里同 id 的消息（群消息 id 是全局自增，
  // 但多一道 sender 校验不花什么钱）。
  function grpRevoke(gid, uid, id) {
    var url = GRP_MSG + '?id=eq.' + encodeURIComponent(String(id)) +
      '&sender=eq.' + encodeURIComponent(String(uid)) +
      '&gid=eq.' + encodeURIComponent(String(gid));
    return grpReq(url, 'PATCH', { body: '::revoke::' }, 'return=minimal')
      .then(function () { return true; });
  }

  // 改群名 / 公告 / 简介 / 是否发布到广场（只有群主会调，权限判断在前端，见下方说明）
  function grpPatch(gid, patch) {
    var body = {};
    if (patch && patch.name != null) body.name = String(patch.name).trim().slice(0, 40);
    if (patch && patch.notice != null) body.notice = String(patch.notice).trim().slice(0, 300);
    if (patch && patch.avatar != null) body.avatar = String(patch.avatar).slice(0, 500);
    if (patch && patch.intro != null) body.intro = String(patch.intro).trim().slice(0, 120);
    if (patch && patch.listed != null) body.listed = !!patch.listed;
    if (patch && patch.join_mode != null) body.join_mode = (patch.join_mode === 'apply' ? 'apply' : 'open');
    if (!Object.keys(body).length) return Promise.resolve(true);
    return grpReq(GRP_TABLE + '?id=eq.' + encodeURIComponent(String(gid)), 'PATCH', body, 'return=minimal')
      .then(function () { return true; });
  }

  function grpAddMembers(gid, uids) {
    var list = idList(uids);
    if (!list.length) return Promise.resolve(true);
    var rows = list.map(function (u) { return { gid: Number(gid), uid: u, role: 'member' }; });
    return grpReq(GRP_MEMBER, 'POST', rows, 'resolution=merge-duplicates,return=minimal')
      .then(function () { return true; });
  }

  // 从广场加入：本质就是给自己插一行成员，但语义上单独命名，方便以后加审核
  function grpJoin(gid, uid) {
    return grpAddMembers(gid, [uid]);
  }

  function grpLeave(gid, uid) {
    return grpReq(GRP_MEMBER + '?gid=eq.' + encodeURIComponent(String(gid))
      + '&uid=eq.' + encodeURIComponent(String(uid)), 'DELETE', undefined, 'return=minimal')
      .then(function () { return true; });
  }

  // 解散：删群，成员和消息靠外键 on delete cascade 一起走
  function grpDisband(gid) {
    return grpReq(GRP_TABLE + '?id=eq.' + encodeURIComponent(String(gid)), 'DELETE', undefined, 'return=minimal')
      .then(function () { return true; });
  }

  // ---- 加群申请（v7.0.0）----
  // 群可以设成 apply：点「加入」不是直接进，而是先留一条申请，等群主点头。
  // 同一个人对同一个群只有一行，被拒之后再申请就把状态改回 pending，
  // 不给群主堆一屏「同一个人申请了 8 次」。
  var JOIN_TABLE = 'dm_join_reqs';

  function joinReqApply(gid, uid, note) {
    var row = {
      gid: Number(gid),
      uid: String(uid),
      note: String(note == null ? '' : note).slice(0, 200),
      status: 'pending',
      created_at: new Date().toISOString(),
      handled_at: null
    };
    return grpReq(JOIN_TABLE, 'POST', [row], 'resolution=merge-duplicates,return=representation')
      .then(function (rows) { return (rows && rows[0]) || row; });
  }

  // 群主 / 管理员看某几个群的待处理申请
  function joinReqList(gids) {
    var list = idList(gids);
    if (!list.length) return Promise.resolve([]);
    return grpReq(JOIN_TABLE + '?select=id,gid,uid,note,status,created_at&gid=in.(' + list.join(',') + ')'
      + '&status=eq.pending&order=created_at.asc&limit=200')
      .then(function (rows) { return Array.isArray(rows) ? rows : []; });
  }

  // 我自己在这几个群里申请过什么（没处理的不给重复点）
  function joinReqMine(uid, gids) {
    var u = encodeURIComponent(String(uid));
    var list = idList(gids);
    var tail = list.length ? '&gid=in.(' + list.join(',') + ')' : '';
    return grpReq(JOIN_TABLE + '?select=gid,status,created_at&uid=eq.' + u + tail + '&limit=200')
      .then(function (rows) { return Array.isArray(rows) ? rows : []; });
  }

  function joinReqHandle(gid, uid, ok) {
    var url = JOIN_TABLE + '?gid=eq.' + encodeURIComponent(String(gid))
      + '&uid=eq.' + encodeURIComponent(String(uid));
    return grpReq(url, 'PATCH', {
      status: ok ? 'ok' : 'no',
      handled_at: new Date().toISOString()
    }, 'return=minimal').then(function () { return true; });
  }

  // 申请人自己撤回申请（不重要，但少一条垃圾数据）
  function joinReqCancel(gid, uid) {
    var url = JOIN_TABLE + '?gid=eq.' + encodeURIComponent(String(gid))
      + '&uid=eq.' + encodeURIComponent(String(uid));
    return grpReq(url, 'DELETE', undefined, 'return=minimal').then(function () { return true; });
  }

  // ---- 操作日志（v7.0.0）----
  // 只记「谁 / 什么时候 / 做了什么 / 对谁」，正文不往这里抄第二份。
  // 写失败一律吞掉：日志不该让用户的正常操作失败。
  var AUDIT_TABLE = 'dm_audit';

  function auditAdd(uid, name, act, target, detail) {
    if (!CFG.enabled) return Promise.resolve(false);
    var row = {
      uid: String(uid == null ? '' : uid).slice(0, 80),
      name: String(name == null ? '' : name).slice(0, 40),
      act: String(act || 'misc').slice(0, 40),
      target: String(target == null ? '' : target).slice(0, 80),
      detail: String(detail == null ? '' : detail).slice(0, 200),
      ua: String((navigator && navigator.userAgent) || '').slice(0, 160)
    };
    return fetch(CFG.url + '/rest/v1/' + AUDIT_TABLE, {
      method: 'POST',
      headers: dmHeaders({ 'Prefer': 'return=minimal' }),
      body: JSON.stringify([row]),
      cache: 'no-store'
    }).then(function (r) { return r.ok; }).catch(function () { return false; });
  }

  // 默认关注站长：注册完 / 每次登录都兜一次，已经有了就是空操作。
  function followOfficial(me, officialUid) {
    var o = String(officialUid || 'super');
    if (!me || String(me) === o) return Promise.resolve(true);
    return follow(String(me), o).catch(function () { return false; });
  }

  // 记「读到第几条」。只推大不推小，避免多设备来回把已读倒回去。
  function grpRead(gid, uid, lastId) {
    return grpReq(GRP_MEMBER + '?gid=eq.' + encodeURIComponent(String(gid))
      + '&uid=eq.' + encodeURIComponent(String(uid)) + '&last_read=lt.' + Number(lastId || 0),
      'PATCH', { last_read: Number(lastId || 0) }, 'return=minimal')
      .then(function () { return true; });
  }

  // ---- 表情包 ----
  function stkList(uid) {
    var u = encodeURIComponent(String(uid));
    return grpReq(STK_TABLE + '?select=id,url,name,created_at&uid=eq.' + u + '&order=id.desc&limit=200')
      .then(function (rows) { return Array.isArray(rows) ? rows : []; });
  }

  function stkAdd(uid, url, name) {
    var row = { uid: String(uid), url: String(url), name: String(name || '').slice(0, 40) };
    return grpReq(STK_TABLE, 'POST', [row], 'resolution=merge-duplicates,return=representation')
      .then(function (rows) { return (rows && rows[0]) || row; });
  }

  function stkDel(uid, url) {
    return grpReq(STK_TABLE + '?uid=eq.' + encodeURIComponent(String(uid))
      + '&url=eq.' + encodeURIComponent(String(url)), 'DELETE', undefined, 'return=minimal')
      .then(function () { return true; });
  }

  // ---------------------------------------------------------------------------
  // 拉黑 / 免打扰 / 举报（v6.9.96）
  // ---------------------------------------------------------------------------
  // 三张表：dm_blocks（拉黑）、dm_mutes（私聊免打扰）、dm_reports（举报）；
  // 群免打扰没单独开表，直接是 dm_group_members 上的一列 muted。
  // 建表脚本见 supabase/10-私聊与群聊增强.sql。
  //
  // 为什么免打扰和拉黑要分成两张表：
  //   免打扰是「我看见，但别吵我」——关系还在，消息照收；
  //   拉黑是「我不收」——对方的私信不再进未读，也找不到我的会话。
  //   搅在一起的话，用户想「安静一点」就得先承受一次「断交」。
  var BLK_TABLE = 'dm_blocks';
  var MUTE_TABLE = 'dm_mutes';
  var REP_TABLE = 'dm_reports';
  var SOC_HINT = '10-私聊与群聊增强.sql';

  // 和 grpReq 一样，只是错误提示指向 10 号脚本 —— 用户看到「跑哪一份」才不会懵
  function socReq(path, method, body, prefer) {
    return grpReq(path, method, body, prefer).catch(function (e) {
      var s = String((e && e.message) || e);
      if (s.indexOf('10-') >= 0) throw e;
      if (s.indexOf('9-') >= 0) throw new Error('免打扰 / 拉黑还没开通，请在 Supabase 里跑一遍「' + SOC_HINT + '」');
      throw e;
    });
  }

  // 我拉黑的人 + 拉黑我的人。两个方向都要，前者用于过滤，后者用于提示「对方拒收」。
  function blockList(uid) {
    var u = encodeURIComponent(String(uid));
    return socReq(BLK_TABLE + '?select=blocker,blocked,created_at&or=(blocker.eq.' + u
      + ',blocked.eq.' + u + ')&limit=500')
      .then(function (rows) { return Array.isArray(rows) ? rows : []; });
  }

  function blockAdd(blocker, blocked) {
    return socReq(BLK_TABLE, 'POST',
      [{ blocker: String(blocker), blocked: String(blocked) }],
      'resolution=merge-duplicates,return=minimal')
      .then(function () { return true; });
  }

  function blockRemove(blocker, blocked) {
    return socReq(BLK_TABLE + '?blocker=eq.' + encodeURIComponent(String(blocker))
      + '&blocked=eq.' + encodeURIComponent(String(blocked)), 'DELETE', undefined, 'return=minimal')
      .then(function () { return true; });
  }

  function muteList(uid) {
    var u = encodeURIComponent(String(uid));
    return socReq(MUTE_TABLE + '?select=peer,created_at&uid=eq.' + u + '&limit=500')
      .then(function (rows) { return Array.isArray(rows) ? rows : []; });
  }

  function muteAdd(uid, peer) {
    return socReq(MUTE_TABLE, 'POST',
      [{ uid: String(uid), peer: String(peer) }],
      'resolution=merge-duplicates,return=minimal')
      .then(function () { return true; });
  }

  function muteRemove(uid, peer) {
    return socReq(MUTE_TABLE + '?uid=eq.' + encodeURIComponent(String(uid))
      + '&peer=eq.' + encodeURIComponent(String(peer)), 'DELETE', undefined, 'return=minimal')
      .then(function () { return true; });
  }

  // 群免打扰：改的是成员行上的一列，所以只要这个人还在群里就一定能改到
  function grpMute(gid, uid, muted) {
    return socReq(GRP_MEMBER + '?gid=eq.' + encodeURIComponent(String(gid))
      + '&uid=eq.' + encodeURIComponent(String(uid)),
      'PATCH', { muted: !!muted }, 'return=minimal')
      .then(function () { return true; });
  }

  // 举报。target_kind: user / group / msg
  function reportAdd(row) {
    var body = {
      reporter: String(row.reporter || ''),
      reporter_name: String(row.reporterName || '').slice(0, 40),
      target_kind: String(row.kind || 'user'),
      target_id: String(row.targetId || '').slice(0, 80),
      peer: String(row.peer || '').slice(0, 80),
      gid: row.gid == null ? null : Number(row.gid),
      reason: String(row.reason || '').slice(0, 40),
      detail: String(row.detail || '').slice(0, 500),
      excerpt: String(row.excerpt || '').slice(0, 300)
    };
    return socReq(REP_TABLE, 'POST', [body], 'return=representation')
      .then(function (rows) { return (rows && rows[0]) || body; });
  }

  // ---------------------------------------------------------------------------
  // 推送订阅（v6.9.91）
  // ---------------------------------------------------------------------------
  // 浏览器把「往哪台设备推」的凭据交给 pushManager，得到一条 subscription。
  // 这里只负责把它存进 push_subs 表，真正发推送的是服务端（Edge Function）——
  // 发推送要用 VAPID 私钥签 JWT 并对载荷做 AES-GCM 加密，浏览器里做不了，
  // 私钥也绝不能出现在前端代码里。
  //
  // ⚠️ 表对匿名只开 insert / update / delete，不开 select：
  //    谁都能写自己的订阅，但读不到别人的 endpoint（那是别人的设备地址）。
  var PUSH_TABLE = 'push_subs';

  function pushSave(uid, sub) {
    if (!CFG.enabled) return Promise.reject(new Error('supabase_disabled'));
    if (!uid || !sub || !sub.endpoint) return Promise.reject(new Error('缺少订阅信息'));
    var keys = (sub.keys || sub.getKey ? {
      p256dh: sub.keys ? sub.keys.p256dh : b64u(sub.getKey('p256dh')),
      auth: sub.keys ? sub.keys.auth : b64u(sub.getKey('auth'))
    } : {});
    function b64u(buf) {
      if (!buf) return '';
      return btoa(String.fromCharCode.apply(null, new Uint8Array(buf)))
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    }
    var row = {
      uid: String(uid),
      endpoint: sub.endpoint,
      p256dh: keys.p256dh || '',
      auth: keys.auth || '',
      ua: (navigator.userAgent || '').slice(0, 220)
    };
    if (!row.p256dh || !row.auth) return Promise.reject(new Error('订阅缺少密钥'));

    // 写入走服务端函数 push_register（SECURITY DEFINER）。
    // 为什么不直接 insert / upsert：push_subs 对浏览器一点权限都不开——
    //   · 开 SELECT：谁都能列出别人的设备推送地址；
    //   · 不开 SELECT：PostgREST 的 upsert 需要「看见」冲突行，会报 42501；
    //     delete 也会静默删 0 行（返回 204 但没删），接着插就撞主键。
    // 函数里只做「按 endpoint 写这一条」，既幂等又不暴露整张表。
    return fetch(CFG.url + '/rest/v1/rpc/push_register', {
      method: 'POST',
      headers: dmHeaders({}),
      body: JSON.stringify({
        p_uid: row.uid,
        p_endpoint: row.endpoint,
        p_p256dh: row.p256dh,
        p_auth: row.auth,
        p_ua: row.ua
      })
    }).then(function (r) {
      if (!r.ok) {
        return r.text().then(function (t) {
          var msg = t;
          try { var j = JSON.parse(t); msg = j.message || j.hint || t; } catch (e) { }
          if (r.status === 404 || String(msg).indexOf('push_register') >= 0) {
            throw new Error('推送表还没建，请跑 7-推送通知.sql');
          }
          throw new Error(String(msg).slice(0, 140) || ('保存订阅失败 HTTP ' + r.status));
        });
      }
      return true;
    });
  }

  function pushRemove(endpoint) {
    if (!CFG.enabled) return Promise.reject(new Error('supabase_disabled'));
    if (!endpoint) return Promise.resolve(true);
    return fetch(CFG.url + '/rest/v1/rpc/push_unregister', {
      method: 'POST',
      headers: dmHeaders({}),
      body: JSON.stringify({ p_endpoint: String(endpoint) })
    }).then(function (r) {
      if (!r.ok && r.status !== 404) throw new Error('取消订阅失败 HTTP ' + r.status);
      return true;
    });
  }

  // ---------------------------------------------------------------------------
  // 文件存储：GitHub 当硬盘
  // ---------------------------------------------------------------------------
  // 数据库存结构化数据（小、要查、要实时），
  // 图片视频存 GitHub（大、几乎不查、走 CDN 直出）。
  // 这样 Supabase 免费额度不会被几十 MB 的媒体吃光。
  function uploadToGitHub(path, base64Content, token, owner, repo, msg) {
    if (!token) return Promise.reject(new Error('缺少 GitHub 令牌'));
    var api = 'https://api.github.com/repos/' + owner + '/' + repo + '/contents/' + path;
    var headers = {
      'Authorization': 'Bearer ' + token,
      'Content-Type': 'application/json'
    };

    // 先查是否已存在（取 sha，覆盖时需要）
    return fetch(api, { headers: headers })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (exist) {
        var body = {
          message: msg || ('upload ' + path),
          content: base64Content
        };
        if (exist && exist.sha) body.sha = exist.sha;
        return fetch(api, {
          method: 'PUT',
          headers: headers,
          body: JSON.stringify(body)
        });
      })
      .then(function (r) {
        if (!r.ok) {
          return r.text().then(function (t) { throw new Error('上传失败 HTTP ' + r.status + ' ' + t.slice(0, 120)); });
        }
        return r.json();
      })
      .then(function (j) {
        return {
          url: './' + path,
          raw: (j.content && j.content.download_url) || ''
        };
      });
  }

  // ---------------------------------------------------------------------------
  // 状态查询（给面板显示用）
  // ---------------------------------------------------------------------------
  // 这把钥匙可以在运行期换取/更新（例如管理员在同一个页面里登录后台）。
  // 只暴露「有没有」，绝不把 key 本身放进 status —— 那个函数是要给控制台看的。
  function setWriteKey(k) {
    CFG.writeKey = k || '';
    try {
      if (CFG.writeKey) sessionStorage.setItem(KEY_STORE, CFG.writeKey);
      else { sessionStorage.removeItem(KEY_STORE); localStorage.removeItem(KEY_STORE); }
    } catch (e) {}
    return !!CFG.writeKey;
  }

  function canWrite() {
    return !!(CFG.enabled && CFG.writeKey);
  }

  function status() {
    return {
      mode: STATE.mode,
      enabled: CFG.enabled,
      connected: STATE.connected,
      canWrite: canWrite(),
      version: STATE.version,
      lastError: STATE.lastError,
      lastSyncAt: STATE.lastSyncAt,
      reconnectAttempt: STATE.reconnectAttempt
    };
  }

  // ---------------------------------------------------------------------------
  global.SyncLayer = {
    init: init,
    readRemote: readRemote,
    writeRemote: writeRemote,
    subscribe: subscribe,
    start: start,
    destroy: destroy,
    addVisit: addVisit,
    submitProfile: submitProfile,
    updateProfile: updateProfile,
    updateUser: updateUser,
    interact: interact,
    userAction: userAction,
    staffSetHidden: staffSetHidden,
    uploadFile: uploadFile,
    bumpStats: bumpStats,
    dmConv: dmConv,
    dmList: dmList,
    dmThread: dmThread,
    dmSend: dmSend,
    dmRevoke: dmRevoke,
    dmMarkRead: dmMarkRead,
    dmUnread: dmUnread,
    follow: follow,
    unfollow: unfollow,
    followGraph: followGraph,
    grpCreate: grpCreate,
    grpMine: grpMine,
    grpMeta: grpMeta,
    grpOfficial: grpOfficial,
    grpList: grpList,
    grpMemberCounts: grpMemberCounts,
    grpJoin: grpJoin,
    grpMsgs: grpMsgs,
    grpThread: grpThread,
    grpRecent: grpRecent,
    grpSend: grpSend,
    grpRevoke: grpRevoke,
    grpMembers: grpMembers,
    grpPatch: grpPatch,
    grpAddMembers: grpAddMembers,
    grpLeave: grpLeave,
    grpDisband: grpDisband,
    joinReqApply: joinReqApply,
    joinReqList: joinReqList,
    joinReqMine: joinReqMine,
    joinReqHandle: joinReqHandle,
    joinReqCancel: joinReqCancel,
    auditAdd: auditAdd,
    followOfficial: followOfficial,
    grpRead: grpRead,
    grpMute: grpMute,
    blockList: blockList,
    blockAdd: blockAdd,
    blockRemove: blockRemove,
    muteList: muteList,
    muteAdd: muteAdd,
    muteRemove: muteRemove,
    reportAdd: reportAdd,
    stkList: stkList,
    stkAdd: stkAdd,
    stkDel: stkDel,
    pushSave: pushSave,
    pushRemove: pushRemove,
    uploadToGitHub: uploadToGitHub,
    setWriteKey: setWriteKey,
    canWrite: canWrite,
    status: status,
    get mode() { return STATE.mode; },
    get enabled() { return CFG.enabled; }
  };

})(window);
