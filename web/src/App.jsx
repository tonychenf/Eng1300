import { lazy, Suspense } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { useAuth } from './auth.jsx';
import { SubjectProvider, useSubject } from './subject.jsx';
import Shell from './components/Shell.jsx';
import { Alert, Loading } from './components/ui.jsx';
import Login from './pages/Login.jsx';
import ChangePassword from './pages/ChangePassword.jsx';
import SubjectPicker from './pages/SubjectPicker.jsx';
import UserHome from './pages/UserHome.jsx';
import ExamNew from './pages/ExamNew.jsx';
import ExamTake from './pages/ExamTake.jsx';
import ExamReport from './pages/ExamReport.jsx';
import History from './pages/History.jsx';
import PracticeNew from './pages/PracticeNew.jsx';
import PracticeRun from './pages/PracticeRun.jsx';
import PracticeSummary from './pages/PracticeSummary.jsx';
import WrongBook from './pages/WrongBook.jsx';
import WordsNew from './pages/WordsNew.jsx';
import WordsRun from './pages/WordsRun.jsx';
import Assessment from './pages/Assessment.jsx';
// 后台页面按需加载（CR L1，2026-10-07）：学员从来用不到它们，以前却每次打开登录页都要一并下载。
// 管理员进到 /admin 时才去取，每页一小块。
const Dashboard = lazy(() => import('./pages/admin/Dashboard.jsx'));
const Subjects = lazy(() => import('./pages/admin/Subjects.jsx'));
const SubjectMembers = lazy(() => import('./pages/admin/SubjectMembers.jsx'));
const UserSubjects = lazy(() => import('./pages/admin/UserSubjects.jsx'));
const SubjectPack = lazy(() => import('./pages/admin/SubjectPack.jsx'));
const BankList = lazy(() => import('./pages/admin/BankList.jsx'));
const BankImport = lazy(() => import('./pages/admin/BankImport.jsx'));
const BankReview = lazy(() => import('./pages/admin/BankReview.jsx'));
const Users = lazy(() => import('./pages/admin/Users.jsx'));
const AISettings = lazy(() => import('./pages/admin/AISettings.jsx'));
const SystemSettings = lazy(() => import('./pages/admin/SystemSettings.jsx'));
const Students = lazy(() => import('./pages/admin/Students.jsx'));
const Export = lazy(() => import('./pages/admin/Export.jsx'));
// 改进阶段 2：开新课引导、组卷模板
const SubjectNew = lazy(() => import('./pages/admin/SubjectSetup.jsx').then((m) => ({ default: m.SubjectNew })));
const SubjectSetup = lazy(() => import('./pages/admin/SubjectSetup.jsx').then((m) => ({ default: m.SubjectSetup })));
const TemplateEdit = lazy(() => import('./pages/admin/TemplateEdit.jsx'));
const Papers = lazy(() => import('./pages/admin/Papers.jsx').then((m) => ({ default: m.Papers })));   // 老师出卷子
const PaperEdit = lazy(() => import('./pages/admin/Papers.jsx').then((m) => ({ default: m.PaperEdit })));
const OcrBench = lazy(() => import('./pages/admin/OcrBench.jsx'));   // 第二期：识别实测
const ImportNew = lazy(() => import('./pages/admin/ImportPages.jsx').then((m) => ({ default: m.ImportNew })));   // 第三期：AI 拆题导入
const ImportJob = lazy(() => import('./pages/admin/ImportPages.jsx').then((m) => ({ default: m.ImportJob })));
const AnswerReview = lazy(() => import('./pages/admin/AnswerReview.jsx'));   // 第三期 D：核答案
const KnowledgePoints = lazy(() => import('./pages/admin/KnowledgePoints.jsx'));   // 第三期 F：考点整理

const ADMIN_NAV = [
  { to: '/admin', label: '题库总览', end: true, icon: 'grid' },
  { to: '/admin/subjects', label: '学科管理', icon: 'layers' },
  { to: '/admin/bank', label: '试卷与校对', icon: 'file' },
  { to: '/admin/papers', label: '组卷', icon: 'exam' },
  { to: '/admin/students', label: '学员学情', icon: 'chart' },
  { to: '/admin/users', label: '账号管理', icon: 'users' },
  { to: '/admin/export', label: '数据导出', icon: 'download' },
  { to: '/admin/ai', label: 'AI 配置', icon: 'spark' },
  { to: '/admin/settings', label: '系统参数', icon: 'sliders' },
  { to: '/admin/password', label: '修改密码', icon: 'key' },
];

// 学员导航按学科生成：不同学科的功能顺序不一样（生化的主路径是章节练习，
// 排在模考之前），所以这里接收学科而不是用一个写死的数组。
function userNav(subject, courses) {
  const p = (rest) => `/app/${subject.code}${rest}`;
  const practiceFirst = subject.contentGroupKind === 'TEXTBOOK_CHAPTER';
  // tab：手机底部标签栏里放的（短名字 tabLabel），其余收进「更多」
  const exam = { to: p('/exam/new'), label: '模拟考试', icon: 'exam', tab: true, tabLabel: '模考' };
  const practice = { to: p('/practice/new'), label: '专项练习', icon: 'target', tab: true, tabLabel: '练习' };
  return [
    { to: p(''), label: '学科首页', end: true, icon: 'home', tab: true, tabLabel: '首页' },
    ...(practiceFirst ? [practice, exam] : [exam, practice]),
    // 有单词的课才有：生化这类没有单词表的学科点进去是空的
    ...((courses || []).some((c) => c.word_count > 0) ? [{ to: p('/words'), label: '背单词', icon: 'letters' }] : []),
    { to: p('/wrongbook'), label: '错题本', icon: 'book', tab: true, tabLabel: '错题本' },
    { to: p('/assessment'), label: '能力评估', icon: 'chart' },
    { to: p('/history'), label: '历史记录', icon: 'clock' },
    { to: '/app/password', label: '修改密码', icon: 'key' },
  ];
}

function Guard({ role, children }) {
  const { user, ready } = useAuth();
  const location = useLocation();
  const loginPath = role === 'SUPER_ADMIN' ? '/admin/login' : '/login';

  if (!ready) return <div className="empty"><Loading /></div>;
  if (!user) return <Navigate to={loginPath} replace state={{ from: location.pathname }} />;
  // 管理员访问学员区不拦截；学员访问后台一律弹回自己的首页
  if (role === 'SUPER_ADMIN' && user.role !== 'SUPER_ADMIN') return <Navigate to="/app" replace />;
  return children;
}

// 学科加载失败（不存在 / 已停用 / 无权限）时，把人送回选择页并说明原因。
// 不静默跳转：不解释的话学员只会看到自己莫名其妙被弹回来了。
function SubjectError({ error }) {
  return (
    <div className="content">
      <Alert>{error.message || '这个学科打不开'}</Alert>
      <p style={{ marginTop: 16 }}>
        <a className="btn sm" href="/app?pick=1">回到学科选择</a>
      </p>
    </div>
  );
}

// 学科外壳：等 SubjectProvider 把学科取回来，再用它生成导航
function SubjectShell({ children }) {
  const { loading, subject, courses } = useSubject();
  if (loading || !subject) return <div className="empty"><Loading /></div>;
  return <Shell nav={userNav(subject, courses)} title={subject.name} subject={subject}>{children}</Shell>;
}

export default function App() {
  const { user } = useAuth();

  return (
    <Routes>
      <Route path="/login" element={<Login />} />
      <Route path="/admin/login" element={<Login admin />} />

      {/* 学科选择页：登录后的落地页。只有一个可访问学科时它会自动跳进去 */}
      <Route path="/app" element={<Guard><SubjectPicker /></Guard>} />

      {/* 静态段排在动态段之前，react-router 会优先匹配静态的，
          所以 /app/password 不会被当成一个叫 password 的学科 */}
      <Route path="/app/password" element={
        <Guard><Shell nav={[{ to: '/app?pick=1', label: '返回学科选择', icon: 'swap' }]} title="账号"><ChangePassword /></Shell></Guard>
      } />

      {/* 作答页不套外壳：全屏、无侧边栏，减少作答中误触退出 */}
      <Route path="/app/:subjectCode/exam/:attemptId/take" element={
        <Guard><ExamTake /></Guard>
      } />
      <Route path="/app/:subjectCode/practice/:attemptId/run" element={
        <Guard><PracticeRun /></Guard>
      } />
      <Route path="/app/:subjectCode/words/run" element={
        <Guard><WordsRun /></Guard>
      } />

      <Route path="/app/:subjectCode/*" element={
        <Guard>
          <SubjectProvider renderError={(e) => <SubjectError error={e} />}>
            <SubjectShell>
              <Routes>
                <Route index element={<UserHome />} />
                <Route path="exam/new" element={<ExamNew />} />
                <Route path="exam/:attemptId/report" element={<ExamReport />} />
                <Route path="practice/new" element={<PracticeNew />} />
                <Route path="practice/:attemptId/summary" element={<PracticeSummary />} />
                <Route path="words" element={<WordsNew />} />
                <Route path="wrongbook" element={<WrongBook />} />
                <Route path="assessment" element={<Assessment />} />
                <Route path="history" element={<History />} />
                <Route path="*" element={<Navigate to="/app" replace />} />
              </Routes>
            </SubjectShell>
          </SubjectProvider>
        </Guard>
      } />

      <Route path="/admin/*" element={
        <Guard role="SUPER_ADMIN">
          <Shell nav={ADMIN_NAV} title="后台管理" admin>
            <Suspense fallback={<div className="empty"><Loading /></div>}>
            <Routes>
              <Route index element={<Dashboard />} />
              <Route path="subjects" element={<Subjects />} />
              {/* 排在 subjects/:id/... 前面：new 不是一个学科 id */}
              <Route path="subjects/new" element={<SubjectNew />} />
              <Route path="subjects/:id/setup" element={<SubjectSetup />} />
              <Route path="subjects/:id/template" element={<TemplateEdit />} />
              <Route path="subjects/:id/members" element={<SubjectMembers />} />
              <Route path="subjects/:id/pack" element={<SubjectPack />} />
              <Route path="subjects/:id/knowledge-points" element={<KnowledgePoints />} />
              <Route path="users/:id/subjects" element={<UserSubjects />} />
              <Route path="bank" element={<BankList />} />
              {/* 必须排在 bank/:examId 前面，否则 "import" 会被当成一个内容组 id，
                  表现是点"上传题库"进到一个空的校对页。 */}
              <Route path="bank/import" element={<BankImport />} />
              <Route path="import/new" element={<ImportNew />} />
              <Route path="import/:jobId" element={<ImportJob />} />
              <Route path="import/:jobId/review" element={<ImportJob />} />
              <Route path="bank/:examId/answers" element={<AnswerReview />} />
              <Route path="bank/:examId" element={<BankReview />} />
              <Route path="papers" element={<Papers />} />
              <Route path="papers/new" element={<PaperEdit />} />
              <Route path="papers/:paperId" element={<PaperEdit />} />
              <Route path="students" element={<Students />} />
              <Route path="export" element={<Export />} />
              <Route path="users" element={<Users />} />
              <Route path="ai" element={<AISettings />} />
              <Route path="ai/ocr-bench" element={<OcrBench />} />
              <Route path="settings" element={<SystemSettings />} />
              <Route path="password" element={<ChangePassword />} />
              <Route path="*" element={<Navigate to="/admin" replace />} />
            </Routes>
            </Suspense>
          </Shell>
        </Guard>
      } />

      <Route path="*" element={
        <Navigate to={user ? (user.role === 'SUPER_ADMIN' ? '/admin' : '/app') : '/login'} replace />
      } />
    </Routes>
  );
}
