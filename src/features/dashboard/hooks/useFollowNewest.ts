import { useCallback, useEffect, useLayoutEffect, useRef, type WheelEvent } from "react";

// A reader this close to the bottom still counts as following the newest row.
const BOTTOM_SLACK_PX = 24;

/**
 * Keeps a log list showing its newest (bottom) row while rows keep arriving.
 *
 * `scrollRef` goes on the scrolling list and `contentRef` on the element that
 * wraps its rows. Rows use content-visibility, so their real height arrives
 * only after a jump to the bottom has rendered them; watching the wrapper's
 * size pins the list again when that happens, as well as when the window
 * resizes or the hidden view is shown again. Without that second jump the
 * list stopped a few rows short, and the scroll event of that short stop
 * turned following off for good.
 *
 * A scrollable list stops following when its reader scrolls up (`onScroll`,
 * `onWheel`) and resumes when they return to the bottom. A list that is not
 * scrollable leaves both handlers off and always shows its newest row.
 * Changing `resetKey`, such as picking another session's terminal, follows the
 * newest row again.
 */
export function useFollowNewest(resetKey?: unknown) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const followRef = useRef(true);
  // Where the list was last seen: after its last scroll event, or where a jump
  // of our own put it. Only a reader moves it up from there.
  const lastTopRef = useRef(0);

  const showNewest = useCallback(() => {
    const element = scrollRef.current;
    if (!element || !followRef.current) return;
    element.scrollTop = element.scrollHeight;
    lastTopRef.current = element.scrollTop;
  }, []);

  useLayoutEffect(() => {
    followRef.current = true;
  }, [resetKey]);

  // After every commit, before paint, so a new row never shows below the fold.
  useLayoutEffect(showNewest);

  useEffect(() => {
    const element = scrollRef.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    let shownHeight = element.clientHeight;
    const observer = new ResizeObserver(() => {
      // A hidden view loses its scroll offset; showing it again starts from
      // the newest row rather than the oldest.
      if (shownHeight === 0 && element.clientHeight > 0) followRef.current = true;
      shownHeight = element.clientHeight;
      showNewest();
    });
    observer.observe(element);
    if (contentRef.current) observer.observe(contentRef.current);
    return () => observer.disconnect();
  }, [showNewest]);

  const onScroll = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    const top = element.scrollTop;
    if (element.scrollHeight - top - element.clientHeight <= BOTTOM_SLACK_PX) {
      followRef.current = true;
    } else if (top < lastTopRef.current) {
      followRef.current = false;
    }
    lastTopRef.current = top;
  }, []);

  // A wheel step up leaves the newest row before its scroll event arrives;
  // while a process prints quickly, the next line would otherwise pin the list
  // back to the bottom first and the step would be lost.
  const onWheel = useCallback((event: WheelEvent<HTMLDivElement>) => {
    const element = event.currentTarget;
    if (event.deltaY < 0 && element.scrollHeight > element.clientHeight + 1) {
      followRef.current = false;
    }
  }, []);

  return { scrollRef, contentRef, onScroll, onWheel };
}
