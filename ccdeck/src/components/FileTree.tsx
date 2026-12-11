import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { putInput } from "../lib/drafts";
import { fileMention, fileOps, parentOf, reshapingCalls } from "../lib/fileOps";
import { readOpenFolders, writeOpenFolders } from "../lib/sidebar";
import { call } from "../lib/transport";
import type { Conv } from "../lib/types";
import { ContextMenu, type ContextItem } from "./Controls";
import { Icon, StateIcon } from "./Icon";

interface Entry {
  name: string;
  /** Relative to the project, `/`-separated. */
  path: string;
  dir: boolean;
}

type Listing = Entry[] | "loading" | "missing";

/**
 * The project's folders and files (UI-DESIGN §6.1). Folders open on demand
 * and stay open across restarts; a double-click puts a reference to the file
 * in the message being written. Folders on screen are read again after
 * Claude changes the project's files; the tree does not follow or mark what
 * Claude is working on.
 */
export function FileTree({
  cwd,
  conv,
  reload,
}: {
  cwd: string;
  conv?: Conv;
  /** Changes when the user asks for the tree to be read again. */
  reload: number;
}) {
  const [listings, setListings] = useState<Map<string, Listing>>(() => new Map());
  const [open, setOpen] = useState<Set<string>>(() => readOpenFolders(cwd));
  const [selected, setSelected] = useState<string | null>(null);
  /** The row a context menu was opened on, where it is, and what went wrong last. */
  const [menu, setMenu] = useState<{ x: number; y: number; entry: Entry } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const errorTimer = useRef<number | undefined>(undefined);

  const fail = (message: unknown) => {
    setError(errorText(message));
    window.clearTimeout(errorTimer.current);
    errorTimer.current = window.setTimeout(() => setError(null), 4000);
  };

  useEffect(() => () => window.clearTimeout(errorTimer.current), []);

  /** Runs a file action where the project is, saying so if it cannot. */
  const run = (cmd: string, entry: Entry) => {
    call(cmd, { root: cwd, rel: entry.path }).catch(fail);
  };

  const copyPath = (entry: Entry) => {
    navigator.clipboard.writeText(entry.path).catch(fail);
  };
  const mounted = useRef(true);
  useEffect(() => {
    // Set again on every mount: a development remount runs the cleanup first.
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const setListing = (rel: string, listing: Listing) =>
    setListings((prev) => {
      const next = new Map(prev);
      next.set(rel, listing);
      return next;
    });

  const load = useCallback(
    async (rel: string, quiet = false) => {
      if (!quiet) {
        setListings((prev) => {
          if (prev.has(rel)) return prev;
          const next = new Map(prev);
          next.set(rel, "loading");
          return next;
        });
      }
      try {
        const entries = await call<Entry[]>("files_list", { root: cwd, rel });
        if (mounted.current) setListing(rel, entries);
        return true;
      } catch {
        if (mounted.current) setListing(rel, "missing");
        return false;
      }
    },
    [cwd],
  );

  // The top level and every folder left open last time. Folders that are gone
  // are forgotten.
  useEffect(() => {
    void load("");
    const remembered = [...readOpenFolders(cwd)];
    void Promise.all(remembered.map((rel) => load(rel))).then((found) => {
      const gone = remembered.filter((_, i) => !found[i]);
      if (gone.length === 0 || !mounted.current) return;
      setOpen((prev) => {
        const next = new Set(prev);
        gone.forEach((rel) => next.delete(rel));
        return next;
      });
    });
  }, [cwd, load]);

  useEffect(() => writeOpenFolders(cwd, open), [cwd, open]);

  const toggle = (rel: string) => {
    const opening = !open.has(rel);
    setOpen((prev) => {
      const next = new Set(prev);
      if (opening) next.add(rel);
      else next.delete(rel);
      return next;
    });
    // A folder read before shows what it had while it is read again.
    if (opening) void load(rel, Array.isArray(listings.get(rel)));
  };

  /** Re-reads the folders on screen, keeping what is shown until each answers. */
  const refresh = useCallback(
    (only?: string[]) => {
      const folders = only ?? ["", ...open];
      folders.forEach((rel) => void load(rel, true));
    },
    [load, open],
  );

  useEffect(() => {
    if (reload > 0) refresh();
    // Only a new request re-reads; the folders open at that moment are read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reload]);

  // ------------------------------------------------ keeping up with Claude's changes

  const blocks = conv?.blocks;
  const ops = useMemo(() => (blocks ? fileOps(blocks, cwd) : []), [blocks, cwd]);
  const reshaping = useMemo(() => (blocks ? reshapingCalls(blocks) : []), [blocks]);
  /** Calls whose effect on the tree has been taken in, for the conversation shown. */
  const seen = useRef<{ conv?: string; ids: Set<string> } | null>(null);

  useEffect(() => {
    const writes = ops.filter((op) => op.kind === "write" && op.done);
    const before = seen.current;
    if (!before || before.conv !== conv?.key) {
      // What happened before this tree was on screen is already on disk.
      seen.current = { conv: conv?.key, ids: new Set([...writes.map((op) => op.id), ...reshaping]) };
      return;
    }
    const changed = new Set<string>();
    for (const op of writes) {
      if (before.ids.has(op.id)) continue;
      before.ids.add(op.id);
      changed.add(parentOf(op.path));
    }
    const reshaped = reshaping.some((id) => !before.ids.has(id));
    reshaping.forEach((id) => before.ids.add(id));
    // A new file appears in its folder; a command may have changed any of them.
    if (reshaped) refresh();
    else if (changed.size > 0) refresh([...changed]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ops, reshaping, conv?.key]);

  // ------------------------------------------------ rendering

  const mention = (path: string) => {
    if (!conv) return;
    putInput(conv.sessionId, fileMention(path), "insert");
  };

  const level = (rel: string, depth: number) => {
    const listing = listings.get(rel);
    if (!Array.isArray(listing)) return null;
    if (listing.length === 0 && depth > 0) return null;
    return (
      <ul role={depth === 0 ? "tree" : "group"} aria-label={depth === 0 ? "文件" : undefined}>
        {listing.map((entry) => row(entry, depth))}
      </ul>
    );
  };

  const row = (entry: Entry, depth: number) => {
    const isOpen = entry.dir && open.has(entry.path);
    return (
      <li
        key={entry.path}
        role="treeitem"
        aria-level={depth + 1}
        aria-expanded={entry.dir ? isOpen : undefined}
        aria-selected={selected === entry.path}
      >
        <div
          className="row file-row"
          data-path={entry.path}
          onContextMenu={(e) => {
            e.preventDefault();
            setSelected(entry.path);
            setMenu({ x: e.clientX, y: e.clientY, entry });
          }}
          data-active={selected === entry.path || undefined}
          style={{ "--depth": depth } as CSSProperties}
        >
          <button
            className="row-main"
            aria-label={entry.name}
            title={entry.dir || !conv ? entry.path : `${entry.path}\n双击引用`}
            onClick={() => {
              setSelected(entry.path);
              if (entry.dir) toggle(entry.path);
            }}
            onDoubleClick={() => {
              if (!entry.dir) mention(entry.path);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !entry.dir) {
                e.preventDefault();
                mention(entry.path);
              }
            }}
          >
            <span className="row-chevron" data-open={isOpen || undefined} data-hidden={!entry.dir || undefined}>
              <Icon name="chevron" />
            </span>
            <span className="file-glyph">
              <Icon name={entry.dir ? "folder" : "file"} />
            </span>
            <span className="row-title">{entry.name}</span>
          </button>
          {!entry.dir && conv && (
            <button
              className="icon-btn row-action"
              onClick={() => mention(entry.path)}
              title="引用文件"
              aria-label="引用文件"
            >
              <Icon name="at" />
            </button>
          )}
        </div>
        {isOpen && level(entry.path, depth + 1)}
      </li>
    );
  };

  const root = listings.get("");
  const menuItems: ContextItem[] = menu
    ? [
        {
          label: menu.entry.dir ? "打开文件夹" : "打开",
          icon: "external",
          onSelect: () => run("files_open", menu.entry),
        },
        {
          label: "打开所在位置",
          icon: "folder",
          onSelect: () => run("files_reveal", menu.entry),
        },
        {
          label: "复制路径",
          icon: "copy",
          onSelect: () => copyPath(menu.entry),
        },
      ]
    : [];
  return (
    <div className="file-tree">
      {root === undefined || root === "loading" ? (
        <div className="rail-loading" role="status">
          <StateIcon kind="tool" label="读取文件" />
        </div>
      ) : root === "missing" ? (
        <div className="rail-empty">无法读取项目目录</div>
      ) : root.length === 0 ? (
        <div className="rail-empty">无文件</div>
      ) : (
        level("", 0)
      )}
      {error && (
        <div className="file-error" role="alert">
          <StateIcon kind="failed" still />
          {error}
        </div>
      )}
      {menu && (
        <ContextMenu x={menu.x} y={menu.y} items={menuItems} onClose={() => setMenu(null)} />
      )}
    </div>
  );
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
