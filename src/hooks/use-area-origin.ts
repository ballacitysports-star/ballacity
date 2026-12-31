import { useLayoutEffect, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useAuth } from "@/hooks/use-auth";
import { areaName, keepAreaPoint, knownAreaPoint } from "@/lib/area-point";
import { setAreaOrigin, useUserLocation } from "@/lib/geo";
import { geocodeAddress } from "@/lib/geocode.functions";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Measures distances from the member's own city (the one on their profile) while this browser has no position.
 *
 * A page that shows distances calls this once with the city it has; every distance on it then reads the one origin in
 * src/lib/geo.ts, so a list never asks once for each card. Nothing waits for it: without an answer there is no origin,
 * as before. A lookup that failed is not repeated by the next page.
 *
 * Whether it failed: then nothing is measured from the city, and a page must not name it as the place it measures from.
 */
export function useAreaOrigin(city: string | null | undefined): boolean {
  const { user } = useAuth();
  const { coords } = useUserLocation();
  const geocode = useServerFn(geocodeAddress);
  const text = (city ?? "").trim();
  const userId = user?.id;
  const known = useMemo(() => (text.length > 1 ? knownAreaPoint(text) : null), [text]);
  const { data, isError } = useQuery({
    // The key other screens look a city up with: one answer for all.
    queryKey: ["geocode-city", text.toLowerCase()],
    queryFn: () => geocode({ data: { address: text } }),
    enabled: !!userId && !coords && !known && text.length > 1,
    staleTime: DAY_MS,
    gcTime: DAY_MS,
    retry: 1,
    retryOnMount: false,
  });
  const lat = known?.lat ?? data?.lat;
  const lng = known?.lng ?? data?.lng;

  // Before the page is drawn, so that its cards do not change under the eye.
  useLayoutEffect(() => {
    // Who is here, or which city is theirs, is not known yet: that says nothing about the one another page set.
    if (!userId || city === undefined) return;
    if (lat == null || lng == null) return setAreaOrigin(null);
    if (!known) keepAreaPoint(text, { lat, lng });
    setAreaOrigin({ coords: { lat, lng }, label: areaName(text) });
  }, [userId, city, text, known, lat, lng]);

  return isError;
}
