-- 导入资料收 Word / Excel（2026-12）：文档在浏览器里读成一段一段的文字，一段算导入任务里的一页，
-- 直接是"已识别"，不走读图模型。这张表记下这一页是从哪个文件的第几段来的：
--   核对页写"「题库.docx」第 2 段"而不是"第 2 张照片"、不给"这页重拍"；拆题提示里也照这样写。
-- 照片页没有这一行。只建新表、不碰已有表（import_pages 线上已经有了，加列要走 ensure-columns）。
CREATE TABLE IF NOT EXISTS import_page_sources (
  job_id TEXT NOT NULL,
  page_no INTEGER NOT NULL,
  kind TEXT NOT NULL,          -- docx / xlsx
  filename TEXT NOT NULL,
  part INTEGER NOT NULL,       -- 这个文件的第几段，从 1 起
  parts INTEGER NOT NULL,      -- 这个文件一共几段
  PRIMARY KEY (job_id, page_no),
  FOREIGN KEY (job_id, page_no) REFERENCES import_pages(job_id, page_no)
);
