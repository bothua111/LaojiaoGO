/**
 * 行业本地库：一个行业一个 SQLite 文件，产出物理隔离。
 * 只做两件事：查重（这个 url 之前收过没有）、记下收过的。
 */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ScoredItem } from "./industry.ts";

export class IndustryStore {
  private db: DatabaseSync;

  constructor(file: string) {
    mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      pragma journal_mode = wal;
      create table if not exists items (
        hash text primary key,
        title text not null,
        url text not null,
        summary text not null default '',
        source text not null default '',
        score real not null default 0,
        published_at integer,
        collected_at integer not null
      );
    `);
  }

  /** 过滤出这个库还没收过的条目。 */
  filterNew(items: ScoredItem[]): ScoredItem[] {
    const statement = this.db.prepare("select 1 from items where hash = ?");
    return items.filter((item) => !statement.get(item.hash));
  }

  /** 记下收过的条目。 */
  record(items: ScoredItem[], at: number): void {
    const statement = this.db.prepare(
      `insert or ignore into items (hash, title, url, summary, source, score, published_at, collected_at)
       values (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const item of items) {
      statement.run(item.hash, item.title, item.url, item.summary, item.source, item.score, item.publishedAt, at);
    }
  }

  /** 最近收的 N 条，新在前。 */
  latest(limit: number): { title: string; url: string; score: number; collectedAt: number }[] {
    return this.db
      .prepare("select title, url, score, collected_at as collectedAt from items order by collected_at desc, score desc limit ?")
      .all(limit) as { title: string; url: string; score: number; collectedAt: number }[];
  }

  count(): number {
    const row = this.db.prepare("select count(*) as n from items").get() as { n: number };
    return row.n;
  }

  close(): void {
    this.db.close();
  }
}

/** 行业数据文件的位置：<dataDir>/<industryId>/items.db。 */
export function industryDbPath(dataDir: string, industryId: string): string {
  return join(dataDir, industryId, "items.db");
}
