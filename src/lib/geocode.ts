import {
  formatPlaceKey,
  roundCoord,
  tryParseCoordinatePair,
} from "@/lib/place-key";

export type GeocodeHit = {
  lat: number;
  lng: number;
  label: string;
  placeKey: string;
};

type NominatimItem = {
  lat: string;
  lon: string;
  display_name: string;
};

function nominatimUserAgent() {
  return (
    process.env.NOMINATIM_USER_AGENT?.trim() ||
    "CommentProtocol/1.0 (https://github.com/comment-protocol; dev)"
  );
}

/** Server-side Geocoding API; prefer secret key, else public (available on Vercel). */
function googleGeocodingKey(): string {
  return (
    process.env.GOOGLE_MAPS_API_KEY?.trim() ||
    process.env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY?.trim() ||
    ""
  );
}

async function geocodeGoogle(trimmed: string): Promise<GeocodeHit[] | null> {
  const key = googleGeocodingKey();
  if (!key) return null;

  const url = new URL("https://maps.googleapis.com/maps/api/geocode/json");
  url.searchParams.set("address", trimmed);
  url.searchParams.set("key", key);

  const res = await fetch(url.toString(), {
    next: { revalidate: 0 },
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`Google Geocoding HTTP ${res.status}`);

  const data = (await res.json()) as {
    status: string;
    results?: {
      formatted_address: string;
      geometry: { location: { lat: number; lng: number } };
    }[];
  };

  if (data.status === "ZERO_RESULTS") return [];
  if (data.status !== "OK" || !Array.isArray(data.results)) {
    throw new Error(`Google Geocoding: ${data.status}`);
  }

  return data.results.map((r) => {
    const lat = roundCoord(r.geometry.location.lat);
    const lng = roundCoord(r.geometry.location.lng);
    return {
      lat,
      lng,
      label: r.formatted_address,
      placeKey: formatPlaceKey(lat, lng),
    };
  });
}

export async function geocodeSearch(query: string): Promise<GeocodeHit[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];

  const coords = tryParseCoordinatePair(trimmed);
  if (coords) {
    const lat = roundCoord(coords.lat);
    const lng = roundCoord(coords.lng);
    return [
      {
        lat,
        lng,
        label: `${lat}, ${lng}`,
        placeKey: formatPlaceKey(lat, lng),
      },
    ];
  }

  if (googleGeocodingKey()) {
    try {
      const g = await geocodeGoogle(trimmed);
      if (g !== null && g.length > 0) return g;
    } catch {
      // fall through to Nominatim
    }
  }

  const url = new URL("https://nominatim.openstreetmap.org/search");
  url.searchParams.set("q", trimmed);
  url.searchParams.set("format", "json");
  url.searchParams.set("limit", "8");

  const res = await fetch(url.toString(), {
    headers: {
      "User-Agent": nominatimUserAgent(),
      Accept: "application/json",
    },
    next: { revalidate: 0 },
    signal: AbortSignal.timeout(8_000),
  });

  if (!res.ok) {
    throw new Error(`Geocoder HTTP ${res.status}`);
  }

  const data = (await res.json()) as NominatimItem[];
  if (!Array.isArray(data)) return [];

  return data.map((item) => {
    const lat = roundCoord(Number(item.lat));
    const lng = roundCoord(Number(item.lon));
    return {
      lat,
      lng,
      label: item.display_name,
      placeKey: formatPlaceKey(lat, lng),
    };
  });
}
