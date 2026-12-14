import { useState } from 'react';
import { allowVerificationOverride } from '../../api/commands';
import { errorMessage } from '../../api/errors';
import { useI18n } from '../../i18n/i18n';
import { normalizeDisplayText } from '../../lib/displayPaths';

function OverrideAction({ verificationKey }: { verificationKey: string }) {
  const { t } = useI18n();
  const [state, setState] = useState<'idle' | 'pending' | 'accepted' | { error: string }>('idle');
  const unavailable = state === 'pending' || state === 'accepted';

  async function accept() {
    if (unavailable) return;
    setState('pending');
    try {
      await allowVerificationOverride(verificationKey);
      setState('accepted');
    } catch (cause) {
      setState({ error: normalizeDisplayText(errorMessage(cause)) });
    }
  }

  return <div className="mt-1">
    <button type="button" className="app-button app-button--secondary app-button--sm" aria-disabled={unavailable || undefined} onClick={() => void accept()}>
      {t('ui.verificationOverride')}
    </button>
    <div role="status">
      {state === 'accepted' ? t('ui.verificationOverrideDone') : typeof state === 'object' ? state.error : ''}
    </div>
  </div>;
}

export default function VerificationOverride({ message }: { message: string }) {
  const key = /verification override key ([0-9a-f]{64})\.(?:\))?\s*$/i.exec(message)?.[1];
  return key ? <OverrideAction key={key} verificationKey={key} /> : null;
}
