"""
Fetch current club squads from FotMob into a Quick Fantasy player list (CSV). Writes ONLY under
quick-fantasy/data/squads/ — never into Player_List/, competitions/ or auction-app/.

  python quick-fantasy/scoring/fetch_squads.py \
      https://www.fotmob.com/en-GB/teams/8455/squad/chelsea \
      https://www.fotmob.com/en-GB/teams/8650/squad/liverpool

Reuses the scraping helpers in ../scoring-engine/fetch_fotmob_squads.py (squad page + each
player's profile for display name and primary position) and the main game's position map
(build_master_player_csv.map_position_to_role), but not their main() functions, which write
elsewhere. Output: data/squads/<YYYY-MM-DD>/<Club>.csv with columns
player_id, player_name, team_id, team_name, position — ready for build_fixture.py --players.
"""
from __future__ import annotations

import argparse
import csv
import re
import sys
import time
from datetime import date

from qf_common import ENGINE, QF_ROOT, ensure_inside_qf

sys.path.insert(0, str(ENGINE))
from fetch_fotmob_squads import enrich_players_with_profiles, fetch_html, parse_squad_table_rows  # noqa: E402
from build_master_player_csv import map_position_to_role  # noqa: E402


def parse_team_url(url: str) -> tuple[int, str]:
    m = re.search(r"/teams/(\d+)/squad/([a-z0-9-]+)", url)
    if not m:
        raise SystemExit(f"Not a FotMob squad URL: {url}")
    return int(m.group(1)), m.group(2)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("urls", nargs="+", help="FotMob squad page URLs")
    ap.add_argument("--name", action="append", default=[],
                    help="club name override, in URL order (default: from the URL slug, e.g. 'manchester-united' → 'Manchester United')")
    args = ap.parse_args()

    out_dir = ensure_inside_qf(QF_ROOT / "data" / "squads" / date.today().isoformat())
    out_dir.mkdir(parents=True, exist_ok=True)

    for i, url in enumerate(args.urls):
        team_id, slug = parse_team_url(url)
        team_name = args.name[i] if i < len(args.name) else " ".join(w.capitalize() for w in slug.split("-"))
        print(f"{team_name} ({team_id}): {url}")
        rows = parse_squad_table_rows(fetch_html(url))
        print(f"  {len(rows)} players on the squad page; fetching each profile (name + position)…")
        players = enrich_players_with_profiles(rows, pause_between_players_s=0.5)

        kept, dropped = [], []
        for p in players:
            raw = str(p.get("position") or "").strip()
            role = None if raw == "Coach" else map_position_to_role(raw)
            if role is None:
                dropped.append(f"{p['player_name']} ({raw or 'no position'})")
                continue
            kept.append({"player_id": p["player_id"], "player_name": p["player_name"],
                         "team_id": team_id, "team_name": team_name, "position": role})

        safe = re.sub(r"[^A-Za-z0-9]+", "_", team_name).strip("_")
        out = out_dir / f"{safe}.csv"
        with out.open("w", encoding="utf-8", newline="") as fh:
            w = csv.DictWriter(fh, fieldnames=["player_id", "player_name", "team_id", "team_name", "position"])
            w.writeheader()
            w.writerows(sorted(kept, key=lambda r: (r["position"], r["player_name"])))
        counts = {pos: sum(1 for r in kept if r["position"] == pos) for pos in ("Goalkeeper", "Defender", "Midfielder", "Forward")}
        print(f"  saved {len(kept)} players → {out}  {counts}")
        if dropped:
            print(f"  left out (coach / unknown position): {', '.join(dropped)}")
        if i < len(args.urls) - 1:
            time.sleep(1.5)


if __name__ == "__main__":
    main()
