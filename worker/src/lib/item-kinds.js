// 得分单元分两类（§6.4.5）：输入单元（学生逐个填：空、选项）和判定单元（学生写一整段、判分时才拆：采分点、步骤）。
// 单独一个文件，页面也从这里取，不用带上判分那一套。
export const INPUT_KINDS = ['BLANK', 'OPTION'];
export const JUDGE_KINDS = ['SCORE_POINT', 'STEP'];
