import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import * as api from "@/shared/api/index";
import { IpcError } from "@/shared/api/ipcError";
import { I18nProvider } from "@/shared/i18n/i18n";
import { createTestStore } from "@/testing/appStore";
import { defined } from "@/testing/assertDefined";
import { PanelFeedbackOutlet, PanelFeedbackProvider } from "@/shared/components/feedback/PanelFeedback";
import ActivityCenter from "@/app/components/centers/ActivityCenter";
import { getTaskSnapshot, removeTask } from "@/shared/state/taskRegistry";
import { resetPendingDownloadsStoreForTests } from "@/shared/state/pendingDownloadsStore";
import DownloadsCenter from "@/app/components/downloads/DownloadsCenter";
import DiscoverPanel from "./Discover";
import { useModelSettings, type ModelSettingsContext } from "@/shared/state/modelSettingsContext";
import { rememberExecution } from '@/shared/state/modelExecutionState';

import { MODEL_CATALOG_CHANGED } from "@/shared/hooks/useModelCatalog";
import { modelDownloadTaskId, useModelDownloadTask } from "@/shared/state/modelDownloadTask";

const match: { objectContaining: (value: Record<string, unknown>) => unknown } = expect;
vi.mock("@/shared/state/modelSettingsContext", async (importOriginal) => ({ ...await importOriginal<typeof import("@/shared/state/modelSettingsContext")>(), useModelSettings: vi.fn(() => null) }));

vi.mock("@/shared/api/index", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/shared/api/index")>(),
  onModelDownloadProgress: vi.fn(async () => () => undefined), hfSearchModels: vi.fn(), hfModelFiles: vi.fn(), hfDownloadModel: vi.fn(), hfInstalledFiles: vi.fn(),
  hfDownloadSnapshot: vi.fn(), hfInstalledSnapshots: vi.fn(), hfCancelDownload: vi.fn(async () => undefined),
  hfPendingDownloads: vi.fn(async () => []), hfDiscardDownload: vi.fn(async () => undefined),
}));

/** A repository tree with GGUF files and no root safetensors weights. */
function ggufOnly(gguf_files: api.HfFile[]): api.HfRepositoryInspection {
  return { gguf_files, safetensors_files: [], has_root_safetensors: false };
}


/** Download stays disabled until the installed-file lookup has answered. */
async function clickDownload(name: string) {
  const button = await screen.findByRole("button", { name });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
}

describe("Discover path presentation", () => {
  beforeEach(() => { vi.clearAllMocks(); vi.mocked(useModelSettings).mockReturnValue(null); vi.mocked(api.hfInstalledFiles).mockResolvedValue([]); vi.mocked(api.hfInstalledSnapshots).mockResolvedValue([]); resetPendingDownloadsStoreForTests(); localStorage.clear(); });
  afterEach(() => { resetPendingDownloadsStoreForTests(); for (const t of getTaskSnapshot()) removeTask(t.id); });

  it.each([false, true])("offers downloaded files for explicit configuration without changing the active model (projector: %s)", async (projector) => {
    const settings: ModelSettingsContext = { open: vi.fn(), suspended: false, resume: vi.fn(), getRequestConfig: (_id, cfg) => cfg, getRequestProfile: () => null };
    vi.mocked(useModelSettings).mockReturnValue(settings);
    const store = createTestStore({ active_model: "models/current.gguf" });
    const file = projector ? "mmproj.gguf" : "download.gguf";
    const downloadedPath = `models/${file}`;
    vi.mocked(api.hfSearchModels).mockResolvedValue([{ id: "owner/model", author: "owner", downloads: 1, likes: 1, last_modified: "", tags: [], gated: false }]);
    vi.mocked(api.hfModelFiles).mockResolvedValue(ggufOnly([{ path: file, size_bytes: 1000, is_mmproj: projector, download_url: "" }]));
    vi.mocked(api.hfDownloadModel).mockResolvedValue({ path: downloadedPath, repo_id: "owner/model", file_path: file, size_bytes: 1000 });
    render(<I18nProvider initialLocale="en"><DiscoverPanel store={store} /></I18nProvider>);
    // The panel lists the catalog as soon as it opens; wait for that request
    // to settle so the search below is the one under test.
    await screen.findByRole("button", { name: "Search models" });
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "model" } });
    fireEvent.click(screen.getByRole("button", { name: "Search models" }));
    fireEvent.click(await screen.findByRole("button", { name: /owner\/model/ }));
    await clickDownload(`${projector ? "Download projector" : "Download"}: ${file}`);
    fireEvent.click(await screen.findByRole("button", { name: `Configure and run: ${file}` }));
    expect(settings.open).toHaveBeenCalledWith(match.objectContaining({ target: { kind: "default" }, section: projector ? "adapters" : "model", config: match.objectContaining(projector
      ? { active_model: "models/current.gguf", mmproj: downloadedPath }
      : { active_model: downloadedPath }) }));
    expect(api.hfDownloadModel).toHaveBeenCalledOnce();
    expect(store.updateConfig).not.toHaveBeenCalled();
    expect(store.start).not.toHaveBeenCalled();
    expect(store.stop).not.toHaveBeenCalled();
    expect(store.cfg?.active_model).toBe("models/current.gguf");
  });

  it("cleans destination tooltips and download failures while passing the stored destination to downloads", async () => {
    const raw = String.raw`\\?\UNC\server\share\models`;
    const display = String.raw`\\server\share\models`;
    const store = createTestStore({ models_dir: raw });
    vi.mocked(api.hfSearchModels).mockResolvedValue([{ id: "owner/model", author: "owner", downloads: 1, likes: 1, last_modified: "", tags: [], gated: false }]);
    vi.mocked(api.hfModelFiles).mockResolvedValue(ggufOnly([{ path: "model.Q4_K_M.gguf", size_bytes: 1000, is_mmproj: false, download_url: "" }]));
    vi.mocked(api.hfDownloadModel).mockRejectedValue(new IpcError('internal', `Cannot write ${raw}`));
    const { container } = render(<I18nProvider initialLocale="en"><DiscoverPanel store={store} /></I18nProvider>);
    expect(screen.getByText(display)).toHaveAttribute("title", display);
    await screen.findByRole("button", { name: "Search models" });
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "model" } });
    fireEvent.click(screen.getByRole("button", { name: "Search models" }));
    fireEvent.click(await screen.findByRole("button", { name: /owner\/model/ }));
    await clickDownload("Download: model.Q4_K_M.gguf");
    await waitFor(() => expect(api.hfDownloadModel).toHaveBeenCalledWith("owner/model", "model.Q4_K_M.gguf", raw, undefined, undefined, expect.any(String)));
    expect(await screen.findByText(`Cannot write ${display}`)).toBeInTheDocument();
    expect(container.textContent).not.toContain('\\\\?\\');
    expect(store.cfg?.models_dir).toBe(raw);
  });

  it("keeps download progress card inline and does not register a drawer notice count", async () => {
    type DownloadResult = Awaited<ReturnType<typeof api.hfDownloadModel>>;
    let resolveDownload: (value: DownloadResult) => void;
    const downloadPromise = new Promise<DownloadResult>((resolve) => { resolveDownload = resolve; });
    vi.mocked(api.hfSearchModels).mockResolvedValue([{ id: "owner/model", author: "owner", downloads: 1, likes: 1, last_modified: "", tags: [], gated: false }]);
    vi.mocked(api.hfModelFiles).mockResolvedValue(ggufOnly([{ path: "model.gguf", size_bytes: 1000, is_mmproj: false, download_url: "" }]));
    vi.mocked(api.hfDownloadModel).mockReturnValue(downloadPromise);
    const store = createTestStore();
    render(
      <I18nProvider initialLocale="en">
        <PanelFeedbackProvider>
          <ActivityCenter hasActivity={false} title="Activity" attentionMessage="Error" globalError={false}>
            <PanelFeedbackOutlet />
          </ActivityCenter>
          <DiscoverPanel store={store} />
        </PanelFeedbackProvider>
      </I18nProvider>
    );
    await screen.findByRole("button", { name: "Search models" });
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "model" } });
    fireEvent.click(screen.getByRole("button", { name: "Search models" }));
    fireEvent.click(await screen.findByRole("button", { name: /owner\/model/ }));
    await clickDownload("Download: model.gguf");

    const progressBar = screen.getByRole("progressbar", { name: "Download progress" });
    expect(progressBar).toBeVisible();
    expect(progressBar.closest(".app-panel-notices")).toBeNull();
    expect(screen.getByTestId("activity-center-trigger")).toHaveAccessibleName("Activity");
    expect(getTaskSnapshot().some((t) => t.kind === "model-download" && t.state === "running")).toBe(true);

    resolveDownload!({ path: "models/model.gguf", repo_id: "owner/model", file_path: "model.gguf", size_bytes: 1000 });
  });
});

const repo = { id: 'owner/model', author: 'owner', downloads: 1, likes: 1, last_modified: '', tags: [], gated: false };
const snapshot: api.ModelArtifact = {
  path: 'models/hf/owner/model/snapshots/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', name: 'model', format: 'mlx',
  role: 'model', size_bytes: 1000, file_count: 3, architectures: ['LlamaForCausalLM'], model_type: 'llama',
  modalities: { text: true, image: false, audio: false, video: false }, missing: [], incomplete: false, ownership: 'app', notes: [],
};

function settingsContext(): ModelSettingsContext {
  return { open: vi.fn(), suspended: false, resume: vi.fn(), getRequestConfig: (_id, cfg) => cfg, getRequestProfile: () => null };
}

/** Artifact format is a search filter the user picks; it never follows the configured engine. */
function chooseFormat(name: 'All formats' | 'GGUF' | 'HF Safetensors' | 'MLX Safetensors') {
  fireEvent.click(screen.getByRole('combobox', { name: 'Model format' }));
  fireEvent.click(screen.getByRole('option', { name }));
}

describe('Discover runtime journeys', () => {
  it('browses MLX artifacts without assigning an engine and starts setup from the configured engine and runtime', async () => {
    const settings = settingsContext(); vi.mocked(useModelSettings).mockReturnValue(settings);
    const store = createTestStore({ active_provider: 'llama.cpp', active_runtime: 'synthetic-llama-runtime' });
    render(<I18nProvider initialLocale="en"><DiscoverPanel store={store} /></I18nProvider>);
    expect(screen.queryByRole('combobox', { name: 'Inference engine' })).not.toBeInTheDocument();
    chooseFormat('MLX Safetensors');
    await waitFor(() => expect(api.hfSearchModels).toHaveBeenLastCalledWith('', 30, expect.any(String), 'mlx'));
    expect(store.cfg?.active_provider).toBe('llama.cpp');
    expect(store.updateConfig).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: /owner\/model/ }));
    const download = await screen.findByRole('button', { name: "Download complete model folder" });
    await waitFor(() => expect(download).toBeEnabled()); fireEvent.click(download);
    fireEvent.click(await screen.findByRole('button', { name: 'Configure and run' }));
    // The settings editor receives the current execution setup and reports
    // compatibility there; the browsed format never chooses an engine.
    expect(settings.open).toHaveBeenCalledWith(match.objectContaining({ config: match.objectContaining({ active_provider: 'llama.cpp', active_runtime: 'synthetic-llama-runtime', active_model: snapshot.path }) }));
    expect(store.updateConfig).not.toHaveBeenCalled();
    expect(store.cfg?.active_provider).toBe('llama.cpp');
  });
  beforeEach(() => {
    vi.clearAllMocks(); localStorage.clear(); resetPendingDownloadsStoreForTests();
    vi.mocked(useModelSettings).mockReturnValue(settingsContext());
    vi.mocked(api.hfInstalledSnapshots).mockResolvedValue([]);
    vi.mocked(api.hfInstalledFiles).mockResolvedValue([]);
    vi.mocked(api.hfSearchModels).mockResolvedValue([repo]);
    // Root safetensors weights in the actual tree make the snapshot download
    // available; GGUF journeys below replace this with their own tree.
    vi.mocked(api.hfModelFiles).mockResolvedValue({ gguf_files: [], safetensors_files: [{ path: 'model.safetensors', size_bytes: 1000 }], has_root_safetensors: true });
    vi.mocked(api.hfDownloadSnapshot).mockResolvedValue(snapshot);
  });
  afterEach(() => { resetPendingDownloadsStoreForTests(); for (const task of getTaskSnapshot()) removeTask(task.id); });

  it.each(['llama.cpp', 'vllm', 'mlx-vlm'] as const)('opens on every repository format and preserves %s with its runtime through MLX setup', async provider => {
    const settings = settingsContext(); vi.mocked(useModelSettings).mockReturnValue(settings);
    const store = createTestStore({ active_provider: provider, active_runtime: `synthetic-${provider}-runtime` });
    render(<I18nProvider initialLocale="en"><DiscoverPanel store={store} /></I18nProvider>);
    await waitFor(() => expect(api.hfSearchModels).toHaveBeenCalledWith('', 30, expect.any(String), 'all'));
    expect(screen.getByRole('combobox', { name: 'Model format' })).toHaveTextContent('All formats');
    fireEvent.click(screen.getByRole('combobox', { name: 'Model format' }));
    for (const name of ['All formats', 'GGUF', 'HF Safetensors', 'MLX Safetensors']) expect(screen.getByRole('option', { name })).not.toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(screen.getByRole('option', { name: 'MLX Safetensors' }));
    await waitFor(() => expect(api.hfSearchModels).toHaveBeenLastCalledWith('', 30, expect.any(String), 'mlx'));
    fireEvent.click(await screen.findByRole('button', { name: /owner\/model/ }));
    const download = await screen.findByRole('button', { name: "Download complete model folder" });
    await waitFor(() => expect(download).toBeEnabled()); fireEvent.click(download);
    fireEvent.click(await screen.findByRole('button', { name: 'Configure and run' }));
    expect(settings.open).toHaveBeenCalledWith(match.objectContaining({ config: match.objectContaining({ active_provider: provider, active_runtime: store.cfg?.active_runtime, active_model: snapshot.path }) }));
    expect(api.hfModelFiles).toHaveBeenCalledWith(repo.id);
    expect(store.updateConfig).not.toHaveBeenCalled();
  });

  it('keeps the browsed format when the configured engine changes in flight and configures with the newer engine', async () => {
    let finish!: (artifact: api.ModelArtifact) => void;
    vi.mocked(api.hfDownloadSnapshot).mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const settings = settingsContext(); vi.mocked(useModelSettings).mockReturnValue(settings);
    const store = createTestStore({ active_provider: 'vllm', active_runtime: 'synthetic-vllm-metal' });
    const renderPanel = () => <I18nProvider initialLocale="en"><DiscoverPanel store={store} /></I18nProvider>;
    const view = render(renderPanel());
    chooseFormat('HF Safetensors');
    await waitFor(() => expect(api.hfSearchModels).toHaveBeenLastCalledWith('', 30, expect.any(String), 'safetensors'));
    fireEvent.click(await screen.findByRole('button', { name: /owner\/model/ }));
    const download = await screen.findByRole('button', { name: "Download complete model folder" });
    await waitFor(() => expect(download).toBeEnabled()); fireEvent.click(download);
    const searches = vi.mocked(api.hfSearchModels).mock.calls.length;
    store.cfg!.active_provider = 'mlx-vlm'; store.cfg!.active_runtime = 'another-runtime'; view.rerender(renderPanel());
    await act(async () => finish(snapshot));
    // An engine change elsewhere neither resets the browse state nor lets the
    // download resurrect the engine that was configured when it started.
    expect(api.hfSearchModels).toHaveBeenCalledTimes(searches);
    expect(screen.getByRole('combobox', { name: 'Model format' })).toHaveTextContent('HF Safetensors');
    fireEvent.click(await screen.findByRole('button', { name: 'Configure and run' }));
    expect(settings.open).toHaveBeenCalledWith(match.objectContaining({ config: match.objectContaining({ active_provider: 'mlx-vlm', active_runtime: 'another-runtime', active_model: snapshot.path }) }));
    expect(store.updateConfig).not.toHaveBeenCalled();
  });

  it.each(['repository', 'search', 'destination'] as const)('finishes an owned snapshot without publishing stale actions after changing the %s', async change => {
    let finish!: (artifact: api.ModelArtifact) => void;
    vi.mocked(api.hfDownloadSnapshot).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    vi.mocked(api.hfSearchModels).mockResolvedValue([repo, { ...repo, id: 'owner/other' }]);
    const store = createTestStore();
    const page = () => <I18nProvider initialLocale="en"><DiscoverPanel store={store} /></I18nProvider>;
    const view = render(page());
    fireEvent.click(await screen.findByRole('button', { name: /owner\/model/ }));
    await clickDownload('Download complete model folder');
    if (change === 'repository') fireEvent.click(screen.getByRole('button', { name: /owner\/other/ }));
    else if (change === 'search') fireEvent.click(screen.getByRole('button', { name: 'Search models' }));
    else { store.cfg!.models_dir = '/synthetic/other-destination'; view.rerender(page()); }
    const catalogChanged = vi.fn();
    window.addEventListener(MODEL_CATALOG_CHANGED, catalogChanged);
    try {
      await act(async () => finish(snapshot));
      expect(getTaskSnapshot().find(task => task.kind === 'model-download')?.state).toBe('completed');
      expect(catalogChanged).toHaveBeenCalledOnce();
      expect(screen.queryByRole('button', { name: 'Configure and run' })).not.toBeInTheDocument();
      expect(screen.queryByText('Download complete')).not.toBeInTheDocument();
      expect(store.updateConfig).not.toHaveBeenCalled();
    } finally { window.removeEventListener(MODEL_CATALOG_CHANGED, catalogChanged); }
  });

  it.each(['repository', 'destination', 'format'] as const)('removes a completed snapshot action immediately when changing the %s', async change => {
    vi.mocked(api.hfSearchModels).mockResolvedValue([repo, { ...repo, id: 'owner/other' }]);
    const store = createTestStore();
    const page = () => <I18nProvider initialLocale="en"><DiscoverPanel store={store} /></I18nProvider>;
    const view = render(page());
    fireEvent.click(await screen.findByRole('button', { name: /owner\/model/ }));
    await clickDownload('Download complete model folder');
    await screen.findByRole('button', { name: 'Configure and run' });
    if (change === 'repository') fireEvent.click(screen.getByRole('button', { name: /owner\/other/ }));
    else if (change === 'format') chooseFormat('GGUF');
    else { store.cfg!.models_dir = '/synthetic/other-destination'; view.rerender(page()); }
    expect(screen.queryByRole('button', { name: 'Configure and run' })).not.toBeInTheDocument();
    expect(screen.queryByText('Download complete')).not.toBeInTheDocument();
  });

  it.each([
    { snapshot: false, failure: new IpcError('cancelled', 'Transfer interrupted by request'), state: 'cancelled' },
    { snapshot: true, failure: new IpcError('cancelled', 'Transfer interrupted by request'), state: 'cancelled' },
    { snapshot: false, failure: new IpcError('internal', 'model download cancelled'), state: 'failed' },
    { snapshot: true, failure: new IpcError('internal', 'model download cancelled'), state: 'failed' },
  ])('classifies a resumed download by kind (snapshot: $snapshot, result: $state)', async ({ snapshot, failure, state }) => {
    const entry: api.PendingDownload = {
      id: 'pending-model', repo_id: repo.id, file_path: snapshot ? null : 'model.gguf', revision: 'a'.repeat(40),
      snapshot, models_dir: 'models', include_companions: false, label: 'Interrupted model',
      total: 1000, received: 400, updated_at: 0, files: [],
    };
    vi.mocked(api.hfPendingDownloads).mockResolvedValueOnce([entry]);
    if (snapshot) vi.mocked(api.hfDownloadSnapshot).mockRejectedValueOnce(failure);
    else vi.mocked(api.hfDownloadModel).mockRejectedValueOnce(failure);
    const store = createTestStore();
    render(<I18nProvider initialLocale="en"><DownloadsCenter /><DiscoverPanel store={store} /></I18nProvider>);
    fireEvent.click(await screen.findByTestId('downloads-center-trigger'));
    fireEvent.click(await screen.findByRole('button', { name: 'Resume: Interrupted model' }));
    await waitFor(() => expect(getTaskSnapshot().find(task => task.kind === 'model-download')?.state).toBe(state));
    if (state === 'failed') expect(screen.getByRole('alert')).toHaveTextContent(failure.message);
    else expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(store.updateConfig).not.toHaveBeenCalled();
    expect(store.start).not.toHaveBeenCalled();
  });

  it('shows received bytes without a false percentage until a positive transfer total arrives', async () => {
    let rejectDownload!: (cause: Error) => void;
    vi.mocked(api.hfDownloadSnapshot).mockReturnValueOnce(new Promise((_, reject) => { rejectDownload = reject; }));
    function DownloadHarness() {
      useModelDownloadTask();
      return <DiscoverPanel store={store} />;
    }
    const store = createTestStore();
    render(<I18nProvider initialLocale="en"><DownloadHarness /></I18nProvider>);
    fireEvent.click(await screen.findByRole('button', { name: /owner\/model/ }));
    await clickDownload('Download complete model folder');
    await waitFor(() => expect(api.hfDownloadSnapshot).toHaveBeenCalledOnce());
    const downloadId = defined(vi.mocked(api.hfDownloadSnapshot).mock.calls[0]?.[4]);
    const report = defined(vi.mocked(api.onModelDownloadProgress).mock.calls[0])[0];
    act(() => report({ download_id: downloadId, repo_id: 'owner/model', file_path: 'weights.safetensors', phase: 'downloading', received: 1024, total: 0 }));
    const progress = screen.getByRole('progressbar', { name: 'Download progress' });
    const cardEl = progress.closest<HTMLElement>('[role="status"]')!;
    const card = within(cardEl);
    expect(progress).not.toHaveAttribute('value');
    expect(cardEl.querySelector('.discover-row-transfer__bytes')).toHaveTextContent('1.0 KiB');
    expect(cardEl.querySelector('.discover-row-transfer__percent')).toBeEmptyDOMElement();
    expect(cardEl.querySelector('.discover-row-transfer__speed')).toBeEmptyDOMElement();
    expect(cardEl.querySelector('.discover-row-transfer__eta')).toBeEmptyDOMElement();
    expect(card.queryByText(/%|of 0 B/)).not.toBeInTheDocument();
    expect(card.getByRole('button', { name: 'Pause' })).toBeEnabled();
    act(() => report({ download_id: downloadId, repo_id: 'owner/model', file_path: 'weights.safetensors', phase: 'downloading', received: 1024, total: 4096 }));
    expect(progress).toHaveAttribute('value', '25');
    expect(cardEl.querySelector('.discover-row-transfer__percent')).toHaveTextContent('25%');
    expect(cardEl.querySelector('.discover-row-transfer__bytes')).toHaveTextContent('1.0 KiB of 4.0 KiB');
    const pauseButton = card.getByRole('button', { name: 'Pause' });
    expect(pauseButton.querySelector('[data-label="Pause"]')).toBeInTheDocument();
    expect(pauseButton.querySelector('[data-label="Cancelling"]')).toBeInTheDocument();
    fireEvent.click(pauseButton);
    await waitFor(() => expect(api.hfCancelDownload).toHaveBeenCalledWith(downloadId));
    expect(card.getByRole('button', { name: 'Cancelling' })).toBeDisabled();
    await act(async () => rejectDownload(new IpcError('cancelled', 'model download cancelled')));
    expect(getTaskSnapshot().find(task => task.kind === 'model-download')?.state).toBe('cancelled');
  });

  it('retires pending GGUF responses when the user switches to MLX search', async () => {
    let oldSearch!: (models: api.HfModel[]) => void;
    vi.mocked(api.hfSearchModels).mockReturnValueOnce(new Promise(resolve => { oldSearch = resolve; }));
    render(<I18nProvider initialLocale="en"><DiscoverPanel store={createTestStore()} /></I18nProvider>);
    chooseFormat('MLX Safetensors');
    await waitFor(() => expect(api.hfSearchModels).toHaveBeenLastCalledWith('', 30, expect.any(String), 'mlx'));
    await act(async () => oldSearch([{ ...repo, id: 'old/gguf' }]));
    expect(screen.queryByRole('button', { name: /old\/gguf/ })).not.toBeInTheDocument();
    expect(await screen.findByRole('button', { name: /owner\/model/ })).toBeInTheDocument();
  });

  it('downloads snapshots while a model is loaded', async () => {
    const store = createTestStore(); store.status = { state: 'running' };
    render(<I18nProvider initialLocale="en"><DiscoverPanel store={store} /></I18nProvider>);
    chooseFormat('HF Safetensors');
    fireEvent.click(await screen.findByRole('button', { name: /owner\/model/ }));
    const download = await screen.findByRole('button', { name: "Download complete model folder" });
    await waitFor(() => expect(download).toBeEnabled()); fireEvent.click(download);
    await waitFor(() => expect(api.hfDownloadSnapshot).toHaveBeenCalled());
  });

  it('classifies native cancellation independently of wording and allows a verified retry without overlapping transfers', async () => {
    let rejectDownload!: (error: Error) => void;
    vi.mocked(api.hfDownloadSnapshot).mockReturnValueOnce(new Promise((_resolve, reject) => { rejectDownload = reject; }));
    render(<I18nProvider initialLocale="en"><DiscoverPanel store={createTestStore()} /></I18nProvider>);
    chooseFormat('HF Safetensors');
    fireEvent.click(await screen.findByRole('button', { name: /owner\/model/ }));
    const download = await screen.findByRole('button', { name: "Download complete model folder" });
    await waitFor(() => expect(download).toBeEnabled()); fireEvent.click(download);
    expect(download).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    await waitFor(() => expect(api.hfCancelDownload).toHaveBeenCalledOnce());
    expect(download).toBeDisabled();
    await act(async () => rejectDownload(new IpcError('cancelled', 'Transfer interrupted by request')));
    expect(getTaskSnapshot().find(task => task.kind === 'model-download')?.state).toBe('cancelled');
    await waitFor(() => expect(download).toBeEnabled()); fireEvent.click(download);
    await waitFor(() => expect(api.hfDownloadSnapshot).toHaveBeenCalledTimes(2));
  });

  it.each([
    { failure: new IpcError('unavailable', 'network failed'), state: 'failed' },
    { failure: new IpcError('cancelled', 'model download cancelled'), state: 'cancelled' },
    { failure: new IpcError('internal', 'model download cancelled'), state: 'failed' },
  ])('clears a prior snapshot success notice before a retry ends with $state', async ({ failure, state }) => {
    let rejectRetry!: (error: Error) => void;
    vi.mocked(api.hfDownloadSnapshot).mockResolvedValueOnce(snapshot)
      .mockReturnValueOnce(new Promise((_resolve, reject) => { rejectRetry = reject; }));
    const store = createTestStore();
    render(<I18nProvider initialLocale="en"><DiscoverPanel store={store} /></I18nProvider>);
    chooseFormat('HF Safetensors');
    fireEvent.click(await screen.findByRole('button', { name: /owner\/model/ }));
    const download = await screen.findByRole('button', { name: "Download complete model folder" });
    await waitFor(() => expect(download).toBeEnabled()); fireEvent.click(download);
    expect(await screen.findByText('Download complete')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Configure and run' })).toBeVisible();

    await waitFor(() => expect(download).toBeEnabled()); fireEvent.click(download);
    await waitFor(() => expect(api.hfDownloadSnapshot).toHaveBeenCalledTimes(2));
    expect(screen.queryByText('Download complete')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Configure and run' })).not.toBeInTheDocument();
    const retryDownloadId = defined(vi.mocked(api.hfDownloadSnapshot).mock.calls[1]?.[4]);
    await act(async () => rejectRetry(failure));
    expect(getTaskSnapshot().find(task => task.id === modelDownloadTaskId(retryDownloadId))?.state).toBe(state);
    expect(screen.queryByText('Download complete')).not.toBeInTheDocument();
    if (state === 'failed') expect(screen.getByText(failure.message)).toBeVisible();
    expect(store.updateConfig).not.toHaveBeenCalled();
    expect(store.start).not.toHaveBeenCalled();
  });

  it('marks complete snapshots and exposes interrupted snapshots for retry', async () => {
    vi.mocked(api.hfInstalledSnapshots).mockResolvedValue([snapshot, { ...snapshot, path: 'models/interrupted', incomplete: true, missing: ['weights.safetensors'] }]);
    render(<I18nProvider initialLocale="en"><DiscoverPanel store={createTestStore()} /></I18nProvider>);
    chooseFormat('HF Safetensors');
    fireEvent.click(await screen.findByRole('button', { name: /owner\/model/ }));
    expect(await screen.findByText('Installed')).toBeInTheDocument();
    expect(await screen.findByText('Required files are missing.')).toBeInTheDocument();
    expect(api.hfInstalledSnapshots).toHaveBeenCalledWith('owner/model', 'models');
  });

  it.each([
    ['llama.cpp', false], ['llama.cpp', true], ['vllm', true], ['mlx-vlm', true],
  ] as const)('offers same-repository GGUF companions under %s and downloads them only after explicit selection (opt in: %s)', async (provider, include) => {
    const settings = settingsContext(); vi.mocked(useModelSettings).mockReturnValue(settings);
    const store = createTestStore({ active_provider: provider, active_runtime: `synthetic-${provider}-runtime` });
    vi.mocked(api.hfModelFiles).mockResolvedValue(ggufOnly([{ path: 'model.gguf', size_bytes: 10, is_mmproj: false, download_url: '', companions_available: true }]));
    vi.mocked(api.hfDownloadModel).mockResolvedValue({ path: 'models/model.gguf', repo_id: repo.id, file_path: 'model.gguf', size_bytes: 10 });
    render(<I18nProvider initialLocale="en"><DiscoverPanel store={store} /></I18nProvider>);
    fireEvent.click(await screen.findByRole('button', { name: /owner\/model/ }));
    const checkbox = await screen.findByRole('checkbox', { name: 'Download GGUF with local config and tokenizer' });
    expect(checkbox).not.toBeChecked();
    if (include) fireEvent.click(checkbox);
    await clickDownload('Download: model.gguf');
    await waitFor(() => {
      if (include) {
        expect(api.hfDownloadModel).toHaveBeenCalledWith(repo.id, 'model.gguf', 'models', true, undefined, expect.any(String));
      } else {
        expect(api.hfDownloadModel).toHaveBeenCalledWith(repo.id, 'model.gguf', 'models', undefined, undefined, expect.any(String));
      }
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Configure and run: model.gguf' }));
    expect(settings.open).toHaveBeenCalledWith(match.objectContaining({ config: match.objectContaining({ active_provider: provider, active_runtime: `synthetic-${provider}-runtime`, active_model: 'models/model.gguf' }) }));
    expect(store.updateConfig).not.toHaveBeenCalled();
  });

  it('does not offer the companion option when the repository supplies no GGUF companions', async () => {
    vi.mocked(api.hfModelFiles).mockResolvedValue(ggufOnly([{ path: 'model.gguf', size_bytes: 10, is_mmproj: false, download_url: '' }]));
    render(<I18nProvider initialLocale="en"><DiscoverPanel store={createTestStore({ active_provider: 'vllm' })} /></I18nProvider>);
    fireEvent.click(await screen.findByRole('button', { name: /owner\/model/ }));
    expect(await screen.findByRole('button', { name: 'Download: model.gguf' })).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: 'Download GGUF with local config and tokenizer' })).not.toBeInTheDocument();
  });

  it('downloads a split GGUF with one action and configures its first shard after all parts arrive', async () => {
    const settings = settingsContext(); vi.mocked(useModelSettings).mockReturnValue(settings);
    const first = 'model-00001-of-00002.gguf', second = 'model-00002-of-00002.gguf';
    vi.mocked(api.hfModelFiles).mockResolvedValue(ggufOnly([first, second].map(path => ({ path, size_bytes: 10, is_mmproj: false, download_url: '' }))));
    const installed: api.HfInstalledFile[] = [];
    vi.mocked(api.hfInstalledFiles).mockImplementation(async () => installed.map(entry => ({ ...entry })));
    vi.mocked(api.hfDownloadModel).mockImplementation(async (_repo, path) => {
      installed.push(...[first, second].map(part => ({ path: part, local_path: `models/${part}`, size_bytes: 10, missing_shards: [] })));
      return { path: `models/${first}`, repo_id: repo.id, file_path: path, size_bytes: 20 };
    });
    render(<I18nProvider initialLocale="en"><DiscoverPanel store={createTestStore()} /></I18nProvider>);
    fireEvent.click(await screen.findByRole('button', { name: /owner\/model/ }));
    expect(await screen.findByText('Split model · 2 files')).toBeVisible();
    expect(screen.getByText('20 B')).toBeVisible();
    expect(screen.queryByText(second)).not.toBeInTheDocument();
    await clickDownload('Download: model.gguf');
    await waitFor(() => expect(api.hfDownloadModel).toHaveBeenCalledOnce());
    fireEvent.click(await screen.findByRole('button', { name: 'Configure and run: model.gguf' }));
    expect(api.hfDownloadModel).toHaveBeenCalledWith(repo.id, first, 'models', undefined, undefined, expect.any(String));
    expect(await screen.findByRole('button', { name: 'Installed: model.gguf' })).toBeDisabled();
    expect(settings.open).toHaveBeenCalledWith(match.objectContaining({ config: match.objectContaining({ active_model: `models/${first}` }) }));
  });

  it.each([
    { failure: new IpcError('cancelled', 'model download cancelled'), state: 'cancelled' },
    { failure: new IpcError('cancelled', 'Transfer interrupted by request'), state: 'cancelled' },
    { failure: new IpcError('unavailable', 'network failed'), state: 'failed' },
    { failure: new IpcError('internal', 'model download cancelled'), state: 'failed' },
  ])('keeps a partial split model retryable after $state', async ({ failure, state }) => {
    const settings = settingsContext(); vi.mocked(useModelSettings).mockReturnValue(settings);
    const first = 'model-00001-of-00002.gguf', second = 'model-00002-of-00002.gguf';
    vi.mocked(api.hfModelFiles).mockResolvedValue(ggufOnly([first, second].map(path => ({ path, size_bytes: 10, is_mmproj: false, download_url: '' }))));
    const installed: api.HfInstalledFile[] = [];
    vi.mocked(api.hfInstalledFiles).mockImplementation(async () => installed.map(entry => ({ ...entry })));
    vi.mocked(api.hfDownloadModel).mockImplementationOnce(async () => {
      installed.push({ path: first, local_path: `models/${first}`, size_bytes: 10, missing_shards: [second] });
      throw failure;
    }).mockImplementationOnce(async () => {
      defined(installed[0]).missing_shards = [];
      installed.push({ path: second, local_path: `models/${second}`, size_bytes: 10, missing_shards: [] });
      return { path: `models/${first}`, repo_id: repo.id, file_path: first, size_bytes: 20 };
    });
    render(<I18nProvider initialLocale="en"><DiscoverPanel store={createTestStore()} /></I18nProvider>);
    fireEvent.click(await screen.findByRole('button', { name: /owner\/model/ }));
    await clickDownload('Download: model.gguf');
    expect(await screen.findByText('Incomplete model · 1 of 2 files missing')).toBeVisible();
    expect(screen.queryByRole('button', { name: /^Configure and run/ })).not.toBeInTheDocument();
    const firstDownloadId = defined(vi.mocked(api.hfDownloadModel).mock.calls[0]?.[5]);
    expect(getTaskSnapshot().find(task => task.id === modelDownloadTaskId(firstDownloadId))?.state).toBe(state);
    await clickDownload('Download: model.gguf');
    expect(await screen.findByRole('button', { name: 'Configure and run: model.gguf' })).toBeEnabled();
    expect(api.hfDownloadModel).toHaveBeenCalledTimes(2);
    expect(api.hfDownloadModel).toHaveBeenLastCalledWith(repo.id, first, 'models', undefined, undefined, expect.any(String));
    expect(await screen.findByRole('button', { name: 'Installed: model.gguf' })).toBeDisabled();
  });

  it('restores the downloaded models provider-specific settings while preserving the explicitly selected runtime', async () => {
    const settings = settingsContext(); vi.mocked(useModelSettings).mockReturnValue(settings);
    const store = createTestStore({ active_provider: 'vllm', active_runtime: 'synthetic-vllm-metal', ctx_size: 2048 });
    rememberExecution({ ...store.cfg!, active_model: snapshot.path, active_runtime: 'older-runtime', ctx_size: 8192, provider_options: { vllm: { max_model_len: 8192 } } });
    render(<I18nProvider initialLocale="en"><DiscoverPanel store={store} /></I18nProvider>);
    chooseFormat('HF Safetensors');
    fireEvent.click(await screen.findByRole('button', { name: /owner\/model/ }));
    const download = await screen.findByRole('button', { name: "Download complete model folder" });
    await waitFor(() => expect(download).toBeEnabled()); fireEvent.click(download);
    fireEvent.click(await screen.findByRole('button', { name: 'Configure and run' }));
    // vLLM restores its own context option; the inactive llama.cpp context
    // field remains separate under the provider-specific profile allowlist.
    await waitFor(() => expect(settings.open).toHaveBeenCalledWith(match.objectContaining({ config: match.objectContaining({ active_provider: 'vllm', active_runtime: 'synthetic-vllm-metal', ctx_size: 2048, provider_options: { vllm: { max_model_len: 8192 } } }) })));
  });

  it('keeps successful downloads completed when a model started before fallback setup could run', async () => {
    vi.mocked(useModelSettings).mockReturnValue(null);
    let finish!: (value: Awaited<ReturnType<typeof api.hfDownloadModel>>) => void;
    vi.mocked(api.hfDownloadModel).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    vi.mocked(api.hfModelFiles).mockResolvedValue(ggufOnly([{ path: 'model.gguf', size_bytes: 10, is_mmproj: false, download_url: '' }]));
    const store = createTestStore();
    render(<I18nProvider initialLocale="en"><DiscoverPanel store={store} /></I18nProvider>);
    fireEvent.click(await screen.findByRole('button', { name: /owner\/model/ }));
    await clickDownload('Download: model.gguf');
    store.status = { state: 'running' };
    await act(async () => finish({ path: 'models/model.gguf', file_path: 'model.gguf', repo_id: repo.id, size_bytes: 10 }));
    expect(store.updateConfig).not.toHaveBeenCalled();
    expect(getTaskSnapshot().find(task => task.kind === 'model-download')?.state).toBe('completed');
  });
});

describe('Discover across every repository format', () => {
  beforeEach(() => {
    vi.clearAllMocks(); localStorage.clear(); resetPendingDownloadsStoreForTests();
    vi.mocked(useModelSettings).mockReturnValue(settingsContext());
    vi.mocked(api.hfInstalledSnapshots).mockResolvedValue([]);
    vi.mocked(api.hfInstalledFiles).mockResolvedValue([]);
    vi.mocked(api.hfSearchModels).mockResolvedValue([repo]);
    vi.mocked(api.hfDownloadSnapshot).mockResolvedValue(snapshot);
  });
  afterEach(() => { resetPendingDownloadsStoreForTests(); for (const task of getTaskSnapshot()) removeTask(task.id); });

  const mixed: api.HfRepositoryInspection = {
    gguf_files: [{ path: 'model.Q4_K_M.gguf', size_bytes: 10, is_mmproj: false, download_url: '' }],
    safetensors_files: [{ path: 'model.safetensors', size_bytes: 1000 }],
    has_root_safetensors: true,
  };

  it('lists repositories of every format by default and narrows them only under an explicit filter', async () => {
    const onnx = { ...repo, id: 'owner/onnx-model', tags: ['onnx'] };
    const gguf = { ...repo, id: 'owner/gguf-model', tags: ['gguf'] };
    // The synthetic Hub answers per requested scope: every repository without
    // a filter, GGUF repositories under the GGUF filter, nothing otherwise.
    vi.mocked(api.hfSearchModels).mockImplementation(async (_query, _limit, _sort, format) =>
      format === 'all' ? [onnx, gguf] : format === 'gguf' ? [gguf] : []);
    render(<I18nProvider initialLocale="en"><DiscoverPanel store={createTestStore()} /></I18nProvider>);
    expect(await screen.findByRole('button', { name: /owner\/onnx-model/ })).toBeVisible();
    expect(screen.getByRole('button', { name: /owner\/gguf-model/ })).toBeVisible();
    chooseFormat('GGUF');
    expect(await screen.findByRole('button', { name: /owner\/gguf-model/ })).toBeVisible();
    await waitFor(() => expect(screen.queryByRole('button', { name: /owner\/onnx-model/ })).not.toBeInTheDocument());
    chooseFormat('All formats');
    expect(await screen.findByRole('button', { name: /owner\/onnx-model/ })).toBeVisible();
    expect(screen.getByRole('button', { name: /owner\/gguf-model/ })).toBeVisible();
  });

  it('keeps a repository without GGUF or root safetensors searchable with its model card and no in-app download', async () => {
    vi.mocked(api.hfSearchModels).mockResolvedValue([{ ...repo, pipeline_tag: 'feature-extraction' }]);
    vi.mocked(api.hfModelFiles).mockResolvedValue({ gguf_files: [], safetensors_files: [], has_root_safetensors: false });
    const store = createTestStore({ active_provider: 'vllm', active_runtime: 'synthetic-vllm-runtime' });
    render(<I18nProvider initialLocale="en"><DiscoverPanel store={store} /></I18nProvider>);
    fireEvent.click(await screen.findByRole('button', { name: /owner\/model/ }));
    expect(await screen.findByText(/no in-app download under the current format filter/)).toBeVisible();
    // Neither the search scope nor a task tag is presented as file-format evidence.
    expect(screen.queryByText(/^Model format ·/)).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Model card on Hugging Face' })).toHaveAttribute('href', 'https://huggingface.co/owner/model');
    expect(screen.queryByRole('button', { name: 'Download complete model folder' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Download/ })).not.toBeInTheDocument();
    expect(api.hfInstalledSnapshots).not.toHaveBeenCalled();
    expect(store.updateConfig).not.toHaveBeenCalled();
  });

  it.each([
    ['All formats', true, true],
    ['GGUF', true, false],
    ['HF Safetensors', false, true],
  ] as const)('offers a mixed repository the actions its files support under %s', async (filter, gguf, folder) => {
    vi.mocked(api.hfModelFiles).mockResolvedValue(mixed);
    render(<I18nProvider initialLocale="en"><DiscoverPanel store={createTestStore()} /></I18nProvider>);
    if (filter !== 'All formats') chooseFormat(filter);
    fireEvent.click(await screen.findByRole('button', { name: /owner\/model/ }));
    await waitFor(() => expect(api.hfModelFiles).toHaveBeenCalledWith(repo.id));
    if (folder) expect(await screen.findByRole('button', { name: 'Download complete model folder' })).toBeInTheDocument();
    if (gguf) expect(await screen.findByRole('button', { name: 'Download: model.Q4_K_M.gguf' })).toBeInTheDocument();
    if (!folder) expect(screen.queryByRole('button', { name: 'Download complete model folder' })).not.toBeInTheDocument();
    if (!gguf) expect(screen.queryByRole('button', { name: 'Download: model.Q4_K_M.gguf' })).not.toBeInTheDocument();
    expect(screen.queryByText(/no in-app download/)).not.toBeInTheDocument();
  });

  it('downloads a snapshot reachable from the default listing without choosing an engine', async () => {
    vi.mocked(api.hfModelFiles).mockResolvedValue({ gguf_files: [], safetensors_files: [{ path: 'model.safetensors', size_bytes: 1000 }], has_root_safetensors: true });
    const store = createTestStore({ active_provider: 'llama.cpp', active_runtime: 'synthetic-llama-runtime' });
    render(<I18nProvider initialLocale="en"><DiscoverPanel store={store} /></I18nProvider>);
    fireEvent.click(await screen.findByRole('button', { name: /owner\/model/ }));
    const download = await screen.findByRole('button', { name: 'Download complete model folder' });
    await waitFor(() => expect(download).toBeEnabled()); fireEvent.click(download);
    await waitFor(() => expect(api.hfDownloadSnapshot).toHaveBeenCalledWith(repo.id, 'models', undefined, undefined, expect.any(String)));
    expect(await screen.findByRole('button', { name: 'Configure and run' })).toBeVisible();
    expect(store.updateConfig).not.toHaveBeenCalled();
    expect(store.cfg?.active_provider).toBe('llama.cpp');
  });

  it('offers no snapshot while the file tree is loading or after it fails', async () => {
    let fail!: (error: Error) => void;
    vi.mocked(api.hfModelFiles).mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject; }));
    render(<I18nProvider initialLocale="en"><DiscoverPanel store={createTestStore()} /></I18nProvider>);
    fireEvent.click(await screen.findByRole('button', { name: /owner\/model/ }));
    expect(await screen.findByText('Reading repository files')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Download complete model folder' })).not.toBeInTheDocument();
    await act(async () => fail(new Error('tree unavailable')));
    expect(await screen.findByText('tree unavailable')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Download complete model folder' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Download/ })).not.toBeInTheDocument();
    expect(api.hfInstalledSnapshots).not.toHaveBeenCalled();
  });

  it('never applies a previous repository tree to a newer selection', async () => {
    let releaseFirst!: (value: api.HfRepositoryInspection) => void;
    vi.mocked(api.hfSearchModels).mockResolvedValue([{ ...repo, id: 'owner/first' }, { ...repo, id: 'owner/second' }]);
    vi.mocked(api.hfModelFiles)
      .mockReturnValueOnce(new Promise(resolve => { releaseFirst = resolve; }))
      .mockResolvedValueOnce({ gguf_files: [], safetensors_files: [], has_root_safetensors: false });
    render(<I18nProvider initialLocale="en"><DiscoverPanel store={createTestStore()} /></I18nProvider>);
    fireEvent.click(await screen.findByRole('button', { name: /owner\/first/ }));
    fireEvent.click(screen.getByRole('button', { name: /owner\/second/ }));
    expect(await screen.findByText(/no in-app download/)).toBeVisible();
    await act(async () => releaseFirst(mixed));
    expect(screen.queryByRole('button', { name: 'Download complete model folder' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Download: model.Q4_K_M.gguf' })).not.toBeInTheDocument();
    expect(api.hfInstalledSnapshots).not.toHaveBeenCalled();
  });

  it('disables Resume and Discard while a pending download discard is in flight and surfaces snapshot errors', async () => {
    let finishDiscard!: () => void;
    vi.mocked(api.hfPendingDownloads).mockResolvedValueOnce([{
      id: 'pending-1',
      repo_id: 'owner/model',
      file_path: 'model.gguf',
      revision: null,
      snapshot: false,
      models_dir: 'models',
      include_companions: false,
      label: 'model.gguf',
      total: 1000,
      received: 250,
      updated_at: 1,
      files: [{ path: 'model.gguf', size: 1000 }],
    }]);
    vi.mocked(api.hfDiscardDownload).mockImplementationOnce(() => new Promise<void>(resolve => { finishDiscard = resolve; }));
    vi.mocked(api.hfDownloadSnapshot).mockRejectedValueOnce(new Error('Snapshot transfer failed'));
    vi.mocked(api.hfModelFiles).mockResolvedValueOnce(mixed);

    render(<I18nProvider initialLocale="en"><DownloadsCenter /><DiscoverPanel store={createTestStore()} /></I18nProvider>);
    fireEvent.click(await screen.findByTestId('downloads-center-trigger'));
    const discard = await screen.findByRole('button', { name: 'Discard: model.gguf' });
    const resume = screen.getByRole('button', { name: 'Resume: model.gguf' });
    fireEvent.click(discard);
    const dialog = await screen.findByRole('dialog', { name: 'Discard this paused download?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Discard' }));

    await waitFor(() => expect(api.hfDiscardDownload).toHaveBeenCalledWith('pending-1'));
    expect(discard).toBeDisabled();
    expect(resume).toBeDisabled();
    fireEvent.click(discard);
    expect(api.hfDiscardDownload).toHaveBeenCalledOnce();
    await act(async () => finishDiscard());

    fireEvent.click(await screen.findByRole('button', { name: /owner\/model/ }));
    await clickDownload('Download complete model folder');
    const discoverPanel = defined(
      screen
        .getByRole('heading', { name: 'Find models on Hugging Face' })
        .closest<HTMLElement>('.discover-panel'),
    );
    expect(await within(discoverPanel).findByText('Snapshot transfer failed')).toBeVisible();
  });
});
