import { useEffect, useId, useRef, useState } from 'react';
import type { AppConfig, DeviceReport, InstalledRuntime } from '@/shared/api/types';
import { isNativeRuntimeAvailable } from '@/shared/api/transport';
import type { CommandSyntax } from '@/shared/api/runtimeHelp';
import { errorMessage } from '@/shared/api/errors';
import { emptyProfileLibrary, ensureProfileLibrary, type ProfileApplication } from '@/shared/config/profiles/settingsProfiles';
import { usesRuntimeDefault } from '@/shared/config/tuning/tuningDefaults';
import { settingDefaultInfo } from '@/shared/config/server-options/defaultValueDisplay';
import { useI18n } from '@/shared/i18n/i18n';
import { modelActions } from '@/shared/i18n/copy/modelActionsCopy';
import { profileDisplayName } from '@/shared/i18n/copy/profileNames';
import { hostCommandLineSyntax } from '@/shared/lib/commandLine';
import { normalizeDisplayText } from '@/shared/lib/displayPaths';
import { formatBytes, formatCpuCores, formatMebibytes } from '@/shared/lib/units';
import { runtimeVersionLabel } from '@/shared/runtime/installedRuntimes';
import { runtimeGpuDevices } from '@/shared/runtime/sessionUtils';
import { useServerOptions } from '@/features/tuning/hooks/useServerOptions';
import { benchmarkEnvironmentCopy } from '../../copy/benchmarkEnvironmentCopy';
import { providerOf, providerCommandPreview, type CommandPreview } from '@/shared/api/providers';
import { useProviderLabel } from '@/shared/components/model/ProviderName';
import { providerCopy } from '@/shared/i18n/copy/providerCopy';
import CommandLineViewer, { type CommandLineKind } from '@/shared/components/display/CommandLineViewer';
import Badge from '@/shared/components/display/Badge';
import { CustomSelect } from '@/shared/components/controls/CustomSelect';
import FeedbackBanner from '@/shared/components/feedback/FeedbackBanner';
import RuntimeSelectionLabel from '@/shared/components/model/RuntimeSelectionLabel';
import { commandToolsCopy } from '@/shared/i18n/copy/commandToolsCopy';
import RuntimeProfileValues from '@/features/model-settings/components/profiles/RuntimeProfileValues';
import { useProfileRuntimeSchema } from '@/features/model-settings/hooks/useProfileRuntimeSchema';
import { maskPreview } from '@/shared/runtime/schema/optionPresentation';
import { sensitiveEntryTokenStrings } from '@/shared/runtime/schema/sensitiveEntryTokens';

export function BenchmarkEnvironment({ config, application, temporary = false, device, runtimes, active, busy, onRuntimeVerified, onSelectProfile }: {
  config: AppConfig; application: ProfileApplication; temporary?: boolean; device: DeviceReport | null;
  runtimes: readonly InstalledRuntime[]; active: boolean; busy: boolean;
  onRuntimeVerified?: () => void;
  onSelectProfile?: (profileId: string) => void;
}) {
  const { locale } = useI18n();
  const id = useId();
  const copy = benchmarkEnvironmentCopy[locale];
  const provider = providerOf(config);
  const engineName = useProviderLabel(provider);
  const llama = provider === 'llama.cpp';
  const nativeAvailable = isNativeRuntimeAvailable();
  const runtime = useServerOptions(config.active_backend, config.active_build,
    llama && active && !busy && !!config.active_backend && !!config.active_build && nativeAvailable);
  const schema = useProfileRuntimeSchema(config, !llama && active && !busy);
  const selectedRuntime = llama
    ? (config.active_backend && config.active_build ? `${config.active_build}-${config.active_backend}` : '')
    : (config.active_runtime ?? '');
  const runtimeNeeded = !selectedRuntime;
  const [previewOpen, setPreviewOpen] = useState(false);
  const [rawPreview, setRawPreview] = useState<CommandPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState('');
  const [previewRevision, setPreviewRevision] = useState(0);
  const [commandKind, setCommandKind] = useState<CommandLineKind>('engine');
  const [copySyntax, setCopySyntax] = useState<CommandSyntax>(hostCommandLineSyntax);
  const [multiline, setMultiline] = useState(true);
  const previewRequestRef = useRef(0);
  useEffect(() => {
    const request = ++previewRequestRef.current;
    if (!previewOpen || !active || !nativeAvailable || runtimeNeeded) {
      setRawPreview(null);
      setPreviewError('');
      setPreviewLoading(false);
      return;
    }
    setPreviewLoading(true);
    setPreviewError('');
    setRawPreview(null);
    void providerCommandPreview(config).then(result => {
      if (previewRequestRef.current !== request) return;
      setRawPreview(result);
      setPreviewError('');
    }).catch(cause => {
      if (previewRequestRef.current !== request) return;
      setRawPreview(null);
      setPreviewError(normalizeDisplayText(errorMessage(cause)));
    }).finally(() => {
      if (previewRequestRef.current === request) setPreviewLoading(false);
    });
    return () => { previewRequestRef.current += 1; };
  }, [previewOpen, active, nativeAvailable, runtimeNeeded, config, previewRevision]);
  const waitingForMaskSchema = !llama && schema.pending && !schema.error;
  const maskedPreview = rawPreview && !waitingForMaskSchema ? (() => {
    const view = schema.view;
    if (!view) return rawPreview;
    const providerValues = config.provider_options?.[provider] ?? {};
    const entrySecrets = sensitiveEntryTokenStrings(view);
    const mask = (argv: string[]) => maskPreview(argv, view.schema, providerValues, entrySecrets);
    return {
      ...rawPreview,
      argv: mask(rawPreview.argv),
      engine_argv: rawPreview.engine_argv && mask(rawPreview.engine_argv),
    };
  })() : null;
  const engineProfiles = ensureProfileLibrary(
    config.settings_profiles ?? emptyProfileLibrary(),
    provider,
  ).entries.filter(entry => (entry.provider ?? 'llama.cpp') === provider);
  const profile = engineProfiles.find(entry => entry.id === application.profile_id);
  const profileOptions = engineProfiles.map(entry => ({
    value: entry.id,
    label: profileDisplayName(entry, locale),
  }));
  const selectedProfileId = profile?.id ?? engineProfiles[0]?.id ?? '';
  const profileName = profile ? profileDisplayName(profile, locale) : application.profile_name || copy.unknown;
  const value = (key: 'ctx_size' | 'parallel' | 'ngl' | 'threads' | 'batch_size' | 'ubatch_size' | 'cache_type_k' | 'cache_type_v' | 'flash_attn') => {
    // These dedicated controls are app-managed; launch filters their raw aliases.
    if (usesRuntimeDefault(config, key)) {
      const info = settingDefaultInfo(key, runtime.options, runtime.verified, locale, { selected: true });
      const shown = (key === 'threads' || key === 'parallel') && info.value === '0' ? copy.automatic : info.value;
      return <span title={info.description}>{shown} <small>{info.badge}</small></span>;
    }
    const selected = config[key];
    if (selected === undefined || selected === '') return copy.unknown;
    if (((key === 'threads' || key === 'ctx_size' || key === 'parallel') && selected === 0) || selected === 'auto') return copy.automatic;
    if (key === 'ngl' && selected === -1) return copy.allLayers;
    return normalizeDisplayText(String(selected));
  };
  const ngl = usesRuntimeDefault(config, 'ngl') ? undefined : config.ngl;
  const speculative = !usesRuntimeDefault(config, 'spec_type') && !!config.spec_type?.trim() && config.spec_type !== 'none';
  const cpuOnly = config.active_backend === 'cpu' || (ngl === 0 && !config.mmproj?.trim() && !speculative);
  const reported = runtime.capabilities?.backend === config.active_backend
    ? runtimeGpuDevices(config.active_backend, runtime.capabilities.devices) : [];
  const configuredIds = config.gpu?.gpu_ids ?? [];
  const mainId = config.gpu?.main_gpu || configuredIds[0];
  const ids = config.gpu?.split_mode === 'single' ? (mainId ? [mainId] : []) : configuredIds;
  // The explicit draft device field wins over the structured GPU placement at launch.
  const draftDevice = speculative ? config.spec_draft_device?.trim() : '';
  const draftCpu = draftDevice === 'none';
  const draftIds = !speculative || draftCpu ? [] : draftDevice
    ? draftDevice.split(',').map(name => `runtime:${config.active_backend}:${name.trim()}`)
    : config.gpu?.draft_gpu_id ? [config.gpu.draft_gpu_id] : [];
  const selectedIds = [...new Set([...ids, ...draftIds])];
  const devices = selectedIds.map((id, index) => {
    const gpu = id.startsWith('runtime:') ? reported.find(item => item.stable_id === id)
      : device?.profile.gpus.find(item => item.stable_id === id);
    // Runtime device descriptions may include both total and free memory. Only
    // the reported total belongs in a specification; never infer an OS adapter.
    const capacity = id.startsWith('runtime:') ? gpu?.name.match(/^(.*) \((\d+) MiB(?:,.*)?\)$/) : null;
    const memory = gpu?.vram_mb ?? (capacity ? Number(capacity[2]) : undefined);
    const runtimePrefix = capacity
      ? null
      : (gpu ? null : (id.startsWith(`runtime:${config.active_backend}:`) ? id.split(':').at(-1) : `GPU ${index + 1}`));
    const name = gpu ? normalizeDisplayText(capacity?.[1] ?? gpu.name) : runtimePrefix;
    const missingLabel = !gpu ? (runtime.loading && !busy ? copy.loading : copy.missingGpu) : undefined;
    const role = [ids.includes(id) && selectedIds.length > 1 && id === mainId ? copy.main : '', draftIds.includes(id) ? copy.draft : ''].filter(Boolean).join(' / ');
    return (
      <span key={id} className="performance-env-device">
        <span>{name}</span>
        {missingLabel && <>{' '}<small>{missingLabel}</small></>}
        {memory && Number.isFinite(memory) && <>{' '}<small>{`${formatMebibytes(memory)} VRAM`}</small></>}
        {role && <>{' '}<small>{role}</small></>}
      </span>
    );
  });
  const cpu = device?.profile.cpu;
  const ram = device?.system_memory_bytes;
  // The profile and engine identity stay in view; launch options and the host
  // hardware they run on are one keyboard-reachable disclosure away.
  return <section className="performance-environment" aria-labelledby={`${id}-title`}>
    <h3 id={`${id}-title`} className="performance-column-title">{copy.title}</h3>
    <dl className="performance-environment-overview">
      <div>
        <dt>{copy.profile}</dt>
        <dd className="performance-environment-profile">
          {onSelectProfile && profileOptions.length > 0 ? (
            <CustomSelect
              size="sm"
              className="performance-environment-profile-select"
              ariaLabel={copy.profile}
              value={selectedProfileId}
              disabled={busy}
              options={profileOptions}
              onChange={onSelectProfile}
            />
          ) : (
            <span>{normalizeDisplayText(profileName)}</span>
          )}
          {temporary && <Badge tone="info">{copy.temporaryOverride}</Badge>}
        </dd>
      </div>
      <div><dt>{providerCopy[locale].engine}</dt><dd>{engineName}</dd></div>
      <div><dt>{copy.runtime}</dt><dd className="performance-env-runtime">{llama ? config.active_backend ? <><span>{config.active_backend}</span>{' '}<small>{runtimeVersionLabel(runtimes, config.active_backend, config.active_build)}</small></> : copy.unknown : <RuntimeSelectionLabel config={config} />}</dd></div>
    </dl>
    <details className="performance-environment-disclosure">
      <summary>{copy.settings}</summary>
      <div className="performance-environment-disclosure-body">
        <p className="performance-hint">{copy.profileHint}</p>
        {llama ? <dl className="performance-environment-settings">
          <div><dt>{copy.context}</dt><dd>{value('ctx_size')}</dd></div>
          <div><dt>{copy.parallel}</dt><dd>{value('parallel')}</dd></div>
          <div><dt>{copy.gpuLayers}</dt><dd>{value('ngl')}</dd></div>
          <div><dt>{copy.threads}</dt><dd>{value('threads')}</dd></div>
          <div><dt>{copy.batch}</dt><dd className="performance-environment-pair"><span>{value('batch_size')}</span>{' '}<span className="performance-pair-sep" aria-hidden="true">/</span>{' '}<span>{value('ubatch_size')}</span></dd></div>
          <div><dt>{copy.cache}</dt><dd className="performance-environment-pair"><span>{value('cache_type_k')}</span>{' '}<span className="performance-pair-sep" aria-hidden="true">/</span>{' '}<span>{value('cache_type_v')}</span></dd></div>
          <div><dt>{copy.flash}</dt><dd>{value('flash_attn')}</dd></div>
        </dl> : <RuntimeProfileValues settings={config} provider={provider} schema={schema} config={config} disabled={!active || busy} mode="current" showRuntime={false} benchmark onRuntimeVerified={onRuntimeVerified} />}
      </div>
    </details>
    <details className="performance-environment-disclosure">
      <summary>{copy.hardware}</summary>
      <div className="performance-environment-disclosure-body">
        <p className="performance-hint">{copy.hostHint}</p>
        <dl className="performance-environment-hardware">
          <div><dt>{copy.gpu}</dt><dd className="performance-environment-devices">{!llama ? copy.automaticGpu : cpuOnly ? copy.cpuOnly : <>{!ids.length && <span>{copy.automaticGpu}</span>}{devices}{draftCpu && <span className="performance-env-device"><span>{copy.cpuOnly}</span>{' '}<small>{copy.draft}</small></span>}</>}</dd></div>
          <div><dt>{copy.system}</dt><dd className="performance-env-system">{cpu ? <><span>{normalizeDisplayText(cpu.name)}</span>{' '}<small>{formatCpuCores(cpu)}</small>{typeof ram === 'number' && ram > 0 && <>{' '}<small>{`${formatBytes(ram)} RAM`}</small></>}</> : copy.unknown}</dd></div>
        </dl>
      </div>
    </details>
    {nativeAvailable && (
      <details className="performance-environment-disclosure" open={previewOpen} onToggle={event => setPreviewOpen(event.currentTarget.open)}>
        <summary>{providerCopy[locale].preview}</summary>
        <div className="performance-environment-disclosure-body">
          {runtimeNeeded ? (
            <p className="app-section-hint">{providerCopy[locale].choose}</p>
          ) : (previewLoading || waitingForMaskSchema) && !maskedPreview ? (
            <p role="status" className="app-section-hint">{providerCopy[locale].loading}</p>
          ) : previewError ? (
            <FeedbackBanner
              tone="error"
              action={{
                label: modelActions(locale).retry,
                disabled: previewLoading || busy,
                onClick: () => setPreviewRevision(value => value + 1),
              }}
            >
              {previewError}
            </FeedbackBanner>
          ) : maskedPreview ? (
            <CommandLineViewer
              argv={maskedPreview.argv}
              engineArgv={maskedPreview.engine_argv}
              blocked={maskedPreview.launch_blocked}
              context="preview"
              framed={false}
              labels={commandToolsCopy[locale]}
              commandKind={commandKind}
              onCommandKindChange={setCommandKind}
              syntax={copySyntax}
              onSyntaxChange={setCopySyntax}
              multiline={multiline}
              onMultilineChange={setMultiline}
            />
          ) : null}
        </div>
      </details>
    )}
  </section>;
}
