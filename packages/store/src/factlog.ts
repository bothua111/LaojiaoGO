/**
 * 事实日志：只追加的 SQLite 表，内核状态的唯一权威。
 *
 * 用 Node 24 内置的 node:sqlite，零外部依赖（照 agent-autoloop 的做法）。
 * 视图（View）不落盘，进程启动时从日志重放得出；格式变化也能靠重放恢复。
 */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Fact, View } from "@laojiaogo/kernel/view.ts";
import { replay } from "@laojiaogo/kernel/decide.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS facts (
  seq  INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,
  at   INTEGER NOT NULL,
  body TEXT NOT NULL
);
`;

/** 事实日志。一个进程一个实例，内部串行写入。 */
export class FactLog {
  #db: DatabaseSync;

  constructor(file: string) {
    mkdirSync(dirname(file), { recursive: true });
    this.#db = new DatabaseSync(file);
    // api 与 worker 是独立进程、共享同一个日志文件。
    // busy_timeout 让撞锁时排队等待而不是立刻失败；WAL 让读写可以并发。
    this.#db.exec("PRAGMA busy_timeout = 5000;");
    // 切 WAL 需要短暂独占锁，并发启动时会 busy；重试到拿到为止。
    this.#retry(() => this.#db.exec("PRAGMA journal_mode = WAL;"));
    this.#db.exec("PRAGMA synchronous = FULL;");
    this.#retry(() => this.#db.exec(SCHEMA));
  }

  /** 在 SQLITE_BUSY 时重试，最多 5 秒。 */
  #retry(fn: () => void): void {
    const deadline = Date.now() + 5000;
    for (;;) {
      try {
        fn();
        return;
      } catch (error) {
        const code = (error as { errcode?: number }).errcode;
        // 5 = SQLITE_BUSY，6 = SQLITE_LOCKED
        if ((code === 5 || code === 6) && Date.now() < deadline) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
          continue;
        }
        throw error;
      }
    }
  }

  /** 追加一批事实，同一事务写入，写完才算数。撞锁时整笔重试。 */
  append(facts: readonly Fact[]): void {
    if (facts.length === 0) return;
    const insert = this.#db.prepare("INSERT INTO facts (seq, kind, at, body) VALUES (?, ?, ?, ?)");
    this.#retry(() => {
      this.#db.exec("BEGIN IMMEDIATE");
      try {
        for (const fact of facts) {
          insert.run(fact.seq, fact.kind, fact.at, JSON.stringify(fact));
        }
        this.#db.exec("COMMIT");
      } catch (error) {
        try {
          this.#db.exec("ROLLBACK");
        } catch {
          // 事务已被 SQLite 自动回滚，忽略。
        }
        throw error;
      }
    });
  }

  /** 读出全部事实，按 seq 升序。 */
  all(): Fact[] {
    const rows = this.#db.prepare("SELECT body FROM facts ORDER BY seq").all() as { body: string }[];
    return rows.map((row) => JSON.parse(row.body) as Fact);
  }

  /** 只读出 seq 大于 after 的事实，用于增量推进视图。 */
  since(after: number): Fact[] {
    const rows = this.#db
      .prepare("SELECT body FROM facts WHERE seq > ? ORDER BY seq")
      .all(after) as { body: string }[];
    return rows.map((row) => JSON.parse(row.body) as Fact);
  }

  /** 重放日志得到当前视图。 */
  view(): View {
    return replay(this.all());
  }

  close(): void {
    this.#db.close();
  }
}
