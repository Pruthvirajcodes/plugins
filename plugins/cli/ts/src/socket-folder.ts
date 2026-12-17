import { lstatSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { envSet, home, join, LINUX, purePath } from "./paths.ts";
import { SOCKET_FILE } from "./protocol.ts";

export function webuiDataDir(): string {
  const configHome = envSet("ARDIA_CONFIG_HOME");
  if (configHome !== undefined) return join(purePath(configHome), "ardia");
  const xdg = envSet("XDG_CONFIG_HOME");
  return join(xdg !== undefined ? purePath(xdg) : join(home(), ".config"), "ardia");
}

export function gpuiDataDir(): string {
  const xdg = envSet("XDG_DATA_HOME");
  return join(xdg !== undefined ? purePath(xdg) : join(home(), ".local", "share"), "ardia-gpui");
}

export const CONTROL_FILE = "ArdiaControl.json";

export function controlFilePath(root: string, linux = LINUX, named = false): string {
  const current = linux && !named && root === webuiDataDir() ? gpuiDataDir() : root;
  const nested = join(current, "Chromium", CONTROL_FILE);
  if (!linux) return nested;
  try {
    lstatSync(nested);
    return nested;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") return nested;
  }
  const flat = join(root, CONTROL_FILE);
  return present(flat) || present(join(root, "Local State")) ? flat : nested;
}

export function appSocket(root: string, linux: boolean = LINUX): string | undefined {
  return linux && root === webuiDataDir() ? join(gpuiDataDir(), SOCKET_FILE) : undefined;
}

export function servesGpuiFolder(socket: string, linux: boolean = LINUX): boolean {
  return linux && dirname(socket) === gpuiDataDir() && present(dirname(socket));
}

export function gpuiConfigDir(): string {
  const xdg = envSet("XDG_CONFIG_HOME");
  return join(xdg !== undefined && isAbsolute(xdg) ? purePath(xdg) : join(home(), ".config"), "ardia");
}

function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

export function chooseSocket(candidates: readonly [string, ...string[]]): string {
  return candidates.find(present) ?? candidates.find((file) => present(dirname(file))) ?? candidates[0];
}

export function socketOrder(candidates: readonly [string, ...string[]]): readonly [string, ...string[]] {
  const chosen = chooseSocket(candidates);
  return [chosen, ...candidates.filter((file) => file !== chosen)];
}

export async function firstAccepting<T>(order: readonly [string, ...string[]], open: (file: string) => Promise<T>, fallsThrough: (error: unknown) => boolean): Promise<T> {
  let first: unknown;
  for (const file of order) {
    try {
      return await open(file);
    } catch (error) {
      if (!fallsThrough(error)) throw error;
      first ??= error;
    }
  }
  throw first;
}
