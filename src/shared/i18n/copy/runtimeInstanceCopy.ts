import { runtimeLabel, type RuntimeInstance } from '../../api/providers';
import type { Locale } from '../i18nCatalog';

const copy = {
  en: { managed: 'Installed by AioLM', external: 'Registered installation', unknown: 'Accelerator not checked', automatic: 'Automatic connection' },
  ko: { managed: 'AioLM에서 설치', external: '직접 등록한 설치본', unknown: '가속 장치 미확인', automatic: '자동 연결' },
  ja: { managed: 'AioLMでインストール', external: '登録したインストール先', unknown: 'アクセラレーター未確認', automatic: '自動接続' },
  zh: { managed: '由AioLM安装', external: '已注册的安装', unknown: '加速设备未检查', automatic: '自动连接' },
};

export interface RuntimeInstanceParts {
  connection: string | null;
  identity: string | null;
  accelerator: string | null;
  installation: string | null;
  lines: string[];
}

function localizedRuntimeFields(runtime: RuntimeInstance, locale: Locale) {
  const text = copy[locale];
  const installation =
    runtime.installation === 'managed'
      ? text.managed
      : runtime.installation === 'external'
        ? text.external
        : runtime.installation;
  const accelerator =
    runtime.accelerator === '' || runtime.accelerator === 'unverified' || runtime.accelerator === 'unknown'
      ? text.unknown
      : runtime.accelerator;
  return { text, installation, accelerator };
}

/** Translate known inventory markers into structured display lines without mutating API data. */
export function runtimeInstanceParts(runtime: RuntimeInstance, locale: Locale): RuntimeInstanceParts {
  const { text, installation, accelerator } = localizedRuntimeFields(runtime, locale);
  if (runtime.connection_label != null) {
    const connection = runtime.connection_label.trim() || text.automatic;
    return { connection, identity: null, accelerator: null, installation: null, lines: [connection] };
  }
  const full = runtimeLabel({ ...runtime, installation, accelerator });
  const tailWithInstall = installation ? ` · ${accelerator} · ${installation}` : '';
  if (tailWithInstall && full.endsWith(tailWithInstall)) {
    const identity = full.slice(0, full.length - tailWithInstall.length);
    return {
      connection: null,
      identity,
      accelerator,
      installation,
      lines: [identity, accelerator, installation].filter(Boolean),
    };
  }
  const tailAccOnly = ` · ${accelerator}`;
  if (full.endsWith(tailAccOnly)) {
    const identity = full.slice(0, full.length - tailAccOnly.length);
    return {
      connection: null,
      identity,
      accelerator,
      installation: null,
      lines: [identity, accelerator].filter(Boolean),
    };
  }
  return { connection: null, identity: full, accelerator: null, installation: null, lines: [full] };
}

/** Translate known inventory markers without changing engine names or API data. */
export function runtimeInstanceLabel(runtime: RuntimeInstance, locale: Locale): string {
  const { text, installation, accelerator } = localizedRuntimeFields(runtime, locale);
  if (runtime.connection_label != null) return runtime.connection_label.trim() || text.automatic;
  return runtimeLabel({
    ...runtime,
    installation,
    accelerator,
  });
}
