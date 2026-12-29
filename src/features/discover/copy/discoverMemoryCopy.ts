import type { Locale } from '@/shared/i18n/i18nCatalog';

interface DiscoverMemoryCopy {
  title: string;
  loading: string;
  unavailable: string;
  systemMemory: string;
  acceleratorMemory: string;
  noAccelerator: string;
  sharedMemory: string;
  note: string;
  retry: string;
}

export const discoverMemoryCopy: Record<Locale, DiscoverMemoryCopy> = {
  en: {
    title: 'Memory information',
    loading: 'Reading device memory information…',
    unavailable: 'Device memory information is unavailable.',
    systemMemory: 'System memory',
    acceleratorMemory: 'Accelerator memory',
    noAccelerator: 'No dedicated accelerator detected.',
    sharedMemory: 'Shared with system memory',
    note: 'These are values reported by the device. They do not indicate engine compatibility.',
    retry: 'Retry',
  },
  ko: {
    title: '메모리 정보',
    loading: '기기 메모리 정보를 확인하는 중입니다…',
    unavailable: '기기 메모리 정보를 확인할 수 없습니다.',
    systemMemory: '시스템 메모리',
    acceleratorMemory: '가속기 메모리',
    noAccelerator: '감지된 전용 가속기가 없습니다.',
    sharedMemory: '시스템 메모리와 공유',
    note: '기기가 보고한 값이며, 추론 엔진의 호환성을 판정하지 않습니다.',
    retry: '다시 시도',
  },
  ja: {
    title: 'メモリ情報',
    loading: 'デバイスのメモリ情報を確認しています…',
    unavailable: 'デバイスのメモリ情報を取得できませんでした。',
    systemMemory: 'システムメモリ',
    acceleratorMemory: 'アクセラレータメモリ',
    noAccelerator: '専用アクセラレータは検出されていません。',
    sharedMemory: 'システムメモリと共有',
    note: 'デバイスが報告した値であり、推論エンジンの互換性を判定しません。',
    retry: '再試行',
  },
  zh: {
    title: '内存信息',
    loading: '正在读取设备内存信息…',
    unavailable: '无法获取设备内存信息。',
    systemMemory: '系统内存',
    acceleratorMemory: '加速器内存',
    noAccelerator: '未检测到独立加速器。',
    sharedMemory: '与系统内存共享',
    note: '设备报告的数值，不表示推理引擎的兼容性判定。',
    retry: '重试',
  },
};
