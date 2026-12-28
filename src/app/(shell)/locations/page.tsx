import { SiteHeader } from "@/components/site-header";
import { AppShell } from "@/components/app-shell";
import { NavPills } from "@/components/nav-pills";
import { CommentThreadClient } from "@/components/comment-thread-client";
import { CommentForm } from "@/components/comment-form";
import { LocationsSearch } from "@/components/locations-search";
import { LocationsMapDynamic } from "@/components/locations-map-dynamic";
import { PlaceThreadStrip } from "@/components/context-thread-strip";
import { PrizePoolPanel } from "@/components/prize-pool-panel";
import { prisma } from "@/lib/prisma";
import { fetchScopedComments } from "@/lib/api-helpers";
import {
  formatPlaceKey,
  LOCATIONS_DEFAULT_CENTER,
  parseLatLngQuery,
  roundCoord,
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
    typeof sp.label === "string"
      ? sp.label.replace(/[\u0000-\u001F\u007F]/g, "").trim().slice(0, 200) || undefined
      : undefined;

  const replyId =
    typeof sp.reply === "string" && sp.reply.length > 0 ? sp.reply : null;

  const rawLat = coordsFromQuery?.lat ?? LOCATIONS_DEFAULT_CENTER.lat;
  const rawLng = coordsFromQuery?.lng ?? LOCATIONS_DEFAULT_CENTER.lng;
  const placeKey = formatPlaceKey(rawLat, rawLng);
  const roundedLat = roundCoord(rawLat);
  const roundedLng = roundCoord(rawLng);

  let place: Awaited<ReturnType<typeof prisma.mapPlace.findUnique>> = null;
  let tree: Awaited<ReturnType<typeof fetchScopedComments>>["tree"] = [];
  let parentId: string | null = null;
  let dbDegraded = false;

  try {
    place = await prisma.mapPlace.findUnique({
      where: { placeKey },
    });
    if (place) {
      const scoped = await fetchScopedComments("mapPlaceId", place.id);
      tree = scoped.tree;
      parentId =
        replyId && scoped.rows.some((r) => r.id === replyId) ? replyId : null;
    }
  } catch (e) {
    console.error("[LocationsPage] DB query failed:", e);
    dbDegraded = true;
  }

  const placeLat = place ? place.lat : roundedLat;
  const placeLng = place ? place.lng : roundedLng;
  const placeLabel =
    (place?.label ? place.label.trim().slice(0, 200) : "") ||
    (usingDefaultCenter
      ? LOCATIONS_DEFAULT_CENTER.label
      : labelFromQuery || `${placeLat.toFixed(5)}, ${placeLng.toFixed(5)}`);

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
        <PrizePoolPanel
          topicType="place"
          topicKey={placeKey}
          label={placeLabel}
          embedded
        />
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
              {dbDegraded ? (
                <p className="mb-3 rounded border border-amber-300/60 bg-amber-950/60 px-3 py-2 text-xs text-amber-200">
                  Comments are temporarily unavailable. Please refresh in a moment.
                </p>
              ) : null}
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
