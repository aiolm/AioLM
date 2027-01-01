import type { ReactNode } from "react";

export default function EmptyState({
  title,
  description,
  action,
  secondaryAction,
  children,
  headingLevel = 3,
}: {
  title: string;
  description?: string;
  action?: { label: string; onClick: () => void };
  secondaryAction?: { label: string; onClick: () => void };
  children?: ReactNode;
  headingLevel?: 1 | 2 | 3;
}) {
  const Heading = `h${headingLevel}` as const;
  return (
    <div className="app-empty-state">
      <Heading>{title}</Heading>
      {description && <p>{description}</p>}
      {action && <div className="app-empty-actions"><button type="button" className="app-button app-button--primary" onClick={action.onClick}>{action.label}</button>{secondaryAction && <button type="button" className="app-button app-button--secondary" onClick={secondaryAction.onClick}>{secondaryAction.label}</button>}</div>}
      {children}
    </div>
  );
}