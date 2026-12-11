import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { refreshHistory } from "../lib/controller";
import { useDismiss, usePresence } from "../lib/hooks";
import { rememberProject } from "../lib/projects";
import { openProject } from "../lib/nav";
import { Icon } from "./Icon";

/**
 * Packing and unpacking projects (UI-DESIGN §6.18). Both run in the
 * background behind a small ball at the window's right edge that only
 * animates: a ring for the job furthest along, a glyph for what it is doing.
 * Pointing at the ball (or pressing it, on a touch screen) grows it into a
 * card listing every job. A job that finished with nothing to report leaves by
 * itself; one that failed, or that left something to do, stays until closed.
 */

interface Job {
  id: string;
  kind: "export" | "import";
  label: string;
  stage: string;
  progress: number;
  status: "running" | "done" | "error";
  startedMs: number;
  finishedMs?: number | null;
  message?: string | null;
  report?: {
    path?: string;
    project?: string;
    files?: number;
    bytes?: number;
    sessions?: number;
    skills?: number;
    features?: number;
    mcpServers?: number;
    hiddenSecrets?: number;
    rewritten?: number;
    missingPrograms?: string[];
    missingVariables?: string[];
    skipped?: string[];
    warnings?: string[];
  } | null;
}

/** How long a finished job with nothing to report stays before it leaves. */
const LINGER_MS = 4000;
/** The least time a job stays after the card closes, so it is not cut off mid-glance. */
const AFTER_CLOSE_MS = 1200;
/** Pointer leaving the ball waits this long, so crossing its edge does not flicker. */
const LEAVE_MS = 180;

const RING_R = 16;
const RING_C = 2 * Math.PI * RING_R;

function megabytes(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

/** A finished job leaves something the user should read or do. */
function needsAttention(job: Job): boolean {
  if (job.status === "error") return true;
  if (job.status !== "done" || job.kind !== "import") return false;
  const report = job.report;
  return Boolean(
    report?.missingPrograms?.length ||
      report?.missingVariables?.length ||
      report?.warnings?.length ||
      report?.skipped?.length,
  );
}

function summary(job: Job): string {
  const report = job.report;
  if (job.status === "running") return job.stage;
  if (job.status === "error") return job.message ?? "失败";
  if (!report) return job.stage;
  if (job.kind === "export") {
    const parts = [`${report.files ?? 0} 个文件`, megabytes(report.bytes ?? 0)];
    if (report.sessions) parts.push(`${report.sessions} 个会话`);
    return `已导出 · ${parts.join(" · ")}`;
  }
  const parts = [`${report.files ?? 0} 个文件`];
  if (report.sessions) parts.push(`${report.sessions} 个会话`);
  const missing = [
    ...(report.missingPrograms ?? []),
    ...(report.missingVariables ?? []).map((name) => `$${name}`),
  ];
  if (missing.length > 0) parts.push(`缺少 ${missing.length} 项`);
  return `已导入 · ${parts.join(" · ")}`;
}

function kindIcon(job: Job) {
  return job.kind === "export" ? "upload" : "download";
}

/** Running first, the one furthest along leading; then failures; then the rest, newest first. */
function ordered(jobs: Job[]): Job[] {
  const rank = (job: Job) =>
    job.status === "running" ? 0 : job.status === "error" ? 1 : needsAttention(job) ? 2 : 3;
  return [...jobs].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      (a.status === "running" ? b.progress - a.progress : 0) ||
      (b.finishedMs ?? b.startedMs) - (a.finishedMs ?? a.startedMs),
  );
}

function JobRow({ job, onDismiss }: { job: Job; onDismiss: (id: string) => void }) {
  const running = job.status === "running";
  const report = job.report;
  return (
    <li className="transfer-job" data-status={job.status}>
      <span className="transfer-icon">
        <Icon name={job.status === "error" ? "alert" : kindIcon(job)} />
      </span>
      <span className="transfer-text">
        <span className="transfer-name">
          <span className="transfer-label">{job.label}</span>
          <span className="transfer-kind">{job.kind === "export" ? "导出" : "导入"}</span>
          {running && <span className="transfer-pct num">{Math.round(job.progress * 100)}%</span>}
        </span>
        <span className="transfer-stage">{summary(job)}</span>
        {running && (
          <span
            className="transfer-bar"
            role="progressbar"
            aria-valuenow={Math.round(job.progress * 100)}
          >
            <span style={{ scale: `${Math.max(job.progress, 0.02)} 1` }} />
          </span>
        )}
        {report?.missingPrograms?.length ? (
          <span className="transfer-note">缺少程序：{report.missingPrograms.join("、")}</span>
        ) : null}
        {report?.missingVariables?.length ? (
          <span className="transfer-note">
            缺少环境变量：{report.missingVariables.map((name) => `$${name}`).join("、")}
          </span>
        ) : null}
        {report?.warnings?.map((warning) => (
          <span key={warning} className="transfer-note">
            {warning}
          </span>
        ))}
        {report?.skipped?.length ? (
          <span className="transfer-note">跳过 {report.skipped.length} 个文件</span>
        ) : null}
        {report?.hiddenSecrets ? (
          <span className="transfer-note">已剔除 {report.hiddenSecrets} 处密钥</span>
        ) : null}
        {job.status === "done" && job.kind === "export" && report?.path ? (
          <span className="transfer-note mono">{report.path}</span>
        ) : null}
        {job.kind === "import" && job.status === "done" && report?.project && (
          <button
            className="btn transfer-open"
            onClick={() => {
              openProject(report.project!);
              onDismiss(job.id);
            }}
          >
            打开项目
          </button>
        )}
      </span>
      {!running && (
        <button
          className="icon-btn transfer-close"
          onClick={() => onDismiss(job.id)}
          title="关闭"
          aria-label="关闭"
        >
          <Icon name="close" />
        </button>
      )}
    </li>
  );
}

export function TransferHud() {
  const [jobs, setJobs] = useState<Job[]>([]);
  const [hovered, setHovered] = useState(false);
  const [pinned, setPinned] = useState(false);
  const open = hovered || pinned;
  const root = useDismiss<HTMLDivElement>(pinned, () => setPinned(false));
  const leave = useRef<ReturnType<typeof setTimeout>>(undefined);
  const imported = useRef(new Set<string>());
  const [present, leaving] = usePresence(jobs.length > 0 ? jobs : undefined);

  useEffect(() => {
    let alive = true;
    invoke<Job[]>("transfer_jobs")
      .then((list) => alive && setJobs(list))
      .catch(() => {});
    const off = listen<Job[]>("transfer:changed", (event) => setJobs(event.payload));
    return () => {
      alive = false;
      off.then((stop) => stop()).catch(() => {});
    };
  }, []);

  const dismiss = (id: string) => {
    setJobs((list) => list.filter((job) => job.id !== id || job.status === "running"));
    invoke("transfer_dismiss", { id }).catch(() => {});
  };

  // An imported project joins the list as soon as it is in place, whether or
  // not the card is ever opened.
  useEffect(() => {
    let found = false;
    for (const job of jobs) {
      const project = job.report?.project;
      if (job.kind !== "import" || job.status !== "done" || !project) continue;
      if (imported.current.has(job.id)) continue;
      imported.current.add(job.id);
      rememberProject(project);
      found = true;
    }
    if (found) void refreshHistory();
  }, [jobs]);

  // Finished jobs with nothing to report leave by themselves, but never while
  // the card is being read.
  useEffect(() => {
    if (open) return;
    const now = Date.now();
    const timers = jobs
      .filter((job) => job.status === "done" && !needsAttention(job))
      .map((job) => {
        const wait = Math.max(AFTER_CLOSE_MS, (job.finishedMs ?? now) + LINGER_MS - now);
        return setTimeout(() => dismiss(job.id), wait);
      });
    return () => timers.forEach(clearTimeout);
  }, [jobs, open]);

  useEffect(() => {
    if (jobs.length === 0) {
      setPinned(false);
      setHovered(false);
    }
  }, [jobs.length]);

  useEffect(() => () => clearTimeout(leave.current), []);

  if (!present) return null;
  const list = ordered(present);
  const lead = list[0];
  const running = list.filter((job) => job.status === "running");
  // What the ball says without words: progress while something runs, then
  // whether it went well.
  const tone =
    running.length > 0
      ? "running"
      : list.some((job) => job.status === "error")
        ? "error"
        : list.some(needsAttention)
          ? "warn"
          : "done";
  const progress = running.length > 0 ? lead.progress : 1;
  const glyph = tone === "running" ? kindIcon(lead) : tone === "done" ? "check" : "alert";
  const label =
    tone === "running"
      ? `${lead.label}${lead.kind === "export" ? "导出" : "导入"}中 ${Math.round(progress * 100)}%`
      : summary(lead);

  const onEnter = (e: React.PointerEvent) => {
    if (e.pointerType !== "mouse") return;
    clearTimeout(leave.current);
    setHovered(true);
  };
  const onLeave = (e: React.PointerEvent) => {
    if (e.pointerType !== "mouse") return;
    clearTimeout(leave.current);
    leave.current = setTimeout(() => setHovered(false), LEAVE_MS);
  };

  return (
    <div
      ref={root}
      className="transfer-ball"
      data-open={open || undefined}
      data-tone={tone}
      data-closing={leaving || undefined}
      onPointerEnter={onEnter}
      onPointerLeave={onLeave}
    >
      <button
        className="transfer-face"
        onClick={() => setPinned(!pinned)}
        aria-expanded={open}
        aria-label={`传输：${label}`}
        title={open ? undefined : label}
        tabIndex={open ? -1 : 0}
      >
        <svg className="transfer-ring" viewBox="0 0 40 40" aria-hidden="true">
          <circle className="transfer-track" cx="20" cy="20" r={RING_R} />
          {/* Starts at twelve o'clock; turned in the drawing, not as a layer. */}
          <circle
            className="transfer-arc"
            cx="20"
            cy="20"
            r={RING_R}
            transform="rotate(-90 20 20)"
            strokeDasharray={RING_C}
            strokeDashoffset={RING_C * (1 - Math.max(progress, 0.03))}
          />
        </svg>
        <span className="transfer-glyph" data-kind={lead.kind} key={glyph}>
          <Icon name={glyph} />
        </span>
      </button>
      <div className="transfer-card" inert={!open} aria-hidden={!open}>
        <ul className="transfer-list" aria-label="传输">
          {list.map((job) => (
            <JobRow key={job.id} job={job} onDismiss={dismiss} />
          ))}
        </ul>
      </div>
    </div>
  );
}
