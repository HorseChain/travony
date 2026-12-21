/**
 * One place that turns an amount and a currency code into text.
 * Intl knows each currency's decimals (AED 2, JPY 0), so every fare fits the
 * same fixed-height card in any country. Falls back to "CODE 0.00" when the
 * runtime has no Intl support or the code is unknown.
 */
export function formatMoney(amount: number | string | null | undefined, currency?: string | null): string {
  const n = Number(amount);
  if (!Number.isFinite(n)) return "";
  const code = (currency || "").trim().toUpperCase();
  if (/^[A-Z]{3}$/.test(code)) {
    try {
      return new Intl.NumberFormat(undefined, {
        style: "currency",
        currency: code,
        currencyDisplay: "code",
      }).format(n);
    } catch {
      // fall through to the plain format below
    }
  }
  return `${code} ${n.toFixed(2)}`.trim();
}
