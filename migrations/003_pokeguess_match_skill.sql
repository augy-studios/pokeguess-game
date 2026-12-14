-- PokéGuessr: skill for online matches (see 002_uwugames_matchmaking.sql).
-- Paste into the Supabase SQL editor and run. Safe to run again.
--
-- A browser's skill is the percentile (0 = lowest, 1 = best) of its best
-- leaderboard score among every name's best score, the board the game ranks
-- on by default. The browser is found through the start tickets it was given
-- (pokeguess_games.client_key), never through the name. Null when this
-- browser has nothing on the board.
create or replace function pokeguess_match_skill(p_client_key text)
returns real
language sql
stable
as $$
  with mine as (
    select max(l.score) as best
    from pokeguess_leaderboard l
    join pokeguess_games g on g.id = l.game_id
    where g.client_key = p_client_key
  )
  select case when m.best is null then null else
    ((select count(*) from pokeguess_leaderboard_best b where b.score < m.best)
      + 0.5 * (select count(*) from pokeguess_leaderboard_best b where b.score = m.best))::real
    / greatest((select count(*) from pokeguess_leaderboard_best), 1)
  end
  from mine m;
$$;

revoke all on function pokeguess_match_skill(text) from public, anon, authenticated;
grant execute on function pokeguess_match_skill(text) to service_role;
