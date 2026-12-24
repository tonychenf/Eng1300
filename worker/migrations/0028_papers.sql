-- 组卷改版（2026-12-24）：老师从整个题库里挑题出一张卷，存下来给学员反复考。
-- attempts、courses 上新加的几列在 0005、0002 里（新库），线上那两张表由 scripts/ci/ensure-columns.sh 补；
-- 这个文件里不要提到那几列——旧库上补列之前迁移会整条失败（CLAUDE.md 四之二，部署 #48）。

CREATE TABLE IF NOT EXISTS papers (
  paper_id TEXT PRIMARY KEY,
  course_code TEXT NOT NULL REFERENCES courses(course_code),
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT '草稿',            -- 草稿 / 已发布（学员看得见）；合法取值在 lib/papers.js
  time_limit_minutes INTEGER NOT NULL DEFAULT 0,  -- 0 = 不限时
  score_mode TEXT NOT NULL DEFAULT 'PERCENT',     -- PERCENT 按答对的百分比 / SCORE 按分值
  scores TEXT,                                    -- 按分值时每一类每题几分：{"t:single_choice":2,"p:阅读理解":3}
  version INTEGER NOT NULL DEFAULT 0,             -- 保存时的写入守卫：两人同时改，后到的 409
  created_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_papers_course ON papers(course_code, status, updated_at DESC);

-- 卷子里的一份东西：单独一道题（Q），或者带文章的一整篇（S，开考那一刻取这篇当时能用的题）。
-- section_id 两种都填：删内容组之前按它查"有没有卷子在用这一章的题"。
CREATE TABLE IF NOT EXISTS paper_units (
  paper_id TEXT NOT NULL REFERENCES papers(paper_id),
  ord INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('Q', 'S')),
  question_id TEXT REFERENCES questions(question_id),
  section_id TEXT NOT NULL REFERENCES sections(section_id),
  PRIMARY KEY (paper_id, ord)
);
CREATE INDEX IF NOT EXISTS idx_paper_units_section ON paper_units(section_id);
