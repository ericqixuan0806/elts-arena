-- ============================================================================
-- ELTS ARENA · 好友系统 第二步：服务端函数（v0.12.43 重写）
-- ============================================================================
-- 【为什么必须跑这一步】
--   线上 Supabase 里 friendships 表和 RLS 都是好的（实测 A→B→同意全流程正常），
--   但 find_user_id_by_email / friend_cards 两个函数根本没建出来
--   （PostgREST 返回 PGRST202 "no matches were found in the schema cache"）。
--   函数不在 → 「按邮箱加好友」第一步就断掉 → A 看着像加了，B 那边永远收不到。
--
-- 【本版新增】
--   1) send_friend_request(p_email) —— 一个函数干完「查 uid → 查重 → 插入」，
--      全程在一个事务里，不再有「查到了却插不进去」的竞态，从根上修掉
--      「A 加 B、B 收不到」。
--   2) friend_service_version() —— 只读探针，前端用它判断好友服务是否就绪。
--   3) 末尾 NOTIFY pgrst, 'reload schema' —— PostgREST 会缓存 schema，
--      建完函数不 reload 的话前端依然报 PGRST202 / 404。这一行是本次的关键。
--
-- 【兼容性】
--   · 全部不依赖 public.profiles 表：自动探测，存在就读表，不存在就读
--     auth.users.raw_user_meta_data.profile（本站存档本来就走这条）。
--   · 幂等：可重复执行，不会报错、不会丢数据。
--
-- 【用法】Supabase Dashboard → SQL Editor → New query → 整段粘贴 → Run
-- ============================================================================


-- ----------------------------------------------------------------------------
-- 1) 只读探针：前端用它判断好友服务是否已就绪
-- ----------------------------------------------------------------------------
create or replace function public.friend_service_version()
returns text
language sql
stable
security definer
set search_path = public, auth
as $$
  select 'elts-friends-v3';
$$;

comment on function public.friend_service_version() is '好友服务探针：返回版本串，前端据此判断服务端函数是否已部署';

revoke all on function public.friend_service_version() from public;
grant execute on function public.friend_service_version() to authenticated;


-- ----------------------------------------------------------------------------
-- 2) 邮箱 → UUID（保留给旧客户端 / 降级路径用）
--    只返回 id，不泄露昵称、存档等任何其它字段。
-- ----------------------------------------------------------------------------
create or replace function public.find_user_id_by_email(p_email text)
returns uuid
language sql
stable
security definer
set search_path = public, auth
as $$
  select u.id
    from auth.users u
   where lower(u.email) = lower(btrim(p_email))
   limit 1;
$$;

comment on function public.find_user_id_by_email(text)
  is '按邮箱精确查用户 id（仅返回 uuid），供加好友使用';

revoke all on function public.find_user_id_by_email(text) from public;
grant execute on function public.find_user_id_by_email(text) to authenticated;


-- ----------------------------------------------------------------------------
-- 3) 【核心】发送好友请求 —— 一个函数完成全流程（v0.12.43 新增）
--
--    返回 JSONB：
--      { state: 'sent',    row_id }  请求已发出，等对方同意
--      { state: 'mutual',  row_id }  对方此前也发过请求 → 直接互为好友
--      { state: 'already', row_id }  已经是好友了
--      { state: 'notfound' }         这个邮箱还没注册 ELTS ARENA
--      { state: 'self' }             不能加自己
--
--    为什么放在服务端做：
--      客户端分三步（查 uid → 查重 → 插入）时，任何一步失败/并发都可能出现
--      「A 以为发出去了、库里其实没有」→ B 收不到。现在一次事务搞定。
-- ----------------------------------------------------------------------------
create or replace function public.send_friend_request(p_email text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, auth
as $$
declare
  me       uuid := auth.uid();
  target   uuid;
  existing uuid;
  owner_id uuid;
  st       text;
begin
  if me is null then
    raise exception 'not authenticated';
  end if;

  -- 目标 uid：邮箱精确匹配（忽略大小写与首尾空格）
  select u.id into target
    from auth.users u
   where lower(u.email) = lower(btrim(p_email))
   limit 1;

  if target is null then
    return jsonb_build_object('state', 'notfound');
  end if;
  if target = me then
    return jsonb_build_object('state', 'self');
  end if;

  -- 查这一对我之间是否已有记录（两个方向都查）
  select f.id, f.user_id, f.status
    into existing, owner_id, st
    from public.friendships f
   where (f.user_id = me and f.friend_id = target)
      or (f.user_id = target and f.friend_id = me)
   limit 1;

  if existing is not null then
    if st = 'accepted' then
      return jsonb_build_object('state', 'already', 'row_id', existing);
    end if;
    if owner_id = me then
      -- 我已经发过了，别重复发
      return jsonb_build_object('state', 'sent', 'row_id', existing);
    end if;
    -- 对方先发给我 → 直接接受，双方立刻成为好友
    update public.friendships f
       set status = 'accepted'
     where f.id = existing;
    return jsonb_build_object('state', 'mutual', 'row_id', existing);
  end if;

  -- 全新一对 → 插入 pending
  insert into public.friendships (user_id, friend_id, status)
  values (me, target, 'pending')
  returning id into existing;

  return jsonb_build_object('state', 'sent', 'row_id', existing);
end;
$$;

comment on function public.send_friend_request(text)
  is '按邮箱发送好友请求：服务端一次事务完成查 uid / 查重 / 插入，返回 sent/mutual/already/notfound/self';

revoke all on function public.send_friend_request(text) from public;
grant execute on function public.send_friend_request(text) to authenticated;


-- ----------------------------------------------------------------------------
-- 4) 好友卡片：UUID 列表 → 昵称 / 等级 / 总击杀
--    只返回「与我存在 friendships 记录」的人（pending 或 accepted 都算），
--    所以既能看到好友，也能看到「谁请求加我」，但看不到陌生人。
-- ----------------------------------------------------------------------------
create or replace function public.friend_cards(p_ids uuid[] default null)
returns table (
  id         uuid,
  nickname   text,
  level      int,
  kills      bigint,
  updated_at timestamptz
)
language plpgsql
stable
security definer
set search_path = public, auth
as $$
declare
  has_table boolean;
begin
  select exists (
    select 1 from information_schema.tables
     where table_schema = 'public' and table_name = 'profiles'
  ) into has_table;

  if has_table then
    -- 表模式：读 public.profiles(data jsonb)
    return query execute $q$
      select p.id,
             coalesce(
               nullif(btrim(p.data ->> 'nickname'), ''),
               nullif(split_part(coalesce(p.data ->> 'email', ''), '@', 1), ''),
               '玩家'
             )::text,
             greatest(1, coalesce((p.data ->> 'level')::numeric, 1)::int),
             greatest(0, coalesce((p.data -> 'stats' ->> 'kills')::numeric, 0)::bigint),
             p.updated_at
        from public.profiles p
       where p.id <> auth.uid()
         and ($1 is null or p.id = any ($1))
         and exists (
           select 1 from public.friendships f
            where (f.user_id = auth.uid() and f.friend_id = p.id)
               or (f.friend_id = auth.uid() and f.user_id = p.id)
         )
    $q$ using p_ids;
  else
    -- 元数据模式：读 auth.users.raw_user_meta_data -> 'profile'
    return query execute $q$
      select u.id,
             coalesce(
               nullif(btrim(u.raw_user_meta_data -> 'profile' ->> 'nickname'), ''),
               nullif(split_part(coalesce(u.email, ''), '@', 1), ''),
               '玩家'
             )::text,
             greatest(1, coalesce(((u.raw_user_meta_data -> 'profile' ->> 'level')::numeric), 1)::int),
             greatest(0, coalesce(((u.raw_user_meta_data -> 'profile' -> 'stats' ->> 'kills')::numeric), 0)::bigint),
             u.updated_at
        from auth.users u
       where u.id <> auth.uid()
         and ($1 is null or u.id = any ($1))
         and exists (
           select 1 from public.friendships f
            where (f.user_id = auth.uid() and f.friend_id = u.id)
               or (f.friend_id = auth.uid() and f.user_id = u.id)
         )
    $q$ using p_ids;
  end if;
end;
$$;

comment on function public.friend_cards(uuid[])
  is '返回与当前登录用户有好友记录（pending / accepted）的玩家摘要，用于好友面板';

revoke all on function public.friend_cards(uuid[]) from public;
grant execute on function public.friend_cards(uuid[]) to authenticated;


-- ----------------------------------------------------------------------------
-- 5) 【关键】刷新 PostgREST 的 schema 缓存
--    不写这一行，建完函数前端仍然报 PGRST202 / 404（缓存没更新）。
-- ----------------------------------------------------------------------------
notify pgrst, 'reload schema';


-- ----------------------------------------------------------------------------
-- 6) 自检：下面应返回 4 行
-- ----------------------------------------------------------------------------
select p.proname as function_name,
       pg_get_function_identity_arguments(p.oid) as arguments,
       p.prosecdef as security_definer
  from pg_proc p
 where p.pronamespace = 'public'::regnamespace
   and p.proname in ('send_friend_request', 'find_user_id_by_email',
                     'friend_cards', 'friend_service_version')
 order by p.proname;
