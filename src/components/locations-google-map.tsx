"use client";

import { GoogleMap, Marker, useJsApiLoader } from "@react-google-maps/api";

type MapPlace = { lat: number; lng: number; label?: string; zoom?: number };

const containerStyle = {
  width: "100%",
  height: "min(52vh, 480px)",
  minHeight: "320px",
};

export function LocationsGoogleMap({ place }: { place: MapPlace }) {
  const apiKey = process.env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY ?? "";

  const { isLoaded, loadError } = useJsApiLoader({
    id: "comment-protocol-google-maps",
    googleMapsApiKey: apiKey,
    version: "weekly",
  });

  if (!apiKey.trim()) {
    return (
      <div className="flex h-[min(52vh,480px)] min-h-[320px] w-full items-center justify-center rounded border border-zinc-400 bg-zinc-200 text-sm text-zinc-600">
        Missing NEXT_PUBLIC_GOOGLE_MAPS_API_KEY
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="flex h-[min(52vh,480px)] min-h-[320px] w-full items-center justify-center rounded border border-red-300 bg-red-50 px-4 text-center text-sm text-red-800">
        Could not load Google Maps. Check the API key and enabled APIs (Maps JavaScript API).
      </div>
    );
  }

  if (!isLoaded) {
    return (
      <div className="flex h-[min(52vh,480px)] min-h-[320px] w-full items-center justify-center rounded border border-zinc-400 bg-zinc-300/80 text-sm text-zinc-600">
        Loading map…
      </div>
    );
  }

  const center = { lat: place.lat, lng: place.lng };
  const zoom = place.zoom ?? 15;

  return (
    <div className="overflow-hidden rounded border border-zinc-400">
      <GoogleMap
        mapContainerStyle={containerStyle}
        center={center}
        zoom={zoom}
        options={{
          mapTypeControl: true,
          streetViewControl: true,
          fullscreenControl: true,
        }}
      >
        <Marker position={center} title={place.label || `${place.lat}, ${place.lng}`} />
      </GoogleMap>
    </div>
  );
}
