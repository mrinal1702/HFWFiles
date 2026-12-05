-- =============================================================================
-- Quick Fantasy — 002: game actions (create / join / leave / start / bid / settle / results)
-- Run in the Supabase SQL Editor after 001. Safe to re-run (create or replace).
--
-- Touches ONLY functions in schema `quick`. Reads public.profiles (display name) and nothing
-- else outside `quick`. No table changes.
--
-- Every player action is a security-definer function: the browser can only READ tables (001),
-- so every rule below is enforced in the database, not in the page.
-- All actions in one game lock that game's row first, so bids are handled strictly one at a time
-- (no races between two people bidding in the same instant, or between a bid and a clock ending).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- Internal helpers (not callable from the browser)
-- -----------------------------------------------------------------------------

-- Current time. Tests (run in the SQL Editor) may pin it with:  set quick.test_now = '<timestamp>'
-- The override is ignored for website/API calls (they arrive as the `authenticator` login).
create or replace function quick._now()
returns timestamptz
language sql stable
set search_path = ''
as $$
  select case
    when session_user <> 'authenticator' and coalesce(current_setting('quick.test_now', true), '') <> ''
      then current_setting('quick.test_now', true)::timestamptz
    else now()
  end;
$$;

create or replace function quick._uid()
returns uuid
language plpgsql stable
set search_path = ''
as $$
declare v uuid := auth.uid();
begin
  if v is null then
    raise exception 'Please log in first.' using errcode = '28000';
  end if;
  return v;
end;
$$;

-- Close every lot whose 2-minute clock has run out; lock the game at the 20-minute mark.
-- Caller must already hold the game row lock.
create or replace function quick._settle(p_game_id uuid)
returns void
language plpgsql
set search_path = ''
as $$
declare
  g quick.games%rowtype;
  t timestamptz := quick._now();
begin
  select * into g from quick.games where id = p_game_id;
  if g.status <> 'live' then
    return;
  end if;
  update quick.game_lots
     set status = 'sold', sold_at = ends_at
   where game_id = p_game_id and status = 'live' and ends_at <= t;
  if t >= g.hard_end_at then
    -- ends_at is capped at hard_end_at, so the update above already sold every remaining lot
    update quick.games set status = 'locked', locked_at = g.hard_end_at where id = p_game_id;
  end if;
end;
$$;

create or replace function quick._lock_seated_game(p_game_id uuid, p_uid uuid)
returns quick.games
language plpgsql
set search_path = ''
as $$
declare g quick.games%rowtype;
begin
  select * into g from quick.games where id = p_game_id for update;
  if not found or not exists (select 1 from quick.game_seats where game_id = p_game_id and user_id = p_uid) then
    raise exception 'Game not found.' using errcode = 'P0002';
  end if;
  return g;
end;
$$;

create or replace function quick._game_json(p_game_id uuid)
returns jsonb
language sql stable
set search_path = ''
as $$
  select jsonb_build_object(
    'game_id', g.id, 'join_code', g.join_code, 'status', g.status, 'fixture_id', g.fixture_id,
    'go_at', g.go_at, 'hard_end_at', g.hard_end_at, 'server_now', quick._now(),
    'seats', (select count(*) from quick.game_seats s where s.game_id = g.id), 'max_seats', g.max_seats)
  from quick.games g where g.id = p_game_id;
$$;

-- -----------------------------------------------------------------------------
-- Player actions (callable from the browser by logged-in users)
-- -----------------------------------------------------------------------------

-- Server clock, so every browser can line its countdowns up with the database.
create or replace function quick.server_time()
returns timestamptz
language sql stable
set search_path = ''
as $$ select quick._now(); $$;

-- Host picks a fixture → new lobby with a 6-character join code. Host takes seat 1.
create or replace function quick.create_game(p_fixture_id bigint, p_max_seats integer default 4)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  v_uid  uuid := quick._uid();
  f      quick.fixtures%rowtype;
  v_code text;
  v_id   uuid;
  v_name text;
  alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';  -- no 0/O/1/I
begin
  select * into f from quick.fixtures where id = p_fixture_id;
  if not found or not f.is_listed then
    raise exception 'That match is not available.' using errcode = 'P0002';
  end if;
  if f.status <> 'open' or quick._now() > f.kickoff_at - interval '25 minutes' then
    raise exception 'Too late — games must start at least 25 minutes before kickoff.' using errcode = 'P0001';
  end if;
  if p_max_seats not between 2 and 4 then
    raise exception 'A game has 2 to 4 players.' using errcode = '22023';
  end if;

  loop
    select string_agg(substr(alphabet, 1 + floor(random() * length(alphabet))::int, 1), '')
      into v_code from generate_series(1, 6);
    exit when not exists (select 1 from quick.games where join_code = v_code);
  end loop;

  select coalesce(nullif(trim(p.display_name), ''), 'Player 1') into v_name
    from (select 1) x left join public.profiles p on p.id = v_uid;

  insert into quick.games (fixture_id, host_user_id, join_code, max_seats)
  values (p_fixture_id, v_uid, v_code, p_max_seats)
  returning id into v_id;
  insert into quick.game_seats (game_id, user_id, seat_no, display_name) values (v_id, v_uid, 1, v_name);

  return quick._game_json(v_id);
end;
$$;

-- Claim a seat with a join code. Joining a game you're already in just returns it.
create or replace function quick.join_game(p_code text)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  v_uid  uuid := quick._uid();
  g      quick.games%rowtype;
  v_seat smallint;
  v_name text;
begin
  select * into g from quick.games where join_code = upper(trim(p_code)) for update;
  if not found or g.status = 'cancelled' then
    raise exception 'No game with that code.' using errcode = 'P0002';
  end if;
  if exists (select 1 from quick.game_seats where game_id = g.id and user_id = v_uid) then
    return quick._game_json(g.id);
  end if;
  if g.status <> 'lobby' then
    raise exception 'That game has already started.' using errcode = 'P0001';
  end if;
  select min(n) into v_seat
    from generate_series(1, g.max_seats) n
   where n not in (select seat_no from quick.game_seats where game_id = g.id);
  if v_seat is null then
    raise exception 'That game is full.' using errcode = 'P0001';
  end if;

  select coalesce(nullif(trim(p.display_name), ''), 'Player ' || v_seat) into v_name
    from (select 1) x left join public.profiles p on p.id = v_uid;
  insert into quick.game_seats (game_id, user_id, seat_no, display_name) values (g.id, v_uid, v_seat, v_name);
  return quick._game_json(g.id);
end;
$$;

-- Leave a lobby. If the host leaves, the game is cancelled for everyone.
create or replace function quick.leave_game(p_game_id uuid)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  v_uid uuid := quick._uid();
  g     quick.games%rowtype := quick._lock_seated_game(p_game_id, v_uid);
begin
  if g.status <> 'lobby' then
    raise exception 'You can only leave before the game starts.' using errcode = 'P0001';
  end if;
  if g.host_user_id = v_uid then
    update quick.games set status = 'cancelled' where id = g.id;
  else
    delete from quick.game_seats where game_id = g.id and user_id = v_uid;
  end if;
  return quick._game_json(g.id);
end;
$$;

-- Host starts: everyone sees 3-2-1-GO (go_at = now + 4s), then 20 minutes of bidding.
create or replace function quick.start_game(p_game_id uuid)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  v_uid uuid := quick._uid();
  g     quick.games%rowtype := quick._lock_seated_game(p_game_id, v_uid);
  t     timestamptz := quick._now();
  v_kickoff timestamptz;
begin
  if g.host_user_id <> v_uid then
    raise exception 'Only the host can start the game.' using errcode = '42501';
  end if;
  if g.status <> 'lobby' then
    raise exception 'This game has already started.' using errcode = 'P0001';
  end if;
  if (select count(*) from quick.game_seats where game_id = g.id) < 2 then
    raise exception 'You need at least 2 players to start.' using errcode = 'P0001';
  end if;
  select kickoff_at into v_kickoff from quick.fixtures where id = g.fixture_id;
  if t > v_kickoff - interval '25 minutes' then
    raise exception 'Too late — games must start at least 25 minutes before kickoff.' using errcode = 'P0001';
  end if;

  update quick.games
     set status = 'live',
         go_at = t + interval '4 seconds',
         hard_end_at = t + interval '4 seconds' + make_interval(secs => game_seconds)
   where id = g.id;
  return quick._game_json(g.id);
end;
$$;

-- Bid on a player (opens a new lot if nobody has bid on them yet).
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

  -- Commitment: players you lead or have won (+ this one) ≤ squad size, their bids (+ this one) ≤ budget.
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

-- Browsers call this when a clock hits 0 (or on page load); it closes anything that has expired.
create or replace function quick.settle_game(p_game_id uuid)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  v_uid uuid := quick._uid();
  g     quick.games%rowtype := quick._lock_seated_game(p_game_id, v_uid);
begin
  perform quick._settle(g.id);
  return quick._game_json(g.id);
end;
$$;

-- -----------------------------------------------------------------------------
-- Results (commissioner / upload script only, after the fixture is scored)
-- -----------------------------------------------------------------------------
-- For every game on the fixture: total = sum of the squad's scores (empty slots = 0).
-- Rank by total, then best player, 2nd best, … (int[] compares element by element).
-- Identical vectors share a rank (joint winners). Lobbies that never started are cancelled.
create or replace function quick.compute_results(p_fixture_id bigint)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  g        record;
  v_games  integer := 0;
begin
  if (select status from quick.fixtures where id = p_fixture_id) is distinct from 'scored' then
    raise exception 'Fixture % is not scored yet.', p_fixture_id using errcode = 'P0001';
  end if;

  update quick.games set status = 'cancelled' where fixture_id = p_fixture_id and status = 'lobby';

  for g in select id, squad_size from quick.games
            where fixture_id = p_fixture_id and status in ('live', 'locked', 'final')
            order by id for update loop
    perform quick._settle(g.id);
    if (select status from quick.games where id = g.id) = 'live' then
      continue;  -- still bidding (can't happen after kickoff, but never finalize a live game)
    end if;

    delete from quick.game_results where game_id = g.id;
    with sold as (
      select l.leader_user_id as uid, coalesce(fs.final_score, 0) as sc, l.high_bid as bid
        from quick.game_lots l
        left join quick.fixture_scores fs on fs.fixture_id = l.fixture_id and fs.player_id = l.player_id
       where l.game_id = g.id and l.status = 'sold'
    ), per as (
      select s.user_id,
             (select coalesce(sum(sc), 0) from sold where uid = s.user_id)::int      as total,
             (select count(*) from sold where uid = s.user_id)::smallint             as won,
             (select coalesce(sum(bid), 0) from sold where uid = s.user_id)::int     as spent
        from quick.game_seats s
       where s.game_id = g.id
    ), per2 as (
      -- every slot best → worst; empty slots count as 0
      select per.*,
             array(select z.v from (
                     select sold.sc as v from sold where sold.uid = per.user_id
                     union all
                     select 0 from generate_series(1, greatest(g.squad_size - per.won, 0))
                   ) z order by z.v desc) as vec
        from per
    )
    insert into quick.game_results (game_id, user_id, rank, total, players_won, spent, score_vector)
    select g.id, user_id, rank() over (order by total desc, vec desc), total, won, spent, vec
      from per2;

    update quick.games set status = 'final', finalized_at = quick._now() where id = g.id;
    v_games := v_games + 1;
  end loop;

  return jsonb_build_object('fixture_id', p_fixture_id, 'games_finalized', v_games);
end;
$$;

-- -----------------------------------------------------------------------------
-- Who may call what
-- -----------------------------------------------------------------------------
revoke all on function quick._now()                      from public, anon, authenticated;
revoke all on function quick._uid()                      from public, anon, authenticated;
revoke all on function quick._settle(uuid)               from public, anon, authenticated;
revoke all on function quick._lock_seated_game(uuid, uuid) from public, anon, authenticated;
revoke all on function quick._game_json(uuid)            from public, anon, authenticated;
revoke all on function quick.compute_results(bigint)     from public, anon, authenticated;

revoke all on function quick.server_time()                         from public, anon;
revoke all on function quick.create_game(bigint, integer)          from public, anon;
revoke all on function quick.join_game(text)                       from public, anon;
revoke all on function quick.leave_game(uuid)                      from public, anon;
revoke all on function quick.start_game(uuid)                      from public, anon;
revoke all on function quick.place_bid(uuid, bigint, integer)      from public, anon;
revoke all on function quick.settle_game(uuid)                     from public, anon;

grant execute on function quick.server_time()                      to authenticated, service_role;
grant execute on function quick.create_game(bigint, integer)       to authenticated, service_role;
grant execute on function quick.join_game(text)                    to authenticated, service_role;
grant execute on function quick.leave_game(uuid)                   to authenticated, service_role;
grant execute on function quick.start_game(uuid)                   to authenticated, service_role;
grant execute on function quick.place_bid(uuid, bigint, integer)   to authenticated, service_role;
grant execute on function quick.settle_game(uuid)                  to authenticated, service_role;
grant execute on function quick.compute_results(bigint)            to service_role;
-- server_time() calls _now() as the caller, so callers need it too (it exposes nothing).
grant execute on function quick._now()                             to authenticated, service_role;

-- Check (run after): the 8 public actions + 5 helpers exist.
select p.proname, p.prosecdef as security_definer,
       has_function_privilege('authenticated', p.oid, 'execute') as browser_can_call
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'quick'
order by browser_can_call desc, p.proname;
