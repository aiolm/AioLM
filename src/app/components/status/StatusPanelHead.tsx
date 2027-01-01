import Icon from "@/shared/components/display/Icon";

/** The panel's name and its one button: fold it, open it again, or close the narrow-window sheet. */
export default function StatusPanelHead({ title, action, label, onAction }: {
  title: string;
  action: "collapse" | "expand" | "close";
  label: string;
  onAction: () => void;
}) {
  return (
    <div className="status-panel__head">
      <h2>{title}</h2>
      <button
        type="button"
        className="app-icon-button app-icon-button--sm"
        aria-label={label}
        title={action === "close" ? undefined : `${label} (Ctrl/⌘ B)`}
        {...(action === "close" ? {} : { "aria-expanded": action === "collapse", "data-status-toggle": "" })}
        onClick={onAction}
      >
        <Icon name={action === "close" ? "close" : "panel"} size={16} />
      </button>
    </div>
  );
}
