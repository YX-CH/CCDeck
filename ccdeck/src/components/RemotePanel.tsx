import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  anyRunning,
  connectRemote,
  disconnectRemote,
  refreshRemote,
  setRemotePanel,
} from "../lib/controller";
import { useDismiss, usePresence } from "../lib/hooks";
import { useApp } from "../lib/store";
import type { Device, PeerStatus, RemoteStatus } from "../lib/types";
import { Icon, StateIcon } from "./Icon";

/** How long the copy button shows its confirmation (UI-DESIGN §4.3). */
const COPIED_MS = 1200;
/** How often the panel re-reads the status while open: pairing ends by itself. */
const STATUS_POLL_MS = 5000;
/** Characters of a device code shown at each end. */
const CODE_EDGE = 6;

const PATH_LABEL = { direct: "直连", relay: "中继" } as const;

function shortCode(id: string): string {
  return `${id.slice(0, CODE_EDGE)}…${id.slice(-CODE_EDGE)}`;
}

function pathLabel(peer: PeerStatus | null | undefined): string {
  if (!peer?.connected || !peer.path) return "";
  const label = PATH_LABEL[peer.path];
  return peer.rttMs ? `${label} ${peer.rttMs}ms` : label;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function CopyCode({ id, label = "复制设备代码" }: { id: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);

  return (
    <div className="row">
      <button
        className="row-main"
        onClick={() => void navigator.clipboard.writeText(id).then(() => setCopied(true))}
        title={label}
      >
        <span className="row-title remote-code">
          {id.length > CODE_EDGE * 3 ? shortCode(id) : id}
        </span>
        <span className="swap row-mark" data-on={copied || undefined}>
          <Icon name="copy" />
          <Icon name="check" />
        </span>
      </button>
    </div>
  );
}

/** A removal that asks once more in place (UI-DESIGN §6.8). */
function RemoveButton({ label, onRemove }: { label: string; onRemove: () => void }) {
  const [confirming, setConfirming] = useState(false);
  return (
    <button
      className="icon-btn row-action"
      data-confirming={confirming || undefined}
      onClick={() => (confirming ? onRemove() : setConfirming(true))}
      onBlur={() => setConfirming(false)}
      onPointerLeave={() => setConfirming(false)}
      title={confirming ? `确认${label}` : label}
      aria-label={confirming ? `确认${label}` : label}
    >
      <span className="swap" data-on={confirming || undefined}>
        <Icon name="trash" />
        <Icon name="check" />
      </span>
    </button>
  );
}

/**
 * The GitHub account: devices signed in to the same one find each other
 * without device codes being copied around.
 */
function AccountSection({ status }: { status: RemoteStatus }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const run = (command: string) => {
    setBusy(true);
    invoke(command)
      .then(
        () => setError(""),
        (e) => setError(errorText(e)),
      )
      .finally(() => setBusy(false));
  };
  const shownError = error || status.accountError;

  return (
    <section>
      <h3 className="group-title">账号</h3>
      {status.account ? (
        <div className="row">
          <div className="row-main remote-device">
            <span className="row-mark" data-on>
              <Icon name="user" />
            </span>
            <span className="row-title">{status.account}</span>
          </div>
          <RemoveButton label="退出账号" onRemove={() => run("remote_logout")} />
        </div>
      ) : status.login ? (
        <>
          <CopyCode id={status.login.userCode} label="复制登录代码" />
          <div className="remote-request">
            <StateIcon kind="waiting" />
            <span className="row-title" />
            <button
              className="btn accent"
              onClick={() => void openUrl(status.login?.verificationUri ?? "")}
              title="在浏览器中输入登录代码"
            >
              打开GitHub
            </button>
            <button className="btn" onClick={() => run("remote_login_cancel")}>
              取消
            </button>
          </div>
        </>
      ) : (
        <button
          className="btn wide"
          disabled={busy}
          onClick={() => run("remote_login")}
          title="登录同一账号的设备会出现在“连接到”中"
        >
          {busy && <StateIcon kind="tool" />}
          GitHub登录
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

/** This device as a host: who may connect to it. */
function HostSection({ status }: { status: RemoteStatus }) {
  const [error, setError] = useState("");
  const run = (command: string, args?: Record<string, unknown>) =>
    invoke(command, args).then(
      () => setError(""),
      (e) => setError(errorText(e)),
    );

  return (
    <section>
      <h3 className="group-title">本机</h3>
      <label className="switch-row" title="已配对的设备可以连接本机并运行会话">
        <span>允许连接</span>
        {error && <StateIcon kind="failed" />}
        <input
          type="checkbox"
          role="switch"
          className="switch"
          checked={status.enabled}
          onChange={(e) => void run("remote_set_enabled", { enabled: e.target.checked })}
        />
      </label>
      {status.enabled && (
        <>
          {status.firewallBlocked && (
            <div className="remote-request">
              <StateIcon kind="failed" />
              <span className="row-title" title="系统防火墙拦截了同一网络内的直连。放行后重新连接">
                防火墙拦截直连
              </span>
              <button className="btn accent" onClick={() => void run("remote_open_firewall")}>
                放行
              </button>
            </div>
          )}
          <CopyCode id={status.id} />
          {status.requests.map((device) => (
            <div className="remote-request" key={device.id}>
              <StateIcon kind="approval" />
              <span className="row-title" title={device.id}>
                {device.name}
              </span>
              <button
                className="btn accent"
                onClick={() => void run("remote_answer", { id: device.id, allow: true })}
              >
                允许
              </button>
              <button
                className="btn"
                onClick={() => void run("remote_answer", { id: device.id, allow: false })}
              >
                拒绝
              </button>
            </div>
          ))}
          {status.devices.map((device) => (
            <div className="row" key={device.id}>
              <div className="row-main remote-device" title={device.id}>
                <span className="row-mark" data-on={device.connected || undefined}>
                  <Icon name="devices" />
                </span>
                <span className="row-title">{device.name}</span>
                <span className="row-meta">{pathLabel(device)}</span>
              </div>
              <RemoveButton
                label="移除设备"
                onRemove={() => void run("remote_forget", { id: device.id })}
              />
            </div>
          ))}
          <button
            className="btn wide"
            onClick={() => void run("remote_set_pairing", { open: !status.pairing })}
            title={status.pairing ? undefined : "在另一台设备上输入本机的设备代码"}
          >
            {status.pairing && <StateIcon kind="waiting" />}
            {status.pairing ? "结束配对" : "配对设备"}
          </button>
        </>
      )}
    </section>
  );
}

/** Other devices this one can show the sessions of. */
function ConnectSection({ status, onConnected }: { status: RemoteStatus; onConnected: () => void }) {
  const dropped = useApp((s) => s.remoteError);
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  // Connecting ends the turns running here, so it asks once more first.
  const [confirming, setConfirming] = useState<string>();
  const busy = Boolean(status.connecting);

  const connect = async (id: string) => {
    if (!id.trim() || busy) return;
    if (anyRunning() && confirming !== id) {
      setConfirming(id);
      return;
    }
    setConfirming(undefined);
    setError("");
    try {
      await connectRemote(id);
      onConnected();
    } catch (e) {
      setError(errorText(e));
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void connect(code);
  };

  const shownError = error || dropped;
  // Devices connected to before, then the account's other devices.
  const saved = new Set(status.hosts.map((h) => h.id));
  const hosts: Device[] = [
    ...status.hosts,
    ...status.accountDevices.filter((d) => !saved.has(d.id)),
  ];
  return (
    <section>
      <h3 className="group-title">连接到</h3>
      {hosts.map((host) => (
        <div className="row" key={host.id}>
          <button
            className="row-main"
            disabled={busy}
            onClick={() => void connect(host.id)}
            title={confirming === host.id ? "将结束生成中的会话" : host.id}
          >
            <span className="row-mark">
              <Icon name="devices" />
            </span>
            <span className="row-title">{host.name}</span>
            {status.connecting === host.id && <StateIcon kind="tool" />}
            {confirming === host.id && <span className="row-meta">确认连接</span>}
          </button>
          {saved.has(host.id) && (
            <RemoveButton
              label="移除设备"
              onRemove={() => void invoke("remote_forget_host", { id: host.id })}
            />
          )}
        </div>
      ))}
      <form className="remote-connect" onSubmit={submit}>
        <input
          className="field remote-code"
          value={code}
          onChange={(e) => {
            setCode(e.target.value);
            setConfirming(undefined);
          }}
          placeholder="设备代码"
          aria-label="设备代码"
          aria-invalid={Boolean(error) || undefined}
          spellCheck={false}
        />
        <button
          className="btn"
          disabled={busy || !code.trim()}
          title={confirming === code ? "将结束生成中的会话" : undefined}
        >
          {busy && !hosts.some((h) => h.id === status.connecting) && (
            <StateIcon kind="tool" />
          )}
          {confirming === code ? "确认连接" : "连接"}
        </button>
      </form>
      {shownError && (
        <div className="remote-error" role="alert">
          <StateIcon kind="failed" />
          <span>{shownError}</span>
        </div>
      )}
    </section>
  );
}

/** The remote device whose sessions the window is showing. */
function TargetSection({ target, status }: { target: Device; status: RemoteStatus }) {
  const online = status.host?.connected === true;
  return (
    <section>
      <h3 className="group-title">已连接到</h3>
      <div className="row-main remote-device" title={target.id}>
        {online ? (
          <span className="row-mark" data-on>
            <Icon name="devices" />
          </span>
        ) : (
          <StateIcon kind="disconnected" />
        )}
        <span className="row-title">{target.name}</span>
        <span className="row-meta">{online ? pathLabel(status.host) : "恢复中"}</span>
      </div>
      {online && status.host?.path === "relay" && (
        <div className="remote-hint">经中继转发。网络隔离或 NAT 不允许直连时只能如此</div>
      )}
      <button className="btn wide" onClick={() => void disconnectRemote()}>
        断开
      </button>
    </section>
  );
}

/**
 * Remote connections (UI-DESIGN §6.11): a row at the foot of the sidebar that
 * shows where the sessions on screen run, and a panel to pair devices and to
 * connect to one.
 */
export function RemotePanel() {
  const status = useApp((s) => s.remote);
  const target = useApp((s) => s.target);
  const open = useApp((s) => s.remotePanel === true);
  const setOpen = setRemotePanel;
  const [shown, closing] = usePresence(open ? true : undefined);
  const root = useDismiss<HTMLDivElement>(open, () => setOpen(false));

  useEffect(() => {
    if (!open) return;
    void refreshRemote();
    // Devices that signed in elsewhere since the list was last read.
    void invoke("remote_sync");
    const timer = setInterval(() => void refreshRemote(), STATUS_POLL_MS);
    return () => clearInterval(timer);
  }, [open]);

  if (!status) return null;
  const online = status.host?.connected === true;
  const asking = status.requests.length > 0;
  const connected = status.devices.filter((d) => d.connected).length;

  return (
    <div className="remote" ref={root}>
      <div className="row" data-active={open || undefined}>
        <button
          className="row-main"
          onClick={() => setOpen(!open)}
          aria-haspopup="dialog"
          aria-expanded={open}
          title={target ? `会话运行在${target.name}` : "远程连接"}
        >
          {target && !online ? (
            <StateIcon kind="disconnected" />
          ) : asking ? (
            <StateIcon kind="approval" />
          ) : (
            <span className="row-mark" data-on={target !== undefined || connected > 0 || undefined}>
              <Icon name="devices" />
            </span>
          )}
          <span className="row-title">{target ? target.name : "远程"}</span>
          <span className="row-meta">
            {target ? (online ? pathLabel(status.host) : "恢复中") : connected > 0 ? connected : ""}
          </span>
        </button>
      </div>
      {shown && (
        <div
          className="popover remote-panel"
          role="dialog"
          aria-label="远程连接"
          data-side="top"
          data-align="start"
          data-closing={closing || undefined}
        >
          {target ? (
            <TargetSection target={target} status={status} />
          ) : (
            <>
              <AccountSection status={status} />
              {status.canHost && <HostSection status={status} />}
              <ConnectSection status={status} onConnected={() => setOpen(false)} />
            </>
          )}
        </div>
      )}
    </div>
  );
}
