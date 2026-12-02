// ============================================================================
//  push-send —— 「全球找对象」后台推送发送端（Supabase Edge Function）
// ----------------------------------------------------------------------------
//  为什么必须有这个东西：
//    Web Push 要求发送方用 VAPID 私钥签一个 ES256 的 JWT，再把消息体做
//    AES-GCM 加密。这两件事都不能在浏览器里做——私钥一旦进了前端代码，
//    任何人都能冒充站方向所有订阅用户推任意内容。所以发送放在服务端。
//
//  v6.9.96 起它有两个触发口：
//    ① pg_cron 每分钟一次（兜底）
//    ② dm_messages / dm_group_msgs 插入时的触发器（即时，1~3 秒到手机）
//
//  它做什么：
//    每被调用一次，扫一遍「还没推过」的通知 / 私信 / 群消息，逐个设备发出去，
//    然后记账。免打扰和拉黑在这里各过滤一次 —— 前端拦的是体验，这里拦的是打扰。
//
//  环境变量（在 Supabase Dashboard → Edge Functions → Secrets 里配）：
//    VAPID_PUBLIC_KEY   公开钥，和 index.html 里的 VAPID_PUBLIC 是同一串
//    VAPID_PRIVATE_KEY  私钥（绝不要提交到仓库、绝不要写进网页）
//    VAPID_SUBJECT      联系方式，mailto: 或 https:// 开头
//    SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 由平台自动注入，不用手配
// ============================================================================

import webpush from 'npm:web-push@3.6.5'

const SB_URL = Deno.env.get('SUPABASE_URL')!
const SB_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const VAPID_PUBLIC = Deno.env.get('VAPID_PUBLIC_KEY')!
const VAPID_PRIVATE = Deno.env.get('VAPID_PRIVATE_KEY')!
const VAPID_SUBJECT = Deno.env.get('VAPID_SUBJECT') || 'mailto:admin@example.com'
// 定时任务调用时带的一个共享口令。函数部署时关掉 verify_jwt（前端那把
// publishable key 不是 JWT，过不了那层校验），改用这个头来认「是自己人」。
const CRON_SECRET = Deno.env.get('PUSH_CRON_SECRET') || ''

// 一轮最多发多少条：防止某个时刻积压几百条，把函数跑超时
const MAX_PER_RUN = 60
// 只推最近一天内的通知，老通知用户早看到了
const WINDOW_HOURS = 24
// 群消息只回看这么久：再早的堆在那儿也没意义，反而会把一轮的额度吃光
const GROUP_WINDOW_HOURS = 6

webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC, VAPID_PRIVATE)

type Row = Record<string, unknown>

async function sb(path: string, init: RequestInit = {}): Promise<Response> {
  return await fetch(`${SB_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: SB_KEY,
      Authorization: `Bearer ${SB_KEY}`,
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  })
}

function clip(s: unknown, n = 80): string {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n) + '…' : t
}

// 消息正文里表情包是 `::stk::https://...` 这种形式，通知栏里不能甩一个地址出去
function bodyText(raw: unknown): string {
  const s = String(raw ?? '')
  if (s.startsWith('::stk::')) return '[表情]'
  return clip(s, 90)
}

// 通知类型 → 标题前缀。没有对应用户文案的走兜底。
function titleFor(n: Row): string {
  const who = clip(n.actorName || '有人', 12)
  switch (String(n.type || '')) {
    case 'like':     return `❤️ ${who} 赞了你`
    case 'favorite': return `⭐ ${who} 收藏了你的资料`
    case 'comment':  return `💬 ${who} 给你留言`
    case 'gift':     return `🎁 ${who} 送了你金币`
    case 'review':   return `📝 资料审核结果`
    default:         return `🔔 有新的互动`
  }
}

interface Job {
  nid: string
  uid: string
  title: string
  body: string
  url: string
  tag: string
}

Deno.serve(async (req) => {
  // 只认 POST + 共享口令，避免被爬虫/预取/路人误触发
  if (CRON_SECRET && (req.headers.get('x-push-key') || '') !== CRON_SECRET) {
    return new Response(JSON.stringify({ ok: false, error: 'unauthorized' }), {
      status: 401, headers: { 'Content-Type': 'application/json' },
    })
  }
  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ ok: false, error: 'method not allowed' }), {
      status: 405, headers: { 'Content-Type': 'application/json' },
    })
  }

  try {
    const sinceMs = Date.now() - WINDOW_HOURS * 3600 * 1000

    // ---- 0. 站点主数据：站内通知、用户名 ----
    // 名字只查一次，私信和群聊都要用，别每条消息去查一遍
    const stRes = await sb('site_state?id=eq.main&select=data')
    const stRows = await stRes.json() as Row[]
    const data = (stRows?.[0]?.data || {}) as Record<string, unknown>
    const notifs: Row[] = Array.isArray(data.notifications) ? data.notifications as Row[] : []
    const nameMap = new Map<string, string>()
    if (Array.isArray(data.users)) {
      for (const u of data.users as Row[]) nameMap.set(String(u.id), String(u.name || '有人'))
    }
    const nameOf = (uid: unknown) => nameMap.get(String(uid)) || '有人'

    // ---- 0.5 拉黑 / 免打扰 ----
    // 这两份名单在服务端再算一次：前端能拦，但用户关掉网页之后没人拦得住推送。
    const blocks = new Map<string, Set<string>>()   // blocker -> 被拉黑的人
    try {
      const r = await sb('dm_blocks?select=blocker,blocked&limit=5000')
      if (r.ok) {
        for (const b of await r.json() as Row[]) {
          const k = String(b.blocker)
          if (!blocks.has(k)) blocks.set(k, new Set())
          blocks.get(k)!.add(String(b.blocked))
        }
      }
    } catch (_) { /* 表还没建就当没有拉黑 */ }
    const mutedDm = new Set<string>()               // "uid>peer"
    try {
      const r = await sb('dm_mutes?select=uid,peer&limit=5000')
      if (r.ok) {
        for (const m of await r.json() as Row[]) mutedDm.add(`${String(m.uid)}>${String(m.peer)}`)
      }
    } catch (_) { }

    // A 与 B 之间只要任一方向有拉黑，就不该互相打扰
    const blockedPair = (a: string, b: string) =>
      !!blocks.get(a)?.has(b) || !!blocks.get(b)?.has(a)

    const jobs: Job[] = []

    // ---- 1. 站内通知（点赞 / 收藏 / 留言 …）----
    for (const n of notifs) {
      if (!n || n.read) continue
      const t = Number(n.time || 0)
      if (!t || t < sinceMs) continue
      jobs.push({
        nid: String(n.id),
        uid: String(n.toUid || ''),
        title: titleFor(n),
        body: clip(n.text, 90),
        url: './',
        tag: `cpdd-n-${String(n.type || 'x')}`,
      })
    }

    // ---- 2. 私信：未读且是最近一天的 ----
    const dmRes = await sb(
      `dm_messages?select=id,receiver,sender,body,created_at&read_at=is.null` +
      `&created_at=gt.${new Date(sinceMs).toISOString()}&order=id.desc&limit=100`,
    )
    if (dmRes.ok) {
      const dms = await dmRes.json() as Row[]
      for (const m of dms) {
        const to = String(m.receiver || '')
        const from = String(m.sender || '')
        if (!to || !from) continue
        if (blockedPair(to, from)) continue          // 拉黑 / 被拉黑 → 不打扰
        if (mutedDm.has(`${to}>${from}`)) continue    // 免打扰
        jobs.push({
          nid: `dm:${m.id}`,
          uid: to,
          title: `💬 ${clip(nameOf(from), 12)} 发来私信`,
          body: bodyText(m.body),
          url: './',
          tag: 'cpdd-dm',
        })
      }
    }

    // ---- 3. 群消息 ----
    // 一个群一轮只推「最后一条还没读的」：群里刷十条，通知栏弹十条谁都会烦。
    try {
      const gSince = new Date(Date.now() - GROUP_WINDOW_HOURS * 3600 * 1000).toISOString()
      const gmRes = await sb(
        `dm_group_msgs?select=id,gid,sender,body,created_at&created_at=gt.${gSince}` +
        `&order=id.desc&limit=300`,
      )
      if (gmRes.ok && gmRes.status === 200) {
        const gms = await gmRes.json() as Row[]
        if (gms.length) {
          const memRes = await sb('dm_group_members?select=gid,uid,muted,last_read&limit=5000')
          const members = memRes.ok ? await memRes.json() as Row[] : []
          const grpRes = await sb('dm_groups?select=id,name&limit=1000')
          const grps = grpRes.ok ? await grpRes.json() as Row[] : []
          const gname = new Map<string, string>()
          for (const g of grps) gname.set(String(g.id), String(g.name || '群聊'))

          // 按群归并，gms 是 id 倒序的，所以每个群数组的第一条就是最新一条
          const byGid = new Map<string, Row[]>()
          for (const m of gms) {
            const k = String(m.gid)
            if (!byGid.has(k)) byGid.set(k, [])
            byGid.get(k)!.push(m)
          }

          for (const [gid, list] of byGid) {
            const gMembers = members.filter((x) => String(x.gid) === gid)
            for (const mem of gMembers) {
              const uid = String(mem.uid)
              if (!uid) continue
              if (mem.muted) continue                // 群免打扰
              const lr = Number(mem.last_read || 0)
              // 找「这个人还没读、且不是他自己发的」最后一条
              const cand = list.find((m) =>
                String(m.sender) !== uid && Number(m.id || 0) > lr)
              if (!cand) continue
              const sender = String(cand.sender || '')
              if (blockedPair(uid, sender)) continue
              jobs.push({
                nid: `grp:${gid}:${uid}:${cand.id}`,
                uid,
                title: `👥 ${clip(gname.get(gid) || '群聊', 14)}`,
                body: `${clip(nameOf(sender), 10)}：${bodyText(cand.body)}`,
                url: './',
                tag: `cpdd-grp-${gid}`,
              })
            }
          }
        }
      }
    } catch (_) { /* 群表还没建时安静跳过，别把整轮推送拖垮 */ }

    if (!jobs.length) {
      return new Response(JSON.stringify({ ok: true, sent: 0, note: 'nothing to push' }), {
        headers: { 'Content-Type': 'application/json' },
      })
    }

    // ---- 4. 去掉已经推过的 ----
    const ids = jobs.map((j) => j.nid)
    const logRes = await sb(`push_log?select=nid&nid=in.(${ids.map((i) => `"${i}"`).join(',')})`)
    const done = new Set<string>()
    if (logRes.ok) {
      for (const r of (await logRes.json() as Row[])) done.add(String(r.nid))
    }
    const todo = jobs.filter((j) => !done.has(j.nid)).slice(0, MAX_PER_RUN)
    if (!todo.length) {
      return new Response(JSON.stringify({ ok: true, sent: 0, note: 'all pushed' }), {
        headers: { 'Content-Type': 'application/json' },
      })
    }

    // ---- 5. 按 uid 取设备，逐台发 ----
    const uids = [...new Set(todo.map((j) => j.uid).filter(Boolean))]
    const subRes = await sb(
      `push_subs?select=id,uid,endpoint,p256dh,auth&uid=in.(${uids.map((u) => `"${u}"`).join(',')})`,
    )
    const subs = (subRes.ok ? await subRes.json() : []) as Row[]
    const byUid = new Map<string, Row[]>()
    for (const s of subs) {
      const k = String(s.uid)
      if (!byUid.has(k)) byUid.set(k, [])
      byUid.get(k)!.push(s)
    }

    let sent = 0, failed = 0
    const dead: number[] = []
    const logged: Row[] = []

    for (const j of todo) {
      const list = byUid.get(j.uid) || []
      let anyOk = false
      for (const s of list) {
        const sub = {
          endpoint: String(s.endpoint),
          keys: { p256dh: String(s.p256dh), auth: String(s.auth) },
        }
        try {
          await webpush.sendNotification(sub as never, JSON.stringify({
            title: j.title,
            body: j.body,
            url: j.url,
            tag: j.tag,
            icon: './apple-touch-icon.png',
          }), { TTL: 3600 })
          sent++
          anyOk = true
          // 记一下最近成功时间，方便排查「为什么这台设备收不到」
          sb(`push_subs?id=eq.${s.id}`, {
            method: 'PATCH',
            headers: { Prefer: 'return=minimal' },
            body: JSON.stringify({ last_ok: new Date().toISOString(), fail_count: 0 }),
          }).catch(() => {})
        } catch (e) {
          failed++
          const code = (e as { statusCode?: number }).statusCode
          // 404 / 410 表示这个端点已经死了（用户清了浏览器数据、卸载了 PWA），删掉别浪费请求
          if (code === 404 || code === 410) {
            dead.push(Number(s.id))
          } else {
            sb(`push_subs?id=eq.${s.id}`, {
              method: 'PATCH',
              headers: { Prefer: 'return=minimal' },
              body: JSON.stringify({ fail_count: Number(s.fail_count || 0) + 1 }),
            }).catch(() => {})
          }
        }
      }
      // 只有真的发出去（或这台设备根本没订阅）才记账；
      // 全都失败时不记，下一轮还能重试一次。
      if (anyOk || list.length === 0) logged.push({ nid: j.nid })
    }

    // ---- 6. 记账 + 清理死端点 ----
    if (logged.length) {
      await sb('push_log', {
        method: 'POST',
        headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
        body: JSON.stringify(logged),
      }).catch(() => {})
    }
    if (dead.length) {
      await sb(`push_subs?id=in.(${dead.join(',')})`, {
        method: 'DELETE',
        headers: { Prefer: 'return=minimal' },
      }).catch(() => {})
    }
    // 顺手清掉两周前的记账
    sb('rpc/push_log_purge', { method: 'POST', body: '{}' }).catch(() => {})

    return new Response(JSON.stringify({ ok: true, sent, failed, dead: dead.length, jobs: todo.length }), {
      headers: { 'Content-Type': 'application/json' },
    })
  } catch (err) {
    return new Response(JSON.stringify({ ok: false, error: String(err) }), {
      status: 500, headers: { 'Content-Type': 'application/json' },
    })
  }
})
