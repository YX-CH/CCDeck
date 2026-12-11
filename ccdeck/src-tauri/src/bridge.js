/*
 * CCDeck feature bridge. Injected into every HTML page served to a feature.
 *
 * The page talks to the app window that holds it through structured
 * messages; the app only accepts messages whose source is this frame and
 * whose token is the one in its URL. The page gets:
 *
 *   ccdeck.ready            Promise, resolved once the app has introduced itself
 *   ccdeck.project          { cwd, name }
 *   ccdeck.platform         "windows" | "macos" | "linux" | "android" | "ios"
 *   ccdeck.theme            { scheme, vars }
 *   ccdeck.invoke(cmd,args) any command the app window itself can invoke
 *   ccdeck.exec(opts)       run a program, stream its output
 *   ccdeck.fs.read/write/list
 *   ccdeck.open(path)       open with the system handler
 *
 * Protocol (parent <-> frame):
 *   frame  { type:"hello" }                       after load
 *   parent { type:"hello", project, platform, theme }
 *   frame  { type:"invoke", id, cmd, args }
 *   frame  { type:"exec", id, execId, program, args, cwd, env }
 *   parent { type:"result", id, ok, value|error }
 *   parent { type:"theme", theme }
 *   parent { type:"exec", execId, stream, data }
 *   parent { type:"exec", execId, exit:true, code }
 */
(() => {
  "use strict";
  const token = window.__CCDECK_TOKEN__;
  const parent = window.parent;
  if (!token || parent === window) return;

  let readyResolve;
  const ready = new Promise((resolve) => {
    readyResolve = resolve;
  });
  const state = {
    ready: false,
    project: null,
    platform: null,
    theme: { scheme: "light", vars: {} },
    pending: new Map(),
  };
  let nextId = 0;
  const execs = new Map();

  function send(message) {
    parent.postMessage(Object.assign({ __ccdeck: 1, token }, message), "*");
  }

  function request(type, payload) {
    const run = () => {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        state.pending.set(id, { resolve, reject });
        send(Object.assign({ type, id }, payload));
      });
    };
    return state.ready ? run() : ready.then(run);
  }

  function applyTheme(theme) {
    if (!theme || typeof theme !== "object") return;
    state.theme = { scheme: theme.scheme || "light", vars: theme.vars || {} };
    const root = document.documentElement;
    root.dataset.ccdeckScheme = state.theme.scheme;
    for (const [name, value] of Object.entries(state.theme.vars)) {
      root.style.setProperty(`--${name}`, value);
    }
  }

  window.addEventListener("message", (event) => {
    if (event.source !== parent) return;
    const message = event.data;
    if (!message || message.__ccdeck !== 1) return;
    switch (message.type) {
      case "hello":
        state.ready = true;
        state.project = message.project || null;
        state.platform = message.platform || null;
        applyTheme(message.theme);
        readyResolve();
        break;
      case "theme":
        applyTheme(message.theme);
        break;
      case "result": {
        const entry = state.pending.get(message.id);
        if (!entry) return;
        state.pending.delete(message.id);
        if (message.ok) entry.resolve(message.value);
        else entry.reject(new Error(message.error || "调用失败"));
        break;
      }
      case "exec": {
        const handle = execs.get(message.execId);
        if (!handle) return;
        if (message.exit) {
          handle.exit.forEach((fn) => fn({ code: message.code }));
          execs.delete(message.execId);
        } else {
          handle.data.forEach((fn) => fn({ stream: message.stream, data: message.data }));
        }
        break;
      }
    }
  });

  function invoke(cmd, args) {
    return request("invoke", { cmd, args: args || {} });
  }

  /** Absolute paths and URLs pass through; relative paths are resolved in the project folder. */
  function resolvePath(path) {
    if (typeof path !== "string" || path === "") throw new Error("路径为空");
    if (/^(?:[a-zA-Z]:[\\/]|\\\\|\/)/.test(path)) return path;
    // A scheme of two letters or more, so a drive letter is not taken for one.
    if (/^[a-zA-Z][a-zA-Z0-9+.-]+:/.test(path)) return path;
    const cwd = state.project && state.project.cwd;
    if (!cwd) throw new Error("项目路径未知");
    return `${cwd.replace(/[\\/]$/, "")}/${path}`;
  }

  const fsApi = {
    read: (path) => invoke("feature_read_text", { path: resolvePath(path) }),
    write: (path, content) => invoke("feature_write_text", { path: resolvePath(path), content }),
    list: (path) => invoke("feature_list_dir", { path: resolvePath(path) }),
  };

  function exec(opts) {
    const id =
      typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}`;
    const handle = {
      id,
      data: new Set(),
      exit: new Set(),
      onData(fn) {
        handle.data.add(fn);
        return () => handle.data.delete(fn);
      },
      onExit(fn) {
        handle.exit.add(fn);
        return () => handle.exit.delete(fn);
      },
      kill() {
        return invoke("feature_exec_kill", { execId: id });
      },
    };
    execs.set(id, handle);
    request("exec", {
      execId: id,
      program: opts.program,
      args: opts.args || [],
      cwd: opts.cwd ? resolvePath(opts.cwd) : state.project && state.project.cwd,
      env: opts.env || {},
    }).catch((error) => {
      const text = `${error && error.message ? error.message : String(error)}\n`;
      handle.data.forEach((fn) => fn({ stream: "stderr", data: text }));
      handle.exit.forEach((fn) => fn({ code: -1 }));
      execs.delete(id);
    });
    return handle;
  }

  window.ccdeck = {
    ready,
    get project() {
      return state.project;
    },
    get platform() {
      return state.platform;
    },
    get theme() {
      return state.theme;
    },
    invoke,
    exec,
    fs: fsApi,
    open: (path) => invoke("feature_open_path", { path: resolvePath(path) }),
  };

  send({ type: "hello" });
})();
