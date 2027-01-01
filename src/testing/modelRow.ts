import { fireEvent, screen, within } from '@testing-library/react';

/** A command from a model row's ⋯ menu, which this opens when it is closed. English interface only. */
export function rowCommand(model: string, command: string): HTMLElement {
  const label = `More actions: ${model}`;
  const trigger = screen.getByRole('button', { name: label });
  if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.click(trigger);
  return within(screen.getByRole('menu', { name: label })).getByRole('menuitem', { name: new RegExp(`^${command}`) });
}

/** The same once the model is listed. */
export async function findRowCommand(model: string, command: string): Promise<HTMLElement> {
  await screen.findByRole('button', { name: `More actions: ${model}` });
  return rowCommand(model, command);
}

/** A listed model's row, whether or not it is loaded. */
export async function findModelRow(model: string): Promise<HTMLElement> {
  return (await screen.findByRole('button', { name: `More actions: ${model}` })).closest<HTMLElement>('[role="listitem"]')!;
}
