import { beforeEach, describe, expect, it } from 'vitest';
import { createTestStore } from '../../testing/appStore';
import { LAST_MODEL_LAUNCH_KEY, lastModelLaunchRequest, readLastModelLaunch, saveLastModelLaunch } from './lastModelLaunch';

const application = { model: 'models/recent.gguf', settings: {}, system_prompt: 'Synthetic prompt', profile_id: 'profile-synthetic' };

describe('last model launch', () => {
  beforeEach(() => localStorage.clear());

  it('keeps only the execution settings and profile of the launch', () => {
    const cfg = createTestStore().cfg!;
    saveLastModelLaunch({ ...cfg, active_model: 'models/recent.gguf', ctx_size: 1024, models_dir: 'synthetic-models' }, application);
    const launch = readLastModelLaunch();
    expect(launch?.settings).toMatchObject({ active_model: 'models/recent.gguf', ctx_size: 1024 });
    expect(launch?.settings).not.toHaveProperty('models_dir');
    expect(launch?.application).toEqual(application);

    const request = lastModelLaunchRequest({ ...cfg, active_model: 'models/startup.gguf', models_dir: 'current-models' });
    expect(request).toMatchObject({
      target: { kind: 'default' }, section: 'tuning', freshSelection: true,
      config: { active_model: 'models/recent.gguf', ctx_size: 1024, models_dir: 'current-models' }, application,
    });
  });

  it('remembers nothing without a model, and ignores records it cannot use', () => {
    const cfg = createTestStore().cfg!;
    saveLastModelLaunch({ ...cfg, active_model: ' ' }, application);
    expect(localStorage.getItem(LAST_MODEL_LAUNCH_KEY)).toBeNull();
    expect(lastModelLaunchRequest(cfg)).toBeNull();

    for (const stored of [
      'not json',
      JSON.stringify({ version: 2, launch: { settings: { active_model: 'models/recent.gguf' }, application } }),
      JSON.stringify({ version: 1, launch: { settings: { active_model: '' }, application } }),
      JSON.stringify({ version: 1, launch: { settings: { active_model: 'models/recent.gguf', active_provider: 'unknown' }, application } }),
      JSON.stringify({ version: 1, launch: { settings: { active_model: 'models/recent.gguf' }, application: { model: 'models/recent.gguf' } } }),
    ]) {
      localStorage.setItem(LAST_MODEL_LAUNCH_KEY, stored);
      expect(readLastModelLaunch()).toBeNull();
    }
  });
});
