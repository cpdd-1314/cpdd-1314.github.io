-- ============================================================================
--  10-私聊与群聊增强.sql  ·  v6.9.96
-- ----------------------------------------------------------------------------
--  在 9-群聊与表情.sql 之上补四件事：
--    ① 拉黑（dm_blocks）—— 拉黑后对方消息不再通知你，你也不再显示对方会话
--    ② 私聊免打扰（dm_mutes）—— 不弹提示、不计数、不推系统通知
--    ③ 群免打扰（dm_group_members.muted 列）
--    ④ 举报（dm_reports）—— 私聊 / 群 / 单条消息都能报，管理端可查
--  加两件附带的：
--    ⑤ users 增加「主页背景图」字段 cover（update_user 放行）
--    ⑥ 消息一落库就戳一下推送服务，不再等每分钟那一轮
--
--  跑法：Supabase → SQL Editor → 整份粘贴 → Run。可重复执行，不删数据。
--
--  ⚠️ 和老规矩一样：本站无后端，浏览器只有公开密钥，所以下面这些表对匿名
--     是可读可写的。拉黑/免打扰的判定放在前端和推送端各做一次 ——
--     这拦得住「打扰」，拦不住「有心人直接读数据库」。不假装做到了。
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 一、拉黑
-- ---------------------------------------------------------------------------
--  一行 = 「blocker 拉黑了 blocked」。单向：A 拉黑 B，不影响 B 拉黑 A。
--  判定时两个方向都要看（我拉黑的 + 拉黑我的），后者用于提示「对方拒收」。
create table if not exists public.dm_blocks (
  blocker     text        not null,
  blocked     text        not null,
  created_at  timestamptz not null default now(),
  primary key (blocker, blocked)
);

create index if not exists dm_blocks_blocked_idx on public.dm_blocks (blocked);
create index if not exists dm_blocks_blocker_idx on public.dm_blocks (blocker);

alter table public.dm_blocks enable row level security;

drop policy if exists dm_blocks_select on public.dm_blocks;
drop policy if exists dm_blocks_insert on public.dm_blocks;
drop policy if exists dm_blocks_delete on public.dm_blocks;

create policy dm_blocks_select on public.dm_blocks
  for select to anon, authenticated using (true);
create policy dm_blocks_insert on public.dm_blocks
  for insert to anon, authenticated
  with check (length(btrim(blocker)) between 1 and 80
          and length(btrim(blocked)) between 1 and 80
          and blocker <> blocked);
create policy dm_blocks_delete on public.dm_blocks
  for delete to anon, authenticated using (true);

grant select, insert, delete on public.dm_blocks to anon, authenticated;

-- ---------------------------------------------------------------------------
-- 二、私聊免打扰
-- ---------------------------------------------------------------------------
--  一行 = 「uid 把 peer 这个会话设成了免打扰」。跟拉黑分开两张表：
--  免打扰只是安静，关系还是好的；拉黑是拒收。
create table if not exists public.dm_mutes (
  uid         text        not null,
  peer        text        not null,
  created_at  timestamptz not null default now(),
  primary key (uid, peer)
);

create index if not exists dm_mutes_uid_idx on public.dm_mutes (uid);

alter table public.dm_mutes enable row level security;

drop policy if exists dm_mutes_select on public.dm_mutes;
drop policy if exists dm_mutes_insert on public.dm_mutes;
drop policy if exists dm_mutes_delete on public.dm_mutes;

create policy dm_mutes_select on public.dm_mutes
  for select to anon, authenticated using (true);
create policy dm_mutes_insert on public.dm_mutes
  for insert to anon, authenticated
  with check (length(btrim(uid)) between 1 and 80 and length(btrim(peer)) between 1 and 80);
create policy dm_mutes_delete on public.dm_mutes
  for delete to anon, authenticated using (true);

grant select, insert, delete on public.dm_mutes to anon, authenticated;

-- ---------------------------------------------------------------------------
-- 三、群免打扰
-- ---------------------------------------------------------------------------
--  直接加在成员行上：一个人在一个群里只有一个「静音」状态，不需要另开表。
--  default false 保证已有群成员跑完就是「不静音」，不会突然把所有人的群都静了。
alter table public.dm_group_members
  add column if not exists muted boolean not null default false;

-- ---------------------------------------------------------------------------
-- 四、举报
-- ---------------------------------------------------------------------------
--  target_kind: user（这个人）/ group（这个群）/ msg（这条消息）
--  target_id  ：user 存对方 uid；group 存 gid；msg 存消息 id（形如 dm:123 / grp:45）
--  excerpt    ：举报时那条消息的原文（截断保存），方便管理员判断，不依赖消息还在
create table if not exists public.dm_reports (
  id            bigserial primary key,
  reporter      text        not null,
  reporter_name text        not null default '',
  target_kind   text        not null default 'user',
  target_id     text        not null default '',
  peer          text        not null default '',
  gid           bigint,
  reason        text        not null default '',
  detail        text        not null default '',
  excerpt       text        not null default '',
  status        text        not null default 'pending',
  created_at    timestamptz not null default now()
);

create index if not exists dm_reports_created_idx on public.dm_reports (created_at desc);
create index if not exists dm_reports_status_idx  on public.dm_reports (status, created_at desc);

alter table public.dm_reports enable row level security;

drop policy if exists dm_reports_select on public.dm_reports;
drop policy if exists dm_reports_insert on public.dm_reports;
drop policy if exists dm_reports_update on public.dm_reports;

create policy dm_reports_select on public.dm_reports
  for select to anon, authenticated using (true);
create policy dm_reports_insert on public.dm_reports
  for insert to anon, authenticated
  with check (length(btrim(reporter)) between 1 and 80
          and length(btrim(reason)) between 1 and 40
          and length(coalesce(detail, '')) <= 500
          and length(coalesce(excerpt, '')) <= 300);
create policy dm_reports_update on public.dm_reports
  for update to anon, authenticated using (true) with check (true);

grant select, insert, update on public.dm_reports to anon, authenticated;
grant usage, select on sequence public.dm_reports_id_seq to anon, authenticated;

-- 同一个人对同一个对象 24 小时内只能报一次：连点或恶意的重复塞库没意义
create or replace function public.dm_reports_dedup()
returns trigger
language plpgsql
as $$
begin
  if exists (
    select 1 from public.dm_reports r
     where r.reporter = new.reporter
       and r.target_kind = new.target_kind
       and r.target_id = new.target_id
       and r.created_at > now() - interval '24 hours'
  ) then
    raise exception '已经举报过了，我们还在处理中' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

drop trigger if exists dm_reports_dedup_trg on public.dm_reports;
create trigger dm_reports_dedup_trg
  before insert on public.dm_reports
  for each row execute function public.dm_reports_dedup();

-- ---------------------------------------------------------------------------
-- 五、users 增加主页背景图字段
-- ---------------------------------------------------------------------------
--  update_user 是普通用户改自己资料的唯一通道，它有一份字段白名单。
--  这里把 cover 加进白名单，其余逻辑一个字没动（直接从线上函数定义改的，
--  改完再写回来，避免手抄出错）。
CREATE OR REPLACE FUNCTION public.update_user(p_uid text, p_patch jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  allow text[] := array['name','groupName','avatar','bio','city','cover'];
  st_data jsonb; cur_ver bigint; arr jsonb; elem jsonb; clean jsonb;
  nname text; gname text;
begin
  p_patch := coalesce(p_patch, '{}'::jsonb);
  if coalesce(btrim(p_uid), '') = '' then raise exception 'login required' using errcode = '28000'; end if;
  if jsonb_typeof(p_patch) <> 'object' then raise exception 'bad payload' using errcode = '22023'; end if;

  select ss.version, ss.data into cur_ver, st_data from public.site_state ss where ss.id = 'main' for update;
  if cur_ver is null then raise exception 'state missing' using errcode = 'P0002'; end if;

  arr := case when jsonb_typeof(st_data->'users') = 'array' then st_data->'users' else '[]'::jsonb end;
  select u into elem from jsonb_array_elements(arr) u where u->>'id' = p_uid limit 1;
  if elem is null then raise exception 'user not found' using errcode = 'P0002'; end if;

  select jsonb_object_agg(e.k, e.v) into clean from jsonb_each(p_patch) as e(k, v) where e.k = any(allow);
  if clean is null or clean = '{}'::jsonb then raise exception 'nothing to update' using errcode = '22023'; end if;

  if clean ? 'name' then
    nname := btrim(coalesce(clean->>'name', ''));
    if nname = '' then raise exception 'name required' using errcode = '22023'; end if;
    if length(nname) > 16 then raise exception 'name too long' using errcode = '22023'; end if;
    if exists (select 1 from jsonb_array_elements(arr) u where u->>'name' = nname and u->>'id' <> p_uid) then
      raise exception 'name taken' using errcode = '23505';
    end if;
    clean := jsonb_set(clean, '{name}', to_jsonb(nname), true);
  end if;
  if clean ? 'groupName' and length(coalesce(clean->>'groupName', '')) > 20 then
    raise exception 'group name too long' using errcode = '22023'; end if;
  if clean ? 'bio' and length(coalesce(clean->>'bio', '')) > 120 then
    raise exception 'bio too long' using errcode = '22023'; end if;
  if clean ? 'city' and length(coalesce(clean->>'city', '')) > 30 then
    raise exception 'city too long' using errcode = '22023'; end if;
  if clean ? 'avatar' and length(coalesce(clean->>'avatar', '')) > 800000 then
    raise exception 'avatar too large' using errcode = '22023'; end if;
  if clean ? 'cover' and length(coalesce(clean->>'cover', '')) > 600 then
    raise exception 'cover address too long' using errcode = '22023'; end if;

  select jsonb_agg(case when u->>'id' = p_uid then u || clean else u end order by ord) into arr
    from jsonb_array_elements(arr) with ordinality as t(u, ord);
  st_data := jsonb_set(st_data, '{users}', coalesce(arr, '[]'::jsonb), true);

  if clean ? 'name' or clean ? 'groupName' then
    nname := coalesce(clean->>'name', '');
    gname := coalesce(clean->>'groupName', '');

    select jsonb_agg(
      case when p->>'uploaderUid' = p_uid
           then p || jsonb_build_object(
                  'uploaderName', case when nname = '' then coalesce(p->>'uploaderName', '') else nname end,
                  'uploaderGroupName', case when gname = '' then coalesce(p->>'uploaderGroupName', '') else gname end)
           else p end order by ord) into arr
      from jsonb_array_elements(coalesce(st_data->'profiles', '[]'::jsonb)) with ordinality as t(p, ord);
    st_data := jsonb_set(st_data, '{profiles}', coalesce(arr, '[]'::jsonb), true);

    select jsonb_agg(
      case when jsonb_typeof(p->'comments') = 'array'
                and exists (select 1 from jsonb_array_elements(p->'comments') c where c->>'uid' = p_uid)
           then jsonb_set(p, '{comments}',
                  (select jsonb_agg(case when c->>'uid' = p_uid
                                         then c || jsonb_build_object('name',
                                                case when nname = '' then coalesce(c->>'name', '') else nname end,
                                              'groupName',
                                                case when gname = '' then coalesce(c->>'groupName', '') else gname end)
                                         else c end order by co)
                     from jsonb_array_elements(p->'comments') with ordinality as t2(c, co)), true)
           else p end order by ord) into arr
      from jsonb_array_elements(coalesce(st_data->'profiles', '[]'::jsonb)) with ordinality as t(p, ord);
    st_data := jsonb_set(st_data, '{profiles}', coalesce(arr, '[]'::jsonb), true);
  end if;

  update public.site_state set data = st_data, version = cur_ver + 1, updated_at = now() where id = 'main';
  return jsonb_build_object('ok', true, 'version', cur_ver + 1,
    'user', (select u from jsonb_array_elements(st_data->'users') u where u->>'id' = p_uid limit 1));
end
$function$;

-- ---------------------------------------------------------------------------
-- 六、消息落库就立刻推
-- ---------------------------------------------------------------------------
--  原来只有 pg_cron 每分钟跑一次 push-send，一条私信最多要等 60 秒才响。
--  现在 INSERT 完立刻戳一下它：正常网络下 1~3 秒就到对方手机上。
--
--  为什么留一条 2 秒的节流：
--    群里 5 个人连着发 10 条，插 10 次就调 10 次函数。Edge Function 每次
--    冷启动几百毫秒，这么打既浪费配额也没意义 —— 因为推送端本来就会把
--    「同一个群的多条」合并成一条。2 秒内只戳第一次，后面的等 cron 兜底。
create table if not exists public.dm_push_tick (
  id       integer primary key default 1,
  last_at  timestamptz not null default 'epoch'
);
insert into public.dm_push_tick (id) values (1) on conflict (id) do nothing;

create or replace function public.dm_push_kick()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_go boolean;
begin
  update public.dm_push_tick
     set last_at = now()
   where id = 1
     and last_at < now() - interval '2 seconds'
  returning true into v_go;

  if v_go then
    begin
      perform net.http_post(
        url     := 'https://txwzbhbgsjvwzfvtudqd.supabase.co/functions/v1/push-send',
        headers := jsonb_build_object(
                     'Content-Type', 'application/json',
                     'x-push-key',   'f38b5b50c16b66b649f1fe5c03a85df3d60b3cfa7c5563e4'),
        body    := '{}'::jsonb,
        timeout_milliseconds := 5000
      );
    exception when others then
      -- 推送服务抽风不能反过来让消息发不出去：吞掉异常，等下一分钟那轮 cron
      null;
    end;
  end if;
  return null;
end;
$$;

drop trigger if exists dm_messages_push_kick on public.dm_messages;
create trigger dm_messages_push_kick
  after insert on public.dm_messages
  for each row execute function public.dm_push_kick();

drop trigger if exists dm_group_msgs_push_kick on public.dm_group_msgs;
create trigger dm_group_msgs_push_kick
  after insert on public.dm_group_msgs
  for each row execute function public.dm_push_kick();

-- ---------------------------------------------------------------------------
-- 七、自检
-- ---------------------------------------------------------------------------
select 'dm_blocks'  as table_name, count(*) as rows from public.dm_blocks
union all select 'dm_mutes',        count(*) from public.dm_mutes
union all select 'dm_reports',      count(*) from public.dm_reports
union all select 'muted_members',   count(*) from public.dm_group_members where muted;

