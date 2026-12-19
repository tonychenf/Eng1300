-- 拆题逐段保存（2026-12，用户："每一次拆题当中把已经拆过的题保留，只重新拆那些拆题失败的"）。
--
-- 以前一份资料的拆题在一次 cron 醒来里做完、全有或全无：几段里有一段两次没拆成，整份记"失败"，
-- 拆好的那几段一起扔掉，点「重新拆题」又从头拆一遍（花的钱也白花）。现在一段一行：
--   待拆 → 拆题中 → 已拆（结果存在 result_json）/ 失败（attempts 到上限）；
--   超时、输出太长被截断的段切成两半（两行）再拆；卡在「拆题中」超过 10 分钟的放回「待拆」；
--   所有段都拆好了才合并成草稿进「待核对」；有段失败时任务记"失败"、拆好的段留着，重拆只拆失败的段。
-- 一段 = 几页（pages_json，按页序），或者一页里的一截（off_from、off_to：这一页文字的第几个字到第几个字）。
-- 只建新表、不碰已有表。
CREATE TABLE IF NOT EXISTS import_split_chunks (
  job_id TEXT NOT NULL REFERENCES import_jobs(job_id),
  page_from INTEGER NOT NULL,            -- 这一段的第一页（排序、主键用）
  off_from INTEGER NOT NULL DEFAULT 0,   -- 一页里的一截：从第几个字起；整页是 0
  off_to INTEGER,                        -- 到第几个字（不含）；NULL 是到这一页末尾
  pages_json TEXT NOT NULL,              -- 这一段有哪几页（页号数组）；切成一截一截的只有一页
  status TEXT NOT NULL,                  -- 待拆 / 拆题中 / 已拆 / 失败
  attempts INTEGER NOT NULL DEFAULT 0,
  -- 服务商限流、过载（429、503）了几回、下一次最早什么时候再试（世界时）。限流不算在 attempts 里。
  -- 这两列是表上线之后加的（2026-12）：线上那张表由 scripts/ci/ensure-columns.sh 补列，新库从这里建表就带着
  rate_hits INTEGER NOT NULL DEFAULT 0,
  next_try_at TEXT,
  result_json TEXT,                      -- 已拆：{ sections, answerKey, continuation }
  error TEXT,                            -- 最近一次没拆成的原因（给人看的，不带资料原文）
  cost_yuan REAL NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (job_id, page_from, off_from)
);
CREATE INDEX IF NOT EXISTS idx_import_split_chunks_status ON import_split_chunks(status);
