import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ComponentPropsWithoutRef, type ReactNode, type RefObject } from "react";
import { flushSync } from "react-dom";
import Icon, { type IconName } from "../display/Icon";

interface PageSection {
  id: string;
  label: string;
  icon?: IconName;
  /** A count or a state, shown at the end of the line beside the page. */
  detail?: ReactNode;
  /** Listed only above a narrow page; the list beside a wide one shows it in `extra`. */
  narrowOnly?: boolean;
}

export interface SectionNavigation {
  /** Name of the page the sections belong to. */
  title: string;
  label: string;
  items: readonly PageSection[];
  current: string;
  onSelect: (id: string) => void;
  /** More of the same list, such as the servers under their heading. Only beside a wide page. */
  extra?: ReactNode;
  /**
   * The section chosen with its button. Each page draws its own list of buttons,
   * so the one used disappears and its counterpart has to take the focus.
   */
  focusTarget?: RefObject<string | null>;
}

/** The sections of the page on screen. The app shell provides them, since pages do not know each other. */
export const SectionNavigationContext = createContext<SectionNavigation | null>(null);

/** Room for the list (208px), the gap and a body that still fits its rows. */
const WIDE_PAGE = 720;

export interface PageFrameState {
  ref: (element: HTMLElement | null) => (() => void) | undefined;
  /** The page has room for its list beside the body. */
  wide: boolean;
}

/**
 * Whether the page is wide enough for a list beside its body. The status panel
 * folds without resizing the window, so the page measures itself.
 */
export function usePageFrame(): PageFrameState {
  const [wide, setWide] = useState(false);
  const ref = useCallback((element: HTMLElement | null) => {
    if (!element) return undefined;
    const fits = () => {
      const style = getComputedStyle(element);
      const room = element.clientWidth - (Number.parseFloat(style.paddingInlineStart) || 0) - (Number.parseFloat(style.paddingInlineEnd) || 0);
      // A hidden page has no width; it keeps the layout it had.
      return element.clientWidth > 0 ? room >= WIDE_PAGE : null;
    };
    const first = fits();
    if (first !== null) setWide(first);
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(() => {
      const next = fits();
      // Drawn before the frame that shows the new width.
      if (next !== null) flushSync(() => setWide(next));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return { ref, wide };
}

function SectionButton({ item, current, onSelect }: { item: PageSection; current: boolean; onSelect: (id: string) => void }) {
  const detailId = useId();
  return (
    <button
      type="button"
      className="app-nav-item"
      aria-label={item.label}
      aria-describedby={item.detail ? detailId : undefined}
      aria-current={current ? "page" : undefined}
      onClick={() => onSelect(item.id)}
    >
      {item.icon && <Icon name={item.icon} size={16} />}
      <span className="app-nav-item__label">{item.label}</span>
      {item.detail && <span id={detailId} className="app-nav-item__detail">{item.detail}</span>}
    </button>
  );
}

interface PageFrameProps extends Omit<ComponentPropsWithoutRef<"div">, "title"> {
  frame: PageFrameState;
  /** The page's name, or its section's when the page has several. */
  title: string;
  /** A short fact beside the title. */
  note?: ReactNode;
  actions?: ReactNode;
  /** Sections the page switches itself; otherwise the app shell's. */
  sections?: SectionNavigation;
  /** The rest of the list beside a wide page, under its sections. */
  side?: ReactNode;
}

/**
 * The shared shape of a page: its name and actions on one line, and under it
 * the list that chooses what the body shows. Only the body scrolls beside the
 * list; a narrow page puts the sections above the body and scrolls as a whole.
 */
export default function PageFrame({ frame, title, note, actions, sections, side, className, children, ...rest }: PageFrameProps) {
  const provided = useContext(SectionNavigationContext);
  const navigation = sections ?? provided;
  const column = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const { wide } = frame;
  useLayoutEffect(() => {
    const element = body.current;
    if (wide && element?.clientWidth) element.style.setProperty("--scrollbar-width", `${element.offsetWidth - element.clientWidth}px`);
  }, [wide]);
  useEffect(() => {
    const target = navigation?.focusTarget;
    if (!target?.current || column.current?.closest("[hidden]")) return;
    const listed = navigation!.items.some((item) => item.id === target.current);
    if (listed && target.current !== navigation!.current) return;
    const button = column.current?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!button) return;
    target.current = null;
    button.focus();
  }, [navigation]);
  const items = navigation?.items.filter((item) => !(wide && item.narrowOnly));
  const hasSide = Boolean(navigation) || Boolean(side);
  return (
    <div {...rest} ref={frame.ref} className={`app-page-scroll${hasSide ? " app-page-frame" : ""}${className ? ` ${className}` : ""}`} data-wide={wide && hasSide ? "" : undefined}>
      <header className="app-page-header">
        <h1 className="app-page-title">{navigation ? <>{navigation.title}<span className="sr-only">: {title}</span></> : title}</h1>
        {note && <span className="app-page-note">{note}</span>}
        {actions && <div className="app-page-actions">{actions}</div>}
      </header>
      {hasSide ? (
        <div className="app-page-columns">
          <div ref={column} className="app-page-side">
            {navigation && (
              <nav className="app-section-nav" aria-label={navigation.label}>
                {items!.map((item) => <SectionButton key={item.id} item={item} current={item.id === navigation.current} onSelect={navigation.onSelect} />)}
                {wide && navigation.extra}
              </nav>
            )}
            {side}
          </div>
          <div ref={body} className="app-page-body">{children}</div>
        </div>
      ) : children}
    </div>
  );
}
