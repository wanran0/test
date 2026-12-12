import { expenseRepo } from '../models/expenseRepo.js';
import { memberRepo } from '../models/memberRepo.js';
import { computeShares } from '../services/splitService.js';
import { yuanToCents } from '../utils/money.js';
import { getDb } from '../db/index.js';

// GET /api/dorms/:dormId/categories
export async function listCategories(req, res) {
  res.json({ categories: expenseRepo.listCategories(req.params.dormId) });
}

// POST /api/dorms/:dormId/categories  { name, defaultSplitMode }
export async function addCategory(req, res) {
  if (!req.body.name) {
    const e = new Error('缺少类别名称 name');
    e.statusCode = 400;
    throw e;
  }
  const category = expenseRepo.addCategory({
    dormId: req.params.dormId,
    name: req.body.name,
    defaultSplitMode: req.body.defaultSplitMode,
  });
  res.status(201).json({ category });
}

// POST /api/dorms/:dormId/expenses
// { title, amountYuan|amountCents, payerMemberId, splitMode, participants?, categoryId?, occurredOn, note }
export async function createExpense(req, res) {
  const dormId = req.params.dormId;
  const b = req.body || {};

  const amountCents =
    b.amountCents != null ? Number(b.amountCents) : yuanToCents(b.amountYuan);
  // DEF-02：金额必须为大于 0 的整数分，0 元账单不再允许入账
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    const e = new Error('金额无效：需为大于 0 的整数分（amountYuan 或 amountCents）');
    e.statusCode = 400;
    throw e;
  }

  const splitMode = b.splitMode || 'equal';
  if (!SPLIT_MODES.includes(splitMode)) {
    const e = new Error('splitMode 只能是 equal / ratio / designated');
    e.statusCode = 400;
    throw e;
  }

  // 默认全体寝室成员均摊
  let participants = b.participants;
  if (!participants || participants.length === 0) {
    participants = memberRepo.listByDorm(dormId).map((m) => ({ memberId: m.id }));
  }

  // DEF-02：参与人必须属于该寝室，且不能重复
  const memberIds = new Set(memberRepo.listByDorm(dormId).map((m) => m.id));
  if (new Set(participants.map((p) => p.memberId)).size !== participants.length) {
    const e = new Error('参与分摊的成员不能重复');
    e.statusCode = 400;
    throw e;
  }
  for (const p of participants) {
    if (!memberIds.has(p.memberId)) {
      const e = new Error('参与分摊的成员必须属于该寝室');
      e.statusCode = 400;
      throw e;
    }
  }

  const payerMemberId = b.payerMemberId || req.member.id;
  if (!memberIds.has(payerMemberId)) {
    const e = new Error('垫付人必须是该寝室成员');
    e.statusCode = 400;
    throw e;
  }

  if (b.categoryId) {
    const cat = getDb()
      .prepare('SELECT id FROM expense_category WHERE id = ? AND dorm_id = ?')
      .get(b.categoryId, dormId);
    if (!cat) {
      const e = new Error('类别不属于该寝室');
      e.statusCode = 400;
      throw e;
    }
  }

  const shares = computeShares({ amountCents, mode: splitMode, participants });

  const created = expenseRepo.createWithShares({
    expense: {
      dormId,
      categoryId: b.categoryId || null,
      title: b.title || '未命名支出',
      amountCents,
      payerMemberId,
      splitMode,
      occurredOn: b.occurredOn || new Date().toISOString().slice(0, 10),
      note: b.note,
    },
    shares: shares.map((s, i) => ({ ...s, weight: participants[i]?.weight ?? 1 })),
  });

  res.status(201).json({ expense: created });
}

// GET /api/dorms/:dormId/expenses
export async function listExpenses(req, res) {
  res.json({ expenses: expenseRepo.listByDorm(req.params.dormId) });
}

// GET /api/expenses/:expenseId
// DEF-03：归属校验由 requireExpenseReader 中间件完成（同寝成员或管理员可读，
// 跨寝访问 403，已删除账单 404）
export async function getExpense(req, res) {
  const expense = expenseRepo.byId(req.params.expenseId);
  if (!expense) {
    const e = new Error('费用不存在');
    e.statusCode = 404;
    throw e;
  }
  res.json({ expense });
}

const SPLIT_MODES = ['equal', 'ratio', 'designated'];

function fail(statusCode, message) {
  const e = new Error(message);
  e.statusCode = statusCode;
  return e;
}

// PATCH /api/expenses/:expenseId
// 可改：title / amountCents|amountYuan / categoryId / payerMemberId / splitMode /
//       participants / occurredOn / note（都可省略，省略即沿用原值）
// 权限已由 requireExpenseEditor 把关；改金额/参与人/方式会重算分摊明细。
export async function updateExpense(req, res) {
  const current = expenseRepo.byId(req.params.expenseId);
  if (!current) throw fail(404, '费用不存在');
  const b = req.body || {};
  const isHead = !!req.isDormHead;

  const amountCents =
    b.amountCents != null ? Number(b.amountCents)
    : b.amountYuan != null ? yuanToCents(b.amountYuan)
    : current.amount_cents;
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    throw fail(400, '金额无效：需为大于 0 的整数分（amountCents 或 amountYuan）');
  }

  const splitMode = b.splitMode || current.split_mode;
  if (!SPLIT_MODES.includes(splitMode)) {
    throw fail(400, 'splitMode 只能是 equal / ratio / designated');
  }

  const title = b.title != null ? String(b.title).trim() : current.title;
  if (!title) throw fail(400, '事由 title 不能为空');

  // 参与人：显式传 participants 用新的，否则沿用现有分摊明细（权重/指定金额一并沿用）
  const participantsProvided = Array.isArray(b.participants) && b.participants.length > 0;
  const participants = participantsProvided
    ? b.participants.map((p) => ({ memberId: p.memberId, weight: p.weight, cents: p.cents }))
    : current.shares.map((s) => ({
        memberId: s.dorm_member_id,
        weight: s.weight,
        cents: s.share_cents,
      }));

  const memberIds = new Set(memberRepo.listByDorm(current.dorm_id).map((m) => m.id));
  const payerMemberId = b.payerMemberId || current.payer_member_id;
  if (!memberIds.has(payerMemberId)) throw fail(400, '垫付人必须是该寝室成员');
  if (new Set(participants.map((p) => p.memberId)).size !== participants.length) {
    throw fail(400, '参与分摊的成员不能重复');
  }
  for (const p of participants) {
    if (!memberIds.has(p.memberId)) throw fail(400, '参与分摊的成员必须属于该寝室');
  }

  if (b.categoryId) {
    const cat = getDb()
      .prepare('SELECT id FROM expense_category WHERE id = ? AND dorm_id = ?')
      .get(b.categoryId, current.dorm_id);
    if (!cat) throw fail(400, '类别不属于该寝室');
  }

  // 与小程序一致：比例 / 指定金额分摊只有宿舍长能改动
  const amountChanged = amountCents !== current.amount_cents;
  const modeChanged = splitMode !== current.split_mode;
  if (splitMode !== 'equal' && !isHead && (amountChanged || modeChanged || participantsProvided)) {
    throw fail(403, '仅宿舍长可设定比例 / 指定金额分摊');
  }

  const shares = computeShares({ amountCents, mode: splitMode, participants });

  // DEF-01：金额 / 参与人 / 分摊方式发生变化时，已结清账单退回待结清，
  // 避免「金额变了但仍标记已结清」造成账目状态与实际不符。
  // 参与人按成员集合比较，顺序变化不算改动。
  const oldMembers = current.shares.map((s) => s.dorm_member_id).sort();
  const newMembers = participants.map((p) => p.memberId).sort();
  const membersChanged =
    oldMembers.length !== newMembers.length || oldMembers.some((id, i) => id !== newMembers[i]);
  const moneyChanged = amountCents !== current.amount_cents || splitMode !== current.split_mode || membersChanged;
  const settledReset = moneyChanged && current.settled === 1;

  const updated = expenseRepo.updateWithShares({
    id: current.id,
    expense: {
      categoryId: b.categoryId !== undefined ? b.categoryId : current.category_id,
      title,
      amountCents,
      payerMemberId,
      splitMode,
      occurredOn: b.occurredOn || current.occurred_on,
      note: b.note !== undefined ? b.note : current.note,
    },
    shares: shares.map((s, i) => ({ ...s, weight: participants[i]?.weight ?? 1 })),
    settled: settledReset ? false : undefined,
  });

  res.json({ expense: updated, settledReset });
}

// POST /api/expenses/:expenseId/restore —— 撤销软删除（DEF-04）
export async function restoreExpense(req, res) {
  const restored = expenseRepo.restore(req.params.expenseId);
  if (!restored) throw fail(404, '费用不存在或未被删除');
  res.json({ ok: true, expense: restored });
}

// PATCH /api/dorms/:dormId/categories/:categoryId —— 类别重命名（DEF-05）
export async function renameCategory(req, res) {
  const name = (req.body && req.body.name ? String(req.body.name) : '').trim();
  if (!name) throw fail(400, '缺少类别名称 name');
  const result = expenseRepo.renameCategory({
    dormId: req.params.dormId,
    categoryId: req.params.categoryId,
    name,
  });
  if (!result) throw fail(404, '类别不存在');
  if (result.conflict) throw fail(409, '同寝室已存在同名类别');
  res.json({ category: result });
}

// DELETE /api/dorms/:dormId/categories/:categoryId —— 类别删除（DEF-05）
export async function deleteCategory(req, res) {
  const result = expenseRepo.deleteCategory({
    dormId: req.params.dormId,
    categoryId: req.params.categoryId,
  });
  if (!result) throw fail(404, '类别不存在');
  if (result.inUse) throw fail(409, `该类别仍被 ${result.used} 笔账单引用，无法删除`);
  res.json({ ok: true, category: result });
}

// DELETE /api/expenses/:expenseId  —— 软删除（DEF-04）：置 deleted_at，
// 分摊明细保留以便 POST /expenses/:expenseId/restore 撤销
export async function deleteExpense(req, res) {
  const removed = expenseRepo.remove(req.params.expenseId);
  if (!removed) throw fail(404, '费用不存在或已被删除');
  res.json({ ok: true, expense: removed });
}

// PATCH /api/expenses/:expenseId/settled  { settled: boolean }  —— 单笔结清开关（幂等）
export async function setSettled(req, res) {
  const b = req.body || {};
  if (typeof b.settled !== 'boolean') throw fail(400, 'settled 必须是布尔值');
  const updated = expenseRepo.setSettled(req.params.expenseId, b.settled);
  if (!updated) throw fail(404, '费用不存在');
  res.json({ expense: updated });
}
