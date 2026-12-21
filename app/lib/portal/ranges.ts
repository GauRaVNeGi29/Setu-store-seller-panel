import { tr } from "../i18n/t";
/** Dashboard periods. Safe to use in the browser. */
export const RANGES = { get "7"() { return tr("Last 7 days"); }, get "30"() { return tr("Last 30 days"); }, get "90"() { return tr("Last 90 days"); }, get all() { return tr("All time"); } } as const;
export type RangeKey = keyof typeof RANGES;
export const isRange = (v: string | null): v is RangeKey => !!v && v in RANGES;
