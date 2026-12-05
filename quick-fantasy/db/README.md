# Quick Fantasy database (`quick` schema)

Lives in the **same Supabase project** as the main game, so it can share the login, but in its
own `quick` schema. Nothing here reads or writes the main game's `public` tables.

| File | What | Who runs it |
|------|------|-------------|
| `001_quick_schema.sql` | Schema, 8 tables, access rules, live updates | Commissioner, once, in the SQL Editor |
| `002_game_functions.sql` | Game actions: create / join / leave / start / bid / settle / results | Commissioner, SQL Editor |
| `002_test_game.sql` | Simulated 4-player game with throwaway logins; undoes itself; prints PASS/FAIL | Commissioner, SQL Editor (after 002) |
| `003_finish_early.sql` | "I'm done": finish bidding once you lead no live bids; game ends when everyone has finished | Commissioner, SQL Editor |
| `003_test_finish_early.sql` | Self-cleaning test of finishing early; prints PASS/FAIL | Commissioner, SQL Editor (after 003) |
| `ucl-fingerprint.sql` | Read-only snapshot of UCL auctions 10–13 | Agent, before + after every migration |
| `snapshots/` | Saved before/after snapshots | — |

## One-time setup (phase 2) ✅ done 23 Nov 2026
1. **Run the SQL.** Supabase dashboard → **SQL Editor** → **New query** → paste all of
   `001_quick_schema.sql` → **Run**. It creates the `quick` schema itself; there's nothing to
   create by hand. The last result table should list 8 tables with `rls_on = true`, and
   5 with `live_updates = true`.
2. **Expose the schema to the API.** Dashboard → **Project Settings → Data API** → **Exposed
   schemas** → add `quick` (keep `public` and the others as they are) → **Save**.
   Without this, the website and the upload script can't reach the tables.
3. Tell the agent. It re-runs the UCL fingerprint (must match `snapshots/…before-001.txt`) and
   uploads the test fixture:
   `node quick-fantasy/scripts/upload-fixture.mjs 5795431`

## Access model
- Anonymous visitors: no access.
- Logged-in users: **read only**. Fixtures/players/scores are readable by everyone; a game and
  its seats, lots, bids and results only by people seated in that game.
- Writes: the service role (server code + ops scripts) only. In phase 3, players act through
  security-definer game functions that enforce the rules.
- Live updates: `games`, `game_seats`, `game_lots`, `game_bids` and `game_results` are in the
  `supabase_realtime` publication. Changes are filtered by the same read rules.

## Undo (only if needed, and only before any real games exist)
```sql
-- removes ONLY Quick Fantasy objects
alter publication supabase_realtime drop table quick.games, quick.game_seats, quick.game_lots, quick.game_bids, quick.game_results;
drop schema quick cascade;
```
Then remove `quick` from Exposed schemas.
