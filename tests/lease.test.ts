import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isProvenAlive,
  isProvenDead,
  processIdentity,
  probeDeath,
  tryClaim,
  type SessionLease,
} from "@laojiaogo/kernel/lease.ts";

/**
 * 会话占用的 fail-closed 语义。
 *
 * 对照 orca 的两条铁律：
 * - 「expiry alone never grants a second owner」→ 过期不是死亡证据
 * - 「an unverifiable process counts as possibly alive」→ 验不出来按还活着算
 */

/** 造一份租约。 */
function leaseOf(owner: { pid: number; startTime: string; spawnToken: string }, fence = 1): SessionLease {
  return {
    session: "s-1",
    owner,
    fence,
    lastSeenAt: 0,
    expiresAt: 0,
  };
}

// 没人占 → 直接给，栅栏号从 1 开始。
test("没人占就直接授予", () => {
  const ad = tryClaim(undefined, 1000, false);
  assert.equal(ad.granted, true);
  assert.equal(ad.fence, 1);
});

// 持有者还活着 → 拒绝。用自己这个进程当「活着的持有者」。
test("持有者还活着就拒绝", () => {
  const mine = processIdentity(process.pid, "tok-1");
  const ad = tryClaim(leaseOf(mine), 2000, false);
  assert.equal(ad.granted, false);
  assert.equal(ad.reason, "owner-alive");
});

// 持有者被证明死了（pid 不在）→ 授予，栅栏号 +1。
test("持有者 pid 不在就接管，栅栏号 +1", () => {
  const deade = { pid: 999_999_991, startTime: "12345", spawnToken: "tok-2" };
  const ad = tryClaim(leaseOf(deade, 7), 2000, false);
  assert.equal(ad.granted, true);
  assert.equal(ad.fence, 8);
});

// 亲眼看到持有者退出（exit-observed）→ 授予。
test("观察到退出血就接管", () => {
  const mine = processIdentity(process.pid, "tok-3");
  const ad = tryClaim(leaseOf(mine), 2000, true);
  assert.equal(ad.granted, true);
  assert.equal(ad.fence, 2);
});

// 过期不授予：租约过期了但持有者还活着，仍拒绝。
test("过期不是死亡证据", () => {
  const mine = processIdentity(process.pid, "tok-4");
  const le = leaseOf(mine);
  // 到期时间早于现在了
  const ad = tryClaim(le, 10_000_000, false);
  assert.equal(ad.granted, false, "过期不能授予第二写者");
});

// 探针结果与死亡判定的对应。
test("探针结果的死亡判定", () => {
  assert.equal(isProvenDead({ outcome: "exit-observed" }), true);
  assert.equal(isProvenDead({ outcome: "pid-absent" }), true);
  assert.equal(isProvenDead({ outcome: "identity-mismatch" }), true);
  assert.equal(isProvenDead({ outcome: "alive" }), false);
  assert.equal(isProvenDead({ outcome: "unknown" }), false);

  assert.equal(isProvenAlive({ outcome: "alive" }), true);
  assert.equal(isProvenAlive({ outcome: "unknown" }), false);
});

// 身份里带启动时刻：这是认「还是不是那个进程」的关键。
test("进程身份带启动时刻", () => {
  const mine = processIdentity(process.pid, "tok-5");
  assert.equal(mine.pid, process.pid);
  assert.equal(mine.spawnToken, "tok-5");
  assert.ok(mine.startTime.length > 0, "读不到 /proc 的启动时刻，判活会退化成只看 pid");
});

// 探针：pid 不在 → pid-absent；pid 在但启动时刻对不上 → identity-mismatch。
test("探针认得出 pid 不在与身份不符", () => {
  const gone = probeDeath({ pid: 999_999_992, startTime: "1", spawnToken: "t" }, false);
  assert.equal(gone.outcome, "pid-absent");

  const mismatched = probeDeath(
    { pid: process.pid, startTime: "这个不对", spawnToken: "t" },
    false,
  );
  assert.equal(mismatched.outcome, "identity-mismatch");
});

// 用 spawnToken 区分同一 pid 的不同 spawn：身份变了就不算同一个持有者。
test("spawnToken 不同的身份不是同一个持有者", () => {
  const a = processIdentity(process.pid, "tok-a");
  const b = processIdentity(process.pid, "tok-b");
  assert.ok(a.spawnToken !== b.spawnToken, "spawnToken 要区分每次 spawn");
});
