import { describe, expect, it } from 'vitest';
import { IpcError, ipcErrorCode, isIpcErrorKind, toIpcError } from './ipcError';

describe('toIpcError', () => {
  it('turns a typed native rejection into an IpcError that formats like the old string rejection', () => {
    const error = toIpcError({ kind: 'cancelled', message: 'server start cancelled' });
    expect(error).toBeInstanceOf(IpcError);
    expect(isIpcErrorKind(error, 'cancelled')).toBe(true);
    expect(ipcErrorCode(error)).toBeUndefined();
    expect(String(error)).toBe('server start cancelled');
    expect((error as IpcError).message).toBe('server start cancelled');
  });

  it('preserves an optional machine-readable code on IpcError', () => {
    const error = toIpcError({
      kind: 'unavailable',
      message: 'ROCm SDK missing',
      code: 'windows_rocm_sdk_missing',
    });
    expect(error).toBeInstanceOf(IpcError);
    expect(isIpcErrorKind(error, 'unavailable')).toBe(true);
    expect(ipcErrorCode(error)).toBe('windows_rocm_sdk_missing');
    expect(ipcErrorCode({ code: 'ignored' })).toBeUndefined();
    expect(ipcErrorCode(new Error('plain'))).toBeUndefined();
    expect(ipcErrorCode(toIpcError({ kind: 'unavailable', message: 'x', code: '' }))).toBeUndefined();
  });

  it('passes through strings, errors and objects that are not typed rejections', () => {
    const plain = new Error('boom');
    expect(toIpcError('legacy text')).toBe('legacy text');
    expect(toIpcError(plain)).toBe(plain);
    const sharing = { code: 'verification_required', message: 'Verify first' };
    expect(toIpcError(sharing)).toBe(sharing);
    const unknownKind = { kind: 'exploded', message: 'x' };
    expect(toIpcError(unknownKind)).toBe(unknownKind);
    expect(toIpcError({ kind: 'toString', message: 'x' })).not.toBeInstanceOf(IpcError);
  });
});
