import { useId } from "react";
import { normalizeDisplayPath } from "../../lib/displayPaths";
import "./folder-path.css";

/**
 * A configured folder shown as a labelled path. It is display only: the
 * folder changes through a picker, so the path is never an editable field,
 * and long paths wrap instead of being cut off.
 */
export default function FolderPath({ label, path, empty, className }: {
  label: string;
  /** The stored path; shown without platform prefixes such as `\\?\`. */
  path: string | null | undefined;
  /** Shown while no folder is known yet. */
  empty: string;
  className?: string;
}) {
  const labelId = useId();
  const trimmed = path?.trim();
  const shown = trimmed ? normalizeDisplayPath(trimmed) : empty;
  return (
    <div role="group" aria-labelledby={labelId} className={`folder-path${className ? ` ${className}` : ""}`}>
      <span id={labelId} className="folder-path__label">{label}</span>
      <span className="folder-path__value font-mono" title={shown}>{shown}</span>
    </div>
  );
}
