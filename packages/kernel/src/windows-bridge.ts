/**
 * Windows 侧 Agent 的桥接。
 *
 * WSL 里能直接 spawn Windows 的 `.exe`（WSL2 的 interop 会自动转），
 * 但有三个坑，都是实测出来的：
 *
 * 1. **可执行文件路径必须是 `/mnt/...` 形式**。给 `C:\Windows\System32\cmd.exe`
 *    会报 ENOENT——WSL 拿 Windows 路径当相对路径找，找不到。
 * 2. **传给 Windows 程序的路径参数必须换回 Windows 形式**。
 *    electron 收到 `/mnt/e/...` 会当成 `D:\mnt\e\...`（拼在当前盘符后面）。
 * 3. **环境变量默认不传过去**。WSL 的 `env` 到 Windows 子进程是空的，
 *    必须靠 `WSLENV` 白名单显式放行。
 *
 * 另外：stdin 必须关掉（`ignore`）。WSL 给 Windows 程序的 stdin 管道
 * 没有正确关闭，CodeBuddy CLI 会一直等着读，最后挂死。
 */
import { spawn } from "node:child_process";

/** Linux 路径 → Windows 路径（`/mnt/d/x` → `D:\x`）。 */
export function toWindowsPath(linuxPath: string): string {
  const match = /^\/mnt\/([a-zA-Z])(\/.*)?$/.exec(linuxPath);
  if (!match) return linuxPath;
  const drive = match[1].toUpperCase();
  const rest = (match[2] ?? "").replace(/\//g, "\\");
  return `${drive}:${rest || "\\"}`;
}

/** Windows 路径 → Linux 路径（`D:\x` → `/mnt/d/x`）。 */
export function toLinuxPath(windowsPath: string): string {
  const match = /^([a-zA-Z]):[\\/](.*)$/.exec(windowsPath);
  if (!match) return windowsPath;
  const drive = match[1].toLowerCase();
  const rest = match[2].replace(/\\/g, "/");
  return `/mnt/${drive}/${rest}`;
}

/** 跑一个 Windows 侧程序。 */
export type WindowsRun = {
  /** 可执行文件；给 `/mnt/...` 形式的 Linux 路径。 */
  command: string;
  /** 参数数组。原样传给 Windows 程序，不经 shell，所以不用转义。 */
  args: string[];
  /** Linux 侧的工作目录；WSL 会把它转成 Windows 路径给子进程。 */
  cwd: string;
  /** 传给程序的环境变量。 */
  env?: Record<string, string>;
  /** 超时（毫秒）。 */
  timeout?: number;
  /**
   * 进程起来后立刻回调，拿到它的 pid。
   *
   * 要趁早记下身份：worker 崩了的话，Agent 进程可能还活着，
   * 下一个 worker 得能认出「这个会话还有主」。
   */
  onSpawn?: (pid: number) => void;
};

/** 跑一个 Windows 侧程序，返回退出码与输出。 */
export function runWindowsAgent(run: WindowsRun): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolve) => {
    const env = { ...process.env, ...run.env };
    // 只放行本次要传的变量：WSL 的 env 到 Windows 子进程默认是空的。
    if (run.env) {
      const names = Object.keys(run.env);
      const inherited = env.WSLENV ? env.WSLENV.split(":") : [];
      env.WSLENV = [...new Set([...inherited, ...names])].join(":");
    }

    const child = spawn(run.command, run.args, {
      cwd: run.cwd,
      env,
      windowsHide: true,
      // stdin 必须关：给管道的话 Windows 程序会一直等读，CodeBuddy 直接挂死。
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    if (run.onSpawn && child.pid) run.onSpawn(child.pid);
    const timer = setTimeout(() => child.kill(), run.timeout ?? 600_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: `${stderr}\n${error.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}
