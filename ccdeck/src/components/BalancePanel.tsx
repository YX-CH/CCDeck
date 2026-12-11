import { useState } from "react";
import type { FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { refreshMicu, refreshRemoteMicu } from "../lib/controller";
import { useDismiss, usePresence } from "../lib/hooks";
import { useApp } from "../lib/store";
import type { MicuLoginStart, MicuStatus } from "../lib/types";
import { Menu } from "./Controls";
import { Icon, StateIcon } from "./Icon";

/** Choices for the low-balance notice, in `currency` units. */
const ALERT_CHOICES = [0, 5, 10, 20, 50, 100];

const SYMBOL: Record<string, string> = { CNY: "¥", USD: "$" };

function money(currency: string, value: number): string {
  return `${SYMBOL[currency] ?? `${currency} `}${value.toFixed(2)}`;
}

/** Local time of a reading, as HH:mm. */
function clock(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function LoggedIn({ status }: { status: MicuStatus }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = (command: string, args?: Record<string, unknown>) => {
    setBusy(true);
    invoke(command, args)
      .then(
        () => setError(""),
        (e) => setError(errorText(e)),
      )
      .finally(() => setBusy(false));
  };
  const shownError = error || status.error;
  const low = status.alertBelow > 0 && status.quota < status.alertBelow;

  return (
    <section>
      <div className="balance-head">
        <h3 className="group-title">{status.name || "micuapi"}</h3>
        <button
          className="icon-btn remote-refresh"
          disabled={busy}
          onClick={() => run("micu_refresh")}
          title="刷新余额"
          aria-label="刷新余额"
        >
          <Icon name="refresh" spin={busy} />
        </button>
      </div>
      <div className="balance-amount" data-low={low || undefined}>
        {money(status.currency, status.quota)}
      </div>
      <div className="balance-note">
        已用 {money(status.currency, status.used)} · 请求 {status.requests}
        {status.fetchedMs > 0 && ` · ${clock(status.fetchedMs)} 更新`}
      </div>
      <Menu
        label="低余额提醒"
        title="余额低于此值时通知一次"
        value={String(status.alertBelow)}
        options={ALERT_CHOICES.map((value) => ({
          value: String(value),
          label: value === 0 ? "关闭" : money(status.currency, value),
        }))}
        onChange={(value) => run("micu_set_alert", { below: Number(value) })}
      />
      {shownError && (
        <div className="remote-error" role="alert">
          <StateIcon kind="failed" />
          <span>{shownError}</span>
        </div>
      )}
      <button
        className="btn wide"
        disabled={busy}
        onClick={() => run("micu_logout")}
        title="退出后不再读取余额"
      >
        退出登录
      </button>
    </section>
  );
}

function SignedOut({ status }: { status: MicuStatus }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [pasting, setPasting] = useState(status.tokenLogin);
  const [token, setToken] = useState("");

  const login = async () => {
    setBusy(true);
    setError("");
    try {
      const start = await invoke<MicuLoginStart>("micu_login");
      if (start.url) {
        // This platform cannot catch the redirect back to the site, so the
        // browser is opened and the access token made there is pasted below.
        await openUrl(start.url);
        setPasting(true);
      }
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!token.trim() || busy) return;
    setBusy(true);
    setError("");
    try {
      await invoke("micu_set_token", { token });
      setToken("");
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const shownError = error || status.error;
  return (
    <section>
      <h3 className="group-title">micuapi</h3>
      <button className="btn wide" disabled={busy} onClick={() => void login()}>
        {busy ? <StateIcon kind="tool" /> : <Icon name="user" />}
        GitHub登录
      </button>
      {pasting ? (
        <form className="remote-connect" onSubmit={submit}>
          <input
            className="field"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder="访问令牌"
            aria-label="访问令牌"
            title="在 micuapi 的个人设置中创建访问令牌，粘贴到这里"
            spellCheck={false}
          />
          <button className="btn" disabled={busy || !token.trim()}>
            保存
          </button>
        </form>
      ) : (
        <button className="btn ghost" onClick={() => setPasting(true)}>
          使用访问令牌
        </button>
      )}
      {shownError && (
        <div className="remote-error" role="alert">
          <StateIcon kind="failed" />
          <span>{shownError}</span>
        </div>
      )}
    </section>
  );
}

/** The balance of the device the sessions run on: read from it, not managed from here. */
function RemoteBalance({ status }: { status: MicuStatus }) {
  const [busy, setBusy] = useState(false);
  const refresh = () => {
    setBusy(true);
    void refreshRemoteMicu().finally(() => setBusy(false));
  };
  const low = status.alertBelow > 0 && status.quota < status.alertBelow;

  return (
    <section>
      <div className="balance-head">
        <h3 className="group-title">{status.name || "micuapi"}</h3>
        <button
          className="icon-btn remote-refresh"
          disabled={busy}
          onClick={refresh}
          title="刷新余额"
          aria-label="刷新余额"
        >
          <Icon name="refresh" spin={busy} />
        </button>
      </div>
      <div className="balance-amount" data-low={low || undefined}>
        {money(status.currency, status.quota)}
      </div>
      <div className="balance-note">
        已用 {money(status.currency, status.used)} · 请求 {status.requests}
        {status.fetchedMs > 0 && ` · ${clock(status.fetchedMs)} 更新`}
      </div>
      {status.error && (
        <div className="remote-error" role="alert">
          <StateIcon kind="failed" />
          <span>{status.error}</span>
        </div>
      )}
    </section>
  );
}

/**
 * The relay account's balance (UI-DESIGN §6.13): a row at the foot of the
 * sidebar and a panel to sign in, read the balance now, and set a threshold
 * below which one notice is sent.
 */
export function BalancePanel() {
  const own = useApp((s) => s.micu);
  const remote = useApp((s) => s.remoteMicu);
  // A device that runs no sessions has no account of its own: it shows the
  // balance of the device it is connected to, and nothing otherwise.
  const clientOnly = useApp((s) => s.remote?.canHost === false);
  const status = clientOnly ? (remote?.loggedIn ? remote : undefined) : own;
  const [open, setOpen] = useState(false);
  const [shown, closing] = usePresence(open ? true : undefined);
  const root = useDismiss<HTMLDivElement>(open, () => setOpen(false));

  if (!status) return null;
  const low = status.alertBelow > 0 && status.quota < status.alertBelow;
  const problem = Boolean(status.error);

  return (
    <div className="remote balance" ref={root}>
      <div className="row" data-active={open || undefined}>
        <button
          className="row-main"
          onClick={() => {
            setOpen(!open);
            void (clientOnly ? refreshRemoteMicu() : refreshMicu());
          }}
          aria-haspopup="dialog"
          aria-expanded={open}
          title={
            clientOnly
              ? "远程设备的余额"
              : status.loggedIn
                ? `${status.base} 的余额`
                : "登录 micuapi 查看余额"
          }
        >
          {problem ? (
            <StateIcon kind="failed" />
          ) : (
            <span className="row-mark" data-warn={low || undefined}>
              <Icon name="wallet" />
            </span>
          )}
          <span className="row-title">余额</span>
          <span className="row-meta" data-warn={low || undefined}>
            {status.loggedIn ? money(status.currency, status.quota) : "未登录"}
          </span>
        </button>
      </div>
      {shown && (
        <div
          className="popover remote-panel"
          role="dialog"
          aria-label="余额"
          data-side="top"
          data-align="start"
          data-closing={closing || undefined}
        >
          {clientOnly ? (
            <RemoteBalance status={status} />
          ) : status.loggedIn ? (
            <LoggedIn status={status} />
          ) : (
            <SignedOut status={status} />
          )}
        </div>
      )}
    </div>
  );
}
