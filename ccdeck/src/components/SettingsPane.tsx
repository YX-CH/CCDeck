import { useCallback, useEffect, useMemo, useState } from "react";
import { fullControl } from "../lib/capabilities";
import { formatAgo } from "../lib/format";
import { useNow } from "../lib/hooks";
import { useApp } from "../lib/store";
import { call } from "../lib/transport";
import { Collapse, EmptyState } from "./Controls";
import { Icon, StateIcon } from "./Icon";

/**
 * What the project brings with it besides its code (UI-DESIGN §6.17): the
 * skills Claude can use in it, and the MCP servers it connects to. Both are
 * read from and written to the project's own files, never the user's global
 * configuration.
 */

interface Skill {
  id: string;
  name: string;
  description: string;
  file: string;
  modifiedMs: number;
}

interface McpServer {
  name: string;
  config: Record<string, unknown>;
  kind: string;
  enabled: boolean;
}

interface McpList {
  servers: McpServer[];
  exists: boolean;
  error?: string | null;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const NEW_SERVER = `{
  "command": "npx",
  "args": ["-y", "@modelcontextprotocol/server-filesystem", "."]
}`;

/** One MCP server: what it is, whether it is on, and its configuration. */
function ServerRow({
  project,
  server,
  onChanged,
}: {
  project: string;
  server: McpServer;
  onChanged: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(() => JSON.stringify(server.config, null, 2));
  const [error, setError] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [working, setWorking] = useState(false);

  const summary =
    server.kind === "stdio"
      ? [server.config.command, ...(Array.isArray(server.config.args) ? server.config.args : [])]
          .filter(Boolean)
          .join(" ")
      : String(server.config.url ?? "");

  const toggle = async (enabled: boolean) => {
    setWorking(true);
    try {
      await call("mcp_set_enabled", { project, name: server.name, enabled });
      onChanged();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setWorking(false);
    }
  };

  const save = async () => {
    let config: unknown;
    try {
      config = JSON.parse(draft);
    } catch (e) {
      setError(`不是有效的 JSON：${errorText(e)}`);
      return;
    }
    if (!config || typeof config !== "object" || Array.isArray(config)) {
      setError("配置必须是一个对象");
      return;
    }
    setWorking(true);
    try {
      await call("mcp_save", { project, name: server.name, config });
      setError("");
      setEditing(false);
      onChanged();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setWorking(false);
    }
  };

  const remove = async () => {
    setWorking(true);
    try {
      await call("mcp_delete", { project, name: server.name });
      setConfirming(false);
      onChanged();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setWorking(false);
    }
  };

  return (
    <li className="setting-item" data-open={editing || undefined}>
      <div className="setting-row">
        <button
          className="row-main setting-main"
          onClick={() => {
            setDraft(JSON.stringify(server.config, null, 2));
            setError("");
            setEditing(!editing);
          }}
          aria-expanded={editing}
        >
          <span className="setting-glyph">
            <Icon name="blocks" />
          </span>
          <span className="setting-text">
            <span className="row-title">{server.name}</span>
            <span className="row-sub" title={summary}>
              {server.kind}
              {summary ? ` · ${summary}` : ""}
            </span>
          </span>
          <span className="row-mark" data-open={editing || undefined}>
            <Icon name="chevron" />
          </span>
        </button>
        <label className="setting-switch" title={server.enabled ? "已启用" : "已停用"}>
          <input
            type="checkbox"
            role="switch"
            className="switch"
            checked={server.enabled}
            disabled={working}
            onChange={(e) => void toggle(e.target.checked)}
          />
        </label>
      </div>
      <Collapse open={editing}>
        <div className="setting-editor">
          <textarea
            className="editor mono setting-json"
            value={draft}
            spellCheck={false}
            onChange={(e) => setDraft(e.target.value)}
            aria-label={`${server.name} 的配置`}
          />
          {error && <div className="setting-error">{error}</div>}
          <div className="setting-actions">
            <button className="btn accent" disabled={working} onClick={() => void save()}>
              保存
            </button>
            <button className="btn" disabled={working} onClick={() => setEditing(false)}>
              取消
            </button>
            <button
              className="icon-btn setting-delete"
              data-confirming={confirming || undefined}
              onClick={() => (confirming ? void remove() : setConfirming(true))}
              onBlur={() => setConfirming(false)}
              onPointerLeave={() => setConfirming(false)}
              title={confirming ? "确认删除服务器" : "删除服务器"}
              aria-label={confirming ? "确认删除服务器" : "删除服务器"}
            >
              <span className="swap" data-on={confirming || undefined}>
                <Icon name="trash" />
                <Icon name="check" />
              </span>
            </button>
          </div>
        </div>
      </Collapse>
    </li>
  );
}

/** Adding a server the project does not have yet. */
function NewServer({
  project,
  onChanged,
  onClose,
}: {
  project: string;
  onChanged: () => void;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [draft, setDraft] = useState(NEW_SERVER);
  const [error, setError] = useState("");
  const [working, setWorking] = useState(false);

  const save = async () => {
    if (!name.trim()) {
      setError("先给服务器起一个名字");
      return;
    }
    let config: unknown;
    try {
      config = JSON.parse(draft);
    } catch (e) {
      setError(`不是有效的 JSON：${errorText(e)}`);
      return;
    }
    setWorking(true);
    try {
      await call("mcp_save", { project, name: name.trim(), config });
      onChanged();
      onClose();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setWorking(false);
    }
  };

  return (
    <li className="setting-item" data-open>
      <div className="setting-editor">
        <input
          className="field setting-name"
          value={name}
          placeholder="服务器名称"
          autoFocus
          onChange={(e) => setName(e.target.value)}
          aria-label="服务器名称"
        />
        <textarea
          className="editor mono setting-json"
          value={draft}
          spellCheck={false}
          onChange={(e) => setDraft(e.target.value)}
          aria-label="服务器配置"
        />
        {error && <div className="setting-error">{error}</div>}
        <div className="setting-actions">
          <button className="btn accent" disabled={working} onClick={() => void save()}>
            添加
          </button>
          <button className="btn" disabled={working} onClick={onClose}>
            取消
          </button>
        </div>
      </div>
    </li>
  );
}

export function SettingsPane({ project }: { project: string }) {
  const [skills, setSkills] = useState<Skill[]>([]);
  const [mcp, setMcp] = useState<McpList | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [chosen, setChosen] = useState<Skill | null>(null);
  const [content, setContent] = useState("");
  const [reading, setReading] = useState(false);
  const [adding, setAdding] = useState(false);
  const now = useNow(true, 60_000);
  // The project's files are on the machine that runs it; that machine has to
  // be one this window can drive completely (6.11).
  const limit = fullControl();
  const remote = useApp((s) => Boolean(s.target));

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [skillList, servers] = await Promise.all([
        call<Skill[]>("skills_list", { project }),
        call<McpList>("mcp_list", { project }),
      ]);
      setSkills(skillList);
      setMcp(servers);
      setError("");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setLoading(false);
    }
  }, [project]);

  useEffect(() => {
    if (!limit.ok) {
      setLoading(false);
      return;
    }
    void load();
  }, [load, limit.ok]);

  const read = useCallback(
    async (skill: Skill) => {
      setChosen(skill);
      setReading(true);
      setContent("");
      try {
        const detail = await call<{ file: string; content: string }>("skill_read", {
          project,
          id: skill.id,
        });
        setContent(detail.content);
      } catch (e) {
        setContent(errorText(e));
      } finally {
        setReading(false);
      }
    },
    [project],
  );

  const servers = useMemo(() => mcp?.servers ?? [], [mcp]);

  if (!limit.ok) {
    return (
      <section className="settings-view">
        <EmptyState icon="settings" title="无法使用">
          {limit.reason}
        </EmptyState>
      </section>
    );
  }

  return (
    <section className="settings-view">
      <header className="settings-head">
        <h2 className="pane-title">项目设置</h2>
        <span className="settings-note" title={project}>
          {remote ? "在远程设备上生效" : "只影响这个项目"}
        </span>
        <button
          className="icon-btn"
          onClick={() => void load()}
          disabled={loading}
          title="刷新"
          aria-label="刷新"
        >
          <Icon name="refresh" spin={loading} />
        </button>
      </header>

      {limit.warning && (
        <div className="settings-warning" role="status">
          <StateIcon kind="waiting" still />
          {limit.warning}
        </div>
      )}
      {error && (
        <div className="settings-error" role="alert">
          <StateIcon kind="failed" still />
          {error}
        </div>
      )}

      <div className="settings-body">
        <div className="settings-column">
          <div className="settings-title">
            <span>技能</span>
            <span className="settings-count num">{skills.length}</span>
          </div>
          {skills.length === 0 ? (
            <div className="settings-empty">
              {loading ? "读取中" : "无技能。在 .claude/skills 中添加"}
            </div>
          ) : (
            <ul className="settings-list">
              {skills.map((skill) => (
                <li key={skill.id}>
                  <button
                    className="row setting-row-btn"
                    data-active={chosen?.id === skill.id || undefined}
                    onClick={() => void read(skill)}
                  >
                    <span className="setting-glyph">
                      <Icon name="spark" />
                    </span>
                    <span className="setting-text">
                      <span className="row-title">{skill.name}</span>
                      <span className="row-sub">{skill.description || skill.file}</span>
                    </span>
                    <span className="row-meta">{formatAgo(skill.modifiedMs, now)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="settings-column">
          <div className="settings-title">
            <span>MCP</span>
            <span className="settings-count num">{servers.length}</span>
            <button
              className="icon-btn settings-add"
              onClick={() => setAdding(true)}
              title="添加服务器"
              aria-label="添加服务器"
            >
              <Icon name="plus" />
            </button>
          </div>
          {mcp?.error && (
            <div className="settings-error" role="alert">
              <StateIcon kind="failed" still />
              {mcp.error}
            </div>
          )}
          {servers.length === 0 && !adding ? (
            <div className="settings-empty">
              {loading ? "读取中" : "无 MCP 服务器。添加后写入 .mcp.json"}
            </div>
          ) : (
            <ul className="settings-list">
              {servers.map((server) => (
                <ServerRow
                  key={server.name}
                  project={project}
                  server={server}
                  onChanged={() => void load()}
                />
              ))}
              {adding && (
                <NewServer
                  project={project}
                  onChanged={() => void load()}
                  onClose={() => setAdding(false)}
                />
              )}
            </ul>
          )}
        </div>
      </div>

      {chosen && (
        <div className="skill-detail">
          <div className="settings-title">
            <span>{chosen.name}</span>
            <span className="settings-count mono">{chosen.file}</span>
            <button
              className="icon-btn settings-add"
              onClick={() => setChosen(null)}
              title="关闭"
              aria-label="关闭"
            >
              <Icon name="close" />
            </button>
          </div>
          {reading ? (
            <div className="home-loading" role="status" aria-label="读取技能">
              <StateIcon kind="tool" />
            </div>
          ) : (
            <pre className="editor mono skill-content">{content}</pre>
          )}
        </div>
      )}
    </section>
  );
}
