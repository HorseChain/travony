import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import * as Location from "expo-location";
import { apiRequest } from "@/lib/query-client";
import { useAuth } from "@/hooks/useAuth";

interface RideLite {
  id: string;
  status: string;
}

// A ride counts as "waiting to be picked up" from the moment it's requested
// (pending) through being matched (accepted/arriving). No manual drop-a-pin,
// no call, no text — the rider's phone reports its own position automatically.
const SHARE_STATUSES = new Set(["pending", "accepted", "arriving"]);
const SEND_INTERVAL_MS = 15000;

// Mounted once near the app root (rider app only). The instant a ride is
// requested — by voice through the AI assistant, by typing a destination, or
// by hand on the map — this starts sending the rider's live GPS straight to
// the driver with zero extra taps, no matter which screen the rider is
// currently looking at (assistant chat, map, or elsewhere). It keeps sending
// through acceptance and stops the moment the trip actually starts.
export function useAutoShareRiderLocation() {
  const { user, isAuthenticated } = useAuth();
  const isRider = isAuthenticated && user?.role === "customer";

  const { data: rides } = useQuery<RideLite[]>({
    queryKey: [`/api/rides?customerId=${user?.id}`],
    enabled: isRider && !!user?.id,
    refetchInterval: 8000,
  });

  const activeRide = rides?.find((r) => SHARE_STATUSES.has(r.status)) || null;
  const rideId = activeRide?.id || null;

  useEffect(() => {
    if (!rideId) return;
    let cancelled = false;
    let intervalId: ReturnType<typeof setInterval> | null = null;

    (async () => {
      try {
        const perm = await Location.requestForegroundPermissionsAsync();
        if (perm.status !== "granted" || cancelled) return;

        const sendLocation = async () => {
          try {
            const loc = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
            if (cancelled) return;
            await apiRequest(`/api/rides/${rideId}/rider-location`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ lat: loc.coords.latitude, lng: loc.coords.longitude }),
            });
          } catch {
            // Best-effort — a failed location send must never interrupt the ride.
          }
        };

        sendLocation();
        intervalId = setInterval(sendLocation, SEND_INTERVAL_MS);
      } catch {
        // Permission request failing is non-fatal; the driver still has the
        // originally booked pickup pin to navigate to.
      }
    })();

    return () => {
      cancelled = true;
      if (intervalId) clearInterval(intervalId);
    };
  }, [rideId]);
}
