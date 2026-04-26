export type ConstellationSeed = {
  slug: string;
  name: string;
  raDeg: number;
  decDeg: number;
};

// Constellation centers (approx. ICRS J2000) for SkyView cutouts + thread keys.
export const CONSTELLATIONS: ConstellationSeed[] = [
  { slug: "andromeda", name: "Andromeda", raDeg: 17.0, decDeg: 40.0 },
  { slug: "aquarius", name: "Aquarius", raDeg: 334.0, decDeg: -10.0 },
  { slug: "aquila", name: "Aquila", raDeg: 298.0, decDeg: 3.0 },
  { slug: "aries", name: "Aries", raDeg: 42.0, decDeg: 23.0 },
  { slug: "auriga", name: "Auriga", raDeg: 85.0, decDeg: 42.0 },
  { slug: "bootes", name: "Bootes", raDeg: 220.0, decDeg: 30.0 },
  { slug: "cancer", name: "Cancer", raDeg: 130.0, decDeg: 20.0 },
  { slug: "canis-major", name: "Canis Major", raDeg: 104.0, decDeg: -22.0 },
  { slug: "canis-minor", name: "Canis Minor", raDeg: 113.0, decDeg: 8.0 },
  { slug: "capricornus", name: "Capricornus", raDeg: 315.0, decDeg: -20.0 },
  { slug: "cassiopeia", name: "Cassiopeia", raDeg: 12.0, decDeg: 60.0 },
  { slug: "cygnus", name: "Cygnus", raDeg: 305.0, decDeg: 43.0 },
  { slug: "gemini", name: "Gemini", raDeg: 110.0, decDeg: 22.0 },
  { slug: "hercules", name: "Hercules", raDeg: 255.0, decDeg: 30.0 },
  { slug: "leo", name: "Leo", raDeg: 152.0, decDeg: 15.0 },
  { slug: "libra", name: "Libra", raDeg: 230.0, decDeg: -15.0 },
  { slug: "lyra", name: "Lyra", raDeg: 282.0, decDeg: 37.0 },
  { slug: "orion", name: "Orion", raDeg: 83.0, decDeg: -1.0 },
  { slug: "pegasus", name: "Pegasus", raDeg: 340.0, decDeg: 20.0 },
  { slug: "perseus", name: "Perseus", raDeg: 50.0, decDeg: 40.0 },
  { slug: "pisces", name: "Pisces", raDeg: 10.0, decDeg: 10.0 },
  { slug: "sagitta", name: "Sagitta", raDeg: 294.0, decDeg: 18.0 },
  { slug: "sagittarius", name: "Sagittarius", raDeg: 285.0, decDeg: -28.0 },
  { slug: "scorpius", name: "Scorpius", raDeg: 255.0, decDeg: -30.0 },
  { slug: "taurus", name: "Taurus", raDeg: 67.0, decDeg: 19.0 },
  { slug: "ursa-major", name: "Ursa Major", raDeg: 165.0, decDeg: 55.0 },
  { slug: "ursa-minor", name: "Ursa Minor", raDeg: 230.0, decDeg: 75.0 },
  { slug: "virgo", name: "Virgo", raDeg: 200.0, decDeg: -5.0 },
];

export function constellationOid(slug: string): string {
  return `const:${slug}`;
}

export function getConstellationByOid(oid: string): ConstellationSeed | null {
  const m = /^const:([a-z0-9-]+)$/i.exec(oid.trim());
  if (!m) return null;
  const slug = m[1].toLowerCase();
  return CONSTELLATIONS.find((c) => c.slug === slug) ?? null;
}

export function searchConstellations(q: string): ConstellationSeed[] {
  const t = q.trim().toLowerCase();
  if (!t) return [];
  return CONSTELLATIONS.filter((c) => c.name.toLowerCase().includes(t) || c.slug.includes(t)).slice(0, 25);
}
