import { useEffect, useState, type RefObject } from "react";

/**
 * Whether a place on the page is about to be seen, or was: a section that is asked for then doesn't make opening the page slower.
 * `waits`: what stands above it isn't there yet, so where it is now says nothing about where it will be.
 */
export function useNear(place: RefObject<HTMLElement | null>, waits = false) {
  const [near, setNear] = useState(() => typeof IntersectionObserver === "undefined");
  useEffect(() => {
    if (near || waits) return;
    const observer = new IntersectionObserver((entries) => entries.some((entry) => entry.isIntersecting) && setNear(true), { rootMargin: "200px 0px" });
    observer.observe(place.current!);
    return () => observer.disconnect();
  }, [place, near, waits]);
  return near;
}
