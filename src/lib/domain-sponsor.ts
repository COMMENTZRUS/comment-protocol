import crypto from "crypto";
import { resolveTxt } from "node:dns/promises";
import { normalizeHostnameInput } from "@/lib/hostname";

const DISALLOWED_TLDS = new Set([
  "local",
  "localhost",
  "internal",
  "lan",
  "home",
  "arpa",
  "invalid",
  "test",
  "localdomain",
]);

/**
 * Public multi-tenant hosting suffixes where individual subdomains are untrusted
 * third-party tenants and MUST NOT be claimed as canonical apex sponsor domains.
 */
const SHARED_HOSTING_SUFFIXES = [
  "github.io",
  "vercel.app",
  "pages.dev",
  "netlify.app",
  "herokuapp.com",
  "appspot.com",
  "workers.dev",
  "railway.app",
  "onrender.com",
  "fly.dev",
  "cloudfront.net",
  "s3.amazonaws.com",
  "blogspot.com",
  "wordpress.com",
  "tumblr.com",
  "medium.com",
] as const;

function isSharedHostingDomain(hostname: string): boolean {
  for (const suffix of SHARED_HOSTING_SUFFIXES) {
    if (hostname === suffix || hostname.endsWith(`.${suffix}`)) {
      return true;
    }
  }
  return false;
}

/**
 * Normalizes a sponsor domain input to its canonical apex hostname (strips protocol, path, port, and leading www.).
 * Rejects private/reserved TLDs, shared multi-tenant hosting suffixes, and IP literals.
 */
export function normalizeSponsorApex(raw: string): string | null {
  const norm = normalizeHostnameInput(raw);
  if (!norm) return null;
  const apex = norm.replace(/^www\./, "");
  if (!apex.includes(".")) return null;
  const labels = apex.split(".");
  const tld = labels[labels.length - 1] ?? "";
  if (DISALLOWED_TLDS.has(tld)) return null;
  // Reject IPv4 and IPv6 literals
  if (/^\d+(?:\.\d+){3}$/.test(apex) || apex.includes(":")) return null;
  if (isSharedHostingDomain(apex)) return null;
  return apex;
}

/**
 * Computes a deterministic, unforgeable DNS TXT verification token for a (hostname, userId) pair.
 * Fails closed (throws) when neither DOMAIN_SPONSOR_HMAC_SECRET nor PRIVY_APP_SECRET is configured.
 */
export function computeDomainVerificationToken(apex: string, userId: string): string {
  const secret =
    process.env.DOMAIN_SPONSOR_HMAC_SECRET?.trim() ||
    process.env.PRIVY_APP_SECRET?.trim() ||
    "";
  if (!secret) {
    throw new Error(
      "Domain sponsor HMAC secret is not configured (set DOMAIN_SPONSOR_HMAC_SECRET)."
    );
  }
  const digest = crypto
    .createHmac("sha256", secret)
    .update(`cp-domain-verify:v1:${apex.toLowerCase()}:${userId}`)
    .digest("hex");
  return digest.slice(0, 24);
}

export function formatTxtRecordValue(token: string): string {
  return `commentprotocol-verify=${token}`;
}

export function getTxtRecordHosts(apex: string): [string, string] {
  return [`_commentprotocol.${apex}`, apex];
}

export function validateSafeHttpsUrl(raw: string): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: "" };
  if (trimmed.length > 300) {
    return { ok: false, error: "CTA URL must be 300 characters or fewer." };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "CTA URL must be a valid https:// URL." };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, error: "CTA URL must start with https://" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "CTA URL cannot include credentials." };
  }
  const host = normalizeSponsorApex(parsed.hostname);
  if (!host) {
    return { ok: false, error: "CTA URL must point to a public domain." };
  }
  return { ok: true, value: parsed.toString() };
}

/**
 * Validates that a sponsor's CTA URL uses `https://` and stays strictly on the
 * verified sponsor hostname or one of its subdomains (blocking phishing off-domain redirects).
 */
export function validateSponsorCtaUrl(
  ctaUrl: string,
  verifiedHostname: string
): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = ctaUrl.trim();
  if (!trimmed) return { ok: true, value: "" };
  const baseCheck = validateSafeHttpsUrl(trimmed);
  if (!baseCheck.ok) return baseCheck;

  const verifiedApex = normalizeSponsorApex(verifiedHostname);
  if (!verifiedApex) {
    return { ok: false, error: "Invalid verified sponsor hostname." };
  }

  const parsed = new URL(baseCheck.value);
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (host !== verifiedApex && !host.endsWith(`.${verifiedApex}`)) {
    return {
      ok: false,
      error: `CTA URL must point to ${verifiedApex} or one of its subdomains.`,
    };
  }
  return { ok: true, value: baseCheck.value };
}

async function resolveTxtWithTimeout(host: string, timeoutMs = 6000): Promise<string[]> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const records = await Promise.race<string[][]>([
      resolveTxt(host),
      new Promise<string[][]>((_, reject) => {
        timer = setTimeout(() => reject(new Error("DNS_TIMEOUT")), timeoutMs);
      }),
    ]);
    return records.map((chunks) => chunks.join("").trim());
  } catch {
    return [];
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export type DnsVerifyResult = {
  matched: boolean;
  matchedHost: string | null;
  expectedValue: string;
  checkedHosts: { host: string; recordCount: number }[];
};

/**
 * Checks live DNS TXT records on both `_commentprotocol.<apex>` and `<apex>`
 * for `commentprotocol-verify=<token>`.
 */
export async function verifyDomainDnsTxt(apex: string, token: string): Promise<DnsVerifyResult> {
  const expectedValue = formatTxtRecordValue(token);
  const hosts = getTxtRecordHosts(apex);
  const checkedHosts: { host: string; recordCount: number }[] = [];

  for (const host of hosts) {
    const values = await resolveTxtWithTimeout(host);
    checkedHosts.push({ host, recordCount: values.length });
    const found = values.some((raw) => {
      const cleaned = raw.replace(/^"+|"+$/g, "").trim();
      return cleaned === expectedValue || cleaned.includes(expectedValue);
    });
    if (found) {
      return {
        matched: true,
        matchedHost: host,
        expectedValue,
        checkedHosts,
      };
    }
  }

  return {
    matched: false,
    matchedHost: null,
    expectedValue,
    checkedHosts,
  };
}

export type SponsorProfileFields = {
  brandName: string;
  description: string;
  ctaLabel: string;
  ctaUrl: string;
  pinnedNote: string;
};

export function sanitizeSponsorProfileInput(
  input: {
    brandName?: unknown;
    description?: unknown;
    ctaLabel?: unknown;
    ctaUrl?: unknown;
    pinnedNote?: unknown;
  },
  existing?: Partial<SponsorProfileFields>,
  verifiedHostname?: string
):
  | {
      ok: true;
      data: SponsorProfileFields;
    }
  | { ok: false; error: string } {
  const resolveField = (
    raw: unknown,
    fallback: string | undefined,
    fieldName: string
  ): { ok: true; value: string } | { ok: false; error: string } => {
    if (raw === undefined) {
      return { ok: true, value: (fallback ?? "").trim() };
    }
    if (raw === null) {
      return { ok: true, value: "" };
    }
    if (typeof raw !== "string") {
      return { ok: false, error: `${fieldName} must be a string.` };
    }
    return { ok: true, value: raw.trim() };
  };

  const brandNameRes = resolveField(input.brandName, existing?.brandName, "Brand name");
  if (!brandNameRes.ok) return brandNameRes;
  const descriptionRes = resolveField(input.description, existing?.description, "Banner description");
  if (!descriptionRes.ok) return descriptionRes;
  const ctaLabelRes = resolveField(input.ctaLabel, existing?.ctaLabel, "CTA button label");
  if (!ctaLabelRes.ok) return ctaLabelRes;
  const ctaUrlRes = resolveField(input.ctaUrl, existing?.ctaUrl, "CTA URL");
  if (!ctaUrlRes.ok) return ctaUrlRes;
  const pinnedNoteRes = resolveField(input.pinnedNote, existing?.pinnedNote, "Pinned note");
  if (!pinnedNoteRes.ok) return pinnedNoteRes;

  const brandName = brandNameRes.value;
  const description = descriptionRes.value;
  const ctaLabel = ctaLabelRes.value;
  const ctaUrlRaw = ctaUrlRes.value;
  const pinnedNote = pinnedNoteRes.value;

  if (brandName.length > 80) {
    return { ok: false, error: "Brand name must be 80 characters or fewer." };
  }
  if (description.length > 280) {
    return { ok: false, error: "Banner description must be 280 characters or fewer." };
  }
  if (ctaLabel.length > 40) {
    return { ok: false, error: "CTA button label must be 40 characters or fewer." };
  }
  if (pinnedNote.length > 600) {
    return { ok: false, error: "Pinned note must be 600 characters or fewer." };
  }
  const urlCheck = verifiedHostname
    ? validateSponsorCtaUrl(ctaUrlRaw, verifiedHostname)
    : validateSafeHttpsUrl(ctaUrlRaw);
  if (!urlCheck.ok) {
    return { ok: false, error: urlCheck.error };
  }
  if (urlCheck.value && !ctaLabel) {
    return { ok: false, error: "Add a short CTA button label when providing a CTA URL." };
  }

  return {
    ok: true,
    data: {
      brandName,
      description,
      ctaLabel: urlCheck.value ? ctaLabel : "",
      ctaUrl: urlCheck.value,
      pinnedNote,
    },
  };
}
