import { getDb } from '../db/index.js';
import { newId } from '../utils/ids.js';

export const expenseRepo = {
  // 预置水/电类别（导师意见：刨不掉的项目预制在模板，允许再追加自定义）
  seedPresetCategories(dormId) {
    const stmt = getDb().prepare(
      `INSERT OR IGNORE INTO expense_category (id, dorm_id, name, is_preset, default_split_mode)
       VALUES (?, ?, ?, 1, 'equal')`
    );
    for (const name of ['电费', '水费']) stmt.run(newId(), dormId, name);
  },

  listCategories(dormId) {
    return getDb()
      .prepare('SELECT * FROM expense_category WHERE dorm_id = ? ORDER BY is_preset DESC, name')
      .all(dormId);
  },

  addCategory({ dormId, name, defaultSplitMode = 'equal' }) {
    const id = newId();
    getDb()
      .prepare(
        `INSERT INTO expense_category (id, dorm_id, name, is_preset, default_split_mode)
         VALUES (?, ?, ?, 0, ?)`
      )
      .run(id, dormId, name, defaultSplitMode);
    return getDb().prepare('SELECT * FROM expense_category WHERE id = ?').get(id);
  },

  // 类别重命名（DEF-05）：同寝同名不允许，避免统计口径出现两个同名类别
  renameCategory({ dormId, categoryId, name }) {
    const db = getDb();
    const cat = db.prepare('SELECT * FROM expense_category WHERE id = ? AND dorm_id = ?').get(categoryId, dormId);
    if (!cat) return null;
    const dup = db
      .prepare('SELECT id FROM expense_category WHERE dorm_id = ? AND name = ? AND id <> ?')
      .get(dormId, name, categoryId);
    if (dup) return { conflict: true };
    db.prepare('UPDATE expense_category SET name = ? WHERE id = ?').run(name, categoryId);
    return db.prepare('SELECT * FROM expense_category WHERE id = ?').get(categoryId);
  },

  // 类别删除（DEF-05）：仍被账单引用时禁止删除，避免账单失去类别归属
  deleteCategory({ dormId, categoryId }) {
    const db = getDb();
    const cat = db.prepare('SELECT * FROM expense_category WHERE id = ? AND dorm_id = ?').get(categoryId, dormId);
    if (!cat) return null;
    const used = db
      .prepare('SELECT COUNT(*) AS n FROM expense WHERE category_id = ? AND deleted_at IS NULL')
      .get(categoryId).n;
    if (used > 0) return { inUse: true, used };
    db.prepare('DELETE FROM expense_category WHERE id = ?').run(categoryId);
    return cat;
  },

  // 事务写入 expense + 计算好的 shares
  createWithShares({ expense, shares }) {
    const db = getDb();
    const expenseId = newId();
    db.exec('BEGIN');
    try {
      db.prepare(
        `INSERT INTO expense (id, dorm_id, category_id, title, amount_cents, payer_member_id, split_mode, occurred_on, note)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        expenseId,
        expense.dormId,
        expense.categoryId || null,
        expense.title,
        expense.amountCents,
        expense.payerMemberId,
        expense.splitMode,
        expense.occurredOn,
        expense.note || null
      );
      const ins = db.prepare(
        `INSERT INTO expense_share (id, expense_id, dorm_member_id, weight, share_cents)
         VALUES (?, ?, ?, ?, ?)`
      );
      for (const s of shares) {
        ins.run(newId(), expenseId, s.memberId, s.weight ?? 1, s.shareCents);
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    return this.byId(expenseId);
  },

  byId(id) {
    const db = getDb();
    const expense = db
      .prepare('SELECT * FROM expense WHERE id = ? AND deleted_at IS NULL')
      .get(id);
    if (!expense) return null;
    expense.shares = db
      .prepare('SELECT * FROM expense_share WHERE expense_id = ? ORDER BY rowid')
      .all(id);
    return expense;
  },

  // 含已软删除的账单（撤销、404 判定用）
  byIdIncludingDeleted(id) {
    const db = getDb();
    const expense = db.prepare('SELECT * FROM expense WHERE id = ?').get(id);
    if (!expense) return null;
    expense.shares = db.prepare('SELECT * FROM expense_share WHERE expense_id = ? ORDER BY rowid').all(id);
    return expense;
  },

  // 事务：改账单主体 + 整批替换分摊明细（明细必须整体重算，不做逐行 patch）
  // settled 显式传入：金额/参与人/分摊方式变化时把已结清账单退回待结清（DEF-01）
  updateWithShares({ id, expense, shares, settled }) {
    const db = getDb();
    db.exec('BEGIN');
    try {
      db.prepare(
        `UPDATE expense
            SET category_id = ?, title = ?, amount_cents = ?, payer_member_id = ?,
                split_mode = ?, occurred_on = ?, note = ?, updated_at = datetime('now'),
                settled = COALESCE(?, settled)
          WHERE id = ?`
      ).run(
        expense.categoryId ?? null,
        expense.title,
        expense.amountCents,
        expense.payerMemberId,
        expense.splitMode,
        expense.occurredOn,
        expense.note ?? null,
        settled === undefined ? null : settled ? 1 : 0,
        id
      );
      db.prepare('DELETE FROM expense_share WHERE expense_id = ?').run(id);
      const ins = db.prepare(
        `INSERT INTO expense_share (id, expense_id, dorm_member_id, weight, share_cents)
         VALUES (?, ?, ?, ?, ?)`
      );
      for (const s of shares) {
        ins.run(newId(), id, s.memberId, s.weight ?? 1, s.shareCents);
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    return this.byId(id);
  },

  // 软删除：写入 deleted_at，分摊明细保留以便撤销（DEF-04）。
  // 返回被删的完整账单（含 shares），便于客户端提示与撤销。
  remove(id) {
    const existing = this.byIdIncludingDeleted(id);
    if (!existing || existing.deleted_at) return null;
    getDb()
      .prepare("UPDATE expense SET deleted_at = datetime('now'), updated_at = datetime('now') WHERE id = ?")
      .run(id);
    return existing;
  },

  // 撤销软删除：还原账单与分摊明细
  restore(id) {
    const existing = this.byIdIncludingDeleted(id);
    if (!existing || !existing.deleted_at) return null;
    getDb()
      .prepare("UPDATE expense SET deleted_at = NULL, updated_at = datetime('now') WHERE id = ?")
      .run(id);
    return this.byId(id);
  },

  // 单笔结清开关（幂等）：settled=1 的账单不再进入净额池
  setSettled(id, settled) {
    getDb()
      .prepare(`UPDATE expense SET settled = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(settled ? 1 : 0, id);
    return this.byId(id);
  },

  // 结算用：该寝未结清账单及其分摊明细
  listUnsettledWithShares(dormId) {
    const db = getDb();
    const rows = db
      .prepare('SELECT * FROM expense WHERE dorm_id = ? AND settled = 0 AND deleted_at IS NULL ORDER BY occurred_on')
      .all(dormId);
    const stmt = db.prepare('SELECT * FROM expense_share WHERE expense_id = ? ORDER BY rowid');
    return rows.map((e) => ({ ...e, shares: stmt.all(e.id) }));
  },

  listByDorm(dormId) {
    return getDb()
      .prepare('SELECT * FROM expense WHERE dorm_id = ? AND deleted_at IS NULL ORDER BY occurred_on DESC')
      .all(dormId);
  },

  // 统计用聚合：单寝按类别合计（可限定 YYYY-MM）
  sumByCategory(dormId, month = null) {
    return getDb()
      .prepare(
        `SELECT COALESCE(c.name, '未分类') AS name, SUM(e.amount_cents) AS total_cents,
                COUNT(*) AS entries
         FROM expense e LEFT JOIN expense_category c ON c.id = e.category_id
         WHERE e.dorm_id = ? AND e.deleted_at IS NULL AND (? IS NULL OR substr(e.occurred_on,1,7) = ?)
         GROUP BY c.name ORDER BY total_cents DESC`
      )
      .all(dormId, month, month);
  },

  // 统计用聚合：单寝按月合计
  sumMonthly(dormId) {
    return getDb()
      .prepare(
        `SELECT substr(occurred_on, 1, 7) AS month, SUM(amount_cents) AS total_cents
         FROM expense WHERE dorm_id = ? AND deleted_at IS NULL GROUP BY month ORDER BY month`
      )
      .all(dormId);
  },

  // 匿名对比用：仅已授权寝室的总额与人数（用子查询避免 join 放大）
  sumsForConsentedDorms() {
    return getDb()
      .prepare(
        `SELECT d.id AS dorm_id, d.gender,
                (SELECT COUNT(*) FROM dorm_member m WHERE m.dorm_id = d.id) AS member_count,
                (SELECT COALESCE(SUM(e.amount_cents), 0) FROM expense e WHERE e.dorm_id = d.id AND e.deleted_at IS NULL) AS total_cents,
                (SELECT COUNT(*) FROM expense e WHERE e.dorm_id = d.id AND e.deleted_at IS NULL) AS expense_count
         FROM dorm d WHERE d.report_consent = 1 ORDER BY d.id`
      )
      .all();
  },

  // 匿名对比用：已授权寝室的月度总额（供人均月度趋势与均值）
  monthlyForConsentedDorms() {
    return getDb()
      .prepare(
        `SELECT e.dorm_id, substr(e.occurred_on, 1, 7) AS month, SUM(e.amount_cents) AS total_cents
         FROM expense e
         WHERE e.dorm_id IN (SELECT id FROM dorm WHERE report_consent = 1) AND e.deleted_at IS NULL
         GROUP BY e.dorm_id, month ORDER BY month`
      )
      .all();
  },
};
