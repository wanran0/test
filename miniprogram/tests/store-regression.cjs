// 小程序业务层回归测试（Node 侧 wx 垫片）
// 目的：在没有微信开发者工具的环境下，对 utils/store.js 的业务规则做可重复断言，
//       覆盖权限门控、分摊守恒、结清净额、软删除撤销、类别维护、账本快照等。
// 运行：node tests/store-regression.cjs（无需额外依赖）
const path = require('node:path');

// ---- wx 垫片：最小可用实现（同步存储 + 无副作用提示） ----
const store = new Map();
global.wx = {
  setStorageSync: (k, v) => store.set(k, v),
  getStorageSync: (k) => (store.has(k) ? store.get(k) : ''),
  removeStorageSync: (k) => store.delete(k),
  showToast: () => {},
  showModal: () => {},
  navigateTo: () => {},
};

const S = require(path.join(__dirname, '..', 'utils', 'store.js'));
const F = require(path.join(__dirname, '..', 'utils', 'fmt.js'));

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
const sum = (splits) => splits.reduce((a, s) => a + s.cents, 0);

S.reset();
const dorm = S.myDorm();               // 默认登录 u1（寝室长）
const HEAD = S.me().id;
const MATE = dorm.memberIds.filter((id) => id !== HEAD)[0];

// ============ 1. 分摊算法（整数分 · 最大余额法） ============
console.log('\n[1] 分摊算法');
const eq = S.computeSplits(10000, [HEAD, MATE, 'u3'], 'equal', [1, 1, 1]);
check(sum(eq) === 10000, '均摊：合计恰为 10000 分', JSON.stringify(eq));
const ratio = S.computeSplits(20000, [HEAD, MATE, 'u3'], 'ratio', [3, 1, 1]);
check(sum(ratio) === 20000 && ratio[0].cents === 12000,
  '按比例 3:1:1：权重 3 者承担 60%', JSON.stringify(ratio));
const uneven = S.computeSplits(100, [HEAD, MATE], 'equal', [1, 1]);
check(sum(uneven) === 100 && uneven[0].cents === 50 && uneven[1].cents === 50,
  '奇数总额守恒（余数分配后合计不变）', JSON.stringify(uneven));
// B04：10000 分 ÷ 3 人 → 3334/3333/3333（最大余额法，小数部分相同则归索引靠前者）
const three = S.computeSplits(10000, [HEAD, MATE, 'u3'], 'equal', [1, 1, 1]);
check(sum(three) === 10000 && three[0].cents === 3334 && three[1].cents === 3333 && three[2].cents === 3333,
  'B04：10000 分 ÷ 3 人 = 3334/3333/3333（最大余额法余数分配）', JSON.stringify(three));
const badCustom = S.checkCustomAmounts(1000, [null, 500]);
check(badCustom !== null && /填写金额/.test(badCustom),
  'DEF-07：自定义金额缺填写 → 提示可读', String(badCustom));
const customSum = S.checkCustomAmounts(1000, [600, 400]);
check(customSum === null, 'DEF-07：自定义金额合计相符 → 无提示', String(customSum));
const customMismatch = S.checkCustomAmounts(1000, [600, 300]);
check(customMismatch !== null && /不符/.test(customMismatch),
  'DEF-07：自定义金额合计不符 → 提示合计差', String(customMismatch));

// ============ 2. 记账校验（DEF-02） ============
console.log('\n[2] 记账校验');
const zero = S.addBill({
  dormId: dorm.id, title: '零元', amountCents: 0, payerId: HEAD,
  participantIds: [HEAD], splitMode: 'equal', occurredOn: '2026-12-01',
});
check(zero.ok === false && /金额必须大于 0/.test(zero.msg), 'DEF-02：金额 0 → 拒绝', zero.msg);
const noTitle = S.addBill({
  dormId: dorm.id, title: '  ', amountCents: 100, payerId: HEAD,
  participantIds: [HEAD], splitMode: 'equal', occurredOn: '2026-12-01',
});
check(noTitle.ok === false && /事由/.test(noTitle.msg), 'DEF-02：事由为空 → 拒绝', noTitle.msg);
const noParts = S.addBill({
  dormId: dorm.id, title: '无人', amountCents: 100, payerId: HEAD,
  participantIds: [], splitMode: 'equal', occurredOn: '2026-12-01',
});
check(noParts.ok === false && /至少选择一位/.test(noParts.msg), 'DEF-02：无参与人 → 拒绝', noParts.msg);
const outsider = S.addBill({
  dormId: dorm.id, title: '跨寝', amountCents: 100, payerId: HEAD,
  participantIds: ['u5'], splitMode: 'equal', occurredOn: '2026-12-01',
});
check(outsider.ok === false && /必须属于该寝室/.test(outsider.msg),
  'DEF-02：跨寝成员参与分摊 → 拒绝', outsider.msg);
const dup = S.addBill({
  dormId: dorm.id, title: '重复', amountCents: 100, payerId: HEAD,
  participantIds: [HEAD, HEAD], splitMode: 'equal', occurredOn: '2026-12-01',
});
check(dup.ok === false && /不能重复/.test(dup.msg), 'DEF-02：参与人重复 → 拒绝', dup.msg);
const okBill = S.addBill({
  dormId: dorm.id, title: '电费', amountCents: 10000, payerId: HEAD,
  participantIds: [HEAD, MATE], splitMode: 'equal', occurredOn: '2026-12-01',
});
check(okBill.ok === true && sum(okBill.bill.splits) === 10000, '正常记账成功且分摊守恒', okBill.msg);

// ============ 3. 权限门控（比例 / 自定义仅寝室长） ============
console.log('\n[3] 权限门控');
S.login(MATE);
const mateRatio = S.addBill({
  dormId: dorm.id, title: '比例', amountCents: 10000, payerId: MATE,
  participantIds: [HEAD, MATE], splitMode: 'ratio', ratios: [2, 1], occurredOn: '2026-12-01',
});
check(mateRatio.ok === false && /仅寝室长/.test(mateRatio.msg),
  '普通成员设比例分摊 → 拒绝', mateRatio.msg);
const mateCustom = S.addBill({
  dormId: dorm.id, title: '自定义', amountCents: 10000, payerId: MATE,
  participantIds: [HEAD, MATE], splitMode: 'custom', ratios: [6000, 4000], occurredOn: '2026-12-01',
});
check(mateCustom.ok === false && /仅寝室长/.test(mateCustom.msg),
  '普通成员设自定义分摊 → 拒绝', mateCustom.msg);
S.login(HEAD);
const headRatio = S.addBill({
  dormId: dorm.id, title: '比例', amountCents: 10000, payerId: HEAD,
  participantIds: [HEAD, MATE], splitMode: 'ratio', ratios: [2, 1], occurredOn: '2026-12-02',
});
check(headRatio.ok === true && headRatio.bill.splits[0].cents === 6667,
  '寝室长设比例分摊 → 允许且最大余额法落地', JSON.stringify(headRatio.bill.splits));

// ============ 4. 编辑与结清状态联动（DEF-01） ============
console.log('\n[4] 编辑与结清状态');
const target = okBill.bill;
S.setBillSettled(target.id, true);
const noteEdit = S.updateBill(target.id, {
  title: '电费（备注）', amountCents: target.amountCents, payerId: target.payerId,
  participantIds: target.participantIds, splitMode: target.splitMode, note: '仅备注',
});
check(noteEdit.ok === true && noteEdit.settledReset === false && target.settled === true,
  'DEF-01：仅改备注 → 结清状态保持', JSON.stringify(noteEdit.bill.settled));
const amountEdit = S.updateBill(target.id, {
  title: '电费（改额）', amountCents: 12000, payerId: target.payerId,
  participantIds: target.participantIds, splitMode: target.splitMode,
});
check(amountEdit.ok === true && amountEdit.settledReset === true && target.settled === false,
  'DEF-01：改金额 → 退回待结清', JSON.stringify(amountEdit.bill.settled));
check(sum(amountEdit.bill.splits) === 12000, 'DEF-01：改额后分摊重算且守恒', JSON.stringify(amountEdit.bill.splits));
const partEdit = S.updateBill(target.id, {
  title: '电费（改人）', amountCents: 12000, payerId: target.payerId,
  participantIds: [HEAD], splitMode: target.splitMode,
});
check(partEdit.ok === true && partEdit.settledReset === false,
  'DEF-01：改参与人 → 参与人变化同样触发状态判断（当前已待结清）', JSON.stringify(partEdit.bill.settled));

// ---- 编辑路径的输入校验与重算（D02 / D03 / D04 / D05 / D07）----
const emptyTitleEdit = S.updateBill(target.id, {
  title: '   ', amountCents: target.amountCents, payerId: target.payerId,
  participantIds: target.participantIds, splitMode: target.splitMode,
});
check(emptyTitleEdit.ok === false && /事由/.test(emptyTitleEdit.msg),
  'D04：编辑时事由清空 → 拒绝保存', emptyTitleEdit.msg);
const zeroAmountEdit = S.updateBill(target.id, {
  title: '电费', amountCents: 0, payerId: target.payerId,
  participantIds: target.participantIds, splitMode: target.splitMode,
});
check(zeroAmountEdit.ok === false && /金额/.test(zeroAmountEdit.msg),
  'D05：编辑时金额改为 0 → 拒绝保存', zeroAmountEdit.msg);
const threeWay = S.addBill({
  dormId: dorm.id, title: '三人均摊', amountCents: 12000, payerId: HEAD,
  participantIds: [HEAD, MATE, 'u3'], splitMode: 'equal', occurredOn: '2026-12-05',
});
check(threeWay.ok === true && threeWay.bill.splits.length === 3 &&
  threeWay.bill.splits.every((x) => x.cents === 4000) && sum(threeWay.bill.splits) === 12000,
  'D02：12000 分 ÷ 3 人 = 每人 4000 分且合计守恒', JSON.stringify(threeWay.bill && threeWay.bill.splits));
const dropOne = S.updateBill(threeWay.bill.id, {
  title: '三人均摊', amountCents: 12000, payerId: HEAD,
  participantIds: [HEAD, MATE], splitMode: 'equal',
});
check(dropOne.ok === true && dropOne.bill.splits.length === 2 && sum(dropOne.bill.splits) === 12000,
  'D03：取消 1 名参与人 → 金额在剩余 2 人间重算且守恒', JSON.stringify(dropOne.bill && dropOne.bill.splits));
const listedBill = S.billsOf(dorm.id).filter((b) => b.id === threeWay.bill.id)[0];
check(!!listedBill && listedBill.amountCents === 12000 && listedBill.title === '三人均摊',
  'D07：编辑保存后账单列表同步新金额与事由', JSON.stringify(listedBill && { a: listedBill.amountCents, t: listedBill.title }));

// ============ 5. 软删除与撤销（DEF-04） ============
console.log('\n[5] 软删除与撤销');
const before = S.billsOf(dorm.id).length;
const undo = S.deleteBill(target.id);
check(S.billsOf(dorm.id).length === before - 1, 'DEF-04：删除后账单移出列表', String(S.billsOf(dorm.id).length));
const restored = S.restoreBill(target.id);
check(!!restored && S.billsOf(dorm.id).length === before, 'DEF-04：restore 后账单回归列表', String(S.billsOf(dorm.id).length));
S.deleteBill(target.id);
if (undo) undo();
check(S.billsOf(dorm.id).length === before, 'DEF-04：撤销（undo）同样可恢复账单', String(S.billsOf(dorm.id).length));

// ============ 6. 净额 / 转账 / 结清 ============
console.log('\n[6] 净额 / 转账 / 结清');
S.reset();
const d6 = S.myDorm();
const h6 = S.me().id;
const m6 = d6.memberIds.filter((id) => id !== h6)[0];
// 把种子账单全部标记为已结清，使净额池只含本次新建的一笔（对应后端「仅未结清账单入池」口径）
S.billsOf(d6.id).forEach((b) => S.setBillSettled(b.id, true));
S.addBill({
  dormId: d6.id, title: '电费', amountCents: 10000, payerId: h6,
  participantIds: [h6, m6], splitMode: 'equal', occurredOn: '2026-12-01',
});
const bal = S.balances(d6.id);
check(bal[h6] === 5000 && bal[m6] === -5000, '净额：均摊 ¥100 后各 ±¥50', JSON.stringify(bal));
const tr = S.transfers(d6.id);
check(tr.length === 1 && tr[0].from === m6 && tr[0].to === h6 && tr[0].cents === 5000,
  '最小转账：1 条（室友 → 宿舍长 ¥50）', JSON.stringify(tr));
const memberCount6 = Object.keys(bal).length;
check(tr.length <= memberCount6 - 1,
  'F02：转账笔数 ≤ 参与人数 − 1', JSON.stringify({ transfers: tr.length, members: memberCount6 }));
const payableTotal6 = Object.keys(bal).reduce((a, k) => a + Math.max(0, -bal[k]), 0);
const transferSum6 = tr.reduce((a, x) => a + x.cents, 0);
check(transferSum6 === payableTotal6,
  'F03：转账金额之和 = 全体应付总额', JSON.stringify({ sum: transferSum6, payable: payableTotal6 }));
// E01 / E02 / E03：单笔结清开关与净额联动
const curBill = S.billsOf(d6.id).filter((b) => b.amountCents === 10000 && b.title === '电费')[0];
const beforeUpdateAt = curBill.updatedAt || 0;
const settledBill = S.setBillSettled(curBill.id, true);
check(!!settledBill && settledBill.settled === true && settledBill.updatedAt >= beforeUpdateAt,
  'E01：标记单笔已结清 → 状态置为已结清且刷新更新时间',
  JSON.stringify({ settled: settledBill && settledBill.settled, updatedAt: settledBill && settledBill.updatedAt }));
const balSettled = S.balances(d6.id);
check(Object.keys(balSettled).every((k) => balSettled[k] === 0),
  'E02：已结清账单不再计入应收/应付', JSON.stringify(balSettled));
const reopened = S.setBillSettled(curBill.id, false);
check(!!reopened && reopened.settled === false && S.balances(d6.id)[h6] === 5000,
  'E03：恢复待结清 → 重新计入净额', JSON.stringify(S.balances(d6.id)));
const st = S.settleAll(d6.id);
check(st.ok === true && S.transfers(d6.id).length === 0, '整寝结清后净额归零', JSON.stringify(st));
const st2 = S.settleAll(d6.id);
check(st2.ok === false && /没有待结清/.test(st2.msg), '无差额重复结清 → 拒绝', st2.msg);

// ============ 7. 类别维护（DEF-05） ============
console.log('\n[7] 类别维护');
const catId = S.cats(d6.id)[0].id;
const ren = S.renameCategory(d6.id, catId, '电费A');
check(ren.ok === true && S.catById(catId).name === '电费A', 'DEF-05：类别重命名成功', ren.msg);
const dupName = S.renameCategory(d6.id, catId, '电费');
const other = S.cats(d6.id).find((c) => c.id !== catId);
const dupName2 = S.renameCategory(d6.id, catId, other.name);
check(dupName2.ok === false && /同名/.test(dupName2.msg), 'DEF-05：同名类别 → 拒绝', dupName2.msg);
const usedCat = S.addCategory(d6.id, '临时类别');
S.addBill({
  dormId: d6.id, title: '引用类别', amountCents: 100, payerId: h6,
  participantIds: [h6, m6], splitMode: 'equal', occurredOn: '2026-12-02',
  categoryId: usedCat.id,
});
const delUsed = S.deleteCategory(d6.id, usedCat.id);
check(delUsed.ok === false && /引用/.test(delUsed.msg), 'DEF-05：被引用的类别不可删除', delUsed.msg);
const freeCat = S.addCategory(d6.id, '可删类别');
const delFree = S.deleteCategory(d6.id, freeCat.id);
check(delFree.ok === true && !S.catById(freeCat.id), 'DEF-05：未被引用的类别可删除', delFree.msg);
S.login(m6);
const memberRen = S.renameCategory(d6.id, catId, '成员改名');
check(memberRen.ok === false && /仅寝室长/.test(memberRen.msg), 'DEF-05：非寝室长维护类别 → 拒绝', memberRen.msg);
S.login(h6);

// ============ 8. 账本快照（DEF-06） ============
console.log('\n[8] 账本快照');
const snap = S.exportLedger();
check(snap.schema === 'g18-ledger/1' && Array.isArray(snap.bills) && snap.bills.length > 0,
  'DEF-06：导出快照结构正确', JSON.stringify({ schema: snap.schema, bills: snap.bills.length }));
check(!snap.bills.some((b) => b.deletedAt), 'DEF-06：快照不含已删除账单', String(snap.bills.length));
const snapshotText = JSON.stringify(snap);
const badImport = S.importLedger({ schema: 'other/9' });
check(badImport.ok === false && /格式/.test(badImport.msg), 'DEF-06：非法快照 → 拒绝', badImport.msg);
const imp = S.importLedger(JSON.parse(snapshotText));
check(imp.ok === true && S.billsOf(d6.id).length > 0, 'DEF-06：快照可回导且数据完整', imp.msg);

// ============ 9. 统计 / 匿名对比 / 月报 ============
console.log('\n[9] 统计与对比');
const s9 = S.stats(d6.id, '2026-12');
check(s9.count >= 1 && s9.total > 0, '统计：按月汇总有数据', JSON.stringify({ count: s9.count, total: s9.total }));
const memberSum9 = s9.byMember.reduce((a, m) => a + m.cents, 0);
check(memberSum9 === s9.total, 'G03：成员分摊金额之和 = 月度总额', JSON.stringify({ memberSum: memberSum9, total: s9.total }));
const cmp = S.anonCompare('2026-12');
check(cmp.ok === true && cmp.rows.every((r) => !r.name), '匿名对比：仅别名不含寝室名', JSON.stringify(cmp.rows?.[0]));
const rep = S.report('2026-12');
check(rep.includes('月报') && rep.includes('未调用外部服务'), '月报：离线模板且声明未调外部模型', rep.slice(0, 80));

// ============ 10. 值日排班与打卡 ============
console.log('\n[10] 值日排班');
S.reset();
const d10 = S.myDorm();
const order10 = d10.dutyOrder.slice();
const from10 = F.today();
const range10 = S.dutyRange(d10.id, from10, F.addDays(from10, 13));
const perMember = {};
range10.forEach((y) => { perMember[y.memberId] = (perMember[y.memberId] || 0) + 1; });
const counts10 = Object.keys(perMember).map((k) => perMember[k]);
const base10 = Math.floor(14 / order10.length);
check(counts10.every((c) => c === base10 || c === base10 + 1) &&
  counts10.filter((c) => c === base10 + 1).length === 14 % order10.length,
  '轮转顺序：14 天内各成员次数均等（相差不超过 1 次）', JSON.stringify(perMember));
const seq10 = range10.map((y) => y.memberId);
const expected10 = [];
for (let i = 0; i < seq10.length; i++) expected10.push(order10[i % order10.length]);
check(seq10.join() === expected10.join(), '轮转顺序：按 dutyOrder 循环取模', seq10.join(','));
const todayRow = range10.filter((y) => y.date === F.today())[0];
S.login(todayRow.memberId);
const ck = S.checkin(todayRow.id);
check(!!ck && ck.done === true, '值日人本人打卡成功', JSON.stringify(ck && ck.done));
// 用他人的值日记录尝试打卡 → 应被 store 层拦截
const otherRow = range10.filter((y) => y.memberId !== todayRow.memberId && !y.done)[0];
const ck2 = S.checkin(otherRow.id);
check(ck2 === null, '非值日人打卡被拒（store 层拦截）', String(ck2));
S.login(order10[0]);
const swap = S.requestSwap(todayRow.id, order10[1]);
check(swap && swap.swap && swap.swap.status === 'pending', '换班申请进入 pending', JSON.stringify(swap && swap.swap));
S.login(order10[1]);
const resp = S.respondSwap(todayRow.id, true);
check(resp && resp.swap.status === 'accepted' && resp.memberId === order10[1],
  '换班同意后该日值日人变更', JSON.stringify(resp && resp.swap));
const before10 = S.myDorm().dutyOrder.slice();
S.reorderDuty(d10.id, order10[1], -1);
check(S.myDorm().dutyOrder[0] === order10[1], '寝室长调整值日顺序即时生效', JSON.stringify(S.myDorm().dutyOrder));
S.reorderDuty(d10.id, order10[1], 1);
check(JSON.stringify(S.myDorm().dutyOrder) === JSON.stringify(before10), '值日顺序可上下还原', JSON.stringify(S.myDorm().dutyOrder));
S.reorderDuty(d10.id, order10[1], 'up');
check(JSON.stringify(S.myDorm().dutyOrder) === JSON.stringify(before10), '非法方向参数被忽略（不破坏队列）', JSON.stringify(S.myDorm().dutyOrder));

// ============ 11. 登录门控（锁定账号） ============
console.log('\n[11] 登录门控');
const admin = S.allUsers().find((u) => u.role === 'admin');
S.lockUser(admin.id, true);
const lockTry = S.login(admin.id);
check(lockTry.ok === false && /锁定/.test(lockTry.msg), '锁定账号拒绝登录', lockTry.msg);
S.lockUser(admin.id, false);
const okLogin = S.login(admin.id);
check(okLogin.ok === true, '解锁后可正常登录', okLogin.msg);

// ============ 12. 边界值专项（对应课程讲义 7.7.2 边界值分析） ============
console.log('\n[12] 边界值专项');
// K01 最小有效金额 1 分
S.reset();
const d12 = S.myDorm();
const h12 = S.me().id;
const m12 = d12.memberIds.filter((id) => id !== h12)[0];
const oneCent = S.addBill({
  dormId: d12.id, title: '最小金额', amountCents: 1, payerId: h12,
  participantIds: [h12], splitMode: 'equal', occurredOn: '2026-12-03',
});
check(oneCent.ok === true && oneCent.bill.splits[0].cents === 1 && sum(oneCent.bill.splits) === 1,
  'K01：最小有效金额 1 分可入账且无浮点误差', JSON.stringify(oneCent.bill && oneCent.bill.splits));
// K02 金额下溢 0.001 元 → 取整 0 分 → 拦截
const subCent = S.addBill({
  dormId: d12.id, title: '下溢', amountCents: 0, payerId: h12,
  participantIds: [h12], splitMode: 'equal', occurredOn: '2026-12-03',
});
check(subCent.ok === false && /金额必须大于 0/.test(subCent.msg), 'K02：金额下溢为 0 分 → 拒绝入账', subCent.msg);
// K03 参与人数取 1 与全寝 4 人
const one = S.computeSplits(10000, [h12], 'equal', [1]);
check(one.length === 1 && one[0].cents === 10000, 'K03：单人承担全额', JSON.stringify(one));
const all = S.computeSplits(10000, d12.memberIds, 'equal', d12.memberIds.map(() => 1));
check(sum(all) === 10000 && all.every((x) => x.cents === 2500),
  'K03：4 人均摊各 2500 分且合计守恒', JSON.stringify(all));
// K04 权重取 0 与极大值
const zeroWeight = S.addBill({
  dormId: d12.id, title: '零权重', amountCents: 10000, payerId: h12,
  participantIds: [h12, m12], splitMode: 'ratio', ratios: [0, 0], occurredOn: '2026-12-03',
});
check(zeroWeight.ok === false && /权重/.test(zeroWeight.msg), 'K04：权重全 0 → 拒绝', zeroWeight.msg);
const hugeWeight = S.computeSplits(10000, [h12, m12], 'ratio', [1000000, 1]);
check(sum(hugeWeight) === 10000 && hugeWeight[0].cents === 10000 && hugeWeight[1].cents === 0,
  'K04：极大权重可计算不溢出（10000/0，余数归小数部分最大者）', JSON.stringify(hugeWeight));
// K05 自定义金额差 1 分
const k05 = S.checkCustomAmounts(10000, [5000, 4999]);
check(k05 !== null && /不符/.test(k05), 'K05：自定义金额差 1 分 → 提示合计不符', String(k05));
// K06 净额差 1 分的转账取整
S.billsOf(d12.id).forEach((b) => S.setBillSettled(b.id, true));
// 室友垫付 1 分且本人不参与 → 室友 +1 分、他人 −1 分，净额差恰为 1 分
S.addBill({
  dormId: d12.id, title: '差一分', amountCents: 1, payerId: m12,
  participantIds: [h12], splitMode: 'equal', occurredOn: '2026-12-04',
});
const balK06 = S.balances(d12.id);
const trK06 = S.transfers(d12.id);
check(trK06.length === 1 && trK06[0].cents === 1 && Number.isInteger(trK06[0].cents) &&
  trK06[0].from === h12 && trK06[0].to === m12,
  'K06：净额差 1 分的转账金额为整数分且方向正确', JSON.stringify(trK06));
check(Object.keys(balK06).reduce((a, k) => a + balK06[k], 0) === 0, 'K06：净额合计仍为 0', JSON.stringify(balK06));

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
