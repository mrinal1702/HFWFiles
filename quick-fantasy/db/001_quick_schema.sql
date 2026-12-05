-- =============================================================================
-- Quick Fantasy — 001: the `quick` schema (tables, access rules, live updates)
-- Run ONCE in the Supabase SQL Editor (Dashboard → SQL Editor → New query → paste → Run).
-- Safe to re-run: every statement is "if not exists" / drop-and-recreate for policies.
--
-- Touches ONLY:
--   - schema `quick` and objects inside it (created here)
--   - references auth.users(id) for logins (read-only foreign keys)
--   - adds quick.* tables to the existing `supabase_realtime` publication (live updates)
-- It does NOT create, alter, or read any table in `public` (the main game).
--
-- Game actions (create / join / start / bid / settle / results) are NOT here — they come in
-- 002 (phase 3). Until then, logged-in users can only READ, and only service-role scripts write.
-- =============================================================================

begin;

create schema if not exists quick;
comment on schema quick is
  'Quick Fantasy (20-minute mini auction). Fully separate from the main HFW auction tables in public. See quick-fantasy/PLAN.md.';

-- -----------------------------------------------------------------------------
-- Fixtures (one real match each) — loaded by quick-fantasy/scripts/upload-fixture.mjs
-- -----------------------------------------------------------------------------
create table if not exists quick.fixtures (
  id              bigint primary key,                      -- FotMob match id
  home_team       text   not null,
  home_team_id    integer not null,                        -- FotMob team id
  away_team       text   not null,
  away_team_id    integer not null,
  kickoff_at      timestamptz not null,
  status          text   not null default 'open' check (status in ('open', 'scored')),
  is_listed       boolean not null default true,           -- false = hidden from the fixture list
  scored_at       timestamptz,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
comment on table quick.fixtures is 'Real matches available for Quick Fantasy. id = FotMob match id.';

create table if not exists quick.fixture_players (
  fixture_id   bigint  not null references quick.fixtures(id) on delete cascade,
  player_id    bigint  not null,                           -- FotMob player id; keepers = 90000000 + team id
  player_name  text    not null,
  team_id      integer not null,
  team_name    text    not null,
  position     text    not null check (position in ('Goalkeeper', 'Defender', 'Midfielder', 'Forward')),
  primary key (fixture_id, player_id)
);
comment on table quick.fixture_players is 'Biddable pool per fixture (both clubs). One "<Club> Keepers" row per club.';

create table if not exists quick.fixture_scores (
  fixture_id   bigint  not null,
  player_id    bigint  not null,
  final_score  integer not null,
  played       boolean not null,
  primary key (fixture_id, player_id),
  foreign key (fixture_id, player_id) references quick.fixture_players(fixture_id, player_id) on delete cascade
);
comment on table quick.fixture_scores is 'HFW final_score per pool player after full time (0 + played=false if they did not play).';

-- -----------------------------------------------------------------------------
-- Games
-- -----------------------------------------------------------------------------
create table if not exists quick.games (
  id              uuid primary key default gen_random_uuid(),
  fixture_id      bigint not null references quick.fixtures(id),
  host_user_id    uuid   not null references auth.users(id) on delete cascade,
  join_code       text   not null unique check (join_code ~ '^[A-Z0-9]{6}$'),
  max_seats       smallint not null default 4 check (max_seats between 2 and 4),
  status          text   not null default 'lobby'
                  check (status in ('lobby', 'live', 'locked', 'final', 'cancelled')),
  -- rules are stored per game, so changing defaults later never alters an old game
  budget          integer  not null default 100 check (budget > 0),
  squad_size      smallint not null default 5   check (squad_size > 0),
  opening_bid     integer  not null default 5   check (opening_bid > 0),
  min_raise       integer  not null default 1   check (min_raise > 0),
  lot_seconds     integer  not null default 120 check (lot_seconds > 0),
  game_seconds    integer  not null default 1200 check (game_seconds > 0),
  go_at           timestamptz,                             -- the "GO" moment (countdown ends)
  hard_end_at     timestamptz,                             -- go_at + game_seconds
  created_at      timestamptz not null default now(),
  locked_at       timestamptz,
  finalized_at    timestamptz,
  unique (id, fixture_id),                                 -- lets lots prove they belong to this game's fixture
  check (status <> 'lobby' or go_at is null),                        -- lobby: not started
  check (status in ('lobby', 'cancelled') or (go_at is not null and hard_end_at is not null)),
  check (hard_end_at is null or hard_end_at > go_at)
);
comment on table quick.games is 'One Quick Fantasy game. status: lobby → live (countdown until go_at, bidding until hard_end_at) → locked → final.';
create index if not exists games_fixture_idx on quick.games (fixture_id);
create index if not exists games_status_idx  on quick.games (status);

create table if not exists quick.game_seats (
  game_id       uuid not null references quick.games(id) on delete cascade,
  user_id       uuid not null references auth.users(id) on delete cascade,
  seat_no       smallint not null check (seat_no between 1 and 4),
  display_name  text not null,                             -- copied from public.profiles at join time
  joined_at     timestamptz not null default now(),
  primary key (game_id, user_id),
  unique (game_id, seat_no)
);
comment on table quick.game_seats is 'Managers in a game (max 4). Seat 1 = host.';
create index if not exists game_seats_user_idx on quick.game_seats (user_id);

-- One row per player that has been bid on in a game. A player's squad = lots sold to them.
create table if not exists quick.game_lots (
  game_id         uuid    not null,
  fixture_id      bigint  not null,
  player_id       bigint  not null,
  status          text    not null default 'live' check (status in ('live', 'sold')),
  high_bid        integer not null check (high_bid > 0),
  leader_user_id  uuid    not null,
  opened_by       uuid    not null,
  opened_at       timestamptz not null default now(),
  last_bid_at     timestamptz not null default now(),
  ends_at         timestamptz not null,                    -- rolling 2-min clock, capped at hard_end_at
  bid_count       integer not null default 1,
  sold_at         timestamptz,
  primary key (game_id, player_id),
  foreign key (game_id, fixture_id) references quick.games(id, fixture_id) on delete cascade,
  foreign key (fixture_id, player_id) references quick.fixture_players(fixture_id, player_id),
  foreign key (game_id, leader_user_id) references quick.game_seats(game_id, user_id),
  foreign key (game_id, opened_by) references quick.game_seats(game_id, user_id),
  check ((status = 'sold') = (sold_at is not null))
);
comment on table quick.game_lots is 'Players being bid on / won in a game. Squad = status sold, leader_user_id = owner.';
create index if not exists game_lots_live_idx   on quick.game_lots (game_id, status, ends_at);
create index if not exists game_lots_leader_idx on quick.game_lots (game_id, leader_user_id);

create table if not exists quick.game_bids (
  id          bigint generated always as identity primary key,
  game_id     uuid    not null,
  player_id   bigint  not null,
  user_id     uuid    not null,
  amount      integer not null check (amount > 0),
  created_at  timestamptz not null default now(),
  foreign key (game_id, player_id) references quick.game_lots(game_id, player_id) on delete cascade,
  foreign key (game_id, user_id) references quick.game_seats(game_id, user_id)
);
comment on table quick.game_bids is 'Append-only bid log.';
create index if not exists game_bids_game_idx on quick.game_bids (game_id, created_at);

create table if not exists quick.game_results (
  game_id       uuid     not null references quick.games(id) on delete cascade,
  user_id       uuid     not null,
  rank          smallint not null check (rank >= 1),
  total         integer  not null,
  players_won   smallint not null,
  spent         integer  not null,
  score_vector  integer[] not null,                        -- player scores best → worst (tie-break)
  computed_at   timestamptz not null default now(),
  primary key (game_id, user_id),
  foreign key (game_id, user_id) references quick.game_seats(game_id, user_id)
);
comment on table quick.game_results is 'Final standings per game. Ties broken by best player, then 2nd best, …';

-- -----------------------------------------------------------------------------
-- Access: logged-in users READ only what they may see; nobody writes directly.
-- Writes = service-role scripts now, and security-definer game functions in 002.
-- -----------------------------------------------------------------------------
-- "Am I seated in this game?" — security definer so seat policies don't recurse.
create or replace function quick.is_seated(p_game_id uuid)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (
    select 1 from quick.game_seats s
    where s.game_id = p_game_id and s.user_id = (select auth.uid())
  );
$$;

alter table quick.fixtures        enable row level security;
alter table quick.fixture_players enable row level security;
alter table quick.fixture_scores  enable row level security;
alter table quick.games           enable row level security;
alter table quick.game_seats      enable row level security;
alter table quick.game_lots       enable row level security;
alter table quick.game_bids       enable row level security;
alter table quick.game_results    enable row level security;

drop policy if exists fixtures_read on quick.fixtures;
create policy fixtures_read on quick.fixtures for select to authenticated using (true);

drop policy if exists fixture_players_read on quick.fixture_players;
create policy fixture_players_read on quick.fixture_players for select to authenticated using (true);

drop policy if exists fixture_scores_read on quick.fixture_scores;
create policy fixture_scores_read on quick.fixture_scores for select to authenticated using (true);

-- Games and everything in them: only the people seated in that game.
-- (Joining by code goes through a game function in 002, so codes are never listable.)
drop policy if exists games_read on quick.games;
create policy games_read on quick.games for select to authenticated using (quick.is_seated(id));

drop policy if exists game_seats_read on quick.game_seats;
create policy game_seats_read on quick.game_seats for select to authenticated using (quick.is_seated(game_id));

drop policy if exists game_lots_read on quick.game_lots;
create policy game_lots_read on quick.game_lots for select to authenticated using (quick.is_seated(game_id));

drop policy if exists game_bids_read on quick.game_bids;
create policy game_bids_read on quick.game_bids for select to authenticated using (quick.is_seated(game_id));

drop policy if exists game_results_read on quick.game_results;
create policy game_results_read on quick.game_results for select to authenticated using (quick.is_seated(game_id));

-- Grants: no access for anonymous visitors; read for logged-in users (rows filtered by the
-- policies above); full access for the service role (server + ops scripts).
revoke all on schema quick from public, anon;
grant usage on schema quick to authenticated, service_role;

revoke all on all tables in schema quick from public, anon, authenticated;
grant select on all tables in schema quick to authenticated;
grant all on all tables in schema quick to service_role;
grant usage, select on all sequences in schema quick to service_role;

revoke all on all functions in schema quick from public, anon;
grant execute on function quick.is_seated(uuid) to authenticated, service_role;

-- Future objects in quick: service role only; anything else is granted explicitly.
alter default privileges for role postgres in schema quick revoke all on tables from public, anon, authenticated;
alter default privileges for role postgres in schema quick grant all on tables to service_role;
alter default privileges for role postgres in schema quick revoke execute on functions from public, anon, authenticated;
alter default privileges for role postgres in schema quick grant execute on functions to service_role;

-- -----------------------------------------------------------------------------
-- Live updates (Supabase Realtime): lobby, bids, clocks. Re-run safe.
-- -----------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['games', 'game_seats', 'game_lots', 'game_bids', 'game_results'] loop
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'quick' and tablename = t
    ) then
      execute format('alter publication supabase_realtime add table quick.%I', t);
    end if;
  end loop;
end $$;

commit;

-- -----------------------------------------------------------------------------
-- Check (run after): 8 tables, all with RLS on; 5 tables in the realtime publication.
-- -----------------------------------------------------------------------------
select c.relname as table_name, c.relrowsecurity as rls_on,
       exists (select 1 from pg_publication_tables p
               where p.pubname = 'supabase_realtime' and p.schemaname = 'quick' and p.tablename = c.relname) as live_updates
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'quick' and c.relkind = 'r'
order by c.relname;
