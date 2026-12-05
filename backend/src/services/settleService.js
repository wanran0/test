// 结算服务：净额与最小转账建议。纯函数，不碰数据库，便于单测。
// 口径与小程序 utils/store.js 保持一致：仅未结清账单产生净额，
// 垫付人记 +amount_cents，每位参与人记 -share_cents，合计恒为 0。

/**
 * 由未结清账单计算每位成员的净额（分）。正数=应收，负数=应付。
 * @param {Array<{payer_member_id: string, amount_cents: number,
 *                shares: Array<{dorm_member_id: string, share_cents: number}>}>} expenses
 * @returns {Map<string, number>} memberId -> 净额(分)
 */
export function computeBalances(expenses) {
  const map = new Map();
  const add = (memberId, cents) => map.set(memberId, (map.get(memberId) || 0) + cents);
  for (const e of expenses) {
    add(e.payer_member_id, e.amount_cents);
    for (const s of e.shares) add(s.dorm_member_id, -s.share_cents);
  }
  return map;
}

/**
 * 贪心最小转账：每次让当前最大债务人向最大债权人支付 min(债务, 债权)，
 * 直到两边都清空。金额为整数分，输出条数通常远小于成员数。
 * @param {Map<string, number>} balances computeBalances 的结果
 * @returns {Array<{from: string, to: string, cents: number}>}
 */
export function suggestTransfers(balances) {
  const debt = [];
  const cred = [];
  for (const [memberId, cents] of balances) {
    if (cents < 0) debt.push({ memberId, cents: -cents });
    else if (cents > 0) cred.push({ memberId, cents });
  }
  // 金额降序；同额按 id 升序，保证同样输入得到同样输出
  const byCents = (a, b) => b.cents - a.cents || (a.memberId < b.memberId ? -1 : 1);
  debt.sort(byCents);
  cred.sort(byCents);

  const out = [];
  let i = 0;
  let j = 0;
  while (i < debt.length && j < cred.length) {
    const pay = Math.min(debt[i].cents, cred[j].cents);
    if (pay > 0) out.push({ from: debt[i].memberId, to: cred[j].memberId, cents: pay });
    debt[i].cents -= pay;
    cred[j].cents -= pay;
    if (debt[i].cents === 0) i++;
    if (cred[j].cents === 0) j++;
  }
  return out;
}

/** 守恒校验：净额合计必须为 0，否则说明分摊明细与总额对不上，不能结算 */
export function isBalanced(balances) {
  let sum = 0;
  for (const cents of balances.values()) sum += cents;
  return sum === 0;
}
