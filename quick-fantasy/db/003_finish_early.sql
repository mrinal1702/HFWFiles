-- =============================================================================
-- Quick Fantasy — 003: finish early ("I'm done")
-- Run in the Supabase SQL Editor after 002. Safe to re-run.
--
-- Rule: a player may finish bidding once they lead NO live bids. After that they can't bid.
-- When every seated player has finished, the game locks immediately (no waiting for 20:00).
--
-- Touches ONLY schema `quick`: one new column on quick.game_seats, one new function, and
-- place_bid / _game_json replaced (same as 002 plus the "finished" checks).
-- =============================================================================

alter table quick.game_seats add column if not exists finished_at timestamptz;
comment on column quick.game_seats.finished_at is
  'When this player pressed "I''m done" (null = still bidding). All seats finished → game locks.';

-- Game summary now also reports how many players have finished.
create or replace function quick._game_json(p_game_id uuid)
returns jsonb
language sql stable
set search_path = ''
as $$
  select jsonb_build_object(
    'game_id', g.id, 'join_code', g.join_code, 'status', g.status, 'fixture_id', g.fixture_id,
    'go_at', g.go_at, 'hard_end_at', g.hard_end_at, 'locked_at', g.locked_at, 'server_now', quick._now(),
    'seats', (select count(*) from quick.game_seats s where s.game_id = g.id),
    'finished_seats', (select count(*) from quick.game_seats s where s.game_id = g.id and s.finished_at is not null),
    'max_seats', g.max_seats)
  from quick.games g where g.id = p_game_id;
$$;

-- "I'm done": only when none of your bids is still running.
create or replace function quick.finish_bidding(p_game_id uuid)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  v_uid  uuid := quick._uid();
  g      quick.games%rowtype := quick._lock_seated_game(p_game_id, v_uid);
  t      timestamptz := quick._now();
  v_live integer;
begin
  perform quick._settle(g.id);
  select * into g from quick.games where id = g.id;

  if g.status = 'lobby' then
    raise exception 'The game has not started yet.' using errcode = 'P0001';
  elsif g.status <> 'live' or t >= g.hard_end_at then
    raise exception 'Bidding is over.' using errcode = 'P0001';
  elsif t < g.go_at then
    raise exception 'Bidding opens at GO.' using errcode = 'P0001';
  end if;

  if exists (select 1 from quick.game_seats where game_id = g.id and user_id = v_uid and finished_at is not null) then
    return quick._game_json(g.id);   -- already finished: nothing to do
  end if;

  select count(*) into v_live
    from quick.game_lots where game_id = g.id and leader_user_id = v_uid and status = 'live';
  if v_live > 0 then
    raise exception 'You are still the top bidder on % player(s). You can finish once their clocks run out.', v_live
      using errcode = 'P0001';
  end if;

  update quick.game_seats set finished_at = t where game_id = g.id and user_id = v_uid;

  -- Everyone finished → nobody can bid, and nobody leads a live bid, so lock now.
  if not exists (select 1 from quick.game_seats where game_id = g.id and finished_at is null) then
    update quick.game_lots set status = 'sold', sold_at = t where game_id = g.id and status = 'live';  -- safety net; normally none
    update quick.games set status = 'locked', locked_at = t where id = g.id;
  end if;

  return quick._game_json(g.id);
end;
$$;

-- place_bid: identical to 002, plus "you've finished" check.
create or replace function quick.place_bid(p_game_id uuid, p_player_id bigint, p_amount integer)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  v_uid   uuid := quick._uid();
  g       quick.games%rowtype := quick._lock_seated_game(p_game_id, v_uid);
  t       timestamptz := quick._now();
  l       quick.game_lots%rowtype;
  v_ends  timestamptz;
  v_count integer;
  v_money integer;
begin
  perform quick._settle(g.id);
  select * into g from quick.games where id = g.id;

  if g.status = 'lobby' then
    raise exception 'The game has not started yet.' using errcode = 'P0001';
  elsif g.status <> 'live' or t >= g.hard_end_at then
    raise exception 'Bidding is over.' using errcode = 'P0001';
  elsif t < g.go_at then
    raise exception 'Bidding opens at GO.' using errcode = 'P0001';
  end if;
  if exists (select 1 from quick.game_seats where game_id = g.id and user_id = v_uid and finished_at is not null) then
    raise exception 'You have finished bidding.' using errcode = 'P0001';
  end if;
  if not exists (select 1 from quick.fixture_players where fixture_id = g.fixture_id and player_id = p_player_id) then
    raise exception 'That player is not in this match.' using errcode = 'P0002';
  end if;

  select * into l from quick.game_lots where game_id = g.id and player_id = p_player_id for update;
  if found then
    if l.status = 'sold' then
      raise exception 'That player is already sold.' using errcode = 'P0001';
    end if;
    if l.leader_user_id = v_uid then
      raise exception 'You are already the highest bidder.' using errcode = 'P0001';
    end if;
    if p_amount < l.high_bid + g.min_raise then
      raise exception 'Bid at least %.', l.high_bid + g.min_raise using errcode = 'P0001';
    end if;
  elsif p_amount < g.opening_bid then
    raise exception 'Opening bid is at least %.', g.opening_bid using errcode = 'P0001';
  end if;

  select count(*), coalesce(sum(high_bid), 0) into v_count, v_money
    from quick.game_lots where game_id = g.id and leader_user_id = v_uid;
  if v_count + 1 > g.squad_size then
    raise exception 'You can only have % players (counting ones you are leading on).', g.squad_size using errcode = 'P0001';
  end if;
  if v_money + p_amount > g.budget then
    raise exception 'Not enough budget: % left after your current bids and players.', g.budget - v_money using errcode = 'P0001';
  end if;

  v_ends := least(t + make_interval(secs => g.lot_seconds), g.hard_end_at);
  if l.player_id is null then
    insert into quick.game_lots (game_id, fixture_id, player_id, high_bid, leader_user_id, opened_by, opened_at, last_bid_at, ends_at)
    values (g.id, g.fixture_id, p_player_id, p_amount, v_uid, v_uid, t, t, v_ends);
  else
    update quick.game_lots
       set high_bid = p_amount, leader_user_id = v_uid, last_bid_at = t, ends_at = v_ends, bid_count = bid_count + 1
     where game_id = g.id and player_id = p_player_id;
  end if;
  insert into quick.game_bids (game_id, player_id, user_id, amount, created_at) values (g.id, p_player_id, v_uid, p_amount, t);

  return jsonb_build_object('player_id', p_player_id, 'high_bid', p_amount, 'leader_user_id', v_uid,
                            'ends_at', v_ends, 'server_now', t);
end;
$$;

revoke all on function quick._game_json(uuid)         from public, anon, authenticated;
revoke all on function quick.finish_bidding(uuid)     from public, anon;
revoke all on function quick.place_bid(uuid, bigint, integer) from public, anon;
grant execute on function quick.finish_bidding(uuid)  to authenticated, service_role;
grant execute on function quick.place_bid(uuid, bigint, integer) to authenticated, service_role;

-- Check (run after): finish_bidding exists and the browser can call it; new column present.
select p.proname, has_function_privilege('authenticated', p.oid, 'execute') as browser_can_call,
       exists (select 1 from information_schema.columns
               where table_schema = 'quick' and table_name = 'game_seats' and column_name = 'finished_at') as finished_at_column
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'quick' and p.proname in ('finish_bidding', 'place_bid');
