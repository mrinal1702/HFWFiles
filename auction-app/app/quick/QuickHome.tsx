"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";

import { InfoTip } from "@/app/_components/InfoTip";
import {
  LATEST_START_MS,
  formatKickoff,
  measureClockOffset,
  qdb,
  rpc,
  type QuickFixture,
  type QuickGame,
} from "@/lib/quick/client";

type MyGame = QuickGame & {
  fixtures: Pick<QuickFixture, "home_team" | "away_team" | "kickoff_at"> | null;
  game_seats: { user_id: string; display_name: string }[];
};

const STATUS_LABEL: Record<QuickGame["status"], { text: string; cls: string }> = {
  lobby: { text: "Waiting to start", cls: "bg-amber-100 text-amber-900" },
  live: { text: "Bidding now", cls: "bg-emerald-100 text-emerald-900" },
  locked: { text: "Squads locked", cls: "bg-sky-100 text-sky-900" },
  final: { text: "Results in", cls: "bg-violet-100 text-violet-900" },
  cancelled: { text: "Cancelled", cls: "bg-slate-100 text-slate-600" },
};

const HOW_IT_WORKS =
  "2–4 friends, one real Premier League match. Everyone has 100 to spend on up to 5 players from the two clubs. " +
  "Bids open at 5 and go up by at least 1. Each bid restarts that player's 2-minute clock; the whole auction ends after 20 minutes " +
  "(or as soon as everyone presses \"I'm done\"). After full time, your players score with the normal HFW points — highest total wins.";

export function QuickHome({ userId }: { userId: string }) {
  const router = useRouter();
  const [fixtures, setFixtures] = useState<QuickFixture[] | null>(null);
  const [games, setGames] = useState<MyGame[] | null>(null);
  const [now, setNow] = useState(0); // database time at last load (for the 25-minute cut-off)
  const [loadError, setLoadError] = useState<string | null>(null);
  const [seatsFor, setSeatsFor] = useState<Record<number, number>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [code, setCode] = useState("");

  const load = useCallback(async () => {
    const [f, g, off] = await Promise.all([
      qdb()
        .from("fixtures")
        .select("id, home_team, away_team, kickoff_at, status")
        .eq("is_listed", true)
        .eq("status", "open")
        .order("kickoff_at"),
      qdb()
        .from("games")
        .select("*, fixtures(home_team, away_team, kickoff_at), game_seats(user_id, display_name)")
        .order("created_at", { ascending: false })
        .limit(30),
      measureClockOffset(),
    ]);
    if (f.error || g.error) {
      setLoadError((f.error ?? g.error)!.message);
      return;
    }
    setNow(Date.now() + off);
    setFixtures(f.data as QuickFixture[]);
    setGames(g.data as MyGame[]);
  }, []);

  useEffect(() => {
    // Initial fetch; state is only set after the network round-trip.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  async function createGame(fixtureId: number) {
    setBusy(`create-${fixtureId}`);
    setActionError(null);
    try {
      const res = await rpc<{ game_id: string }>("create_game", {
        p_fixture_id: fixtureId,
        p_max_seats: seatsFor[fixtureId] ?? 4,
      });
      router.push(`/quick/${res.game_id}`);
    } catch (e) {
      setActionError((e as Error).message);
      setBusy(null);
    }
  }

  async function joinGame(e: React.FormEvent) {
    e.preventDefault();
    const c = code.trim().toUpperCase();
    if (!/^[A-Z0-9]{6}$/.test(c)) {
      setActionError("Join codes are 6 letters/numbers.");
      return;
    }
    setBusy("join");
    setActionError(null);
    try {
      const res = await rpc<{ game_id: string }>("join_game", { p_code: c });
      router.push(`/quick/${res.game_id}`);
    } catch (err) {
      setActionError((err as Error).message);
      setBusy(null);
    }
  }

  const openGames = (games ?? []).filter((g) => g.status === "lobby" || g.status === "live");
  const pastGames = (games ?? []).filter((g) => g.status !== "lobby" && g.status !== "live");

  return (
    <div className="space-y-8">
      <div>
        <div className="flex items-center gap-2">
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900 sm:text-3xl">Quick Auction</h1>
          <InfoTip text={HOW_IT_WORKS} label="How Quick Auction works" wide />
        </div>
        <p className="mt-2 text-sm text-slate-600">A 20-minute auction on one real match. Separate from your long auctions.</p>
      </div>

      {actionError ? (
        <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          {actionError}
        </p>
      ) : null}
      {loadError ? (
        <p className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          Could not load Quick Auction: <span className="font-mono text-xs">{loadError}</span>
        </p>
      ) : null}

      {openGames.length ? (
        <section>
          <h2 className="text-lg font-semibold text-slate-900 sm:text-xl">Your games</h2>
          <ul className="mt-3 space-y-3">{openGames.map((g) => <GameRow key={g.id} game={g} userId={userId} />)}</ul>
        </section>
      ) : null}

      {/* Join with a code */}
      <section className="relative overflow-hidden rounded-2xl border border-sky-100 bg-gradient-to-br from-white via-white to-sky-50 p-5 pl-6 shadow-sm">
        <span aria-hidden className="absolute inset-y-0 left-0 w-1.5 bg-gradient-to-b from-sky-400 to-sky-600" />
        <h2 className="text-lg font-semibold text-slate-900">Join a game</h2>
        <p className="mt-1 text-sm text-slate-600">Got a code from a friend? Enter it here.</p>
        <form onSubmit={joinGame} className="mt-4 flex gap-2">
          <input
            value={code}
            onChange={(e) => setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6))}
            placeholder="ABC234"
            aria-label="Join code"
            autoCapitalize="characters"
            autoComplete="off"
            className="min-h-11 w-36 rounded-lg border border-slate-300 bg-white px-3 font-mono text-lg tracking-[0.2em] text-slate-900 uppercase placeholder:text-slate-300 focus:border-sky-500 focus:outline-none focus:ring-2 focus:ring-sky-200"
          />
          <button
            type="submit"
            disabled={busy !== null || code.length !== 6}
            className="min-h-11 rounded-lg bg-sky-600 px-4 text-sm font-semibold text-white hover:bg-sky-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {busy === "join" ? "Joining…" : "Join"}
          </button>
        </form>
      </section>

      {/* Start a game */}
      <section>
        <h2 className="text-lg font-semibold text-slate-900 sm:text-xl">Start a game</h2>
        <p className="mt-1 text-sm text-slate-600">Pick a match. You get a code to send to your friends.</p>
        {fixtures === null && !loadError ? <p className="mt-4 text-sm text-slate-500">Loading matches…</p> : null}
        {fixtures?.length === 0 ? (
          <p className="mt-4 rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-600">
            No matches available right now. Check back before the next Premier League round.
          </p>
        ) : null}
        <ul className="mt-4 space-y-3">
          {(fixtures ?? []).map((f) => {
            const closesAt = new Date(f.kickoff_at).getTime() - LATEST_START_MS;
            const tooLate = now > closesAt;
            const seats = seatsFor[f.id] ?? 4;
            return (
              <li
                key={f.id}
                className="relative overflow-hidden rounded-2xl border border-slate-200 bg-white p-4 pl-5 shadow-sm"
              >
                <span aria-hidden className="absolute inset-y-0 left-0 w-1.5 bg-gradient-to-b from-emerald-400 to-emerald-600" />
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <p className="font-semibold text-slate-900">
                      {f.home_team} <span className="font-normal text-slate-400">v</span> {f.away_team}
                    </p>
                    <p className="mt-0.5 text-xs text-slate-500">Kickoff {formatKickoff(f.kickoff_at)}</p>
                  </div>
                  <div className="flex items-center gap-2">
                    <label className="flex items-center gap-1 text-xs text-slate-600">
                      Players
                      <select
                        value={seats}
                        onChange={(e) => setSeatsFor((s) => ({ ...s, [f.id]: Number(e.target.value) }))}
                        className="min-h-10 rounded-lg border border-slate-300 bg-white px-2 text-base text-slate-900"
                        disabled={tooLate}
                      >
                        <option value={2}>2</option>
                        <option value={3}>3</option>
                        <option value={4}>4</option>
                      </select>
                    </label>
                    <button
                      type="button"
                      onClick={() => void createGame(f.id)}
                      disabled={busy !== null || tooLate}
                      className="min-h-10 rounded-lg bg-emerald-600 px-4 text-sm font-semibold text-white hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {busy === `create-${f.id}` ? "Creating…" : "Create game"}
                    </button>
                  </div>
                </div>
                <p className="mt-2 text-xs text-slate-500">
                  {tooLate
                    ? "Closed — games must start at least 25 minutes before kickoff."
                    : `Games can start until ${formatKickoff(new Date(closesAt).toISOString())}.`}
                </p>
              </li>
            );
          })}
        </ul>
      </section>

      {pastGames.length ? (
        <section>
          <h2 className="text-lg font-semibold text-slate-900 sm:text-xl">Past games</h2>
          <ul className="mt-3 space-y-3">{pastGames.map((g) => <GameRow key={g.id} game={g} userId={userId} />)}</ul>
        </section>
      ) : null}
    </div>
  );
}

function GameRow({ game, userId }: { game: MyGame; userId: string }) {
  const label = STATUS_LABEL[game.status];
  const others = game.game_seats.filter((s) => s.user_id !== userId).map((s) => s.display_name);
  return (
    <li>
      <Link
        href={`/quick/${game.id}`}
        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-sm transition-colors hover:border-sky-300 hover:bg-sky-50/40"
      >
        <div className="min-w-0">
          <p className="font-medium text-slate-900">
            {game.fixtures ? `${game.fixtures.home_team} v ${game.fixtures.away_team}` : "Match"}
          </p>
          <p className="mt-0.5 truncate text-xs text-slate-500">
            {others.length ? `With ${others.join(", ")}` : "Just you so far"} · code{" "}
            <span className="font-mono">{game.join_code}</span>
          </p>
        </div>
        <span className={`rounded-full px-2.5 py-1 text-xs font-semibold ${label.cls}`}>{label.text}</span>
      </Link>
    </li>
  );
}
