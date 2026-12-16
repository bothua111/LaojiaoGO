/**
 * 会话占用：一个 Agent 会话同一时刻只能有一个写者。
 *
 * 为什么要有这个（照 orca 的 lease 裁决）：
 * 我们是 headless 批处理，一个会话超时会自动重跑；如果重跑去 resume 同一个会话，
 * 而旧进程其实还活着，两个进程就同时写一个会话 —— 结果是会话内容错乱，
 * 而且**没法事后看出来**。
 *
 * 两条硬规则（orca 的原话）：
 * - 「Every decision here fails closed: expiry alone never grants a second owner」
 *   → **超时不是死亡证据**。
 * - 「an unverifiable process counts as possibly alive until recovery resolution concludes」
 *   → **验不出来的进程按还活着算**。
 *
 * 进程身份用 spawnToken 而不是 PID：PID 会复用。
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

/** 进程身份。PID 会复用，所以身份 = pid + 启动时刻 + spawnToken。 */
export type ProcessIdentity = {
  pid: number;
  /** 进程启动时刻（`/proc/<pid>/stat` 的 starttime 字段），用来认「还是不是那个进程」。 */
  startTime: string;
  /** 本次 spawn 的唯一标记。进程死了它就没意义了，但能区分同 pid 的不同进程。 */
  spawnToken: string;
};

/** 进程探针的结果。 */
export type ProcessProbe = {
  outcome:
    /** 观察到进程退出。 */
    | "exit-observed"
    /** pid 不在了。 */
    | "pid-absent"
    /** pid 在，但不是原来那个进程（PID 被复用了）。 */
    | "identity-mismatch"
    /** pid 在，且是原来那个进程 —— **还活着**。 */
    | "alive"
    /** 探不出来（读不到 /proc 之类）—— **按还活着算**。 */
    | "unknown";
  detail?: string;
};

/** 这个探针结果算不算「被证明死亡」。 */
export function isProvenDead(probe: ProcessProbe): boolean {
  return (
    probe.outcome === "exit-observed" ||
    probe.outcome === "pid-absent" ||
    probe.outcome === "identity-mismatch"
  );
}

/** 这个探针结果算不算「还活着」。 */
export function isProvenAlive(probe: ProcessProbe): boolean {
  return probe.outcome === "alive";
}

/** 占用记录。 */
export type SessionLease = {
  /** 被占用的会话编号（Agent 侧的 session id）。 */
  session: string;
  /** 持有者进程。 */
  owner: ProcessIdentity;
  /** 单调递增的栅栏号。只有持有者能推进它。 */
  fence: number;
  /** 最后一次确认持有者还活着的时间。 */
  lastSeenAt: number;
  /** 租约到期时间。**到期不等于释放**——只是允许发起裁决。 */
  expiresAt: number;
};

/** 裁决结果。 */
export type Adjudication =
  /** 授予：当前没有持有者，或持有者已被证明死亡。 */
  | { granted: true; fence: number }
  /** 拒绝，并说明原因。 */
  | {
      granted: false;
      reason:
        /** 还有活着的持有者。 */
        | "owner-alive"
        /** 持有者验不出生死，按还活着算。 */
        | "owner-unproven";
      detail?: string;
    };

/**
 * 取进程身份。
 *
 * Linux 侧读 `/proc/<pid>/stat` 的 starttime 字段。
 * Windows 侧问 PowerShell（没有 /proc）。
 * 读不到就只给 pid + spawnToken —— 那样验生死会退化成「pid 在不在」，
 * 仍比什么都不做强。
 */
export function processIdentity(pid: number, spawnToken: string): ProcessIdentity {
  const startTime = readStartTime(pid);
  return { pid, startTime, spawnToken };
}

/** Linux 上：读 `/proc/<pid>/stat` 里的启动时刻。读不到返回空串。 */
function readProcStartTime(pid: number): string {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // 字段之间用空格分隔，但 comm 字段可能含空格和括号，所以从最后一个 ')' 之后切。
    const after = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    // 第 20 个字段（0 起 19）是 starttime。
    return after[19] ?? "";
  } catch {
    return "";
  }
}

/**
 * Windows 上问 PowerShell 进程的启动时刻。问不到返回空串。
 *
 * 一次要起一个 PowerShell，大概 0.7~2 秒。
 */
function readWindowsStartTime(pid: number): string {
  try {
    const out = execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue)` +
          `.StartTime.ToUniversalTime().ToString('o')`,
      ],
      { encoding: "utf8", timeout: 15_000, windowsHide: true },
    );
    return out.trim();
  } catch {
    return "";
  }
}

/**
 * 读进程的启动时刻。读不到返回空串。
 *
 * 每次都读新鲜的：启动时刻是判断 PID 是否被复用的唯一依据，
 * 拿缓存比对等于没法发现复用。
 */
function readStartTime(pid: number): string {
  return process.platform === "win32" ? readWindowsStartTime(pid) : readProcStartTime(pid);
}

/**
 * 这个 pid 在不在。
 *
 * Windows 上没有 /proc，用 `process.kill(pid, 0)` 探：
 * ESRCH = 不在；EPERM = 在但没权限（也算在）。
 */
function pidExists(pid: number): boolean {
  if (process.platform === "win32") {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      // 没权限不代表不在 —— 进程在，只是我们动不了它。
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  }
  return existsSync(`/proc/${pid}`);
}

/**
 * 采集死亡证据。
 *
 * 三种结果：
 * - `exit-observed`：调用方亲眼看到进程退出了（最硬的证据）。
 * - `pid-absent`：pid 不在了。
 * - `identity-mismatch`：pid 在，但启动时刻对不上 —— PID 被复用了，原来那个早没了。
 *
 * 探不到启动时刻时给 `unknown`，**不**给 `pid-absent` ——
 * 验不出来按还活着算，不能因为读不到就判死。
 */
export function probeDeath(
  identity: ProcessIdentity,
  observedExit: boolean,
): ProcessProbe {
  if (observedExit) return { outcome: "exit-observed" };
  if (!pidExists(identity.pid)) return { outcome: "pid-absent" };
  const current = readStartTime(identity.pid);
  // 拿不到启动时刻就没法比对，按「还活着」算。
  if (!current || !identity.startTime) return { outcome: "unknown" };
  if (current !== identity.startTime) {
    return { outcome: "identity-mismatch", detail: `starttime ${identity.startTime} → ${current}` };
  }
  return { outcome: "alive" };
}

/**
 * 裁决：能不能占用这个会话。
 *
 * 只有**被证明死亡**才授予。过期不算死亡证据 —— 这条是 orca 的原话：
 * 「expiry alone never grants a second owner」。
 */
export function tryClaim(
  lease: SessionLease | undefined,
  now: number,
  observedExit: boolean,
): Adjudication {
  // 没人占，直接给。
  if (!lease) return { granted: true, fence: 1 };

  const probe = probeDeath(lease.owner, observedExit);
  if (isProvenDead(probe)) {
    // 持有者被证明死了：可以接管，栅栏号 +1。
    return { granted: true, fence: lease.fence + 1 };
  }

  // 证明不了死亡：按还活着算，拒绝。
  return {
    granted: false,
    reason: isProvenAlive(probe) ? "owner-alive" : "owner-unproven",
    detail:
      `会话 ${lease.session} 的持有者 pid=${lease.owner.pid} ` +
      (isProvenAlive(probe) ? "还活着" : "生死不明") +
      (isExpired(lease, now) ? "（租约已过期，但过期不算死亡证据）" : ""),
  };
}

/** 租约是否已过期。**过期只是允许发起裁决，不代表持有者死了。 */
export function isExpired(lease: SessionLease, now: number): boolean {
  return now >= lease.expiresAt;
}

