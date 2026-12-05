"use client";

/**
 * Quick Auction (Quick Fantasy) — browser data helpers.
 * Reads and writes ONLY the `quick` schema (never the main auction tables). All writes go through
 * the quick.* SECURITY DEFINER functions; row-level security shows a player only the games they sit in.
 */
import { createSupabaseBrowserClient } from "@/lib/supabase/browser";

let client: ReturnType<typeof createSupabaseBrowserClient> | null = null;

/** One shared browser client (one Realtime connection per tab). */
export function sb() {
  if (!client) client = createSupabaseBrowserClient();
  return client;
}

/** Same client, pointed at the `quick` schema. */
export function qdb() {
  return sb().schema("quick");
}

export type QuickFixture = {
  id: number;
  home_team: string;
  away_team: string;
  kickoff_at: string;
  status: "open" | "scored";
};

export type QuickGame = {
  id: string;
  fixture_id: number;
  host_user_id: string;
  join_code: string;
  max_seats: number;
  status: "lobby" | "live" | "locked" | "final" | "cancelled";
  budget: number;
  squad_size: number;
  opening_bid: number;
  min_raise: number;
  lot_seconds: number;
  game_seconds: number;
  go_at: string | null;
  hard_end_at: string | null;
  created_at: string;
  locked_at: string | null;
  finalized_at: string | null;
};

export type QuickSeat = {
  user_id: string;
  seat_no: number;
  display_name: string;
  joined_at: string;
  finished_at: string | null;
};

export type QuickPoolPlayer = {
  player_id: number;
  player_name: string;
  team_id: number;
  team_name: string;
  position: "Goalkeeper" | "Defender" | "Midfielder" | "Forward";
};

export type QuickLot = {
  player_id: number;
  status: "live" | "sold";
  high_bid: number;
  leader_user_id: string;
  opened_at: string;
  last_bid_at: string;
  ends_at: string;
  bid_count: number;
  sold_at: string | null;
};

export type QuickBid = {
  id: number;
  player_id: number;
  user_id: string;
  amount: number;
  created_at: string;
};

export type QuickResult = {
  user_id: string;
  rank: number;
  total: number;
  players_won: number;
  spent: number;
  score_vector: number[];
};

export type QuickScore = { player_id: number; final_score: number; played: boolean };

/** Turn a Supabase/Postgres error into the friendly sentence the SQL functions raise. */
export function errorText(e: unknown): string {
  if (!e) return "Something went wrong.";
  const msg = typeof e === "object" && e && "message" in e ? String((e as { message: unknown }).message) : String(e);
  if (/JWT|not authenticated|log in/i.test(msg)) return "Please log in again.";
  if (/Failed to fetch|NetworkError/i.test(msg)) return "Connection problem — try again.";
  return msg;
}

/** Call a quick.* function and return its JSON, or throw a friendly Error. */
export async function rpc<T = Record<string, unknown>>(fn: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await qdb().rpc(fn, args);
  if (error) throw new Error(errorText(error));
  return data as T;
}

/**
 * Milliseconds to add to Date.now() to get the database clock, so every browser's countdowns
 * line up. Measured once per page with quick.server_time() (round-trip midpoint).
 */
export async function measureClockOffset(): Promise<number> {
  const t0 = Date.now();
  const { data, error } = await qdb().rpc("server_time");
  const t1 = Date.now();
  if (error || !data) return 0;
  return new Date(data as string).getTime() - (t0 + t1) / 2;
}

export function formatClock(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, "0")}`;
}

export function formatKickoff(iso: string): string {
  return new Date(iso).toLocaleString("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export const POSITION_SHORT: Record<QuickPoolPlayer["position"], string> = {
  Goalkeeper: "GK",
  Defender: "DEF",
  Midfielder: "MID",
  Forward: "FWD",
};

/** Same position colours as the rest of the site (GK amber, DEF sky, MID emerald, FWD violet). */
export const POSITION_BADGE: Record<QuickPoolPlayer["position"], string> = {
  Goalkeeper: "bg-amber-100 text-amber-900 ring-amber-200",
  Defender: "bg-sky-100 text-sky-900 ring-sky-200",
  Midfielder: "bg-emerald-100 text-emerald-900 ring-emerald-200",
  Forward: "bg-violet-100 text-violet-900 ring-violet-200",
};

export const POSITION_ORDER: Record<QuickPoolPlayer["position"], number> = {
  Goalkeeper: 0,
  Defender: 1,
  Midfielder: 2,
  Forward: 3,
};

/** Games must be started at least this long before kickoff (matches the SQL rule). */
export const LATEST_START_MS = 25 * 60 * 1000;
