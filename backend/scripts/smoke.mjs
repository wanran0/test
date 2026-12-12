// 冒烟测试：npm run smoke（自起服务 + 独立临时库，结果可重复）
// 也可手动指定外部服务：BASE_URL=http://localhost:3000/api node scripts/smoke.mjs
// 覆盖：登录/建寝/权限/预置类别/三种分摊/排班轮换/反馈全流程/公开授权与k-匿名对比/
//       AI 占位报告/账单维护与结清/缺陷修复回归（DEF-01~DEF-07）
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const ADMIN_CODE = process.env.ADMIN_CODE || 'dev-admin'; // 需与服务端 ADMIN_CODES 一致

// ---- 自起服务：使用独立临时库，保证每次运行的初始状态一致（k-匿名等断言可重复） ----
let child = null;
let BASE = process.env.BASE_URL;
if (!BASE) {
  const PORT = Number(process.env.SMOKE_PORT || 3311);
  const DB = path.join(ROOT, 'data', 'smoke-test.db');
  try { fs.unlinkSync(DB); } catch {}
  BASE = `http://localhost:${PORT}/api`;
  child = spawn(process.execPath, ['src/server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), DB_PATH: DB, ADMIN_CODES: ADMIN_CODE },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', () => {});
  const cleanup = () => {
    if (child) { try { child.kill(); } catch {} child = null; }
    try { fs.unlinkSync(DB); } catch {}
  };
  process.on('exit', cleanup);
  process.on('SIGINT', () => { cleanup(); process.exit(130); });
  // 等待服务就绪
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(BASE + '/health');
      if (r.ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
}

const call = async (p, { token, method = 'GET', body } = {}) => {
  const res = await fetch(BASE + p, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

let pass = 0;
let fail = 0;
const check = (cond, name, detail) => {
  if (cond) {
    pass++;
    console.log('  \u2713', name);
  } else {
    fail++;
    console.log('  \u2717 FAIL:', name, detail ?? '');
  }
};

const sum = (shares) => shares.reduce((a, s) => a + s.share_cents, 0);

// ============ 1. 基础：登录 / 建寝 / 权限 ============
console.log('\n[1] 基础流程');
const head = await call('/auth/login', { method: 'POST', body: { code: 'head', nickname: '宿舍长' } });
check(head.status === 200 && head.body.token, '登录返回 token');
const T = head.body.token;

const dorm = await call('/dorms', { method: 'POST', token: T, body: { name: '1号楼404', gender: 'male' } });
check(dorm.status === 201, '创建寝室');
const dormId = dorm.body.dorm.id;
const headMemberId = dorm.body.members[0].id;
check(dorm.body.members[0].role === 'dorm_head', '创建者自动成为宿舍长');

const cats = await call(`/dorms/${dormId}/categories`, { token: T });
check(
  cats.body.categories.some((c) => c.name === '电费') && cats.body.categories.some((c) => c.name === '水费'),
  '预置电费/水费类别'
);

const mate1 = await call('/auth/login', { method: 'POST', body: { code: 'mate1', nickname: '室友A' } });
const mate2 = await call('/auth/login', { method: 'POST', body: { code: 'mate2', nickname: '室友B' } });
const mA = await call(`/dorms/${dormId}/members`, {
  method: 'POST', token: T, body: { userId: mate1.body.user.id, canInput: 1 },
});
const mB = await call(`/dorms/${dormId}/members`, {
  method: 'POST', token: T, body: { userId: mate2.body.user.id, canInput: 0 },
});
check(mA.status === 201 && mB.status === 201, '加入两名室友（B 无录入权限）');
const idA = mA.body.member.id;
const idB = mB.body.member.id;

// ============ 2. 分摊算法 ============
console.log('\n[2] 分摊算法');
const participants = [{ memberId: headMemberId }, { memberId: idA }, { memberId: idB }];
const eq = await call(`/dorms/${dormId}/expenses`, {
  method: 'POST', token: T,
  body: { title: '电费', amountCents: 10000, payerMemberId: headMemberId, splitMode: 'equal', participants, occurredOn: '2026-10-05' },
});
check(eq.status === 201 && sum(eq.body.expense.shares) === 10000, '均摊 ¥100 ÷ 3 人：合计恰为 10000 分',
  JSON.stringify(eq.body.expense?.shares));

const ratio = await call(`/dorms/${dormId}/expenses`, {
  method: 'POST', token: T,
  body: {
    title: '电费-按功率', amountYuan: 200, payerMemberId: headMemberId, splitMode: 'ratio', occurredOn: '2026-10-05',
    participants: [
      { memberId: headMemberId, weight: 3 },
      { memberId: idA, weight: 1 },
      { memberId: idB, weight: 1 },
    ],
  },
});
const headShare = ratio.body.expense?.shares.find((s) => s.dorm_member_id === headMemberId)?.share_cents;
check(ratio.status === 201 && sum(ratio.body.expense.shares) === 20000 && headShare === 12000,
  '按比例 3:1:1：权重 3 者承担 60%', JSON.stringify(ratio.body.expense?.shares));

const bad = await call(`/dorms/${dormId}/expenses`, {
  method: 'POST', token: T,
  body: { title: '乱填', amountCents: 100, splitMode: 'designated',
    participants: [{ memberId: headMemberId, cents: 30 }, { memberId: idA, cents: 50 }] },
});
check(bad.status === 400, '指定金额合计不符 → 400', JSON.stringify(bad.body));

// ============ 3. 排班轮换 ============
console.log('\n[3] 排班轮换');
const chore = await call(`/dorms/${dormId}/chores`, {
  method: 'POST', token: T,
  body: {
    name: '倒垃圾', cycle: 'weekly', baseDate: '2026-10-05',
    rotationMembers: [headMemberId, idA, idB],
    generate: { fromDate: '2026-10-05', toDate: '2026-10-26' },
  },
});
const seq = chore.body.assignments?.map((a) => a.memberId) || [];
check(chore.status === 201 && seq.length === 4 && seq[0] === headMemberId && seq[3] === headMemberId,
  '周排班 4 期且轮换回环', JSON.stringify(seq));

// ============ 4. 权限边界 ============
console.log('\n[4] 权限边界');
const denied = await call(`/dorms/${dormId}/expenses`, {
  method: 'POST', token: mate2.body.token, body: { title: '偷偷记', amountCents: 500 },
});
check(denied.status === 403, '无录入权限室友记账 → 403', JSON.stringify(denied.body));
check((await call(`/dorms/${dormId}/members`)).status === 401, '未登录访问 → 401');

// ============ 5. 反馈渠道 ============
console.log('\n[5] 反馈渠道');
const fb = await call('/feedback', {
  method: 'POST', token: T,
  body: { dormId, category: 'feature', content: '希望能加月度水电提醒', rating: 5 },
});
check(fb.status === 201 && fb.body.feedback.status === 'open', '提交需求反馈 → open');

const fbBadCat = await call('/feedback', {
  method: 'POST', token: T, body: { content: 'x', category: 'nope' },
});
check(fbBadCat.status === 400, '非法 category → 400', JSON.stringify(fbBadCat.body));

const fbBadRating = await call('/feedback', {
  method: 'POST', token: T, body: { content: 'x', rating: 9 },
});
check(fbBadRating.status === 400, '非法 rating → 400', JSON.stringify(fbBadRating.body));

const otherDorm = await call('/auth/login', { method: 'POST', body: { code: 'stranger', nickname: '外人' } });
const fbCross = await call('/feedback', {
  method: 'POST', token: otherDorm.body.token, body: { dormId, content: '冒名关联他人寝室' },
});
check(fbCross.status === 403, '为他人寝室关联反馈 → 403', JSON.stringify(fbCross.body));

const dormFb = await call(`/dorms/${dormId}/feedback`, { token: mate1.body.token });
check(dormFb.status === 200 && dormFb.body.feedback.some((f) => f.id === fb.body.feedback.id),
  '本寝成员可查看该寝反馈');

const admin = await call('/auth/login', { method: 'POST', body: { code: ADMIN_CODE, nickname: '开发组' } });
check(admin.status === 200 && admin.body.user.is_admin === 1, '白名单 code 登录获得 is_admin',
  JSON.stringify(admin.body.user));

const notAdmin = await call('/admin/feedback', { token: T });
check(notAdmin.status === 403, '非管理员访问后台反馈 → 403', JSON.stringify(notAdmin.body));

const adminList = await call('/admin/feedback', { token: admin.body.token });
check(adminList.status === 200 && adminList.body.feedback.length >= 1, '管理员查看全部反馈');

const patched = await call(`/admin/feedback/${fb.body.feedback.id}`, {
  method: 'PATCH', token: admin.body.token, body: { status: 'planned', reply: '已列入下期需求' },
});
check(patched.status === 200 && patched.body.feedback.status === 'planned' &&
  patched.body.feedback.handled_by === admin.body.user.id, '管理员改状态并回复');

const summary = await call('/admin/feedback/summary', { token: admin.body.token });
check(summary.status === 200 && summary.body.summary.totals.total >= 1 &&
  summary.body.summary.totals.adopted >= 1, '测评汇总可统计总数与采纳数',
  JSON.stringify(summary.body.summary?.totals));

// ============ 6. 公开授权与匿名对比 ============
console.log('\n[6] 公开授权与匿名对比');
const consentByMate = await call(`/dorms/${dormId}/consent`, {
  method: 'PUT', token: mate1.body.token, body: { reportConsent: true },
});
check(consentByMate.status === 403, '非宿舍长开关授权 → 403', JSON.stringify(consentByMate.body));

const consentBad = await call(`/dorms/${dormId}/consent`, {
  method: 'PUT', token: T, body: { reportConsent: 'yes' },
});
check(consentBad.status === 400, '授权开关需布尔值 → 400');

const consent = await call(`/dorms/${dormId}/consent`, {
  method: 'PUT', token: T, body: { reportConsent: true },
});
check(consent.status === 200 && consent.body.reportConsent === true, '宿舍长开启公开授权');

// 造另外两个已授权寝室，凑足 k-匿名样本
async function seedDorm(code, name, amountCents) {
  const u = await call('/auth/login', { method: 'POST', body: { code, nickname: name } });
  const d = await call('/dorms', { method: 'POST', token: u.body.token, body: { name, gender: 'female' } });
  const did = d.body.dorm.id;
  const mid = d.body.members[0].id;
  await call(`/dorms/${did}/expenses`, {
    method: 'POST', token: u.body.token,
    body: { title: '电费', amountCents, payerMemberId: mid, splitMode: 'equal', occurredOn: '2026-10-05' },
  });
  await call(`/dorms/${did}/consent`, { method: 'PUT', token: u.body.token, body: { reportConsent: true } });
  return did;
}

const under = await call('/stats/compare', { token: T });
check(under.status === 409,
  '授权样本不足 3 个 → 拒绝公开对比', JSON.stringify(under.body));

await seedDorm('dormB', '2号楼301', 15000);
await seedDorm('dormC', '3号楼502', 9000);

const cmp = await call('/stats/compare?month=2026-10', { token: T });
check(cmp.status === 200 && cmp.body.consentedDormCount >= 3, '样本足够后返回匿名对比');
check(Array.isArray(cmp.body.items) && cmp.body.items.every((i) => !('name' in i) && !('dorm_id' in i)),
  '对比结果不含寝室名与真实 id（仅别名）', JSON.stringify(cmp.body.items?.[0]));
check(!JSON.stringify(cmp.body).includes('1号楼404'), '防泄露：响应体搜不到寝室真名');
check(cmp.body.byGender.some((g) => g.gender === 'male' && g.dormCount >= 1) &&
  cmp.body.byGender.some((g) => g.gender === 'female'), '支持男/女生寝分组均值');

// 未授权寝室不出现在对比中
const outsider = await call('/auth/login', { method: 'POST', body: { code: 'out', nickname: '未授权组' } });
const od = await call('/dorms', { method: 'POST', token: outsider.body.token, body: { name: '未授权寝', gender: 'mixed' } });
await call(`/dorms/${od.body.dorm.id}/expenses`, {
  method: 'POST', token: outsider.body.token,
  body: { title: '电费', amountCents: 888888, payerMemberId: od.body.members[0].id, splitMode: 'equal', occurredOn: '2026-10-05' },
});
const cmp2 = await call('/stats/compare?month=2026-10', { token: T });
check(!JSON.stringify(cmp2.body.items).includes('888888'), '未授权寝室的金额不进入公开对比');

const bench = await call(`/dorms/${dormId}/stats/benchmark?month=2026-10`, { token: T });
check(bench.status === 200 && bench.body.benchmark.self.perCapitaCents === 10000 &&
  bench.body.benchmark.rank && Number.isInteger(bench.body.benchmark.deltaPercent),
  '本寝对标：人均/名次/偏差', JSON.stringify(bench.body.benchmark?.self));

const revoke = await call(`/dorms/${dormId}/consent`, {
  method: 'PUT', token: T, body: { reportConsent: false },
});
check(revoke.status === 200 && revoke.body.reportConsent === false, '宿舍长可撤回授权');
const cmp3 = await call('/stats/compare?month=2026-10', { token: T });
check(cmp3.status !== 200 || !JSON.stringify(cmp3.body.items).includes('10000'),
  '撤回后该寝数据从对比池移除', JSON.stringify(cmp3.body.items));
// 复原，供 AI 报告使用
await call(`/dorms/${dormId}/consent`, { method: 'PUT', token: T, body: { reportConsent: true } });

// ============ 7. AI 占位接口 ============
console.log('\n[7] AI 月报（占位）');
const prov = await call('/ai/provider', { token: T });
check(prov.status === 200 && prov.body.provider === 'placeholder', 'AI provider 默认离线占位');

const report = await call(`/dorms/${dormId}/ai/report?month=2026-10`, { token: T });
const rep = report.body.report || '';
check(report.status === 200 && rep.includes('月报') && report.body.prompt.length > 0,
  '生成月报且带可复用的 prompt');
check(rep.includes('¥300.00'), '报告数字来自真实账目（100+200 元）', rep.slice(0, 120));
check(rep.includes('占位') || rep.includes('未调用外部'), '报告显式声明未调用外部模型');

const anonReport = await call(`/dorms/${od.body.dorm.id}/ai/report`, { token: T });
check(anonReport.status === 403, '非本寝成员请求 AI 报告 → 403');

// ============ 8. 账单维护与结清 ============
// 用独立寝室，避免污染上面的人均/匿名对比断言
console.log('\n[8] 账单维护与结清');
const s8 = await call('/auth/login', { method: 'POST', body: { code: 's8head', nickname: '结清测试长' } });
const T8 = s8.body.token;
const d8 = await call('/dorms', { method: 'POST', token: T8, body: { name: '结清测试寝', gender: 'mixed' } });
const dorm8 = d8.body.dorm.id;
const head8 = d8.body.members[0].id;
const u8 = await call('/auth/login', { method: 'POST', body: { code: 's8mate', nickname: '结清测试员' } });
const m8 = await call(`/dorms/${dorm8}/members`, {
  method: 'POST', token: T8, body: { userId: u8.body.user.id, canInput: 1 },
});
const mate8 = m8.body.member.id;

const e1 = await call(`/dorms/${dorm8}/expenses`, {
  method: 'POST', token: T8,
  body: {
    title: '电费', amountCents: 10000, payerMemberId: head8, splitMode: 'equal',
    participants: [{ memberId: head8 }, { memberId: mate8 }], occurredOn: '2026-11-01',
  },
});
const eid = e1.body.expense.id;
check(e1.status === 201 && sum(e1.body.expense.shares) === 10000, '建账：2 人均摊 ¥100');

const patchedE = await call(`/expenses/${eid}`, {
  method: 'PATCH', token: T8, body: { title: '电费（11月）', amountCents: 10001 },
});
check(
  patchedE.status === 200 && patchedE.body.expense.title === '电费（11月）' &&
    patchedE.body.expense.shares.length === 2 && sum(patchedE.body.expense.shares) === 10001,
  'PATCH 改金额：分摊重算且合计守恒', JSON.stringify(patchedE.body.expense?.shares)
);
check(!!patchedE.body.expense.updated_at, 'PATCH 后写入 updated_at');

const badAmt = await call(`/expenses/${eid}`, { method: 'PATCH', token: T8, body: { amountCents: 0 } });
check(badAmt.status === 400, 'PATCH 金额 0 → 400', JSON.stringify(badAmt.body));

const missing = await call('/expenses/does-not-exist', { method: 'PATCH', token: T8, body: { title: 'x' } });
check(missing.status === 404, 'PATCH 不存在的账单 → 404');

const denied8 = await call(`/expenses/${eid}`, { method: 'PATCH', token: T, body: { title: '越权' } });
check(denied8.status === 403, '非本寝成员改账单 → 403', JSON.stringify(denied8.body));

// 室友自己垫付的账单：可改备注，但改比例分摊要宿舍长
const e2 = await call(`/dorms/${dorm8}/expenses`, {
  method: 'POST', token: u8.body.token,
  body: {
    title: '零食', amountCents: 3000, payerMemberId: mate8, splitMode: 'equal',
    participants: [{ memberId: head8 }, { memberId: mate8 }], occurredOn: '2026-11-02',
  },
});
const eid2 = e2.body.expense.id;
const ratioDenied = await call(`/expenses/${eid2}`, {
  method: 'PATCH', token: u8.body.token,
  body: { splitMode: 'ratio', participants: [{ memberId: head8, weight: 2 }, { memberId: mate8, weight: 1 }] },
});
check(ratioDenied.status === 403, '非宿舍长改比例分摊 → 403', JSON.stringify(ratioDenied.body));

const noteOnly = await call(`/expenses/${eid2}`, {
  method: 'PATCH', token: u8.body.token, body: { note: '补充说明' },
});
check(noteOnly.status === 200 && noteOnly.body.expense.note === '补充说明', '垫付人改备注 → 200');

// 单笔结清开关
const settledOne = await call(`/expenses/${eid2}/settled`, {
  method: 'PATCH', token: T8, body: { settled: true },
});
check(settledOne.status === 200 && settledOne.body.expense.settled === 1, '单笔标记已结清');

const badSettled = await call(`/expenses/${eid2}/settled`, {
  method: 'PATCH', token: T8, body: { settled: 'yes' },
});
check(badSettled.status === 400, 'settled 非布尔 → 400', JSON.stringify(badSettled.body));

// 净额：e2 已结清出池，只剩 e1（10001 分，2 人均摊 → 5001 + 5000）
const bal = await call(`/dorms/${dorm8}/balances`, { token: T8 });
const bHead = bal.body.balances?.find((b) => b.memberId === head8)?.cents;
const bMate = bal.body.balances?.find((b) => b.memberId === mate8)?.cents;
check(
  bal.status === 200 && bal.body.unsettledExpenseCount === 1 && bal.body.balanced === true &&
    bHead === 5000 && bMate === -5000,
  '净额：仅未结清账单入池且合计为 0', JSON.stringify(bal.body)
);
check(
  bal.body.transfers?.length === 1 && bal.body.transfers[0].from === mate8 &&
    bal.body.transfers[0].to === head8 && bal.body.transfers[0].cents === 5000,
  '最小转账建议 1 条：室友付给宿舍长 ¥50', JSON.stringify(bal.body.transfers)
);

const st = await call(`/dorms/${dorm8}/settlements`, {
  method: 'POST', token: T8, body: { note: '11月结清' },
});
check(
  st.status === 201 && st.body.settlement.transfers.length === 1 &&
    st.body.settlement.settledExpenseCount === 1,
  '整寝结清：写凭证并把未结清账单出池', JSON.stringify(st.body)
);

const after = await call(`/dorms/${dorm8}/balances`, { token: T8 });
check(
  after.body.unsettledExpenseCount === 0 && after.body.transfers.length === 0,
  '结清后净额归零', JSON.stringify(after.body)
);

const again = await call(`/dorms/${dorm8}/settlements`, { method: 'POST', token: T8 });
check(again.status === 409, '无待结清账单再次结清 → 409', JSON.stringify(again.body));

const hist = await call(`/dorms/${dorm8}/settlements`, { token: T8 });
check(
  hist.status === 200 && hist.body.settlements.length === 1 && hist.body.settlements[0].note === '11月结清',
  '结清历史可查'
);

const del = await call(`/expenses/${eid}`, { method: 'DELETE', token: T8 });
check(
  del.status === 200 && del.body.ok === true && del.body.expense.shares.length === 2,
  'DELETE 返回被删账单（含分摊明细）'
);
const gone = await call(`/expenses/${eid}`, { token: T8 });
check(gone.status === 404, '删除后再查 → 404');

// DEF-04：软删除后可撤销恢复
const restored = await call(`/expenses/${eid}/restore`, { method: 'POST', token: T8 });
check(restored.status === 200 && restored.body.expense && restored.body.expense.deleted_at === null,
  'DEF-04：软删除后可 restore 撤销', JSON.stringify(restored.body).slice(0, 160));
const back = await call(`/expenses/${eid}`, { token: T8 });
check(back.status === 200 && back.body.expense.shares.length === 2, 'DEF-04：恢复后账单与分摊明细回归');
const restoreTwice = await call(`/expenses/${eid}/restore`, { method: 'POST', token: T8 });
check(restoreTwice.status === 400, 'DEF-04：未删除的账单重复 restore → 400', JSON.stringify(restoreTwice.body));

// ============ 9. 缺陷修复回归（DEF-01 / 02 / 03 / 05 / 07） ============
console.log('\n[9] 缺陷修复回归');
// DEF-02：金额必须为大于 0 的整数分
const zeroAmt = await call(`/dorms/${dorm8}/expenses`, {
  method: 'POST', token: T8, body: { title: '零元', amountCents: 0, splitMode: 'equal' },
});
check(zeroAmt.status === 400 && /金额无效/.test(zeroAmt.body.error || ''),
  'DEF-02：amountCents=0 → 400 且提示可读', JSON.stringify(zeroAmt.body));

// DEF-02：参与人必须属于该寝室
const crossMember = await call(`/dorms/${dorm8}/expenses`, {
  method: 'POST', token: T8,
  body: { title: '跨寝', amountCents: 1000, splitMode: 'equal', participants: [{ memberId: headMemberId }] },
});
check(crossMember.status === 400 && /必须属于该寝室/.test(crossMember.body.error || ''),
  'DEF-02：跨寝成员参与分摊 → 400', JSON.stringify(crossMember.body));

// DEF-02：参与人不得重复
const dupMember = await call(`/dorms/${dorm8}/expenses`, {
  method: 'POST', token: T8,
  body: { title: '重复', amountCents: 1000, splitMode: 'equal', participants: [{ memberId: head8 }, { memberId: head8 }] },
});
check(dupMember.status === 400 && /不能重复/.test(dupMember.body.error || ''),
  'DEF-02：参与人重复 → 400', JSON.stringify(dupMember.body));

// DEF-03：跨寝读取账单 403
const st1 = await call(`/dorms/${dorm8}/expenses`, {
  method: 'POST', token: T8,
  body: {
    title: '待改的账', amountCents: 2000, payerMemberId: head8, splitMode: 'equal',
    participants: [{ memberId: head8 }, { memberId: mate8 }], occurredOn: '2026-11-05',
  },
});
const stId = st1.body.expense.id;
const crossRead = await call('/expenses/' + stId, { token: T });
check(crossRead.status === 403, 'DEF-03：A 寝成员读 B 寝账单 → 403', JSON.stringify(crossRead.body));
const adminRead = await call('/expenses/' + stId, { token: admin.body.token });
check(adminRead.status === 200, 'DEF-03：开发组管理员可读任意账单', JSON.stringify(adminRead.body));

// DEF-01：修改已结清账单的金额 → 退回待结清
await call(`/expenses/${stId}/settled`, { method: 'PATCH', token: T8, body: { settled: true } });
const editSettled = await call(`/expenses/${stId}`, {
  method: 'PATCH', token: T8, body: { amountCents: 3000 },
});
check(editSettled.status === 200 && editSettled.body.settledReset === true &&
  editSettled.body.expense.settled === 0,
  'DEF-01：改金额后已结清账单退回待结清', JSON.stringify(editSettled.body.expense));
// 重新标记结清后，仅改备注不应影响结清状态
await call(`/expenses/${stId}/settled`, { method: 'PATCH', token: T8, body: { settled: true } });
const noteOnlySettled = await call(`/expenses/${stId}`, {
  method: 'PATCH', token: T8, body: { note: '仅改备注' },
});
check(noteOnlySettled.status === 200 && noteOnlySettled.body.settledReset === false &&
  noteOnlySettled.body.expense.settled === 1,
  'DEF-01：仅改备注不影响结清状态', JSON.stringify(noteOnlySettled.body.expense));

// DEF-05：类别重命名 / 删除 / 引用保护 / 权限
const catList = await call(`/dorms/${dorm8}/categories`, { token: T8 });
const presetCat = catList.body.categories.find((c) => c.name === '电费');
const renamed = await call(`/dorms/${dorm8}/categories/${presetCat.id}`, {
  method: 'PATCH', token: T8, body: { name: '宿舍电费' },
});
check(renamed.status === 200 && renamed.body.category.name === '宿舍电费',
  'DEF-05：类别重命名成功', JSON.stringify(renamed.body));
const dupName = await call(`/dorms/${dorm8}/categories/${presetCat.id}`, {
  method: 'PATCH', token: T8, body: { name: '水费' },
});
check(dupName.status === 409, 'DEF-05：同名类别 → 409', JSON.stringify(dupName.body));
const catDenied = await call(`/dorms/${dorm8}/categories/${presetCat.id}`, {
  method: 'PATCH', token: u8.body.token, body: { name: '改名尝试' },
});
check(catDenied.status === 403, 'DEF-05：非宿舍长改类别 → 403', JSON.stringify(catDenied.body));
const catInUse = await call(`/dorms/${dorm8}/categories/${presetCat.id}`, {
  method: 'DELETE', token: T8,
});
check(catInUse.status === 200 || catInUse.status === 409,
  'DEF-05：类别删除按引用情况返回 200/409', JSON.stringify(catInUse.body));
// 用一个被账单引用的类别验证引用保护
const usedCat = await call(`/dorms/${dorm8}/categories`, {
  method: 'POST', token: T8, body: { name: '被引用类别' },
});
const usedExp = await call(`/dorms/${dorm8}/expenses`, {
  method: 'POST', token: T8,
  body: {
    title: '引用类别账单', amountCents: 1200, payerMemberId: head8, splitMode: 'equal',
    participants: [{ memberId: head8 }, { memberId: mate8 }], occurredOn: '2026-11-06',
    categoryId: usedCat.body.category.id,
  },
});
check(usedExp.status === 201, 'DEF-05：账单可绑定自定义类别', JSON.stringify(usedExp.body).slice(0, 120));
const catInUse2 = await call(`/dorms/${dorm8}/categories/${usedCat.body.category.id}`, {
  method: 'DELETE', token: T8,
});
check(catInUse2.status === 409 && /引用/.test(catInUse2.body.error || ''),
  'DEF-05：被账单引用的类别不可删除 → 409', JSON.stringify(catInUse2.body));
const newCat = await call(`/dorms/${dorm8}/categories`, {
  method: 'POST', token: T8, body: { name: '临时类别' },
});
const catDel = await call(`/dorms/${dorm8}/categories/${newCat.body.category.id}`, {
  method: 'DELETE', token: T8,
});
check(catDel.status === 200, 'DEF-05：未被引用的类别可删除', JSON.stringify(catDel.body));

// DEF-07：designated 模式未填金额 → 400 且提示可读
const noCents = await call(`/dorms/${dorm8}/expenses`, {
  method: 'POST', token: T8,
  body: { title: '指定金额', amountCents: 1000, splitMode: 'designated', participants: [{ memberId: head8 }] },
});
check(noCents.status === 400 && !/NaN/.test(noCents.body.error || '') && /指定金额/.test(noCents.body.error || ''),
  'DEF-07：designated 缺 cents → 400 且无 NaN', JSON.stringify(noCents.body));

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
if (child) { try { child.kill(); } catch {} }
process.exit(fail ? 1 : 0);
