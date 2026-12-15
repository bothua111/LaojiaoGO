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
    this.#db.exec("PRAGMA journal_mode = WAL;");
    this.#db.exec("PRAGMA synchronous = FULL;");
    this.#db.exec(SCHEMA);
  }

  /** 追加一批事实，同一事务写入，写完才算数。 */
  append(facts: readonly Fact[]): void {
    if (facts.length === 0) return;
    const insert = this.#db.prepare("INSERT INTO facts (seq, kind, at, body) VALUES (?, ?, ?, ?)");
    this.#db.exec("BEGIN");
    try {
      for (const fact of facts) {
        insert.run(fact.seq, fact.kind, fact.at, JSON.stringify(fact));
      }
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  /** 读出全部事实，按 seq 升序。 */
  all(): Fact[] {
    const rows = this.#db.prepare("SELECT body FROM facts ORDER BY seq").all() as { body: string }[];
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
