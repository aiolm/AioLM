import type { Locale } from '@/shared/i18n/i18nCatalog';

interface ChatProjectCopy {
  /** The status bar item and its menu. */
  instructionsLabel: string;
  instructionsOn: string;
  instructionsOff: string;
  useInstructions: string;
  /** What turning it on adds; `{files}` names what the folder holds. */
  useInstructionsHint: string;
  /** The sidebar menu, which does not look inside the folder. */
  useInstructionsMenuHint: string;
  /** `{file}` is AGENTS.md or CLAUDE.md. */
  offersFile: string;
  /** `{count}` skill folders in `.agents/skills`. */
  offersSkills: string;
  offersNothing: string;
  declined: string;
  failed: string;
}

/** Copy for letting a project folder's own instructions and skills guide its conversations. */
export const chatProjectCopy: Record<Locale, ChatProjectCopy> = {
  en: {
    instructionsLabel: 'Folder instructions',
    instructionsOn: 'On',
    instructionsOff: 'Off',
    useInstructions: "Use this folder's instructions and skills",
    useInstructionsHint: 'Adds {files} to every request in this project. Only for folders you trust: these files can tell the model what to do.',
    useInstructionsMenuHint: "Adds the folder's AGENTS.md (or CLAUDE.md) and .agents/skills to its conversations. Only for folders you trust.",
    offersFile: '{file}',
    offersSkills: '{count} skill(s) from .agents/skills',
    offersNothing: 'This folder has no AGENTS.md, CLAUDE.md or .agents/skills yet.',
    declined: 'The change was declined.',
    failed: 'Could not change folder instructions: {error}',
  },
  ko: {
    instructionsLabel: '폴더 지침',
    instructionsOn: '사용',
    instructionsOff: '사용 안 함',
    useInstructions: '이 폴더의 지침과 스킬 사용',
    useInstructionsHint: '이 프로젝트의 모든 요청에 {files}을(를) 더합니다. 신뢰하는 폴더에만 사용하세요. 이 파일들은 모델에게 할 일을 지시할 수 있습니다.',
    useInstructionsMenuHint: '폴더의 AGENTS.md(또는 CLAUDE.md)와 .agents/skills를 이 프로젝트의 대화에 더합니다. 신뢰하는 폴더에만 사용하세요.',
    offersFile: '{file}',
    offersSkills: '.agents/skills의 스킬 {count}개',
    offersNothing: '이 폴더에는 아직 AGENTS.md, CLAUDE.md, .agents/skills가 없습니다.',
    declined: '변경을 취소했습니다.',
    failed: '폴더 지침 설정을 바꾸지 못했습니다: {error}',
  },
  ja: {
    instructionsLabel: 'フォルダーの指示',
    instructionsOn: '使用',
    instructionsOff: '使用しない',
    useInstructions: 'このフォルダーの指示とスキルを使う',
    useInstructionsHint: 'このプロジェクトのすべてのリクエストに {files} を加えます。信頼できるフォルダーにだけ使ってください。これらのファイルはモデルに指示を与えられます。',
    useInstructionsMenuHint: 'フォルダーの AGENTS.md（または CLAUDE.md）と .agents/skills をこのプロジェクトの会話に加えます。信頼できるフォルダーにだけ使ってください。',
    offersFile: '{file}',
    offersSkills: '.agents/skills のスキル {count} 個',
    offersNothing: 'このフォルダーにはまだ AGENTS.md、CLAUDE.md、.agents/skills がありません。',
    declined: '変更はキャンセルされました。',
    failed: 'フォルダーの指示の設定を変更できませんでした: {error}',
  },
  zh: {
    instructionsLabel: '文件夹指令',
    instructionsOn: '使用',
    instructionsOff: '不使用',
    useInstructions: '使用此文件夹的指令和技能',
    useInstructionsHint: '在此项目的每个请求中加入 {files}。仅用于你信任的文件夹：这些文件可以指示模型做什么。',
    useInstructionsMenuHint: '将文件夹的 AGENTS.md（或 CLAUDE.md）和 .agents/skills 加入此项目的对话。仅用于你信任的文件夹。',
    offersFile: '{file}',
    offersSkills: '.agents/skills 中的 {count} 个技能',
    offersNothing: '此文件夹中还没有 AGENTS.md、CLAUDE.md 或 .agents/skills。',
    declined: '已取消更改。',
    failed: '无法更改文件夹指令设置：{error}',
  },
};

export function fillProjectCopy(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => (key in vars ? String(vars[key]) : match));
}

/** What the folder offers, as the hint names it: "AGENTS.md, 2 skill(s) from .agents/skills". */
export function describeProjectFiles(locale: Locale, files: { instructionsFile: string | null; skills: number }): string | null {
  const copy = chatProjectCopy[locale];
  const parts = [
    files.instructionsFile ? fillProjectCopy(copy.offersFile, { file: files.instructionsFile }) : null,
    files.skills > 0 ? fillProjectCopy(copy.offersSkills, { count: files.skills }) : null,
  ].filter((part): part is string => part !== null);
  return parts.length ? parts.join(', ') : null;
}
