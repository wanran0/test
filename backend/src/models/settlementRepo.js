import { getDb } from '../db/index.js';
import { newId } from '../utils/ids.js';

export const settlementRepo = {
  byId(id) {
    const db = getDb();
    const settlement = db.prepare('SELECT * FROM settlement WHERE id = ?').get(id);
    if (!settlement) return null;
    settlement.transfers = db
      .prepare('SELECT * FROM settlement_transfer WHERE settlement_id = ?')
      .all(id);
    return settlement;
  },

  listByDorm(dormId) {
    const db = getDb();
    const rows = db
      .prepare('SELECT * FROM settlement WHERE dorm_id = ? ORDER BY created_at DESC')
      .all(dormId);
    const stmt = db.prepare('SELECT * FROM settlement_transfer WHERE settlement_id = ?');
    return rows.map((s) => ({ ...s, transfers: stmt.all(s.id) }));
  },

  // 事务：写结清凭证 + 逐条转账 + 把该寝未结清账单整体标记为已结清
  create({ dormId, transfers, note }) {
    const db = getDb();
    const id = newId();
    db.exec('BEGIN');
    try {
      db.prepare('INSERT INTO settlement (id, dorm_id, note) VALUES (?, ?, ?)').run(
        id,
        dormId,
        note || null
      );
      const ins = db.prepare(
        `INSERT INTO settlement_transfer (id, settlement_id, from_member_id, to_member_id, amount_cents)
         VALUES (?, ?, ?, ?, ?)`
      );
      for (const t of transfers) {
        ins.run(newId(), id, t.from, t.to, t.cents);
      }
      const marked = db
        .prepare(
          `UPDATE expense SET settled = 1, updated_at = datetime('now')
           WHERE dorm_id = ? AND settled = 0`
        )
        .run(dormId);
      db.exec('COMMIT');
      return { ...this.byId(id), settledExpenseCount: marked.changes };
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  },
};
