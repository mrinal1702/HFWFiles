"use client";

import Link from "next/link";

import { InfoTip } from "@/app/_components/InfoTip";
import { POSITION_BADGE, POSITION_ORDER, POSITION_SHORT, formatKickoff } from "@/lib/quick/client";

import type { GameData } from "./types";

const TIE_BREAK =
  "Highest total wins. If totals are level, the best single player decides, then the 2nd best, and so on. " +
  "Joint winners only if every slot is equal. Empty slots score 0.";

/** After bidding: everyone's squad. Once the match is scored: ranks, totals and points per player. */
export function GameSquads({ data, userId }: { data: GameData; userId: string }) {
  const { game, fixture, seats, lots, pool, scores, results } = data;
  const final = game.status === "final";
  const playerById = new Map(pool.map((p) => [p.player_id, p]));
  const scoreById = new Map(scores.map((s) => [s.player_id, s]));
  const resultBy = new Map(results.map((r) => [r.user_id, r]));

  const managers = seats
    .map((s) => {
      const squad = lots
        .filter((l) => l.status === "sold" && l.leader_user_id === s.user_id)
        .map((l) => ({ lot: l, p: playerById.get(l.player_id), sc: scoreById.get(l.player_id) }))
        .sort((a, b) =>
          final
            ? (b.sc?.final_score ?? 0) - (a.sc?.final_score ?? 0)
            : POSITION_ORDER[a.p?.position ?? "Forward"] - POSITION_ORDER[b.p?.position ?? "Forward"] || b.lot.high_bid - a.lot.high_bid,
        );
      return { seat: s, squad, result: resultBy.get(s.user_id) };
    })
    .sort((a, b) => (final ? (a.result?.rank ?? 99) - (b.result?.rank ?? 99) : a.seat.seat_no - b.seat.seat_no));

  const winners = final ? managers.filter((m) => m.result?.rank === 1) : [];
  const iWon = winners.some((m) => m.seat.user_id === userId);

  return (
    <div className="mt-2 space-y-5 pb-10">
      <div>
        <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">
          Quick Auction · {final ? "results" : "squads locked"}
        </p>
        <h1 className="mt-1 text-2xl font-semibold tracking-tight text-slate-900">
          {fixture.home_team} <span className="font-normal text-slate-400">v</span> {fixture.away_team}
        </h1>
      </div>

      {final ? (
        <section className="relative overflow-hidden rounded-2xl border border-amber-200 bg-gradient-to-br from-amber-50 via-white to-amber-100 p-5 pl-6 shadow-sm">
          <span aria-hidden className="absolute inset-y-0 left-0 w-1.5 bg-gradient-to-b from-amber-400 to-amber-600" />
          <p className="text-sm font-semibold uppercase tracking-wide text-amber-800">
            {winners.length > 1 ? "Joint winners" : "Winner"}
          </p>
          <p className="mt-1 font-display text-2xl font-bold text-slate-900">
            {winners.map((w) => (w.seat.user_id === userId ? "You" : w.seat.display_name)).join(" & ")}
            {winners[0]?.result ? <span className="ml-2 text-lg font-semibold text-amber-800">{winners[0].result.total} pts</span> : null}
          </p>
          {iWon ? <p className="mt-1 text-sm text-amber-900">🏆 Nice auction.</p> : null}
        </section>
      ) : (
        <p className="rounded-xl border border-sky-200 bg-sky-50 px-4 py-3 text-sm text-sky-950">
          Bidding is over. Results appear here after full time (kickoff {formatKickoff(fixture.kickoff_at)}).
        </p>
      )}

      <ul className="grid gap-3 sm:grid-cols-2">
        {managers.map(({ seat, squad, result }) => {
          const spent = squad.reduce((s, x) => s + x.lot.high_bid, 0);
          const empty = Math.max(0, game.squad_size - squad.length);
          const isMe = seat.user_id === userId;
          return (
            <li
              key={seat.user_id}
              className={[
                "rounded-2xl border bg-white p-4 shadow-sm",
                isMe ? "border-emerald-300" : "border-slate-200",
              ].join(" ")}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  {final && result ? (
                    <span
                      className={[
                        "flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-sm font-bold",
                        result.rank === 1 ? "bg-amber-400 text-amber-950" : "bg-slate-100 text-slate-700",
                      ].join(" ")}
                    >
                      {result.rank}
                    </span>
                  ) : null}
                  <p className="truncate font-semibold text-slate-900">{isMe ? "You" : seat.display_name}</p>
                </div>
                <div className="shrink-0 text-right">
                  {final && result ? (
                    <p className="font-mono text-xl font-bold tabular-nums text-slate-900">{result.total} pts</p>
                  ) : null}
                  <p className="whitespace-nowrap text-xs text-slate-500">
                    {squad.length}/{game.squad_size} players · spent {spent}
                  </p>
                </div>
              </div>
              <ul className="mt-3 divide-y divide-slate-100">
                {squad.map(({ lot, p, sc }) => (
                  <li key={lot.player_id} className="flex items-center gap-2 py-1.5 text-sm">
                    {p ? (
                      <span className={`w-10 shrink-0 rounded-md py-0.5 text-center text-[11px] font-bold ring-1 ${POSITION_BADGE[p.position]}`}>
                        {POSITION_SHORT[p.position]}
                      </span>
                    ) : null}
                    <span className="min-w-0 flex-1 truncate text-slate-900">{p?.player_name ?? lot.player_id}</span>
                    <span className="font-mono text-xs text-slate-500 tabular-nums">{lot.high_bid}</span>
                    {final ? (
                      <span className="w-12 text-right font-mono font-semibold tabular-nums text-slate-900" title={sc?.played ? undefined : "Did not play"}>
                        {sc?.final_score ?? 0}
                        {sc && !sc.played ? <span className="text-[10px] font-normal text-slate-400"> dnp</span> : null}
                      </span>
                    ) : null}
                  </li>
                ))}
                {Array.from({ length: empty }, (_, i) => (
                  <li key={`e${i}`} className="flex items-center gap-2 py-1.5 text-sm text-slate-400">
                    <span className="w-10 shrink-0 rounded-md border border-dashed border-slate-300 py-0.5 text-center text-[11px]">—</span>
                    <span className="flex-1">Empty slot</span>
                    {final ? <span className="w-12 text-right font-mono">0</span> : null}
                  </li>
                ))}
              </ul>
            </li>
          );
        })}
      </ul>

      <p className="flex items-center gap-1.5 text-xs text-slate-500">
        How the winner is decided <InfoTip text={TIE_BREAK} />
      </p>
      <Link href="/quick" className="inline-block text-sm font-medium text-sky-700 underline">
        Play another Quick Auction
      </Link>
    </div>
  );
}
