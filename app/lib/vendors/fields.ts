import { tr } from "../i18n/t";
/** Vendor detail fields and their labels. Safe to use in the browser. */

/**
 * Business details: sent to the Setu Store team for approval.
 *
 * Three names are kept apart: the seller's own name (a person; it belongs to
 * the sign-in, not to the vendor), the brand name (`displayName`: what
 * customers see on Setu Store) and the company name (the registered name,
 * which may well be the same as the brand name).
 */
export const BUSINESS_TEXT = ["displayName", "companyName", "addressLine", "city", "state", "postalCode"] as const;
export const BUSINESS_FILES = ["gstFileId", "iecFileId", "adCodeFileId"] as const;
export const BUSINESS_FIELDS = [...BUSINESS_TEXT, ...BUSINESS_FILES] as const;

/** Brand details: saved at once. */
export const BRAND_TEXT = ["description", "shortDescription", "minimumOrderValue", "myshopifyDomain"] as const;
export const BRAND_FILES = ["logoFileId", "bannerFileId"] as const;
export const BRAND_FIELDS = [...BRAND_TEXT, ...BRAND_FILES] as const;

export type BusinessField = (typeof BUSINESS_FIELDS)[number];
export type BrandField = (typeof BRAND_FIELDS)[number];
export type FileField = (typeof BUSINESS_FILES)[number] | (typeof BRAND_FILES)[number];

/** Which kind of file each *FileId field holds. */
export const FILE_FIELD_KIND = {
  gstFileId: "gst", iecFileId: "iec", adCodeFileId: "ad_code", logoFileId: "logo", bannerFileId: "banner",
} as const satisfies Record<FileField, string>;

/** Form input name for each file field (e.g. gstFileId → "gstFile"). */
export const fileInputName = (f: FileField) => f.replace(/Id$/, "");

export const FIELD_LABEL: Record<BusinessField | BrandField, string> = {
  get displayName() { return tr("Brand name"); }, get companyName() { return tr("Company name"); }, get addressLine() { return tr("Street address"); }, get city() { return tr("City"); }, get state() { return tr("State"); }, get postalCode() { return tr("PIN code"); },
  get gstFileId() { return tr("GST certificate"); }, get iecFileId() { return tr("IEC certificate"); }, get adCodeFileId() { return tr("AD code letter"); },
  get description() { return tr("Description"); }, get shortDescription() { return tr("Short description"); }, get minimumOrderValue() { return tr("Minimum order value"); },
  get myshopifyDomain() { return tr("Shopify store"); },
  get logoFileId() { return tr("Brand logo"); }, get bannerFileId() { return tr("Brand banner"); },
};

export const SHORT_DESCRIPTION_MAX = 160;

/** Required details a vendor hasn't filled in yet (shown as a reminder). */
export function missingDetails(v: {
  companyName?: string | null; addressLine?: string | null; city?: string | null; state?: string | null; postalCode?: string | null;
  minimumOrderValue?: string | null;
  /** Checked only when given (undefined leaves it out). */
  processingDaysMin?: number | null;
}): string[] {
  const out: string[] = [];
  if (!v.companyName) out.push(tr("company name"));
  if (!v.addressLine || !v.city || !v.state || !v.postalCode) out.push(tr("business address"));
  if (!v.minimumOrderValue) out.push(tr("minimum order value"));
  if (v.processingDaysMin === null) out.push(tr("processing time"));
  return out;
}

/** The signed-in person's own phone number goes in front: an invited person isn't asked for it on the way in. */
export const withPhone = (missing: string[], phone: string | null | undefined): string[] => (phone ? missing : [tr("phone number"), ...missing]);

/**
 * The vendor's own Shopify store, normalised to "<name>.myshopify.com".
 * Accepts the bare name ("setu-store-20"), the full address with or without
 * https://, and an admin URL (admin.shopify.com/store/<name>). A custom
 * domain (setustore.com) is refused with directions to the real address.
 * Empty is fine: the field is optional.
 */
export function cleanShopifyDomain(input: string): { value: string; error?: string } {
  let s = input.trim().toLowerCase();
  if (!s) return { value: "" };
  const admin = s.match(/admin\.shopify\.com\/store\/([a-z0-9][a-z0-9-]*)/);
  if (admin) return { value: `${admin[1]}.myshopify.com` };
  s = s.replace(/^https?:\/\//, "").replace(/^www\./, "").split(/[/?#]/)[0];
  if (!s.includes(".")) s = `${s}.myshopify.com`;
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(s)) {
    return {
      value: "",
      error: tr("Enter the .myshopify.com address, e.g. setu-store-20.myshopify.com — not a custom domain. It's shown in your Shopify admin under Settings → Domains."),
    };
  }
  return { value: s };
}
