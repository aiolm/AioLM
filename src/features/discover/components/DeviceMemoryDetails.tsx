import { useEffect, useRef, useState } from 'react';
import * as api from '@/shared/api/index';
import { useI18n } from '@/shared/i18n/i18n';
import { formatBytes, formatMebibytes } from '@/shared/lib/units';
import { discoverMemoryCopy } from '../copy/discoverMemoryCopy';

type LoadState = 'idle' | 'loading' | 'ready' | 'error';

function reportedMemory(
  value: number | null | undefined,
  format: (value: number) => string,
  unavailable: string,
) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? format(value)
    : unavailable;
}

let cachedReport: api.DeviceReport | null = null;

/** Clears the cached device report between isolated test runs. */
export function resetDeviceMemoryCacheForTests() {
  cachedReport = null;
}

export function DeviceMemoryDetails() {
  const { locale } = useI18n();
  const copy = discoverMemoryCopy[locale];
  const [state, setState] = useState<LoadState>(() => cachedReport ? 'ready' : 'idle');
  const [report, setReport] = useState<api.DeviceReport | null>(() => cachedReport);
  const request = useRef(0);

  useEffect(() => () => {
    request.current += 1;
  }, []);

  const load = async () => {
    const current = ++request.current;
    setState('loading');
    try {
      const value = await api.deviceProfile();
      if (request.current !== current) return;
      cachedReport = value;
      setReport(value);
      setState('ready');
    } catch {
      if (request.current === current) setState('error');
    }
  };

  const gpus = report?.profile.gpus ?? [];

  return (
    <details
      className="border-b px-4 py-3 ui-border-color-border"
      onToggle={(event) => {
        if (event.currentTarget.open && state === 'idle') void load();
      }}
    >
      <summary className="cursor-pointer text-xs font-medium ui-color-muted">{copy.title}</summary>
      <div className="mt-2 grid gap-2 text-xs ui-color-muted">
        {state === 'loading' && <p role="status">{copy.loading}</p>}
        {state === 'error' && (
          <div className="grid gap-2">
            <p role="status">{copy.unavailable}</p>
            <button
              type="button"
              className="app-button app-button--secondary app-button--sm justify-self-start"
              onClick={() => void load()}
            >
              {copy.retry}
            </button>
          </div>
        )}
        {state === 'ready' && (
          <dl className="grid gap-2">
            <div>
              <dt>{copy.systemMemory}</dt>
              <dd>{reportedMemory(report?.system_memory_bytes, formatBytes, copy.unavailable)}</dd>
            </div>
            <div>
              <dt>{copy.acceleratorMemory}</dt>
              <dd>
                {gpus.length === 0 ? copy.noAccelerator : (
                  <ul className="grid gap-1">
                    {gpus.map((gpu, index) => (
                      <li key={gpu.stable_id ?? `${gpu.name}-${index}`}>
                        <span>{gpu.name}</span>{': '}
                        {reportedMemory(gpu.vram_mb, formatMebibytes, copy.sharedMemory)}
                      </li>
                    ))}
                  </ul>
                )}
              </dd>
            </div>
          </dl>
        )}
        <p>{copy.note}</p>
      </div>
    </details>
  );
}
