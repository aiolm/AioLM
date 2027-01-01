import type { Locale } from "@/shared/i18n/i18nCatalog";

interface ModelLoadCopy {
  title: string; note: string; model: string; runtime: string; profile: string;
  chooseModel: string; chooseRuntime: string; estimate: string; estimateOf: string; estimating: string;
  options: string; load: string; loading: string; noRuntime: string; openEngines: string;
}

export const modelLoadCopy: Record<Locale, ModelLoadCopy> = {
  en: {
    title: "Load a model", note: "Its speeds appear here once it is loaded", model: "Model", runtime: "Runtime", profile: "Profile",
    chooseModel: "Choose a model", chooseRuntime: "Choose a runtime", estimate: "Estimated VRAM", estimateOf: "of {total}", estimating: "Estimating…",
    options: "Adjust options", load: "Load", loading: "Loading…", noRuntime: "No installed engine runs this model.", openEngines: "Open engines",
  },
  ko: {
    title: "모델 로드", note: "로드하면 이 자리에 속도가 나옵니다", model: "모델", runtime: "런타임", profile: "프로필",
    chooseModel: "모델 선택", chooseRuntime: "런타임 선택", estimate: "예상 VRAM", estimateOf: "/ 전체 {total}", estimating: "계산 중…",
    options: "옵션 조정", load: "로드", loading: "로드 중…", noRuntime: "이 모델을 실행할 엔진이 설치되어 있지 않습니다.", openEngines: "엔진 열기",
  },
  ja: {
    title: "モデルを読み込む", note: "読み込むと、ここに速度が表示されます", model: "モデル", runtime: "ランタイム", profile: "プロファイル",
    chooseModel: "モデルを選択", chooseRuntime: "ランタイムを選択", estimate: "推定 VRAM", estimateOf: "/ 全体 {total}", estimating: "計算中…",
    options: "オプションを調整", load: "読み込む", loading: "読み込み中…", noRuntime: "このモデルを実行できるエンジンがインストールされていません。", openEngines: "エンジンを開く",
  },
  zh: {
    title: "加载模型", note: "加载后，这里会显示速度", model: "模型", runtime: "运行时", profile: "配置",
    chooseModel: "选择模型", chooseRuntime: "选择运行时", estimate: "预计显存", estimateOf: "/ 共 {total}", estimating: "计算中…",
    options: "调整选项", load: "加载", loading: "正在加载…", noRuntime: "没有已安装的引擎可以运行此模型。", openEngines: "打开引擎",
  },
};
