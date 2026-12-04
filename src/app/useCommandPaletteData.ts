import { useEffect, useState } from "react";
import * as api from "../shared/api/index";
import type { McpServer } from "../shared/api/types";
import type { GgufModel } from "../shared/api/types/models";
import type { ProviderDescription, RuntimeInstance } from "../shared/api/providers";
import type { ChatThread } from "../shared/api/conversationTypes";
import { loadChatWorkspaceAsync } from "../features/chat/history/chatHistory";
import { isPristineThread } from "../features/chat/history/chatHistorySchema";
import { readProjects, type ProjectPreset } from "../features/projects/projectStore";

export interface CommandPaletteDynamicData {
  threads: ChatThread[];
  projects: ProjectPreset[];
  engines: ProviderDescription[];
  runtimes: RuntimeInstance[];
  models: GgufModel[];
  mcpServers: McpServer[];
}

const EMPTY_DATA: CommandPaletteDynamicData = {
  threads: [],
  projects: [],
  engines: [],
  runtimes: [],
  models: [],
  mcpServers: [],
};

export function useCommandPaletteData({ open, modelsDir }: { open: boolean; modelsDir?: string }): CommandPaletteDynamicData {
  const [data, setData] = useState<CommandPaletteDynamicData>(EMPTY_DATA);

  useEffect(() => {
    if (!open) return undefined;
    let cancelled = false;
    const initialProjects = readProjects();
    const initialEngines = api.runtimeCatalogSnapshot();
    setData((current) => ({
      ...current,
      projects: initialProjects,
      engines: current.engines.length > 0 ? current.engines : initialEngines,
    }));

    void loadChatWorkspaceAsync()
      .then((workspace) => {
        if (cancelled) return;
        const threads = workspace.threads
          .filter((thread) => !isPristineThread(thread))
          .sort((left, right) => right.updatedAt - left.updatedAt);
        setData((current) => ({ ...current, threads }));
      })
      .catch(() => {
        if (!cancelled) setData((current) => ({ ...current, threads: [] }));
      });

    if (api.isNativeRuntimeAvailable()) {
      void api.providerCatalog()
        .then((engines) => {
          if (!cancelled) setData((current) => ({ ...current, engines }));
        })
        .catch(() => undefined);

      void api.providerRuntimes()
        .then((runtimes) => {
          if (!cancelled) setData((current) => ({ ...current, runtimes }));
        })
        .catch(() => undefined);

      void api.mcpListServers()
        .then((mcpServers) => {
          if (!cancelled) setData((current) => ({ ...current, mcpServers }));
        })
        .catch(() => undefined);

      if (modelsDir?.trim()) {
        void api.listModels(modelsDir)
          .then((result) => {
            if (!cancelled) setData((current) => ({ ...current, models: result.models }));
          })
          .catch(() => undefined);
      } else {
        setData((current) => ({ ...current, models: [] }));
      }
    } else {
      setData((current) => ({
        ...current,
        engines: api.runtimeCatalogSnapshot(),
        runtimes: [],
        models: [],
        mcpServers: [],
      }));
    }

    return () => {
      cancelled = true;
    };
  }, [open, modelsDir]);

  return open ? data : EMPTY_DATA;
}
