import type { ActionFunctionArgs } from "react-router";
import { requireVendor } from "../lib/portal/context.server";
import { isFilePicked, sniffMime } from "../lib/files/files.server";
import { productAdmin } from "../lib/products/portal.server";
import { ProductError, stageImage } from "../lib/products/shopify.server";
import { uploadTicket } from "../lib/products/vendor.server";
import { canEdit } from "../lib/vendors/team.server";
import { tr } from "../lib/i18n/t";

/**
 * POST /portal/products/upload – one product picture, from the product form.
 * The picture is checked by its content (PNG, JPG or WebP, up to 10 MB) and
 * sent on to Shopify's upload storage; this app keeps no copy. The answer
 * carries a ticket, so a later save can prove the upload was made here, by
 * this vendor.
 */
const MAX_BYTES = 10 * 1024 * 1024;
const TYPES = ["image/png", "image/jpeg", "image/webp"];
const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };
const no = (error: string, status = 400) => Response.json({ ok: false, error }, { status });

export const action = async ({ request }: ActionFunctionArgs) => {
  const me = await requireVendor(request);
  if (!canEdit(me)) return no(tr("You have view access, so you can't add pictures."), 403);
  if (Number(request.headers.get("Content-Length") ?? 0) > MAX_BYTES + 64 * 1024) return no(tr("The picture is too large. The limit is 10 MB."), 413);

  let file: FormDataEntryValue | null;
  try {
    file = (await request.formData()).get("file");
  } catch {
    return no(tr("The picture did not arrive whole. Try again."));
  }
  if (!isFilePicked(file)) return no(tr("Choose a picture."));
  if (file.size > MAX_BYTES) return no(tr("The picture is too large. The limit is 10 MB."), 413);
  const bytes = Buffer.from(await file.arrayBuffer());
  const mime = sniffMime(bytes);
  if (!mime || !TYPES.includes(mime)) return no(tr("A picture must be a PNG, JPG or WebP image."));

  // The name Shopify stores is made here: letters, digits and hyphens, with the extension of what the file really is.
  const stem = file.name.replace(/\.[^.]*$/, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 80) || "picture";
  try {
    const url = await stageImage(await productAdmin(me.shop), { name: `${stem}.${EXT[mime]}`, mime, bytes });
    return Response.json({ ok: true, url, ticket: uploadTicket(me.vendor.id, url) });
  } catch (e) {
    if (!(e instanceof ProductError)) console.error("[vendor-portal] product picture upload failed", e);
    return no(tr("The picture could not be sent to Setu Store just now. Try again in a minute."), 503);
  }
};
