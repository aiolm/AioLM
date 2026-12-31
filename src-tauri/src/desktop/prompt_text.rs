//! What native approval prompts say, in the language the app is shown in.
//!
//! The webview reports its language with the tray state; until it does,
//! prompts are in English, as the tray is.

use std::sync::atomic::{AtomicU8, Ordering};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Locale {
    En,
    Ko,
    Ja,
    Zh,
}

static CURRENT: AtomicU8 = AtomicU8::new(0);

fn parse(locale: &str) -> Locale {
    match locale {
        "ko" => Locale::Ko,
        "ja" => Locale::Ja,
        "zh" => Locale::Zh,
        _ => Locale::En,
    }
}

pub(crate) fn set_locale(locale: &str) {
    CURRENT.store(parse(locale) as u8, Ordering::Relaxed);
}

fn current() -> Locale {
    match CURRENT.load(Ordering::Relaxed) {
        1 => Locale::Ko,
        2 => Locale::Ja,
        3 => Locale::Zh,
        _ => Locale::En,
    }
}

pub(crate) struct Text {
    en: &'static str,
    ko: &'static str,
    ja: &'static str,
    zh: &'static str,
}

impl Text {
    fn in_locale(&self, locale: Locale) -> &'static str {
        match locale {
            Locale::En => self.en,
            Locale::Ko => self.ko,
            Locale::Ja => self.ja,
            Locale::Zh => self.zh,
        }
    }

    pub(crate) fn get(&self) -> &'static str {
        self.in_locale(current())
    }

    /// The text with each `{name}` replaced.
    pub(crate) fn fill(&self, values: &[(&str, &str)]) -> String {
        fill(self.get(), values)
    }
}

/// Reads the template once, so a value that itself contains `{name}`, such as
/// a path or a command, is shown as it is.
fn fill(template: &str, values: &[(&str, &str)]) -> String {
    let mut out = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(start) = rest.find('{') {
        out.push_str(&rest[..start]);
        rest = &rest[start..];
        let known = rest.find('}').and_then(|end| {
            let (_, value) = values.iter().find(|(name, _)| *name == &rest[1..end])?;
            Some((end, *value))
        });
        match known {
            Some((end, value)) => {
                out.push_str(value);
                rest = &rest[end + 1..];
            }
            None => {
                out.push('{');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

macro_rules! texts {
    ($($(#[$attr:meta])* $name:ident { en: $en:expr, ko: $ko:expr, ja: $ja:expr, zh: $zh:expr $(,)? })+) => {
        $($(#[$attr])* pub(crate) const $name: Text = Text { en: $en, ko: $ko, ja: $ja, zh: $zh };)+
        #[cfg(test)]
        const ALL: &[(&str, Text)] = &[$((stringify!($name), $name)),+];
    };
}

texts! {
    // Buttons of the prompts AioLM draws itself; Windows labels its own.
    #[cfg(any(target_os = "linux", target_os = "macos", test))]
    YES { en: "Yes", ko: "예", ja: "はい", zh: "是" }
    #[cfg(any(target_os = "linux", target_os = "macos", test))]
    NO { en: "No", ko: "아니요", ja: "いいえ", zh: "否" }

    ACCESS_TITLE {
        en: "Change chat tool access",
        ko: "채팅 도구 권한 변경",
        ja: "チャットツールの権限を変更",
        zh: "更改聊天工具权限",
    }
    ACCESS_FULL {
        en: "Allow this conversation to read, write and run commands ANYWHERE on this computer without asking?\n\nWork folder: {folder}\n\nThe model's tool calls will run immediately, including outside the work folder. This lasts until AioLM quits or you lower the mode.",
        ko: "이 대화가 이 컴퓨터의 모든 위치에서 묻지 않고 파일을 읽고 쓰고 명령을 실행하도록 허용할까요?\n\n작업 폴더: {folder}\n\n작업 폴더 밖을 포함해 모델의 도구 호출이 바로 실행됩니다. AioLM을 종료하거나 권한을 낮출 때까지 유지됩니다.",
        ja: "この会話に、このコンピューターのすべての場所で確認なしにファイルの読み書きとコマンドの実行を許可しますか?\n\n作業フォルダー: {folder}\n\n作業フォルダーの外も含め、モデルのツール呼び出しがすぐに実行されます。AioLM を終了するか権限を下げるまで続きます。",
        zh: "允许此对话在这台计算机的任何位置读写文件并运行命令，而不再询问吗？\n\n工作文件夹：{folder}\n\n模型的工具调用将立即执行，包括工作文件夹之外的位置。此权限持续到 AioLM 退出或你降低权限为止。",
    }
    ACCESS_WORKSPACE {
        en: "Allow this conversation to write files and run commands in its work folder without asking?\n\nWork folder: {folder}\n\nCommands can still change files outside the folder. Calls that name paths outside it will still ask.",
        ko: "이 대화가 작업 폴더에서 묻지 않고 파일을 쓰고 명령을 실행하도록 허용할까요?\n\n작업 폴더: {folder}\n\n명령은 폴더 밖의 파일도 바꿀 수 있습니다. 폴더 밖의 경로를 지정한 호출은 계속 묻습니다.",
        ja: "この会話に、作業フォルダー内で確認なしにファイルの書き込みとコマンドの実行を許可しますか?\n\n作業フォルダー: {folder}\n\nコマンドはフォルダーの外のファイルも変更できます。フォルダーの外のパスを指定した呼び出しは引き続き確認します。",
        zh: "允许此对话在其工作文件夹中写入文件并运行命令，而不再询问吗？\n\n工作文件夹：{folder}\n\n命令仍可能更改文件夹之外的文件。指定文件夹之外路径的调用仍会询问。",
    }
    ACCESS_NEW_PROJECTS {
        en: "Let projects you add from now on start their new conversations with work folder access?\n\nIn those conversations the model will write files and run commands in the project folder without asking. Commands can still change files outside the folder. Calls that name paths outside it will still ask.\n\nProjects you already added keep their own setting.",
        ko: "앞으로 추가하는 프로젝트의 새 대화를 작업 폴더 권한으로 시작할까요?\n\n그 대화에서는 모델이 프로젝트 폴더에서 묻지 않고 파일을 쓰고 명령을 실행합니다. 명령은 폴더 밖의 파일도 바꿀 수 있습니다. 폴더 밖의 경로를 지정한 호출은 계속 묻습니다.\n\n이미 추가한 프로젝트는 각자의 설정을 유지합니다.",
        ja: "今後追加するプロジェクトの新しい会話を、作業フォルダーの権限で開始しますか?\n\nその会話では、モデルがプロジェクトフォルダー内で確認なしにファイルを書き込み、コマンドを実行します。コマンドはフォルダーの外のファイルも変更できます。フォルダーの外のパスを指定した呼び出しは引き続き確認します。\n\n追加済みのプロジェクトはそれぞれの設定を維持します。",
        zh: "让今后添加的项目以工作文件夹权限开始新对话吗？\n\n在这些对话中，模型会在项目文件夹内写入文件并运行命令，而不再询问。命令仍可能更改文件夹之外的文件。指定文件夹之外路径的调用仍会询问。\n\n已添加的项目保留各自的设置。",
    }
    INSTRUCTIONS_TITLE {
        en: "Use project instructions",
        ko: "프로젝트 지침 사용",
        ja: "プロジェクトの指示を使用",
        zh: "使用项目指令",
    }
    INSTRUCTIONS {
        en: "Let conversations in this project follow the folder's own instructions and skills?\n\nFolder: {folder}\n\nAioLM will add the folder's AGENTS.md (or CLAUDE.md) to every request and offer the skills in .agents/skills. These files can tell the model what to do, so only allow this for folders you trust.",
        ko: "이 프로젝트의 대화가 폴더에 있는 지침과 스킬을 따르게 할까요?\n\n폴더: {folder}\n\nAioLM이 모든 요청에 폴더의 AGENTS.md(또는 CLAUDE.md)를 넣고 .agents/skills의 스킬을 제공합니다. 이 파일들은 모델에게 할 일을 지시할 수 있으므로 신뢰하는 폴더에만 허용하세요.",
        ja: "このプロジェクトの会話で、フォルダー内の指示とスキルに従いますか?\n\nフォルダー: {folder}\n\nAioLM はすべてのリクエストにフォルダーの AGENTS.md(または CLAUDE.md)を加え、.agents/skills のスキルを提供します。これらのファイルはモデルに指示を出せるため、信頼できるフォルダーでのみ許可してください。",
        zh: "让此项目中的对话遵循文件夹自带的指令和技能吗？\n\n文件夹：{folder}\n\nAioLM 会在每个请求中加入该文件夹的 AGENTS.md（或 CLAUDE.md），并提供 .agents/skills 中的技能。这些文件可以指示模型执行操作，因此请仅对信任的文件夹允许。",
    }

    TOOL_TITLE {
        en: "Chat tool approval required",
        ko: "채팅 도구 승인 필요",
        ja: "チャットツールの承認が必要です",
        zh: "需要批准聊天工具",
    }
    TOOL_LIST { en: "List folder", ko: "폴더 목록 보기", ja: "フォルダーの一覧", zh: "列出文件夹" }
    TOOL_READ { en: "Read file", ko: "파일 읽기", ja: "ファイルの読み取り", zh: "读取文件" }
    TOOL_FIND { en: "Find files", ko: "파일 찾기", ja: "ファイルの検索", zh: "查找文件" }
    TOOL_WRITE { en: "Write file", ko: "파일 쓰기", ja: "ファイルの書き込み", zh: "写入文件" }
    TOOL_EDIT { en: "Edit file", ko: "파일 편집", ja: "ファイルの編集", zh: "编辑文件" }
    TOOL_RUN { en: "Run command", ko: "명령 실행", ja: "コマンドの実行", zh: "运行命令" }
    TOOL_OUTSIDE {
        en: "OUTSIDE the conversation's work folder",
        ko: "주의: 대화의 작업 폴더 밖입니다",
        ja: "注意: 会話の作業フォルダーの外です",
        zh: "注意：位于对话的工作文件夹之外",
    }
    TOOL_COMMAND {
        en: "Folder: {path}\n\nCommand:\n{command}\n\nCommands can change files anywhere this account can.",
        ko: "폴더: {path}\n\n명령:\n{command}\n\n명령은 이 계정이 바꿀 수 있는 모든 위치의 파일을 바꿀 수 있습니다.",
        ja: "フォルダー: {path}\n\nコマンド:\n{command}\n\nコマンドは、このアカウントが変更できるすべての場所のファイルを変更できます。",
        zh: "文件夹：{path}\n\n命令：\n{command}\n\n命令可以更改此账户有权更改的任何位置的文件。",
    }
    TOOL_CREATE {
        en: "Create: {path}\n{bytes} bytes\n\n{content}",
        ko: "새로 만들기: {path}\n{bytes}바이트\n\n{content}",
        ja: "新規作成: {path}\n{bytes} バイト\n\n{content}",
        zh: "新建：{path}\n{bytes} 字节\n\n{content}",
    }
    TOOL_REPLACE {
        en: "Replace: {path}\n{bytes} bytes\n\n{content}",
        ko: "덮어쓰기: {path}\n{bytes}바이트\n\n{content}",
        ja: "上書き: {path}\n{bytes} バイト\n\n{content}",
        zh: "覆盖：{path}\n{bytes} 字节\n\n{content}",
    }
    TOOL_EDIT_BODY {
        en: "File: {path}\n\nReplace:\n{old}\n\nWith:\n{new}",
        ko: "파일: {path}\n\n바꿀 내용:\n{old}\n\n새 내용:\n{new}",
        ja: "ファイル: {path}\n\n置き換える内容:\n{old}\n\n新しい内容:\n{new}",
        zh: "文件：{path}\n\n要替换的内容：\n{old}\n\n新内容：\n{new}",
    }
    TOOL_PATH { en: "Path: {path}\n", ko: "경로: {path}\n", ja: "パス: {path}\n", zh: "路径：{path}\n" }
    TOOL_ONCE {
        en: "Allow this one-time call?",
        ko: "이번 호출만 허용할까요?",
        ja: "この呼び出しを1回だけ許可しますか?",
        zh: "仅允许这一次调用吗？",
    }
    TOOL_KEEP {
        en: "Allow this call, and for the rest of this conversation (until it is deleted or AioLM closes) keep allowing the following?\n{rule}",
        ko: "이 호출을 허용하고, 이 대화에서(대화를 삭제하거나 AioLM을 닫을 때까지) 다음도 계속 허용할까요?\n{rule}",
        ja: "この呼び出しを許可し、この会話の間(会話を削除するか AioLM を閉じるまで)、次の操作も許可し続けますか?\n{rule}",
        zh: "允许此调用，并在此对话的剩余时间内（直到删除对话或关闭 AioLM）继续允许以下操作吗？\n{rule}",
    }
    RULE_READ_FOLDER {
        en: "Reading any file in {folder} and its subfolders",
        ko: "{folder} 및 하위 폴더의 모든 파일 읽기",
        ja: "{folder} とそのサブフォルダー内のすべてのファイルの読み取り",
        zh: "读取 {folder} 及其子文件夹中的任何文件",
    }
    RULE_COMMAND_EXACT {
        en: "Running exactly: {command}",
        ko: "정확히 이 명령 실행: {command}",
        ja: "次のコマンドそのものの実行: {command}",
        zh: "仅运行此命令：{command}",
    }
    RULE_COMMAND_PREFIX {
        en: "Running commands in the work folder that start with: {command}",
        ko: "작업 폴더에서 다음으로 시작하는 명령 실행: {command}",
        ja: "作業フォルダー内で次の文字列から始まるコマンドの実行: {command}",
        zh: "在工作文件夹中运行以此开头的命令：{command}",
    }

    UNDO_TITLE {
        en: "Undo file changes",
        ko: "파일 변경 되돌리기",
        ja: "ファイルの変更を元に戻す",
        zh: "撤销文件更改",
    }
    UNDO_INTRO {
        en: "Undo the file changes the chat made in this reply and every later one?",
        ko: "이 응답과 이후 모든 응답에서 채팅이 바꾼 파일을 되돌릴까요?",
        ja: "この応答と以降のすべての応答でチャットが行ったファイルの変更を元に戻しますか?",
        zh: "撤销聊天在此回复及之后所有回复中所做的文件更改吗？",
    }
    UNDO_REMOVE { en: "Remove: {path}", ko: "삭제: {path}", ja: "削除: {path}", zh: "删除：{path}" }
    UNDO_RESTORE { en: "Restore: {path}", ko: "복원: {path}", ja: "復元: {path}", zh: "恢复：{path}" }
    UNDO_CHANGED {
        en: " (changed since: that change is lost)",
        ko: " (이후에 바뀜: 그 변경은 사라짐)",
        ja: " (その後に変更あり: その変更は失われます)",
        zh: "（之后有更改：该更改将丢失）",
    }
    UNDO_MORE {
        en: "…and {count} more",
        ko: "…외 {count}개",
        ja: "…ほか {count} 件",
        zh: "……以及另外 {count} 个",
    }
    UNDO_KEPT {
        en: "{count} file(s) stay as they are and can no longer be undone afterwards.",
        ko: "파일 {count}개는 그대로 두며, 나중에 다시 되돌릴 수 없습니다.",
        ja: "{count} 件のファイルはそのまま残り、後から元に戻すことはできません。",
        zh: "{count} 个文件保持不变，之后将无法再撤销。",
    }
    UNDO_COMMANDS {
        en: "Changes made by commands the chat ran are not undone.",
        ko: "채팅이 실행한 명령으로 바뀐 내용은 되돌리지 않습니다.",
        ja: "チャットが実行したコマンドによる変更は元に戻しません。",
        zh: "聊天运行的命令所做的更改不会撤销。",
    }

    ATTACH_TITLE { en: "Attach file", ko: "파일 첨부", ja: "ファイルを添付", zh: "附加文件" }
    ATTACH {
        en: "Attach this file to the chat?\n\n{path}",
        ko: "이 파일을 채팅에 첨부할까요?\n\n{path}",
        ja: "このファイルをチャットに添付しますか?\n\n{path}",
        zh: "将此文件附加到聊天吗？\n\n{path}",
    }
    OPEN_TITLE { en: "Open file", ko: "파일 열기", ja: "ファイルを開く", zh: "打开文件" }
    OPEN {
        en: "This file runs as a program when it is opened:\n\n{path}\n\nOpen it anyway?",
        ko: "이 파일은 열면 프로그램으로 실행됩니다.\n\n{path}\n\n그래도 열까요?",
        ja: "このファイルは開くとプログラムとして実行されます。\n\n{path}\n\nそれでも開きますか?",
        zh: "打开此文件会将其作为程序运行：\n\n{path}\n\n仍要打开吗？",
    }
    RUNTIME_TITLE {
        en: "Register external runtime",
        ko: "외부 런타임 등록",
        ja: "外部ランタイムを登録",
        zh: "注册外部运行时",
    }
    RUNTIME {
        en: "Register runtime manifest:\n{source}\n\nRegistration will execute this probe command (JSON array):\n{probe}\n\nFuture launches use this command template (bindings are supplied at launch):\n{launch}\n\nOnly approve manifests and programs you trust.",
        ko: "런타임 매니페스트 등록:\n{source}\n\n등록할 때 다음 확인 명령을 실행합니다(JSON 배열).\n{probe}\n\n이후 실행에는 다음 명령 틀을 사용합니다(값은 실행할 때 채웁니다).\n{launch}\n\n신뢰하는 매니페스트와 프로그램만 승인하세요.",
        ja: "ランタイムマニフェストの登録:\n{source}\n\n登録時に次の確認コマンドを実行します(JSON 配列)。\n{probe}\n\n以降の起動では次のコマンドテンプレートを使います(値は起動時に補われます)。\n{launch}\n\n信頼できるマニフェストとプログラムのみ承認してください。",
        zh: "注册运行时清单：\n{source}\n\n注册时将执行以下探测命令（JSON 数组）：\n{probe}\n\n之后启动时使用以下命令模板（具体值在启动时填入）：\n{launch}\n\n请仅批准你信任的清单和程序。",
    }
    HELP_TITLE {
        en: "Approve runtime help command",
        ko: "런타임 도움말 명령 승인",
        ja: "ランタイムのヘルプコマンドを承認",
        zh: "批准运行时帮助命令",
    }
    HELP {
        en: "Run this command to discover runtime help?\n\n{command}\n\nThis executes local code, not just a read-only help lookup. The working directory can supply Python modules or other executable code. Only approve a runtime and directory you trust.\n\nEnvironment values are included in the approval fingerprint; only keys are shown.",
        ko: "런타임 도움말을 확인하기 위해 이 명령을 실행할까요?\n\n{command}\n\n단순한 도움말 조회가 아니라 로컬 코드를 실행합니다. 작업 폴더의 Python 모듈이나 다른 실행 코드가 쓰일 수 있습니다. 신뢰하는 런타임과 폴더만 승인하세요.\n\n승인은 환경 변수 값까지 포함해 기억하며, 여기에는 이름만 표시합니다.",
        ja: "ランタイムのヘルプを確認するためにこのコマンドを実行しますか?\n\n{command}\n\n読み取り専用のヘルプ参照ではなく、ローカルのコードを実行します。作業フォルダーの Python モジュールなどの実行コードが使われることがあります。信頼できるランタイムとフォルダーのみ承認してください。\n\n承認は環境変数の値も含めて記録されますが、ここには名前のみ表示します。",
        zh: "运行此命令以获取运行时帮助吗？\n\n{command}\n\n这会执行本地代码，而不只是只读的帮助查询。工作目录可能提供 Python 模块或其他可执行代码。请仅批准你信任的运行时和目录。\n\n批准记录包含环境变量的值；此处仅显示名称。",
    }

    MCP_TITLE {
        en: "MCP tool approval required",
        ko: "MCP 도구 승인 필요",
        ja: "MCP ツールの承認が必要です",
        zh: "需要批准 MCP 工具",
    }
    MCP_SERVER { en: "Server: ", ko: "서버: ", ja: "サーバー: ", zh: "服务器：" }
    MCP_TOOL { en: "Tool: ", ko: "도구: ", ja: "ツール: ", zh: "工具：" }
    MCP_ARGUMENTS { en: "Arguments: ", ko: "인자: ", ja: "引数: ", zh: "参数：" }
    MCP_ONCE {
        en: "Allow this one-time MCP tool call?",
        ko: "이번 MCP 도구 호출만 허용할까요?",
        ja: "この MCP ツールの呼び出しを1回だけ許可しますか?",
        zh: "仅允许这一次 MCP 工具调用吗？",
    }
    MCP_LAUNCH_TITLE {
        en: "MCP server launch approval required",
        ko: "MCP 서버 실행 승인 필요",
        ja: "MCP サーバーの起動の承認が必要です",
        zh: "需要批准启动 MCP 服务器",
    }
    MCP_LAUNCH {
        en: "Allow this MCP server executable to run?",
        ko: "이 MCP 서버를 실행하도록 허용할까요?",
        ja: "この MCP サーバーの実行を許可しますか?",
        zh: "允许运行此 MCP 服务器吗？",
    }
    MCP_LAUNCH_COMMAND {
        en: "Command line (executable and arguments): ",
        ko: "명령줄(실행 파일과 인자): ",
        ja: "コマンドライン(実行ファイルと引数): ",
        zh: "命令行（可执行文件和参数）：",
    }
    MCP_LAUNCH_FOLDER {
        en: "Working directory: ",
        ko: "작업 폴더: ",
        ja: "作業フォルダー: ",
        zh: "工作目录：",
    }
    MCP_LAUNCH_REMEMBERED {
        en: "Approval is remembered for this command, arguments, environment and working directory.",
        ko: "이 명령, 인자, 환경 변수, 작업 폴더에 대한 승인을 기억합니다.",
        ja: "このコマンド、引数、環境変数、作業フォルダーに対する承認を記憶します。",
        zh: "系统会记住对此命令、参数、环境变量和工作目录的批准。",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LOCALES: [Locale; 4] = [Locale::En, Locale::Ko, Locale::Ja, Locale::Zh];

    fn placeholders(text: &str) -> Vec<&str> {
        let mut names: Vec<&str> = text
            .split('{')
            .skip(1)
            .filter_map(|part| part.split_once('}').map(|(name, _)| name))
            .collect();
        names.sort_unstable();
        names
    }

    #[test]
    fn every_language_names_the_same_values() {
        for (name, text) in ALL {
            let expected = placeholders(text.en);
            for locale in LOCALES {
                let translated = text.in_locale(locale);
                assert!(!translated.trim().is_empty(), "{name} {locale:?}");
                assert_eq!(placeholders(translated), expected, "{name} {locale:?}");
            }
        }
    }

    #[test]
    fn a_locale_survives_being_stored_and_unknown_ones_are_english() {
        for (index, locale) in LOCALES.into_iter().enumerate() {
            assert_eq!(locale as usize, index);
        }
        assert_eq!(parse("ko"), Locale::Ko);
        assert_eq!(parse("fr"), Locale::En);
        assert_eq!(TOOL_TITLE.in_locale(Locale::Ko), "채팅 도구 승인 필요");
    }

    #[test]
    fn a_value_is_never_read_as_a_placeholder() {
        assert_eq!(
            fill(
                "{path} · {command} · {other",
                &[("path", "C:/{command}"), ("command", "echo {path}")]
            ),
            "C:/{command} · echo {path} · {other"
        );
    }
}
