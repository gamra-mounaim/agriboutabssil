import { Pool, PoolClient, types } from 'pg';
import { AsyncLocalStorage } from 'node:async_hooks';
import 'dotenv/config';

// Parse PostgreSQL NUMERIC/DECIMAL (OID 1700) as JavaScript numbers so exact DB precision
// works seamlessly without string concatenation bugs.
types.setTypeParser(1700, (val: string | null) => (val === null ? null : parseFloat(val)));

if (!process.env.DATABASE_URL) {
  console.warn("WARNING: DATABASE_URL is not set. Defaulting to local PostgreSQL defaults.");
} else {
  console.log("DATABASE_URL found. Length:", process.env.DATABASE_URL.length);
}

const isLocalDb = (() => {
  const urlStr = process.env.DATABASE_URL?.trim();
  if (!urlStr) return true;
  try {
    const parsed = new URL(urlStr);
    return parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '::1';
  } catch {
    return /^postgres(ql)?:\/\/[^/]*@(localhost|127\.0\.0\.1)(:|\/|$)/i.test(urlStr);
  }
})();

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: Number(process.env.PG_POOL_MAX) || 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
  ssl: isLocalDb
    ? false
    : {
        rejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED !== 'false',
      },
});

pool.on('error', (err) => {
  console.error('Unexpected PostgreSQL pool error (idle client):', err);
});

const txStorage = new AsyncLocalStorage<PoolClient>();

function convertQuery(sql: string) {
  if (!sql.includes('?')) return sql;
  let i = 1;
  const existingParams = sql.match(/\$(\d+)/g);
  if (existingParams) {
    const maxIndex = Math.max(...existingParams.map(p => parseInt(p.slice(1), 10)));
    i = maxIndex + 1;
  }
  // Safer replace: ignores ? inside single quotes (handles SQL escaped quotes '')
  return sql.replace(/('(?:[^']|'')*')|\?/g, (match, quoted) => {
    if (quoted) return quoted;
    return `$${i++}`;
  });
}

const getExecutor = () => txStorage.getStore() || pool;

const db = {
  prepare: (sql: string) => {
    const pgSql = convertQuery(sql);
    return {
      all: async (...params: any[]) => {
        const { rows } = await getExecutor().query(pgSql, params);
        return rows;
      },
      get: async (...params: any[]) => {
        const { rows } = await getExecutor().query(pgSql, params);
        return rows[0];
      },
      run: async (...params: any[]) => {
        const result = await getExecutor().query(pgSql, params);
        return result;
      }
    };
  },
  // Direct pool execution (bypasses active tx — useful for non-critical audit logs/notifications)
  poolPrepare: (sql: string) => {
    const pgSql = convertQuery(sql);
    return {
      all: async (...params: any[]) => {
        const { rows } = await pool.query(pgSql, params);
        return rows;
      },
      get: async (...params: any[]) => {
        const { rows } = await pool.query(pgSql, params);
        return rows[0];
      },
      run: async (...params: any[]) => {
        const result = await pool.query(pgSql, params);
        return result;
      }
    };
  },
  exec: async (sql: string) => {
    await getExecutor().query(sql);
  },
  // True ACID transaction support: routes all db.prepare() calls inside callback through the same PoolClient
  transaction: async <T = void>(callback: (client: PoolClient) => Promise<T>): Promise<T> => {
    const existingClient = txStorage.getStore();
    if (existingClient) {
      return callback(existingClient);
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await txStorage.run(client, () => callback(client));
      await client.query('COMMIT');
      return result;
    } catch (e) {
      try {
        await client.query('ROLLBACK');
      } catch (rbErr) {
        console.error("Rollback error:", rbErr);
      }
      throw e;
    } finally {
      client.release();
    }
  }
};

export async function initDb() {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT UNIQUE,
      password TEXT,
      role TEXT DEFAULT 'staff',
      email TEXT,
      permissions TEXT,
      session_version INTEGER DEFAULT 1,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS categories (
      id TEXT PRIMARY KEY,
      name TEXT UNIQUE,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS suppliers (
      id TEXT PRIMARY KEY,
      name TEXT,
      email TEXT,
      phone TEXT,
      address TEXT,
      debt REAL DEFAULT 0,
      due_date TEXT,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS products (
      id TEXT PRIMARY KEY,
      name TEXT,
      price REAL,
      cost_price REAL,
      qty INTEGER,
      min_stock INTEGER DEFAULT 5,
      barcode TEXT,
      category_id TEXT,
      supplier TEXT,
      supplier_id TEXT,
      is_archived BOOLEAN DEFAULT FALSE,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (category_id) REFERENCES categories (id) ON DELETE SET NULL,
      FOREIGN KEY (supplier_id) REFERENCES suppliers (id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      type TEXT, 
      title TEXT,
      message TEXT,
      is_read INTEGER DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS backup_history (
      id TEXT PRIMARY KEY,
      filename TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS customers (
      id TEXT PRIMARY KEY,
      name TEXT,
      email TEXT,
      phone TEXT,
      address TEXT,
      debt REAL DEFAULT 0,
      due_date TEXT,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS sales (
      id TEXT PRIMARY KEY,
      invoice_number INTEGER,
      total REAL,
      check_amount REAL,
      subtotal REAL,
      discount REAL DEFAULT 0,
      payment_method TEXT,
      customer_id TEXT,
      customer_name TEXT,
      staff_id TEXT,
      check_number TEXT,
      check_owner TEXT,
      check_due_date TIMESTAMP,
      check_status TEXT DEFAULT 'PENDING',
      date TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (customer_id) REFERENCES customers (id),
      FOREIGN KEY (staff_id) REFERENCES users (id)
    );

    CREATE TABLE IF NOT EXISTS sale_items (
      id SERIAL PRIMARY KEY,
      sale_id TEXT,
      product_id TEXT,
      name TEXT,
      price REAL,
      qty INTEGER,
      FOREIGN KEY (sale_id) REFERENCES sales (id) ON DELETE CASCADE,
      FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS payments (
      id TEXT PRIMARY KEY,
      customer_id TEXT,
      amount REAL,
      staff_id TEXT,
      payment_method TEXT DEFAULT 'CASH',
      check_number TEXT,
      check_due_date TIMESTAMP,
      check_owner TEXT,
      check_status TEXT DEFAULT 'PENDING',
      date TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (customer_id) REFERENCES customers (id),
      FOREIGN KEY (staff_id) REFERENCES users (id)
    );

    CREATE TABLE IF NOT EXISTS stock_movements (
      id TEXT PRIMARY KEY,
      product_id TEXT,
      product_name TEXT,
      type TEXT, 
      quantity INTEGER,
      reason TEXT,
      timestamp TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      actor TEXT,
      FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS customer_history (
      id TEXT PRIMARY KEY,
      customer_id TEXT,
      type TEXT,
      amount REAL,
      description TEXT,
      payment_method TEXT DEFAULT 'CASH',
      check_number TEXT,
      check_due_date TIMESTAMP,
      check_owner TEXT,
      check_status TEXT DEFAULT 'PENDING',
      date TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (customer_id) REFERENCES customers (id)
    );

    CREATE TABLE IF NOT EXISTS activity_log (
      id TEXT PRIMARY KEY,
      type TEXT, 
      action TEXT, 
      details TEXT,
      actor_id TEXT,
      actor_name TEXT,
      timestamp TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS settings (
      id TEXT PRIMARY KEY,
      shop_name TEXT,
      shop_address TEXT,
      shop_phone TEXT,
      auto_backup BOOLEAN DEFAULT TRUE,
      seasonal_theme TEXT DEFAULT 'auto',
      seasonal_effects BOOLEAN DEFAULT TRUE,
      seasonal_invoice_greeting BOOLEAN DEFAULT TRUE,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS supplier_history (
      id TEXT PRIMARY KEY,
      supplier_id TEXT,
      type TEXT,
      amount REAL,
      description TEXT,
      payment_method TEXT DEFAULT 'CASH',
      check_number TEXT,
      check_due_date TIMESTAMP,
      check_owner TEXT,
      check_status TEXT DEFAULT 'PENDING',
      date TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (supplier_id) REFERENCES suppliers (id)
    );

    CREATE TABLE IF NOT EXISTS google_auth (
      id TEXT PRIMARY KEY,
      tokens TEXT,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS draft_sales (
      id TEXT PRIMARY KEY,
      customer_id TEXT,
      customer_name TEXT,
      cart_data TEXT,
      discount REAL,
      payment_method TEXT,
      total REAL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS product_lots (
      id TEXT PRIMARY KEY,
      product_id TEXT NOT NULL,
      qty REAL NOT NULL,
      cost_price REAL NOT NULL,
      supplier TEXT,
      supplier_id TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS customer_returns (
      id TEXT PRIMARY KEY,
      customer_id TEXT,
      customer_name TEXT,
      product_id TEXT,
      product_name TEXT,
      qty REAL NOT NULL,
      price REAL NOT NULL,
      cost_price REAL DEFAULT 0,
      total_refund REAL NOT NULL,
      profit_loss REAL DEFAULT 0,
      action TEXT DEFAULT 'debt',
      description TEXT,
      actor TEXT,
      date TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS financial_reports_archive (
      id TEXT PRIMARY KEY,
      period_type TEXT NOT NULL,
      year INTEGER NOT NULL,
      month INTEGER,
      period_key TEXT UNIQUE NOT NULL,
      status TEXT DEFAULT 'final',
      total_revenue DOUBLE PRECISION DEFAULT 0,
      gross_sales DOUBLE PRECISION DEFAULT 0,
      total_returns DOUBLE PRECISION DEFAULT 0,
      total_discount DOUBLE PRECISION DEFAULT 0,
      net_profit DOUBLE PRECISION DEFAULT 0,
      profit_margin DOUBLE PRECISION DEFAULT 0,
      transactions_count INTEGER DEFAULT 0,
      returns_count INTEGER DEFAULT 0,
      avg_basket DOUBLE PRECISION DEFAULT 0,
      cash_sales DOUBLE PRECISION DEFAULT 0,
      card_sales DOUBLE PRECISION DEFAULT 0,
      check_sales DOUBLE PRECISION DEFAULT 0,
      debt_sales DOUBLE PRECISION DEFAULT 0,
      customer_payments DOUBLE PRECISION DEFAULT 0,
      supplier_payments DOUBLE PRECISION DEFAULT 0,
      damages_loss DOUBLE PRECISION DEFAULT 0,
      damages_count INTEGER DEFAULT 0,
      net_cash_flow DOUBLE PRECISION DEFAULT 0,
      profit_breakdown TEXT,
      top_products TEXT,
      top_customers TEXT,
      monthly_breakdown TEXT,
      notes TEXT DEFAULT '',
      generated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  try {
    await db.exec(`
      ALTER TABLE financial_reports_archive
        ALTER COLUMN total_revenue TYPE DOUBLE PRECISION,
        ALTER COLUMN gross_sales TYPE DOUBLE PRECISION,
        ALTER COLUMN total_returns TYPE DOUBLE PRECISION,
        ALTER COLUMN total_discount TYPE DOUBLE PRECISION,
        ALTER COLUMN net_profit TYPE DOUBLE PRECISION,
        ALTER COLUMN profit_margin TYPE DOUBLE PRECISION,
        ALTER COLUMN avg_basket TYPE DOUBLE PRECISION,
        ALTER COLUMN cash_sales TYPE DOUBLE PRECISION,
        ALTER COLUMN card_sales TYPE DOUBLE PRECISION,
        ALTER COLUMN check_sales TYPE DOUBLE PRECISION,
        ALTER COLUMN debt_sales TYPE DOUBLE PRECISION,
        ALTER COLUMN customer_payments TYPE DOUBLE PRECISION,
        ALTER COLUMN supplier_payments TYPE DOUBLE PRECISION,
        ALTER COLUMN damages_loss TYPE DOUBLE PRECISION,
        ALTER COLUMN net_cash_flow TYPE DOUBLE PRECISION;
    `);
  } catch (e) {}

  try {
    await db.prepare('ALTER TABLE sales ADD COLUMN invoice_number INTEGER').run();
  } catch (e) {}

  try {
    await db.prepare('ALTER TABLE suppliers ADD COLUMN due_date TEXT').run();
  } catch (e) {}

  try {
    await db.prepare("ALTER TABLE settings ADD COLUMN IF NOT EXISTS seasonal_theme TEXT DEFAULT 'auto'").run();
  } catch (e) {}
  try {
    await db.prepare('ALTER TABLE settings ADD COLUMN IF NOT EXISTS seasonal_effects BOOLEAN DEFAULT TRUE').run();
  } catch (e) {}
  try {
    await db.prepare('ALTER TABLE settings ADD COLUMN IF NOT EXISTS seasonal_invoice_greeting BOOLEAN DEFAULT TRUE').run();
  } catch (e) {}

  try {
    await db.prepare('ALTER TABLE users ADD COLUMN session_version INTEGER DEFAULT 1').run();
  } catch (e) {}

  // Convert qty to REAL to support decimals (kg, liters, etc.)
  try {
    await db.prepare('ALTER TABLE products ALTER COLUMN qty TYPE REAL').run();
  } catch (e) {}
  try {
    await db.prepare('ALTER TABLE sale_items ALTER COLUMN qty TYPE REAL').run();
  } catch (e) {}
  try {
    await db.prepare('ALTER TABLE stock_movements ALTER COLUMN quantity TYPE REAL').run();
  } catch (e) {}

  for (const ddl of [
    "ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS cost_price REAL DEFAULT 0",
    "ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS cost_price REAL",
    "ALTER TABLE sales ADD COLUMN IF NOT EXISTS check_status TEXT DEFAULT 'PENDING'",
    "ALTER TABLE sales ADD COLUMN IF NOT EXISTS check_due_date TIMESTAMP",
    "ALTER TABLE sales ADD COLUMN IF NOT EXISTS check_amount REAL",
    "ALTER TABLE payments ADD COLUMN IF NOT EXISTS check_status TEXT DEFAULT 'PENDING'",
    "ALTER TABLE supplier_history ADD COLUMN IF NOT EXISTS check_status TEXT DEFAULT 'PENDING'",
    "ALTER TABLE customer_history ADD COLUMN IF NOT EXISTS check_status TEXT DEFAULT 'PENDING'",
    "ALTER TABLE sales ADD COLUMN IF NOT EXISTS cash_amount NUMERIC(14, 2) DEFAULT 0",
    "ALTER TABLE sales ADD COLUMN IF NOT EXISTS debt_amount NUMERIC(14, 2) DEFAULT 0",
    "ALTER TABLE settings ADD COLUMN IF NOT EXISTS auto_backup BOOLEAN DEFAULT TRUE",
  ]) {
    try {
      await db.prepare(ddl).run();
    } catch (e) {}
  }

  // Atomic sequences sync (sales_invoice_number_seq & sale_items_id_seq)
  await resyncSequences();

  // One-time safe upgrade from 32-bit REAL to exact NUMERIC(14, 2) / NUMERIC(12, 3)
  try {
    const numericMigrations: Array<[string, string, string, number]> = [
      ['suppliers', 'debt', 'NUMERIC(14, 2)', 2],
      ['products', 'price', 'NUMERIC(14, 2)', 2],
      ['products', 'cost_price', 'NUMERIC(14, 2)', 2],
      ['products', 'qty', 'NUMERIC(12, 3)', 3],
      ['customers', 'debt', 'NUMERIC(14, 2)', 2],
      ['sales', 'total', 'NUMERIC(14, 2)', 2],
      ['sales', 'check_amount', 'NUMERIC(14, 2)', 2],
      ['sales', 'subtotal', 'NUMERIC(14, 2)', 2],
      ['sales', 'discount', 'NUMERIC(14, 2)', 2],
      ['sales', 'cash_amount', 'NUMERIC(14, 2)', 2],
      ['sales', 'debt_amount', 'NUMERIC(14, 2)', 2],
      ['sale_items', 'price', 'NUMERIC(14, 2)', 2],
      ['sale_items', 'cost_price', 'NUMERIC(14, 2)', 2],
      ['sale_items', 'qty', 'NUMERIC(12, 3)', 3],
      ['payments', 'amount', 'NUMERIC(14, 2)', 2],
      ['stock_movements', 'quantity', 'NUMERIC(12, 3)', 3],
      ['stock_movements', 'cost_price', 'NUMERIC(14, 2)', 2],
      ['customer_history', 'amount', 'NUMERIC(14, 2)', 2],
      ['supplier_history', 'amount', 'NUMERIC(14, 2)', 2],
      ['draft_sales', 'discount', 'NUMERIC(14, 2)', 2],
      ['draft_sales', 'total', 'NUMERIC(14, 2)', 2],
      ['product_lots', 'qty', 'NUMERIC(12, 3)', 3],
      ['product_lots', 'cost_price', 'NUMERIC(14, 2)', 2],
      ['customer_returns', 'qty', 'NUMERIC(12, 3)', 3],
      ['customer_returns', 'price', 'NUMERIC(14, 2)', 2],
      ['customer_returns', 'cost_price', 'NUMERIC(14, 2)', 2],
      ['customer_returns', 'total_refund', 'NUMERIC(14, 2)', 2],
      ['customer_returns', 'profit_loss', 'NUMERIC(14, 2)', 2],
    ];
    const realCols = await db.prepare(`
      SELECT table_name, column_name
      FROM information_schema.columns
      WHERE table_schema = 'public' AND data_type = 'real'
    `).all() as any[];
    const realSet = new Set(realCols.map((r: any) => `${r.table_name}.${r.column_name}`));
    for (const [tbl, col, pgType, scale] of numericMigrations) {
      if (realSet.has(`${tbl}.${col}`)) {
        await db.exec(
          `ALTER TABLE "${tbl}" ALTER COLUMN "${col}" TYPE ${pgType} USING ROUND(COALESCE("${col}", 0)::numeric, ${scale})`
        );
      }
    }
  } catch (e) {
    console.warn("NUMERIC precision migration notice:", e);
  }

  // Database Performance Indexes
  try {
    await db.exec(`
      CREATE INDEX IF NOT EXISTS idx_sales_customer_id ON sales (customer_id);
      CREATE INDEX IF NOT EXISTS idx_sales_date ON sales (date);
      CREATE INDEX IF NOT EXISTS idx_sales_invoice_number ON sales (invoice_number);
      CREATE INDEX IF NOT EXISTS idx_sale_items_sale_id ON sale_items (sale_id);
      CREATE INDEX IF NOT EXISTS idx_sale_items_product_id ON sale_items (product_id);
      CREATE INDEX IF NOT EXISTS idx_customer_history_customer_id ON customer_history (customer_id);
      CREATE INDEX IF NOT EXISTS idx_customer_history_date ON customer_history (date);
      CREATE INDEX IF NOT EXISTS idx_payments_customer_id ON payments (customer_id);
      CREATE INDEX IF NOT EXISTS idx_stock_movements_product_id ON stock_movements (product_id);
      CREATE INDEX IF NOT EXISTS idx_products_barcode ON products (barcode);
      CREATE INDEX IF NOT EXISTS idx_products_category ON products (category_id);
      CREATE INDEX IF NOT EXISTS idx_products_supplier ON products (supplier_id);
      CREATE INDEX IF NOT EXISTS idx_supplier_history_supplier_id ON supplier_history (supplier_id);
      CREATE INDEX IF NOT EXISTS idx_product_lots_product_id ON product_lots (product_id);
      CREATE INDEX IF NOT EXISTS idx_notifications_is_read ON notifications (is_read);
      CREATE INDEX IF NOT EXISTS idx_customer_returns_customer_id ON customer_returns (customer_id);
      CREATE INDEX IF NOT EXISTS idx_customer_returns_date ON customer_returns (date);
    `);
  } catch (e) {
    console.warn("Index creation notice:", e);
  }

  // Initial customer debt synchronization for customer_history
  try {
    const customersWithUnloggedDebt = await db.prepare(`
      SELECT c.id, c.debt, c.created_at 
      FROM customers c 
      WHERE c.debt != 0 
      AND NOT EXISTS (SELECT 1 FROM customer_history WHERE customer_id = c.id)
      AND NOT EXISTS (SELECT 1 FROM sales WHERE customer_id = c.id)
    `).all();
    for (const cust of customersWithUnloggedDebt) {
      await db.prepare(`
        INSERT INTO customer_history (id, customer_id, type, amount, description, date)
        VALUES ($1, $2, 'DEBT', $3, 'Solde initial / Dette d''ouverture', $4)
      `).run('init_' + cust.id, cust.id, cust.debt, cust.created_at || new Date());
    }
  } catch (e) {
    console.warn("Initial debt history sync notice:", e);
  }

  // Auto-sync lots for products without lots
  try {
    const unlotProducts = await db.prepare(`
      SELECT p.id, p.qty, p.cost_price, p.supplier, p.supplier_id 
      FROM products p 
      LEFT JOIN product_lots pl ON p.id = pl.product_id 
      WHERE pl.id IS NULL AND p.qty > 0
    `).all();
    for (const prod of unlotProducts) {
      const lotId = 'lot_' + Math.random().toString(36).substring(2, 9) + '_' + Date.now();
      await db.prepare(`
        INSERT INTO product_lots (id, product_id, qty, cost_price, supplier, supplier_id)
        VALUES ($1, $2, $3, $4, $5, $6)
      `).run(lotId, prod.id, prod.qty, prod.cost_price || 0, prod.supplier || null, prod.supplier_id || null);
    }
  } catch (e) {
    console.error("Error auto-syncing product_lots:", e);
  }

  // Keep products.cost_price synchronized as Weighted Average Cost (WAC) of active FIFO lots
  try {
    await db.prepare(`
      UPDATE products p
      SET cost_price = sub.wac
      FROM (
        SELECT
          product_id,
          ROUND((SUM(qty * cost_price) / NULLIF(SUM(qty), 0))::numeric, 2) AS wac
        FROM product_lots
        WHERE qty > 0
        GROUP BY product_id
      ) sub
      WHERE p.id = sub.product_id AND sub.wac IS NOT NULL
    `).run();
  } catch (e) {
    console.error("Error syncing weighted average lot cost price:", e);
  }

  // Populate cost_price for past sale_items without one
  try {
    await db.prepare(`
      UPDATE sale_items si
      SET cost_price = COALESCE(
        (SELECT p.cost_price FROM products p WHERE p.id = si.product_id),
        si.price
      )
      WHERE si.cost_price IS NULL
    `).run();
  } catch (e) {}

  // Retroactive migration for ALL past returns from stock_movements
  try {
    const existingReturnsCount = ((await db.prepare('SELECT COUNT(*) as count FROM customer_returns').get()) as any)?.count || 0;
    if (Number(existingReturnsCount) === 0) {
    const pastReturns = await db.prepare(`
      SELECT 
        sm.id as movement_id,
        sm.product_id,
        sm.product_name,
        sm.quantity as qty,
        COALESCE(sm.cost_price, p.cost_price, 0) as cost_price,
        sm.timestamp as date,
        sm.actor,
        sm.reason,
        COALESCE(p.price, 0) as current_product_price,
        c.id as customer_id,
        c.name as customer_name
      FROM stock_movements sm
      LEFT JOIN products p ON sm.product_id = p.id
      LEFT JOIN customers c ON LOWER(TRIM(c.name)) = LOWER(TRIM(REPLACE(sm.reason, 'Customer Return: ', '')))
      WHERE sm.reason LIKE 'Customer Return%'
      AND NOT EXISTS (SELECT 1 FROM customer_returns cr WHERE cr.id = 'mig_' || sm.id OR (cr.product_id = sm.product_id AND ABS(EXTRACT(EPOCH FROM (cr.date - sm.timestamp))) < 120))
    `).all() as any[];

    for (const ret of pastReturns) {
      let refundAmount = 0;
      let action = 'debt';

      if (ret.customer_id) {
        const historyMatch = await db.prepare(`
          SELECT amount, description 
          FROM customer_history 
          WHERE customer_id = $1 
          AND (description LIKE '%Retour%' OR description LIKE '%Remboursé%')
          ORDER BY ABS(EXTRACT(EPOCH FROM (date - $2::timestamp))) ASC
          LIMIT 1
        `).get(ret.customer_id, ret.date) as any;

        if (historyMatch && historyMatch.amount > 0) {
          refundAmount = Number(historyMatch.amount);
        } else if (historyMatch && historyMatch.description && historyMatch.description.includes('Remboursé')) {
          action = 'cash';
          const match = historyMatch.description.match(/Remboursé\s+([\d.]+)/i);
          if (match && match[1]) {
            refundAmount = parseFloat(match[1]);
          }
        }
      }

      const qty = Number(ret.qty) || 1;
      const costPrice = Number(ret.cost_price) || 0;
      let unitPrice = 0;

      if (refundAmount > 0) {
        unitPrice = refundAmount / qty;
      } else {
        unitPrice = Number(ret.current_product_price) || costPrice;
        refundAmount = unitPrice * qty;
      }

      const profitLoss = (unitPrice - costPrice) * qty;

      await db.prepare(`
        INSERT INTO customer_returns (
          id, customer_id, customer_name, product_id, product_name, 
          qty, price, cost_price, total_refund, profit_loss, action, description, actor, date
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
      `).run(
        'mig_' + ret.movement_id,
        ret.customer_id || null,
        ret.customer_name || (ret.reason ? ret.reason.replace('Customer Return: ', '') : 'Client'),
        ret.product_id,
        ret.product_name,
        qty,
        unitPrice,
        costPrice,
        refundAmount,
        profitLoss,
        action,
        ret.reason,
        ret.actor || 'System',
        ret.date
      );
    }

    if (pastReturns.length > 0) {
      console.log(`Successfully migrated ${pastReturns.length} past customer returns into customer_returns.`);
    }
    }
  } catch (e) {
    console.warn("Notice during past returns migration:", e);
  }

  // Also check customer_history for any standalone returns not in customer_returns
  try {
    const existingReturnsCount2 = ((await db.prepare('SELECT COUNT(*) as count FROM customer_returns').get()) as any)?.count || 0;
    if (Number(existingReturnsCount2) === 0) {
    const standaloneHistoryReturns = await db.prepare(`
      SELECT ch.id, ch.customer_id, ch.amount, ch.description, ch.date, c.name as customer_name
      FROM customer_history ch
      LEFT JOIN customers c ON ch.customer_id = c.id
      WHERE (ch.description LIKE 'Retour:%' OR ch.description LIKE 'Retour Cash:%')
      AND NOT EXISTS (
        SELECT 1 FROM customer_returns cr 
        WHERE cr.customer_id = ch.customer_id 
        AND ABS(EXTRACT(EPOCH FROM (cr.date - ch.date))) < 300
      )
    `).all() as any[];

    for (const hRet of standaloneHistoryReturns) {
      let refund = Number(hRet.amount) || 0;
      let action = 'debt';
      if (hRet.description && hRet.description.includes('Retour Cash:')) {
        action = 'cash';
        const match = hRet.description.match(/Remboursé\s+([\d.]+)/i);
        if (match && match[1]) {
          refund = parseFloat(match[1]);
        }
      }
      if (refund <= 0) continue;

      let parsedQty = 1;
      let parsedProdName = hRet.description;
      const qtyMatch = hRet.description.match(/Retour(?:\s+Cash)?:\s*([\d.]+)\s*x\s*([^(]+)/i);
      if (qtyMatch) {
        parsedQty = parseFloat(qtyMatch[1]) || 1;
        parsedProdName = qtyMatch[2].trim();
      }

      const prod = await db.prepare(`SELECT id, cost_price FROM products WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) LIMIT 1`).get(parsedProdName) as any;
      const unitPrice = refund / parsedQty;
      const costPrice = prod ? Number(prod.cost_price || 0) : unitPrice * 0.8;
      const profitLoss = (unitPrice - costPrice) * parsedQty;

      await db.prepare(`
        INSERT INTO customer_returns (
          id, customer_id, customer_name, product_id, product_name,
          qty, price, cost_price, total_refund, profit_loss, action, description, actor, date
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
      `).run(
        'hist_' + hRet.id,
        hRet.customer_id,
        hRet.customer_name || 'Client',
        prod?.id || 'unknown',
        parsedProdName,
        parsedQty,
        unitPrice,
        costPrice,
        refund,
        profitLoss,
        action,
        hRet.description,
        'System',
        hRet.date
      );
    }
    }
  } catch (e) {
    console.warn("Notice during standalone returns migration:", e);
  }

  // Initialize settings
  const settingsData = await db.prepare('SELECT * FROM settings WHERE id = $1').get('main');
  if (!settingsData) {
    await db.prepare(`
      INSERT INTO settings (id, shop_name, shop_address, shop_phone)
      VALUES ($1, $2, $3, $4)
    `).run('main', 'Mon Magasin', 'Adresse du Magasin', '06XXXXXXXX');
  }

  // Bootstrap admin only when absent (never reset existing passwords)
  const admin = await db.prepare('SELECT id FROM users WHERE username = $1').get('gamra');
  
  const adminPerms = JSON.stringify({ 
    stock: true, 
    customers: true, 
    history: true, 
    profits: true, 
    editStock: true,
    supplierDebt: true,
    financials: true,
    financialsSales: true,
    financialsDebts: true,
    financialsProfits: true,
    financialsInventory: true,
    viewSupplierDebtAmount: true,
    viewCostPrice: true,
    financialsRestricted: true,
    manageInvoices: true,
    cancelInvoices: true,
    damages: true,
    deleteProducts: true
  });

  if (!admin) {
    let adminHash = process.env.DEFAULT_ADMIN_HASH?.trim();
    if (!adminHash) {
      const crypto = await import('node:crypto');
      const bootstrapPass = process.env.DEFAULT_ADMIN_PASSWORD?.trim() || crypto.randomBytes(12).toString('base64url');
      const salt = crypto.randomBytes(16).toString('hex');
      const derived = crypto.scryptSync(bootstrapPass, salt, 64).toString('hex');
      adminHash = `scrypt$${salt}$${derived}`;
      if (!process.env.DEFAULT_ADMIN_PASSWORD) {
        console.warn(`SECURITY NOTICE: Fresh database admin 'gamra' initialized with random password: ${bootstrapPass} — please change it immediately after login or set DEFAULT_ADMIN_HASH.`);
      }
    }
    await db.prepare(`
      INSERT INTO users (id, username, password, role, email, permissions) 
      VALUES ($1, $2, $3, $4, $5, $6)
    `).run(
      'admin', 
      'gamra', 
      adminHash, 
      'admin', 
      'admin@pos.local',
      adminPerms
    );
    console.log("Admin account initialized successfully");
  }

  // await seedData(); // Disabled to ensure database starts completely empty for production
}

export async function resyncSequences() {
  try {
    await db.exec(`
      CREATE SEQUENCE IF NOT EXISTS sales_invoice_number_seq;
      SELECT setval(
        'sales_invoice_number_seq',
        GREATEST(COALESCE((SELECT MAX(invoice_number) FROM sales), 0), 1),
        COALESCE((SELECT MAX(invoice_number) FROM sales), 0) > 0
      );
    `);
  } catch (e) {
    console.warn("Invoice sequence resync notice:", e);
  }
  try {
    await db.exec(`
      SELECT setval(
        pg_get_serial_sequence('sale_items', 'id'),
        GREATEST(COALESCE((SELECT MAX(id) FROM sale_items), 0), 1),
        COALESCE((SELECT MAX(id) FROM sale_items), 0) > 0
      );
    `);
  } catch (e) {
    console.warn("sale_items sequence resync notice:", e);
  }
}

async function seedData() {
  const categories = [
    { id: 'cat-peinture', name: 'قسم الصباغة (Peinture)' },
    { id: 'cat-pvc', name: 'قسم قوادس الماء PVC' },
    { id: 'cat-electricite', name: 'قسم الكهرباء' }
  ];

  const products = [
    { id: 'p-paint-1', name: 'Peinture Mate Blanc', price: 150, cost: 120, cat: 'cat-peinture' },
    { id: 'p-paint-2', name: 'Peinture Satinée', price: 250, cost: 200, cat: 'cat-peinture' },
    { id: 'p-paint-3', name: 'Peinture Lavable', price: 200, cost: 160, cat: 'cat-peinture' },
    { id: 'p-paint-4', name: 'Peinture façade extérieure', price: 300, cost: 240, cat: 'cat-peinture' },
    { id: 'p-paint-5', name: 'Enduit de finition', price: 80, cost: 60, cat: 'cat-peinture' },
    { id: 'p-tool-1', name: 'Rouleau peinture', price: 35, cost: 20, cat: 'cat-peinture' },
    { id: 'p-tool-2', name: 'Pinceaux', price: 15, cost: 8, cat: 'cat-peinture' },
    { id: 'p-tool-3', name: 'Rubان adhésif peinture', price: 10, cost: 5, cat: 'cat-peinture' },
    { id: 'p-tool-4', name: 'Bac peinture', price: 25, cost: 15, cat: 'cat-peinture' },
    { id: 'p-tool-5', name: 'Papier de verre', price: 5, cost: 2, cat: 'cat-peinture' },
    { id: 'p-pvc-1', name: 'PVC 20mm', price: 12, cost: 8, cat: 'cat-pvc' },
    { id: 'p-pvc-2', name: 'PVC 32mm', price: 18, cost: 12, cat: 'cat-pvc' },
    { id: 'p-pvc-3', name: 'PVC 40mm', price: 25, cost: 18, cat: 'cat-pvc' },
    { id: 'p-pvc-4', name: 'PVC 63mm', price: 45, cost: 35, cat: 'cat-pvc' },
    { id: 'p-pvc-5', name: 'Coude PVC', price: 8, cost: 4, cat: 'cat-pvc' },
    { id: 'p-pvc-6', name: 'Té PVC', price: 10, cost: 5, cat: 'cat-pvc' },
    { id: 'p-pvc-7', name: 'Vanne PVC', price: 85, cost: 65, cat: 'cat-pvc' },
    { id: 'p-irr-1', name: 'Goutte à goutte', price: 250, cost: 200, cat: 'cat-pvc' },
    { id: 'p-irr-2', name: 'Tuyau agricole noir', price: 400, cost: 320, cat: 'cat-pvc' },
    { id: 'p-irr-3', name: 'Filtre irrigation', price: 120, cost: 90, cat: 'cat-pvc' },
    { id: 'p-irr-4', name: 'Raccord rapide', price: 15, cost: 10, cat: 'cat-pvc' },
    { id: 'p-elec-1', name: 'Fil électrique 1.5mm', price: 120, cost: 90, cat: 'cat-electricite' },
    { id: 'p-elec-2', name: 'Fil électrique 2.5mm', price: 180, cost: 140, cat: 'cat-electricite' },
    { id: 'p-elec-3', name: 'Câble 4mm', price: 350, cost: 280, cat: 'cat-electricite' },
    { id: 'p-elec-4', name: 'Câble souterrain', price: 550, cost: 450, cat: 'cat-electricite' },
    { id: 'p-gear-1', name: 'Disjoncteur', price: 120, cost: 85, cat: 'cat-electricite' },
    { id: 'p-gear-2', name: 'Prise électrique', price: 25, cost: 15, cat: 'cat-electricite' },
    { id: 'p-gear-3', name: 'Interrupteur', price: 20, cost: 12, cat: 'cat-electricite' },
    { id: 'p-gear-4', name: 'Tableau électrique', price: 450, cost: 350, cat: 'cat-electricite' },
    { id: 'p-gear-5', name: 'Lampe LED', price: 15, cost: 8, cat: 'cat-electricite' }
  ];

  for (const cat of categories) {
    await db.prepare('INSERT INTO categories (id, name) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING').run(cat.id, cat.name);
  }

  for (const p of products) {
    await db.prepare(`
      INSERT INTO products (id, name, price, cost_price, qty, category_id)
      VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (id) DO NOTHING
    `).run(p.id, p.name, p.price, p.cost, 100, p.cat);
  }
}

export default db;
