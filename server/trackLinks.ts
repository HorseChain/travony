/** Public guest tracking link: https://noderoad.net/track/<unguessable token>. */
export function publicSiteUrl(): string {
  return (process.env.PUBLIC_SITE_URL || "https://noderoad.net").replace(/\/+$/, "");
}

export function publicTrackUrl(shareToken: string | null | undefined): string | null {
  return shareToken ? `${publicSiteUrl()}/track/${shareToken}` : null;
}
