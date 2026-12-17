import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import type { AppConfig } from "@/shared/api/types";
import type { AppStore } from "@/shared/state/store";
import { I18nProvider, type Locale } from "@/shared/i18n/i18n";
import "@/styles/app.css";
import * as api from "@/shared/api/index";
import type * as ModelApi from "@/shared/api/models";
import { createTestStore } from "@/testing/appStore";
import ModelsPanel from "./Models";
import ActivityCenter from "@/app/components/centers/ActivityCenter";
import { PanelFeedbackOutlet, PanelFeedbackProvider } from "@/shared/components/feedback/PanelFeedback";
import { panelText } from "@/shared/i18n/panelI18n";
import { normalizeDisplayPath } from "@/shared/lib/displayPaths";
import { providerCopy } from "@/shared/i18n/copy/providerCopy";
import { useAppStore } from "@/shared/state/store";
import { defined } from "@/testing/assertDefined";

vi.mock("@/shared/api/index", async importOriginal => ({
  ...await importOriginal<typeof import("@/shared/api/index")>(),
  isNativeRuntimeAvailable: vi.fn(() => false),
  listModels: vi.fn(async () => ({ models: [], truncated: false })),
  cancelModelScan: vi.fn(async () => undefined),
  pickModelsDir: vi.fn(async () => null),
  sessionList: vi.fn(async () => []),
  deleteModel: vi.fn(async () => undefined),
  getConfig: vi.fn(),
  saveConfig: vi.fn(),
  serverStatus: vi.fn(async () => ({ state: 'stopped' })),
}));

vi.mock("@/shared/api/models", async importOriginal => ({
  ...await importOriginal<typeof ModelApi>(),
  hfCheckModelUpdates: vi.fn(async () => []),
}));

const cfg = {
  config_version: 1,
  models_dir: "",
  port: 8080,
  ngl: 0,
  ctx_size: 4096,
  batch_size: 2048,
  ubatch_size: 512,
  keep: 0,
  cache_type_k: "f16",
  cache_type_v: "f16",
  flash_attn: "auto",
  n_cpu_moe: 0,
  threads: 8,
  temperature: 0.7,
  top_p: 0.9,
  top_k: 40,
  spec_type: "none",
  spec_draft_n_max: 16,
  spec_draft_n_min: 0,
  spec_draft_p_min: 0,
  spec_draft_p_split: 0,
  spec_draft_ngl: "auto",
  spec_draft_device: "",
  spec_draft_model: "",
  reasoning: "on",
  reasoning_format: "deepseek",
  reasoning_effort: "default",
  reasoning_budget: -1,
  reasoning_budget_message: "",
  reasoning_preserve: "",
  server_args: [],
  chat_options: { max_tokens: 512 },
  mmproj: "",
  active_model: "C:/models/example.gguf",
  active_backend: "PATH",
  active_build: "",
  iters: 1,
  parallel: 1,
  request_timeout_seconds: 60,
  sleep_idle_seconds: -1,
  lora_adapters: [],
} satisfies AppConfig;

const store = {
  cfg,
  status: { state: "stopped" },
  busy: false,
  updateConfig: async () => cfg,
  start: async () => "",
  stop: async () => undefined,
} as unknown as AppStore;

describe("ModelsPanel layout", () => {

  it("leaves server lifecycle controls to the app toolbar", () => {
    const startingStore = {
      ...store,
      status: { state: "starting" },
      busy: true,
    } as AppStore;
    render(createElement(I18nProvider, {
      initialLocale: "en",
      children: createElement(ModelsPanel, { store: startingStore }),
    }));

    expect(screen.queryByRole("button", { name: "Stop server" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Unload model" })).toBeDisabled();
  });

  it("does not show the model's private server address next to the loaded model", () => {
    const runningStore = {
      ...store,
      status: { state: "running", url: "http://127.0.0.1:49152/v1", api_key: "private-key", model: cfg.active_model },
    } as unknown as AppStore;
    const { container } = render(createElement(I18nProvider, {
      initialLocale: "en",
      children: createElement(ModelsPanel, { store: runningStore }),
    }));

    expect(screen.getByRole("button", { name: "Unload model" })).toBeEnabled();
    expect(container.textContent).not.toContain("127.0.0.1");
    expect(container.textContent).not.toContain("private-key");
  });

  it("holds each row's update line while the update lookup runs so rows keep their height", async () => {
    const path = "C:/synthetic/models/example.gguf";
    vi.mocked(api.listModels).mockResolvedValueOnce({ models: [{ name: "example.gguf", path, size_mb: 100, is_vision: false }], truncated: false });
    let answer!: (statuses: Awaited<ReturnType<typeof ModelApi.hfCheckModelUpdates>>) => void;
    const { hfCheckModelUpdates } = await import("@/shared/api/models");
    vi.mocked(hfCheckModelUpdates).mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
    const { container } = render(createElement(I18nProvider, {
      initialLocale: "en",
      children: createElement(ModelsPanel, { store: { ...store, cfg: { ...cfg, models_dir: "C:/synthetic/models" } } }),
    }));
    const row = await waitFor(() => defined(container.querySelector<HTMLElement>(".models-model-row")));
    await waitFor(() => expect(row.querySelector(".models-model-update-text")).toHaveTextContent("Checking for updates…"));
    await act(async () => answer([{ path, supported: true, update_available: false, changed_files: 0, removed_files: 0, download_bytes: 0, reused_bytes: 0 }]));
    expect(row.querySelectorAll(".models-model-update-text")).toHaveLength(1);
    expect(row.querySelector(".models-model-update-text")).toHaveTextContent("Up to date");
  });
});

describe("model library loaded path identity", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.isNativeRuntimeAvailable).mockReturnValue(true);
  });

  it("marks equivalent Windows paths as loaded and prevents deleting the named session model", async () => {
    const path = "c:/models/Example.gguf";
    vi.mocked(api.listModels).mockResolvedValue({ models: [{ name: "Example.gguf", path, size_mb: 1, is_vision: false }], truncated: false });
    vi.mocked(api.sessionList).mockResolvedValue([{ id: "named", name: "Named", state: "running", model: "served-alias", execution: { active_model: "C:\\Models\\example.gguf" } }]);
    const base = createTestStore({ active_model: "", models_dir: "C:/models" });
    render(<I18nProvider initialLocale="en"><ModelsPanel store={base} compact onSelectModel={vi.fn()} /></I18nProvider>);

    const button = await screen.findByRole("button", { name: "Model settings: Example.gguf" });
    await waitFor(() => expect(api.sessionList).toHaveBeenCalled());
    await act(async () => { await defined(vi.mocked(api.sessionList).mock.results[0]).value; });
    const row = within(button.closest<HTMLElement>('[role="listitem"]')!);
    expect.soft(row.queryByText("Running")).toBeVisible();
    const remove = row.getByRole("button", { name: "Delete: Example.gguf" });
    expect(remove).toBeDisabled();
    fireEvent.click(remove);
    expect(api.deleteModel).not.toHaveBeenCalled();
    expect(base.cfg?.active_model).toBe("");
  });

  it("keeps POSIX model paths that differ only by case distinct", async () => {
    vi.mocked(api.listModels).mockResolvedValue({ models: [
      { name: "Example.gguf", path: "/models/Example.gguf", size_mb: 1, is_vision: false },
      { name: "example.gguf", path: "/models/example.gguf", size_mb: 1, is_vision: false },
    ], truncated: false });
    vi.mocked(api.sessionList).mockResolvedValue([{ id: "named", name: "Named", state: "running", model: "served-alias", execution: { active_model: "/models/example.gguf" } }]);
    const base = createTestStore({ active_model: "", models_dir: "/models" });
    render(<I18nProvider initialLocale="en"><ModelsPanel store={base} compact onSelectModel={vi.fn()} /></I18nProvider>);

    const upper = await screen.findByRole("button", { name: "Model settings: Example.gguf" });
    const lower = await screen.findByRole("button", { name: "Model settings: example.gguf" });
    const upperRow = within(upper.closest<HTMLElement>('[role="listitem"]')!);
    const lowerRow = within(lower.closest<HTMLElement>('[role="listitem"]')!);
    await waitFor(() => expect(lowerRow.getByText("Running")).toBeVisible());
    expect(upperRow.queryByText("Running")).not.toBeInTheDocument();
    expect(upperRow.getByRole("button", { name: "Delete: Example.gguf" })).toBeEnabled();
    expect(lowerRow.getByRole("button", { name: "Delete: example.gguf" })).toBeDisabled();
    expect(api.deleteModel).not.toHaveBeenCalled();
  });

  it("marks the default server model through an equivalent Windows execution path", async () => {
    const path = "C:/Models/Example.gguf";
    vi.mocked(api.listModels).mockResolvedValue({ models: [{ name: "Example.gguf", path, size_mb: 1, is_vision: false }], truncated: false });
    vi.mocked(api.sessionList).mockResolvedValue([]);
    const base = createTestStore({ active_model: "C:/Models/Other.gguf", models_dir: "C:/Models" });
    base.status = { state: "running", model: "served-alias", execution: { active_model: "c:\\models\\example.gguf" } };
    render(<I18nProvider initialLocale="en"><ModelsPanel store={base} compact onSelectModel={vi.fn()} /></I18nProvider>);

    const button = await screen.findByRole("button", { name: "Model settings: Example.gguf" });
    const row = within(button.closest<HTMLElement>('[role="listitem"]')!);
    expect(row.getByText("Running")).toBeVisible();
    expect(button.closest<HTMLElement>('[role="listitem"]')!.querySelector('.models-model-name')).toHaveAttribute("title", String.raw`C:\Models\Example.gguf`);
    expect(base.cfg?.active_model).toBe("C:/Models/Other.gguf");
    expect(base.updateConfig).not.toHaveBeenCalled();
  });

  it("protects a grouped model loaded through an equivalent later-shard path and keeps its original selection paths", async () => {
    const first = "C:/Models/Shard-00001-of-00002.gguf";
    const files = [first, "C:/Models/Shard-00002-of-00002.gguf"];
    const model = { name: "Shard.gguf", path: first, size_mb: 2, is_vision: false, shards: { files, total: 2, missing: [] } };
    vi.mocked(api.listModels).mockResolvedValue({ models: [model], truncated: false });
    vi.mocked(api.sessionList).mockResolvedValue([{ id: "named", name: "Named", state: "running", model: "served-alias", execution: { active_model: "c:\\models\\shard-00002-of-00002.gguf" } }]);
    const base = createTestStore({ active_model: "", models_dir: "C:/Models" });
    const select = vi.fn();
    render(<I18nProvider initialLocale="en"><ModelsPanel store={base} compact onSelectModel={select} /></I18nProvider>);

    const button = await screen.findByRole("button", { name: "Model settings: Shard.gguf" });
    await waitFor(() => expect(api.sessionList).toHaveBeenCalled());
    await act(async () => { await defined(vi.mocked(api.sessionList).mock.results[0]).value; });
    const row = within(button.closest<HTMLElement>('[role="listitem"]')!);
    expect(row.getByText("Running")).toBeVisible();
    const remove = row.getByRole("button", { name: "Delete: Shard.gguf" });
    expect(remove).toBeDisabled();
    fireEvent.click(remove);
    expect(api.deleteModel).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(select).toHaveBeenCalledWith(expect.objectContaining({ path: first, shards: { files, total: 2, missing: [] } }));
    expect(button.closest<HTMLElement>('[role="listitem"]')!.querySelector('.models-model-name')).toHaveAttribute("title", String.raw`C:\Models\Shard-00001-of-00002.gguf`);
    expect(model.shards.files).toEqual([first, "C:/Models/Shard-00002-of-00002.gguf"]);
  });
});

describe('model library empty results and filter recovery', () => {
  const primary: api.GgufModel = { name: 'Example.gguf', path: 'C:/synthetic/models/Example.gguf', size_mb: 1, is_vision: false };
  const sidecar: api.GgufModel = { name: 'mmproj-vision.gguf', path: 'C:/synthetic/models/mmproj-vision.gguf', size_mb: 1, is_vision: true };
  const localCopy = [
    { locale: 'en', checkbox: "Show supporting model files", title: 'No matching models', description: 'None of the scanned models are shown with the current filters. Clear the search and engine filters to view the scanned models.', clear: 'Clear filters' },
    { locale: 'ko', checkbox: "모델 보조 파일 표시", title: '조건에 맞는 모델이 없습니다', description: '현재 필터에서는 검색된 모델이 표시되지 않습니다. 검색어와 추론 엔진 필터를 지우면 검색된 모델을 볼 수 있습니다.', clear: '필터 지우기' },
    { locale: 'ja', checkbox: "モデルの補助ファイルを表示", title: '条件に一致するモデルがありません', description: '現在のフィルターでは、検索済みのモデルが表示されません。検索語と推論エンジンのフィルターをクリアすると、検索済みのモデルを確認できます。', clear: 'フィルターをクリア' },
    { locale: 'zh', checkbox: "显示模型辅助文件", title: '没有符合条件的模型', description: '当前筛选条件下未显示扫描到的模型。清除搜索和推理引擎筛选条件即可查看扫描到的模型。', clear: '清除筛选条件' },
  ] as const;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.isNativeRuntimeAvailable).mockReturnValue(false);
    vi.mocked(api.listModels).mockReset();
    vi.mocked(api.cancelModelScan).mockReset().mockResolvedValue(undefined);
    vi.mocked(api.pickModelsDir).mockReset().mockResolvedValue(null);
    vi.mocked(api.sessionList).mockResolvedValue([]);
  });

  async function library(catalog: api.GgufModel[], locale: Locale = 'en') {
    const base = createTestStore({ models_dir: 'C:/synthetic/models', active_model: '' });
    const before = structuredClone(base.cfg);
    const onModels = vi.fn();
    vi.mocked(api.listModels).mockResolvedValue({ models: catalog, truncated: false });
    const view = render(<I18nProvider initialLocale={locale}><ModelsPanel store={base} compact onSelectModel={vi.fn(async () => undefined)} onModels={onModels} /></I18nProvider>);
    await waitFor(() => expect(onModels).toHaveBeenCalledWith(catalog));
    return { base, before, onModels, view };
  }

  async function filterToVllm() {
    fireEvent.click(screen.getByRole('combobox', { name: providerCopy.en.engine }));
    fireEvent.click(await screen.findByRole('option', { name: api.providerDisplayName('vllm') }));
  }

  it.each(localCopy)('explains query no-matches in $locale and restores the scanned rows without changing the folder', async ({ locale, checkbox, title, description, clear }) => {
    const catalog = structuredClone([primary, sidecar]);
    const { base, before, onModels } = await library(catalog, locale);
    const input = screen.getByRole('textbox', { name: panelText[locale].searchModels });
    fireEvent.change(input, { target: { value: 'nothing matches' } });
    expect(await screen.findByRole('heading', { name: title })).toBeVisible();
    expect(screen.getByText(description)).toBeVisible();
    expect(screen.queryByRole('button', { name: panelText[locale].chooseFolder })).not.toBeInTheDocument();
    const recover = screen.getByRole('button', { name: clear });
    recover.focus();
    fireEvent.click(recover);
    await waitFor(() => expect(screen.getByTestId('models-list')).toHaveAttribute('role', 'list'));
    expect(input).toHaveValue('');
    expect(input).toHaveFocus();
    expect(screen.getByRole('checkbox', { name: checkbox })).not.toBeChecked();
    expect(within(screen.getByTestId('models-list')).getAllByRole('listitem')).toHaveLength(1);
    expect(base.cfg).toEqual(before);
    expect(base.updateConfig).not.toHaveBeenCalled();
    expect(api.pickModelsDir).not.toHaveBeenCalled();
    expect(api.listModels).toHaveBeenCalledOnce();
    expect(onModels.mock.calls).toEqual([[catalog]]);
    expect(catalog).toEqual([primary, sidecar]);
  });

  it('clears combined search and engine filters while retaining an explicit sidecar display choice', async () => {
    const { base, before } = await library(structuredClone([primary, sidecar]));
    const input = screen.getByRole('textbox', { name: panelText.en.searchModels });
    const vision = screen.getByRole('checkbox', { name: panelText.en.visionModels });
    fireEvent.click(vision);
    await filterToVllm();
    fireEvent.change(input, { target: { value: 'nothing matches' } });
    const recover = await screen.findByRole('button', { name: 'Clear filters' });
    recover.focus();
    fireEvent.click(recover);
    expect(await screen.findByRole('button', { name: 'Model settings: Example.gguf' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Use as projector: mmproj-vision.gguf' })).toBeVisible();
    expect(input).toHaveValue('');
    expect(input).toHaveFocus();
    expect(screen.getByRole('combobox', { name: providerCopy.en.engine })).toHaveTextContent(providerCopy.en.all);
    expect(vision).toBeChecked();
    expect(base.cfg).toEqual(before);
    expect(base.updateConfig).not.toHaveBeenCalled();
    expect(api.listModels).toHaveBeenCalledOnce();
  });

  it('offers an explicit sidecar reveal and keeps sidecars hidden by default on a fresh library view', async () => {
    const { base, before, view } = await library(structuredClone([sidecar]));
    expect(await screen.findByRole('heading', { name: 'Supporting model files are hidden' })).toBeVisible();
    expect(screen.getByText('The current scan found only supporting model files. These files are used alongside a model. Show them to view the results.')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Choose folder' })).not.toBeInTheDocument();
    const reveal = screen.getByRole('button', { name: 'Show supporting model files' });
    reveal.focus();
    fireEvent.click(reveal);
    expect(await screen.findByRole('button', { name: 'Use as projector: mmproj-vision.gguf' })).toBeVisible();
    expect(within(screen.getByRole('button', { name: 'Use as projector: mmproj-vision.gguf' }).closest<HTMLElement>('[role="listitem"]')!).getByText('Supporting model file')).toBeVisible();
    expect(screen.getByRole('checkbox', { name: panelText.en.visionModels })).toBeChecked();
    expect(screen.getByRole('textbox', { name: panelText.en.searchModels })).toHaveFocus();
    expect(base.cfg).toEqual(before);
    expect(base.updateConfig).not.toHaveBeenCalled();
    expect(api.listModels).toHaveBeenCalledOnce();
    view.unmount();
    await library(structuredClone([sidecar]));
    expect(await screen.findByRole('heading', { name: 'Supporting model files are hidden' })).toBeVisible();
    expect(screen.getByRole('checkbox', { name: panelText.en.visionModels })).not.toBeChecked();
  });
  it.each(localCopy)('reveals matching hidden sidecars in a mixed library without clearing search or engine in $locale', async ({ locale, checkbox }) => {
    const { base, before } = await library(structuredClone([primary, sidecar]), locale);
    const input = screen.getByRole('textbox', { name: panelText[locale].searchModels });
    const engine = screen.getByRole('combobox', { name: providerCopy[locale].engine });
    fireEvent.click(engine);
    fireEvent.click(await screen.findByRole('option', { name: api.providerDisplayName('llama.cpp') }));
    fireEvent.change(input, { target: { value: 'mmproj' } });
    const recover = await screen.findByRole('button', { name: checkbox });
    expect(screen.queryByRole('button', { name: panelText[locale].chooseFolder })).not.toBeInTheDocument();
    recover.focus();
    fireEvent.click(recover);
    const list = within(screen.getByTestId('models-list'));
    expect(list.getAllByRole('listitem')).toHaveLength(1);
    expect(list.getByText(sidecar.name)).toBeVisible();
    expect(list.queryByText(primary.name)).not.toBeInTheDocument();
    expect(input).toHaveValue('mmproj');
    expect(input).toHaveFocus();
    expect(engine).toHaveTextContent(api.providerDisplayName('llama.cpp'));
    expect(screen.getByRole('checkbox', { name: checkbox })).toBeChecked();
    expect(base.cfg).toEqual(before);
    expect(base.updateConfig).not.toHaveBeenCalled();
    expect(api.listModels).toHaveBeenCalledOnce();
  });


  it('clears genuinely unmatched filters before offering a separate sidecar reveal', async () => {
    const { base, before } = await library(structuredClone([sidecar]));
    await filterToVllm();
    const input = screen.getByRole('textbox', { name: panelText.en.searchModels });
    fireEvent.change(input, { target: { value: 'nothing matches' } });
    const recover = await screen.findByRole('button', { name: 'Clear filters' });
    recover.focus();
    fireEvent.click(recover);
    expect(screen.getByRole('checkbox', { name: panelText.en.visionModels })).not.toBeChecked();
    expect(input).toHaveValue('');
    fireEvent.click(await screen.findByRole('button', { name: 'Show supporting model files' }));
    expect(await screen.findByRole('button', { name: 'Use as projector: mmproj-vision.gguf' })).toBeVisible();
    expect(input).toHaveValue('');
    expect(input).toHaveFocus();
    expect(screen.getByRole('combobox', { name: providerCopy.en.engine })).toHaveTextContent(providerCopy.en.all);
    expect(screen.getByRole('checkbox', { name: panelText.en.visionModels })).toBeChecked();
    expect(base.cfg).toEqual(before);
    expect(base.updateConfig).not.toHaveBeenCalled();
    expect(api.pickModelsDir).not.toHaveBeenCalled();
    expect(api.listModels).toHaveBeenCalledOnce();
  });

  it('retains actual empty-catalog folder guidance even when a query is present', async () => {
    const { base, before } = await library([]);
    fireEvent.change(screen.getByRole('textbox', { name: panelText.en.searchModels }), { target: { value: 'nothing matches' } });
    expect(await screen.findByRole('heading', { name: 'No models found' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Clear filters' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Choose folder' }));
    await waitFor(() => expect(api.pickModelsDir).toHaveBeenCalledOnce());
    expect(base.cfg).toEqual(before);
    expect(base.updateConfig).not.toHaveBeenCalled();
  });

  it('keeps pending, cancellation, error, retry and truncated-scan feedback separate from no-matches', async () => {
    let finish!: (value: Awaited<ReturnType<typeof api.listModels>>) => void;
    vi.mocked(api.listModels).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockRejectedValueOnce(new Error('synthetic scan failed'))
      .mockResolvedValueOnce({ models: structuredClone([primary]), truncated: true });
    const base = createTestStore({ models_dir: 'C:/synthetic/models', active_model: '' });
    const onModels = vi.fn();
    render(<I18nProvider initialLocale="en"><ModelsPanel store={base} compact onSelectModel={vi.fn(async () => undefined)} onModels={onModels} /></I18nProvider>);
    await waitFor(() => expect(api.listModels).toHaveBeenCalledOnce());
    const input = screen.getByRole('textbox', { name: panelText.en.searchModels });
    fireEvent.change(input, { target: { value: 'nothing matches' } });
    expect(screen.getByRole('button', { name: 'Cancel scan' })).toBeEnabled();
    expect(screen.queryByRole('heading', { name: 'No matching models' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Choose folder' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel scan' }));
    expect(api.cancelModelScan).toHaveBeenCalledOnce();
    await act(async () => { finish({ models: structuredClone([primary]), truncated: false }); });
    expect(onModels).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Rescan' }));
    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect(screen.getByText('synthetic scan failed')).toBeVisible();
    expect(screen.queryByRole('heading', { name: 'No matching models' })).not.toBeInTheDocument();
    fireEvent.click(retry);
    const recover = await screen.findByRole('button', { name: 'Clear filters' });
    const truncated = 'Only part of this folder was scanned because it contains too many files. Choose a smaller folder to find the remaining models.';
    expect(screen.getByText(truncated)).toBeVisible();
    recover.focus();
    fireEvent.click(recover);
    expect(await screen.findByRole('button', { name: 'Model settings: Example.gguf' })).toBeVisible();
    expect(input).toHaveFocus();
    expect(screen.getByText(truncated)).toBeVisible();
    expect(api.listModels).toHaveBeenCalledTimes(3);
    expect(onModels).toHaveBeenCalledOnce();
    expect(base.updateConfig).not.toHaveBeenCalled();
  });
});

describe('model folder persistence', () => {
  const folderA = '/synthetic/models-a';
  const folderB = '/synthetic/models-b';
  const savedB = '/synthetic/normalized-models-b';
  function FolderHarness() {
    const base = useAppStore({ autoStart: false, pollIntervalMs: 60_000 });
    return <I18nProvider initialLocale="en">
      <output aria-label="Configuration state">{base.bootState}</output>
      <output aria-label="Saved folder">{base.cfg?.models_dir}</output>
      {base.bootState === 'ready' && <ModelsPanel store={base} compact onSelectModel={async () => undefined} />}
    </I18nProvider>;
  }

  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    vi.mocked(api.isNativeRuntimeAvailable).mockReturnValue(true);
    vi.mocked(api.getConfig).mockResolvedValue({ ...cfg, active_model: '', models_dir: folderA });
    vi.mocked(api.saveConfig).mockReset().mockImplementation(async value => value);
    vi.mocked(api.pickModelsDir).mockReset().mockResolvedValue(folderB);
    vi.mocked(api.listModels).mockReset().mockImplementation(async dir => ({
      models: [{ name: dir === savedB ? 'B.gguf' : 'A.gguf', path: `${dir}/model.gguf`, size_mb: 1, is_vision: false }], truncated: false,
    }));
  });

  it('keeps the committed library through an optimistic save failure and switches only to the successful response on retry', async () => {
    render(<FolderHarness />);
    await screen.findByRole('button', { name: 'Model settings: A.gguf' });
    expect(screen.getByLabelText('Configuration state')).toHaveTextContent('ready');
    let rejectSave!: (cause: Error) => void;
    vi.mocked(api.saveConfig).mockImplementationOnce(() => new Promise((_, reject) => { rejectSave = reject; }));
    vi.mocked(api.saveConfig).mockClear();
    vi.mocked(api.listModels).mockClear();
    const browse = screen.getByRole('button', { name: panelText.en.browse });
    act(() => { fireEvent.click(browse); fireEvent.click(browse); });
    await waitFor(() => expect(api.saveConfig).toHaveBeenCalledOnce());
    await act(async () => {});
    expect(screen.getByRole('group', { name: panelText.en.modelsDirectory })).toHaveTextContent(folderA);
    expect(screen.getByRole('button', { name: 'Model settings: A.gguf' })).toBeVisible();
    expect(screen.getByRole('button', { name: /Saving/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Rescan' })).toBeDisabled();
    expect(api.pickModelsDir).toHaveBeenCalledOnce();
    expect(api.listModels).not.toHaveBeenCalled();
    await act(async () => { rejectSave(new Error('synthetic models directory save failure')); });
    const error = screen.getByRole('alert');
    expect(error).toHaveTextContent('synthetic models directory save failure');
    expect(screen.getByLabelText('Saved folder')).toHaveTextContent(folderA);
    expect(screen.getByRole('group', { name: panelText.en.modelsDirectory })).toHaveTextContent(folderA);
    expect(screen.getByRole('button', { name: 'Model settings: A.gguf' })).toBeVisible();
    expect(screen.queryByText(panelText.en.modelsSaved)).not.toBeInTheDocument();
    fireEvent.click(within(error).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    vi.mocked(api.saveConfig).mockImplementationOnce(async value => ({ ...value, models_dir: savedB }));
    fireEvent.click(screen.getByRole('button', { name: panelText.en.browse }));
    expect(await screen.findByRole('button', { name: 'Model settings: B.gguf' })).toBeVisible();
    expect(screen.getByRole('group', { name: panelText.en.modelsDirectory })).toHaveTextContent(savedB);
    expect(screen.getByLabelText('Saved folder')).toHaveTextContent(savedB);
    expect(api.listModels).toHaveBeenCalledOnce();
    expect(defined(vi.mocked(api.listModels).mock.calls[0])[0]).toBe(savedB);
  });

  it.each([null, '   '])('keeps the current catalog without saving or scanning when the picker returns %j', async chosen => {
    render(<FolderHarness />);
    await screen.findByRole('button', { name: 'Model settings: A.gguf' });
    vi.mocked(api.saveConfig).mockClear();
    vi.mocked(api.listModels).mockClear();
    let finishPicker!: (path: string | null) => void;
    vi.mocked(api.pickModelsDir).mockImplementationOnce(() => new Promise(resolve => { finishPicker = resolve; }));
    const browse = screen.getByRole('button', { name: panelText.en.browse });
    act(() => { fireEvent.click(browse); fireEvent.click(browse); });
    expect(browse).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Rescan' })).toBeDisabled();
    expect(api.pickModelsDir).toHaveBeenCalledOnce();
    await act(async () => { finishPicker(chosen); });
    expect(screen.getByRole('group', { name: panelText.en.modelsDirectory })).toHaveTextContent(folderA);
    expect(screen.getByRole('button', { name: 'Model settings: A.gguf' })).toBeVisible();
    expect(api.saveConfig).not.toHaveBeenCalled();
    expect(api.listModels).not.toHaveBeenCalled();
    expect(browse).toBeEnabled();
  });

  it("sorts models (loaded, name, size-desc, size-asc) and clears search via Escape and clear button", async () => {
    vi.mocked(api.listModels).mockResolvedValue({
      models: [
        { name: "zeta.gguf", path: "C:/Models/zeta.gguf", size_mb: 100, is_vision: false },
        { name: "alpha.gguf", path: "C:/Models/alpha.gguf", size_mb: 500, is_vision: false },
        { name: "beta.gguf", path: "C:/Models/beta.gguf", size_mb: 250, is_vision: false },
      ],
      truncated: false,
    });
    const base = createTestStore({ active_model: "", models_dir: "C:/Models" });
    base.status = { state: "running", model: "beta", execution: { active_model: "C:/Models/beta.gguf" } };
    render(<I18nProvider initialLocale="en"><ModelsPanel store={base} compact onSelectModel={vi.fn()} /></I18nProvider>);

    const list = await screen.findByTestId("models-list");
    const rowOrder = () => within(list).getAllByRole("listitem").map((item) => item.querySelector(".models-model-name")!.textContent);

    await waitFor(() => expect(rowOrder()).toEqual(["zeta.gguf", "alpha.gguf", "beta.gguf"]));

    const sort = screen.getByRole("combobox", { name: "Sort models" });
    fireEvent.click(sort);
    fireEvent.click(screen.getByRole("option", { name: "Order: Loaded first" }));
    expect(rowOrder()).toEqual(["beta.gguf", "alpha.gguf", "zeta.gguf"]);

    fireEvent.click(sort);
    fireEvent.click(screen.getByRole("option", { name: "Order: Name" }));
    expect(rowOrder()).toEqual(["alpha.gguf", "beta.gguf", "zeta.gguf"]);

    fireEvent.click(sort);
    fireEvent.click(screen.getByRole("option", { name: "Order: Largest first" }));
    expect(rowOrder()).toEqual(["alpha.gguf", "beta.gguf", "zeta.gguf"]);

    fireEvent.click(sort);
    fireEvent.click(screen.getByRole("option", { name: "Order: Smallest first" }));
    expect(rowOrder()).toEqual(["zeta.gguf", "beta.gguf", "alpha.gguf"]);

    const search = screen.getByRole("textbox", { name: panelText.en.searchModels });
    fireEvent.change(search, { target: { value: "alpha" } });
    expect(rowOrder()).toEqual(["alpha.gguf"]);
    fireEvent.keyDown(search, { key: "Escape" });
    expect(search).toHaveValue("");
    expect(rowOrder()).toHaveLength(3);

    fireEvent.change(search, { target: { value: "beta" } });
    expect(rowOrder()).toEqual(["beta.gguf"]);
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(search).toHaveValue("");
    expect(search).toHaveFocus();
    expect(rowOrder()).toHaveLength(3);
  });

  it("keeps loaded rows visible during rescan and preserves scan state across tab deactivation", async () => {
    const initial = {
      models: [{ name: "alpha.gguf", path: "C:/Models/alpha.gguf", size_mb: 500, is_vision: false }],
      truncated: false,
    };
    vi.mocked(api.listModels).mockResolvedValueOnce(initial);
    const base = createTestStore({ active_model: "", models_dir: "C:/Models" });
    const view = render(<I18nProvider initialLocale="en"><ModelsPanel store={base} compact active onSelectModel={vi.fn()} /></I18nProvider>);

    const list = await screen.findByTestId("models-list");
    expect(within(list).getByRole("button", { name: /^Model settings: alpha\.gguf/ })).toBeVisible();
    expect(api.listModels).toHaveBeenCalledTimes(1);

    // Deactivating and reactivating an idle completed scan preserves loaded rows without re-scanning.
    view.rerender(<I18nProvider initialLocale="en"><ModelsPanel store={base} compact active={false} onSelectModel={vi.fn()} /></I18nProvider>);
    view.rerender(<I18nProvider initialLocale="en"><ModelsPanel store={base} compact active onSelectModel={vi.fn()} /></I18nProvider>);
    expect(within(list).getByRole("button", { name: /^Model settings: alpha\.gguf/ })).toBeVisible();
    expect(api.listModels).toHaveBeenCalledTimes(1);

    // Rescanning a populated list keeps existing rows mounted instead of inserting a Scanning placeholder div.
    let finishRescan!: (value: typeof initial) => void;
    vi.mocked(api.listModels).mockImplementationOnce(() => new Promise((resolve) => { finishRescan = resolve; }));
    fireEvent.click(screen.getByRole("button", { name: "Rescan" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Cancel scan" })).toBeVisible());
    expect(within(list).getByRole("button", { name: /^Model settings: alpha\.gguf/ })).toBeVisible();
    expect(list.querySelector("div[role='status']")).toBeNull();

    await act(async () => finishRescan(initial));
    await waitFor(() => expect(screen.getByRole("button", { name: "Rescan" })).toBeVisible());
  });

  it("clears scanning state when deactivating the panel while an initial scan is in flight", async () => {
    let finishScan!: (value: { models: api.GgufModel[]; truncated: boolean }) => void;
    vi.mocked(api.listModels).mockImplementationOnce(() => new Promise((resolve) => { finishScan = resolve; }));
    const base = createTestStore({ active_model: "", models_dir: "C:/Models" });
    const view = render(<I18nProvider initialLocale="en"><ModelsPanel store={base} compact active onSelectModel={vi.fn()} /></I18nProvider>);

    expect(await screen.findByRole("button", { name: "Cancel scan" })).toBeVisible();
    view.rerender(<I18nProvider initialLocale="en"><ModelsPanel store={base} compact active={false} onSelectModel={vi.fn()} /></I18nProvider>);
    expect(api.cancelModelScan).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: "Cancel scan" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Rescan" })).toBeVisible();

    await act(async () => finishScan({ models: [], truncated: false }));
    expect(screen.getByRole("button", { name: "Rescan" })).toBeVisible();
  });

  it("keeps copy-path, folder selection, and unload quiet in ActivityCenter while reporting copy errors", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    vi.mocked(api.listModels).mockResolvedValue({
      models: [{ name: "alpha.gguf", path: "C:/Models/alpha.gguf", size_mb: 500, is_vision: false }],
      truncated: false,
    });
    vi.mocked(api.pickModelsDir).mockResolvedValue("/synthetic/next-models");
    const unload = vi.spyOn(api, "unloadModel").mockResolvedValue(undefined);
    const base = createTestStore({ active_model: "C:/Models/alpha.gguf", models_dir: "C:/Models" });
    base.status = { state: "running", model: "C:/Models/alpha.gguf" };

    render(
      <I18nProvider initialLocale="en">
        <PanelFeedbackProvider>
          <ActivityCenter hasActivity={false} title="Tasks" attentionMessage="Attention needed" globalError={false}>
            <PanelFeedbackOutlet />
          </ActivityCenter>
          <ModelsPanel store={base} />
        </PanelFeedbackProvider>
      </I18nProvider>,
    );

    const copyButton = await screen.findByRole("button", { name: "Copy path: alpha.gguf" });
    const popover = screen.getByTestId("activity-center-popover");
    fireEvent.click(copyButton);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(normalizeDisplayPath("C:/Models/alpha.gguf")));
    await waitFor(() => expect(copyButton).toHaveTextContent(panelText.en.copied));
    expect(popover).toHaveAttribute("hidden");
    expect(within(popover).queryByText("Model path copied.")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: panelText.en.browse }));
    await waitFor(() => expect(base.updateConfig).toHaveBeenCalledWith({ models_dir: "/synthetic/next-models" }));
    expect(popover).toHaveAttribute("hidden");
    expect(within(popover).queryByText(panelText.en.modelsSaved)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Unload model" }));
    await waitFor(() => expect(unload).toHaveBeenCalledOnce());
    expect(popover).toHaveAttribute("hidden");
    expect(within(popover).queryByText("Model unloaded.")).not.toBeInTheDocument();

    writeText.mockRejectedValueOnce(new Error("clipboard denied"));
    fireEvent.click(copyButton);
    await waitFor(() => expect(popover).not.toHaveAttribute("hidden"));
    expect(within(popover).getByText(/clipboard denied/)).toBeVisible();
    unload.mockRestore();
  });
});
