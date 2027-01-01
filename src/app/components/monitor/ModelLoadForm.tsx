import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useResourceEstimate } from "@/features/model-settings/hooks/useResourceEstimate";
import { engineForModel } from "@/features/models/lib/modelEngine";
import { useServerOptions } from "@/features/tuning/hooks/useServerOptions";
import * as api from "@/shared/api/index";
import { errorMessage } from "@/shared/api/errors";
import { CustomSelect } from "@/shared/components/controls/CustomSelect";
import EmptyState from "@/shared/components/display/EmptyState";
import StableLabel from "@/shared/components/display/StableLabel";
import FeedbackBanner from "@/shared/components/feedback/FeedbackBanner";
import { useModelCatalog } from "@/shared/hooks/useModelCatalog";
import { profileDisplayName } from "@/shared/i18n/copy/profileNames";
import { runtimeInstanceParts } from "@/shared/i18n/copy/runtimeInstanceCopy";
import { useI18n } from "@/shared/i18n/i18n";
import { modelDisplayName, modelPathIdentity, normalizeDisplayText } from "@/shared/lib/displayPaths";
import { formatBytes } from "@/shared/lib/units";
import { useRuntimeInventoryRevision } from "@/shared/runtime/runtimeInventoryEvents";
import { useModelSettings, type ModelSettingsRequest } from "@/shared/state/modelSettingsContext";
import type { AppStore } from "@/shared/state/store";
import { modelLoadCopy } from "../../copy/modelLoadCopy";
import { draftWithModel, draftWithProfile, draftWithRuntime, initialLoadDraft, isLoadableModel, loadableRuntimes, loadProfiles, usesRuntime, type ModelLoadDraft } from "../../lib/modelLoadDraft";
import "./model-load-form.css";

interface ModelLoadFormProps {
  store: AppStore;
  active: boolean;
  /** What the monitor says when there is no model on this device to offer. */
  empty: { title: string; description: string; findModel: string; openModels: string };
  onOpenModels: () => void;
  onDiscoverModels: () => void;
  onOpenEngines: () => void;
}

const runtimeKey = (runtime: api.RuntimeInstance) => JSON.stringify([runtime.provider, runtime.id]);

/**
 * Loads a model from the monitor while none is loaded, starting from the last
 * launch. Everything else about a launch stays in the settings window, which
 * opens on the same choices.
 */
export default function ModelLoadForm({ store, active, empty, onOpenModels, onDiscoverModels, onOpenEngines }: ModelLoadFormProps) {
  const { locale } = useI18n();
  const copy = modelLoadCopy[locale];
  const id = useId();
  const settings = useModelSettings();
  const cfg = store.cfg;
  const [draft, setDraft] = useState<ModelLoadDraft | null>(() => cfg ? initialLoadDraft(cfg) : null);
  const touched = useRef(false);
  const choice = useRef(0);
  const [error, setError] = useState("");
  const [starting, setStarting] = useState(false);

  // Until something is chosen here the form follows the configuration, which loads after the page.
  useEffect(() => { if (!touched.current) setDraft(cfg ? initialLoadDraft(cfg) : null); }, [cfg]);

  const catalog = useModelCatalog(cfg?.models_dir ?? "", active && api.isNativeRuntimeAvailable());
  const inventoryRevision = useRuntimeInventoryRevision();
  const [runtimes, setRuntimes] = useState<api.RuntimeInstance[] | null>(null);
  useEffect(() => {
    if (!active || !api.isNativeRuntimeAvailable()) return undefined;
    let current = true;
    api.providerRuntimes().then(next => { if (current) setRuntimes(next); }, cause => { if (current) setError(errorMessage(cause)); });
    return () => { current = false; };
  }, [active, inventoryRevision]);

  // The list empties while it is read again; the choices on screen stay until the new ones arrive.
  const known = useRef(catalog.models);
  if (catalog.settled) known.current = catalog.models;
  const models = known.current.filter(model => isLoadableModel(model, api.registeredProviderIds()));

  const config = draft?.config;
  const path = config?.active_model ?? "";
  const identity = modelPathIdentity(path);
  const model = path ? known.current.find(item => modelPathIdentity(item.path) === identity) : undefined;
  const offered = loadableRuntimes(runtimes ?? [], model);
  const runtime = config && offered.find(item => usesRuntime(config, item));
  const profiles = useMemo(() => config ? loadProfiles(config) : [], [config]);

  const llama = !!config && api.providerOf(config) === "llama.cpp";
  const probed = useServerOptions(config?.active_backend ?? "", config?.active_build ?? "", active && llama && !!runtime);
  const estimated = active && llama && !!runtime && !!path;
  const { estimate, loading: estimating } = useResourceEstimate(config ?? ({} as api.AppConfig), probed.options, probed.verified, estimated, probed.capabilities?.devices);

  const change = (next: ModelLoadDraft) => { touched.current = true; setError(""); setDraft(next); };
  const chooseModel = async (next: string) => {
    const chosen = models.find(item => item.path === next);
    if (!cfg || !chosen || next === path) return;
    const request = ++choice.current;
    try {
      const engine = await engineForModel(config ?? cfg, chosen);
      if (request === choice.current) change(draftWithModel(cfg, config ?? cfg, chosen, engine, runtimes ?? []));
    } catch (cause) { if (request === choice.current) setError(errorMessage(cause)); }
  };

  const request = (): ModelSettingsRequest | null => draft && {
    target: { kind: "default" }, section: "tuning", freshSelection: true,
    config: structuredClone(draft.config), application: structuredClone(draft.application),
  };
  const busy = starting || store.busy || ["starting", "stopping"].includes(store.status.state);
  const load = async () => {
    const launch = request();
    if (!launch || !settings?.start) return;
    setStarting(true); setError("");
    try { await settings.start(launch); }
    catch (cause) { setError(errorMessage(cause)); }
    finally { setStarting(false); }
  };

  if (!cfg || (catalog.settled && models.length === 0 && !path)) return (
    <EmptyState title={empty.title} description={empty.description}
      action={{ label: empty.findModel, onClick: onDiscoverModels }} secondaryAction={{ label: empty.openModels, onClick: onOpenModels }} />
  );

  const modelOptions = models.map(item => ({ value: item.path, label: item.name, title: item.path }));
  if (path && !models.some(item => item.path === path)) modelOptions.unshift({ value: path, label: modelDisplayName(path), title: path });
  const noRuntime = !!path && runtimes !== null && offered.length === 0;
  const total = estimate?.vram_capacity_bytes;
  return (
    <form className="model-load" onSubmit={event => { event.preventDefault(); void load(); }} aria-label={copy.title}>
      {error && <FeedbackBanner tone="error" onDismiss={() => setError("")}>{normalizeDisplayText(error)}</FeedbackBanner>}
      <div className="model-load__field model-load__field--wide">
        <label htmlFor={`${id}-model`}>{copy.model}</label>
        <CustomSelect id={`${id}-model`} value={path} placeholder={copy.chooseModel} disabled={busy}
          options={path ? modelOptions : [{ value: "", label: copy.chooseModel, disabled: true }, ...modelOptions]} onChange={next => { void chooseModel(next); }} />
      </div>
      <div className="model-load__field">
        <label htmlFor={`${id}-runtime`}>{copy.runtime}</label>
        <CustomSelect id={`${id}-runtime`} value={runtime ? runtimeKey(runtime) : ""} disabled={busy || !config || offered.length === 0}
          options={[
            ...(runtime ? [] : [{ value: "", label: copy.chooseRuntime, disabled: true }]),
            ...offered.map(item => {
              const [build, ...details] = runtimeInstanceParts(item, locale).lines;
              return { value: runtimeKey(item), label: `${api.providerDisplayName(item.provider)} ${build}`, description: details.join(", ") || undefined };
            }),
          ]}
          onChange={key => { const next = offered.find(item => runtimeKey(item) === key); if (next && draft) change(draftWithRuntime(draft, next)); }} />
      </div>
      <div className="model-load__field">
        <label htmlFor={`${id}-profile`}>{copy.profile}</label>
        <CustomSelect id={`${id}-profile`} value={draft?.application.profile_id ?? ""} disabled={busy || profiles.length === 0}
          options={profiles.length ? profiles.map(item => ({ value: item.id, label: profileDisplayName(item, locale) })) : [{ value: "", label: "—", disabled: true }]}
          onChange={key => { const next = profiles.find(item => item.id === key); if (next && draft) change(draftWithProfile(draft, next)); }} />
      </div>
      <div className="model-load__foot">
        {noRuntime
          ? <p className="model-load__gap" role="status">{copy.noRuntime} <button type="button" className="app-button app-button--secondary app-button--sm" data-icon="open" onClick={onOpenEngines}>{copy.openEngines}</button></p>
          : <p className="model-load__estimate" aria-live="polite">{estimated && (estimating || estimate) && <>
            {copy.estimate} <strong>{estimate ? estimate.vram_bytes === null ? "—" : `${estimate.accuracy === "rough" ? "~" : ""}${formatBytes(estimate.vram_bytes)}` : copy.estimating}</strong>
            {total ? ` ${copy.estimateOf.replace("{total}", formatBytes(total))}` : ""}
          </>}</p>}
        <button type="button" className="app-button app-button--secondary" data-icon="settings" disabled={!draft || busy} onClick={() => { const launch = request(); if (launch) settings?.open(launch); }}>{copy.options}</button>
        <button type="submit" className="app-button app-button--primary" data-icon="play" disabled={!path || !runtime || busy || !settings?.start}>
          <StableLabel value={busy ? copy.loading : copy.load} labels={[copy.load, copy.loading]} />
        </button>
      </div>
    </form>
  );
}
