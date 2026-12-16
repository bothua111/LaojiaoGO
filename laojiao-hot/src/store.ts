/**
 * 行业本地库：一个行业一个 SQLite 文件，产出物理隔离。
 * 只做两件事：查重（这个 url 之前收过没有）、记下收过的。
 */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ScoredItem } from "./industry.ts";
import type { FeedValidator } from "./collect.ts";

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
      create table if not exists source_state (
        id text primary key,
        last_ok_at integer,
        last_attempt_at integer,
        fail_count integer not null default 0,
        cursor text
      );
    `);
  }

  /** 一条信源的调度状态；没采过就是 null。 */
  sourceState(id: string): { lastOkAt: number | null; lastAttemptAt: number | null; failCount: number; cursor: FeedValidator | null } | null {
    const row = this.db
      .prepare("select last_ok_at, last_attempt_at, fail_count, cursor from source_state where id = ?")
      .get(id) as { last_ok_at: number | null; last_attempt_at: number | null; fail_count: number; cursor: string | null } | undefined;
    if (!row) return null;
    return {
      lastOkAt: row.last_ok_at,
      lastAttemptAt: row.last_attempt_at,
      failCount: row.fail_count,
      cursor: row.cursor ? (JSON.parse(row.cursor) as FeedValidator) : null,
    };
  }

  /** 采集成功：记时间、清失败计数、存条件请求游标。 */
  recordSourceOk(id: string, validator: FeedValidator | null, at: number): void {
    this.db
      .prepare(
        `insert into source_state (id, last_ok_at, last_attempt_at, fail_count, cursor)
         values (?, ?, ?, 0, ?)
         on conflict(id) do update set last_ok_at = excluded.last_ok_at,
           last_attempt_at = excluded.last_attempt_at, fail_count = 0, cursor = excluded.cursor`,
      )
      .run(id, at, at, validator ? JSON.stringify(validator) : null);
  }

  /** 采集失败：只记失败次数，等退避到了再试。 */
  recordSourceFail(id: string, at: number): void {
    this.db
      .prepare(
        `insert into source_state (id, last_attempt_at, fail_count) values (?, ?, 1)
         on conflict(id) do update set last_attempt_at = excluded.last_attempt_at,
           fail_count = source_state.fail_count + 1`,
      )
      .run(id, at);
  }

  /**
   * 这条信源现在该不该采：距上次尝试一个间隔（失败时按 2^n 退避，最多 8 倍）。
   * 没采过的立即算到期。
   */
  sourceDue(id: string, intervalMs: number, now: number): boolean {
    const state = this.sourceState(id);
    if (!state?.lastAttemptAt) return true;
    const backoff = Math.min(2 ** state.failCount, 8);
    return now >= state.lastAttemptAt + intervalMs * backoff;
  }

  /** 从 AIHOT 迁来的历史文章灌进去重库：老文章不会再被当成新资讯推出去。 */
  importKnown(items: { hash: string; title: string; url: string; summary?: string; source?: string; publishedAt: number | null; collectedAt: number }[]): void {
    const statement = this.db.prepare(
      `insert or ignore into items (hash, title, url, summary, source, score, published_at, collected_at)
       values (?, ?, ?, ?, ?, 0, ?, ?)`,
    );
    for (const item of items) {
      statement.run(item.hash, item.title, item.url, item.summary ?? "", item.source ?? "aihot-migrated", item.publishedAt, item.collectedAt);
    }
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
