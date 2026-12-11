import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { disable, enable, isEnabled } from "@tauri-apps/plugin-autostart";
import { open as pickFile } from "@tauri-apps/plugin-dialog";
import { anyRunning } from "../lib/controller";
import { useDismiss, usePresence } from "../lib/hooks";
import { checkUpdate, installUpdate, setAutoUpdate, useUpdate } from "../lib/update";
import { Icon, StateIcon } from "./Icon";

/** What program this device would start, and whether it answers. */
interface ProgramProbe {
  /** The path set by the user; empty when the program is looked for. */
  configured: string;
  path: string | null;
  version: string | null;
  error: string | null;
}

/** The programs whose place can be set. */
type Program = "claude" | "git";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function AutostartSwitch() {
  const [on, setOn] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    isEnabled().then(setOn, (e) => setError(String(e)));
  }, []);

  const change = async (next: boolean) => {
    try {
      await (next ? enable() : disable());
      // Read back rather than assume: the system setting is the source of truth.
      setOn(await isEnabled());
      setError("");
    } catch (e) {
      setError(String(e));
    }
  };

  return (
    <label className="switch-row" title={error || "登录系统后启动，窗口最小化"}>
      <span>开机自启</span>
      {error && <StateIcon kind="failed" />}
      <input
        type="checkbox"
        role="switch"
        className="switch"
        checked={on}
        onChange={(e) => void change(e.target.checked)}
      />
    </label>
  );
}

/**
 * Where one program is: a path typed or picked, or left empty to be looked
 * for, and under it what was found and its version.
 */
function ProgramPath({
  name,
  probe,
  loadError,
  onProbe,
}: {
  name: Program;
  probe: ProgramProbe | null;
  /** Why the program could not be looked for at all. */
  loadError: string;
  onProbe: (probe: ProgramProbe) => void;
}) {
  const [draft, setDraft] = useState(probe?.configured ?? "");
  const [error, setError] = useState("");
  const [working, setWorking] = useState(false);
  const configured = probe?.configured;

  useEffect(() => {
    if (configured !== undefined) setDraft(configured);
  }, [configured]);

  /** Saves the path; an empty one goes back to looking for the program. */
  const apply = async (path: string) => {
    setWorking(true);
    try {
      const found = await invoke<ProgramProbe>(`settings_set_${name}_path`, { path });
      onProbe(found);
      setDraft(found.configured);
      setError("");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setWorking(false);
    }
  };

  const commit = () => {
    if (!working && draft.trim() !== (configured ?? "")) void apply(draft);
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    commit();
  };

  const choose = async () => {
    try {
      const file = await pickFile({ title: `选择 ${name}`, multiple: false });
      if (typeof file === "string") {
        setDraft(file);
        await apply(file);
      }
    } catch (e) {
      setError(errorText(e));
    }
  };

  const problem = error || loadError || probe?.error || "";

  return (
    <section>
      <h3 className="group-title">{name} 路径</h3>
      <form className="remote-connect" onSubmit={submit}>
        <input
          className="field"
          value={draft}
          placeholder="可执行文件路径"
          spellCheck={false}
          aria-label={`${name} 路径`}
          aria-invalid={error ? true : undefined}
          onChange={(e) => {
            setDraft(e.target.value);
            setError("");
          }}
          onBlur={commit}
        />
        <button
          type="button"
          className="icon-btn"
          onClick={() => void choose()}
          disabled={working}
          title="选择文件"
          aria-label="选择文件"
        >
          <Icon name="folder" />
        </button>
      </form>
      {problem ? (
        <div className="remote-error" role="alert">
          <StateIcon kind="failed" still />
          {problem}
        </div>
      ) : working || !probe ? (
        <div className="global-status" role="status" aria-label={`检测 ${name}`}>
          <StateIcon kind="tool" />
        </div>
      ) : (
        <div className="global-status" title={probe.path ?? undefined}>
          <StateIcon kind="done" still />
          <span>
            {probe.version} · {probe.configured ? "已指定" : "自动查找"} · {probe.path}
          </span>
        </div>
      )}
    </section>
  );
}

/** Updates: whether they are looked for, what was found, and getting it. */
function UpdateSection() {
  const update = useUpdate();
  const { info, progress } = update;
  const available = info?.available === true;
  // Installing closes the app, and with it the sessions it runs.
  const [confirming, setConfirming] = useState(false);

  const percent =
    progress && progress.total > 0
      ? `${Math.min(100, Math.floor((progress.received / progress.total) * 100))}%`
      : "";

  const install = () => {
    if (info?.canInstall && anyRunning() && !confirming) {
      setConfirming(true);
      return;
    }
    setConfirming(false);
    void installUpdate();
  };

  return (
    <section>
      <h3 className="group-title">更新</h3>
      <label className="switch-row" title="启动时和运行期间每 6 小时检查一次">
        <span>自动检查更新</span>
        <input
          type="checkbox"
          role="switch"
          className="switch"
          checked={update.auto}
          onChange={(e) => void setAutoUpdate(e.target.checked)}
        />
      </label>
      <div className="remote-request">
        {progress || update.checking ? (
          <StateIcon kind="tool" label={progress ? "下载中" : "检查中"} />
        ) : available ? (
          <span className="row-mark" data-on>
            <Icon name="download" />
          </span>
        ) : info ? (
          <StateIcon kind="done" still />
        ) : null}
        <span className="row-title num" title={available ? info?.notes || undefined : undefined}>
          {progress
            ? `下载 ${percent}`
            : available
              ? `${info?.current} → ${info?.latest}`
              : info
                ? `${info.current} 已是最新`
                : update.current}
        </span>
        {available ? (
          <button
            className="btn accent"
            disabled={Boolean(progress)}
            onClick={install}
            onBlur={() => setConfirming(false)}
            onPointerLeave={() => setConfirming(false)}
            title={
              info?.canInstall
                ? "下载并安装，应用随后重新打开"
                : "在浏览器中下载安装包"
            }
          >
            {confirming ? "确认更新" : info?.canInstall ? "更新" : "下载"}
          </button>
        ) : (
          <button className="btn" disabled={update.checking} onClick={() => void checkUpdate(true)}>
            检查更新
          </button>
        )}
      </div>
      {update.error && (
        <div className="remote-error" role="alert">
          <StateIcon kind="failed" still />
          {update.error}
        </div>
      )}
    </section>
  );
}

/**
 * The settings of this device as a whole (UI-DESIGN §6.19): a row at the foot
 * of the project home, and a panel with launch at login, where `claude` and
 * `git` are, and updates. The row itself says which `claude` was found, or
 * that none was, and when a newer version of the app is out.
 *
 * A device that runs no sessions (`host` false) has only the updates.
 */
export function GlobalSettings({ host }: { host: boolean }) {
  const [open, setOpen] = useState(false);
  const [shown, closing] = usePresence(open ? true : undefined);
  const root = useDismiss<HTMLDivElement>(open, () => setOpen(false));
  const [probes, setProbes] = useState<Partial<Record<Program, ProgramProbe>>>({});
  const [errors, setErrors] = useState<Partial<Record<Program, string>>>({});

  const update = useUpdate();
  const newer = update.info?.available === true;

  useEffect(() => {
    if (!host) return;
    for (const name of ["claude", "git"] as const) {
      invoke<ProgramProbe>(`${name}_probe`).then(
        (found) => setProbes((p) => ({ ...p, [name]: found })),
        (e) => setErrors((x) => ({ ...x, [name]: errorText(e) })),
      );
    }
  }, [host]);

  const claude = probes.claude;

  return (
    <div className="remote" ref={root}>
      <div className="row" data-active={open || undefined}>
        <button
          className="row-main"
          onClick={() => setOpen(!open)}
          aria-haspopup="dialog"
          aria-expanded={open}
          title={claude?.error ?? (newer ? "有新版本" : (claude?.path ?? "全局设置"))}
        >
          {claude?.error ? (
            <StateIcon kind="failed" />
          ) : (
            <span className="row-mark" data-on={newer || undefined}>
              <Icon name={newer ? "download" : "settings"} />
            </span>
          )}
          <span className="row-title">全局设置</span>
          {claude?.error ? (
            <span className="row-meta" data-warn>
              {claude.path ? "claude 不可用" : "未找到 claude"}
            </span>
          ) : newer ? (
            <span className="row-meta">可更新 {update.info?.latest}</span>
          ) : claude?.version ? (
            <span className="row-meta">claude {claude.version}</span>
          ) : (
            !host && <span className="row-meta">{update.current}</span>
          )}
        </button>
      </div>
      {shown && (
        <div
          className="popover remote-panel"
          role="dialog"
          aria-label="全局设置"
          data-side="top"
          data-align="start"
          data-closing={closing || undefined}
        >
          {host && (
            <>
              <section>
                <AutostartSwitch />
              </section>
              {(["claude", "git"] as const).map((name) => (
                <ProgramPath
                  key={name}
                  name={name}
                  probe={probes[name] ?? null}
                  loadError={errors[name] ?? ""}
                  onProbe={(found) => setProbes((p) => ({ ...p, [name]: found }))}
                />
              ))}
            </>
          )}
          <UpdateSection />
        </div>
      )}
    </div>
  );
}
