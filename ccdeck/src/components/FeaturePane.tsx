import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { call, isRemote, on } from "../lib/transport";
import { getState } from "../lib/store";
import { baseName } from "../lib/format";
import { closeFeature, openFeature, refreshFeatures } from "../lib/nav";
import { useApp } from "../lib/store";
import type {
  FeatureExecData,
  FeatureExecExit,
  FeatureInfo,
  FeatureOpen,
} from "../lib/types";
import { EmptyState } from "./Controls";
import { Icon, StateIcon } from "./Icon";

/** Tokens handed to a feature page, so its interface matches the app (§3, §4.1). */
const THEME_VARS = [
  "bg",
  "surface",
  "surface-raised",
  "material",
  "label",
  "label-2",
  "label-3",
  "separator",
  "fill",
  "fill-2",
  "accent",
  "on-accent",
  "ok",
  "warn",
  "danger",
  "terminal-bg",
  "terminal-fg",
  "font-ui",
  "font-mono",
  "text-caption",
  "text-footnote",
  "text-body",
  "text-content",
  "text-headline",
  "text-title",
  "text-large",
  "text-mono",
  "text-editor",
  "weight-medium",
  "weight-strong",
  "tracking-title",
  "tracking-caption",
  "space-half",
  "space-1",
  "space-2",
  "space-3",
  "space-4",
  "space-5",
  "space-6",
  "control-h",
  "control-h-compact",
  "row-h",
  "row-h-double",
  "card-row-h",
  "toolbar-row-h",
  "icon",
  "icon-large",
  "content-w",
  "hairline",
  "stroke",
  "shake",
  "radius-s",
  "radius-m",
  "radius-l",
  "radius-full",
  "shadow-card",
  "shadow-pop",
  "blur",
  "dur-1",
  "dur-2",
  "dur-3",
  "dur-4",
  "ease-out",
  "ease-in",
  "ease-move",
  "spring",
  "spring-dur",
  "spring-soft",
  "spring-soft-dur",
  "spring-pop",
  "spring-pop-dur",
  "spring-bounce",
  "spring-bounce-dur",
  "loop-bars",
  "loop-breathe",
  "loop-spin",
  "loop-converge",
  "loop-blink",
  "stagger",
];

function themeVars(): Record<string, string> {
  const style = getComputedStyle(document.documentElement);
  const vars: Record<string, string> = {};
  for (const name of THEME_VARS) vars[name] = style.getPropertyValue(`--${name}`).trim();
  return vars;
}

function currentTheme() {
  return {
    scheme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
    vars: themeVars(),
  };
}

/** The system the page's programs run on, for choosing a shell and paths. */
function platform(): "windows" | "macos" | "linux" | "android" | "ios" {
  const agent = navigator.userAgent;
  if (/Windows/i.test(agent)) return "windows";
  if (/Android/i.test(agent)) return "android";
  if (/iPhone|iPad/i.test(agent)) return "ios";
  if (/Mac OS X|Macintosh/i.test(agent)) return "macos";
  return "linux";
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A stable name for what a page belongs to, usable as a folder name. */
function cacheKey(parts: string[]): string {
  let hash = 0x811c9dc5;
  for (const code of parts.join("|")) {
    hash ^= code.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0") + parts.length.toString(16);
}

/**
 * Registers the page for showing. On another device the page's files are
 * brought over first: they are served from here, while what the page asks for
 * still runs where the project is (UI-DESIGN §6.11).
 */
async function mountFeature(project: string, id: string): Promise<FeatureOpen> {
  if (!isRemote()) return call<FeatureOpen>("feature_open", { project, id });
  const files = await call<[string, string][]>("feature_export", { project, id });
  const key = cacheKey([getState().target?.id ?? "", project, id]);
  const dir = await invoke<string>("feature_cache_write", { key, files });
  return invoke<FeatureOpen>("feature_mount", { dir });
}

/** A feature page, served over the app's protocol and held by this frame. */
export function FeaturePane({ project, feature }: { project: string; feature: FeatureInfo }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [open, setOpen] = useState<FeatureOpen | null>(null);
  const [error, setError] = useState("");
  /** Bumping this remounts the frame, reloading the page. */
  const [generation, setGeneration] = useState(0);
  /** The reload glyph turns until the new page has had a moment to arrive. */
  const [reloading, setReloading] = useState(false);
  const reloadTimer = useRef<number | undefined>(undefined);
  const execs = useRef(new Set<string>());

  const send = (message: Record<string, unknown>) => {
    frame.current?.contentWindow?.postMessage({ __ccdeck: 1, ...message }, "*");
  };

  /** Programs this page started cannot outlive it without a reader. */
  const killExecs = () => {
    for (const execId of execs.current) {
      call("feature_exec_kill", { execId }).catch(() => {});
    }
    execs.current.clear();
  };

  useEffect(() => {
    let alive = true;
    setOpen(null);
    setError("");
    mountFeature(project, feature.id)
      .then((info) => {
        if (alive) setOpen(info);
      })
      .catch((e) => {
        if (alive) setError(errorText(e));
      });
    return () => {
      alive = false;
    };
  }, [project, feature.id]);

  // Leaving the page mid-spin leaves no timer behind.
  useEffect(() => () => window.clearTimeout(reloadTimer.current), []);

  useEffect(() => {
    if (!open) return;

    const onMessage = (event: MessageEvent) => {
      const data = event.data;
      if (!data || data.__ccdeck !== 1) return;
      if (event.source !== frame.current?.contentWindow) return;
      if (data.token !== open.token) return;
      switch (data.type) {
        case "hello":
          send({
            type: "hello",
            project: { cwd: project, name: baseName(project) },
            platform: platform(),
            theme: currentTheme(),
          });
          break;
        case "invoke":
          // On another device this runs there, as the window's own commands do.
          call(data.cmd, data.args)
            .then((value) => send({ type: "result", id: data.id, ok: true, value }))
            .catch((e) =>
              send({ type: "result", id: data.id, ok: false, error: errorText(e) }),
            );
          break;
        case "exec": {
          const execId = String(data.execId);
          execs.current.add(execId);
          call("feature_exec", {
            opts: {
              execId,
              program: data.program,
              args: data.args ?? [],
              cwd: data.cwd ?? project,
              env: data.env ?? {},
            },
          })
            .then(() => send({ type: "result", id: data.id, ok: true, value: execId }))
            .catch((e) => {
              // The bridge turns the rejected start into a stream ending in
              // exit code -1, so the page always sees one complete run.
              execs.current.delete(execId);
              send({ type: "result", id: data.id, ok: false, error: errorText(e) });
            });
          break;
        }
      }
    };
    window.addEventListener("message", onMessage);

    let offs: (() => void)[] = [];
    let stopped = false;
    void Promise.all([
      on<FeatureExecData>("feature:exec", (e) => {
        if (!execs.current.has(e.execId)) return;
        send({ type: "exec", execId: e.execId, stream: e.stream, data: e.data });
      }),
      on<FeatureExecExit>("feature:exec-exit", (e) => {
        if (!execs.current.delete(e.execId)) return;
        send({ type: "exec", execId: e.execId, exit: true, code: e.code });
      }),
    ]).then((handles) => {
      if (stopped) handles.forEach((off) => off());
      else offs = handles;
    });

    const media = matchMedia("(prefers-color-scheme: dark)");
    const onScheme = () => send({ type: "theme", theme: currentTheme() });
    media.addEventListener("change", onScheme);

    return () => {
      stopped = true;
      window.removeEventListener("message", onMessage);
      media.removeEventListener("change", onScheme);
      offs.forEach((off) => off());
      // A program this page started has nobody reading its output now.
      killExecs();
    };
  }, [open, project]);

  // The page announces itself; a page already in the cache may not, so the
  // frame is greeted again on every load.
  const handshake = () =>
    send({
      type: "hello",
      project: { cwd: project, name: baseName(project) },
            platform: platform(),
      theme: currentTheme(),
    });

  return (
    <div className="feature-view">
      <div className="feature-bar">
        <button
          className="icon-btn"
          onClick={closeFeature}
          title="全部功能"
          aria-label="全部功能"
        >
          <Icon name="back" />
        </button>
        <span className="feature-name">{feature.name}</span>
        {feature.version && <span className="feature-version">{feature.version}</span>}
        <span className="feature-bar-break" />
        <button
          className="icon-btn"
          onClick={() => {
            killExecs();
            setGeneration((n) => n + 1);
            setReloading(true);
            window.clearTimeout(reloadTimer.current);
            reloadTimer.current = window.setTimeout(() => setReloading(false), 600);
          }}
          title="重新加载"
          aria-label="重新加载"
        >
          <Icon name="refresh" spin={reloading} />
        </button>
      </div>
      {error ? (
        <div className="feature-error" role="alert">
          <StateIcon kind="failed" />
          {error}
        </div>
      ) : open ? (
        <iframe
          key={generation}
          ref={frame}
          className="feature-frame"
          src={open.url}
          title={feature.name}
          onLoad={handshake}
          sandbox="allow-scripts allow-forms allow-modals allow-popups allow-downloads allow-same-origin"
        />
      ) : (
        <div className="home-loading" role="status" aria-label="打开功能">
          <StateIcon kind="tool" />
        </div>
      )}
    </div>
  );
}

/** The features of the project, with the ones whose manifest could not be read. */
export function FeatureList({ project }: { project: string }) {
  const features = useApp((s) => s.features);
  const errors = useApp((s) => s.featureErrors);
  const loading = useApp((s) => s.featuresLoading);
  const [bases, setBases] = useState<Record<string, string>>({});

  // Icons are files inside the feature folder: opening a feature registers
  // its folder for serving, which is what gives the list a URL for them. On
  // another device the folder is not here, so the list shows the plain glyph.
  const remote = isRemote();
  useEffect(() => {
    let alive = true;
    const withIcons = remote ? [] : features.filter((feature) => feature.icon);
    void Promise.all(
      withIcons.map(async (feature) => {
        try {
          const info = await call<FeatureOpen>("feature_open", {
            project,
            id: feature.id,
          });
          return [feature.id, info.base] as const;
        } catch {
          return null;
        }
      }),
    ).then((pairs) => {
      if (!alive) return;
      const next: Record<string, string> = {};
      for (const pair of pairs) if (pair) next[pair[0]] = pair[1];
      setBases(next);
    });
    return () => {
      alive = false;
    };
  }, [features, project]);

  return (
    <section className="feature-list-view">
      <header className="feature-list-head">
        <h2 className="pane-title">功能</h2>
        <button
          className="icon-btn"
          onClick={() => void refreshFeatures()}
          disabled={loading}
          title="重新扫描"
          aria-label="重新扫描"
        >
          <Icon name="refresh" spin={loading} />
        </button>
      </header>
      {features.length === 0 ? (
        loading ? (
          <div className="home-loading" role="status" aria-label="扫描功能">
            <StateIcon kind="tool" />
          </div>
        ) : (
          <EmptyState icon="blocks" title="无功能插件" />
        )
      ) : (
        <ul className="feature-list">
          {features.map((feature) => (
            <li key={feature.id} className="row feature-row">
              <button
                className="row-main feature-main"
                onClick={() => openFeature(feature.id)}
              >
                <span className="feature-icon">
                  {feature.icon && bases[feature.id] ? (
                    <img src={`${bases[feature.id]}${feature.icon}`} alt="" />
                  ) : (
                    <Icon name="blocks" large />
                  )}
                </span>
                <span className="feature-text">
                  <span className="row-title">{feature.name}</span>
                  {feature.description && <span className="row-sub">{feature.description}</span>}
                </span>
                {feature.version && <span className="feature-version">{feature.version}</span>}
                <span className="row-mark">
                  <Icon name="chevron" />
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {errors.length > 0 && (
        <ul className="feature-errors" aria-label="无法读取的功能">
          {errors.map((error) => (
            <li key={error} className="note-error">
              <StateIcon kind="failed" still />
              {error}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
