import type { ModelDeletionPlan } from '../../shared/api/types';
import type { Locale } from '../../shared/i18n/i18nCatalog';
import { normalizeDisplayText } from '../../shared/lib/displayPaths';
import { modelDeletionCopy } from './modelDeletionCopy';
import { hasSelection } from './modelDeletionRelease';

type Props = { name: string; plan: ModelDeletionPlan; speculativeType?: string; locale: Locale };

/** Everything a confirmed deletion changes in the saved settings, listed before the user agrees. */
export function ModelDeletionNotice({ name, plan, speculativeType, locale }: Props) {
  const copy = modelDeletionCopy[locale];
  const changes: string[] = [];
  if (plan.active_model != null) changes.push(copy.selectedModel);
  if (plan.mmproj != null) changes.push(copy.selectedProjector);
  if (plan.spec_draft_model != null) changes.push(copy.selectedDraft);
  if (speculativeType) changes.push(copy.speculativeOff.replace('{type}', speculativeType));
  if (plan.api_listed_models.length > 0) changes.push(copy.apiListed);
  for (const session of plan.sessions) {
    const sessionName = normalizeDisplayText(session.name || session.id);
    changes.push((session.primary_model != null ? copy.sessionPrimary : copy.sessionCompanion).replace('{name}', sessionName));
  }
  if (plan.profile_applications.length > 0 || plan.profile_settings.length > 0) changes.push(copy.profileSettings);
  if (plan.profile_entries.length > 0) changes.push(copy.profileEntries.replace('{count}', String(plan.profile_entries.length)));
  return (
    <>
      <p>{copy.releaseIntro.replace('{name}', name)}</p>
      <ul className="mt-2 list-disc pl-5">
        {changes.map(change => <li key={change}>{change}</li>)}
      </ul>
      <p className="mt-2">{hasSelection(plan) ? copy.irreversible : copy.irreversibleFile}</p>
    </>
  );
}
