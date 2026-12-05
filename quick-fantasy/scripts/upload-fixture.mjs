#!/usr/bin/env node
/**
 * Load a Quick Fantasy fixture folder into the `quick` schema (never touches `public`).
 *
 *   node quick-fantasy/scripts/upload-fixture.mjs <FotMob match id | fixture folder> [--dry-run]
 *
 * Reads quick-fantasy/data/fixtures/<…>/fixture.json + players.csv (+ scores.csv once scored) and:
 *   - upserts quick.fixtures (kickoff, clubs, status)
 *   - upserts quick.fixture_players; removes players no longer in the list (unless already bid on)
 *   - if scored: upserts quick.fixture_scores, marks the fixture scored, and runs
 *     quick.compute_results → every game on this match gets its final standings
 * Re-running is safe. Uses NEXT_PUBLIC_SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY from auction-app/.env.local.
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const qfRoot = path.resolve(here, "..");
const appRoot = path.resolve(qfRoot, "..", "auction-app");
const fixturesDir = path.join(qfRoot, "data", "fixtures");
// supabase-js is installed in the website folder; borrow it from there.
const { createClient } = createRequire(path.join(appRoot, "package.json"))("@supabase/supabase-js");

function loadEnvLocal() {
  const envPath = path.join(appRoot, ".env.local");
  if (!fs.existsSync(envPath)) return;
  for (const raw of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const i = line.indexOf("=");
    if (i === -1) continue;
    const k = line.slice(0, i).trim();
    if (!process.env[k]) process.env[k] = line.slice(i + 1).trim();
  }
}

function parseCsv(text) {
  const rows = [];
  let row = [], cur = "", q = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cur += '"'; i += 1; }
      else if (ch === '"') q = false;
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") { row.push(cur); cur = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(cur); cur = "";
      if (row.some((c) => c !== "")) rows.push(row);
      row = [];
    } else cur += ch;
  }
  row.push(cur);
  if (row.some((c) => c !== "")) rows.push(row);
  const [header, ...body] = rows;
  const cols = header.map((h) => h.replace(/^﻿/, "").trim());
  return body.map((r) => Object.fromEntries(cols.map((c, j) => [c, (r[j] ?? "").trim()])));
}

function findFixture(ref) {
  if (fs.existsSync(path.join(ref, "fixture.json"))) return path.resolve(ref);
  if (/^\d+$/.test(ref) && fs.existsSync(fixturesDir)) {
    const hits = fs.readdirSync(fixturesDir).filter((d) => d.endsWith(`_${ref}`));
    if (hits.length === 1) return path.join(fixturesDir, hits[0]);
    if (hits.length > 1) throw new Error(`Several fixture folders for ${ref}: ${hits.join(", ")}`);
  }
  throw new Error(`Fixture not found: ${ref}`);
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  // --players-only: upload the match + player list as OPEN (no scores), even if the folder is scored.
  // Used for test fixtures: play first, then re-run without the flag to publish scores + results.
  const playersOnly = args.includes("--players-only");
  const ref = args.find((a) => !a.startsWith("--"));
  if (!ref) throw new Error("Usage: node quick-fantasy/scripts/upload-fixture.mjs <match id | folder> [--dry-run]");

  const folder = findFixture(ref);
  const meta = JSON.parse(fs.readFileSync(path.join(folder, "fixture.json"), "utf8"));
  const matchId = Number(meta.fotmob_match_id);
  const players = parseCsv(fs.readFileSync(path.join(folder, "players.csv"), "utf8")).map((p) => ({
    fixture_id: matchId,
    player_id: Number(p.player_id),
    player_name: p.player_name,
    team_id: Number(p.team_id),
    team_name: p.team_name,
    position: p.position,
  }));
  const scored = !playersOnly && meta.status === "scored" && fs.existsSync(path.join(folder, "scores.csv"));
  const scores = scored
    ? parseCsv(fs.readFileSync(path.join(folder, "scores.csv"), "utf8")).map((s) => ({
        fixture_id: matchId,
        player_id: Number(s.player_id),
        final_score: Number(s.final_score),
        played: s.played === "true",
      }))
    : [];

  if (!Number.isFinite(matchId) || matchId <= 0) throw new Error("fixture.json has no valid fotmob_match_id");
  if (players.some((p) => !Number.isFinite(p.player_id) || !Number.isFinite(p.team_id))) throw new Error("Non-numeric id in players.csv");
  const poolIds = new Set(players.map((p) => p.player_id));
  if (poolIds.size !== players.length) throw new Error("Duplicate player_id in players.csv");
  const stray = scores.filter((s) => !poolIds.has(s.player_id));
  if (stray.length) throw new Error(`scores.csv has ${stray.length} players not in players.csv`);

  const fixture = {
    id: matchId,
    home_team: meta.home_team,
    home_team_id: meta.home_team_id,
    away_team: meta.away_team,
    away_team_id: meta.away_team_id,
    kickoff_at: meta.kickoff_utc,
    status: scored ? "scored" : "open",
    scored_at: scored ? meta.scored_at : null,
    updated_at: new Date().toISOString(),
  };

  console.log(`${path.basename(folder)}: ${meta.home_team} v ${meta.away_team}, kickoff ${meta.kickoff_utc}`);
  console.log(`  ${players.length} players${scored ? `, ${scores.length} scores (${scores.filter((s) => s.played).length} played)` : ", not scored yet"}`);
  if (dryRun) { console.log("Dry run — nothing written."); return; }

  loadEnvLocal();
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing (auction-app/.env.local)");
  const db = createClient(url, key, { auth: { persistSession: false }, db: { schema: "quick" } });

  const check = (res, what) => {
    if (res.error) {
      const hint = /schema must be one of|Invalid schema/i.test(res.error.message)
        ? " — is `quick` added under Supabase → Project Settings → Data API → Exposed schemas?" : "";
      throw new Error(`${what}: ${res.error.message}${hint}`);
    }
    return res.data;
  };

  check(await db.from("fixtures").upsert(fixture, { onConflict: "id" }), "upsert fixture");
  check(await db.from("fixture_players").upsert(players, { onConflict: "fixture_id,player_id" }), "upsert players");

  // Drop players that were removed from the list, unless someone already bid on them.
  const existing = check(await db.from("fixture_players").select("player_id").eq("fixture_id", matchId), "read players");
  const removed = existing.map((r) => Number(r.player_id)).filter((id) => !poolIds.has(id));
  if (removed.length) {
    const used = new Set(check(await db.from("game_lots").select("player_id").eq("fixture_id", matchId).in("player_id", removed), "read lots")
      .map((r) => Number(r.player_id)));
    const drop = removed.filter((id) => !used.has(id));
    if (drop.length) check(await db.from("fixture_players").delete().eq("fixture_id", matchId).in("player_id", drop), "remove players");
    console.log(`  removed ${drop.length} players no longer in the list${used.size ? `; kept ${used.size} already bid on` : ""}`);
  }

  if (scored) check(await db.from("fixture_scores").upsert(scores, { onConflict: "fixture_id,player_id" }), "upsert scores");

  const [{ count: pCount }, { count: sCount }] = await Promise.all([
    db.from("fixture_players").select("*", { count: "exact", head: true }).eq("fixture_id", matchId),
    db.from("fixture_scores").select("*", { count: "exact", head: true }).eq("fixture_id", matchId),
  ]);
  console.log(`Uploaded → quick.fixtures ${matchId}: ${pCount} players, ${sCount} scores in the database.`);

  // Scored → work out the winner of every game on this match (re-running is safe).
  if (scored) {
    const res = await db.rpc("compute_results", { p_fixture_id: matchId });
    if (res.error) {
      if (/compute_results/.test(res.error.message) && /find|exist/i.test(res.error.message)) {
        console.log("  (results not computed: run db/002_game_functions.sql first)");
      } else {
        throw new Error(`compute results: ${res.error.message}`);
      }
    } else {
      console.log(`  results: ${res.data.games_finalized} game(s) finalized on this match.`);
    }
  }
}

main().catch((e) => { console.error(e.message || e); process.exit(1); });
