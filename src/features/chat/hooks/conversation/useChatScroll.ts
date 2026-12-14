import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { ChatHistoryMessage } from '@/shared/api/types/conversations';
import type { ChatPhase } from '../../lib/send/chatSendTypes';

/**
 * `logKey` names the log on screen: it changes when another conversation is
 * shown, or when a conversation's log is shown again after it was hidden, and
 * is empty while nothing is shown.
 */
export function useChatScroll(viewMessages: ChatHistoryMessage[], visiblePhase: ChatPhase, atBottomRef: RefObject<boolean>, logKey = '') {
  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollViewportRef = useRef<{ width: number; height: number } | null>(null);
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  // Where the view was last seen: after the last scroll event, or where a jump
  // of our own put it. A reader's scroll always moves the view; the event a
  // jump of our own fires does not move it from the position recorded here.
  const lastScrollTopRef = useRef(0);
  const pinToBottom = useCallback((element: HTMLDivElement, behavior: ScrollBehavior = 'auto') => {
    if (typeof element.scrollTo !== 'function') return;
    element.scrollTo({ top: element.scrollHeight, behavior });
    lastScrollTopRef.current = element.scrollTop;
  }, []);

  // An empty idle conversation shows its guidance from the top; like the
  // message effect below, resizing does not pin it to the bottom.
  const followLatestRef = useRef(false);
  followLatestRef.current = viewMessages.length > 0 || visiblePhase !== 'idle';
  useLayoutEffect(() => {
    atBottomRef.current = true;
    setShowScrollToBottom(false);
    const element = scrollRef.current;
    if (element && followLatestRef.current) pinToBottom(element);
  }, [logKey, atBottomRef, pinToBottom]);

  useEffect(() => {
    const element = scrollRef.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    scrollViewportRef.current = { width: element.clientWidth, height: element.clientHeight };
    // Keep the latest reply in view when a window or composer changes size, or
    // when the content grows without a new message or token: completed
    // messages use content-visibility, so their real height arrives only after
    // a jump to the bottom has rendered them, and images, highlighted code and
    // expanded reasoning settle later still. A reader who scrolled into
    // history retains their place.
    const observer = new ResizeObserver(() => {
      scrollViewportRef.current = { width: element.clientWidth, height: element.clientHeight };
      if (atBottomRef.current && followLatestRef.current) pinToBottom(element);
    });
    observer.observe(element);
    if (element.firstElementChild) observer.observe(element.firstElementChild);
    return () => observer.disconnect();
  }, [logKey, atBottomRef, pinToBottom]);

  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    // A wheel step up leaves the latest message before its scroll event
    // arrives: during a fast reply the next token would otherwise pin the view
    // back to the bottom first, and the step would be lost.
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY >= 0 || !atBottomRef.current || element.scrollHeight <= element.clientHeight + 1) return;
      atBottomRef.current = false;
      setShowScrollToBottom(true);
    };
    element.addEventListener('wheel', onWheel, { passive: true });
    return () => element.removeEventListener('wheel', onWheel);
  }, [logKey, atBottomRef]);

  useEffect(() => {
    const element = scrollRef.current;
    if (!element || !atBottomRef.current || (viewMessages.length === 0 && visiblePhase === 'idle')) return;
    const frame = window.requestAnimationFrame(() => {
      if (atBottomRef.current) pinToBottom(element);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [viewMessages, visiblePhase, atBottomRef, pinToBottom]);

  const onDraftRendered = useCallback(() => {
    const element = scrollRef.current;
    if (element && atBottomRef.current) pinToBottom(element);
  }, [atBottomRef, pinToBottom]);
  const onScrollAtBottomChange = useCallback((atBottom: boolean) => {
    const element = scrollRef.current;
    const viewport = scrollViewportRef.current;
    const scrollTop = element?.scrollTop ?? 0;
    const movedUp = scrollTop < lastScrollTopRef.current;
    lastScrollTopRef.current = scrollTop;
    // Resizing can emit scroll before ResizeObserver restores the bottom.
    if (element && viewport && (element.clientWidth !== viewport.width || element.clientHeight !== viewport.height)) return;
    // A move up leaves the latest message unless the view still touches the
    // very bottom (content that shrank pulls the view up with it), so even a
    // small wheel step up during a fast reply is not pulled back down.
    // Reaching the bottom area follows again. Anything else changes nothing:
    // a jump of our own that landed before the content below it reached its
    // real height, or a smooth jump still under way, keeps following, and the
    // content observer above finishes the jump.
    const follow = movedUp && element ? element.scrollHeight - scrollTop - element.clientHeight <= 1 : atBottom;
    if (!movedUp && !atBottom) return;
    atBottomRef.current = follow;
    setShowScrollToBottom(!follow);
  }, [atBottomRef]);
  const scrollToBottom = useCallback(() => {
    const element = scrollRef.current;
    atBottomRef.current = true;
    setShowScrollToBottom(false);
    if (!element) return;
    const reduce = document.documentElement.classList.contains('app-reduce-motion')
      || (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    pinToBottom(element, reduce ? 'auto' : 'smooth');
  }, [atBottomRef, pinToBottom]);
  // Sending from the composer returns a reader who scrolled into history to
  // the latest message at once, so the new prompt and its reply stay in view.
  const followLatest = useCallback(() => {
    atBottomRef.current = true;
    setShowScrollToBottom(false);
    const element = scrollRef.current;
    if (element) pinToBottom(element);
  }, [atBottomRef, pinToBottom]);

  return { scrollRef, onDraftRendered, onScrollAtBottomChange, showScrollToBottom, scrollToBottom, followLatest };
}
