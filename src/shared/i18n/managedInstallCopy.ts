/** One-click managed engine installs: no Python knowledge required. */
const en = {
  needed: (engine: string) => `${engine} is not installed yet. Install it once to run models with it.`,
  automatic: 'AioLM sets up Python and the runtime in an isolated environment. Download size and install time depend on the engine.',
  install: (engine: string, version?: string) => `Install ${engine}${version ? ` ${version}` : ''}`,
  installing: (engine: string) => `Installing ${engine}…`,
  done: (engine: string) => `${engine} is installed.`,
  advanced: 'Use a Python I installed myself',
  advancedHint: 'Enter the full path to the Python interpreter you want to use.',
  installWith: 'Install with this Python',
};
const ko: typeof en = {
  needed: (engine) => `${engine} 엔진이 아직 설치되지 않았습니다. 한 번만 설치하면 이 엔진으로 모델을 실행할 수 있습니다.`,
  automatic: 'AioLM이 별도의 환경에 Python과 런타임을 설치합니다. 다운로드 크기와 설치 시간은 엔진마다 다릅니다.',
  install: (engine, version) => `${engine}${version ? ` ${version}` : ''} 설치`,
  installing: (engine) => `${engine} 설치 중…`,
  done: (engine) => `${engine} 설치를 마쳤습니다.`,
  advanced: '직접 설치한 Python 사용',
  advancedHint: '사용할 Python 실행 파일의 전체 경로를 입력하세요.',
  installWith: '이 Python으로 설치',
};
const ja: typeof en = {
  needed: (engine) => `${engine} はまだインストールされていません。一度インストールすると、このエンジンでモデルを実行できます。`,
  automatic: 'AioLM が独立した環境に Python とランタイムをインストールします。ダウンロード容量と所要時間はエンジンによって異なります。',
  install: (engine, version) => `${engine}${version ? ` ${version}` : ''} をインストール`,
  installing: (engine) => `${engine} をインストール中…`,
  done: (engine) => `${engine} をインストールしました。`,
  advanced: '自分でインストールした Python を使う',
  advancedHint: '使用する Python インタープリターのフルパスを入力してください。',
  installWith: 'この Python でインストール',
};
const zh: typeof en = {
  needed: (engine) => `${engine} 尚未安装。安装一次后即可用此引擎运行模型。`,
  automatic: 'AioLM 会在独立环境中安装 Python 和运行时。下载大小和安装时间取决于引擎。',
  install: (engine, version) => `安装 ${engine}${version ? ` ${version}` : ''}`,
  installing: (engine) => `正在安装 ${engine}…`,
  done: (engine) => `${engine} 已安装。`,
  advanced: '使用我自己安装的 Python',
  advancedHint: '请输入要使用的 Python 解释器的完整路径。',
  installWith: '使用此 Python 安装',
};
export const managedInstallCopy = { en, ko, ja, zh };
