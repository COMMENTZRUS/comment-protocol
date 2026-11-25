"use client";

import { useEffect, useRef } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";

type MapPlace = { lat: number; lng: number; label?: string; zoom?: number };

function fixLeafletIcons() {
  const proto = L.Icon.Default.prototype as unknown as { _getIconUrl?: unknown };
  delete proto._getIconUrl;
  L.Icon.Default.mergeOptions({
    iconRetinaUrl:
      "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/images/marker-icon-2x.png",
    iconUrl:
      "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/images/marker-icon.png",
    shadowUrl:
      "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/images/marker-shadow.png",
  });
}

function createPopupNode(text: string): HTMLElement {
  const el = document.createElement("span");
  el.textContent = text;
  return el;
}

export function LocationsMap({ place }: { place: MapPlace }) {
  const elRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const markerRef = useRef<L.Marker | null>(null);

  useEffect(() => {
    if (!elRef.current) return;
    const z = place.zoom ?? 15;
    const labelText = place.label || `${place.lat}, ${place.lng}`;
    if (!mapRef.current) {
      fixLeafletIcons();
      const map = L.map(elRef.current, {
        zoomControl: true,
        scrollWheelZoom: true,
      }).setView([place.lat, place.lng], z);
      L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
        attribution: "&copy; OpenStreetMap contributors",
      }).addTo(map);
      const marker = L.marker([place.lat, place.lng]).addTo(map);
      marker.bindPopup(createPopupNode(labelText));
      mapRef.current = map;
      markerRef.current = marker;
    } else {
      const map = mapRef.current;
      const marker = markerRef.current;
      map.setView([place.lat, place.lng], z);
      if (marker) {
        marker.setLatLng([place.lat, place.lng]);
        marker.setPopupContent(createPopupNode(labelText));
      }
    }
  }, [place.lat, place.lng, place.label, place.zoom]);

  useEffect(() => {
    return () => {
      mapRef.current?.remove();
      mapRef.current = null;
      markerRef.current = null;
    };
  }, []);

  return (
    <div
      ref={elRef}
      className="z-0 h-[min(52vh,480px)] w-full min-h-[320px] rounded border border-zinc-400 bg-zinc-200"
    />
  );
}
