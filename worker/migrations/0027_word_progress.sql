-- 背单词的进度（2026-12-24，用户："我现在需要背这些单词……做成给定中文，让我输入英文"）。
-- 一个人一个词一行。和错题本、掌握度分开：背单词一轮里同一个词会考好几遍，混进去会把练习的掌握度冲花。
--   streak   连着几次一次写对（≥ 1 就是"记住了"）；写错归零；写错之后在同一轮里重写对的不加
--   last_key 页面给每次作答的编号：断网自动重发时同一个编号只算一次
-- 引用题目：删内容组之前要先看有没有人背过（routes/admin-import.js 的删除）。只建新表、不碰已有表。
CREATE TABLE IF NOT EXISTS word_progress (
  user_id INTEGER NOT NULL REFERENCES users(id),
  question_id TEXT NOT NULL REFERENCES questions(question_id),
  seen INTEGER NOT NULL DEFAULT 0,
  wrong INTEGER NOT NULL DEFAULT 0,
  streak INTEGER NOT NULL DEFAULT 0,
  last_key TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, question_id)
);
CREATE INDEX IF NOT EXISTS idx_word_progress_question ON word_progress(question_id);

-- 导入资料时单词表怎么办（both 单词和题目都要 / only 只要单词 / off 不认）。只有开始识别时选了的任务才有一行；
-- 没有这一行（以前的任务、上线那一刻正在拆的）按 off：照老样子整份交给 AI 拆。单开一张表，不给已有的表加列。
CREATE TABLE IF NOT EXISTS import_job_words (
  job_id TEXT PRIMARY KEY REFERENCES import_jobs(job_id),
  mode TEXT NOT NULL,
  found_json TEXT          -- 分批那一刻认出来的（lists / repeated / gone），后面每次醒来照用，不重新认
);
