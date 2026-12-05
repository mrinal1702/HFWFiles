import Image from "next/image";

import { ParticipantNav } from "@/app/_components/ParticipantNav";
import { getAuthUser } from "@/lib/auth/get-user";

import { QuickHome } from "./QuickHome";

export const dynamic = "force-dynamic";

// Quick Fantasy home: open matches, join by code, your games.
// Fully separate from the long auctions: reads only the `quick` schema, never auction tables.
export default async function QuickAuctionPage() {
  const user = await getAuthUser();
  if (!user) {
    return null;
  }

  return (
    <main className="mx-auto max-w-lg flex-1 px-4 py-8 sm:max-w-3xl sm:px-6 sm:py-10">
      <div className="mb-6 flex justify-center sm:mb-8">
        <Image
          src="/hfw-auction-logo.png"
          alt="HFW Auction logo"
          width={768}
          height={768}
          className="h-auto w-full max-w-xs sm:max-w-sm"
        />
      </div>

      <ParticipantNav active="quick-auction" />

      <QuickHome userId={user.id} />
    </main>
  );
}
