import { randomBytes } from "node:crypto";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { redirect, useActionData, useLoaderData } from "react-router";
import db from "../db.server";
import { requireVendor } from "../lib/portal/context.server";
import { countryOptions } from "../lib/products/countries";
import { blankForm } from "../lib/products/form";
import { ProductFormUi } from "../lib/products/form-ui";
import { productAdmin } from "../lib/products/portal.server";
import { productTypesOf, saveMyProduct } from "../lib/products/vendor.server";
import { canEdit } from "../lib/vendors/team.server";
import { tr } from "../lib/i18n/t";

/**
 * /portal/products/new – the form for a new product. The page carries a
 * token that becomes the product's id, so a save sent twice makes one product.
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const me = await requireVendor(request);
  if (!canEdit(me)) throw redirect("/portal/products");
  return {
    token: randomBytes(16).toString("hex"), form: blankForm(), productTypes: await productTypesOf(db, me.shop), countries: countryOptions(),
    vendorName: me.vendor.displayName || me.vendor.vendorName,
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const me = await requireVendor(request);
  const fd = await request.formData();
  const intent = fd.get("intent") === "submit" ? "submit" : "draft";
  let form: unknown = null;
  try { form = JSON.parse(String(fd.get("form") ?? "").slice(0, 3_000_000)); } catch { /* answered below */ }
  let graphql;
  try {
    graphql = await productAdmin(me.shop);
  } catch (e) {
    console.error("[vendor-portal] product form could not reach the store", e);
    return { ok: false as const, error: tr("Setu Store could not be reached just now. Nothing was saved. Try again in a few minutes."), errors: undefined };
  }
  const r = await saveMyProduct(db, graphql, me, { id: null, token: String(fd.get("token") ?? ""), form, intent });
  if (r.ok) throw redirect(`/portal/products/${r.id}?done=created`);
  return { ok: false as const, error: r.error, errors: r.errors };
};

export default function NewProduct() {
  const d = useLoaderData<typeof loader>();
  const a = useActionData<typeof action>();
  return (
    <ProductFormUi mode="new" initial={d.form} token={d.token} status={null} vendorName={d.vendorName} productTypes={d.productTypes} countries={d.countries} managed={[]}
      error={a?.error} errors={a?.errors} />
  );
}
