import type { StarObject } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import type { SimbadStarRow } from "@/lib/simbad-tap";
import { simbadFetchByOid } from "@/lib/simbad-tap";
import { constellationOid, getConstellationByOid } from "@/lib/constellations";

export async function upsertStarFromSimbad(row: SimbadStarRow): Promise<StarObject> {
  const label = row.commonName?.trim() ?? "";
  return prisma.starObject.upsert({
    where: { simbadOid: row.simbadOid },
    create: {
      simbadOid: row.simbadOid,
      mainId: row.mainId,
      raDeg: row.raDeg,
      decDeg: row.decDeg,
      otype: row.otype,
      label,
    },
    update: {
      mainId: row.mainId,
      raDeg: row.raDeg,
      decDeg: row.decDeg,
      otype: row.otype,
      ...(label ? { label } : {}),
    },
  });
}

/** Load from DB or SIMBAD by internal oid. */
export async function ensureStarObjectByOid(
  oid: string
): Promise<StarObject | null> {
  const cleaned = oid.trim();
  const constellation = getConstellationByOid(cleaned);
  if (constellation) {
    const constOid = constellationOid(constellation.slug);
    return prisma.starObject.upsert({
      where: { simbadOid: constOid },
      create: {
        simbadOid: constOid,
        mainId: constellation.name,
        raDeg: constellation.raDeg,
        decDeg: constellation.decDeg,
        otype: "Constellation",
        label: "constellation",
      },
      update: {
        mainId: constellation.name,
        raDeg: constellation.raDeg,
        decDeg: constellation.decDeg,
        otype: "Constellation",
        label: "constellation",
      },
    });
  }
  if (!/^\d+$/.test(cleaned)) return null;
  const existing = await prisma.starObject.findUnique({
    where: { simbadOid: cleaned },
  });
  if (existing) return existing;
  const row = await simbadFetchByOid(cleaned);
  if (!row) return null;
  return upsertStarFromSimbad(row);
}
