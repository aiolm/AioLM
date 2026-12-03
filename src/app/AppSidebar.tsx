import type { RefObject } from "react";
import { version } from "../../package.json";
import { useI18n } from "../shared/i18n/i18n";
import { AioMark } from "../shared/ui/AppIcons";
import { navigationGroups, navigationText, type ViewId } from "./navigation";

interface AppSidebarProps {
  view: ViewId;
  labelFor: (id: ViewId) => string;
  navigate: (next: ViewId) => void;
  sidebarCollapsed: boolean;
  onToggleSidebar: () => void;
  menuRef: RefObject<HTMLDialogElement | null>;
  onCloseMenu: () => void;
}

export default function AppSidebar({
  view,
  labelFor,
  navigate,
  sidebarCollapsed,
  onToggleSidebar,
  menuRef,
  onCloseMenu,
}: AppSidebarProps) {
  const { locale, t } = useI18n();
  const copy = navigationText[locale];
  const sidebarToggleLabel = sidebarCollapsed ? copy.expandSidebar : copy.collapseSidebar;

  const brand = (
    <div className="aiolm-brand">
      <AioMark />
      <strong>AioLM</strong>
    </div>
  );

  // In the collapsed rail the labels stay in the accessibility tree (visually
  // hidden by CSS) and surface as tooltips, so every destination keeps its name.
  const navigation = (rail: boolean) => (
    <nav aria-label={t("app.primary")} className="aiolm-navigation">
      {navigationGroups.map((group) => (
        <section key={group.id} className="aiolm-nav-group" data-navigation-group={group.id}>
          <h2>{copy[group.id]}</h2>
          {group.items.map((item) => (
            <button
              key={item.id}
              type="button"
              data-view-target={item.id}
              aria-current={view === item.id ? "page" : undefined}
              className="app-nav-item aiolm-nav-link"
              title={rail ? labelFor(item.id) : undefined}
              onClick={() => navigate(item.id)}
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                width="16"
                height="16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d={item.icon} />
              </svg>
              <span>{labelFor(item.id)}</span>
            </button>
          ))}
        </section>
      ))}
    </nav>
  );

  return (
    <>
      <aside id="aiolm-sidebar" className="aiolm-sidebar">
        <div className="aiolm-sidebar-heading">
          {brand}
          <button
            type="button"
            className="app-icon-button aiolm-sidebar-toggle"
            aria-label={sidebarToggleLabel}
            title={sidebarToggleLabel}
            aria-expanded={!sidebarCollapsed}
            aria-controls="aiolm-sidebar"
            onClick={onToggleSidebar}
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 24 24"
              width="16"
              height="16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.7"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path
                d={
                  sidebarCollapsed
                    ? "M4 4h16v16H4V4Z M9 4v16M13 9l3 3-3 3"
                    : "M4 4h16v16H4V4Z M9 4v16M16 9l-3 3 3 3"
                }
              />
            </svg>
          </button>
        </div>
        {navigation(sidebarCollapsed)}
        <div className="aiolm-sidebar-footer">
          <span className="aiolm-sidebar-footer__label">{copy.local}</span>
          <span>v{version}</span>
        </div>
      </aside>
      <dialog
        ref={menuRef}
        className="aiolm-drawer"
        aria-label={t("app.primary")}
        onCancel={(event) => {
          event.preventDefault();
          onCloseMenu();
        }}
      >
        <div className="aiolm-drawer-sheet">
          <div className="aiolm-drawer-heading">
            {brand}
            <button
              type="button"
              className="app-icon-button"
              aria-label={copy.closeMenu}
              onClick={onCloseMenu}
            >
              <svg
                width="12"
                height="12"
                viewBox="0 0 12 12"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                aria-hidden="true"
              >
                <path d="M3 3 9 9M9 3 3 9" />
              </svg>
            </button>
          </div>
          {navigation(false)}
        </div>
      </dialog>
    </>
  );
}
