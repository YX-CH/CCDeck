import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
} from "react";
import { answerPermission } from "../lib/controller";
import { putInput, readDraft, watchDraft } from "../lib/drafts";
import type { PermissionRequest, PermissionSuggestion } from "../lib/types";
import { MarkdownText, ToolInput } from "./Blocks";
import { StateIcon } from "./Icon";

interface Question {
  question: string;
  header?: string;
  multiSelect?: boolean;
  options: { label: string; description?: string }[];
}

/** The card is titled by what will happen, not by the tool's name (UI-DESIGN §6.5). */
const ACTION_TITLES: Record<string, string> = {
  Write: "写入文件",
  Edit: "修改文件",
  MultiEdit: "修改文件",
  NotebookEdit: "修改文件",
  Bash: "运行命令",
  PowerShell: "运行命令",
  WebFetch: "访问网页",
  ExitPlanMode: "执行计划",
};

function actionTitle(toolName: string): string {
  return ACTION_TITLES[toolName] ?? `使用${toolName}`;
}

/** What the action applies to: a path, a command or an address. */
function actionTarget(input: Record<string, unknown>): string | undefined {
  for (const key of ["file_path", "notebook_path", "command", "url"]) {
    const value = input[key];
    if (typeof value === "string" && value) return value;
  }
  return undefined;
}

function suggestionRules(suggestion: PermissionSuggestion): string {
  return (suggestion.rules ?? [])
    .map((r) => (r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName))
    .join("、");
}

function suggestionLabel(suggestion: PermissionSuggestion): string {
  return suggestion.type === "setMode" || suggestion.destination === "session"
    ? "本会话始终允许"
    : "始终允许";
}

/** Focuses the card's primary button, unless that would interrupt typing. */
function usePrimaryFocus() {
  const primary = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const focused = document.activeElement;
    const typing = focused instanceof HTMLTextAreaElement && focused.value !== "";
    if (!typing) primary.current?.focus();
  }, []);
  return primary;
}

function deny(convKey: string, requestId: string, message: string) {
  answerPermission(convKey, requestId, { behavior: "deny", message });
}

/** The session's unsent input, kept current as it is typed. */
function useDraft(sessionId: string): string {
  return useSyncExternalStore(
    useCallback((changed: () => void) => watchDraft(sessionId, changed), [sessionId]),
    () => readDraft(sessionId),
  );
}

/**
 * Whether what is typed in the input goes out with the answers: off while the
 * input is empty, on as soon as something is typed. Turning it off by hand
 * holds until the input is emptied.
 */
function useAttach(hasText: boolean): [boolean, (on: boolean) => void] {
  const [attach, setAttach] = useState(hasText);
  const [had, setHad] = useState(hasText);
  if (had !== hasText) {
    setHad(hasText);
    setAttach(hasText);
  }
  return [attach && hasText, setAttach];
}

/**
 * The answers as the tool takes them: the chosen labels per question. Typed
 * text sent along answers the questions left open, or else follows the last
 * answer as a remark on it.
 */
function buildAnswers(
  questions: Question[],
  picked: Record<string, string[]>,
  note: string,
): Record<string, string> {
  const answers: Record<string, string> = {};
  for (const q of questions) {
    const labels = (picked[q.question] ?? []).join(", ");
    answers[q.question] = labels || note;
  }
  const allPicked = questions.every((q) => (picked[q.question] ?? []).length > 0);
  if (note && allPicked && questions.length > 0) {
    const last = questions[questions.length - 1].question;
    answers[last] = `${answers[last]}\n\n${note}`;
  }
  return answers;
}

/** AskUserQuestion arrives as a permission request; the answers go back in its input. */
function QuestionForm({
  convKey,
  sessionId,
  request,
}: {
  convKey: string;
  sessionId: string;
  request: PermissionRequest;
}) {
  const questions = request.input.questions as Question[];
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const draft = useDraft(sessionId);
  const note = draft.trim();
  const [attach, setAttach] = useAttach(note !== "");
  const sent = attach ? note : "";
  const complete = questions.every((q) => (picked[q.question] ?? []).length > 0 || sent !== "");
  const skip = () =>
    deny(convKey, request.requestId, "The user dismissed the question without answering.");

  const toggle = (q: Question, label: string) => {
    setPicked((prev) => {
      const current = prev[q.question] ?? [];
      const next = !q.multiSelect
        ? [label]
        : current.includes(label)
          ? current.filter((l) => l !== label)
          : [...current, label];
      return { ...prev, [q.question]: next };
    });
  };

  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (!complete) return;
    answerPermission(convKey, request.requestId, {
      behavior: "allow",
      updatedInput: { ...request.input, answers: buildAnswers(questions, picked, sent) },
    });
    // What went out with the answers is not left behind to be sent again.
    if (sent) putInput(sessionId, "", "replace");
  };

  return (
    <form
      className="approval-body"
      onSubmit={submit}
      onKeyDown={(e) => e.key === "Escape" && skip()}
    >
      <div className="approval-scroll">
        {questions.map((q) => {
          const chosen = picked[q.question] ?? [];
          return (
            <fieldset key={q.question} className="question">
              <legend className="question-title">
                {q.header && <span className="question-tag">{q.header}</span>}
                <span>{q.question}</span>
              </legend>
              <div className="question-options" role="presentation">
                {q.options.map((option) => {
                  const on = chosen.includes(option.label);
                  return (
                    <label key={option.label} className="option" data-on={on || undefined}>
                      <input
                        className="option-mark"
                        type={q.multiSelect ? "checkbox" : "radio"}
                        name={`${request.requestId}:${q.question}`}
                        checked={on}
                        onChange={() => toggle(q, option.label)}
                      />
                      <span className="option-text">
                        <span className="option-label">{option.label}</span>
                        {option.description && (
                          <span className="option-desc">{option.description}</span>
                        )}
                      </span>
                    </label>
                  );
                })}
              </div>
            </fieldset>
          );
        })}
      </div>
      <div className="approval-actions">
        <button type="submit" className="btn accent" disabled={!complete} title="Enter">
          提交
        </button>
        <button type="button" className="btn" onClick={skip} title="Esc">
          跳过
        </button>
        <label
          className="attach"
          data-disabled={note === "" || undefined}
          title={note ? `一并提交：${note}` : "在输入框中输入后可一并提交"}
        >
          <input
            className="option-mark"
            type="checkbox"
            checked={attach}
            disabled={note === ""}
            onChange={(e) => setAttach(e.target.checked)}
          />
          附带输入
        </label>
      </div>
    </form>
  );
}

function ToolApproval({ convKey, request }: { convKey: string; request: PermissionRequest }) {
  const primary = usePrimaryFocus();
  const target = actionTarget(request.input);
  const isPlan = typeof request.input.plan === "string";
  // A command is shown in full as the target; other inputs have a body worth reading.
  const hasDetail = isPlan || typeof request.input.command !== "string";

  const allow = (updatedPermissions?: unknown[]) =>
    answerPermission(convKey, request.requestId, {
      behavior: "allow",
      updatedInput: request.input,
      ...(updatedPermissions ? { updatedPermissions } : {}),
    });
  const refuse = () => deny(convKey, request.requestId, "The user denied this tool call.");

  return (
    <div className="approval-body" onKeyDown={(e) => e.key === "Escape" && refuse()}>
      {target && <div className="approval-target">{target}</div>}
      {hasDetail && (
        <div className="approval-scroll">
          {isPlan ? (
            <MarkdownText text={request.input.plan as string} />
          ) : (
            <ToolInput input={{ ...request.input, file_path: undefined }} />
          )}
        </div>
      )}
      <div className="approval-actions">
        <button className="btn accent" ref={primary} onClick={() => allow()} title="Enter">
          允许
        </button>
        {request.suggestions.map((suggestion, i) => (
          <button
            key={i}
            className="btn"
            onClick={() => allow([suggestion])}
            title={suggestionRules(suggestion) || undefined}
          >
            {suggestionLabel(suggestion)}
          </button>
        ))}
        <button className="btn" onClick={refuse} title="Esc">
          拒绝
        </button>
      </div>
    </div>
  );
}

export function PermissionCard({
  convKey,
  sessionId,
  request,
  closing,
}: {
  convKey: string;
  /** Whose input the question form can send along (§6.5). */
  sessionId: string;
  request: PermissionRequest;
  /** Answered; shown only for its exit transition. */
  closing: boolean;
}) {
  const isQuestion =
    request.toolName === "AskUserQuestion" && Array.isArray(request.input.questions);
  return (
    <section
      className="approval"
      data-closing={closing || undefined}
      inert={closing}
      aria-label="待审批"
    >
      <header className="approval-title">
        <StateIcon kind="approval" />
        {isQuestion ? "提问" : actionTitle(request.toolName)}
      </header>
      {isQuestion ? (
        <QuestionForm convKey={convKey} sessionId={sessionId} request={request} />
      ) : (
        <ToolApproval convKey={convKey} request={request} />
      )}
    </section>
  );
}
