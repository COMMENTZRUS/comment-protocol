import { prisma } from "@/lib/prisma";
import { formatPlaceKey, roundCoord } from "@/lib/place-key";

export async function findMapPlace(lat: number, lng: number) {
  const placeKey = formatPlaceKey(lat, lng);
  return prisma.mapPlace.findUnique({ where: { placeKey } });
}

export async function upsertMapPlace(lat: number, lng: number, label?: string) {
  const placeKey = formatPlaceKey(lat, lng);
  const rl = roundCoord(lat);
  const gl = roundCoord(lng);
  const shortLabel = label?.trim().slice(0, 500) ?? "";
  return prisma.mapPlace.upsert({
    where: { placeKey },
    create: {
      placeKey,
      lat: rl,
      lng: gl,
      label: shortLabel,
    },
    update: {},
  });
}
