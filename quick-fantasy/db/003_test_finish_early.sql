-- =============================================================================
-- Quick Fantasy — 003 TEST: finishing early ("I'm done"). LEAVES NOTHING BEHIND.
-- Run in the Supabase SQL Editor AFTER 003_finish_early.sql. Re-runnable.
-- Same self-cleaning approach as 002_test_game.sql: everything is rolled back at the end.
-- Expected result: every row ok = true.
-- =============================================================================

create or replace function pg_temp.qf_as(p_uid uuid, p_ts timestamptz) returns void
language plpgsql as $f$
begin
  perform set_config('request.jwt.claim.sub', p_uid::text, true);
  perform set_config('request.jwt.claims', jsonb_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
  perform set_config('quick.test_now', p_ts::text, true);
end $f$;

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
  fx   constant bigint := 999000002;
  src  constant bigint := 5795431;
  t0   timestamptz := date_trunc('second', now()) + interval '1 day';
  tt   timestamptz;
  gid  uuid;
  res  jsonb; msg text;
  p    bigint[];
  g    record;
begin
  begin
    u := array[gen_random_uuid(), gen_random_uuid(), gen_random_uuid()];
    insert into auth.users (id, email, raw_user_meta_data)
    select u[i], 'qf-test-' || i || '@example.invalid', jsonb_build_object('display_name', 'Tester ' || i)
      from generate_series(1, 3) i;
    insert into quick.fixtures (id, home_team, home_team_id, away_team, away_team_id, kickoff_at)
    values (fx, 'Test Home', 1, 'Test Away', 2, t0 + interval '3 hours');
    insert into quick.fixture_players (fixture_id, player_id, player_name, team_id, team_name, position)
    select fx, player_id, player_name, team_id, team_name, position from quick.fixture_players where fixture_id = src;
    select array_agg(player_id order by player_id) into p from quick.fixture_players where fixture_id = fx;

    perform pg_temp.qf_as(u[1], t0);
    res := quick.create_game(fx);
    gid := (res ->> 'game_id')::uuid;
    msg := pg_temp.qf_try(format('select quick.finish_bidding(%L)', gid));
    r := pg_temp.qf_add(r, 'cannot finish in the lobby', msg like '%not started%', msg);

    for i in 2..3 loop
      perform pg_temp.qf_as(u[i], t0);
      perform quick.join_game(res ->> 'join_code');
    end loop;
    perform pg_temp.qf_as(u[1], t0);
    perform quick.start_game(gid);

    perform pg_temp.qf_as(u[2], t0 + interval '2 seconds');
    msg := pg_temp.qf_try(format('select quick.finish_bidding(%L)', gid));
    r := pg_temp.qf_add(r, 'cannot finish during the 3-2-1 countdown', msg like '%opens at GO%', msg);

    tt := t0 + interval '10 seconds';
    perform pg_temp.qf_as(u[1], tt);
    perform quick.place_bid(gid, p[1], 5);
    msg := pg_temp.qf_try(format('select quick.finish_bidding(%L)', gid));
    r := pg_temp.qf_add(r, 'cannot finish while you are the top bidder on a live player', msg like '%still the top bidder on 1%', msg);

    perform pg_temp.qf_as(u[2], tt);
    res := quick.finish_bidding(gid);
    r := pg_temp.qf_add(r, 'a player with no live bids can finish; the game carries on',
           (res ->> 'finished_seats')::int = 1 and res ->> 'status' = 'live', res::text);

    msg := pg_temp.qf_try(format('select quick.finish_bidding(%L)', gid));
    r := pg_temp.qf_add(r, 'pressing finish twice is harmless', msg is null, coalesce(msg, 'ok'));

    msg := pg_temp.qf_try(format('select quick.place_bid(%L, %s, 5)', gid, p[2]));
    r := pg_temp.qf_add(r, 'after finishing you cannot bid', msg like '%finished bidding%', msg);

    perform pg_temp.qf_as(u[3], tt + interval '30 seconds');
    perform quick.place_bid(gid, p[1], 6);
    perform pg_temp.qf_as(u[1], tt + interval '31 seconds');
    msg := pg_temp.qf_try(format('select quick.finish_bidding(%L)', gid));
    r := pg_temp.qf_add(r, 'once outbid (no live leads left) you can finish', msg is null, coalesce(msg, 'ok'));

    perform pg_temp.qf_as(u[3], tt + interval '31 seconds');
    msg := pg_temp.qf_try(format('select quick.finish_bidding(%L)', gid));
    r := pg_temp.qf_add(r, 'last player still leading cannot finish yet', msg like '%still the top bidder%', msg);
    select status into g from quick.games where id = gid;
    r := pg_temp.qf_add(r, 'game keeps running while anyone is still bidding', g.status = 'live', g.status);

    -- u3's bid (made at tt+30) ends at tt+150. At tt+151 it's sold, so u3 can finish → everyone done.
    perform pg_temp.qf_as(u[3], tt + interval '151 seconds');
    res := quick.finish_bidding(gid);
    select status, locked_at, hard_end_at into g from quick.games where id = gid;
    r := pg_temp.qf_add(r, 'when the last player finishes, the game ends straight away (well before 20:00)',
           g.status = 'locked' and g.locked_at = tt + interval '151 seconds' and g.locked_at < g.hard_end_at
           and (res ->> 'finished_seats')::int = 3,
           format('status %s, locked at %s, 20-min end %s', g.status, g.locked_at, g.hard_end_at));

    r := pg_temp.qf_add(r, 'the last player''s won bid counts (sold to them)',
           exists (select 1 from quick.game_lots where game_id = gid and player_id = p[1] and status = 'sold' and leader_user_id = u[3] and high_bid = 6),
           '');

    perform pg_temp.qf_as(u[2], tt + interval '152 seconds');
    msg := pg_temp.qf_try(format('select quick.place_bid(%L, %s, 5)', gid, p[3]));
    r := pg_temp.qf_add(r, 'no bids after the game has ended early', msg like 'Bidding is over%', msg);

    insert into quick.fixture_scores (fixture_id, player_id, final_score, played)
    select fx, player_id, case when player_id = p[1] then 9 else 0 end, player_id = p[1]
      from quick.fixture_players where fixture_id = fx;
    update quick.fixtures set status = 'scored' where id = fx;
    perform quick.compute_results(fx);
    r := pg_temp.qf_add(r, 'an early-finished game gets results like any other',
           (select status from quick.games where id = gid) = 'final'
           and (select rank from quick.game_results where game_id = gid and user_id = u[3]) = 1,
           (select string_agg(format('rank%s total%s', rank, total), ', ' order by rank) from quick.game_results where game_id = gid));

    raise exception 'QF_TEST_DONE';
  exception when others then
    if sqlerrm <> 'QF_TEST_DONE' then
      r := pg_temp.qf_add(r, 'TEST CRASHED (stopped early)', false, sqlerrm);
    end if;
  end;

  insert into qf_test_results (n, ok, test, detail)
  select ord, (e ->> 'ok')::boolean, e ->> 'test', e ->> 'detail'
    from jsonb_array_elements(r) with ordinality as x(e, ord);
end $$;

select 0 as n, (select count(*) from quick.fixtures where id = 999000002) = 0
           and (select count(*) from auth.users where email like 'qf-test-%@example.invalid') = 0 as ok,
       'cleanup: no test match or test logins left in the database' as test, '' as detail
union all
select n, ok, test, detail from qf_test_results
order by n;
