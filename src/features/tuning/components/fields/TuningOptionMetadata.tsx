import { createContext, useContext } from 'react';
import { useI18n } from '@/shared/i18n/i18n';
import { SERVER_OPTIONS, SERVER_OPTIONS_SOURCE, type ServerOption } from '@/shared/config/server-options/serverOptions';
import { serverDefault, type OptionDefault } from '@/shared/config/server-options/optionDefaults';
import { serverOptionsText } from '@/shared/i18n/serverOptionsI18n';
import { tuningOptionMetadata } from '../../lib/tuningOptionInfo';
import { normalizeDisplayText } from '@/shared/lib/displayPaths';
import { optionDefaultText } from '@/shared/i18n/copy/optionDefaultCopy';
import { defaultScalar } from '@/shared/config/tuning/tuningResetValues';
import { settingMetadataCopy } from '@/shared/i18n/copy/settingMetadataCopy';

export const TuningOptionsContext = createContext<{ options: readonly ServerOption[]; verified: boolean }>({ options: SERVER_OPTIONS, verified: false });

const settingText: (value: unknown) => string = String;

function DefaultValue({ defaults, verified }: { defaults: OptionDefault; verified: boolean }) {
  const { locale } = useI18n();
  const copy = serverOptionsText[locale];
  const automatic = /(?:^|:\s*)['"]?auto['"]?(?:\s|$)/.test(defaults.value ?? '');
  return <span className="option-default-value">
    <span>{copy.defaultValue}: </span>
    <code>{normalizeDisplayText(defaults.value === null ? defaults.source === 'command' ? copy.notApplicable : copy.defaultUnknown : optionDefaultText(defaults.value, locale))}</code>
    {defaults.value !== null && (defaults.source === 'app' ? <span className="option-default-source">{copy.defaultApp}</span> : verified && defaults.source === 'help'
      ? <span className="option-default-source">{copy.defaultRuntime}</span>
      : <a className="option-default-source" href={defaults.reference ?? SERVER_OPTIONS_SOURCE} target="_blank" rel="noreferrer">{copy.defaultReference}</a>)}
    {automatic && <span className="option-default-automatic">{copy.defaultAutomatic}</span>}
  </span>;
}

export function ServerOptionDefault({ option, options, verified }: { option: ServerOption; options: readonly ServerOption[]; verified: boolean }) {
  return <DefaultValue defaults={serverDefault(option, options)} verified={verified} />;
}

/** Resolve headings from the selected runtime; request-only settings use JSON keys. */
export function TuningOptionLabel({ fieldKey, label, id }: { fieldKey: string; label: string; id?: string }) {
  const runtime = useContext(TuningOptionsContext);
  const { locale } = useI18n();
  const metadata = tuningOptionMetadata(fieldKey, runtime.options, runtime.verified);
  if (!metadata.identifier) return <span id={id}>{label}</span>;
  const title = [
    metadata.signature,
    metadata.requestKey ? `${serverOptionsText[locale].requestKey}: ${metadata.requestKey}` : undefined,
  ].filter(Boolean).join(' · ');
  return <span id={id} className="tuning-option-label">
    <code className="tuning-option-label__identifier" title={title || undefined}>{metadata.identifier}</code>
    {label !== metadata.identifier && <>{' '}<span className="tuning-option-label__meaning">{label}</span></>}
  </span>;
}

export default function TuningOptionMetadata({ fieldKey, inherited = false, value, showIdentifier = true }: { fieldKey: string; inherited?: boolean; value?: unknown; showIdentifier?: boolean }) {
  const runtime = useContext(TuningOptionsContext);
  const { locale } = useI18n();
  const copy = serverOptionsText[locale];
  const text = settingMetadataCopy[locale];
  const metadata = tuningOptionMetadata(fieldKey, runtime.options, runtime.verified);
  const rawDefault = metadata.defaults.value;
  const scalar = defaultScalar(rawDefault);
  // The whole documented default, not a scalar with the rest of it hidden behind
  // a disclosure: a bare default reads exactly as it did, and a conditional one
  // no longer has to be looked up to be read.
  const defaultText = rawDefault === null ? text.unspecified : optionDefaultText(rawDefault, locale);
  const fromReference = metadata.defaults.source !== 'app' && !(metadata.verified && metadata.defaults.source === 'help');
  const automatic = /(?:^|:\s*)['"]?auto['"]?(?:\s|$)/.test(rawDefault ?? '');
  // A field set back to the default is running the default, whether it got there
  // by being left alone or by being typed in again. The badge only knew the first
  // case, so restoring a value looked as though it had not taken.
  const atDefault = inherited || (scalar !== undefined && value !== undefined && value !== null && String(scalar) === settingText(value));
  const signature = metadata.signature;
  return <div className="tuning-option-metadata" data-option-metadata={fieldKey}>
    <div className="tuning-option-summary">
      {showIdentifier && (metadata.identifier
        ? <code className="tuning-option-label__identifier" title={[signature, metadata.requestKey ? `${copy.requestKey}: ${metadata.requestKey}` : undefined].filter(Boolean).join(' · ') || undefined}>{metadata.identifier}</code>
        : <span className="tuning-option-flag tuning-option-flag--none">{copy.noCliMapping}</span>)}
      <span className="option-default-value">
        <span>{copy.defaultValue}: </span><code>{normalizeDisplayText(defaultText)}</code>
        {/* Where the default came from, in one word beside it: whose number is on
            screen took opening a panel to learn. */}
        {rawDefault !== null && (fromReference
          ? <a className="tuning-default-note" href={metadata.defaults.reference ?? SERVER_OPTIONS_SOURCE} target="_blank" rel="noreferrer">{text.reference}</a>
          : <span className="tuning-default-note">{metadata.defaults.source === 'app' ? text.sourceApp : text.sourceRuntime}</span>)}
        {atDefault && <span className="tuning-default-active">{text.inUse}</span>}
      </span>
    </div>
    {automatic && <p className="tuning-option-note">{copy.defaultAutomatic}</p>}
    {metadata.missing && <p className="tuning-option-note">{copy.notInRuntime}</p>}
  </div>;
}
