import fs from "node:fs";
import path from "node:path";

/**
 * What a shell inside this WSL distro can reach on the Windows side. Read-only: it only looks at
 * /proc and $PATH, so `claude-deck doctor` can show it. Changing it is up to the user (/etc/wsl.conf).
 */
export interface WslExposure {
  /** Running under WSL at all. */
  wsl: boolean;
  /** Windows programs (.exe) can be started from here. null if unknown. */
  interop: boolean | null;
  /** $PATH entries that point into Windows drives. */
  windowsPath: string[];
  /** Windows drives mounted in this distro. */
  drives: { mountPoint: string; readOnly: boolean }[];
}

function read(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/** Undoes the octal escapes /proc/mounts uses for spaces and backslashes. */
function unescapeMount(s: string): string {
  return s.replace(/\\([0-7]{3})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8)));
}

export function wslExposure(env: NodeJS.ProcessEnv = process.env, procRoot = "/proc"): WslExposure {
  const release = read(path.join(procRoot, "sys/kernel/osrelease")) ?? "";
  const wsl = /microsoft|wsl/i.test(release) || !!env.WSL_DISTRO_NAME;

  // WSL registers a binfmt_misc handler named WSLInterop (or WSLInterop-late) when interop is on.
  let interop: boolean | null = null;
  if (wsl) {
    interop = false;
    for (const name of ["WSLInterop", "WSLInterop-late"]) {
      const v = read(path.join(procRoot, "sys/fs/binfmt_misc", name));
      if (v !== null && v.split("\n")[0].trim() === "enabled") interop = true;
    }
    if (interop === false && read(path.join(procRoot, "sys/fs/binfmt_misc/status")) === null) interop = null;
  }

  const windowsPath = (env.PATH ?? "").split(":").filter((p) => /^\/mnt\/[a-z]\//i.test(p + "/"));

  const drives: WslExposure["drives"] = [];
  for (const line of (read(path.join(procRoot, "mounts")) ?? "").split("\n")) {
    const [src, mnt, type, opts] = line.split(" ");
    if (!src || !mnt || !opts) continue;
    const source = unescapeMount(src);
    const isDrive = type === "drvfs" || opts.includes("aname=drvfs") || (/^[A-Za-z]:\\?$/.test(source) && ["9p", "virtiofs"].includes(type));
    if (!isDrive) continue;
    drives.push({ mountPoint: unescapeMount(mnt), readOnly: opts.split(",").includes("ro") });
  }
  return { wsl, interop, windowsPath, drives };
}
