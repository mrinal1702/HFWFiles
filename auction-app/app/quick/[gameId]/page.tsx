import Link from "next/link";
import { notFound } from "next/navigation";

import { getAuthUser } from "@/lib/auth/get-user";

import { QuickGame } from "./QuickGame";

export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// One Blitz Auction game: lobby → 3-2-1-GO → 20-minute bidding room → squads → results.
// Everything is loaded in the browser from the `quick` schema (row-level security = seated players only).
export default async function QuickGamePage({ params }: { params: Promise<{ gameId: string }> }) {
  const user = await getAuthUser();
  if (!user) {
    return null;
  }
  const { gameId } = await params;
  if (!UUID.test(gameId)) {
    notFound();
  }

  return (
    <main className="mx-auto w-full max-w-lg flex-1 px-3 py-4 sm:max-w-4xl sm:px-6 sm:py-6">
      <Link
        href="/quick"
        className="inline-flex min-h-10 items-center gap-1 text-sm font-medium text-slate-600 hover:text-sky-800"
      >
        <span aria-hidden>←</span> Blitz Auction
      </Link>
      <QuickGame gameId={gameId} userId={user.id} />
    </main>
  );
}
