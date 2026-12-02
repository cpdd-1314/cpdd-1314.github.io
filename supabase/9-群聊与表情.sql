-- ============================================================================
--  9-群聊与表情.sql  ·  v6.9.95
-- ----------------------------------------------------------------------------
--  做两件事：
--    ① 群聊：建群、拉人、群发消息、群成员、已读到哪一条
--    ② 表情包：每个用户可以把自己上传的图片存成「我的表情」，在聊天里直接发
--
--  跑法：Supabase → SQL Editor → 整份粘贴 → Run。
--        可以重复执行，不会重复建表、也不会清掉已有数据。
--
--  ⚠️ 权限边界（不藏着）
--  本站没有后端，浏览器手里只有公开密钥（anon key）。所以下面这几张表跟
--  dm_messages 一样，对匿名是「可读可写」：
--    · 只要知道某个 uid，就能读到这个人的表情包列表（都是图片地址，不含私密内容）
--    · 只要知道某个 gid，就能读到这个群的消息
--  这是「纯前端 + 公开密钥」这个架构的硬限制，不是这里漏配了策略。
--  真要按人到人地锁住，必须上 Supabase Auth，让 RLS 用 auth.uid() 授权，
--  那是另一次改造（前端所有读写都要带上登录态），这里不假装做到了。
--  已经做的收紧：
--    · 单条消息长度上限（防止有人拿数据库当网盘）
--    · 群名 / 群公告长度上限
--    · 表情包每个用户最多 120 张（用触发器拦，见下）
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 一、群聊
-- ---------------------------------------------------------------------------

-- 群本身：名字、群主、公告
create table if not exists public.dm_groups (
  id          bigserial primary key,
  name        text        not null default '新群聊',
  owner       text        not null,
  avatar      text        not null default '',
  notice      text        not null default '',
  created_at  timestamptz not null default now()
);

-- 成员：一个人在一个群里只有一行；(gid, uid) 做主键，重复加入会自动合并
-- last_read 记「这个人在这个群读到的最大消息 id」，未读数靠它算
create table if not exists public.dm_group_members (
  gid         bigint      not null references public.dm_groups(id) on delete cascade,
  uid         text        not null,
  role        text        not null default 'member',   -- owner / member
  last_read   bigint      not null default 0,
  joined_at   timestamptz not null default now(),
  primary key (gid, uid)
);

-- 群消息：跟私信一样只存文本（表情是一段带前缀的图片地址，见前端）
create table if not exists public.dm_group_msgs (
  id          bigserial primary key,
  gid         bigint      not null references public.dm_groups(id) on delete cascade,
  sender      text        not null,
  body        text        not null,
  created_at  timestamptz not null default now()
);

create index if not exists dm_group_members_uid_idx on public.dm_group_members (uid);
create index if not exists dm_group_msgs_gid_idx    on public.dm_group_msgs (gid, id desc);
create index if not exists dm_group_msgs_created_idx on public.dm_group_msgs (created_at desc);

alter table public.dm_groups        enable row level security;
alter table public.dm_group_members enable row level security;
alter table public.dm_group_msgs    enable row level security;

drop policy if exists dm_groups_select on public.dm_groups;
drop policy if exists dm_groups_insert on public.dm_groups;
drop policy if exists dm_groups_update on public.dm_groups;
drop policy if exists dm_groups_delete on public.dm_groups;

create policy dm_groups_select on public.dm_groups
  for select to anon, authenticated using (true);
create policy dm_groups_insert on public.dm_groups
  for insert to anon, authenticated
  with check (length(btrim(name)) between 1 and 40 and length(owner) between 1 and 80);
create policy dm_groups_update on public.dm_groups
  for update to anon, authenticated using (true)
  with check (length(btrim(name)) between 1 and 40);
create policy dm_groups_delete on public.dm_groups
  for delete to anon, authenticated using (true);

drop policy if exists dm_group_members_select on public.dm_group_members;
drop policy if exists dm_group_members_insert on public.dm_group_members;
drop policy if exists dm_group_members_update on public.dm_group_members;
drop policy if exists dm_group_members_delete on public.dm_group_members;

create policy dm_group_members_select on public.dm_group_members
  for select to anon, authenticated using (true);
create policy dm_group_members_insert on public.dm_group_members
  for insert to anon, authenticated with check (length(uid) between 1 and 80);
create policy dm_group_members_update on public.dm_group_members
  for update to anon, authenticated using (true) with check (true);
create policy dm_group_members_delete on public.dm_group_members
  for delete to anon, authenticated using (true);

drop policy if exists dm_group_msgs_select on public.dm_group_msgs;
drop policy if exists dm_group_msgs_insert on public.dm_group_msgs;

-- 群消息不需要改、不需要删：发出去就是发出去了（解散群时随外键级联清掉）
create policy dm_group_msgs_select on public.dm_group_msgs
  for select to anon, authenticated using (true);
create policy dm_group_msgs_insert on public.dm_group_msgs
  for insert to anon, authenticated
  with check (length(btrim(body)) between 1 and 1200 and length(sender) between 1 and 80);

grant select, insert, update, delete on public.dm_groups        to anon, authenticated;
grant select, insert, update, delete on public.dm_group_members to anon, authenticated;
grant select, insert                on public.dm_group_msgs    to anon, authenticated;
grant usage, select on sequence public.dm_groups_id_seq     to anon, authenticated;
grant usage, select on sequence public.dm_group_msgs_id_seq to anon, authenticated;

-- ---------------------------------------------------------------------------
-- 二、表情包
-- ---------------------------------------------------------------------------
-- 一行 = 某个用户收藏的一张表情图。
-- url 指向 Supabase Storage 的 media 桶（公开可读），所以这里只存地址。
create table if not exists public.dm_stickers (
  id          bigserial primary key,
  uid         text        not null,
  url         text        not null,
  name        text        not null default '',
  created_at  timestamptz not null default now(),
  unique (uid, url)
);

create index if not exists dm_stickers_uid_idx on public.dm_stickers (uid, id desc);

alter table public.dm_stickers enable row level security;

drop policy if exists dm_stickers_select on public.dm_stickers;
drop policy if exists dm_stickers_insert on public.dm_stickers;
drop policy if exists dm_stickers_delete on public.dm_stickers;
drop policy if exists dm_stickers_update on public.dm_stickers;

create policy dm_stickers_select on public.dm_stickers
  for select to anon, authenticated using (true);
create policy dm_stickers_insert on public.dm_stickers
  for insert to anon, authenticated
  with check (length(uid) between 1 and 80 and length(url) between 8 and 500);
create policy dm_stickers_update on public.dm_stickers
  for update to anon, authenticated using (true) with check (true);
create policy dm_stickers_delete on public.dm_stickers
  for delete to anon, authenticated using (true);

grant select, insert, update, delete on public.dm_stickers to anon, authenticated;
grant usage, select on sequence public.dm_stickers_id_seq to anon, authenticated;

-- 每人最多 120 张：不是抠门，是防止有人把 Storage 当相册刷爆免费额度。
-- 用触发器而不是前端判断 —— 前端能绕过，触发器绕不过。
create or replace function public.dm_stickers_limit()
returns trigger
language plpgsql
as $$
declare
  n integer;
begin
  select count(*) into n from public.dm_stickers where uid = new.uid;
  if n >= 120 then
    raise exception '表情包最多存 120 张，先删几张再添加' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

drop trigger if exists dm_stickers_limit_trg on public.dm_stickers;
create trigger dm_stickers_limit_trg
  before insert on public.dm_stickers
  for each row execute function public.dm_stickers_limit();

-- ---------------------------------------------------------------------------
-- 三、自检（跑完这里会返回几行，看到 ok 就是建好了）
-- ---------------------------------------------------------------------------
select 'dm_groups' as table_name, count(*) as rows from public.dm_groups
union all select 'dm_group_members', count(*) from public.dm_group_members
union all select 'dm_group_msgs', count(*) from public.dm_group_msgs
union all select 'dm_stickers', count(*) from public.dm_stickers;
