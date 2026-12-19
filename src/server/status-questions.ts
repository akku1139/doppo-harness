import path from "node:path";
import type { Session } from "../core/session.js";
import type { WorkspaceManager } from "../core/workspace-manager.js";
import { normalizeFsPath } from "../tools/safety/path-utils.js";

const GOAL_QUESTION = /^(?:(?:今|現在|このスレッド)の)?(?:goal|ゴール|目標)\s*(?:って|は)?\s*(?:何(?:ですか)?|なに|どんな状態(?:ですか)?|を教えて(?:ください)?|を確認(?:して(?:ください)?|したい))?$|^what is (?:the |my |current |the current )?goal$/iu;
const GOAL_PROGRESS_QUESTION = /^(?:(?:今|現在)の)?(?:goal|ゴール|目標)の(?:状態|進捗)(?:は|を教えて(?:ください)?)?$|^goal (?:status|progress)$/iu;
const WORKSPACE_QUESTION = /^(?:(?:今|現在|このスレッド)の)?(?:作業フォルダ[ー]?|ワークスペース)(?:は|って)?(?:どこ(?:ですか)?|を教えて(?:ください)?)$|^(?:what is the current workspace|where is (?:the |my |the current )?workspace)$/iu;
const APPLICATION_QUESTION = /^(?:変更を?)?どの(?:フォルダ[ー]?|ディレクトリ|パス)に(?:変更を?)?(?:適用|反映|保存)(?:した(?:の|んですか)?|しましたか)$|^(?:変更|修正)(?:は|を)?(?:どこに|どこへ)(?:適用|反映|保存)(?:した(?:の)?|しましたか)$|^where (?:were|are) (?:the )?changes (?:applied|saved)$/iu;
const DESTINATION_QUESTION = /^(?:適用|反映)先(?:はどこ(?:ですか)?|を教えて(?:ください)?)$/u;
const TARGET_QUESTION = /^(.+?)\s*に(?:変更を?)?(?:適用|反映|保存)(?:した(?:んじゃないの|んじゃないですか|の)?|されていますか|したか|しましたか)$/u;

/** Handles only standalone questions whose answers are available in local state. */
export function answerStatusQuestion(
  text: string,
  session: Session,
  workspace: WorkspaceManager,
): string | null {
  if (/[\r\n\u2028\u2029]/u.test(text)) return null;
  const question = text
    .trim()
    .replace(/^(?:じゃあ|では)[、,]?\s*/u, "")
    .replace(/[?？。]+$/u, "")
    .trim();

  if (GOAL_QUESTION.test(question) || GOAL_PROGRESS_QUESTION.test(question)) {
    const goal = session.goal;
    if (!goal.goal.trim()) return "このスレッドにはゴールが設定されていません。";
    const status = { idle: "未開始", working: "進行中", done: "完了", paused: "一時停止中" };
    const lines = [
      "現在のゴール",
      goal.goal.trim(),
      "",
      "状態は" + status[goal.status] + "です。",
    ];
    if (goal.tasks.length > 0) {
      const completed = goal.tasks.filter((task) => task.status === "done").length;
      lines.push("タスクは" + goal.tasks.length + "件中" + completed + "件が完了しています。");
    }
    if (goal.progress.doing) lines.push("作業中 — " + goal.progress.doing);
    if (goal.progress.blockers) lines.push("保留事項 — " + goal.progress.blockers);
    return lines.join("\n");
  }

  const asksWorkspace = WORKSPACE_QUESTION.test(question);
  const asksApplication = APPLICATION_QUESTION.test(question) || DESTINATION_QUESTION.test(question);
  const target = TARGET_QUESTION.exec(question)?.[1]?.replace(/^["'`]|["'`]$/gu, "");
  const workPath = workspace.getCurrentPath();
  const sync = workspace.getSync();
  if (!asksWorkspace && !asksApplication) {
    if (!target || !path.isAbsolute(target)) return null;
    const targetPath = normalizeFsPath(target);
    if (targetPath !== normalizeFsPath(workPath) &&
        (!sync || targetPath !== normalizeFsPath(sync.sourceDir))) return null;
  }

  const lines = ["現在の作業フォルダー — " + workPath];
  if (sync) lines.push("反映先の元フォルダー — " + sync.sourceDir);
  else lines.push("このワークスペースでは作業フォルダーに直接変更します。");

  const lastWorkspace = session.runtime.workspacePath;
  if (!asksWorkspace && lastWorkspace && normalizeFsPath(lastWorkspace) !== normalizeFsPath(workPath)) {
    lines.push("このスレッドの直近のモデル実行先 — " + lastWorkspace);
  }
  if (!asksWorkspace && sync) {
    const pending = sync.getChanges({ includeDiff: false }).length;
    lines.push("現在のワークスペースから元フォルダーへの未反映の変更は" + pending + "件です。");
  }
  return lines.join("  \n");
}
