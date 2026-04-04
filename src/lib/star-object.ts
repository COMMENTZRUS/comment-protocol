import type { StarObject } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import type { SimbadStarRow } from "@/lib/simbad-tap";
import { simbadFetchByOid } from "@/lib/simbad-tap";

export async function upsertStarFromSimbad(row: SimbadStarRow): Promise<StarObject> {
  return prisma.starObject.upsert({
    where: { simbadOid: row.simbadOid },
    create: {
      simbadOid: row.simbadOid,
      mainId: row.mainId,
      raDeg: row.raDeg,
      decDeg: row.decDeg,
      otype: row.otype,
      label: "",
    },
    update: {
      mainId: row.mainId,
      raDeg: row.raDeg,
      decDeg: row.decDeg,
      otype: row.otype,
    },
  });
}

/** Load from DB or SIMBAD by internal oid. */
export async function ensureStarObjectByOid(
  oid: string
): Promise<StarObject | null> {
  if (!/^\d+$/.test(oid)) return null;
  const existing = await prisma.starObject.findUnique({
    where: { simbadOid: oid },
  });
  if (existing) return existing;
  const row = await simbadFetchByOid(oid);
  if (!row) return null;
  return upsertStarFromSimbad(row);
}
