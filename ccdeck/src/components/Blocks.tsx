import { memo, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import Markdown from "react-markdown";
import remarkCjkFriendly from "remark-cjk-friendly";
import remarkGfm from "remark-gfm";
import { openUrl } from "@tauri-apps/plugin-opener";
import { toolSummary } from "../lib/format";
import type { Block } from "../lib/types";
import { Collapse } from "./Controls";
import { Icon, StateIcon, type StateKind } from "./Icon";
import { ToolIcon } from "./ToolIcon";

/* CommonMark will not open `**` between a CJK character and punctuation, as in
   请**"定位"**; the CJK-friendly rules let such emphasis close as written. */
const REMARK_PLUGINS = [remarkGfm, remarkCjkFriendly];
/** How long the copy button shows its confirmation (UI-DESIGN §4.3). */
const COPIED_MS = 1200;

function CodeBlock({ children }: { children?: ReactNode }) {
  const pre = useRef<HTMLPreElement>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);

  const copy = () => {
    void navigator.clipboard.writeText(pre.current?.innerText ?? "").then(() => setCopied(true));
  };

  return (
    <div className="code">
      <pre ref={pre}>{children}</pre>
      <button
        className="icon-btn code-copy"
        onClick={copy}
        title={copied ? "已复制" : "复制"}
        aria-label="复制"
      >
        <span className="swap" data-on={copied || undefined}>
          <Icon name="copy" />
          <Icon name="check" />
        </span>
      </button>
    </div>
  );
}

const MARKDOWN_COMPONENTS: React.ComponentProps<typeof Markdown>["components"] = {
  // Links leave the app instead of navigating the webview away from it.
  a: ({ href, children }) => (
    <a
      href={href}
      onClick={(e) => {
        e.preventDefault();
        if (href) void openUrl(href);
      }}
    >
      {children}
    </a>
  ),
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
};

export const MarkdownText = memo(function MarkdownText({
  text,
  streaming,
}: {
  text: string;
  /** Still being written: ends in a blinking cursor. */
  streaming?: boolean;
}) {
  return (
    <div className={streaming ? "markdown streaming" : "markdown"}>
      <Markdown remarkPlugins={REMARK_PLUGINS} components={MARKDOWN_COMPONENTS}>
        {text}
      </Markdown>
    </div>
  );
});

/** A one-line row that expands to show its detail (UI-DESIGN §6.4). */
export function Disclosure({
  icon,
  label,
  detail,
  count,
  plain,
  children,
}: {
  /** The dynamic icon at the head of the row: what it is and how it stands. */
  icon?: ReactNode;
  label: string;
  detail?: string;
  count?: number;
  /** No card background: for thinking, which reads as part of the text. */
  plain?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className={plain ? "card plain" : "card"}>
      <button className="card-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        {icon}
        <span className="card-label">{label}</span>
        {count !== undefined && <span className="card-count">×{count}</span>}
        {detail && <span className="card-detail">{detail}</span>}
        <span className="card-chevron" data-open={open || undefined}>
          <Icon name="chevron" />
        </span>
      </button>
      <Collapse open={open}>
        <div className="card-body">{children}</div>
      </Collapse>
    </div>
  );
}

function ToolInputBody({ input }: { input: Record<string, unknown> }) {
  const { old_string: before, new_string: after } = input;
  // A sub-agent's brief is prose, as is its report.
  if (typeof input.subagent_type === "string" || isAgentInput(input)) {
    return <pre className="thinking">{String(input.prompt ?? "")}</pre>;
  }
  if (typeof before === "string" && typeof after === "string") {
    return (
      <>
        <pre className="diff removed">{before}</pre>
        <pre className="diff added">{after}</pre>
      </>
    );
  }
  if (typeof input.command === "string") return <pre>{input.command}</pre>;
  if (typeof input.content === "string") return <pre>{input.content}</pre>;
  return <pre>{JSON.stringify(input, null, 2)}</pre>;
}

export function ToolInput({ input }: { input: Record<string, unknown> }) {
  return (
    <>
      {/* Always shown: the target file is what a write or edit is approved for. */}
      {typeof input.file_path === "string" && <div className="tool-path">{input.file_path}</div>}
      <ToolInputBody input={input} />
    </>
  );
}

type ToolBlockData = Extract<Block, { kind: "tool" }>;

const AGENT_TOOLS = new Set(["Agent", "Task"]);

function isAgentInput(input: Record<string, unknown>): boolean {
  return typeof input.prompt === "string" && typeof input.description === "string";
}

function isAgentCall(block: ToolBlockData): boolean {
  return AGENT_TOOLS.has(block.name) && isAgentInput(block.input);
}

/** A sub-agent's report without the resume id and usage the CLI appends for the model. */
function agentReport(result: string): string {
  return result
    .replace(/\n*agentId: \w+[^\n]*/g, "")
    .replace(/<usage>[\s\S]*?<\/usage>/g, "")
    .trim();
}

/**
 * `orphaned`: nothing is running the session any more, so a background call
 * without its result will not get one.
 */
export function toolState(block: ToolBlockData, orphaned?: boolean): StateKind {
  if (block.result === undefined) return block.background && orphaned ? "idle" : "tool";
  return block.isError ? "failed" : "done";
}

/** The tool's own glyph, moving while it runs (UI-DESIGN §5.6). */
function toolIcon(name: string, state: StateKind): ReactNode {
  // A call that will never get its result: a resting dot, not a tool at work.
  if (state === "idle") return <StateIcon kind="idle" />;
  return <ToolIcon name={name} state={state === "tool" ? "running" : state === "failed" ? "failed" : "done"} />;
}

export const ToolCard = memo(function ToolCard({
  block,
  orphaned,
}: {
  block: ToolBlockData;
  orphaned?: boolean;
}) {
  const agent = isAgentCall(block);
  const report = agent && block.result !== undefined ? agentReport(block.result) : undefined;
  return (
    <Disclosure
      icon={toolIcon(block.name, toolState(block, orphaned))}
      label={agent ? "子代理" : block.name}
      detail={toolSummary(block.input)}
    >
      <ToolInput input={block.input} />
      {report !== undefined ? (
        <div className="agent-report">{report ? <MarkdownText text={report} /> : "无输出"}</div>
      ) : (
        block.result !== undefined && <pre className="result">{block.result || "无输出"}</pre>
      )}
      {block.result === undefined && block.background && orphaned && (
        <div className="note">会话已结束，未收到结果</div>
      )}
    </Disclosure>
  );
});

/** Consecutive calls of one tool, folded into a single row (UI-DESIGN §5.3). */
export const ToolGroup = memo(function ToolGroup({
  blocks,
  orphaned,
}: {
  blocks: ToolBlockData[];
  orphaned?: boolean;
}) {
  const states = blocks.map((b) => toolState(b, orphaned));
  const state = states.includes("tool") ? "tool" : states.includes("failed") ? "failed" : "done";
  const last = blocks[blocks.length - 1];
  return (
    <Disclosure
      icon={toolIcon(last.name, state)}
      label={last.name}
      count={blocks.length}
      detail={toolSummary(last.input)}
    >
      {blocks.map((block) => (
        <ToolCard key={block.id} block={block} orphaned={orphaned} />
      ))}
    </Disclosure>
  );
});

function Note({ block }: { block: Extract<Block, { kind: "note" }> }) {
  if (block.tone === "error") {
    return (
      <div className="note-error" role="alert">
        <StateIcon kind="failed" />
        <pre>{block.text}</pre>
      </div>
    );
  }
  // One short line reads as a system remark; anything longer is command output.
  return block.text.includes("\n") ? (
    <pre className="note-output">{block.text}</pre>
  ) : (
    <div className="note">{block.text}</div>
  );
}

export const BlockView = memo(function BlockView({ block }: { block: Block }) {
  switch (block.kind) {
    case "user":
      return <div className="bubble-user">{block.text}</div>;
    case "text":
      return <MarkdownText text={block.text} />;
    case "thinking":
      return (
        <Disclosure label="思考过程" plain>
          <div className="thinking">{block.text}</div>
        </Disclosure>
      );
    case "tool":
      return <ToolCard block={block} />;
    case "note":
      return <Note block={block} />;
  }
});
