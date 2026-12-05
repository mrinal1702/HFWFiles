"use client";

import { useMemo, useState } from "react";

import { InfoTip } from "@/app/_components/InfoTip";
import {
  POSITION_BADGE,
  POSITION_ORDER,
  POSITION_SHORT,
  formatClock,
  rpc,
  type QuickLot,
  type QuickPoolPlayer,
} from "@/lib/quick/client";

import { commitments, isClosed, type GameData } from "./types";

type Filter = "all" | "live" | "available" | "mine" | "sold";
type Sort = "ending" | "price" | "name" | "position";

const FILTERS: { key: Filter; label: string }[] = [
  { key: "all", label: "All" },
  { key: "live", label: "Live" },
  { key: "available", label: "Available" },
  { key: "mine", label: "Mine" },
  { key: "sold", label: "Sold" },
];

type Row = {
  p: QuickPoolPlayer;
  lot: QuickLot | undefined;
  state: "available" | "live" | "sold";
  msLeft: number;
};

export function AuctionRoom({
  data,
  userId,
  now,
  realtime,
  onChanged,
}: {
  data: GameData;
  userId: string;
  now: number;
  realtime: boolean;
  onChanged: () => Promise<void> | void;
}) {
  const { game, fixture, seats, lots, bids, pool } = data;
  const [filter, setFilter] = useState<Filter>("all");
  const [sort, setSort] = useState<Sort>("ending");
  const [team, setTeam] = useState<string>("all");
  const [search, setSearch] = useState("");
  const [drafts, setDrafts] = useState<Record<number, string>>({});
  const [pending, setPending] = useState<number | null>(null);
  const [rowError, setRowError] = useState<{ id: number; msg: string } | null>(null);
  const [confirmDone, setConfirmDone] = useState(false);
  const [doneBusy, setDoneBusy] = useState(false);
  const [doneError, setDoneError] = useState<string | null>(null);

  const names = useMemo(() => new Map(seats.map((s) => [s.user_id, s.display_name])), [seats]);
  const lotById = useMemo(() => new Map(lots.map((l) => [l.player_id, l])), [lots]);
  const playerById = useMemo(() => new Map(pool.map((p) => [p.player_id, p])), [pool]);
  const myBidOn = useMemo(() => new Set(bids.filter((b) => b.user_id === userId).map((b) => b.player_id)), [bids, userId]);

  const hardEnd = new Date(game.hard_end_at!).getTime();
  const msGame = hardEnd - now;
  const me = seats.find((s) => s.user_id === userId);
  const finished = Boolean(me?.finished_at);
  const mine = commitments(lots, userId);
  const maxBid = game.budget - mine.money;
  const slotsLeft = game.squad_size - mine.count;
  const leadingLive = lots.filter((l) => l.leader_user_id === userId && !isClosed(l, now));
  const finishedCount = seats.filter((s) => s.finished_at).length;
  const nameOf = (uid: string) => (uid === userId ? "You" : names.get(uid) ?? "?");

  const rows: Row[] = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = pool
      .map((p): Row => {
        const lot = lotById.get(p.player_id);
        const state = !lot ? "available" : isClosed(lot, now) ? "sold" : "live";
        return { p, lot, state, msLeft: lot ? new Date(lot.ends_at).getTime() - now : Infinity };
      })
      .filter((r) => {
        if (team !== "all" && r.p.team_name !== team) return false;
        if (q && !r.p.player_name.toLowerCase().includes(q)) return false;
        if (filter === "live") return r.state === "live";
        if (filter === "available") return r.state === "available";
        if (filter === "sold") return r.state === "sold";
        if (filter === "mine") return Boolean(r.lot && (r.lot.leader_user_id === userId || myBidOn.has(r.p.player_id)));
        return true;
      });
    const home = (r: Row) => (r.p.team_name === fixture.home_team ? 0 : 1);
    const basic = (a: Row, b: Row) =>
      home(a) - home(b) || POSITION_ORDER[a.p.position] - POSITION_ORDER[b.p.position] || a.p.player_name.localeCompare(b.p.player_name);
    const stateRank = { live: 0, available: 1, sold: 2 } as const;
    return list.sort((a, b) => {
      if (sort === "name") return a.p.player_name.localeCompare(b.p.player_name);
      if (sort === "position") return POSITION_ORDER[a.p.position] - POSITION_ORDER[b.p.position] || basic(a, b);
      if (sort === "price") return (b.lot?.high_bid ?? 0) - (a.lot?.high_bid ?? 0) || basic(a, b);
      // ending soon: live (soonest first) → available → sold (latest first)
      return (
        stateRank[a.state] - stateRank[b.state] ||
        (a.state === "live" ? a.msLeft - b.msLeft : 0) ||
        (a.state === "sold" ? new Date(b.lot!.ends_at).getTime() - new Date(a.lot!.ends_at).getTime() : 0) ||
        basic(a, b)
      );
    });
  }, [pool, lotById, now, team, search, filter, sort, fixture.home_team, userId, myBidOn]);

  async function bid(playerId: number, amount: number) {
    setPending(playerId);
    setRowError(null);
    try {
      await rpc("place_bid", { p_game_id: game.id, p_player_id: playerId, p_amount: amount });
      setDrafts((d) => {
        const next = { ...d };
        delete next[playerId];
        return next;
      });
      await onChanged();
    } catch (e) {
      setRowError({ id: playerId, msg: (e as Error).message });
      void onChanged();
    }
    setPending(null);
  }

  async function finish() {
    setDoneBusy(true);
    setDoneError(null);
    try {
      await rpc("finish_bidding", { p_game_id: game.id });
      setConfirmDone(false);
      await onChanged();
    } catch (e) {
      setDoneError((e as Error).message);
    }
    setDoneBusy(false);
  }

  const latest = bids.slice(0, 6);

  return (
    <div className="pb-10">
      {/* Sticky header: match clock + my position. Stays visible while scrolling the list. */}
      <div className="sticky top-0 z-20 -mx-3 border-b border-slate-200 bg-white/95 px-3 pb-3 pt-2 backdrop-blur sm:-mx-6 sm:px-6">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold text-slate-900">
              {fixture.home_team} v {fixture.away_team}
            </p>
            <p className="text-xs text-slate-500">
              {finishedCount ? `${finishedCount}/${seats.length} done · ` : ""}
              <span className={realtime ? "text-emerald-600" : "text-amber-600"}>{realtime ? "● live" : "● reconnecting"}</span>
            </p>
          </div>
          <div className="text-right">
            <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">Auction ends in</p>
            <p
              className={[
                "font-mono text-3xl font-bold tabular-nums leading-none",
                msGame <= 60_000 ? "text-red-600" : msGame <= 300_000 ? "text-amber-600" : "text-slate-900",
              ].join(" ")}
            >
              {formatClock(msGame)}
            </p>
          </div>
        </div>

        <div className="mt-3 grid grid-cols-3 gap-2 text-center">
          <Stat label="Budget left" value={String(maxBid)} hint={`of ${game.budget}`} />
          <Stat label="Players" value={`${mine.count}/${game.squad_size}`} hint={leadingLive.length ? `${leadingLive.length} still live` : "won + leading"} />
          <div className="flex items-center justify-center">
            {finished ? (
              <span className="rounded-lg bg-slate-100 px-3 py-2 text-sm font-semibold text-slate-600">You&apos;re done ✓</span>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setDoneError(null);
                  setConfirmDone(true);
                }}
                disabled={leadingLive.length > 0}
                title={leadingLive.length ? "Wait until none of your bids are still live." : undefined}
                className="min-h-11 w-full rounded-lg border-2 border-slate-800 px-2 text-sm font-semibold text-slate-900 hover:bg-slate-800 hover:text-white disabled:cursor-not-allowed disabled:border-slate-200 disabled:text-slate-400 disabled:hover:bg-transparent"
              >
                I&apos;m done
              </button>
            )}
          </div>
        </div>
        {!finished && leadingLive.length ? (
          <p className="mt-1.5 text-right text-[11px] text-slate-500">&ldquo;I&apos;m done&rdquo; unlocks when none of your bids are still live.</p>
        ) : null}
      </div>

      {finished ? (
        <p className="mt-3 rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-700">
          You&apos;ve finished bidding. The auction ends when everyone is done or the clock runs out ({finishedCount}/{seats.length} done).
        </p>
      ) : null}

      {/* Managers: one swipeable strip on phones, a grid on bigger screens */}
      <ul className="-mx-3 mt-3 flex gap-2 overflow-x-auto px-3 pb-1 sm:mx-0 sm:grid sm:grid-cols-4 sm:overflow-visible sm:px-0">
        {seats.map((s) => {
          const c = commitments(lots, s.user_id);
          return (
            <li
              key={s.user_id}
              className={[
                "min-w-[8.5rem] shrink-0 rounded-xl border px-3 py-1.5 sm:min-w-0",
                s.user_id === userId ? "border-emerald-300 bg-emerald-50" : "border-slate-200 bg-white",
              ].join(" ")}
            >
              <p className="flex items-center gap-1.5 text-sm font-semibold text-slate-900">
                <span className="truncate">{s.user_id === userId ? "You" : s.display_name}</span>
                {s.finished_at ? <span className="rounded bg-slate-200 px-1 text-[10px] font-bold text-slate-600">DONE</span> : null}
              </p>
              <p className="whitespace-nowrap text-xs text-slate-600">
                {c.count}/{game.squad_size} players · {game.budget - c.money} left
              </p>
            </li>
          );
        })}
      </ul>

      {latest.length ? (
        <details className="mt-2 rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm">
          <summary className="cursor-pointer truncate text-slate-700">
            <span className="text-xs font-semibold uppercase tracking-wide text-slate-500">Latest bid </span>
            <span className="font-medium">{nameOf(latest[0].user_id)}</span> →{" "}
            {playerById.get(latest[0].player_id)?.player_name ?? "?"}{" "}
            <span className="font-mono font-semibold tabular-nums">{latest[0].amount}</span>
          </summary>
          <ul className="mt-1 space-y-0.5">
            {latest.slice(1).map((b) => (
              <li key={b.id} className="flex justify-between gap-2 text-slate-700">
                <span className="truncate">
                  <span className="font-medium">{nameOf(b.user_id)}</span> → {playerById.get(b.player_id)?.player_name ?? "?"}
                </span>
                <span className="font-mono font-semibold tabular-nums">{b.amount}</span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}

      {/* Controls */}
      <div className="mt-4 space-y-2">
        <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Filter players">
          {FILTERS.map((f) => (
            <button
              key={f.key}
              type="button"
              role="tab"
              aria-selected={filter === f.key}
              onClick={() => setFilter(f.key)}
              className={[
                "min-h-10 rounded-full px-3.5 text-sm font-medium",
                filter === f.key ? "bg-sky-600 text-white" : "bg-slate-100 text-slate-700 hover:bg-sky-50",
              ].join(" ")}
            >
              {f.label}
            </button>
          ))}
        </div>
        {/* text-base (16px) on every field so iPhones don't zoom in when you tap them */}
        <div className="grid grid-cols-2 gap-2 sm:flex">
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search player"
            aria-label="Search player"
            className="col-span-2 min-h-11 min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-3 text-base focus:border-sky-500 focus:outline-none focus:ring-2 focus:ring-sky-200"
          />
          <select
            value={team}
            onChange={(e) => setTeam(e.target.value)}
            aria-label="Club"
            className="min-h-11 rounded-lg border border-slate-300 bg-white px-2 text-base"
          >
            <option value="all">Both clubs</option>
            <option value={fixture.home_team}>{fixture.home_team}</option>
            <option value={fixture.away_team}>{fixture.away_team}</option>
          </select>
          <select
            value={sort}
            onChange={(e) => setSort(e.target.value as Sort)}
            aria-label="Sort"
            className="min-h-11 rounded-lg border border-slate-300 bg-white px-2 text-base"
          >
            <option value="ending">Ending soon</option>
            <option value="price">Highest bid</option>
            <option value="position">Position</option>
            <option value="name">Name</option>
          </select>
        </div>
      </div>

      {/* Player list */}
      <ul className="mt-3 space-y-2">
        {rows.length === 0 ? <li className="py-6 text-center text-sm text-slate-500">No players match.</li> : null}
        {rows.map((r) => {
          const id = r.p.player_id;
          const leading = r.lot?.leader_user_id === userId;
          const outbid = r.state === "live" && !leading && myBidOn.has(id);
          const min = r.state === "live" ? r.lot!.high_bid + game.min_raise : game.opening_bid;
          // The box starts empty (no pre-filled number to type over); the minimum shows as a faint hint.
          const value = drafts[id] ?? "";
          const amount = value === "" ? NaN : Number(value);
          let blocked: string | null = null;
          if (finished) blocked = "You're done";
          else if (r.state === "sold") blocked = null;
          else if (leading) blocked = null;
          else if (slotsLeft <= 0) blocked = "Squad full";
          else if (maxBid < min) blocked = `Max ${maxBid}`;
          const canBid = r.state !== "sold" && !leading && !blocked && msGame > 0;

          return (
            <li
              key={id}
              className={[
                "rounded-xl border px-3 py-2.5 transition-colors",
                r.state === "sold"
                  ? leading
                    ? "border-emerald-200 bg-emerald-50/60"
                    : "border-slate-200 bg-slate-50 opacity-75"
                  : leading
                    ? "border-emerald-300 bg-emerald-50"
                    : outbid
                      ? "border-amber-300 bg-amber-50"
                      : "border-slate-200 bg-white",
              ].join(" ")}
            >
              {/* Phone: name on top, bid + big bid box underneath. Wider screens: one line. */}
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-4">
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <span className={`w-11 shrink-0 rounded-md py-0.5 text-center text-xs font-bold ring-1 ${POSITION_BADGE[r.p.position]}`}>
                    {POSITION_SHORT[r.p.position]}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-base font-semibold leading-tight text-slate-900">{r.p.player_name}</p>
                    <p className="truncate text-xs text-slate-500">{r.p.team_name}</p>
                  </div>
                  {r.state === "live" ? (
                    <span
                      className={[
                        "shrink-0 rounded-md px-2 py-1 font-mono text-base font-semibold tabular-nums",
                        r.msLeft <= 30_000 ? "animate-pulse bg-red-100 text-red-700" : "bg-slate-100 text-slate-700",
                      ].join(" ")}
                      title="Time left on this player"
                    >
                      {formatClock(r.msLeft)}
                    </span>
                  ) : null}
                </div>

                <div className="flex items-center justify-between gap-3 sm:justify-end">
                  <div className="min-w-0 text-sm">
                    {r.state === "available" ? (
                      <span className="text-slate-500">Opens at {game.opening_bid}</span>
                    ) : r.state === "live" ? (
                      <div className="min-w-0">
                        <p className="font-mono text-xl font-bold leading-none tabular-nums text-slate-900">{r.lot!.high_bid}</p>
                        <p className={`truncate text-xs ${leading ? "font-semibold text-emerald-700" : outbid ? "font-semibold text-amber-800" : "text-slate-600"}`}>
                          {leading ? "You lead" : outbid ? `Outbid · ${nameOf(r.lot!.leader_user_id)}` : nameOf(r.lot!.leader_user_id)}
                        </p>
                      </div>
                    ) : (
                      <p className="text-slate-700">
                        Sold to <span className="font-semibold">{nameOf(r.lot!.leader_user_id)}</span> · {r.lot!.high_bid}
                      </p>
                    )}
                  </div>

                  {r.state !== "sold" && !leading ? (
                    <form
                      className="flex shrink-0 items-center gap-2"
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (!canBid || !Number.isInteger(amount)) return;
                        if (amount < min) {
                          setRowError({ id, msg: `Bid at least ${min}.` });
                          return;
                        }
                        if (amount > maxBid) {
                          setRowError({ id, msg: `You can bid at most ${maxBid} (budget left).` });
                          return;
                        }
                        void bid(id, amount);
                      }}
                    >
                      {blocked ? (
                        <span className="text-sm text-slate-500">{blocked}</span>
                      ) : (
                        <>
                          <input
                            type="text"
                            inputMode="numeric"
                            pattern="[0-9]*"
                            autoComplete="off"
                            enterKeyHint="send"
                            maxLength={3}
                            value={value}
                            placeholder={`${min}+`}
                            onChange={(e) => {
                              const digits = e.target.value.replace(/[^0-9]/g, "").slice(0, 3);
                              setDrafts((d) => ({ ...d, [id]: digits }));
                              if (rowError?.id === id) setRowError(null);
                            }}
                            aria-label={`Bid for ${r.p.player_name} (at least ${min})`}
                            className="h-12 w-24 rounded-lg border-2 border-slate-300 bg-white px-2 text-center font-mono text-xl font-semibold tabular-nums placeholder:font-normal placeholder:text-slate-300 focus:border-sky-500 focus:outline-none focus:ring-2 focus:ring-sky-200"
                          />
                          <button
                            type="submit"
                            disabled={!canBid || pending !== null || !Number.isInteger(amount)}
                            className="h-12 min-w-20 rounded-lg bg-sky-600 px-5 text-base font-semibold text-white hover:bg-sky-700 disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            {pending === id ? "…" : "Bid"}
                          </button>
                        </>
                      )}
                    </form>
                  ) : null}
                </div>
              </div>
              {rowError?.id === id ? (
                <p role="alert" className="mt-1.5 text-xs font-medium text-red-700">
                  {rowError.msg}
                </p>
              ) : null}
            </li>
          );
        })}
      </ul>

      {confirmDone ? (
        <div className="fixed inset-0 z-40 flex items-end justify-center bg-slate-900/50 p-4 sm:items-center" role="dialog" aria-modal="true">
          <div className="w-full max-w-sm rounded-2xl bg-white p-5 shadow-xl">
            <p className="text-lg font-semibold text-slate-900">Finish bidding?</p>
            <p className="mt-2 text-sm text-slate-700">You won&apos;t be able to place any more bids. Finish now?</p>
            <p className="mt-2 flex items-center gap-1 text-xs text-slate-500">
              You finish with {mine.count} player{mine.count === 1 ? "" : "s"}.
              <InfoTip text="Empty slots score 0. Leftover budget doesn't count for anything. When everyone has finished, the auction ends straight away." />
            </p>
            {doneError ? <p className="mt-2 text-sm text-red-700">{doneError}</p> : null}
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmDone(false)}
                className="min-h-10 rounded-lg px-4 text-sm font-medium text-slate-700 hover:bg-slate-100"
              >
                Keep bidding
              </button>
              <button
                type="button"
                onClick={() => void finish()}
                disabled={doneBusy}
                className="min-h-10 rounded-lg bg-slate-900 px-4 text-sm font-semibold text-white hover:bg-slate-700 disabled:opacity-50"
              >
                {doneBusy ? "Finishing…" : "Finish now"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function Stat({ label, value, hint }: { label: string; value: string; hint: string }) {
  return (
    <div className="rounded-lg bg-slate-50 px-2 py-1.5 ring-1 ring-slate-200">
      <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">{label}</p>
      <p className="font-mono text-xl font-bold leading-tight tabular-nums text-slate-900">{value}</p>
      <p className="truncate text-[10px] text-slate-500">{hint}</p>
    </div>
  );
}
