import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

/**
 * Where sessions run: on this machine, or on the remote device this one is
 * connected to. The commands and events are the same either way; a remote
 * device runs each command as its own window would and sends its events back,
 * so nothing above this file knows the difference.
 */

let remote = false;

export function isRemote(): boolean {
  return remote;
}

export function setRemote(on: boolean) {
  remote = on;
}

/** Runs a backend command where the sessions are. */
export function call<T = void>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  return remote ? invoke<T>("remote_call", { cmd, args: args ?? {} }) : invoke<T>(cmd, args);
}

type Handler = (payload: never) => void;
const remoteHandlers = new Map<string, Set<Handler>>();
let remoteEvents: Promise<unknown> | undefined;

/**
 * Subscribes to a backend event, whichever side it comes from. Events carry
 * the id of their process, and ids are never shared between the two sides, so
 * a subscriber only ever sees its own.
 */
export async function on<T>(name: string, handler: (payload: T) => void): Promise<() => void> {
  remoteEvents ??= listen<{ name: string; payload: never }>("remote:event", (e) => {
    remoteHandlers.get(e.payload.name)?.forEach((h) => h(e.payload.payload));
  });
  const [offLocal] = await Promise.all([listen<T>(name, (e) => handler(e.payload)), remoteEvents]);
  const handlers = remoteHandlers.get(name) ?? new Set<Handler>();
  remoteHandlers.set(name, handlers);
  handlers.add(handler as Handler);
  return () => {
    offLocal();
    handlers.delete(handler as Handler);
  };
}
