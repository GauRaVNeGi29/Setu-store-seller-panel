import { tm, tr } from "../i18n/t";
/** Upload rules per kind of file. Safe to use in the browser (for hints and the file picker). */

export type FileKindName = "gst" | "iec" | "ad_code" | "logo" | "banner";

const MB = 1024 * 1024;
// `accepts` is copied into each rule below, so it is marked here and put through tr() where it is shown.
const DOC = { mimes: ["application/pdf", "image/jpeg", "image/png"], accepts: tm("a PDF, JPG or PNG"), accept: "application/pdf,image/jpeg,image/png,.pdf,.jpg,.jpeg,.png", maxBytes: 5 * MB };
const IMG = { mimes: ["image/png", "image/jpeg", "image/webp"], accepts: tm("a PNG, JPG or WebP image"), accept: "image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp" };

export const FILE_RULES: Record<FileKindName, { label: string; mimes: string[]; accepts: string; accept: string; maxBytes: number; hint: string }> = {
  gst: { get label() { return tr("GST certificate"); }, ...DOC, get hint() { return tr("PDF, JPG or PNG, up to 5 MB."); } },
  iec: { get label() { return tr("IEC certificate"); }, ...DOC, get hint() { return tr("Import Export Code certificate. PDF, JPG or PNG, up to 5 MB."); } },
  ad_code: { get label() { return tr("AD code letter"); }, ...DOC, get hint() { return tr("Authorised Dealer code letter from your bank. PDF, JPG or PNG, up to 5 MB."); } },
  logo: { get label() { return tr("Brand logo"); }, ...IMG, maxBytes: 2 * MB, get hint() { return tr("Shown as a small circle beside your name on your product pages, so use your symbol rather than the full name and tagline. Square, at least 512 × 512 px. PNG, JPG or WebP, up to 2 MB."); } },
  banner: { get label() { return tr("Brand banner"); }, ...IMG, maxBytes: 5 * MB, get hint() { return tr("Wide image, about 1600 × 500 px. PNG, JPG or WebP, up to 5 MB."); } },
};
