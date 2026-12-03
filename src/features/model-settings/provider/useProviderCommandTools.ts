import { useCallback, useEffect, useRef, useState } from 'react';
import * as api from '../../../shared/api';
import type { EffectiveSchema } from '../../../shared/api/runtimeHelp';
import { errorMessage } from '../../../shared/api/errors';
import type { Locale } from '../../../shared/i18n/i18nCatalog';
import { commandToolsCopy } from '../../../shared/i18n/commandToolsCopy';
import { runtimeOptionsCopy } from '../../../shared/i18n/runtimeOptionsCopy';
import { detectCommandSyntax, hostCommandLineSyntax } from '../../../shared/lib/commandLine';
import { assertJsonOptionNumbers, JsonOptionNumberError } from '../../../shared/runtime/jsonOptionNumbers';
import { applyPlan, ImportedIntegerPrecisionError } from '../../runtimes/schema/optionOrder';
import {
  isSecretPlaceholder,
  maskImportReview,
  maskPreview,
  withoutSecretPlaceholders,
} from '../../runtimes/schema/optionPresentation';
import { sensitiveEntryTokenStrings } from '../../runtimes/schema/sensitiveEntryTokens';
import type { CommandPreviewState } from './ProviderCommandTools';

function entrySecretsFor(view: EffectiveSchema, indices: number[]) {
  const saved = sensitiveEntryTokenStrings(view);
  const prefix = view.entry?.prefix ?? [];
  const drafted = indices.map((index) => prefix[index]).filter((token): token is string => !!token);
  return [...saved, ...drafted];
}

export function useProviderCommandTools({
  cfg,
  cfgRef,
  provider,
  locale,
  effective,
  values,
  schema,
  benchmark,
  onChange,
  setError,
}: {
  cfg: api.AppConfig;
  cfgRef: { readonly current: api.AppConfig };
  provider: api.ProviderId;
  locale: Locale;
  effective: EffectiveSchema | null;
  values: Record<string, unknown>;
  schema: api.ProviderOption[];
  benchmark: boolean;
  onChange: (patch: Partial<api.AppConfig>) => void;
  setError: (message: string) => void;
}) {
  const importRequest = useRef(0);
  const previewRequest = useRef(0);
  useEffect(
    () => () => {
      importRequest.current += 1;
      previewRequest.current += 1;
    },
    [],
  );

  const [paste, setPaste] = useState('');
  const [preview, setPreview] = useState<CommandPreviewState | null>(null);
  // Words a registered import ignored. Kept apart from `error`: revalidating
  // the applied configuration must not erase why they were not applied.
  const [importReview, setImportReview] = useState('');
  const [importSyntax, setImportSyntax] = useState<api.CommandSyntax | ''>(hostCommandLineSyntax);
  // The syntax a paste's line continuations chose, shown until the user picks one.
  const [detectedSyntax, setDetectedSyntax] = useState<api.CommandSyntax | null>(null);
  const syntaxChosen = useRef(false);
  // A preview can fail for launch-time reasons (a model awaiting its fresh
  // probe) while the options are valid; it informs but does not gate saving.
  const [previewError, setPreviewError] = useState('');
  useEffect(() => {
    setPreview(null);
    setPreviewError('');
  }, [cfg]);

  // Unsaved draft secret prefix indices reported by the positional layout
  // sibling (display-only, never persisted). Projections generated before the
  // linkage are cleared so no rendered copy keeps the raw secret.
  const [draftSecretIndices, setDraftSecretIndices] = useState<number[]>([]);
  const draftSecretsKey = JSON.stringify([...draftSecretIndices].sort((a, b) => a - b));
  useEffect(() => {
    setPreview(null);
    setPreviewError('');
    setImportReview('');
  }, [draftSecretsKey]);

  // Late display responses mask with the newest secrets, not the ones known
  // when the request started: a mapping made while the request was pending
  // must not leak through its resolution. Application still uses the
  // request-time snapshot; only the review projection refreshes.
  const effectiveRef = useRef<EffectiveSchema | null>(null);
  effectiveRef.current = effective;
  const draftSecretsRef = useRef<number[]>([]);
  draftSecretsRef.current = draftSecretIndices;
  const liveEntrySecrets = () => {
    const view = effectiveRef.current;
    return view ? entrySecretsFor(view, draftSecretsRef.current) : [];
  };

  // The layout reports draft indices from a passive effect; a display
  // response resolving between that commit and this parent's re-render must
  // already see them, so the ref updates synchronously here as well.
  // Stable across renders so the layout only reports changed drafts.
  const reportDraftSecrets = useCallback((indices: number[]) => {
    draftSecretsRef.current = indices;
    setDraftSecretIndices(indices);
  }, []);

  const resetCommandTools = useCallback(() => {
    setImportReview('');
    importRequest.current += 1;
    previewRequest.current += 1;
  }, []);

  const keptSecretsNotice = (keys: string[]) =>
    keys.length ? `${commandToolsCopy[locale].secretsKept} ${keys.join(', ')}` : '';

  const importCommand = () => {
    if (!importSyntax) return;
    const source = cfg;
    const request = ++importRequest.current;
    const current = () => cfgRef.current === source && importRequest.current === request;
    setImportReview('');
    if (effective) {
      // Registered engines import through their effective schema; managed and
      // unrecognized words are reported, never applied.
      void api
        .runtimeHelpImport(effective.schema, effective.scope, paste, importSyntax, effective.entry)
        .then((result) => {
          if (!current()) return;
          let next: Record<string, unknown>;
          // A pasted copy of a masked preview must not overwrite saved secrets.
          const { plan: unmasked, kept } = withoutSecretPlaceholders(result.plan);
          try {
            const plan = benchmark
              ? unmasked.filter(
                  (item) => effective.schema.options.find((option) => option.key === item.key)?.target !== 'request',
                )
              : unmasked;
            next = applyPlan(effective.schema, values, { plan });
          } catch (cause) {
            setError(
              cause instanceof ImportedIntegerPrecisionError
                ? runtimeOptionsCopy[locale].importIntegerPrecision
                : cause instanceof JsonOptionNumberError
                  ? runtimeOptionsCopy[locale].jsonNumberRange
                  : errorMessage(cause),
            );
            return;
          }
          const review = maskImportReview(result, effective.schema, values, liveEntrySecrets(), effective.entry);
          setError('');
          setImportReview(
            [[...review.managed, ...review.unrecognized].join(' '), keptSecretsNotice(kept)].filter(Boolean).join(' · '),
          );
          onChange({ provider_options: { ...cfg.provider_options, [provider]: next } });
        })
        .catch((cause) => {
          if (current()) setError(errorMessage(cause));
        });
      return;
    }
    void api
      .providerImportCommand(provider, paste, importSyntax)
      .then((result) => {
        if (!current()) return;
        if (result.issues.length) {
          setError(result.issues.map((issue) => issue.message).join('\n'));
          return;
        }
        for (const option of schema) {
          if (option.kind.type === 'json') assertJsonOptionNumbers(result.options[option.key]);
        }
        const imported = { ...result.options };
        // A pasted copy of a masked preview keeps the saved secret instead.
        const kept = Object.keys(imported).filter((key) => {
          const value = imported[key];
          return isSecretPlaceholder(value) || (Array.isArray(value) && value.some(isSecretPlaceholder));
        });
        for (const key of kept) {
          if (values[key] === undefined) delete imported[key];
          else imported[key] = values[key];
        }
        setImportReview(keptSecretsNotice(kept));
        if (benchmark) {
          for (const option of schema) {
            if (option.target !== 'request') continue;
            if (values[option.key] === undefined) delete imported[option.key];
            else imported[option.key] = values[option.key];
          }
        }
        setError('');
        onChange({
          ...(result.model ? { active_model: result.model } : {}),
          provider_options: { ...cfg.provider_options, [provider]: imported },
        });
      })
      .catch((cause) => {
        if (current()) {
          setError(
            cause instanceof JsonOptionNumberError ? runtimeOptionsCopy[locale].jsonNumberRange : errorMessage(cause),
          );
        }
      });
  };

  const handlePasteChange = (text: string) => {
    importRequest.current += 1;
    setPaste(text);
    if (!text.trim()) {
      syntaxChosen.current = false;
      setDetectedSyntax(null);
    }
    // Line continuations prove the syntax unless the user picked one.
    const detected = syntaxChosen.current ? null : detectCommandSyntax(text);
    if (detected && detected !== importSyntax) {
      setImportSyntax(detected);
      setDetectedSyntax(detected);
    }
  };

  const handleImportSyntaxChange = (value: api.CommandSyntax | '') => {
    importRequest.current += 1;
    syntaxChosen.current = true;
    setImportSyntax(value);
    setDetectedSyntax(null);
  };

  const handlePreview = () => {
    const source = cfg;
    const request = ++previewRequest.current;
    const current = () => cfgRef.current === source && previewRequest.current === request;
    void api
      .providerCommandPreview(source)
      .then((result) => {
        if (!current()) return;
        setPreviewError('');
        const mask = (argv: string[]) => (effective ? maskPreview(argv, effective.schema, values, liveEntrySecrets()) : argv);
        setPreview({
          argv: mask(result.argv),
          engineArgv: result.engine_argv && mask(result.engine_argv),
          blocked: result.launch_blocked,
        });
      })
      .catch((cause) => {
        if (current()) {
          setPreview(null);
          setPreviewError(errorMessage(cause));
        }
      });
  };

  return {
    paste,
    importSyntax,
    detectedSyntax,
    preview,
    previewError,
    importReview,
    draftSecretIndices,
    reportDraftSecrets,
    importCommand,
    handlePasteChange,
    handleImportSyntaxChange,
    handlePreview,
    resetCommandTools,
  };
}
