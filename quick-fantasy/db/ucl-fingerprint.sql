-- READ-ONLY. Fingerprint of everything the active UCL auctions (10–13, GW 300+) depend on.
-- Run before and after any Quick Fantasy migration: every row must be identical.
-- (The agent runs it through the read-only Supabase MCP; it can also be pasted in the SQL Editor.)
with fp as (
  select 'Auctions 10-13' as part, count(*) as n, md5(coalesce(string_agg(t::text, '|' order by t::text), '')) as h
    from public."Auctions" t where t.id between 10 and 13
  union all select 'auction_users', count(*), md5(coalesce(string_agg(t::text, '|' order by t::text), '')) from public.auction_users t where t.auction_id between 10 and 13
  union all select 'auction_lots', count(*), md5(coalesce(string_agg(t::text, '|' order by t::text), '')) from public.auction_lots t where t.auction_id between 10 and 13
  union all select 'auction_bids', count(*), md5(coalesce(string_agg(t::text, '|' order by t::text), '')) from public.auction_bids t where t.auction_id between 10 and 13
  union all select 'auction_teams', count(*), md5(coalesce(string_agg(t::text, '|' order by t::text), '')) from public.auction_teams t where t.auction_id between 10 and 13
  union all select 'gameweek_squads', count(*), md5(coalesce(string_agg(t::text, '|' order by t::text), '')) from public.gameweek_squads t where t.auction_id between 10 and 13
  union all select 'auction_leaderboard', count(*), md5(coalesce(string_agg(t::text, '|' order by t::text), '')) from public.auction_leaderboard t where t.auction_id between 10 and 13
  union all select 'auction_score_breakdown', count(*), md5(coalesce(string_agg(t::text, '|' order by t::text), '')) from public.auction_score_breakdown t where t.auction_id between 10 and 13
  union all select 'Player_Scores GW300+', count(*), md5(coalesce(string_agg(t::text, '|' order by t::text), '')) from public."Player_Scores" t where t.game_week_id >= 300
  union all select 'profiles', count(*), md5(coalesce(string_agg(t::text, '|' order by t::text), '')) from public.profiles t
  union all select 'public tables + columns', count(*), md5(coalesce(string_agg(c.table_name || '.' || c.column_name || ':' || c.data_type, '|' order by c.table_name, c.column_name), ''))
    from information_schema.columns c where c.table_schema = 'public'
  union all select 'realtime publication (public tables)', count(*), md5(coalesce(string_agg(p.tablename, '|' order by p.tablename), ''))
    from pg_publication_tables p where p.pubname = 'supabase_realtime' and p.schemaname = 'public'
)
select part, n, h from fp order by part;
