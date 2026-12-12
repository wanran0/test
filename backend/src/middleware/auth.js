import { getDb } from '../db/index.js';
import { verifyToken } from '../utils/token.js';
import { userRepo } from '../models/userRepo.js';

// 校验 Bearer token，注入 req.user
export function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  const decoded = verifyToken(token);
  const user = decoded && userRepo.byId(decoded.uid);
  if (!user) return res.status(401).json({ error: '未认证或 token 无效' });
  req.user = user;
  next();
}

function getMemberInDorm(dormId, userId) {
  return getDb()
    .prepare('SELECT * FROM dorm_member WHERE dorm_id = ? AND user_id = ?')
    .get(dormId, userId);
}

// 校验当前用户是指定寝室成员（dormId 取自路由参数），注入 req.member
export function requireMember(paramName = 'dormId') {
  return (req, res, next) => {
    const dormId = req.params[paramName];
    if (!dormId) return res.status(400).json({ error: '缺少 dormId' });
    const member = getMemberInDorm(dormId, req.user.id);
    if (!member) return res.status(403).json({ error: '非该寝室成员' });
    req.member = member;
    next();
  };
}

// 要求录入权限（宿舍长或有 can_input 的成员）
export function requireInput(req, res, next) {
  if (!req.member) return res.status(403).json({ error: '需要成员身份' });
  if (req.member.role !== 'dorm_head' && !req.member.can_input) {
    return res.status(403).json({ error: '无录入权限' });
  }
  next();
}

// 要求开发组管理员（反馈处理、测评汇总）
export function requireAdmin(req, res, next) {
  if (!req.user) return res.status(401).json({ error: '未认证' });
  if (!req.user.is_admin) return res.status(403).json({ error: '需要开发组管理员权限' });
  next();
}

// 要求指定寝室的宿舍长（公开授权等敏感开关）
export function requireDormHead(paramName = 'dormId') {
  return (req, res, next) => {
    if (!req.member) return res.status(403).json({ error: '需要成员身份' });
    if (req.member.role !== 'dorm_head') {
      return res.status(403).json({ error: '仅宿舍长可执行该操作' });
    }
    next();
  };
}

// 校验当前用户可读取指定账单：需为该寝成员，或开发组管理员。
// 已软删除的账单一律 404（不泄露存在性）。注入 req.expense、req.member。
export function requireExpenseReader(paramName = 'expenseId') {
  return (req, res, next) => {
    const expenseId = req.params[paramName];
    if (!expenseId) return res.status(400).json({ error: '缺少 expenseId' });
    const expense = getDb()
      .prepare('SELECT * FROM expense WHERE id = ? AND deleted_at IS NULL')
      .get(expenseId);
    if (!expense) return res.status(404).json({ error: '费用不存在' });
    const member = getMemberInDorm(expense.dorm_id, req.user.id);
    if (!member && !req.user.is_admin) {
      return res.status(403).json({ error: '非该寝室成员' });
    }
    req.expense = expense;
    req.member = member || null;
    next();
  };
}

// 要求寝室管理者（宿舍长）或开发组管理员：用于类别维护等寝室级写操作
export function requireDormManager(paramName = 'dormId') {
  return (req, res, next) => {
    if (!req.member) return res.status(403).json({ error: '需要成员身份' });
    const isManager = req.member.role === 'dorm_head' || !!req.user.is_admin;
    if (!isManager) {
      return res.status(403).json({ error: '仅宿舍长 / 管理员可维护该寝室配置' });
    }
    next();
  };
}

// 校验当前用户可恢复（撤销删除）指定账单：需为该寝成员，且是垫付人 /
// 宿舍长 / 可编辑成员 / 开发组管理员。允许命中已软删除的账单。
export function requireExpenseRestorer(paramName = 'expenseId') {
  return (req, res, next) => {
    const expenseId = req.params[paramName];
    if (!expenseId) return res.status(400).json({ error: '缺少 expenseId' });
    const expense = getDb().prepare('SELECT * FROM expense WHERE id = ?').get(expenseId);
    if (!expense) return res.status(404).json({ error: '费用不存在' });
    if (!expense.deleted_at) return res.status(400).json({ error: '该账单未被删除，无需恢复' });
    const member = getMemberInDorm(expense.dorm_id, req.user.id);
    if (!member) return res.status(403).json({ error: '非该寝室成员' });
    const isDormHead = member.role === 'dorm_head';
    const canRestore =
      isDormHead || member.can_edit === 1 || expense.payer_member_id === member.id || !!req.user.is_admin;
    if (!canRestore) {
      return res
        .status(403)
        .json({ error: '仅垫付人 / 宿舍长 / 可编辑成员 / 管理员可恢复该账单' });
    }
    req.expense = expense;
    req.member = member;
    req.isDormHead = isDormHead;
    next();
  };
}

// 校验当前用户可维护指定账单：需为该寝成员，且是垫付人 / 宿舍长 /
// 有 can_edit 的成员 / 开发组管理员。注入 req.expense、req.member、req.isDormHead。
export function requireExpenseEditor(paramName = 'expenseId') {
  return (req, res, next) => {
    const expenseId = req.params[paramName];
    if (!expenseId) return res.status(400).json({ error: '缺少 expenseId' });
    const expense = getDb()
      .prepare('SELECT * FROM expense WHERE id = ? AND deleted_at IS NULL')
      .get(expenseId);
    if (!expense) return res.status(404).json({ error: '费用不存在' });
    const member = getMemberInDorm(expense.dorm_id, req.user.id);
    if (!member) return res.status(403).json({ error: '非该寝室成员' });
    const isDormHead = member.role === 'dorm_head';
    const canMaintain =
      isDormHead ||
      member.can_edit === 1 ||
      expense.payer_member_id === member.id ||
      !!req.user.is_admin;
    if (!canMaintain) {
      return res
        .status(403)
        .json({ error: '仅垫付人 / 宿舍长 / 可编辑成员 / 管理员可维护该账单' });
    }
    req.expense = expense;
    req.member = member;
    req.isDormHead = isDormHead;
    next();
  };
}
