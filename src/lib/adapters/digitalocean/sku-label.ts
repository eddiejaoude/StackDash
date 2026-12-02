/*
 * The format of a DigitalOcean SKU's daily spend metric: its key prefix, and the separator its
 * label puts between the name and the SKU id. The adapter writes it (`skuSpendLabel` in ./index)
 * and the trend charts read it back (`buildTrends` in src/lib/dashboard/trends.ts). Dependency
 * free, so pure reductions can import it without the adapter's fetch code, OAuth, and schemas.
 */

export const SKU_METRIC_PREFIX = "digitalocean.daily_spend.sku_";
// Ends a SKU's name in its label, before the SKU id; `skuLabelParts` splits a label at the last one.
export const SKU_ID_SEPARATOR = ", SKU ";

/**
 * A SKU label's two parts, which the trend chart shows apart: the name, as its title, and the SKU
 * id, as secondary text. Null for any other metric, and for a SKU label with no name ("Daily spend
 * on SKU 1-DO-DROP-0109", also what a stored day says until a sync stores it again), whose title
 * already shows the id. Only `skuSpendLabel` writes these labels, and it puts the separator and
 * the SKU id after the name, so the last separator is its own even when a description holds one.
 */
export function skuLabelParts(metricKey: string, label: string): Readonly<{ name: string; sku: string }> | null {
  if (!metricKey.startsWith(SKU_METRIC_PREFIX)) return null;
  const at = label.lastIndexOf(SKU_ID_SEPARATOR);
  if (at <= 0) return null;
  const sku = label.slice(at + SKU_ID_SEPARATOR.length);
  return sku === "" ? null : { name: label.slice(0, at), sku };
}
