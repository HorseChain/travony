import { useQuery } from "@tanstack/react-query";

export interface RidePayment {
  status: "none" | "processing" | "unpaid" | "paid";
  method?: string;
  amount?: number;
  currency?: string;
  walletOk?: boolean;
  cardAvailable?: boolean;
  savedCard?: { label: string } | null;
}

export const ridePaymentKey = (rideId: string) => ["/api/rides", rideId, "payment"];

/** Whether a finished ride is paid. Keeps checking only while money is still outstanding. */
export function useRidePayment(rideId: string | null | undefined, enabled = true) {
  return useQuery<RidePayment>({
    queryKey: ridePaymentKey(rideId || ""),
    enabled: enabled && !!rideId,
    staleTime: 0,
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return status === "unpaid" || status === "processing" ? 6000 : false;
    },
  });
}
