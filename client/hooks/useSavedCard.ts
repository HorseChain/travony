import { useCallback, useState } from "react";
import * as WebBrowser from "expo-web-browser";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/query-client";

export interface SavedCardInfo {
  brand: string;
  last4: string;
  label: string;
}

interface CardStatus {
  available: boolean;
  card: SavedCardInfo | null;
  topupCurrency: string;
}

const KEY = ["/api/payments/card"];

/**
 * The rider's saved card. Adding a card opens Stripe's own card page in the browser;
 * when the rider comes back we ask the server to re-read the card from Stripe.
 */
export function useSavedCard(enabled = true) {
  const queryClient = useQueryClient();
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const status = useQuery<CardStatus>({ queryKey: KEY, enabled });

  const addCard = useCallback(async (): Promise<SavedCardInfo | null> => {
    setAdding(true);
    setAddError(null);
    try {
      const { url } = await apiRequest("/api/payments/card/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client: "app" }),
      });
      await WebBrowser.openBrowserAsync(url);
      const { card } = await apiRequest("/api/payments/card/refresh", { method: "POST" });
      queryClient.setQueryData<CardStatus>(KEY, (old) => (old ? { ...old, card } : old));
      queryClient.invalidateQueries({ queryKey: KEY });
      if (!card) setAddError("No card was saved.");
      return card;
    } catch (e: any) {
      setAddError(e?.message || "Could not add a card.");
      return null;
    } finally {
      setAdding(false);
    }
  }, [queryClient]);

  return {
    available: status.data?.available ?? false,
    card: status.data?.card ?? null,
    topupCurrency: status.data?.topupCurrency ?? "AED",
    loading: status.isLoading,
    adding,
    addError,
    addCard,
  };
}
