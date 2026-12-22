export interface PriceAddOn {
  label: string;
  percent: number;
}

/** "Morning rush hour (7–10 am) +15% · Weekend discount -5%", or "" when there are none. */
export function describeAddOns(addOns: PriceAddOn[] | undefined): string {
  return (addOns ?? []).map((a) => `${a.label} ${a.percent > 0 ? "+" : ""}${a.percent}%`).join(" · ");
}
