import { version } from "../../../../package.json";
import Icon from "@/shared/components/display/Icon";
import { AioMark } from "@/shared/components/display/AppIcons";
import { useI18n } from "@/shared/i18n/i18n";
import { navigationText, primaryEntryOf, primaryNavigation, type ViewId } from "../../lib/navigation";

export function AppBrand() {
  return <div className="app-brand"><AioMark /><strong>AioLM</strong></div>;
}

/** The seven destinations, as a row in the header or a list in the narrow-window menu. */
export function PrimaryNav({ view, navigate, className }: { view: ViewId; navigate: (next: ViewId) => void; className: string }) {
  const { locale, t } = useI18n();
  const current = primaryEntryOf(view);
  return (
    <nav aria-label={t("app.primary")} className={className}>
      {primaryNavigation.map((entry) => (
        <button
          key={entry.id}
          type="button"
          data-view-target={entry.views[0]}
          className="app-nav-item"
          aria-current={entry === current ? "page" : undefined}
          onClick={() => navigate(entry.views[0])}
        >
          <Icon name={entry.icon} />{navigationText[locale][entry.id]}
        </button>
      ))}
    </nav>
  );
}

export default function AppMenu({ view, navigate, onClose, paletteLabel, onOpenPalette, theme, onToggleTheme }: {
  view: ViewId;
  navigate: (next: ViewId) => void;
  onClose: () => void;
  paletteLabel: string;
  onOpenPalette: () => void;
  theme: "light" | "dark";
  onToggleTheme: () => void;
}) {
  const { locale } = useI18n();
  const themeLabel = theme === "dark" ? navigationText[locale].useLight : navigationText[locale].useDark;
  return (
    <>
      <div className="app-menu-sheet__head">
        <AppBrand />
        <button type="button" className="app-icon-button" aria-label={navigationText[locale].closeMenu} onClick={onClose}>
          <Icon name="close" />
        </button>
      </div>
      <PrimaryNav view={view} navigate={navigate} className="app-menu-sheet__nav" />
      <div className="app-menu-sheet__foot">
        <button type="button" className="app-button app-button--secondary" onClick={onOpenPalette}><Icon name="search" size={16} />{paletteLabel}</button>
        <button type="button" className="app-icon-button" aria-label={themeLabel} title={themeLabel} onClick={onToggleTheme}><Icon name={theme === "dark" ? "sun" : "moon"} /></button>
        <span>v{version}</span>
      </div>
    </>
  );
}
