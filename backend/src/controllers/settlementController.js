import { expenseRepo } from '../models/expenseRepo.js';
import { settlementRepo } from '../models/settlementRepo.js';
import { memberRepo } from '../models/memberRepo.js';
import { computeBalances, suggestTransfers, isBalanced } from '../services/settleService.js';

function fail(statusCode, message) {
  const e = new Error(message);
  e.statusCode = statusCode;
  return e;
}

// 口径：只有未结清账单进净额池；已结清的账单留在统计里，但不再产生应收应付。
function snapshot(dormId) {
  const expenses = expenseRepo.listUnsettledWithShares(dormId);
  const balances = computeBalances(expenses);
  const members = memberRepo.listByDorm(dormId);
  const nameOf = new Map(members.map((m) => [m.id, m.nickname]));

  const rows = members.map((m) => ({
    memberId: m.id,
    nickname: m.nickname,
    cents: balances.get(m.id) || 0,
  }));
  const transfers = suggestTransfers(balances).map((t) => ({
    from: t.from,
    to: t.to,
    cents: t.cents,
    fromNickname: nameOf.get(t.from) || '',
    toNickname: nameOf.get(t.to) || '',
  }));

  return {
    expenses,
    balances,
    rows,
    transfers,
    unsettledAmountCents: expenses.reduce((a, e) => a + e.amount_cents, 0),
  };
}

// GET /api/dorms/:dormId/balances  —— 净额与最小转账建议
export async function getBalances(req, res) {
  const { expenses, rows, transfers, balances, unsettledAmountCents } = snapshot(req.params.dormId);
  res.json({
    unsettledExpenseCount: expenses.length,
    unsettledAmountCents,
    balances: rows,
    transfers,
    balanced: isBalanced(balances),
  });
}

// GET /api/dorms/:dormId/settlements  —— 结清历史凭证
export async function listSettlements(req, res) {
  res.json({ settlements: settlementRepo.listByDorm(req.params.dormId) });
}

// POST /api/dorms/:dormId/settlements  { note? }  —— 整寝结清：写凭证 + 未结清账单出池
export async function settleAll(req, res) {
  const dormId = req.params.dormId;
  const { expenses, balances, transfers } = snapshot(dormId);

  if (!expenses.length) throw fail(409, '当前没有待结清的账单');
  if (!isBalanced(balances)) {
    throw fail(409, '分摊不守恒（净额合计不为 0），无法结算，请先核对账单');
  }
  if (!transfers.length) throw fail(409, '当前没有待结清的差额');

  const settlement = settlementRepo.create({
    dormId,
    transfers,
    note: req.body?.note,
  });
  res.status(201).json({ settlement });
}
