import { describe, expect, it } from 'vitest';
import { testConfig } from '../../testing/appStore';
import { sessionConfig } from '../runtime/sessionUtils';
import { modelChoiceRequest } from './modelSettingsContext';

describe('modelChoiceRequest', () => {
  const picked = { ...structuredClone(testConfig), active_model: 'models/picked.gguf', ctx_size: 4096 };

  it.each(['stopped', 'failed', 'crashed'] as const)('fills a %s default slot with the pick', state => {
    expect(modelChoiceRequest(testConfig, state, picked)).toEqual({ target: { kind: 'default' }, config: picked });
    expect(modelChoiceRequest(testConfig, state, undefined, 'model')).toEqual({ target: { kind: 'default' }, section: 'model' });
  });

  it.each(['running', 'starting', 'stopping'] as const)('starts the pick as a new session beside a %s default model', state => {
    const request = modelChoiceRequest(testConfig, state, picked);
    expect(request.target.kind).toBe('session');
    const definition = request.definition!;
    expect(request.target).toEqual({ kind: 'session', sessionId: definition.id });
    expect(definition.id).not.toBe('default');
    // Unnamed until its first save, which names it after the final model.
    expect(definition.name).toBe('');
    expect(sessionConfig(testConfig, definition)).toMatchObject({ active_model: 'models/picked.gguf', ctx_size: 4096 });
    expect(request.config).toBeUndefined();
  });

  it('starts a new session from the saved selection when nothing was previewed', () => {
    const request = modelChoiceRequest(testConfig, 'running', undefined, 'runtime');
    expect(request.section).toBe('runtime');
    expect(request.definition?.models.primary_model).toBe(testConfig.active_model);
    expect(request.freshSelection).toBeUndefined();
  });

  it('propagates freshSelection across stopped and running model-load requests', () => {
    expect(modelChoiceRequest(testConfig, 'stopped', undefined, 'runtime', true)).toEqual({
      target: { kind: 'default' },
      section: 'runtime',
      freshSelection: true,
    });
    const runningFresh = modelChoiceRequest(testConfig, 'running', undefined, 'runtime', true);
    expect(runningFresh.target.kind).toBe('session');
    expect(runningFresh.section).toBe('runtime');
    expect(runningFresh.freshSelection).toBe(true);
  });
});
