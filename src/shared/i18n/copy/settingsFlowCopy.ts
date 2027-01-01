const en = {
  journey: 'Runtime, profile, model and options', runtime: 'Choose runtime', profile: 'Choose profile', model: 'Choose model', options: 'Adjust options',
  /** Short names on the step line; the full ones above name the steps for assistive technology. */
  runtimeStep: 'Runtime', profileStep: 'Profile', modelStep: 'Model', optionsStep: 'Options', back: 'Back',
  runtimeHint: 'An inference engine is the engine type; a runtime is an installed execution environment. Choose the engine and runtime to use.',
  profileHint: 'These profiles belong to the selected engine. Options are checked against the selected runtime build.',
  modelHint: 'Select the model to load with this profile.',
  optionsHint: 'Adjust execution options in the selected profile.',
  loadOnce: 'Load model',
  nextProfile: 'Continue to profile', nextModel: 'Continue to model', nextOptions: 'Continue to options',
  backRuntime: 'Back to runtime', backProfile: 'Back to profile', backModel: 'Back to model', choose: 'Not selected',
  noRuntimes: 'No runtime is registered for this engine. Add or install one in runtime management.',
  backSettings: 'Return to model settings',
};
type Copy = { [K in keyof typeof en]: string };
const ko: Copy = {
  journey: '런타임, 프로필, 모델, 옵션 설정 순서', runtime: '런타임 선택', profile: '프로필 선택', model: '모델 선택', options: '실행 옵션',
  runtimeStep: '런타임', profileStep: '프로필', modelStep: '모델', optionsStep: '실행 옵션', back: '이전',
  runtimeHint: '추론 엔진은 엔진의 종류, 런타임은 설치된 실행 환경입니다. 사용할 엔진과 런타임을 선택하세요.',
  profileHint: '선택한 엔진의 프로필입니다. 옵션은 선택한 런타임 빌드를 기준으로 확인합니다.',
  modelHint: '이 프로필로 실행할 모델을 선택하세요.',
  optionsHint: '선택한 프로필의 실행 옵션을 조정하세요.',
  loadOnce: '모델 로드',
  nextProfile: '프로필 선택으로', nextModel: '모델 선택으로', nextOptions: '실행 옵션 조정',
  backRuntime: '이전: 런타임 선택', backProfile: '이전: 프로필 선택', backModel: '이전: 모델 선택', choose: '선택하지 않음',
  noRuntimes: '이 엔진에 등록된 런타임이 없습니다. 추론 엔진 관리에서 추가하거나 설치하세요.',
  backSettings: '모델 설정으로 돌아가기',
};
const ja: Copy = {
  journey: 'ランタイム、プロファイル、モデル、オプションの設定順序', runtime: 'ランタイムを選択', profile: 'プロファイルを選択', model: 'モデルを選択', options: 'オプションを調整',
  runtimeStep: 'ランタイム', profileStep: 'プロファイル', modelStep: 'モデル', optionsStep: 'オプション', back: '戻る',
  runtimeHint: '推論エンジンはエンジンの種類、ランタイムはインストール済みの実行環境です。使用するエンジンとランタイムを選択してください。',
  profileHint: '選択したエンジンのプロファイルです。オプションは選択したランタイムのビルドで確認します。',
  modelHint: 'このプロファイルで実行するモデルを選択してください。',
  optionsHint: '選択したプロファイルの実行オプションを調整してください。',
  loadOnce: 'モデルを読み込む',
  nextProfile: 'プロファイルの選択へ', nextModel: 'モデルの選択へ', nextOptions: 'オプションの調整へ',
  backRuntime: 'ランタイムの選択に戻る', backProfile: 'プロファイルの選択に戻る', backModel: 'モデルの選択に戻る', choose: '未選択',
  noRuntimes: 'このエンジンのランタイムは未登録です。推論エンジン管理で追加またはインストールしてください。',
  backSettings: 'モデル設定に戻る',
};
const zh: Copy = {
  journey: '运行时、预设、模型和选项设置顺序', runtime: '选择运行时', profile: '选择预设', model: '选择模型', options: '调整选项',
  runtimeStep: '运行时', profileStep: '预设', modelStep: '模型', optionsStep: '选项', back: '返回',
  runtimeHint: '推理引擎是引擎类型，运行时是已安装的运行环境。请选择要使用的引擎和运行时。',
  profileHint: '这些预设属于所选引擎。选项会根据所选运行时版本进行检查。',
  modelHint: '选择要使用此预设运行的模型。',
  optionsHint: '调整所选预设的运行选项。',
  loadOnce: '加载模型',
  nextProfile: '继续选择预设', nextModel: '继续选择模型', nextOptions: '继续调整选项',
  backRuntime: '返回运行时选择', backProfile: '返回预设选择', backModel: '返回模型选择', choose: '未选择',
  noRuntimes: '此引擎尚未注册运行时。请在推理引擎管理中添加或安装。',
  backSettings: '返回模型设置',
};
export const settingsFlowCopy = { en, ko, ja, zh };
