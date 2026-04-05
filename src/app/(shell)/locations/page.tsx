import { SiteHeader } from "@/components/site-header";
import { AppShell } from "@/components/app-shell";
import { NavPills } from "@/components/nav-pills";
import { CommentThreadClient } from "@/components/comment-thread-client";
import { CommentForm } from "@/components/comment-form";
import { LocationsSearch } from "@/components/locations-search";
import { LocationsMapDynamic } from "@/components/locations-map-dynamic";
import { PlaceThreadStrip } from "@/components/context-thread-strip";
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
      where: {
        mapPlaceId: place.id,
        domainId: null,
        starObjectId: null,
        kalshiMarketId: null,
        chainTransactionId: null,
      },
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
    <AppShell wide>
      <SiteHeader />
      <NavPills active="locations" />
      <div className="card">
        <h1 className="info-heading text-base">Locations</h1>
        <p className="info-text mt-2">
          Search for any address or coordinates, then discuss what&apos;s happening
          there — same threads and karma as the rest of Comment Protocol.
        </p>
      </div>
      <div className="card p-4">
        <LocationsSearch />
      </div>

        {coords && threadContext ? (
          <div className="card !bg-white !p-0 overflow-hidden">
            <PlaceThreadStrip
              label={placeLabel}
              lat={placeLat}
              lng={placeLng}
            />
            <div className="grid gap-0 border-t-2 border-zinc-900 lg:grid-cols-2">
              <div className="border-b-2 border-zinc-900 bg-white p-4 lg:border-b-0 lg:border-r-2">
                <h3 className="mb-3 text-xs font-bold uppercase tracking-wider text-zinc-600">
                  Map
                </h3>
                <LocationsMapDynamic
                  place={{
                    lat: placeLat,
                    lng: placeLng,
                    label: placeLabel,
                  }}
                />
                <p className="mt-3 text-xs text-zinc-500">
                  {googleMaps ? (
                    <>
                      Map data © Google. Geocoding via{" "}
                      <a
                        href="https://developers.google.com/maps/documentation/geocoding"
                        className="font-semibold text-zinc-900 underline"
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
                        className="font-semibold text-zinc-900 underline"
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
              <div className="flex min-h-0 flex-col bg-[#f6f6ef]">
                <div className="flex-1 border-b-2 border-zinc-900 px-4 py-4">
                  <h2 className="mb-3 text-xs font-bold uppercase tracking-wider text-zinc-600">
                    Discussion
                  </h2>
                  <CommentThreadClient
                    nodes={tree}
                    context={threadContext}
                    visualStyle="hn"
                  />
                </div>
                <div className="px-4 py-4">
                  <CommentForm
                    context={threadContext}
                    parentId={parentId}
                    visualStyle="hn"
                  />
                </div>
              </div>
            </div>
          </div>
        ) : (
          <p className="panel-dark">
            Use the search box above to pick a place. You can type an address, a
            landmark, or decimal coordinates.
          </p>
        )}
    </AppShell>
  );
}
