// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { loadLocale } from '../i18n/i18nUnified';
import { classifyLifecycleError, lifecycleErrorMessage } from './serverLifecycle';
import { IpcError } from '../api/ipcError';
import { HttpError } from '../api/http';

describe('localized lifecycle errors', () => {
  it.each([
    ['active_response', 'active-response'],
    ['model_file_missing', 'file'],
    ['model_file_incomplete', 'file'],
    ['model_incompatible', 'model'],
    ['runtime_not_installed', 'runtime'],
    ['runtime_executable_missing', 'executable'],
    ['runtime_unsupported', 'runtime'],
    ['runtime_probe_required', 'runtime'],
    ['runtime_dependency_missing', 'runtime'],
    ['rocm_sdk_data_missing', 'runtime'],
    ['rocm_sdk_mismatch', 'runtime'],
    ['windows_rocm_sdk_missing', 'runtime'],
    ['rocm_sdk_missing', 'runtime'],
    ['configuration_invalid', 'configuration'],
    ['gpu_placement_invalid', 'configuration'],
    ['verification_failed', 'configuration'],
    ['unknown_failure', 'unknown'],
    ['engine_exited_before_ready', 'exit'],
    ['engine_crashed', 'crashed'],
    ['startup_timeout', 'timeout'],
    ['connection_timeout', 'connection'],
    ['connection_verification_failed', 'connection'],
    ['port_conflict', 'port'],
    ['memory_exhausted', 'memory'],
  ] as const)('classifies the native %s reason without reading its message', (code, kind) => {
    const error = new IpcError('internal', 'synthetic diagnostic text', code);
    expect(classifyLifecycleError(error)).toBe(kind);
    expect(lifecycleErrorMessage('start', error, 'en')).toContain('(synthetic diagnostic text)');
  });

  it('uses configuration guidance for structured settings failures', () => {
    const error = new IpcError('internal', 'invalid GPU placement', 'gpu_placement_invalid');
    expect(lifecycleErrorMessage('start', error, 'en'))
      .toBe('Model load failed: Check the execution settings or verification details shown with this error, then try again. (invalid GPU placement)');
  });

  it('uses native busy and timeout kinds when no more specific code exists', () => {
    expect(lifecycleErrorMessage('start', new IpcError('busy', 'operation in progress'), 'en'))
      .toBe('Model load failed: Another model or runtime operation is in progress. Wait for it to finish, then try again. (operation in progress)');
    expect(lifecycleErrorMessage('start', new IpcError('timeout', 'readiness deadline reached'), 'en'))
      .toBe('Model load failed: The operation timed out. Check the runtime log shown with this error and try again. (readiness deadline reached)');
  });

  it.each([
    'CUDA out of memory',
    'address already in use',
    'executable not found',
    'invalid model file',
    'startup timed out',
  ])('does not infer a cause from engine log text: %s', detail => {
    expect(classifyLifecycleError(new Error(detail))).toBe('unknown');
  });

  it('uses structured HTTP signals without treating every HTTP 400 as a connection failure', () => {
    expect(classifyLifecycleError(new HttpError('network', 'offline'))).toBe('connection');
    expect(classifyLifecycleError(new HttpError('timeout', 'late'))).toBe('timeout');
    expect(classifyLifecycleError(new HttpError('http', 'HTTP 400', false, 400))).toBe('unknown');
    expect(classifyLifecycleError(new HttpError('http', 'HTTP 503', true, 503))).toBe('connection');
  });

  it.each([
    ['ko', '모델 언로드 실패', '이 설정에 필요한 메모리 또는 VRAM이 부족합니다.'],
    ['ja', 'モデルのアンロードに失敗しました', 'この設定に必要なメモリまたはVRAMが不足しています。'],
    ['zh', '模型卸载失败', '可用内存或显存不足以支持此配置。'],
  ] as const)('translates %s guidance but retains the original runtime detail', async (locale, prefix, hint) => {
    await loadLocale(locale);
    const error = new IpcError('internal', 'CUDA out of memory', 'memory_exhausted');
    expect(lifecycleErrorMessage('stop', error, locale))
      .toBe(`${prefix}: ${hint} (CUDA out of memory)`);
  });

  it('does not add empty diagnostic parentheses', () => {
    expect(lifecycleErrorMessage('start', '', 'en'))
      .toBe('Model load failed: Check the runtime log shown with this error and retry after correcting the issue.');
  });
});
