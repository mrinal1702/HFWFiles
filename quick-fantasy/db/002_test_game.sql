-- =============================================================================
-- Quick Fantasy — 002 TEST: a full simulated 4-player game. LEAVES NOTHING BEHIND.
-- Run in the Supabase SQL Editor AFTER 002_game_functions.sql. Re-runnable.
--
-- How it stays clean: everything happens inside one block that is deliberately undone at the
-- end (the "QF_TEST_DONE" error is caught). The 5 throwaway logins, test match, game, bids and
-- results are all rolled back — they never become visible to anyone, and live updates never
-- fire (rolled-back changes are not broadcast). Only the PASS/FAIL list below survives.
--
-- Expected result: every row ok = true.
-- =============================================================================

create or replace function pg_temp.qf_as(p_uid uuid, p_ts timestamptz) returns void
language plpgsql as $f$
begin
  perform set_config('request.jwt.claim.sub', p_uid::text, true);
  perform set_config('request.jwt.claims', jsonb_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
  perform set_config('quick.test_now', p_ts::text, true);
end $f$;

-- Run a statement; return null if it worked, or the error message if it failed (its changes undone).
create or replace function pg_temp.qf_try(p_sql text) returns text
language plpgsql as $f$
begin
  execute p_sql;
  return null;
exception when others then
  return sqlerrm;
end $f$;

create or replace function pg_temp.qf_add(r jsonb, p_test text, p_ok boolean, p_detail text) returns jsonb
language sql as $f$
  select r || jsonb_build_array(jsonb_build_object('test', p_test, 'ok', coalesce(p_ok, false), 'detail', coalesce(p_detail, '')));
$f$;

drop table if exists pg_temp.qf_test_results;
create temp table qf_test_results (n int, ok boolean, test text, detail text);

do $$
declare
  r    jsonb := '[]';
  u    uuid[];
  fx   constant bigint := 999000001;           -- throwaway test fixture id
  src  constant bigint := 5795431;             -- player list copied from the practice match
  t0   timestamptz := date_trunc('second', now()) + interval '1 day';
  tt   timestamptz;                            -- "T": first bidding moment, t0 + 10s
  hard timestamptz;
  gid  uuid; gid2 uuid;
  res  jsonb; msg text;
  p    bigint[];
  n    bigint;
  l    record;
  rk   record;
begin
  begin
    -- ---------------- setup: 5 throwaway logins + a test fixture 3 hours after t0 ----------------
    u := array[gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid()];
    insert into auth.users (id, email, raw_user_meta_data)
    select u[i], 'qf-test-' || i || '@example.invalid', jsonb_build_object('display_name', 'Tester ' || i)
      from generate_series(1, 5) i;
    insert into quick.fixtures (id, home_team, home_team_id, away_team, away_team_id, kickoff_at)
    values (fx, 'Test Home', 1, 'Test Away', 2, t0 + interval '3 hours');
    insert into quick.fixture_players (fixture_id, player_id, player_name, team_id, team_name, position)
    select fx, player_id, player_name, team_id, team_name, position from quick.fixture_players where fixture_id = src;
    select array_agg(player_id order by player_id) into p from quick.fixture_players where fixture_id = fx;
    r := pg_temp.qf_add(r, 'setup: test fixture has the practice match''s 56 players', array_length(p, 1) = 56, array_length(p, 1)::text);

    -- ---------------- lobby ----------------
    perform pg_temp.qf_as(u[1], t0);
    res := quick.create_game(fx);
    gid := (res ->> 'game_id')::uuid;
    r := pg_temp.qf_add(r, 'create game → lobby with a 6-char code, host in seat 1',
           res ->> 'status' = 'lobby' and (res ->> 'join_code') ~ '^[A-Z2-9]{6}$' and (res ->> 'seats')::int = 1, res::text);

    msg := pg_temp.qf_try(format('select quick.create_game(%s)', src));
    r := pg_temp.qf_add(r, 'cannot create a game for a match that already kicked off', msg like 'Too late%', msg);

    perform pg_temp.qf_as(u[5], t0);
    gid2 := (quick.create_game(fx) ->> 'game_id')::uuid;   -- second game on the same match, never started

    perform pg_temp.qf_as(u[1], t0);
    msg := pg_temp.qf_try(format('select quick.start_game(%L)', gid));
    r := pg_temp.qf_add(r, 'host cannot start alone (needs 2+ players)', msg like '%at least 2 players%', msg);

    for i in 2..4 loop
      perform pg_temp.qf_as(u[i], t0);
      perform quick.join_game(lower(res ->> 'join_code'));   -- lower case on purpose
    end loop;
    perform pg_temp.qf_as(u[2], t0);
    perform quick.join_game(res ->> 'join_code');           -- joining twice is harmless
    select count(*) into n from quick.game_seats where game_id = gid;
    r := pg_temp.qf_add(r, '3 friends join with the code (any case); re-joining does not add a seat', n = 4, n || ' seats');

    perform pg_temp.qf_as(u[5], t0);
    msg := pg_temp.qf_try(format('select quick.join_game(%L)', res ->> 'join_code'));
    r := pg_temp.qf_add(r, '5th player is refused (game full)', msg like '%full%', msg);

    perform pg_temp.qf_as(u[2], t0);
    msg := pg_temp.qf_try(format('select quick.join_game(%L)', (select join_code from quick.games where id = gid2)));
    msg := coalesce(msg, pg_temp.qf_try(format('select quick.leave_game(%L)', gid2)));
    select count(*) into n from quick.game_seats where game_id = gid2;
    r := pg_temp.qf_add(r, 'a player can join and then leave a lobby', msg is null and n = 1, coalesce(msg, n || ' seat(s) left'));

    msg := pg_temp.qf_try(format('select quick.start_game(%L)', gid));
    r := pg_temp.qf_add(r, 'only the host can start', msg like 'Only the host%', msg);

    msg := pg_temp.qf_try(format('select quick.place_bid(%L, %s, 5)', gid, p[1]));
    r := pg_temp.qf_add(r, 'no bids in the lobby', msg like '%not started%', msg);

    -- ---------------- start: GO at t0+4s, hard end at t0+4s+20min ----------------
    perform pg_temp.qf_as(u[1], t0);
    res := quick.start_game(gid);
    hard := (res ->> 'hard_end_at')::timestamptz;
    r := pg_temp.qf_add(r, 'host starts: GO in 4 seconds, bidding ends 20 minutes after GO',
           res ->> 'status' = 'live' and (res ->> 'go_at')::timestamptz = t0 + interval '4 seconds'
           and hard = t0 + interval '1204 seconds', res::text);

    perform pg_temp.qf_as(u[2], t0 + interval '2 seconds');
    msg := pg_temp.qf_try(format('select quick.place_bid(%L, %s, 5)', gid, p[1]));
    r := pg_temp.qf_add(r, 'no bids during the 3-2-1 countdown', msg like '%opens at GO%', msg);

    -- ---------------- bidding ----------------
    tt := t0 + interval '10 seconds';
    perform pg_temp.qf_as(u[1], tt);
    msg := pg_temp.qf_try(format('select quick.place_bid(%L, %s, 4)', gid, p[1]));
    r := pg_temp.qf_add(r, 'opening bid below 5 is refused', msg like '%at least 5%', msg);

    res := quick.place_bid(gid, p[1], 5);
    r := pg_temp.qf_add(r, 'opening bid of 5 works; player clock = 2:00',
           (res ->> 'ends_at')::timestamptz = tt + interval '120 seconds', res::text);

    perform pg_temp.qf_as(u[2], tt);
    msg := pg_temp.qf_try(format('select quick.place_bid(%L, %s, 5)', gid, p[1]));
    r := pg_temp.qf_add(r, 'raise must be at least +1', msg like '%at least 6%', msg);

    perform pg_temp.qf_as(u[1], tt);
    msg := pg_temp.qf_try(format('select quick.place_bid(%L, %s, 6)', gid, p[1]));
    r := pg_temp.qf_add(r, 'cannot outbid yourself', msg like '%already the highest%', msg);

    perform pg_temp.qf_as(u[2], tt + interval '60 seconds');
    res := quick.place_bid(gid, p[1], 6);
    r := pg_temp.qf_add(r, 'a new bid resets that player''s clock to 2:00',
           (res ->> 'ends_at')::timestamptz = tt + interval '180 seconds', res::text);

    perform pg_temp.qf_as(u[3], tt + interval '60 seconds');
    perform quick.place_bid(gid, p[2], 96);
    msg := pg_temp.qf_try(format('select quick.place_bid(%L, %s, 5)', gid, p[3]));
    r := pg_temp.qf_add(r, 'budget: bids you lead on count against your 100', msg like 'Not enough budget: 4 left%', msg);

    perform pg_temp.qf_as(u[4], tt + interval '60 seconds');
    for i in 3..7 loop
      perform quick.place_bid(gid, p[i], 5);
    end loop;
    msg := pg_temp.qf_try(format('select quick.place_bid(%L, %s, 5)', gid, p[8]));
    r := pg_temp.qf_add(r, 'squad: max 5 players including ones you lead on', msg like '%only have 5 players%', msg);

    perform pg_temp.qf_as(u[2], tt + interval '60 seconds');
    msg := pg_temp.qf_try(format('select quick.place_bid(%L, %s, 97)', gid, p[2]));
    r := pg_temp.qf_add(r, 'budget: 6 already committed + 97 > 100 is refused', msg like 'Not enough budget%', msg);

    perform pg_temp.qf_as(u[1], tt + interval '60 seconds');
    msg := pg_temp.qf_try(format('select quick.place_bid(%L, %s, 97)', gid, p[2]));
    perform pg_temp.qf_as(u[3], tt + interval '60 seconds');
    msg := coalesce(msg, pg_temp.qf_try(format('select quick.place_bid(%L, %s, 5)', gid, p[9])));
    r := pg_temp.qf_add(r, 'being outbid frees your budget straight away', msg is null, coalesce(msg, 'ok'));

    msg := pg_temp.qf_try(format('select quick.place_bid(%L, %s, 5)', gid, 123456789));
    r := pg_temp.qf_add(r, 'cannot bid on someone outside this match', msg like '%not in this match%', msg);

    -- ---------------- clocks run out ----------------
    perform pg_temp.qf_as(u[1], tt + interval '181 seconds');
    perform quick.settle_game(gid);
    select * into l from quick.game_lots where game_id = gid and player_id = p[1];
    r := pg_temp.qf_add(r, 'clock hits 0 → player sold to the top bidder at the moment the clock ended',
           l.status = 'sold' and l.leader_user_id = u[2] and l.high_bid = 6 and l.sold_at = tt + interval '180 seconds',
           format('%s to seat of %s for %s at %s', l.status, l.leader_user_id, l.high_bid, l.sold_at));

    msg := pg_temp.qf_try(format('select quick.place_bid(%L, %s, 7)', gid, p[1]));
    r := pg_temp.qf_add(r, 'no bids on a sold player', msg like '%already sold%', msg);

    perform pg_temp.qf_as(u[2], hard - interval '30 seconds');
    res := quick.place_bid(gid, p[10], 5);
    r := pg_temp.qf_add(r, 'late bid: player clock is capped at the 20-minute end', (res ->> 'ends_at')::timestamptz = hard, res::text);
    perform pg_temp.qf_as(u[3], hard - interval '30 seconds');
    perform quick.place_bid(gid, p[11], 5);

    perform pg_temp.qf_as(u[1], hard + interval '1 second');
    msg := pg_temp.qf_try(format('select quick.place_bid(%L, %s, 5)', gid, p[12]));
    r := pg_temp.qf_add(r, 'no bids after the 20 minutes', msg like 'Bidding is over%', msg);

    perform quick.settle_game(gid);
    select count(*) filter (where status = 'live') as live_lots, count(*) as lots into l from quick.game_lots where game_id = gid;
    r := pg_temp.qf_add(r, 'at 20:00 the game locks and every open player goes to the top bidder',
           (select status from quick.games where id = gid) = 'locked' and l.live_lots = 0 and l.lots = 10,
           format('%s lots, %s still live', l.lots, l.live_lots));

    -- ---------------- who can see what (row-level security) ----------------
    perform pg_temp.qf_as(u[5], hard + interval '2 seconds');
    execute 'set local role authenticated';
    select count(*) into n from quick.games where id = gid;
    msg := n::text;
    select count(*) into n from quick.game_lots where game_id = gid;
    msg := msg || '/' || n;
    select count(*) into n from quick.fixture_players where fixture_id = fx;
    execute 'reset role';
    r := pg_temp.qf_add(r, 'a non-player sees no games/lots of that game, but can see the match''s players',
           msg = '0/0' and n = 56, 'games/lots seen: ' || msg || '; players seen: ' || n);

    perform pg_temp.qf_as(u[2], hard + interval '2 seconds');
    execute 'set local role authenticated';
    select count(*) into n from quick.game_lots where game_id = gid;
    begin
      execute format('update quick.game_lots set high_bid = 1 where game_id = %L', gid);
      msg := null;
    exception when others then
      msg := sqlerrm;
    end;
    execute 'reset role';
    r := pg_temp.qf_add(r, 'a player sees their game, but cannot change anything directly',
           n = 10 and msg like '%permission denied%', n || ' lots seen; direct update: ' || coalesce(msg, 'ALLOWED'));

    -- ---------------- results + tie-break ----------------
    msg := pg_temp.qf_try(format('select quick.compute_results(%s)', fx));
    r := pg_temp.qf_add(r, 'no results before the match is scored', msg like '%not scored yet%', msg);

    -- Squads: u1 [p2]; u2 [p1, p10]; u3 [p9, p11]; u4 [p3..p7]
    insert into quick.fixture_scores (fixture_id, player_id, final_score, played)
    select fx, player_id, 0, false from quick.fixture_players where fixture_id = fx;
    update quick.fixture_scores set final_score = 10, played = true where fixture_id = fx and player_id in (p[2], p[3]);
    update quick.fixture_scores set final_score = 6,  played = true where fixture_id = fx and player_id = p[1];
    update quick.fixture_scores set final_score = 4,  played = true where fixture_id = fx and player_id = p[10];
    update quick.fixture_scores set final_score = 5,  played = true where fixture_id = fx and player_id in (p[9], p[11]);
    update quick.fixtures set status = 'scored' where id = fx;
    res := quick.compute_results(fx);

    select string_agg(format('%s:rank%s/total%s/%s', s.seat_no, gr.rank, gr.total, gr.score_vector), ' ' order by s.seat_no) as txt,
           bool_and(case s.seat_no when 1 then gr.rank = 1 when 4 then gr.rank = 1 when 2 then gr.rank = 3 when 3 then gr.rank = 4 end) as ranks_ok,
           bool_and(gr.total = 10) as totals_ok
      into rk
      from quick.game_results gr join quick.game_seats s using (game_id, user_id) where gr.game_id = gid;
    r := pg_temp.qf_add(r, 'all on 10 points: tie-break by best player, then 2nd best… [10]=[10] joint 1st, [6,4] 3rd, [5,5] 4th',
           rk.ranks_ok and rk.totals_ok, rk.txt);

    select gr.spent, gr.players_won into l from quick.game_results gr where gr.game_id = gid and gr.user_id = u[1];
    r := pg_temp.qf_add(r, 'results record players won and budget spent', l.spent = 97 and l.players_won = 1, l::text);

    r := pg_temp.qf_add(r, 'game marked final; the never-started lobby on the same match is cancelled',
           (select status from quick.games where id = gid) = 'final' and (select status from quick.games where id = gid2) = 'cancelled'
           and (res ->> 'games_finalized')::int = 1, res::text);

    raise exception 'QF_TEST_DONE';   -- undo everything above
  exception when others then
    if sqlerrm <> 'QF_TEST_DONE' then
      r := pg_temp.qf_add(r, 'TEST CRASHED (stopped early)', false, sqlerrm);
    end if;
  end;

  insert into qf_test_results (n, ok, test, detail)
  select ord, (e ->> 'ok')::boolean, e ->> 'test', e ->> 'detail'
    from jsonb_array_elements(r) with ordinality as x(e, ord);
end $$;

-- Proof nothing was left behind (both should be 0):
select 0 as n, (select count(*) from quick.fixtures where id = 999000001) = 0
           and (select count(*) from auth.users where email like 'qf-test-%@example.invalid') = 0 as ok,
       'cleanup: no test match or test logins left in the database' as test, '' as detail
union all
select n, ok, test, detail from qf_test_results
order by n;
