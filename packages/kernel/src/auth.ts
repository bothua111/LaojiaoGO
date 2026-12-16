/**
 * 鉴权策略：Agent 用什么方式取得模型访问权。
 *
 * 为什么要单独拎出来（照 orca 的 codex 做法）：
 * 「外部凭据」和「账号登录」是两条**互斥**的路，不是主备关系。
 * 启动前就该判定走哪条，而不是启动失败了再降级。
 *
 * orca 的对应物是 `codexModelProviderSkipsOpenAiAuth`：
 * 根级 `model_provider` 不是 `openai` 时就不需要 ChatGPT 登录。
 *
 * 这里同样做成纯函数：输入是环境变量快照，输出是**不含密钥**的判定结果。
 * 不持有 secret，不读时钟。
 */

/** 一个 Agent 的鉴权方式。 */
export type AuthStrategy =
  /** 走产品自己的账号登录（CLI 自己去登录页拿 token）。 */
  | "login"
  /** 走外部凭据：自带 API key + 自定义 base_url，绕开产品账号。 */
  | "gateway";

/** 判定结果。**只含事实，不含密钥**——日志里可以安全打印。 */
export type AuthFacts = {
  /** 走哪条路。 */
  strategy: AuthStrategy;
  /** 外部凭据需要的变量名（没有就空）。 */
  requiresEnv: string[];
  /** 哪些变量在本机环境里是有值的（只报名字，不报值）。 */
  presentEnv: string[];
  /** 缺了哪些变量。 */
  missingEnv: string[];
  /** 判定能否启动。 */
  ready: boolean;
};

/** 判定用的输入。 */
export type AuthInput = {
  /** 适配器声明的鉴权方式；没写就是账号登录。 */
  strategy?: AuthStrategy;
  /** 外部凭据需要的变量名 → 本机变量名。 */
  envFrom?: Record<string, string>;
  /** 本机环境变量的快照（只查这里列出来的名字）。 */
  env: Record<string, string | undefined>;
};

/**
 * 判定一个 Agent 的鉴权方式与就绪状态。
 *
 * 纯函数：不读环境、不读文件。环境由外壳传进来。
 */
export function resolveAuth(input: AuthInput): AuthFacts {
  const strategy = input.strategy ?? "login";
  const requiresEnv = Object.values(input.envFrom ?? {});
  const presentEnv: string[] = [];
  const missingEnv: string[] = [];

  for (const name of requiresEnv) {
    if (input.env[name]) presentEnv.push(name);
    else missingEnv.push(name);
  }

  // 账号登录的 Agent 没有外部凭据要查，永远就绪（登录失败是运行期的事）。
  if (strategy === "login") {
    return { strategy, requiresEnv, presentEnv, missingEnv: [], ready: true };
  }

  return { strategy, requiresEnv, presentEnv, missingEnv, ready: missingEnv.length === 0 };
}

/**
 * 判定结果的一句话说明；用于日志和 unavailable 原因。
 */
export function describeAuth(facts: AuthFacts, agentName: string): string {
  if (facts.strategy === "login") return `${agentName} 走账号登录`;
  if (facts.ready) return `${agentName} 走外部凭据（${facts.presentEnv.join("、")}）`;
  return `${agentName} 需要环境变量：${facts.missingEnv.join("、")}`;
}
