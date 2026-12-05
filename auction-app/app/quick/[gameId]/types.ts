import type {
  QuickBid,
  QuickFixture,
  QuickGame,
  QuickLot,
  QuickPoolPlayer,
  QuickResult,
  QuickScore,
  QuickSeat,
} from "@/lib/quick/client";

export type GameData = {
  game: QuickGame;
  fixture: QuickFixture;
  seats: QuickSeat[];
  lots: QuickLot[];
  /** Newest first. */
  bids: QuickBid[];
  pool: QuickPoolPlayer[];
  scores: QuickScore[];
  results: QuickResult[];
};

/** A lot counts as sold once its clock has run out, even before the database has settled it. */
export function isClosed(lot: QuickLot, now: number): boolean {
  return lot.status === "sold" || new Date(lot.ends_at).getTime() <= now;
}

/** Money + slots a manager has committed: players won plus players they lead on (same rule as the SQL). */
export function commitments(lots: QuickLot[], userId: string) {
  const mine = lots.filter((l) => l.leader_user_id === userId);
  return { count: mine.length, money: mine.reduce((s, l) => s + l.high_bid, 0) };
}
