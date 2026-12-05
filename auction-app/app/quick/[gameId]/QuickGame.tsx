"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";

import { InfoTip } from "@/app/_components/InfoTip";
import {
  formatKickoff,
  measureClockOffset,
  qdb,
  rpc,
  sb,
  type QuickBid,
  type QuickFixture,
  type QuickGame as QuickGameRow,
  type QuickLot,
  type QuickPoolPlayer,
  type QuickResult,
  type QuickScore,
  type QuickSeat,
} from "@/lib/quick/client";

import { AuctionRoom } from "./AuctionRoom";
import { GameSquads } from "./GameSquads";
import type { GameData } from "./types";

const REALTIME_TABLES = ["games", "game_seats", "game_lots", "game_bids", "game_results"] as const;

/** Loads one game and keeps it live: Realtime pushes + a slow safety poll + settling expired clocks. */
function useQuickGame(gameId: string) {
  const [data, setData] = useState<GameData | null>(null);
  const [missing, setMissing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [offset, setOffset] = useState(0);
  const [live, setLive] = useState(false); // Realtime connected
  const seq = useRef(0);
  const statics = useRef<{ fixture: QuickFixture; pool: QuickPoolPlayer[] } | null>(null);
  const reloadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(async () => {
    const mySeq = ++seq.current;
    const db = qdb();
    const [g, s, l, b, r] = await Promise.all([
      db.from("games").select("*").eq("id", gameId).maybeSingle(),
      db.from("game_seats").select("user_id, seat_no, display_name, joined_at, finished_at").eq("game_id", gameId).order("seat_no"),
      db.from("game_lots").select("player_id, status, high_bid, leader_user_id, opened_at, last_bid_at, ends_at, bid_count, sold_at").eq("game_id", gameId),
      db.from("game_bids").select("id, player_id, user_id, amount, created_at").eq("game_id", gameId).order("id", { ascending: false }).limit(1000),
      db.from("game_results").select("user_id, rank, total, players_won, spent, score_vector").eq("game_id", gameId).order("rank"),
    ]);
    if (mySeq !== seq.current) return;
    const err = g.error ?? s.error ?? l.error ?? b.error ?? r.error;
    if (err) {
      setLoadError(err.message);
      return;
    }
    if (!g.data) {
      setMissing(true);
      return;
    }
    const game = g.data as QuickGameRow;
    if (!statics.current) {
      const [f, p] = await Promise.all([
        db.from("fixtures").select("id, home_team, away_team, kickoff_at, status").eq("id", game.fixture_id).single(),
        db.from("fixture_players").select("player_id, player_name, team_id, team_name, position").eq("fixture_id", game.fixture_id),
      ]);
      if (f.error || p.error) {
        setLoadError((f.error ?? p.error)!.message);
        return;
      }
      statics.current = { fixture: f.data as QuickFixture, pool: p.data as QuickPoolPlayer[] };
    }
    let scores: QuickScore[] = [];
    if (game.status === "final") {
      const sc = await db.from("fixture_scores").select("player_id, final_score, played").eq("fixture_id", game.fixture_id);
      scores = (sc.data ?? []) as QuickScore[];
    }
    if (mySeq !== seq.current) return;
    setLoadError(null);
    setData({
      game,
      fixture: statics.current.fixture,
      pool: statics.current.pool,
      seats: s.data as QuickSeat[],
      lots: l.data as QuickLot[],
      bids: b.data as QuickBid[],
      results: r.data as QuickResult[],
      scores,
    });
  }, [gameId]);

  /** Coalesce bursts of Realtime events into one reload. */
  const reloadSoon = useCallback(() => {
    if (reloadTimer.current) return;
    reloadTimer.current = setTimeout(() => {
      reloadTimer.current = null;
      void load();
    }, 120);
  }, [load]);

  useEffect(() => {
    // Initial fetch; state is only set after the network round-trip.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
    void measureClockOffset().then(setOffset);
  }, [load]);

  // Realtime: any change to this game's rows → reload (row-level security limits events to seated players).
  useEffect(() => {
    const client = sb();
    let channel = client.channel(`quick-game-${gameId}`);
    for (const table of REALTIME_TABLES) {
      channel = channel.on(
        "postgres_changes",
        { event: "*", schema: "quick", table, filter: table === "games" ? `id=eq.${gameId}` : `game_id=eq.${gameId}` },
        reloadSoon,
      );
    }
    channel.subscribe((status) => setLive(status === "SUBSCRIBED"));
    return () => {
      void client.removeChannel(channel);
    };
  }, [gameId, reloadSoon]);

  // Safety poll (fast if Realtime is down while bidding) + reload when the tab comes back.
  const status = data?.game.status;
  useEffect(() => {
    const active = status === "lobby" || status === "live";
    const ms = active ? (live ? 15000 : 3000) : 60000;
    const id = setInterval(() => void load(), ms);
    const onVis = () => {
      if (document.visibilityState === "visible") void load();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [status, live, load]);

  return { data, missing, loadError, offset, live, load };
}

/** Database-aligned clock that ticks 4× a second. */
function useNow(offset: number) {
  const [now, setNow] = useState(() => Date.now() + offset);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now() + offset), 250);
    return () => clearInterval(id);
  }, [offset]);
  return now;
}

export function QuickGame({ gameId, userId }: { gameId: string; userId: string }) {
  const { data, missing, loadError, offset, live, load } = useQuickGame(gameId);
  const now = useNow(offset);
  const lastSettle = useRef(0);

  // When a player's clock (or the 20-minute clock) runs out, ask the database to close it.
  useEffect(() => {
    if (!data || data.game.status !== "live" || !data.game.go_at || !data.game.hard_end_at) return;
    if (now < new Date(data.game.go_at).getTime()) return;
    const due =
      now >= new Date(data.game.hard_end_at).getTime() ||
      data.lots.some((l) => l.status === "live" && new Date(l.ends_at).getTime() <= now);
    if (!due || now - lastSettle.current < 1500) return;
    lastSettle.current = now;
    void rpc("settle_game", { p_game_id: gameId })
      .then(() => load())
      .catch(() => undefined);
  }, [now, data, gameId, load]);

  if (missing) {
    return (
      <div className="mt-8 rounded-2xl border border-slate-200 bg-white p-6 text-center shadow-sm">
        <p className="font-semibold text-slate-900">Game not found</p>
        <p className="mt-1 text-sm text-slate-600">It may have been cancelled, or you are not in it. Ask the host for the join code.</p>
        <Link href="/quick" className="mt-4 inline-block text-sm font-medium text-sky-700 underline">
          Back to Quick Auction
        </Link>
      </div>
    );
  }
  if (!data) {
    return (
      <p className="mt-8 text-sm text-slate-500">
        {loadError ? <span className="text-red-700">Could not load the game: {loadError}</span> : "Loading game…"}
      </p>
    );
  }

  const { game } = data;
  const goAt = game.go_at ? new Date(game.go_at).getTime() : null;

  return (
    <div className="mt-2">
      {loadError ? (
        <p className="mb-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          Connection hiccup — retrying… ({loadError})
        </p>
      ) : null}

      {game.status === "lobby" ? <Lobby data={data} userId={userId} /> : null}

      {game.status === "cancelled" ? (
        <div className="mt-6 rounded-2xl border border-slate-200 bg-white p-6 text-center shadow-sm">
          <p className="font-semibold text-slate-900">This game was cancelled</p>
          <p className="mt-1 text-sm text-slate-600">
            {data.fixture.home_team} v {data.fixture.away_team}
          </p>
          <Link href="/quick" className="mt-4 inline-block text-sm font-medium text-sky-700 underline">
            Start or join another game
          </Link>
        </div>
      ) : null}

      {game.status === "live" ? (
        <>
          {goAt !== null && now < goAt + 1000 ? <Countdown msLeft={goAt - now} /> : null}
          <AuctionRoom data={data} userId={userId} now={now} realtime={live} onChanged={load} />
        </>
      ) : null}

      {game.status === "locked" || game.status === "final" ? <GameSquads data={data} userId={userId} /> : null}
    </div>
  );
}

function Lobby({ data, userId }: { data: GameData; userId: string }) {
  const router = useRouter();
  const { game, seats, fixture } = data;
  const isHost = game.host_user_id === userId;
  const [busy, setBusy] = useState<"start" | "leave" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const empty = Math.max(0, game.max_seats - seats.length);

  async function act(kind: "start" | "leave") {
    if (kind === "leave" && isHost && !window.confirm("Cancel this game for everyone?")) return;
    setBusy(kind);
    setError(null);
    try {
      if (kind === "start") {
        await rpc("start_game", { p_game_id: game.id });
        // Realtime flips everyone (including us) to the countdown.
      } else {
        await rpc("leave_game", { p_game_id: game.id });
        router.push("/quick");
        return;
      }
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(null);
  }

  async function copyCode() {
    try {
      await navigator.clipboard.writeText(game.join_code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard blocked — the code is on screen anyway */
    }
  }

  return (
    <div className="mt-2 space-y-5">
      <div>
        <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">Quick Auction · lobby</p>
        <h1 className="mt-1 text-2xl font-semibold tracking-tight text-slate-900">
          {fixture.home_team} <span className="font-normal text-slate-400">v</span> {fixture.away_team}
        </h1>
        <p className="mt-1 text-sm text-slate-600">Kickoff {formatKickoff(fixture.kickoff_at)}</p>
      </div>

      <section className="relative overflow-hidden rounded-2xl border border-sky-100 bg-gradient-to-br from-white via-white to-sky-50 p-5 pl-6 text-center shadow-sm">
        <span aria-hidden className="absolute inset-y-0 left-0 w-1.5 bg-gradient-to-b from-sky-400 to-sky-600" />
        <p className="text-sm text-slate-600">Send this code to your friends</p>
        <button
          type="button"
          onClick={() => void copyCode()}
          className="mt-2 rounded-xl border border-sky-200 bg-white px-5 py-2 font-mono text-3xl font-bold tracking-[0.3em] text-slate-900 shadow-sm hover:border-sky-400"
          title="Copy code"
        >
          {game.join_code}
        </button>
        <p className="mt-2 h-4 text-xs text-slate-500">{copied ? "Copied!" : "Tap to copy. They join from the Quick Auction tab."}</p>
      </section>

      <section>
        <h2 className="flex items-center gap-2 text-lg font-semibold text-slate-900">
          Players {seats.length}/{game.max_seats}
          <InfoTip text="The host starts the game when everyone is in (at least 2 players). Everyone then sees 3-2-1-GO at the same moment." />
        </h2>
        <ul className="mt-3 grid gap-2 sm:grid-cols-2">
          {seats.map((s) => (
            <li key={s.user_id} className="flex items-center gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-sm">
              <span className="flex h-8 w-8 items-center justify-center rounded-full bg-sky-100 text-sm font-bold text-sky-800">
                {s.seat_no}
              </span>
              <span className="min-w-0 flex-1 truncate font-medium text-slate-900">{s.display_name}</span>
              {s.user_id === game.host_user_id ? (
                <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-900">Host</span>
              ) : null}
              {s.user_id === userId ? (
                <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-semibold text-emerald-900">You</span>
              ) : null}
            </li>
          ))}
          {Array.from({ length: empty }, (_, i) => (
            <li key={`empty-${i}`} className="rounded-xl border border-dashed border-slate-300 px-4 py-3 text-sm text-slate-400">
              Waiting for a player…
            </li>
          ))}
        </ul>
      </section>

      {error ? (
        <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          {error}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-3">
        {isHost ? (
          <button
            type="button"
            onClick={() => void act("start")}
            disabled={busy !== null || seats.length < 2}
            className="min-h-11 rounded-lg bg-emerald-600 px-6 text-base font-semibold text-white shadow-sm hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {busy === "start" ? "Starting…" : "Start game"}
          </button>
        ) : (
          <p className="text-sm text-slate-600">Waiting for the host to start…</p>
        )}
        <button
          type="button"
          onClick={() => void act("leave")}
          disabled={busy !== null}
          className="min-h-11 rounded-lg px-3 text-sm font-medium text-slate-600 underline hover:text-red-700 disabled:opacity-50"
        >
          {isHost ? "Cancel game" : "Leave game"}
        </button>
      </div>
      {isHost && seats.length < 2 ? <p className="text-xs text-slate-500">You need at least one more player to start.</p> : null}

      <RulesCard game={game} />
    </div>
  );
}

function RulesCard({ game }: { game: QuickGameRow }) {
  const rows = [
    ["Budget", `${game.budget}`],
    ["Squad", `up to ${game.squad_size} players, no positions`],
    ["Bids", `open at ${game.opening_bid}, then +${game.min_raise} or more`],
    ["Player clock", `${game.lot_seconds / 60} min, restarts on every bid`],
    ["Auction", `${game.game_seconds / 60} min, or until everyone presses "I'm done"`],
    ["Scoring", "normal HFW points; empty slots score 0"],
  ];
  return (
    <section className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
      <h3 className="text-sm font-semibold text-slate-900">Rules</h3>
      <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        {rows.map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-slate-500">{k}</dt>
            <dd className="text-slate-800">{v}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

/** Full-screen "Get ready… 3 · 2 · 1 · GO!" lined up with the database's go_at. */
function Countdown({ msLeft }: { msLeft: number }) {
  const label = msLeft > 3000 ? "Get ready…" : msLeft > 0 ? String(Math.ceil(msLeft / 1000)) : "GO!";
  const big = label.length <= 3;
  return (
    <div className="fixed inset-0 z-50 flex flex-col items-center justify-center bg-slate-900/90 backdrop-blur-sm" role="status" aria-live="assertive">
      <p
        key={label}
        className={[
          "font-display font-black text-white drop-shadow-lg animate-[qf-pop_0.6s_ease-out]",
          big ? "text-[9rem] leading-none sm:text-[12rem]" : "text-4xl sm:text-5xl",
          label === "GO!" ? "text-emerald-400" : "",
        ].join(" ")}
      >
        {label}
      </p>
      <p className="mt-6 text-sm text-slate-300">20 minutes of bidding starts now</p>
      <style>{`@keyframes qf-pop { 0% { transform: scale(1.6); opacity: 0 } 60% { opacity: 1 } 100% { transform: scale(1) } }`}</style>
    </div>
  );
}
