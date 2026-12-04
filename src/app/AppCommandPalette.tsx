import CommandPalette from "../shared/ui/CommandPalette";
import { buildCommandPaletteItems, EMPTY_PALETTE_ITEMS, type BuildCommandPaletteItemsOptions } from "./buildCommandPaletteItems";
import { useCommandPaletteData } from "./useCommandPaletteData";

export type AppCommandPaletteOptions = Omit<BuildCommandPaletteItemsOptions, "data">;

/**
 * The global command palette with its item catalog and dynamic data loading.
 * App loads this module on the first open, keeping the palette's search,
 * settings index and chat/project readers out of the startup bundle.
 */
export default function AppCommandPalette({ open, onClose, modelsDir, options }: {
  open: boolean;
  onClose: () => void;
  modelsDir?: string;
  options: AppCommandPaletteOptions;
}) {
  const data = useCommandPaletteData({ open, modelsDir });
  const items = open ? buildCommandPaletteItems({ ...options, data }) : EMPTY_PALETTE_ITEMS;
  return <CommandPalette open={open} items={items} onClose={onClose} />;
}
