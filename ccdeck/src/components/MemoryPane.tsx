import { useCallback, useEffect, useMemo, useState } from "react";
import { call } from "../lib/transport";
import { formatAgo } from "../lib/format";
import { useNow } from "../lib/hooks";
import { EmptyState, Menu } from "./Controls";
import { Icon, StateIcon, type IconName } from "./Icon";

interface MemoryEntry {
  id: string;
  scope: "project" | "user" | "auto";
  fileName: string;
  exists: boolean;
  name: string;
  description: string;
  kind: string;
  modifiedMs: number;
}

const INDEX_ID = "auto:MEMORY.md";
/** How often the relative times are refreshed. */
const AGO_REFRESH_MS = 60_000;
const NOTE_KINDS = ["project", "feedback", "user", "reference"];
/** How long the save button keeps its check after a write (UI-DESIGN §4.3). */
const SAVED_MS = 1200;

/** What each kind of note is called, and the glyph on its tile. */
const KINDS: Record<string, { label: string; icon: IconName }> = {
  project: { label: "项目", icon: "folder" },
  feedback: { label: "反馈", icon: "message" },
  user: { label: "用户", icon: "user" },
  reference: { label: "参考", icon: "bookmark" },
};

/** Where an instruction file lives, as its second line says it. */
function instructionPlace(entry: MemoryEntry): string {
  if (entry.scope === "user") return "用户 · ~/.claude/" + entry.fileName;
  if (entry.fileName.includes("local")) return "项目，仅本机 · " + entry.fileName;
  return "项目 · " + entry.fileName;
}

function entryTitle(entry: MemoryEntry): string {
  if (entry.id === INDEX_ID) return "索引";
  if (entry.scope !== "auto") return entry.scope === "user" ? "用户指令" : "项目指令";
  return entry.name || entry.fileName;
}

function entryIcon(entry: MemoryEntry): IconName {
  if (entry.id === INDEX_ID) return "list";
  if (entry.scope !== "auto") return entry.exists ? "file" : "file-plus";
  return KINDS[entry.kind]?.icon ?? "memory";
}

function entrySub(entry: MemoryEntry): string {
  if (entry.id === INDEX_ID) return "会话启动时加载";
  if (entry.scope !== "auto") return instructionPlace(entry);
  const kind = KINDS[entry.kind]?.label ?? entry.kind;
  return [kind, entry.description].filter(Boolean).join(" · ");
}

function slugify(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function noteTemplate(slug: string, description: string, kind: string): string {
  return `---\nname: ${slug}\ndescription: ${description}\nmetadata:\n  type: ${kind}\n---\n\n`;
}

function NewNoteForm({
  taken,
  onCreate,
  onCancel,
}: {
  taken: Set<string>;
  onCreate: (id: string, content: string) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [kind, setKind] = useState(NOTE_KINDS[0]);
  const slug = slugify(name);
  const id = `auto:${slug}.md`;
  const problem = !slug ? "名称需含字母或数字" : taken.has(id) ? `${slug}.md已存在` : "";

  return (
    <form
      className="memory-new"
      onSubmit={(e) => {
        e.preventDefault();
        if (!problem) onCreate(id, noteTemplate(slug, description.trim(), kind));
      }}
    >
      <h2 className="pane-title">新建记忆</h2>
      <label className="form-row">
        名称
        <input
          className="field"
          value={name}
          onChange={(e) => setName(e.target.value)}
          autoFocus
          placeholder="deploy-checklist"
          aria-invalid={name !== "" && problem !== ""}
        />
      </label>
      <label className="form-row">
        说明
        <input
          className="field"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
      </label>
      <div className="form-row">
        类型
        <Menu
          label="类型"
          align="start"
          value={kind}
          options={NOTE_KINDS.map((k) => ({ value: k, label: KINDS[k]?.label ?? k }))}
          onChange={setKind}
        />
      </div>
      {name && problem && (
        <div className="form-problem" role="alert">
          <StateIcon kind="failed" />
          {problem}
        </div>
      )}
      <div className="form-actions">
        <button className="btn accent" type="submit" disabled={!!problem}>
          创建
        </button>
        <button className="btn" type="button" onClick={onCancel}>
          取消
        </button>
      </div>
    </form>
  );
}

/** Lists and edits the instruction files and auto-memory notes of one project. */
export function MemoryPane({ cwd, sessionId }: { cwd: string; sessionId: string }) {
  const [entries, setEntries] = useState<MemoryEntry[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [saved, setSaved] = useState("");
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
  const [filter, setFilter] = useState("");
  const [creating, setCreating] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  /** A file the user asked to open while the current one has unsaved changes. */
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [error, setError] = useState("");

  const target = useMemo(() => ({ sessionId, cwd }), [sessionId, cwd]);
  const now = useNow(true, AGO_REFRESH_MS);
  const selected = entries.find((e) => e.id === selectedId);
  const dirty = draft !== saved;

  const refresh = useCallback(async () => {
    try {
      setEntries(await call<MemoryEntry[]>("memory_list", target));
    } catch (e) {
      setError(String(e));
    } finally {
      setLoaded(true);
    }
  }, [target]);

  // The check on the save button is one-shot; it goes back after a moment.
  useEffect(() => {
    if (!justSaved) return;
    const timer = setTimeout(() => setJustSaved(false), SAVED_MS);
    return () => clearTimeout(timer);
  }, [justSaved]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const openEntry = async (id: string) => {
    try {
      const content = await call<string>("memory_read", { ...target, id });
      setSelectedId(id);
      setSaved(content);
      setDraft(content);
      setCreating(false);
      setConfirmingDelete(false);
      setPendingId(null);
      setError("");
    } catch (e) {
      setError(String(e));
    }
  };

  // Unsaved changes are never dropped silently: the switch waits for a decision.
  const select = (id: string) => {
    if (id === selectedId && !creating) return;
    if (dirty) setPendingId(id);
    else void openEntry(id);
  };

  const write = async (id: string, content: string) => {
    setSaving(true);
    try {
      await call("memory_write", { ...target, id, content });
      await refresh();
      setSelectedId(id);
      setSaved(content);
      setDraft(content);
      setCreating(false);
      setJustSaved(true);
      setError("");
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!selectedId) return;
    try {
      await call("memory_delete", { ...target, id: selectedId });
      setSelectedId(null);
      setSaved("");
      setDraft("");
      setConfirmingDelete(false);
      await refresh();
    } catch (e) {
      setError(String(e));
    }
  };

  const query = filter.trim().toLowerCase();
  const visible = (entry: MemoryEntry) =>
    !query ||
    [entry.fileName, entry.name, entry.description, entry.kind].some((field) =>
      field.toLowerCase().includes(query),
    );
  const notes = entries.filter((e) => e.scope === "auto");
  const taken = new Set(entries.map((e) => e.id));

  const row = (entry: MemoryEntry) => {
    const active = entry.id === selectedId;
    const title = entryTitle(entry);
    return (
      <li
        key={entry.id}
        className="row memory-item"
        data-active={active || undefined}
        data-missing={!entry.exists || undefined}
      >
        <button
          className="row-main memory-row"
          onClick={() => select(entry.id)}
          aria-current={active || undefined}
          title={entry.description || entry.fileName}
        >
          <span className="memory-tile" title={KINDS[entry.kind]?.label}>
            <Icon name={entryIcon(entry)} />
          </span>
          <span className="memory-row-text">
            <span className="row-title">{title}</span>
            <span className="row-sub">{entrySub(entry)}</span>
          </span>
          <span className="row-meta">
            {entry.exists ? formatAgo(entry.modifiedMs, now) : "未创建"}
          </span>
        </button>
      </li>
    );
  };

  const instructions = entries.filter((e) => e.scope !== "auto" && visible(e));
  const shownNotes = notes.filter(visible);
  const noteCount = notes.filter((e) => e.id !== INDEX_ID).length;

  return (
    <div className="memory">
      <div className="memory-list">
        <div className="memory-list-head">
          <label className="search">
            <Icon name="search" />
            <input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="筛选"
              aria-label="筛选记忆"
            />
          </label>
          <button
            className="icon-btn"
            title="新建记忆"
            aria-label="新建记忆"
            onClick={() => setCreating(true)}
          >
            <Icon name="plus" />
          </button>
        </div>
        {loaded ? (
          <div className="memory-groups">
            {instructions.length > 0 && (
              <section>
                <h2 className="group-title">指令</h2>
                <ul>{instructions.map(row)}</ul>
              </section>
            )}
            <section>
              <h2 className="group-title">
                记忆
                <span className="num">{noteCount}</span>
              </h2>
              {shownNotes.length > 0 ? (
                <ul>{shownNotes.map(row)}</ul>
              ) : (
                <div className="rail-empty">{query ? "无匹配" : "无记忆"}</div>
              )}
            </section>
          </div>
        ) : (
          <div className="memory-loading" role="status">
            <StateIcon kind="tool" label="读取记忆" />
          </div>
        )}
      </div>

      <div className="memory-editor">
        {error && (
          <div className="note-error" role="alert">
            <StateIcon kind="failed" />
            <pre>{error}</pre>
          </div>
        )}
        {creating ? (
          <NewNoteForm
            taken={taken}
            onCreate={(id, content) => void write(id, content)}
            onCancel={() => setCreating(false)}
          />
        ) : selected ? (
          <>
            <div className="editor-head">
              <h2 className="pane-title">
                {entryTitle(selected)}
                {saving ? (
                  <StateIcon kind="tool" label="保存中" />
                ) : dirty ? (
                  <span className="unsaved" role="img" aria-label="未保存" title="未保存" />
                ) : (
                  justSaved && <StateIcon kind="done" label="已保存" />
                )}
              </h2>
              <span className="editor-meta">
                {selected.fileName} · {selected.exists ? formatAgo(selected.modifiedMs, now) : "未创建"} ·
                修改对新会话生效
              </span>
              <span className="editor-actions">
                {pendingId ? (
                  <>
                    <span className="editor-ask">放弃未保存的修改？</span>
                    <button className="btn" onClick={() => void openEntry(pendingId)}>
                      放弃
                    </button>
                    <button className="btn" onClick={() => setPendingId(null)}>
                      取消
                    </button>
                  </>
                ) : (
                  <>
                    {selected.exists &&
                      selected.id !== INDEX_ID &&
                      (confirmingDelete ? (
                        // The confirmation takes the place of the button that asked for it.
                        <>
                          <button className="btn danger" autoFocus onClick={() => void remove()}>
                            确认删除
                          </button>
                          <button className="btn" onClick={() => setConfirmingDelete(false)}>
                            取消
                          </button>
                        </>
                      ) : (
                        <button
                          className="icon-btn"
                          onClick={() => setConfirmingDelete(true)}
                          title="删除"
                          aria-label="删除"
                        >
                          <Icon name="trash" />
                        </button>
                      ))}
                    <button className="btn" disabled={!dirty} onClick={() => setDraft(saved)}>
                      还原
                    </button>
                    <button
                      className="btn accent"
                      disabled={!dirty || saving}
                      onClick={() => void write(selected.id, draft)}
                    >
                      保存
                    </button>
                  </>
                )}
              </span>
            </div>
            <textarea
              className="editor"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              spellCheck={false}
              aria-label={selected.fileName}
            />
          </>
        ) : (
          <EmptyState icon="memory" title="未选择文件" />
        )}
      </div>
    </div>
  );
}
