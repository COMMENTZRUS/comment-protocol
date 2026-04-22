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
import {
  LOCATIONS_DEFAULT_CENTER,
  parseLatLngQuery,
} from "@/lib/place-key";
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
  const coordsFromQuery = parseLatLngQuery(sp.lat, sp.lng);
  const usingDefaultCenter = coordsFromQuery == null;
  const labelFromQuery =
    typeof sp.label === "string" && sp.label.length > 0 ? sp.label : undefined;

  const replyId =
    typeof sp.reply === "string" && sp.reply.length > 0 ? sp.reply : null;

  const place = await upsertMapPlace(
    coordsFromQuery?.lat ?? LOCATIONS_DEFAULT_CENTER.lat,
    coordsFromQuery?.lng ?? LOCATIONS_DEFAULT_CENTER.lng,
    usingDefaultCenter
      ? LOCATIONS_DEFAULT_CENTER.label
      : labelFromQuery
  );

  const placeLabel =
    place.label ||
    (usingDefaultCenter
      ? LOCATIONS_DEFAULT_CENTER.label
      : labelFromQuery ||
        `${place.lat.toFixed(5)}, ${place.lng.toFixed(5)}`);
  const placeLat = place.lat;
  const placeLng = place.lng;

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
  const tree = buildCommentTree(rows);
  const parentId =
    replyId && rows.some((r) => r.id === replyId) ? replyId : null;

  const threadContext = {
    mode: "place" as const,
    lat: placeLat,
    lng: placeLng,
    label: placeLabel,
  };

  const googleMaps = isGoogleMapsConfigured();
  const mapZoom = usingDefaultCenter ? 12 : 15;

  return (
    <AppShell wide>
      <SiteHeader />
      <NavPills active="locations" />
      <div className="card">
        <h1 className="info-heading text-base">Locations</h1>
        <p className="info-text mt-2">
          The map opens on <strong className="font-semibold">New York City</strong> —
          search to jump anywhere else. Discuss what&apos;s happening at the pin —
          same threads and karma as the rest of Comment Protocol.
        </p>
      </div>
      <div className="card p-4">
        <LocationsSearch />
      </div>

      <div className="card !bg-white !p-0 overflow-hidden">
        <PlaceThreadStrip label={placeLabel} lat={placeLat} lng={placeLng} />
        <div className="border-t-2 border-zinc-900">
          <div className="border-b-2 border-zinc-900 bg-white p-4">
            <h3 className="mb-3 text-xs font-bold uppercase tracking-wider text-zinc-600">
              Map
            </h3>
            <LocationsMapDynamic
              place={{
                lat: placeLat,
                lng: placeLng,
                label: placeLabel,
                zoom: mapZoom,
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
          <div className="flex min-h-0 flex-col gap-3 bg-transparent p-3">
            <div className="flex-1 rounded-md border border-white/25 bg-black/25 px-4 py-4 backdrop-blur-[1px]">
              <h2 className="mb-3 text-xs font-bold uppercase tracking-wider text-zinc-300">
                Discussion
              </h2>
              <CommentThreadClient
                nodes={tree}
                context={threadContext}
                visualStyle="hn"
              />
            </div>
            <div className="rounded-md border border-white/25 bg-black/25 px-4 py-4 backdrop-blur-[1px]">
              <CommentForm
                context={threadContext}
                parentId={parentId}
                visualStyle="hn"
              />
            </div>
          </div>
        </div>
      </div>
    </AppShell>
  );
}
