-- ============================================================================
-- ELTS ARENA · 好友系统 第一步：建表 + RLS
-- 用法：Supabase Dashboard → SQL Editor → New query → 整段粘贴 → Run
-- 特性：可重复执行（幂等），重复跑不会报错、不会丢数据
-- ============================================================================

-- gen_random_uuid()：Supabase 默认已启用，这行只是保险
create extension if not exists pgcrypto;


-- ----------------------------------------------------------------------------
-- 1. 表结构
-- ----------------------------------------------------------------------------
create table if not exists public.friendships (
  id         uuid        primary key default gen_random_uuid(),
  user_id    uuid        not null references auth.users (id) on delete cascade,
  friend_id  uuid        not null references auth.users (id) on delete cascade,
  status     text        not null default 'pending',
  created_at timestamptz not null default now()
);

comment on table  public.friendships            is '好友关系：user_id = 发起方，friend_id = 接收方；accepted 表示双方互为好友';
comment on column public.friendships.status     is 'pending = 待同意，accepted = 已同意';
comment on column public.friendships.created_at is '请求发起时间（UTC）';


-- ----------------------------------------------------------------------------
-- 2. 数据约束（先删后加，保证重复执行也能收敛到同一状态）
-- ----------------------------------------------------------------------------
alter table public.friendships drop constraint if exists friendships_status_check;
alter table public.friendships add  constraint friendships_status_check
  check (status in ('pending', 'accepted'));

alter table public.friendships drop constraint if exists friendships_no_self;
alter table public.friendships add  constraint friendships_no_self
  check (user_id <> friend_id);

-- 同一对玩家只允许一条记录：A→B 和 B→A 视为同一对，避免互相发请求出现双份数据
create unique index if not exists friendships_pair_uniq
  on public.friendships (least(user_id, friend_id), greatest(user_id, friend_id));

-- 查询索引：我的好友列表 / 我收到的待处理请求
create index if not exists friendships_user_status_idx   on public.friendships (user_id,   status);
create index if not exists friendships_friend_status_idx on public.friendships (friend_id, status);


-- ----------------------------------------------------------------------------
-- 3. 行级安全（RLS）
-- ----------------------------------------------------------------------------
alter table public.friendships enable row level security;

-- 查询：只能看到与自己相关（我是发起方或接收方）的记录
drop policy if exists "friendships_select_related" on public.friendships;
create policy "friendships_select_related" on public.friendships
  for select to authenticated
  using (auth.uid() = user_id or auth.uid() = friend_id);

-- 新增：只能以自己身份发起，且初始状态必须是 pending（不能直接插入 accepted 刷好友）
drop policy if exists "friendships_insert_own" on public.friendships;
create policy "friendships_insert_own" on public.friendships
  for insert to authenticated
  with check (
    auth.uid() = user_id
    and status = 'pending'
    and user_id <> friend_id
  );

-- 修改：只有接收方能把 pending 改成 accepted（发起方不能自己同意自己）
drop policy if exists "friendships_update_receiver" on public.friendships;
create policy "friendships_update_receiver" on public.friendships
  for update to authenticated
  using  (auth.uid() = friend_id and status = 'pending')
  with check (auth.uid() = friend_id and status = 'accepted');

-- 删除：任一方都能删（发起方撤回请求 / 双方解除好友）
drop policy if exists "friendships_delete_related" on public.friendships;
create policy "friendships_delete_related" on public.friendships
  for delete to authenticated
  using (auth.uid() = user_id or auth.uid() = friend_id);


-- ----------------------------------------------------------------------------
-- 4. 列级权限：锁死 id / user_id / friend_id / created_at，只允许改 status
--    （Supabase 默认给新表 grant all，这里显式收紧）
-- ----------------------------------------------------------------------------
revoke all on table public.friendships from anon, authenticated;
grant select, insert, delete on table public.friendships to authenticated;
grant update (status)          on table public.friendships to authenticated;


-- ----------------------------------------------------------------------------
-- 5. 自检（执行完看这两段输出）
-- ----------------------------------------------------------------------------
-- 期望：rowsecurity = true
select tablename, rowsecurity
  from pg_tables
 where schemaname = 'public' and tablename = 'friendships';

-- 期望 4 条策略：SELECT / INSERT / UPDATE / DELETE
select policyname, cmd, roles
  from pg_policies
 where schemaname = 'public' and tablename = 'friendships'
 order by cmd;
