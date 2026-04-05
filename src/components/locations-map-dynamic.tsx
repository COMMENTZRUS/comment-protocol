"use client";

import dynamic from "next/dynamic";

type MapPlace = { lat: number; lng: number; label?: string; zoom?: number };

const loadingShell = (
  <div className="flex h-[min(52vh,480px)] min-h-[320px] w-full items-center justify-center rounded border border-zinc-400 bg-zinc-300/80 text-sm text-zinc-600">
    Loading map…
  </div>
);

const DynLeaflet = dynamic(
  () => import("@/components/locations-map").then((m) => m.LocationsMap),
  { ssr: false, loading: () => loadingShell }
);

const DynGoogle = dynamic(
  () =>
    import("@/components/locations-google-map").then((m) => m.LocationsGoogleMap),
  { ssr: false, loading: () => loadingShell }
);

function useGoogleMapsEnabled() {
  return Boolean(process.env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY?.trim());
}

export function LocationsMapDynamic({ place }: { place: MapPlace }) {
  const google = useGoogleMapsEnabled();
  if (google) return <DynGoogle place={place} />;
  return <DynLeaflet place={place} />;
}
