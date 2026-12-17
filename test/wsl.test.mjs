// `claude-deck doctor` shows what a shell in this WSL distro can reach on the Windows side.
// A fake /proc stands in for WSL. Run with: npm test (builds dist/ first).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const cli = path.join(root, "dist", "cli.js");

function fakeProc({ release, interop, mounts }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deck-proc-"));
  fs.mkdirSync(path.join(dir, "sys/kernel"), { recursive: true });
  fs.mkdirSync(path.join(dir, "sys/fs/binfmt_misc"), { recursive: true });
  fs.writeFileSync(path.join(dir, "sys/kernel/osrelease"), release);
  fs.writeFileSync(path.join(dir, "sys/fs/binfmt_misc/status"), "enabled\n");
  if (interop !== undefined) fs.writeFileSync(path.join(dir, "sys/fs/binfmt_misc/WSLInterop"), `${interop}\ninterpreter /init\n`);
  fs.writeFileSync(path.join(dir, "mounts"), mounts.join("\n") + "\n");
  return dir;
}

function doctor(procRoot, PATH) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "deck-doc-"));
  const env = { ...process.env, CLAUDE_DECK_DATA_DIR: data, CLAUDE_DECK_PROC_ROOT: procRoot, PATH, HOME: data };
  delete env.WSL_DISTRO_NAME;
  try {
    return execFileSync(process.execPath, [cli, "doctor"], { env, encoding: "utf8" });
  } catch (e) {
    return e.stdout; // doctor exits 1 when something else (password, ghq) is missing
  }
}

test("default WSL: Windows programs, PATH and a writable C: drive are reported", () => {
  const proc = fakeProc({
    release: "5.15.167.4-microsoft-standard-WSL2",
    interop: "enabled",
    mounts: [
      "/dev/sdc / ext4 rw,relatime 0 0",
      "C:\\134 /mnt/c 9p rw,noatime,dirsync,aname=drvfs;path=C:\\;uid=1000;gid=1000;symlinkroot=/mnt/,mmap,access=client,msize=65536,trans=fd,rfd=5,wfd=5 0 0",
    ],
  });
  const out = doctor(proc, `/usr/bin:/bin:/mnt/c/Windows/system32:/mnt/c/Program Files/Git/cmd`);
  assert.match(out, /Windows のプログラム実行: できる/);
  assert.match(out, /Windows の PATH: 2 件入っている/);
  assert.match(out, /Windows のドライブ: \/mnt\/c（読み書きできる）/);
});

test("hardened WSL: interop off, no Windows PATH, C: read-only", () => {
  const proc = fakeProc({
    release: "5.15.167.4-microsoft-standard-WSL2",
    interop: "disabled",
    mounts: ["C: /mnt/c 9p ro,noatime,aname=drvfs;path=C:;uid=1000 0 0"],
  });
  const out = doctor(proc, "/usr/bin:/bin");
  assert.match(out, /Windows のプログラム実行: できない/);
  assert.match(out, /Windows の PATH: 入っていない/);
  assert.match(out, /Windows のドライブ: \/mnt\/c（読み取りのみ）/);
});

test("not WSL: the section is not shown", () => {
  const proc = fakeProc({ release: "6.8.0-generic", mounts: [] });
  assert.doesNotMatch(doctor(proc, "/usr/bin"), /Windows のプログラム実行/);
});
