import { useEffect, useState } from "react";
import { dayNumber } from "@/lib/format";

/**
 * The calendar day it is in the app's zone (dayNumber), for a page that sorts games by "today". It moves on while the
 * page stays open past midnight, and is looked at again when someone comes back to a page left open since yesterday.
 */
export function useAppDay(): number {
  const [day, setDay] = useState(() => dayNumber(Date.now()));
  useEffect(() => {
    const look = () => setDay(dayNumber(Date.now()));
    look();
    const timer = setInterval(look, 60_000);
    document.addEventListener("visibilitychange", look);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", look);
    };
  }, []);
  return day;
}
