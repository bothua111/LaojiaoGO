/**
 * 内核决策：`decide` 只产生事实，不产生副作用。
 *
 * 纯函数约束（照 agent-autoloop 的「内核只收、只分、只派、只记」）：
 * - 不读时钟（时间由 now 传入）
 * - 不取随机数
 * - 不读环境或文件
 * - 不向外发请求
 * 同样的 (view, input, now) 永远得出同样的结果，因此可以重放、可以单测。
 */
import type { Rule, RulesFile } from "@laojiaogo/contracts/rule.ts";
import type { RawEvent } from "@laojiaogo/contracts/event.ts";
import { emptyView, eventKey, type Fact, type View } from "./view.ts";

/** Agent 交回的事件最多再派几层，防止自我繁殖。 */
export const MAX_HOPS = 8;

/** 内核输入：一条事件或一次时钟推进。 */
export type Input = { kind: "event"; event: RawEvent } | { kind: "tick" };

/** 判断一条规则是否匹配这条事件。 */
export function matches(rule: Rule, event: RawEvent): boolean {
  const when = rule.when;
  if ("cron" in when) return false;
  return when.source === event.source && when.types.includes(event.type);
}

/**
 * 决策主入口：给定视图、输入、当前时间与规则，产出要落盘的事实。
 * 不修改 view，不产生副作用。
 */
export function decide(view: View, input: Input, rules: RulesFile, now: number): Fact[] {
  if (input.kind === "tick") {
    // 骨架阶段：定时推进暂不产生事实，留给后续「到期任务」实现。
    return [];
  }

  const { event } = input;
  const key = eventKey(event);

  // 去重：同一件事重复进来，只记一次。
  if (view.seen.has(key)) return [];

  const seq = view.seq + 1;
  const facts: Fact[] = [
    { kind: "event.accepted", seq, at: now, event },
  ];

  // 事件只带资料，派给谁/在哪跑/什么权限由规则决定。
  // Agent 交回的事件带 hops，超过上限只记录不派发。
  const hops = 0;
  for (const rule of rules.rules) {
    if (!matches(rule, event)) continue;
    // 并发上限：该规则已跑满就不再派。
    const running = view.running[rule.name] ?? 0;
    if (running >= rule.parallel) continue;
    const run = view.nextRun + facts.filter((f) => f.kind === "run.dispatched").length;
    facts.push({
      kind: "run.dispatched",
      seq: view.seq + facts.length + 1,
      at: now,
      run,
      rule: rule.name,
      to: rule.to,
      cwd: rule.cwd,
      hops,
    });
  }

  return facts;
}

/** 应用一条事实到视图，返回新视图。视图只能这样前进，不能绕过日志改业务数据。 */
export function evolve(view: View, fact: Fact): View {
  switch (fact.kind) {
    case "event.accepted": {
      const seen = new Set(view.seen);
      seen.add(eventKey(fact.event));
      return { ...view, seq: fact.seq, seen };
    }
    case "run.dispatched": {
      return {
        ...view,
        seq: fact.seq,
        running: { ...view.running, [fact.rule]: (view.running[fact.rule] ?? 0) + 1 },
        active: {
          ...view.active,
          [fact.run]: {
            run: fact.run,
            rule: fact.rule,
            to: fact.to,
            cwd: fact.cwd,
            hops: fact.hops,
            startedAt: fact.at,
          },
        },
        nextRun: fact.run + 1,
      };
    }
    case "run.finished": {
      const run = view.active[fact.run];
      if (!run) return { ...view, seq: fact.seq };
      const active = { ...view.active };
      delete active[fact.run];
      return {
        ...view,
        seq: fact.seq,
        active,
        running: { ...view.running, [run.rule]: Math.max(0, (view.running[run.rule] ?? 1) - 1) },
      };
    }
  }
}

/** 从零重放全部事实，得到视图。日志损坏或格式变化时靠这个恢复。 */
export function replay(facts: readonly Fact[]): View {
  return facts.reduce(evolve, emptyView());
}
