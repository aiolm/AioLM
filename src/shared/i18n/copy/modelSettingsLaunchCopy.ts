/** Launch and save progress text, kept small for the startup settings provider. */
const en = {
  preflightChecking: 'Checking the selected engine and model…',
  preparing: 'Preparing model launch…',
  loadingModel: 'Loading model…',
  launchCancelling: 'Cancelling model launch…',
  recoverLaunch: 'Review saved model settings',
  reviewLaunch: 'Review model launch settings',
  pending: 'Saving…',
};
type LaunchCopy = { [K in keyof typeof en]: string };
const ko: LaunchCopy = {
  preflightChecking: '선택한 엔진과 모델을 확인하고 있습니다…',
  preparing: '모델 실행을 준비하고 있습니다…',
  loadingModel: '모델을 불러오고 있습니다…',
  launchCancelling: '모델 실행을 취소하고 있습니다…',
  recoverLaunch: '저장된 모델 설정 검토',
  reviewLaunch: '모델 실행 설정 검토',
  pending: '저장 중…',
};
const ja: LaunchCopy = {
  preflightChecking: '選択したエンジンとモデルを確認しています…',
  preparing: 'モデル起動を準備しています…',
  loadingModel: 'モデルを読み込んでいます…',
  launchCancelling: 'モデル起動をキャンセルしています…',
  recoverLaunch: '保存したモデル設定を確認',
  reviewLaunch: 'モデルの起動設定を確認',
  pending: '保存中…',
};
const zh: LaunchCopy = {
  preflightChecking: '正在检查所选引擎和模型…',
  preparing: '正在准备启动模型…',
  loadingModel: '正在加载模型…',
  launchCancelling: '正在取消模型启动…',
  recoverLaunch: '查看已保存的模型设置',
  reviewLaunch: '查看模型启动设置',
  pending: '正在保存…',
};
export const modelSettingsLaunchCopy = { en, ko, ja, zh };
