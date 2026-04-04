import { SiteHeader } from "@/components/site-header";
import { NavPills } from "@/components/nav-pills";
import { CommentThreadClient } from "@/components/comment-thread-client";
import { CommentForm } from "@/components/comment-form";
import { LocationsSearch } from "@/components/locations-search";
import { LocationsMapDynamic } from "@/components/locations-map-dynamic";
import { prisma } from "@/lib/prisma";
import { buildCommentTree } from "@/lib/comments";
import { upsertMapPlace } from "@/lib/map-place";
import { parseLatLngQuery } from "@/lib/place-key";
import { isGoogleMapsConfigured } from "@/lib/google-maps-config";

export const dynamic = "force-dynamic";

export default async function LocationsPage({
  searchParams,
}: {
  searchParams: Promise<{
    lat?: string;
    lng?: string;
    label?: string;
    reply?: string;
  }>;
}) {
  const sp = await searchParams;
  const coords = parseLatLngQuery(sp.lat, sp.lng);
  const label =
    typeof sp.label === "string" && sp.label.length > 0 ? sp.label : undefined;
  const replyId =
    typeof sp.reply === "string" && sp.reply.length > 0 ? sp.reply : null;

  let tree: ReturnType<typeof buildCommentTree> = [];
  let placeLabel = label;
  let placeLat = coords?.lat ?? 0;
  let placeLng = coords?.lng ?? 0;
  let parentId: string | null = null;

  if (coords) {
    const place = await upsertMapPlace(coords.lat, coords.lng, label);
    placeLabel = place.label || label;
    placeLat = place.lat;
    placeLng = place.lng;
    const rows = await prisma.comment.findMany({
      where: { mapPlaceId: place.id, domainId: null, starObjectId: null },
      include: { user: true },
      orderBy: { createdAt: "asc" },
    });
    tree = buildCommentTree(rows);
    parentId =
      replyId && rows.some((r) => r.id === replyId) ? replyId : null;
  }

  const threadContext =
    coords != null
      ? {
          mode: "place" as const,
          lat: placeLat,
          lng: placeLng,
          label: placeLabel,
        }
      : null;

  const googleMaps = isGoogleMapsConfigured();

  return (
    <div className="flex min-h-full flex-col">
      <SiteHeader />
      <main className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-6 px-4 py-8">
        <NavPills active="locations" />
        <div className="border border-white/80 bg-white px-4 py-3 text-zinc-900 shadow-[4px_4px_0_0_rgba(255,255,255,0.12)]">
          <h1 className="text-sm font-bold uppercase tracking-wide text-zinc-800">
            Locations
          </h1>
          <p className="mt-1 text-sm text-zinc-700">
            Search for any address or coordinates, then discuss what&apos;s happening
            there — same threads and karma as the rest of Comment Protocol.
          </p>
        </div>
        <div className="border border-white/80 bg-white p-4 shadow-[4px_4px_0_0_rgba(255,255,255,0.12)]">
          <LocationsSearch />
        </div>

        {coords && threadContext ? (
          <div className="grid gap-4 lg:grid-cols-2 lg:items-start">
            <div className="space-y-2">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-white/60">
                Map
              </h2>
              <LocationsMapDynamic
                place={{
                  lat: placeLat,
                  lng: placeLng,
                  label: placeLabel,
                }}
              />
              <p className="text-xs text-white/55">
                {googleMaps ? (
                  <>
                    Map data © Google. Geocoding via{" "}
                    <a
                      href="https://developers.google.com/maps/documentation/geocoding"
                      className="text-violet-300 underline"
                      target="_blank"
                      rel="noreferrer"
                    >
                      Google Geocoding API
                    </a>{" "}
                    (with Nominatim fallback when needed).
                  </>
                ) : (
                  <>
                    Tiles © OpenStreetMap contributors. Geocoding via{" "}
                    <a
                      href="https://nominatim.openstreetmap.org/"
                      className="text-violet-300 underline"
                      target="_blank"
                      rel="noreferrer"
                    >
                      Nominatim
                    </a>
                    .
                  </>
                )}
              </p>
            </div>
            <div className="space-y-4">
              <div className="border border-white/30 bg-black/35 px-3 py-2 text-sm text-white/90">
                <span className="text-white/50">Selected · </span>
                <span className="font-medium text-lime-200">
                  {placeLabel || `${placeLat}, ${placeLng}`}
                </span>
              </div>
              <section className="space-y-2">
                <h2 className="text-xs font-semibold uppercase tracking-wider text-white/60">
                  Thread
                </h2>
                <CommentThreadClient
                  nodes={tree}
                  context={threadContext}
                  visualStyle="hn"
                />
              </section>
              <CommentForm
                context={threadContext}
                parentId={parentId}
                visualStyle="hn"
              />
            </div>
          </div>
        ) : (
          <p className="rounded border border-white/20 bg-black/40 px-4 py-6 text-center text-sm text-white/75">
            Use the search box above to pick a place. You can type an address, a
            landmark, or decimal coordinates.
          </p>
        )}
      </main>
    </div>
  );
}
