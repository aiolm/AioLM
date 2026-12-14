import { useId, useState } from 'react';
import type * as api from '@/shared/api';
import { useI18n } from '@/shared/i18n/i18n';
import { providerCopy } from '@/shared/i18n/copy/providerCopy';
import { commandImportCopy } from '@/shared/i18n/copy/commandImportCopy';
import { commandToolsCopy } from '@/shared/i18n/copy/commandToolsCopy';
import { hostCommandLineSyntax } from '@/shared/lib/commandLine';
import { CustomSelect } from '@/shared/components/controls/CustomSelect';
import CommandLineViewer from '@/shared/components/display/CommandLineViewer';
import FeedbackBanner from '@/shared/components/feedback/FeedbackBanner';

export interface CommandPreviewState {
  argv: string[];
  engineArgv?: string[];
  blocked?: string;
}

export function ProviderCommandTools({
  editor,
  disabled,
  runtimeNeeded,
  hasEffectiveSchema,
  paste,
  importSyntax,
  detectedSyntax,
  preview,
  previewError,
  onPasteChange,
  onImportSyntaxChange,
  onImport,
  onPreview,
}: {
  editor: 'schema' | 'custom';
  disabled: boolean;
  runtimeNeeded: boolean;
  hasEffectiveSchema: boolean;
  paste: string;
  importSyntax: api.CommandSyntax | '';
  detectedSyntax: api.CommandSyntax | null;
  preview: CommandPreviewState | null;
  previewError: string;
  onPasteChange: (text: string) => void;
  onImportSyntaxChange: (syntax: api.CommandSyntax | '') => void;
  onImport: () => void;
  onPreview: () => void;
}) {
  const { locale } = useI18n();
  const copy = providerCopy[locale];
  const toolsCopy = commandToolsCopy[locale];
  const importHintId = useId();
  const [copySyntax, setCopySyntax] = useState<api.CommandSyntax>(hostCommandLineSyntax);
  // Which command the preview shows when AioLM starts the engine through a helper.
  const [commandKind, setCommandKind] = useState<'engine' | 'aiolm'>('engine');
  const [multiline, setMultiline] = useState(true);

  const syntaxOptions = [
    { value: 'powershell' as const, label: commandImportCopy[locale].powershell },
    { value: 'windows' as const, label: commandImportCopy[locale].windows },
    { value: 'posix' as const, label: commandImportCopy[locale].posix },
  ];

  return (
    <div className="model-settings-command-tools">
      {editor === 'schema' && (
        <div className="model-settings-command-import">
          <label className="model-settings-command-field">
            <span className="model-settings-command-title">{copy.import}</span>
            <textarea
              className="app-textarea font-mono"
              rows={3}
              disabled={disabled}
              value={paste}
              placeholder={toolsCopy.placeholder}
              aria-describedby={importHintId}
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              onChange={(event) => onPasteChange(event.target.value)}
            />
          </label>
          <p id={importHintId} className="app-section-hint">
            {hasEffectiveSchema ? toolsCopy.importHint : toolsCopy.importHintBuiltin}
          </p>
          <div className="model-settings-command-bar">
            <label className="model-settings-command-select">
              <span>{commandImportCopy[locale].syntax}</span>
              <CustomSelect<api.CommandSyntax | ''>
                size="sm"
                ariaLabel={commandImportCopy[locale].syntax}
                value={importSyntax}
                disabled={disabled}
                options={[{ value: '', label: commandImportCopy[locale].choose }, ...syntaxOptions]}
                onChange={onImportSyntaxChange}
              />
            </label>
            <button
              type="button"
              className="app-button app-button--secondary app-button--sm"
              disabled={disabled || !paste.trim() || !importSyntax}
              onClick={onImport}
            >
              {copy.import}
            </button>
          </div>
          {detectedSyntax && detectedSyntax === importSyntax && (
            <p role="status" className="app-section-hint">
              {toolsCopy.syntaxDetected} {commandImportCopy[locale][detectedSyntax]}
            </p>
          )}
        </div>
      )}
      <div className="model-settings-command-preview-section">
        <div className="app-page-actions model-settings-command-preview-trigger">
          <button
            type="button"
            className="app-button app-button--secondary app-button--sm"
            disabled={disabled || runtimeNeeded}
            onClick={onPreview}
          >
            {copy.preview}
          </button>
        </div>
        {preview && (
          <CommandLineViewer
            argv={preview.argv}
            engineArgv={preview.engineArgv}
            blocked={preview.blocked}
            labels={toolsCopy}
            commandKind={commandKind}
            onCommandKindChange={setCommandKind}
            syntax={copySyntax}
            onSyntaxChange={setCopySyntax}
            multiline={multiline}
            onMultilineChange={setMultiline}
          />
        )}
        {previewError && <FeedbackBanner tone="error">{previewError}</FeedbackBanner>}
      </div>
    </div>
  );
}
