import { useId } from "react";
import Icon, { type IconName } from "../display/Icon";

interface ChoiceTabsProps<T extends string> {
  value: T;
  options: readonly { value: T; label: string; icon?: IconName }[];
  onChange: (value: T) => void;
  /** Joined cells for a few short choices, or words in a list for many. */
  layout?: "cells" | "list";
  id?: string;
  disabled?: boolean;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
}

/** One choice out of a short set. Native radios keep the keyboard behaviour. */
export default function ChoiceTabs<T extends string>({ value, options, onChange, layout = "cells", id, disabled, ...aria }: ChoiceTabsProps<T>) {
  const name = useId();
  return (
    <div id={id} role="radiogroup" className={`app-choices app-choices--${layout}`} {...aria}>
      {options.map((option) => (
        <label key={option.value} className="app-choice">
          <input type="radio" name={name} value={option.value} checked={option.value === value} disabled={disabled} onChange={() => onChange(option.value)} />
          {option.icon && <Icon name={option.icon} size={16} />}
          <span data-label={option.label}>{option.label}</span>
        </label>
      ))}
    </div>
  );
}
