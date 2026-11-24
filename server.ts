import express from "express";
import fs from "fs";
import "dotenv/config";
import { createServer as createViteServer } from "vite";
import path from "path";
import cors from "cors";
import nodemailer from "nodemailer";
import twilio from "twilio";
import db, { initDb } from "./src/server/database";
import { v4 as uuidv4 } from 'uuid';
import crypto from "node:crypto";
import { google } from "googleapis";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import jwt from "jsonwebtoken";
import { z } from "zod";
import * as schemas from "./src/server/schemas";

const JWT_SECRET = process.env.JWT_SECRET || 'gamra-super-secret-jwt-key-2024';
if (!process.env.JWT_SECRET && process.env.NODE_ENV === 'production') {
  console.warn("WARNING: JWT_SECRET environment variable is not set in production!");
}

const hashPassword = (password: string) => {
  const salt = crypto.randomBytes(16).toString('hex');
  const derivedKey = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${derivedKey}`;
};

const verifyPassword = (rawPassword: string, storedHash: string): { valid: boolean; needsUpgrade: boolean } => {
  if (!storedHash || !rawPassword) return { valid: false, needsUpgrade: false };
  const trimmed = rawPassword.trim();

  if (storedHash.startsWith('scrypt$')) {
    const parts = storedHash.split('$');
    if (parts.length !== 3) return { valid: false, needsUpgrade: false };
    const [, salt, keyHex] = parts;
    try {
      const derivedKey = crypto.scryptSync(trimmed, salt, 64);
      const keyBuf = Buffer.from(keyHex, 'hex');
      if (derivedKey.length !== keyBuf.length) return { valid: false, needsUpgrade: false };
      return { valid: crypto.timingSafeEqual(derivedKey, keyBuf), needsUpgrade: false };
    } catch {
      return { valid: false, needsUpgrade: false };
    }
  }

  // Legacy SHA-256 support (auto-upgraded on login)
  const legacySha256 = crypto.createHash('sha256').update(trimmed).digest('hex');
  if (storedHash.length === 64 && /^[0-9a-f]+$/i.test(storedHash)) {
    try {
      const a = Buffer.from(legacySha256, 'hex');
      const b = Buffer.from(storedHash, 'hex');
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
        return { valid: true, needsUpgrade: true };
      }
    } catch {}
  }

  return { valid: false, needsUpgrade: false };
};

const recentTransactionRequests = new Map<string, number>();

function isDuplicateTransactionRequest(key: string, cooldownMs = 5000): boolean {
  const now = Date.now();
  const lastTime = recentTransactionRequests.get(key);
  if (lastTime && (now - lastTime) < cooldownMs) {
    return true;
  }
  recentTransactionRequests.set(key, now);
  if (recentTransactionRequests.size > 500) {
    for (const [k, time] of recentTransactionRequests.entries()) {
      if (now - time > 30000) recentTransactionRequests.delete(k);
    }
  }
  return false;
}

// Initialize SQLite database
// initDb is now called inside startServer for better error handling

async function startServer() {
  console.log("Starting server process...");
  const app = express();
  const PORT = process.env.PORT ? parseInt(process.env.PORT) : 3000;

  // Listen early to pass Render health check
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server listening on port ${PORT}`);
  });

  try {
    console.log("Initializing DB...");
    await initDb();
    console.log("PostgreSQL Database initialized.");
    
    // TEMPORARY FIX REMOVED

  } catch (dbError) {
    console.error("CRITICAL: Database initialization failed:", dbError);
  }

  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'", "https://apis.google.com", "https://www.gstatic.com"],
        styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
        fontSrc: ["'self'", "https://fonts.gstatic.com", "data:"],
        imgSrc: ["'self'", "data:", "https://www.gstatic.com", "https://firebasestorage.googleapis.com"],
        connectSrc: ["'self'", "https://*.googleapis.com", "https://*.firebaseio.com", "wss://*.firebaseio.com"],
        frameSrc: ["'self'", "https://*.firebaseapp.com", "https://*.firebaseio.com"],
      },
    },
    crossOriginEmbedderPolicy: false,
  }));
  app.use(cors({
    origin: process.env.APP_URL || true,
    methods: ['GET', 'POST', 'PUT', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Actor-Name', 'X-Actor-Id']
  }));
  app.use('/api/backup/import', express.json({ limit: '50mb' }));
  app.use(express.json({ limit: '5mb' }));

  const authMiddleware = async (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ status: "error", message: "Unauthorized: Missing or invalid token" });
    }
    const token = authHeader.split(' ')[1];
    
    try {
      // Handle legacy tokens gracefully by forcing re-login
      if (token.includes(':')) {
         return res.status(401).json({ status: "error", message: "Unauthorized: Legacy token format. Please re-login." });
      }

      const decoded = jwt.verify(token, JWT_SECRET) as any;
      const { userId, sessionVersion } = decoded;

      if (!userId || !sessionVersion) {
        return res.status(401).json({ status: "error", message: "Unauthorized: Invalid token payload" });
      }
      
      const user = (await db.prepare('SELECT id, username, role, permissions, session_version FROM users WHERE id = $1').get(userId)) as any;
      if (!user) {
        return res.status(401).json({ status: "error", message: "Unauthorized: User not found" });
      }

      if (parseInt(sessionVersion) !== (user.session_version || 1)) {
        return res.status(401).json({ status: "error", message: "Unauthorized: Session expired" });
      }

      let parsedPerms: any = {};
      if (user.permissions) {
        try {
          parsedPerms = typeof user.permissions === 'string' ? JSON.parse(user.permissions) : user.permissions;
        } catch {}
      }

      const effectiveRole = (user.id === 'admin' || user.username?.toLowerCase() === 'gamra') ? 'admin' : user.role;
      const authUser = {
        ...decoded,
        userId: user.id,
        id: user.id,
        username: user.username,
        role: effectiveRole,
        permissions: parsedPerms,
        sessionVersion: user.session_version || 1
      };

      (req as any).user = authUser;
      if (req.body && typeof req.body === 'object') {
        req.body.user = authUser;
      }
      next();
    } catch (err) {
      res.status(401).json({ status: "error", message: "Unauthorized: Invalid or expired token" });
    }
  };

  const isAdminUser = (req: express.Request): boolean => {
    const u = (req as any).user || req.body?.user;
    if (!u) return false;
    return u.role === 'admin' || u.userId === 'admin' || u.username?.toLowerCase() === 'gamra';
  };

  const requireAdmin = (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (!isAdminUser(req)) {
      return res.status(403).json({ status: "error", message: "Accès refusé : Privilèges administrateur requis." });
    }
    next();
  };

  app.get("/api/health", async (req, res) => {
    res.json({ status: "ok", timestamp: new Date().toISOString() });
  });

  // Protect all /api routes by default except public auth/health endpoints
  const publicApiPaths = new Set(['/health', '/auth/login', '/auth/verify', '/auth/google/callback']);
  app.use('/api', (req, res, next) => {
    if (publicApiPaths.has(req.path)) {
      return next();
    }
    return authMiddleware(req, res, next);
  });

  app.get("/api/test", async (req, res) => {
    res.json({ status: "ok", message: "API is reachable" });
  });

  // Logging middleware
  app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
      const duration = Date.now() - start;
      console.log(`${new Date().toISOString()} - ${req.method} ${req.url} - ${res.statusCode} (${duration}ms)`);
    });
    next();
  });

  // --- Utilities ---
  const ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || crypto.createHash('sha256').update('gamra_fallback_secret_key_123').digest('hex');
  if (!process.env.ENCRYPTION_KEY && process.env.NODE_ENV === 'production') {
    console.warn("WARNING: ENCRYPTION_KEY environment variable is not set in production!");
  }
  const encryptToken = (text: string) => {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(ENCRYPTION_KEY, 'hex'), iv);
    let encrypted = cipher.update(text, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const authTag = cipher.getAuthTag().toString('hex');
    return JSON.stringify({ iv: iv.toString('hex'), encrypted, authTag });
  };
  
  const decryptToken = (encryptedData: string) => {
    try {
      const data = JSON.parse(encryptedData);
      if (!data.iv || !data.encrypted || !data.authTag) return encryptedData;
      const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(ENCRYPTION_KEY, 'hex'), Buffer.from(data.iv, 'hex'));
      decipher.setAuthTag(Buffer.from(data.authTag, 'hex'));
      let decrypted = decipher.update(data.encrypted, 'hex', 'utf8');
      decrypted += decipher.final('utf8');
      return decrypted;
    } catch (e) {
      return encryptedData;
    }
  };
  const logActivity = async (req: any, type: string, action: string, details: string, fallbackActorId: string = 'system', fallbackActorName: string = 'System') => {
    try {
      let actorId = fallbackActorId;
      let actorName = fallbackActorName;

      // 1. Always prefer the verified authenticated user from JWT middleware
      if (req && req.user) {
        actorId = req.user.userId || req.user.id || actorId;
        actorName = req.user.username || actorName;
      } else if (req && req.headers && req.headers.authorization && req.headers.authorization.startsWith('Bearer ')) {
        try {
          const token = req.headers.authorization.split(' ')[1];
          if (token && !token.includes(':')) {
            const decoded = jwt.verify(token, JWT_SECRET) as any;
            if (decoded && decoded.userId) {
              actorId = decoded.userId;
            }
          }
        } catch (e) {}
      }

      // 2. Resolve username from database
      if (actorId && actorId !== 'system') {
        try {
          const user = await db.prepare('SELECT id, username FROM users WHERE id = ? OR username = ?').get(actorId, actorId) as any;
          if (user && user.username) {
            actorName = user.username;
            actorId = user.id || actorId;
          } else if (!actorName || actorName === 'System' || actorName === 'Staff') {
            actorName = actorId;
          }
        } catch (e) {
          if (!actorName || actorName === 'System' || actorName === 'Staff') {
            actorName = actorId;
          }
        }
      }

      await db.prepare(`
        INSERT INTO activity_log (id, type, action, details, actor_id, actor_name)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(uuidv4(), type, action, details, actorId, actorName);
    } catch (e) {
      console.error("Activity logging failed:", e);
    }
  };

  const createNotification = async (type: string, title: string, message: string) => {
    try {
      if (type === 'STOCK') {
        const prodName = message.split(':')[0].trim();
        const existing = await db.prepare(
          "SELECT id FROM notifications WHERE type = 'STOCK' AND is_read = 0 AND (message LIKE ? OR message LIKE ?) LIMIT 1"
        ).get(`${prodName}:%`, `%${prodName}%`) as any;

        if (existing) {
          await db.prepare(
            "UPDATE notifications SET message = ?, created_at = CURRENT_TIMESTAMP WHERE id = ?"
          ).run(message, existing.id);
          return;
        }
      }

      await db.prepare(`
        INSERT INTO notifications (id, type, title, message)
        VALUES (?, ?, ?, ?)
      `).run(uuidv4(), type, title, message);
    } catch (e) {
      console.error("Notification failed:", e);
    }
  };

  const resolveStockNotification = async (productName?: string) => {
    if (!productName) return;
    try {
      const cleanName = productName.trim();
      await db.prepare(
        "UPDATE notifications SET is_read = 1 WHERE type = 'STOCK' AND is_read = 0 AND (message LIKE ? OR message LIKE ?)"
      ).run(`${cleanName}:%`, `%${cleanName}%`);
    } catch (e) {
      console.error("Failed to resolve stock notification:", e);
    }
  };

  const toCamel = (obj: any) => {
    if (!obj || typeof obj !== 'object') return obj;
    if (obj instanceof Date) return obj;
    if (Array.isArray(obj)) return obj.map(toCamel);
    const newObj: any = {};
    for (const key in obj) {
      const camelKey = key.replace(/(_\w)/g, (m) => m[1].toUpperCase());
      newObj[camelKey] = toCamel(obj[key]);
    }
    return newObj;
  };

  const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 5,
    message: { status: "error", message: "Too many login attempts, please try again later." }
  });

  const validate = (schema: z.ZodSchema) => (req: express.Request, res: express.Response, next: express.NextFunction) => {
    try {
      req.body = schema.parse(req.body);
      next();
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ status: "error", message: "Validation error", errors: error.issues });
      }
      next(error);
    }
  };

  app.post("/api/auth/login", loginLimiter, async (req, res) => {
    const { username, password: rawPassword } = req.body;
    if (!username || !rawPassword) {
      return res.status(400).json({ status: "error", message: "Username and password required" });
    }

    const usernameLower = username.trim().toLowerCase();

    try {
      const user = (await db.prepare('SELECT * FROM users WHERE username = $1 OR lower(username) = $2').get(username, usernameLower)) as any;

      if (user) {
        if (typeof user.permissions === 'string') {
          try {
            user.permissions = JSON.parse(user.permissions);
          } catch (e) {
            console.error("Failed to parse user permissions:", e);
            user.permissions = {};
          }
        }

        const { valid, needsUpgrade } = verifyPassword(rawPassword, user.password);
        if (valid) {
          if (needsUpgrade) {
            try {
              const upgradedHash = hashPassword(rawPassword.trim());
              await db.prepare('UPDATE users SET password = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(upgradedHash, user.id);
            } catch (upgradeErr) {
              console.warn("Password hash upgrade skipped:", upgradeErr);
            }
          }

          const { password: _p, ...userWithoutPassword } = user;
          if (userWithoutPassword.username?.toLowerCase() === 'gamra' || userWithoutPassword.id === 'admin') {
            userWithoutPassword.role = 'admin';
          }
          const sessionVersion = userWithoutPassword.session_version || 1;
          const token = jwt.sign({ userId: userWithoutPassword.id, sessionVersion }, JWT_SECRET, { expiresIn: '7d' });
          
          logActivity(req, 'STAFF', 'login', `Utilisateur connecté : ${userWithoutPassword.username}`, userWithoutPassword.id, userWithoutPassword.username);
          return res.json({ 
            status: "success", 
            user: {
              ...userWithoutPassword,
              sessionVersion,
              token
            } 
          });
        }
      }

      res.status(401).json({ status: "error", message: "Invalid username or password" });
    } catch (error: any) {
      console.error("Login error:", error);
      res.status(500).json({ status: "error", message: "Database error: " + error.message });
    }
  });

  app.post("/api/auth/verify", async (req, res) => {
    const { userId, sessionVersion } = req.body;
    if (!userId) {
      return res.status(400).json({ status: "error", message: "User ID required" });
    }

    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.json({ status: "invalid", message: "Missing authorization token" });
    }
    const token = authHeader.split(' ')[1];
    if (!token || token.includes(':')) {
      return res.json({ status: "invalid", message: "Legacy token format, please re-login" });
    }

    try {
      const decoded = jwt.verify(token, JWT_SECRET) as any;
      if (!decoded || decoded.userId !== userId) {
        return res.json({ status: "invalid", message: "Token user mismatch" });
      }

      const user = (await db.prepare('SELECT session_version FROM users WHERE id = $1').get(userId)) as any;
      if (!user) {
        return res.json({ status: "invalid", message: "User not found" });
      }

      const currentVersion = user.session_version || 1;
      const clientVersion = sessionVersion !== undefined ? parseInt(sessionVersion) : decoded.sessionVersion;

      if (clientVersion !== undefined && clientVersion !== currentVersion) {
        return res.json({ status: "invalid", message: "Session expired or logged out from another device" });
      }

      return res.json({ status: "valid" });
    } catch (error: any) {
      return res.json({ status: "invalid", message: "Invalid or expired token" });
    }
  });

  app.post("/api/auth/logout-all", authMiddleware, async (req, res) => {
    const { userId } = req.body;
    if (!userId) {
      return res.status(400).json({ status: "error", message: "User ID required" });
    }

    const caller = (req as any).user;
    if (!isAdminUser(req) && caller?.userId !== userId) {
      return res.status(403).json({ status: "error", message: "Forbidden" });
    }

    try {
      await db.prepare('UPDATE users SET session_version = COALESCE(session_version, 1) + 1, updated_at = CURRENT_TIMESTAMP WHERE id = $1').run(userId);
      logActivity(req, 'STAFF', 'login', `Déconnexion forcée de tous les appareils pour l'utilisateur : ${userId}`, caller?.userId || userId, caller?.username || userId);
      return res.json({ status: "success", message: "All sessions logged out successfully" });
    } catch (error: any) {
      console.error("Logout-all error:", error);
      res.status(500).json({ status: "error", message: "Database error: " + error.message });
    }
  });

  app.post("/api/auth/change-password", authMiddleware, async (req, res) => {
    const { oldPassword, newPassword } = req.body;
    const userId = (req as any).user?.userId || req.body.user?.userId;

    if (!oldPassword || !newPassword) {
      return res.status(400).json({ status: "error", message: "Old and new passwords are required" });
    }

    try {
      const user = (await db.prepare('SELECT password, session_version, username FROM users WHERE id = $1').get(userId)) as any;
      if (!user) {
        return res.status(404).json({ status: "error", message: "User not found" });
      }

      const { valid } = verifyPassword(oldPassword, user.password);
      if (!valid) {
        return res.status(400).json({ status: "error", message: "Incorrect current password" });
      }

      const hashedNew = hashPassword(newPassword.trim());
      const newSessionVersion = (user.session_version || 1) + 1;

      await db.prepare('UPDATE users SET password = ?, session_version = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
        .run(hashedNew, newSessionVersion, userId);

      // Generate a new token with the new session version so they stay logged in
      const newToken = jwt.sign({ userId, sessionVersion: newSessionVersion }, JWT_SECRET, { expiresIn: '7d' });

      logActivity(req, 'STAFF', 'update', `Changement de mot de passe`, userId, user.username);

      return res.json({ 
        status: "success", 
        sessionVersion: newSessionVersion,
        token: newToken
      });
    } catch (error: any) {
      console.error("Change password error:", error);
      res.status(500).json({ status: "error", message: "Database error: " + error.message });
    }
  });


  app.post("/api/auth/register", authMiddleware, requireAdmin, async (req, res) => {
    const { username, password: rawPassword, role, permissions } = req.body;
    if (!username || !rawPassword) {
      return res.status(400).json({ status: "error", message: "Username and password are required" });
    }
    const usernameLower = username.trim().toLowerCase();
    const hashedPassword = hashPassword(rawPassword.trim());
    
    try {
      const existing = await db.prepare('SELECT id FROM users WHERE username = ?').get(usernameLower);
      if (existing) {
        return res.status(400).json({ status: "error", message: "Username already exists" });
      }

      await db.prepare(`
        INSERT INTO users (id, username, password, role, permissions)
        VALUES (?, ?, ?, ?, ?)
      `).run(usernameLower, usernameLower, hashedPassword, role || 'staff', JSON.stringify(permissions || {}));
      
      logActivity(req, 'STAFF', 'create', `Nouvel utilisateur créé : ${usernameLower} (${role})`, 'system', 'System');
      res.json({ status: "success" });
    } catch (error: any) {
      res.status(500).json({ status: "error", message: error.message });
    }
  });

  // --- Users API ---
  app.get("/api/users", authMiddleware, async (req, res) => {
    const users = await db.prepare('SELECT id, username, role, permissions, created_at FROM users').all();
    const formattedUsers = users.map((u: any) => ({
      ...toCamel(u),
      permissions: u.permissions ? JSON.parse(u.permissions) : {}
    }));
    res.json(formattedUsers);
  });

  app.put("/api/users/:id", authMiddleware, requireAdmin, async (req, res) => {
    const { id } = req.params;
    const { role, permissions, password } = req.body;
    try {
      if (password && password.trim()) {
        const hashedPassword = hashPassword(password.trim());
        await db.prepare(`
          UPDATE users 
          SET role = ?, permissions = ?, password = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(role, JSON.stringify(permissions), hashedPassword, id);
      } else {
        await db.prepare(`
          UPDATE users 
          SET role = ?, permissions = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(role, JSON.stringify(permissions), id);
      }
      logActivity(req, 'STAFF', 'update', `Compte utilisateur modifié : ${id} (${role})`, 'system', 'System');
      res.json({ status: "success" });
    } catch (error: any) {
      res.status(500).json({ status: "error", message: error.message });
    }
  });

  app.delete("/api/users/:id", authMiddleware, requireAdmin, async (req, res) => {
    const { id } = req.params;
    if (id === 'admin' || id.toLowerCase() === 'gamra') {
      return res.status(400).json({ status: "error", message: "Impossible de supprimer le compte administrateur principal." });
    }
    try {
      await db.prepare('DELETE FROM users WHERE id = ?').run(id);
      logActivity(req, 'STAFF', 'delete', `Compte utilisateur supprimé : ${id}`, 'system', 'System');
      res.json({ status: "success" });
    } catch (error: any) {
      res.status(500).json({ status: "error", message: error.message });
    }
  });

  // --- Products API ---
  app.get("/api/products", async (req, res) => {
    try {
      if (req.query.page) {
        const page = parseInt(req.query.page as string) || 1;
        const limit = parseInt(req.query.limit as string) || 50;
        const search = req.query.search ? `%${req.query.search}%` : null;
        
        let query = `
          SELECT 
            p.*, 
            c.name as categoryName,
            COALESCE(sales.sold_qty, 0) as sold_qty
          FROM products p 
          LEFT JOIN categories c ON p.category_id = c.id
          LEFT JOIN (
            SELECT product_id, SUM(qty) as sold_qty 
            FROM sale_items 
            GROUP BY product_id
          ) sales ON p.id = sales.product_id
        `;
        let countQuery = 'SELECT COUNT(*) as count FROM products p';
        let params: any[] = [];
        
        if (search) {
          query += ' WHERE p.name ILIKE ? OR p.barcode ILIKE ?';
          countQuery += ' WHERE p.name ILIKE ? OR p.barcode ILIKE ?';
          params.push(search, search);
        }
        
        query += ' ORDER BY COALESCE(sales.sold_qty, 0) DESC, p.name ASC LIMIT ? OFFSET ?';
        
        const totalResult = await db.prepare(countQuery).get(...params) as any;
        const total = totalResult?.count ? parseInt(totalResult.count) : 0;
        const products = await db.prepare(query).all(...params, limit, (page - 1) * limit);
        
        return res.json({ data: toCamel(products), total, page, limit });
      }

      const query = `
        SELECT 
          p.*, 
          c.name as categoryName,
          COALESCE(sales.sold_qty, 0) as sold_qty
        FROM products p 
        LEFT JOIN categories c ON p.category_id = c.id
        LEFT JOIN (
          SELECT product_id, SUM(qty) as sold_qty 
          FROM sale_items 
          GROUP BY product_id
        ) sales ON p.id = sales.product_id
        ORDER BY COALESCE(sales.sold_qty, 0) DESC, p.name ASC
      `;
      const products = await db.prepare(query).all();
      const rawLots = await db.prepare('SELECT id, product_id, qty, cost_price, supplier, supplier_id, created_at FROM product_lots WHERE qty > 0 ORDER BY created_at ASC').all();
      
      const lotsByProduct: Record<string, any[]> = {};
      for (const lot of rawLots) {
        const pId = lot.product_id;
        if (!lotsByProduct[pId]) lotsByProduct[pId] = [];
        lotsByProduct[pId].push(toCamel(lot));
      }

      const productsWithLots = products.map((p: any) => {
        const pLots = lotsByProduct[p.id] || [];
        const latestLot = pLots.length > 0 ? pLots[pLots.length - 1] : null;
        const currentCostPrice = latestLot && latestLot.costPrice !== undefined ? latestLot.costPrice : p.cost_price;
        return {
          ...toCamel(p),
          costPrice: currentCostPrice,
          lots: pLots
        };
      });

      res.json(productsWithLots);
    } catch (err: any) {
      console.error("Error in GET /api/products:", err);
      res.status(500).json({ status: "error", message: "Failed to fetch products from database", details: err.message });
    }
  });

  app.get("/api/categories", async (req, res) => {
    try {
      const categories = await db.prepare('SELECT * FROM categories').all();
      res.json(toCamel(categories));
    } catch (err: any) {
      console.error("Error in GET /api/categories:", err);
      res.status(500).json({ status: "error", message: "Failed to fetch categories" });
    }
  });

  app.get("/api/notifications", async (req, res) => {
    try {
      // Auto-resolve any notifications for products whose stock is currently healthy (qty > min_stock)
      try {
        await db.prepare(`
          UPDATE notifications 
          SET is_read = 1 
          WHERE type = 'STOCK' 
            AND is_read = 0 
            AND EXISTS (
              SELECT 1 FROM products p 
              WHERE (notifications.message LIKE p.name || ':%' OR notifications.message LIKE '%' || p.name || '%')
                AND p.qty > p.min_stock
            )
        `).run();
      } catch (autoErr) {
        console.warn("Auto-resolve stock notifications warning:", autoErr);
      }

      const notes = await db.prepare('SELECT * FROM notifications WHERE is_read = 0 ORDER BY created_at DESC LIMIT 50').all();
      res.json(toCamel(notes));
    } catch (err) {
      res.status(500).json({ error: "Failed to fetch notifications" });
    }
  });

  app.post("/api/notifications/:id/read", async (req, res) => {
    const { id } = req.params;
    try {
      const note = await db.prepare('SELECT * FROM notifications WHERE id = ?').get(id) as any;
      if (note && note.type === 'STOCK') {
        const prodName = note.message.split(':')[0].trim();
        await db.prepare(
          "UPDATE notifications SET is_read = 1 WHERE type = 'STOCK' AND (id = ? OR message LIKE ? OR message LIKE ?)"
        ).run(id, `${prodName}:%`, `%${prodName}%`);
      } else {
        await db.prepare('UPDATE notifications SET is_read = 1 WHERE id = ?').run(id);
      }
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ error: "Failed to update notification" });
    }
  });

  app.post("/api/notifications/read-all", async (req, res) => {
    try {
      await db.prepare('UPDATE notifications SET is_read = 1 WHERE is_read = 0').run();
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ error: "Failed to mark all notifications as read" });
    }
  });

  // --- Auto-backup logic ---
  const performAutoBackup = async () => {
    try {
      const tables = [
        'users', 'categories', 'products', 'customers', 
        'sales', 'sale_items', 'payments', 'stock_movements', 
        'customer_history', 'activity_log', 'suppliers', 'supplier_history',
        'settings'
      ];
      const data: any = {};
      for (const table of tables) {
        data[table] = await db.prepare(`SELECT * FROM ${table}`).all();
      }
      data.version = "1.0";
      data.date = new Date().toISOString();

      const filename = `auto_backup_${new Date().toISOString().split('T')[0]}.json`;
      const backupContent = JSON.stringify(data, null, 2);
      
      try {
        if (!fs.existsSync('./backups')) fs.mkdirSync('./backups');
        fs.writeFileSync(`./backups/${filename}`, backupContent);
        await db.prepare('INSERT INTO backup_history (id, filename) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET filename = EXCLUDED.filename').run('latest', filename);
        console.log(`Auto-backup saved to disk: ${filename}`);
      } catch (fsErr) {
        console.log(`Could not save backup to local disk (likely read-only cloud env), skipping local save. Error: ${fsErr.message}`);
      }

      // Try to send email backup if SMTP is configured
      const smtpUser = process.env.SMTP_USER;
      const smtpPass = process.env.SMTP_PASS;
      const backupEmail = process.env.BACKUP_EMAIL || "gamragb@gmail.com";

      if (smtpUser && smtpPass && backupEmail) {
        const transporter = nodemailer.createTransport({
          host: 'smtp.gmail.com',
          port: 465,
          secure: true,
          auth: { user: smtpUser, pass: smtpPass }
        });

        const mailOptions = {
          from: smtpUser,
          to: backupEmail,
          subject: `[AGRI BOUTABSSIL] Auto-Backup - ${new Date().toLocaleDateString()}`,
          text: `Please find attached the automatic backup of your system for ${new Date().toLocaleString()}.\n\nEnvironment: ${process.env.NODE_ENV || 'production'}`,
          attachments: [
            {
              filename: filename,
              content: backupContent
            }
          ]
        };

        await transporter.sendMail(mailOptions);
        console.log(`Email backup sent successfully to ${backupEmail}`);
        return { success: true, emailSent: true };
      } else {
        const msg = !smtpUser || !smtpPass ? "SMTP credentials missing" : "Backup email not configured";
        console.log(`Email backup skipped: ${msg}`);
        return { success: true, emailSent: false, reason: msg };
      }
    } catch (err: any) {
      console.error("Auto-backup failed:", err);
      // Improve error message for SMTP authentication failures
      if (err.message.includes('535') || err.message.toLowerCase().includes('invalid login') || err.message.toLowerCase().includes('authentication failed')) {
        throw new Error("SMTP_AUTH_FAILED: If using Gmail, please use an 'App Password' from your Google Account settings.");
      }
      throw err;
    }
  };

  // --- Google Drive Auto-backup logic (Every 5 hours) ---
  const performDriveAutoBackup = async () => {
    try {
      const authData = (await db.prepare('SELECT tokens FROM google_auth WHERE id = ?').get('main')) as any;
      if (!authData) {
        console.log("Auto-backup to Google Drive skipped: Google account not linked.");
        return;
      }

      console.log("Attempting automatic Google Drive backup...");
      const tokens = JSON.parse(decryptToken(authData.tokens));
      const oauth2Client = new google.auth.OAuth2(
        process.env.GOOGLE_CLIENT_ID,
        process.env.GOOGLE_CLIENT_SECRET,
        `${process.env.APP_URL}/api/auth/google/callback`
      );
      oauth2Client.setCredentials(tokens);

      // Refresh token if needed and save it
      oauth2Client.on('tokens', async (newTokens) => {
        try {
          const row = (await db.prepare('SELECT tokens FROM google_auth WHERE id = ?').get('main')) as any;
          if (row) {
            const currentTokens = JSON.parse(decryptToken(row.tokens));
            const merged = { ...currentTokens, ...newTokens };
            await db.prepare('UPDATE google_auth SET tokens = ? WHERE id = ?').run(encryptToken(JSON.stringify(merged)), 'main');
            console.log("Google Drive access token refreshed and saved during auto-backup.");
          }
        } catch (tokenErr) {
          console.error("Failed to save refreshed Google tokens during auto-backup:", tokenErr);
        }
      });

      const drive = google.drive({ version: 'v3', auth: oauth2Client });

      const tables = [
        'users', 'categories', 'products', 'customers', 
        'sales', 'sale_items', 'payments', 'stock_movements', 
        'customer_history', 'activity_log', 'suppliers', 'supplier_history',
        'settings'
      ];
      const data: any = {};
      for (const table of tables) {
        data[table] = await db.prepare(`SELECT * FROM ${table}`).all();
      }
      const backupContent = JSON.stringify({ data, timestamp: new Date().toISOString() }, null, 2);
      const fileName = `POS_AutoBackup_${new Date().toISOString().replace(/[:.]/g, '-')}.json`;

      const fileMetadata = {
        name: fileName,
        parents: [],
      };
      
      const media = {
        mimeType: 'application/json',
        body: backupContent,
      };

      await drive.files.create({
        requestBody: fileMetadata,
        media: media,
        fields: 'id',
      });

      await db.prepare('INSERT INTO backup_history (id, filename, created_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT (id) DO UPDATE SET filename = EXCLUDED.filename, created_at = CURRENT_TIMESTAMP').run('latest', fileName);
      console.log(`Auto-backup to Google Drive completed successfully: ${fileName}`);
    } catch (e: any) {
      console.error("Auto-backup to Google Drive failed:", e);
    }
  };

  // Each full backup reads the WHOLE database (~6 MB of network transfer on Neon).
  // Render restarts the server often (sleep/wake), so we must NOT back up on every
  // startup. This guard makes sure a scheduled backup runs at most once per `minHours`,
  // using a timestamp stored in the database (survives restarts).
  const shouldRunScheduledBackup = async (key: string, minHours: number): Promise<boolean> => {
    try {
      const row = (await db.prepare(
        'SELECT EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP - created_at)) / 3600 AS hours_ago FROM backup_history WHERE id = ?'
      ).get(key)) as any;
      if (row && row.hours_ago !== null && Number(row.hours_ago) < minHours) {
        console.log(`Scheduled backup "${key}" skipped (last run ${Number(row.hours_ago).toFixed(1)}h ago).`);
        return false;
      }
      await db.prepare(
        'INSERT INTO backup_history (id, filename, created_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT (id) DO UPDATE SET created_at = CURRENT_TIMESTAMP'
      ).run(key, key);
      return true;
    } catch (err) {
      console.error(`Backup guard check failed for "${key}", skipping to protect quota:`, err);
      return false;
    }
  };

  const runScheduledEmailBackup = async () => {
    try {
      if (await shouldRunScheduledBackup('sched_email_backup', 23)) {
        await performAutoBackup();
      }
    } catch (err) {
      console.error("Scheduled auto-backup failed:", err);
    }
  };

  const runScheduledDriveBackup = async () => {
    try {
      if (await shouldRunScheduledBackup('sched_drive_backup', 23)) {
        await performDriveAutoBackup();
      }
    } catch (err) {
      console.error("Scheduled Drive auto-backup failed:", err);
    }
  };

  // Check shortly after startup, then every 6 hours (actual backup runs max once per day)
  setTimeout(runScheduledEmailBackup, 60000);
  setTimeout(runScheduledDriveBackup, 90000);
  setInterval(runScheduledEmailBackup, 6 * 60 * 60 * 1000);
  setInterval(runScheduledDriveBackup, 6 * 60 * 60 * 1000);

  app.post("/api/backup/email/send", authMiddleware, async (req, res) => {
    try {
      const result = await performAutoBackup();
      if (result.emailSent) {
        res.json({ status: "success", message: "Email backup sent successfully." });
      } else {
        res.status(400).json({ status: "error", message: result.reason || "Email not sent" });
      }
    } catch (err: any) {
      if (err.message && err.message.includes('SMTP_AUTH_FAILED')) {
        return res.status(400).json({ status: "error", message: err.message });
      }
      res.status(500).json({ status: "error", message: err.message });
    }
  });

  app.get("/api/backup/latest", authMiddleware, async (req, res) => {
    try {
      const latest = (await db.prepare('SELECT * FROM backup_history WHERE id = ?').get('latest')) as any;
      res.json(latest || null);
    } catch (err) {
      res.status(500).json({ error: "Failed to fetch latest backup" });
    }
  });

  app.get("/api/backup", authMiddleware, async (req, res) => {
    try {
      const data = {
        products: await db.prepare('SELECT * FROM products').all(),
        categories: await db.prepare('SELECT * FROM categories').all(),
        customers: await db.prepare('SELECT * FROM customers').all(),
        suppliers: await db.prepare('SELECT * FROM suppliers').all(),
        sales: await db.prepare('SELECT * FROM sales').all(),
        saleItems: await db.prepare('SELECT * FROM sale_items').all(),
        payments: await db.prepare('SELECT * FROM payments').all(),
        supplierHistory: await db.prepare('SELECT * FROM supplier_history').all(),
        activityLog: await db.prepare('SELECT * FROM activity_log').all(),
        settings: await db.prepare('SELECT * FROM settings').all(),
        version: "1.0",
        date: new Date().toISOString()
      };
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: "Backup failed" });
    }
  });

  app.post("/api/products", validate(schemas.productSchema), async (req, res) => {
    const { name, price, costPrice, qty, minStock, barcode, categoryId, supplier, supplierId, actor, isArchived } = req.body;
    const id = uuidv4();
    try {
      await db.prepare(`
        INSERT INTO products (id, name, price, cost_price, qty, min_stock, barcode, category_id, supplier, supplier_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, name, price, costPrice, qty, minStock, barcode, categoryId, supplier, supplierId);
      
      // Record initial stock movement
      await db.prepare(`
        INSERT INTO stock_movements (id, product_id, product_name, type, quantity, reason, actor, cost_price)
        VALUES (?, ?, ?, 'create', ?, 'Stock Initial / مخزون أولي', ?, ?)
      `).run(uuidv4(), id, name, qty, actor || 'System', costPrice || 0);

      // Create initial lot entry if qty > 0
      if (qty > 0) {
        await db.prepare(`
          INSERT INTO product_lots (id, product_id, qty, cost_price, supplier, supplier_id)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(uuidv4(), id, qty, costPrice || 0, supplier || null, supplierId || null);
      }

      // Update supplier debt if qty > 0 and supplierId provided
      if (qty > 0 && supplierId && costPrice > 0) {
        const costAmount = (costPrice || 0) * qty;
        await db.prepare('UPDATE suppliers SET debt = debt + ? WHERE id = ?').run(costAmount, supplierId);
        await db.prepare(`
          INSERT INTO supplier_history (id, supplier_id, type, amount, description)
          VALUES (?, ?, 'CHARGE', ?, ?)
        `).run(uuidv4(), supplierId, costAmount, `Initial stock: ${name} (${qty} units)`);
      }

      logActivity(req, 'PRODUCT', 'create', `Produit ajouté : ${name} (Qté : ${qty})`, 'system', 'System');
      res.json({ status: "success", id });
    } catch (error) {
      res.status(500).json({ status: "error", message: error.message });
    }
  });

  app.put("/api/products/:id", validate(schemas.productSchema), async (req, res) => {
    const { id } = req.params;
    const { name, price, costPrice, qty, minStock, barcode, categoryId, supplier, supplierId, actor, isArchived } = req.body;
    try {
      const oldProduct = await db.prepare('SELECT * FROM products WHERE id = ?').get(id) as any;
      
      let finalQty = qty;
      if (Boolean(isArchived) && Number(finalQty) > 0) {
        return res.status(400).json({ 
          status: "error", 
          message: "Impossible d'archiver un produit ayant encore du stock (> 0). La quantité doit être 0." 
        });
      }
      const caller = (req as any).user;
      if (caller && !isAdminUser(req) && caller.role !== 'manager' && oldProduct && Number(qty) !== Number(oldProduct.qty)) {
        finalQty = oldProduct.qty;
      }

      await db.prepare(`
        UPDATE products 
        SET name = ?, price = ?, cost_price = ?, qty = ?, min_stock = ?, barcode = ?, category_id = ?, supplier = ?, supplier_id = ?, is_archived = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(name, price, costPrice, finalQty, minStock, barcode, categoryId, supplier, supplierId, isArchived !== undefined ? Boolean(isArchived) : Boolean(oldProduct?.is_archived), id);

      // Keep product lots synchronized with cost_price and quantity
      const activeLots = await db.prepare('SELECT id, qty, cost_price FROM product_lots WHERE product_id = ? AND qty > 0 ORDER BY created_at ASC').all(id);
      if (activeLots.length === 1) {
        await db.prepare('UPDATE product_lots SET cost_price = ?, qty = ? WHERE id = ?').run(costPrice || 0, finalQty, activeLots[0].id);
      } else if (activeLots.length > 1) {
        // Update the latest active lot's cost_price so that currentCostPrice reflects the updated costPrice
        await db.prepare('UPDATE product_lots SET cost_price = ? WHERE id = ?').run(costPrice || 0, activeLots[activeLots.length - 1].id);
      } else if (activeLots.length === 0 && finalQty > 0) {
        await db.prepare(`
          INSERT INTO product_lots (id, product_id, qty, cost_price, supplier, supplier_id)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(uuidv4(), id, finalQty, costPrice || 0, supplier || null, supplierId || null);
      }
      
      let details = `Modification [${name || oldProduct?.name || 'Produit'}]`;
      if (oldProduct) {
        let changes = [];
        if (String(oldProduct.name) !== String(name)) changes.push(`Nom: ${oldProduct.name}->${name}`);
        if (String(oldProduct.price) !== String(price)) changes.push(`Prix: ${oldProduct.price}->${price}`);
        if (String(oldProduct.cost_price) !== String(costPrice)) changes.push(`Coût: ${oldProduct.cost_price}->${costPrice}`);
        if (String(oldProduct.qty) !== String(qty)) changes.push(`Qté: ${oldProduct.qty}->${qty}`);
        if (String(oldProduct.min_stock) !== String(minStock)) changes.push(`MinStock: ${oldProduct.min_stock}->${minStock}`);
        if (String(oldProduct.barcode || '') !== String(barcode || '')) changes.push(`Code-barres: ${oldProduct.barcode || 'aucun'}->${barcode || 'aucun'}`);
        if (String(oldProduct.category_id || '') !== String(categoryId || '')) changes.push(`Catégorie: Changée`);
        if (String(oldProduct.supplier || '') !== String(supplier || '')) changes.push(`Fournisseur: ${oldProduct.supplier || 'aucun'}->${supplier || 'aucun'}`);
        if (changes.length > 0) {
            details += ` : ${changes.join(', ')}`;
        }
      }
      
      const qtyDiff = finalQty - (oldProduct?.qty || 0);
      await db.prepare(`
        INSERT INTO stock_movements (id, product_id, product_name, type, quantity, reason, actor, cost_price)
        VALUES (?, ?, ?, 'update', ?, ?, ?, ?)
      `).run(uuidv4(), id, name, qtyDiff, details, actor || 'System', costPrice || 0);
      
      logActivity(req, 'PRODUCT', 'update', details, 'system', 'System');

      if (finalQty > (minStock || 5)) {
        await resolveStockNotification(name || oldProduct?.name);
      } else {
        await createNotification('STOCK', 'تنبيه مخزون منخفض / Low Stock Alert', 
          `${name}: Current quantity is ${finalQty}`);
      }

      res.json({ status: "success" });
    } catch (error) {
      res.status(500).json({ status: "error", message: error.message });
    }
  });

  
  app.put("/api/products/:id/archive", async (req, res) => {
    const { id } = req.params;
    const { isArchived } = req.body;
    try {
      const oldProduct = await db.prepare('SELECT * FROM products WHERE id = ?').get(id) as any;
      if (!oldProduct) {
        return res.status(404).json({ status: "error", message: "Product not found" });
      }

      const archivedBool = Boolean(isArchived !== false);
      if (archivedBool && Number(oldProduct.qty) > 0) {
        return res.status(400).json({ 
          status: "error", 
          message: "Impossible d'archiver un produit ayant encore du stock (> 0). La quantité doit être 0." 
        });
      }
      await db.prepare('UPDATE products SET is_archived = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
        .run(archivedBool, id);

      if (archivedBool) {
        await resolveStockNotification(oldProduct.name);
        logActivity(req, 'PRODUCT', 'archive', `Produit archivé : ${oldProduct.name}`, 'system', 'System');
      } else {
        logActivity(req, 'PRODUCT', 'unarchive', `Produit restauré depuis les archives : ${oldProduct.name}`, 'system', 'System');
        if (oldProduct.qty <= (oldProduct.min_stock || 5)) {
          await createNotification('STOCK', 'تنبيه مخزون منخفض / Low Stock Alert', 
            `${oldProduct.name}: Current quantity is ${oldProduct.qty}`);
        }
      }

      res.json({ status: "success", isArchived: archivedBool });
    } catch (error: any) {
      console.error("Error in archiving product:", error);
      res.status(500).json({ status: "error", message: error.message });
    }
  });

  app.delete("/api/products/:id", async (req, res) => {
    try {
      const oldProduct = await db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id) as any;
      if (!oldProduct) {
        return res.status(404).json({ status: "error", message: "Produit introuvable" });
      }

      // Security Check: Only Admin (gamra) or user with deleteProducts permission is allowed to delete products
      const caller = (req as any).user;
      const canDeleteProduct = isAdminUser(req) || Boolean(caller?.permissions?.deleteProducts);

      if (!canDeleteProduct) {
        return res.status(403).json({ 
          status: "error", 
          message: "Accès refusé : Seul l'administrateur (gamra) est autorisé à supprimer des produits du système." 
        });
      }

      // Stock Check: Product stock must be 0 to allow deletion
      if (Number(oldProduct.qty) > 0) {
        return res.status(400).json({ 
          status: "error", 
          message: `Impossible de supprimer le produit "${oldProduct.name}" car le stock n'est pas à 0 (quantité restante: ${oldProduct.qty}).` 
        });
      }

      if (oldProduct && oldProduct.supplier_id && oldProduct.qty > 0 && oldProduct.cost_price > 0) {
        const costAmount = oldProduct.qty * oldProduct.cost_price;
        await db.prepare('UPDATE suppliers SET debt = debt - ? WHERE id = ?').run(costAmount, oldProduct.supplier_id);
        await db.prepare(`
          INSERT INTO supplier_history (id, supplier_id, type, amount, description)
          VALUES (?, ?, 'PAYMENT', ?, ?)
        `).run(uuidv4(), oldProduct.supplier_id, costAmount, `Product deleted, stock debt removed: ${oldProduct.name}`);
      }

      if (oldProduct?.name) {
        await resolveStockNotification(oldProduct.name);
      }

      await db.prepare('DELETE FROM products WHERE id = ?').run(req.params.id);
      logActivity(req, 'PRODUCT', 'delete', `Produit supprimé par l'admin : ${oldProduct.name}`, callerId || 'admin', callerName || 'gamra');
      res.json({ status: "success" });
    } catch (error: any) {
      res.status(500).json({ status: "error", message: error.message });
    }
  });

  app.get("/api/products/:id/history", async (req, res) => {
    const { id } = req.params;
    try {
      const query = `
        SELECT 
          'sale' AS type,
          si.qty AS quantity,
          COALESCE(s.customer_name, c.name, 'Client de passage / زبون عابر') AS customer_name,
          s.date AS timestamp,
          u.username AS employee_name,
          ('Facture #' || s.invoice_number) AS reason
        FROM sale_items si
        JOIN sales s ON si.sale_id = s.id
        LEFT JOIN customers c ON s.customer_id = c.id
        LEFT JOIN users u ON s.staff_id = u.id
        WHERE si.product_id = ?
        
        UNION ALL
        
        SELECT 
          sm.type AS type,
          sm.quantity AS quantity,
          NULL AS customer_name,
          sm.timestamp AS timestamp,
          COALESCE(u.username, sm.actor) AS employee_name,
          sm.reason AS reason
        FROM stock_movements sm
        LEFT JOIN users u ON sm.actor = u.id
        WHERE sm.product_id = ? AND sm.type != 'sale'
        
        ORDER BY timestamp DESC
      `;
      let history = await db.prepare(query).all(id, id);
      
      // Check if there is a 'create' or initial movement
      const hasCreate = history.some(item => item.type === 'create');
      if (!hasCreate) {
        // Fetch product details to append a virtual creation log
        const product = await db.prepare('SELECT created_at, updated_at, name, supplier, qty FROM products WHERE id = ?').get(id) as any;
        if (product) {
          // Calculate sum of deltas to backtrack the initial quantity
          let sumDeltas = 0;
          for (const item of history) {
            const typeLower = item.type.toLowerCase();
            if (typeLower === 'sale' || typeLower === 'out') {
              sumDeltas -= item.quantity;
            } else if (typeLower === 'in' || typeLower === 'create' || typeLower === 'update') {
              sumDeltas += item.quantity;
            }
          }

          let initialQty = 0;
          let initialTimestamp = product.created_at;
          let foundInLog = false;

          // Try to search activity_log for initial creation log
          try {
            const creations = await db.prepare(`
              SELECT details, timestamp FROM activity_log 
              WHERE type = 'PRODUCT' AND action = 'create' 
              ORDER BY timestamp DESC
            `).all() as any[];

            const normalizeName = (str: string) => str.toLowerCase().replace(/[^a-z0-9\u0600-\u06FF]/g, '');
            const prodNorm = normalizeName(product.name);
            const matchedAct = creations.find(act => {
              const detailsNorm = normalizeName(act.details);
              return detailsNorm.includes(prodNorm) || prodNorm.includes(detailsNorm);
            });

            if (matchedAct) {
              const qtyMatch = matchedAct.details.match(/(?:Qté\s*:\s*|Qty\s*:\s*|Quantité\s*:\s*|quantité\s*:\s*|qté\s*:\s*)(\d+)/i);
              if (qtyMatch) {
                initialQty = parseInt(qtyMatch[1], 10);
                initialTimestamp = matchedAct.timestamp;
                foundInLog = true;
              }
            }
          } catch (e) {
            console.error("Failed to query activity log for creation:", e);
          }

          if (!foundInLog) {
            initialQty = Math.max(0, product.qty - sumDeltas);
          } else {
            // If found in log, check if there is an unlogged discrepancy
            const diff = product.qty - (initialQty + sumDeltas);
            if (diff !== 0) {
              history.push({
                type: 'update',
                quantity: diff,
                customer_name: null,
                timestamp: initialTimestamp,
                employee_name: 'System',
                reason: diff > 0 
                  ? 'Ajustement de stock (historique) / تعديل المخزون (سابق)' 
                  : 'Ajustement de stock (historique) / تعديل المخزون (سابق)'
              });
            }
          }

          history.push({
            type: 'create',
            quantity: initialQty,
            customer_name: null,
            timestamp: initialTimestamp,
            employee_name: 'System',
            reason: product.supplier 
              ? `Création initiale (Fournisseur: ${product.supplier})` 
              : 'Création initiale du produit / الإنشاء الأول للمنتج'
          });
          
          // Re-sort history by timestamp desc
          history.sort((a: any, b: any) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
        }
      }
      
      res.json(history);
    } catch (error: any) {
      console.error("Error fetching product history:", error);
      res.status(500).json({ status: "error", message: error.message });
    }
  });

  app.post("/api/products/:id/adjust", async (req, res) => {
    const { id } = req.params;
    const { type, quantity, reason, actor, supplierId, costPrice } = req.body;
    const movementId = uuidv4();

    const transaction = async () => {
      const product = (await db.prepare('SELECT name, qty, cost_price, min_stock, is_archived FROM products WHERE id = ?').get(id)) as any;
      if (!product) throw new Error("Product not found");

      const newQty = type === 'in' ? product.qty + quantity : product.qty - quantity;
      
      const unitCost = costPrice !== undefined && costPrice !== null ? costPrice : (product.cost_price || 0);
      const costAmount = unitCost * quantity;

      if (type === 'in') {
        await db.prepare('UPDATE products SET qty = ?, cost_price = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(newQty, unitCost, id);
        await db.prepare(`
          INSERT INTO product_lots (id, product_id, qty, cost_price, supplier, supplier_id)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(uuidv4(), id, quantity, unitCost, product.supplier || null, supplierId || product.supplier_id || null);
      } else {
        await db.prepare('UPDATE products SET qty = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(newQty, id);
      }
      if (type === 'out') {
        let rem = quantity;
        const activeLots = await db.prepare('SELECT id, qty FROM product_lots WHERE product_id = ? AND qty > 0 ORDER BY created_at ASC').all(id);
        for (const lot of activeLots) {
          if (rem <= 0) break;
          const deduct = Math.min(lot.qty, rem);
          await db.prepare('UPDATE product_lots SET qty = qty - ? WHERE id = ?').run(deduct, lot.id);
          rem -= deduct;
        }
      }

      await db.prepare(`
        INSERT INTO stock_movements (id, product_id, product_name, type, quantity, reason, actor, cost_price)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(movementId, id, product.name, type, quantity, reason, actor, unitCost);

      // Check for low stock alert or resolution
      if (newQty <= (product.min_stock || 5) && !product.is_archived) {
        await createNotification('STOCK', 'تنبيه مخزون منخفض / Low Stock Alert', 
          `${product.name}: Current quantity is ${newQty}`);
      } else {
        await resolveStockNotification(product.name);
      }

      // If stock in and supplier provided, update supplier debt
      if (type === 'in' && supplierId && costAmount > 0) {
        await db.prepare('UPDATE suppliers SET debt = debt + ? WHERE id = ?').run(costAmount, supplierId);
        
        await db.prepare(`
          INSERT INTO supplier_history (id, supplier_id, type, amount, description)
          VALUES (?, ?, 'CHARGE', ?, ?)
        `).run(uuidv4(), supplierId, costAmount, `Stock Refill: ${product.name} (${quantity} units @ ${unitCost})`);
      } else if (type === 'out' && supplierId && costAmount > 0) {
        // As requested by user, deduct debt when items are returned to supplier
        await db.prepare('UPDATE suppliers SET debt = debt - ? WHERE id = ?').run(costAmount, supplierId);
        
        await db.prepare(`
          INSERT INTO supplier_history (id, supplier_id, type, amount, description)
          VALUES (?, ?, 'PAYMENT', ?, ?)
        `).run(uuidv4(), supplierId, costAmount, `Returned to Supplier: ${product.name} (${quantity} units @ ${unitCost})`);
      }

      logActivity(req, 'STOCK', 'update', `Stock ${type}: ${product.name} (${quantity} unités)${supplierId ? ' via Fournisseur' : ''}`, actor || 'system', actor || 'System');
    };

    try {
      await transaction();
      res.json({ status: "success" });
    } catch (error) {
      res.status(500).json({ status: "error", message: error.message });
    }
  });

  // --- Categories API ---

  app.post("/api/categories", validate(schemas.categorySchema), async (req, res) => {
    const { name } = req.body;
    const id = uuidv4();
    try {
      await db.prepare('INSERT INTO categories (id, name) VALUES (?, ?)').run(id, name);
      logActivity(req, 'CATEGORY', 'create', `Catégorie créée : ${name}`, 'system', 'System');
      res.json({ status: "success", id });
    } catch (error) {
      res.status(500).json({ status: "error", message: error.message });
    }
  });

  app.delete("/api/categories/:id", async (req, res) => {
    try {
      await db.prepare('DELETE FROM categories WHERE id = ?').run(req.params.id);
      res.json({ status: "success" });
    } catch (error) {
      res.status(500).json({ status: "error", message: error.message });
    }
  });

  // --- Customers API ---
  app.get("/api/customers", async (req, res) => {
    if (!req.query.page) {
      const customers = await db.prepare(`
        SELECT c.*, 
          COALESCE((SELECT SUM(s.total) FROM sales s WHERE s.customer_id = c.id), 0) - COALESCE((SELECT SUM(cr.total_refund) FROM customer_returns cr WHERE cr.customer_id = c.id), 0) as total_spent, 
          COALESCE((SELECT SUM((si.price - COALESCE(si.cost_price, p.cost_price, si.price)) * si.qty) FROM sale_items si JOIN sales s ON si.sale_id = s.id LEFT JOIN products p ON si.product_id = p.id WHERE s.customer_id = c.id), 0) 
            - COALESCE((SELECT SUM(s2.discount) FROM sales s2 WHERE s2.customer_id = c.id), 0) 
            - COALESCE((SELECT SUM(cr.profit_loss) FROM customer_returns cr WHERE cr.customer_id = c.id), 0) as total_profit 
        FROM customers c 
        ORDER BY total_spent DESC, name ASC
      `).all();
      return res.json(toCamel(customers));
    }
    const page = parseInt(req.query.page as string) || 1;
    const limit = parseInt(req.query.limit as string) || 50;
    const total = (await db.prepare('SELECT COUNT(*) as count FROM customers').get() as any).count;
    const customers = await db.prepare(`
      SELECT c.*, 
        COALESCE((SELECT SUM(s.total) FROM sales s WHERE s.customer_id = c.id), 0) - COALESCE((SELECT SUM(cr.total_refund) FROM customer_returns cr WHERE cr.customer_id = c.id), 0) as total_spent, 
        COALESCE((SELECT SUM((si.price - COALESCE(si.cost_price, p.cost_price, si.price)) * si.qty) FROM sale_items si JOIN sales s ON si.sale_id = s.id LEFT JOIN products p ON si.product_id = p.id WHERE s.customer_id = c.id), 0) 
          - COALESCE((SELECT SUM(s2.discount) FROM sales s2 WHERE s2.customer_id = c.id), 0) 
          - COALESCE((SELECT SUM(cr.profit_loss) FROM customer_returns cr WHERE cr.customer_id = c.id), 0) as total_profit 
      FROM customers c 
      ORDER BY total_spent DESC, name ASC 
      LIMIT ? OFFSET ?
    `).all(limit, (page - 1) * limit);
    res.json({ data: toCamel(customers), total, page, limit });
  });

  app.post("/api/customers", validate(schemas.customerSchema), async (req, res) => {
    const { name, email, phone, address, debt, due_date, dueDate } = req.body;
    const finalDueDate = due_date || dueDate || null;
    const id = uuidv4();
    try {
      await db.prepare('INSERT INTO customers (id, name, email, phone, address, debt, due_date) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, name, email || '', phone || '', address || '', debt || 0, finalDueDate);
      if (debt && Number(debt) !== 0) {
        await db.prepare("INSERT INTO customer_history (id, customer_id, type, amount, description) VALUES (?, ?, 'DEBT', ?, 'Solde initial / Dette d ouverture')").run(uuidv4(), id, Number(debt));
      }
      logActivity(req, 'CUSTOMER', 'create', `Client ajouté : ${name} (Dette initiale : ${debt || 0})`, 'system', 'System');
      res.json({ status: "success", id });
    } catch (error: any) {
      res.status(500).json({ status: "error", message: error.message });
    }
  });

  app.post("/api/customers/:id/payment", async (req, res) => {
    const { id } = req.params;
    const { amount, payment_method, check_number, check_due_date, check_owner } = req.body;
    
    // In-memory debounce check (5 seconds)
    const reqKey = `cust_pay_${id}_${amount}_${payment_method || 'CASH'}_${check_number || ''}`;
    if (isDuplicateTransactionRequest(reqKey, 5000)) {
      console.warn(`[Anti-Duplicate] Duplicate customer payment blocked in-memory: customer ${id}, amount ${amount}`);
      return res.json({ status: "success", duplicateIgnored: true });
    }

    // Database duplicate check (within last 5 seconds)
    try {
      const recentDuplicate = await db.prepare(`
        SELECT id FROM payments 
        WHERE customer_id = ? 
          AND ABS(amount - ?) < 0.001 
          AND date >= NOW() - INTERVAL '5 seconds'
      `).get(id, amount);

      if (recentDuplicate) {
        console.warn(`[Anti-Duplicate] Duplicate customer payment blocked via DB check: customer ${id}, amount ${amount}`);
        return res.json({ status: "success", duplicateIgnored: true });
      }
    } catch (checkErr) {
      console.error("[Anti-Duplicate] Error checking duplicate payment:", checkErr);
    }

    const paymentId = uuidv4();
    
    const transaction = async () => {
      const customer = (await db.prepare('SELECT name FROM customers WHERE id = ?').get(id)) as any;
      await db.prepare('UPDATE customers SET debt = debt - ? WHERE id = ?').run(amount, id);
      await db.prepare(`
        INSERT INTO customer_history (id, customer_id, type, amount, description, payment_method, check_number, check_due_date, check_owner)
        VALUES (?, ?, 'PAYMENT', ?, 'Payment Received', ?, ?, ?, ?)
      `).run(paymentId, id, amount, payment_method || 'CASH', check_number || null, check_due_date || null, check_owner || null);
      
      await db.prepare(`
        INSERT INTO payments (id, customer_id, amount, date, payment_method, check_number, check_due_date, check_owner)
        VALUES (?, ?, ?, CURRENT_TIMESTAMP, ?, ?, ?, ?)
      `).run(paymentId, id, amount, payment_method || 'CASH', check_number || null, check_due_date || null, check_owner || null);

      logActivity(req, 'PAYMENT', 'create', `Paiement de ${amount} de ${customer?.name || 'Client'} (${payment_method || 'ESPÈCES'})`, 'system', 'System');
    };

    try {
      await db.transaction(async () => {
        await transaction();
      });
      res.json({ status: "success" });
    } catch (error: any) {
      res.status(500).json({ status: "error", message: error.message });
    }
  });

  app.post("/api/customers/:id/charge", async (req, res) => {
    const { id } = req.params;
    const { amount, description } = req.body;
    
    // In-memory debounce check (5 seconds)
    const reqKey = `cust_charge_${id}_${amount}_${description || ''}`;
    if (isDuplicateTransactionRequest(reqKey, 5000)) {
      console.warn(`[Anti-Duplicate] Duplicate customer charge blocked in-memory: customer ${id}, amount ${amount}`);
      return res.json({ status: "success", duplicateIgnored: true });
    }

    const chargeId = uuidv4();
    
    const transaction = async () => {
      await db.prepare('UPDATE customers SET debt = debt + ? WHERE id = ?').run(amount, id);
      await db.prepare(`
        INSERT INTO customer_history (id, customer_id, type, amount, description)
        VALUES (?, ?, 'DEBT', ?, ?)
      `).run(chargeId, id, amount, description || 'Manual Charge');
    };

    try {
      await transaction();
      res.json({ status: "success" });
    } catch (error: any) {
      res.status(500).json({ status: "error", message: error.message });
    }
  });

  app.post("/api/customers/:id/return", async (req, res) => {
    const { id } = req.params;
    const { productId, qty, price, action, description, actor } = req.body;
    
    // In-memory debounce check (5 seconds)
    const reqKey = `cust_ret_${id}_${productId}_${qty}_${price}_${action || 'debt'}`;
    if (isDuplicateTransactionRequest(reqKey, 5000)) {
      console.warn(`[Anti-Duplicate] Duplicate customer return blocked in-memory`);
      return res.json({ status: "success", duplicateIgnored: true });
    }

    // Database duplicate check (within last 5 seconds)
    try {
      const recentDuplicate = await db.prepare(`
        SELECT id FROM customer_returns 
        WHERE (customer_id = ? OR (customer_id IS NULL AND ? = 'walking'))
          AND product_id = ?
          AND ABS(qty - ?) < 0.001
          AND ABS(total_refund - ?) < 0.01 
          AND date >= NOW() - INTERVAL '5 seconds'
      `).get(id === 'walking' ? null : id, id, productId, Number(qty), Number(qty) * Number(price));

      if (recentDuplicate) {
        console.warn(`[Anti-Duplicate] Duplicate customer return blocked via DB check`);
        return res.json({ status: "success", duplicateIgnored: true });
      }
    } catch (checkErr) {
      console.error("[Anti-Duplicate] Error checking duplicate return:", checkErr);
    }

    const returnId = uuidv4();
    const movementId = uuidv4();
    
    const transaction = async () => {
      let customerName = "Client de passage / زبون عابر";
      
      if (id !== 'walking') {
        const customer = (await db.prepare('SELECT name FROM customers WHERE id = ?').get(id)) as any;
        if (!customer) throw new Error("Customer not found");
        customerName = customer.name;
      }
      
      const product = (await db.prepare('SELECT name, cost_price FROM products WHERE id = ?').get(productId)) as any;
      if (!product) throw new Error("Product not found");

      const numQty = Number(qty);
      const numPrice = Number(price);
      const totalValue = numQty * numPrice;
      const costPrice = Number(product.cost_price || 0);
      const profitLoss = (numPrice - costPrice) * numQty;

      // 1. Put products back into stock
      await db.prepare('UPDATE products SET qty = qty + ? WHERE id = ?').run(numQty, productId);

      // 2. Log stock movement
      await db.prepare(`
        INSERT INTO stock_movements (id, product_id, product_name, type, quantity, reason, timestamp, actor, cost_price)
        VALUES (?, ?, ?, 'IN', ?, ?, CURRENT_TIMESTAMP, ?, ?)
      `).run(movementId, productId, product.name, numQty, `Customer Return: ${customerName}`, actor || 'System', costPrice);

      // 3. Record in customer_returns for accurate deduction from profits & sales
      await db.prepare(`
        INSERT INTO customer_returns (id, customer_id, customer_name, product_id, product_name, qty, price, cost_price, total_refund, profit_loss, action, description, actor)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        returnId,
        id === 'walking' ? null : id,
        customerName,
        productId,
        product.name,
        numQty,
        numPrice,
        costPrice,
        totalValue,
        profitLoss,
        action || 'debt',
        description || '',
        actor || 'System'
      );

      // 4. Update Customer Debt if action is 'debt' (only if not a walking customer)
      if (action === 'debt' && id !== 'walking') {
        await db.prepare('UPDATE customers SET debt = debt - ? WHERE id = ?').run(totalValue, id);
        
        // Log in customer history as a reduction of debt (type PAYMENT)
        await db.prepare(`
          INSERT INTO customer_history (id, customer_id, type, amount, description, payment_method)
          VALUES (?, ?, 'PAYMENT', ?, ?, 'CASH')
        `).run(uuidv4(), id, totalValue, `Retour: ${numQty} x ${product.name} (${description || 'Non spécifié'})`);
      } else if (id !== 'walking') {
        // If cash refund for a registered customer, debt remains the same, log with 0 value to show record of transaction
        await db.prepare(`
          INSERT INTO customer_history (id, customer_id, type, amount, description, payment_method)
          VALUES (?, ?, 'PAYMENT', 0, ?, 'CASH')
        `).run(uuidv4(), id, `Retour Cash: ${numQty} x ${product.name} (Remboursé ${totalValue} DH)`);
      }

      logActivity(req, 'RETURN', 'create', `Retour de ${numQty}x ${product.name} par ${customerName} (Valeur : ${totalValue} DH, Marge déduite : ${profitLoss} DH)`, actor || 'system', 'System');
    };

    try {
      await transaction();
      res.json({ status: "success" });
    } catch (error: any) {
      res.status(500).json({ status: "error", message: error.message });
    }
  });

  app.get("/api/customers/:id/history", async (req, res) => {
    const { id } = req.params;
    try {
      const history = await db.prepare(`
        SELECT 
          id, 
          type, 
          amount, 
          description, 
          date,
          payment_method,
          check_number,
          check_due_date,
          check_owner,
          NULL as invoice_number,
          0 as discount,
          amount as subtotal,
          0 as profit
        FROM customer_history 
        WHERE customer_id = ?
        
        UNION ALL
        
        SELECT 
          s.id, 
          'SALE' as type, 
          s.total as amount, 
          'Sale #' || s.invoice_number as description, 
          s.date,
          s.payment_method,
          s.check_number,
          NULL as check_due_date,
          s.check_owner,
          s.invoice_number,
          COALESCE(s.discount, 0) as discount,
          COALESCE(s.subtotal, s.total + COALESCE(s.discount, 0)) as subtotal,
          (
            COALESCE((
              SELECT SUM((si.price - COALESCE(si.cost_price, p.cost_price, si.price)) * si.qty)
              FROM sale_items si
              LEFT JOIN products p ON si.product_id = p.id
              WHERE si.sale_id = s.id
            ), 0) - COALESCE(s.discount, 0)
          ) as profit
        FROM sales s 
        WHERE s.customer_id = ?
        
        ORDER BY date DESC
      `).all(id, id);
      res.json(toCamel(history));
    } catch (e: any) {
      res.status(500).json({ status: "error", message: e.message });
    }
  });

  app.get("/api/customers/:id/purchased-products", async (req, res) => {
    const { id } = req.params;
    try {
      let productsList;
      if (id === 'walking') {
        productsList = await db.prepare(`
          SELECT DISTINCT p.id, p.name, p.price, p.qty, MAX(si.price) as last_sold_price
          FROM sale_items si
          JOIN sales s ON si.sale_id = s.id
          JOIN products p ON si.product_id = p.id
          WHERE (s.customer_id IS NULL OR s.customer_id = '' OR s.customer_id = 'walking')
          GROUP BY p.id, p.name, p.price, p.qty
          ORDER BY p.name ASC
        `).all();
      } else {
        productsList = await db.prepare(`
          SELECT DISTINCT p.id, p.name, p.price, p.qty, MAX(si.price) as last_sold_price
          FROM sale_items si
          JOIN sales s ON si.sale_id = s.id
          JOIN products p ON si.product_id = p.id
          WHERE s.customer_id = ?
          GROUP BY p.id, p.name, p.price, p.qty
          ORDER BY p.name ASC
        `).all(id);
      }
      res.json(toCamel(productsList));
    } catch (e: any) {
      res.status(500).json({ status: "error", message: e.message });
    }
  });

  app.get("/api/payments", async (req, res) => {
    try {
      const payments = await db.prepare('SELECT p.*, c.name as customerName FROM payments p LEFT JOIN customers c ON p.customer_id = c.id ORDER BY p.date DESC').all();
      res.json(toCamel(payments));
    } catch (e: any) {
      res.status(500).json({ status: "error", message: e.message });
    }
  });

  app.put("/api/customers/:id", async (req, res) => {
    const { id } = req.params;
    const { name, email, phone, address, debt, due_date, dueDate } = req.body;
    const finalDueDate = due_date || dueDate || null;
    try {
      const oldCustomer = await db.prepare('SELECT * FROM customers WHERE id = ?').get(id) as any;
      await db.prepare(`
        UPDATE customers 
        SET name = ?, email = ?, phone = ?, address = ?, debt = ?, due_date = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(name, email, phone, address, debt, finalDueDate, id);
      
      let details = `Client mis à jour : ${name}`;
      if (oldCustomer) {
        let changes = [];
        if (oldCustomer.name != name) changes.push(`Name: ${oldCustomer.name}->${name}`);
        if (oldCustomer.phone != phone) changes.push(`Phone: ${oldCustomer.phone}->${phone}`);
        if (oldCustomer.debt != debt) changes.push(`Debt: ${oldCustomer.debt}->${debt}`);
        if (changes.length > 0) details += ` | Changes: ${changes.join(', ')}`;
      }
      logActivity(req, 'CUSTOMER', 'update', details, 'system', 'System');
      res.json({ status: "success" });
    } catch (error) {
      res.status(500).json({ status: "error", message: error.message });
    }
  });

  app.delete("/api/customers/:id", async (req, res) => {
    const { id } = req.params;
    try {
      const customer = await db.prepare('SELECT * FROM customers WHERE id = ?').get(id) as any;
      if (!customer) {
        return res.status(404).json({ status: "error", message: "Client non trouvé" });
      }

      // 1. Check debt
      if (customer.debt && Math.abs(Number(customer.debt)) > 0.001) {
        return res.status(400).json({ 
          status: "error", 
          message: "Impossible de supprimer ce client car il possède un solde / dette enregistré(e)." 
        });
      }

      // 2. Check sales
      const salesCount = ((await db.prepare('SELECT COUNT(*) as count FROM sales WHERE customer_id = ?').get(id)) as any)?.count || 0;
      if (Number(salesCount) > 0) {
        return res.status(400).json({ 
          status: "error", 
          message: "Impossible de supprimer ce client car il possède des factures de vente enregistrées." 
        });
      }

      // 3. Check payments
      const paymentsCount = ((await db.prepare('SELECT COUNT(*) as count FROM payments WHERE customer_id = ?').get(id)) as any)?.count || 0;
      if (Number(paymentsCount) > 0) {
        return res.status(400).json({ 
          status: "error", 
          message: "Impossible de supprimer ce client car il possède des paiements enregistrés." 
        });
      }

      // 4. Check history
      const historyCount = ((await db.prepare('SELECT COUNT(*) as count FROM customer_history WHERE customer_id = ?').get(id)) as any)?.count || 0;
      if (Number(historyCount) > 0) {
        return res.status(400).json({ 
          status: "error", 
          message: "Impossible de supprimer ce client car il possède un historique de transactions enregistré." 
        });
      }

      // 5. Check returns
      const returnsCount = ((await db.prepare('SELECT COUNT(*) as count FROM customer_returns WHERE customer_id = ?').get(id)) as any)?.count || 0;
      if (Number(returnsCount) > 0) {
        return res.status(400).json({ 
          status: "error", 
          message: "Impossible de supprimer ce client car il possède des retours enregistrés." 
        });
      }

      // Clean up any draft sales
      await db.prepare('DELETE FROM draft_sales WHERE customer_id = ?').run(id);

      // Delete customer
      await db.prepare('DELETE FROM customers WHERE id = ?').run(id);

      logActivity(req, 'CUSTOMER', 'delete', `Client supprimé : ${customer.name}`, 'system', 'System');
      res.json({ status: "success", message: "Client supprimé avec succès" });
    } catch (error: any) {
      res.status(500).json({ status: "error", message: error.message });
    }
  });

  // --- Suppliers API ---
  app.get("/api/suppliers", async (req, res) => {
    const suppliers = await db.prepare(`
      SELECT s.*, 
             (SELECT COALESCE(SUM(qty * cost_price), 0) FROM products WHERE supplier_id = s.id AND qty > 0) as stock_value,
             (SELECT COALESCE(SUM(sm.quantity * sm.cost_price), 0) FROM stock_movements sm JOIN products p ON sm.product_id = p.id WHERE p.supplier_id = s.id AND sm.type = 'sale') as sold_value,
             (SELECT COALESCE(SUM((si.price - COALESCE(si.cost_price, p.cost_price, si.price)) * si.qty), 0) FROM sale_items si JOIN products p ON si.product_id = p.id WHERE p.supplier_id = s.id) as profit
      FROM suppliers s
    `).all();
    res.json(toCamel(suppliers));
  });

  app.post("/api/suppliers", validate(schemas.supplierSchema), async (req, res) => {
    const { name, email, phone, address, debt, due_date, dueDate } = req.body;
    const finalDueDate = due_date || dueDate || null;

    // Check for existing supplier with the same name (case-insensitive)
    const existingSupplier = await db.prepare('SELECT id FROM suppliers WHERE LOWER(name) = LOWER(?)').get(name);
    if (existingSupplier) {
      return res.status(400).json({ status: "error", message: "A supplier with this name already exists / هذا المورد مسجل مسبقاً" });
    }

    const id = uuidv4();
    try {
      await db.prepare('INSERT INTO suppliers (id, name, email, phone, address, debt, due_date) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, name, email || '', phone || '', address || '', debt || 0, finalDueDate);
      logActivity(req, 'SUPPLIER', 'create', `Fournisseur ajouté : ${name} (Dette initiale : ${debt || 0})`, 'system', 'System');
      res.json({ status: "success", id });
    } catch (error: any) {
      res.status(500).json({ status: "error", message: error.message });
    }
  });

  app.put("/api/suppliers/:id", async (req, res) => {
    const { id } = req.params;
    const { name, email, phone, address, debt, due_date, dueDate } = req.body;
    const finalDueDate = due_date || dueDate || null;

    // Check for existing supplier with the same name (case-insensitive) but different ID
    const existingSupplier = await db.prepare('SELECT id FROM suppliers WHERE LOWER(name) = LOWER(?) AND id != ?').get(name, id);
    if (existingSupplier) {
      return res.status(400).json({ status: "error", message: "A supplier with this name already exists / هذا المورد مسجل مسبقاً" });
    }

    try {
      const oldSupplier = await db.prepare('SELECT * FROM suppliers WHERE id = ?').get(id) as any;
      await db.prepare(`
        UPDATE suppliers 
        SET name = ?, email = ?, phone = ?, address = ?, debt = ?, due_date = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(name, email, phone, address, debt, finalDueDate, id);

      let details = `Fournisseur mis à jour : ${name}`;
      if (oldSupplier) {
        let changes = [];
        if (oldSupplier.name != name) changes.push(`Name: ${oldSupplier.name}->${name}`);
        if (oldSupplier.phone != phone) changes.push(`Phone: ${oldSupplier.phone}->${phone}`);
        if (oldSupplier.debt != debt) {
          changes.push(`Debt: ${oldSupplier.debt}->${debt}`);
          const diff = debt - oldSupplier.debt;
          await db.prepare(`
            INSERT INTO supplier_history (id, supplier_id, type, amount, description)
            VALUES (?, ?, ?, ?, ?)
          `).run(uuidv4(), id, diff > 0 ? 'CHARGE' : 'PAYMENT', Math.abs(diff), 'Manual Debt Adjustment');
        }
        if (changes.length > 0) details += ` | Changes: ${changes.join(', ')}`;
      }
      logActivity(req, 'SUPPLIER', 'update', details, 'system', 'System');
      res.json({ status: "success" });
    } catch (error: any) {
      res.status(500).json({ status: "error", message: error.message });
    }
  });

  app.post("/api/suppliers/:id/payment", async (req, res) => {
    const { id } = req.params;
    const { amount, payment_method, check_number, check_due_date, check_owner } = req.body;
    
    // In-memory debounce check (5 seconds)
    const reqKey = `supp_pay_${id}_${amount}_${payment_method || 'CASH'}_${check_number || ''}`;
    if (isDuplicateTransactionRequest(reqKey, 5000)) {
      console.warn(`[Anti-Duplicate] Duplicate supplier payment blocked in-memory: supplier ${id}, amount ${amount}`);
      return res.json({ status: "success", duplicateIgnored: true });
    }

    const historyId = uuidv4();
    
    const transaction = async () => {
      const supplier = (await db.prepare('SELECT name FROM suppliers WHERE id = ?').get(id)) as any;
      await db.prepare('UPDATE suppliers SET debt = debt - ? WHERE id = ?').run(amount, id);
      await db.prepare(`
        INSERT INTO supplier_history (id, supplier_id, type, amount, description, payment_method, check_number, check_due_date, check_owner)
        VALUES (?, ?, 'PAYMENT', ?, 'Payment to Supplier', ?, ?, ?, ?)
      `).run(historyId, id, amount, payment_method || 'CASH', check_number || null, check_due_date || null, check_owner || null);
      
      logActivity(req, 'SUPPLIER_PAYMENT', 'create', `Paiement de ${amount} à ${supplier?.name || 'Fournisseur'} (${payment_method || 'ESPÈCES'})`, 'system', 'System');
    };

    try {
      await transaction();
      res.json({ status: "success" });
    } catch (error: any) {
      res.status(500).json({ status: "error", message: error.message });
    }
  });

  app.post("/api/suppliers/:id/charge", async (req, res) => {
    const { id } = req.params;
    const { amount, description } = req.body;
    
    // In-memory debounce check (5 seconds)
    const reqKey = `supp_charge_${id}_${amount}_${description || ''}`;
    if (isDuplicateTransactionRequest(reqKey, 5000)) {
      console.warn(`[Anti-Duplicate] Duplicate supplier charge blocked in-memory: supplier ${id}, amount ${amount}`);
      return res.json({ status: "success", duplicateIgnored: true });
    }

    const historyId = uuidv4();
    
    const transaction = async () => {
      await db.prepare('UPDATE suppliers SET debt = debt + ? WHERE id = ?').run(amount, id);
      await db.prepare(`
        INSERT INTO supplier_history (id, supplier_id, type, amount, description)
        VALUES (?, ?, 'CHARGE', ?, ?)
      `).run(historyId, id, amount, description || 'New Credit Purchase');
    };

    try {
      await transaction();
      res.json({ status: "success" });
    } catch (error: any) {
      res.status(500).json({ status: "error", message: error.message });
    }
  });

  app.get("/api/suppliers/:id/history", async (req, res) => {
    const history = await db.prepare('SELECT * FROM supplier_history WHERE supplier_id = ? ORDER BY date DESC').all(req.params.id);
    res.json(toCamel(history));
  });

  // --- Draft Sales API ---
  app.get("/api/draft-sales", async (req, res) => {
    try {
      const drafts = await db.prepare('SELECT * FROM draft_sales ORDER BY created_at DESC').all();
      res.json(toCamel(drafts));
    } catch (error: any) {
      res.status(500).json({ status: "error", message: error.message });
    }
  });

  app.post("/api/draft-sales", async (req, res) => {
    const { id, customerId, customerName, cartData, discount, paymentMethod, total } = req.body;
    try {
      await db.prepare(`
        INSERT INTO draft_sales (id, customer_id, customer_name, cart_data, discount, payment_method, total)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET
          customer_id = EXCLUDED.customer_id,
          customer_name = EXCLUDED.customer_name,
          cart_data = EXCLUDED.cart_data,
          discount = EXCLUDED.discount,
          payment_method = EXCLUDED.payment_method,
          total = EXCLUDED.total,
          created_at = CURRENT_TIMESTAMP
      `).run(
        id || uuidv4(),
        customerId || null,
        customerName || null,
        JSON.stringify(cartData),
        discount || 0,
        paymentMethod || 'cash',
        total || 0
      );
      res.json({ status: "success" });
    } catch (error: any) {
      res.status(500).json({ status: "error", message: error.message });
    }
  });

  app.delete("/api/draft-sales/:id", async (req, res) => {
    try {
      await db.prepare('DELETE FROM draft_sales WHERE id = ?').run(req.params.id);
      res.json({ status: "success" });
    } catch (error: any) {
      res.status(500).json({ status: "error", message: error.message });
    }
  });

  // --- Sales API ---
  app.get("/api/sales", async (req, res) => {
    if (!req.query.page) {
      const sales = await db.prepare(`
        SELECT 
          s.*,
          COALESCE(
            (
              SELECT SUM((si.price - COALESCE(si.cost_price, p.cost_price, si.price)) * si.qty)
              FROM sale_items si
              LEFT JOIN products p ON si.product_id = p.id
              WHERE si.sale_id = s.id
            ), 0
          ) - COALESCE(s.discount, 0) as profit
        FROM sales s 
        ORDER BY s.date DESC
      `).all();
      const saleItems = await db.prepare(`
        SELECT si.*, COALESCE(si.cost_price, p.cost_price, 0) as cost_price 
        FROM sale_items si 
        LEFT JOIN products p ON si.product_id = p.id
      `).all();
      const itemsBySale = saleItems.reduce((acc: any, item: any) => {
        if (!acc[item.sale_id]) acc[item.sale_id] = [];
        acc[item.sale_id].push(item);
        return acc;
      }, {});
      const salesWithItems = sales.map((sale: any) => ({
        ...sale,
        items: itemsBySale[sale.id] || []
      }));
      return res.json(toCamel(salesWithItems));
    }
    
    const page = parseInt(req.query.page as string) || 1;
    const limit = parseInt(req.query.limit as string) || 50;
    const search = req.query.search ? `%${req.query.search}%` : null;
    
    let query = `
      SELECT 
        s.*, 
        COALESCE(u.username, u.email, s.staff_id) as staff_name,
        COALESCE(
          (
            SELECT SUM((si.price - COALESCE(si.cost_price, p.cost_price, si.price)) * si.qty)
            FROM sale_items si
            LEFT JOIN products p ON si.product_id = p.id
            WHERE si.sale_id = s.id
          ), 0
        ) - COALESCE(s.discount, 0) as profit
      FROM sales s 
      LEFT JOIN customers c ON s.customer_id = c.id 
      LEFT JOIN users u ON (s.staff_id = u.id OR s.staff_id = u.username)
    `;
    let countQuery = 'SELECT COUNT(*) as count FROM sales s LEFT JOIN customers c ON s.customer_id = c.id LEFT JOIN users u ON (s.staff_id = u.id OR s.staff_id = u.username)';
    let params: any[] = [];
    
    if (search) {
      const searchWhere = ' WHERE CAST(s.invoice_number AS TEXT) LIKE ? OR s.customer_name LIKE ? OR c.name LIKE ? OR s.check_number LIKE ? OR s.check_owner LIKE ? OR s.id LIKE ? OR u.username LIKE ?';
      query += searchWhere;
      countQuery += searchWhere;
      params = [search, search, search, search, search, search, search];
    }
    
    query += ' ORDER BY s.date DESC LIMIT ? OFFSET ?';
    
    const total = (await db.prepare(countQuery).get(...params) as any).count;
    const sales = await db.prepare(query).all(...params, limit, (page - 1) * limit);
    
    const saleIds = sales.map((s: any) => s.id);
    let itemsBySale = {};
    if (saleIds.length > 0) {
      const placeholders = saleIds.map(() => '?').join(',');
      const saleItems = await db.prepare(`
        SELECT si.*, COALESCE(si.cost_price, p.cost_price, 0) as cost_price 
        FROM sale_items si 
        LEFT JOIN products p ON si.product_id = p.id 
        WHERE si.sale_id IN (${placeholders})
      `).all(...saleIds);
      itemsBySale = saleItems.reduce((acc: any, item: any) => {
        if (!acc[item.sale_id]) acc[item.sale_id] = [];
        acc[item.sale_id].push(item);
        return acc;
      }, {});
    }
    
    const salesWithItems = sales.map((sale: any) => ({
      ...sale,
      items: (itemsBySale as any)[sale.id] || []
    }));
    
    res.json({ data: toCamel(salesWithItems), total, page, limit });
  });

  app.get("/api/sales/:id/items", async (req, res) => {
    const { id } = req.params;
    try {
      const items = await db.prepare(`
        SELECT si.*, COALESCE(si.cost_price, p.cost_price, 0) as cost_price 
        FROM sale_items si 
        LEFT JOIN products p ON si.product_id = p.id 
        WHERE si.sale_id = ?
      `).all(id);
      res.json(toCamel(items));
    } catch (e: any) {
      res.status(500).json({ status: "error", message: e.message });
    }
  });

  app.get("/api/checks", async (req, res) => {
    try {
      const checks = await db.prepare(`
        SELECT 
          s.id, 
          COALESCE(s.check_amount, s.total) as total, 
          s.check_number, 
          s.check_owner, 
          s.check_due_date,
          s.check_status,
          s.date, 
          'sale' as type,
          COALESCE(s.customer_name, c.name) as party_name,
          'customer' as party_role
        FROM sales s
        LEFT JOIN customers c ON s.customer_id = c.id
        WHERE LOWER(s.payment_method) = 'check' OR (LOWER(s.payment_method) = 'mixte' AND COALESCE(s.check_amount, 0) > 0)
        
        UNION ALL
        
        SELECT 
          p.id, 
          p.amount as total, 
          p.check_number, 
          p.check_owner, 
          p.check_due_date,
          p.check_status,
          p.date, 
          'payment' as type,
          c.name as party_name,
          'customer' as party_role
        FROM payments p
        LEFT JOIN customers c ON p.customer_id = c.id
        WHERE LOWER(p.payment_method) = 'check'

        UNION ALL

        SELECT
          sh.id,
          sh.amount as total,
          sh.check_number,
          sh.check_owner,
          sh.check_due_date,
          sh.check_status,
          sh.date,
          'supplier_payment' as type,
          sup.name as party_name,
          'supplier' as party_role
        FROM supplier_history sh
        LEFT JOIN suppliers sup ON sh.supplier_id = sup.id
        WHERE LOWER(sh.payment_method) = 'check'
        
        ORDER BY date DESC
      `).all();
      res.json(toCamel(checks));
    } catch (error) {
      console.error("Fetch checks error:", error);
      res.status(500).json({ error: "Failed to fetch checks" });
    }
  });

  app.put("/api/checks/:type/:id/status", async (req, res) => {
    try {
      const { id, type } = req.params;
      const { status } = req.body;
      let tableName = '';
      if (type === 'sale') tableName = 'sales';
      else if (type === 'payment') tableName = 'payments';
      else if (type === 'supplier_payment') tableName = 'supplier_history';
      else return res.status(400).json({ status: "error", message: "Invalid check type" });

      if (type === 'payment') {
        const payment = await db.prepare('SELECT customer_id, amount, check_number, check_status FROM payments WHERE id = ?').get(id) as any;
        if (payment && payment.customer_id && payment.check_status !== status) {
          if (status === 'REJECTED' || status === 'BOUNCED') {
            await db.prepare('UPDATE customers SET debt = debt + ? WHERE id = ?').run(payment.amount, payment.customer_id);
            await db.prepare("INSERT INTO customer_history (id, customer_id, type, amount, description) VALUES (?, ?, 'DEBT', ?, ?)").run(uuidv4(), payment.customer_id, payment.amount, `Chèque impayé / rejeté #${payment.check_number || ''}`);
          } else if ((payment.check_status === 'REJECTED' || payment.check_status === 'BOUNCED') && (status === 'CASHED' || status === 'PENDING')) {
            await db.prepare('UPDATE customers SET debt = debt - ? WHERE id = ?').run(payment.amount, payment.customer_id);
            await db.prepare("INSERT INTO customer_history (id, customer_id, type, amount, description) VALUES (?, ?, 'PAYMENT', ?, ?)").run(uuidv4(), payment.customer_id, payment.amount, `Chèque régularisé #${payment.check_number || ''}`);
          }
        }
      } else if (type === 'sale') {
        const sale = await db.prepare('SELECT customer_id, total, check_amount, check_number, check_status FROM sales WHERE id = ?').get(id) as any;
        const checkVal = Number(sale?.check_amount !== undefined && sale?.check_amount !== null ? sale.check_amount : sale?.total || 0);
        if (sale && sale.customer_id && sale.check_status !== status && checkVal > 0) {
          if (status === 'REJECTED' || status === 'BOUNCED') {
            await db.prepare('UPDATE customers SET debt = debt + ? WHERE id = ?').run(checkVal, sale.customer_id);
            await db.prepare("INSERT INTO customer_history (id, customer_id, type, amount, description) VALUES (?, ?, 'DEBT', ?, ?)").run(uuidv4(), sale.customer_id, checkVal, `Chèque de vente rejeté #${sale.check_number || ''}`);
          } else if ((sale.check_status === 'REJECTED' || sale.check_status === 'BOUNCED') && (status === 'CASHED' || status === 'PENDING')) {
            await db.prepare('UPDATE customers SET debt = debt - ? WHERE id = ?').run(checkVal, sale.customer_id);
            await db.prepare("INSERT INTO customer_history (id, customer_id, type, amount, description) VALUES (?, ?, 'PAYMENT', ?, ?)").run(uuidv4(), sale.customer_id, checkVal, `Chèque de vente régularisé #${sale.check_number || ''}`);
          }
        }
      }

      await db.prepare(`UPDATE ${tableName} SET check_status = $1 WHERE id = $2`).run(status, id);
      res.json({ status: "success", message: "Status updated" });
    } catch (err: any) {
      res.status(500).json({ status: "error", message: err.message });
    }
  });

  app.put("/api/checks/:type/:id/date", async (req, res) => {
    try {
      const { id, type } = req.params;
      const { date } = req.body;
      let tableName = '';
      if (type === 'sale') tableName = 'sales';
      else if (type === 'payment') tableName = 'payments';
      else if (type === 'supplier_payment') tableName = 'supplier_history';
      else return res.status(400).json({ status: "error", message: "Invalid check type" });

      await db.prepare(`UPDATE ${tableName} SET check_due_date = $1 WHERE id = $2`).run(date || null, id);
      res.json({ status: "success", message: "Date updated" });
    } catch (err: any) {
      res.status(500).json({ status: "error", message: err.message });
    }
  });

  app.put("/api/checks/:type/:id/amount", async (req, res) => {
    try {
      const { id, type } = req.params;
      const { amount } = req.body;
      const newAmount = Number(amount);
      
      await db.transaction(async () => {
        if (type === 'sale') {
          const sale = await db.prepare('SELECT total, COALESCE(check_amount, total) as old_amount, customer_id FROM sales WHERE id = ?').get(id) as any;
          if (!sale) throw new Error("Sale not found");
          const diff = sale.old_amount - newAmount;
          await db.prepare('UPDATE sales SET check_amount = ? WHERE id = ?').run(newAmount, id);
          if (sale.customer_id && diff !== 0) {
            await db.prepare('UPDATE customers SET debt = debt + ? WHERE id = ?').run(diff, sale.customer_id);
            const desc = diff > 0 ? `Ajustement Chèque (Reste à payer)` : `Ajustement Chèque (Surplus)`;
            const historyType = diff > 0 ? 'DEBT' : 'PAYMENT';
            await db.prepare('INSERT INTO customer_history (id, customer_id, type, amount, description) VALUES (?, ?, ?, ?, ?)').run(uuidv4(), sale.customer_id, historyType, Math.abs(diff), desc);
          }
        } else if (type === 'payment') {
          const payment = await db.prepare('SELECT amount as old_amount, customer_id FROM payments WHERE id = ?').get(id) as any;
          if (!payment) throw new Error("Payment not found");
          const diff = payment.old_amount - newAmount;
          await db.prepare('UPDATE payments SET amount = ? WHERE id = ?').run(newAmount, id);
          if (payment.customer_id && diff !== 0) {
            await db.prepare('UPDATE customers SET debt = debt + ? WHERE id = ?').run(diff, payment.customer_id);
            const desc = diff > 0 ? `Ajustement Chèque (Reste à payer)` : `Ajustement Chèque (Surplus)`;
            const historyType = diff > 0 ? 'DEBT' : 'PAYMENT';
            await db.prepare('INSERT INTO customer_history (id, customer_id, type, amount, description) VALUES (?, ?, ?, ?, ?)').run(uuidv4(), payment.customer_id, historyType, Math.abs(diff), desc);
          }
        } else if (type === 'supplier_payment') {
          const payment = await db.prepare('SELECT amount as old_amount, supplier_id FROM supplier_history WHERE id = ?').get(id) as any;
          if (!payment) throw new Error("Payment not found");
          const diff = payment.old_amount - newAmount;
          await db.prepare('UPDATE supplier_history SET amount = ? WHERE id = ?').run(newAmount, id);
          if (payment.supplier_id && diff !== 0) {
            await db.prepare('UPDATE suppliers SET debt = debt + ? WHERE id = ?').run(diff, payment.supplier_id);
            const desc = diff > 0 ? `Ajustement Chèque (Reste à payer)` : `Ajustement Chèque (Surplus)`;
            const historyType = diff > 0 ? 'CHARGE' : 'PAYMENT';
            await db.prepare('INSERT INTO supplier_history (id, supplier_id, type, amount, description) VALUES (?, ?, ?, ?, ?)').run(uuidv4(), payment.supplier_id, historyType, Math.abs(diff), desc);
          }
        } else {
          throw new Error("Invalid check type");
        }
      });
      res.json({ status: "success", message: "Amount updated" });
    } catch (err: any) {
      res.status(500).json({ status: "error", message: err.message });
    }
  });

  app.get("/api/dashboard/stats", async (req, res) => {
    try {
      const today = new Date().toISOString().split('T')[0];
      const salesToday = (await db.prepare("SELECT SUM(total) as total, COUNT(*) as count FROM sales WHERE date(date) = ?").get(today) as any) || { total: 0, count: 0 };
      
      const products = await db.prepare('SELECT id, name, qty, min_stock, price FROM products').all() as any[];
      const lowStockCount = products.filter((p: any) => p.qty <= (p.min_stock ?? 5) && p.qty > 0).length;
      const outOfStockCount = products.filter((p: any) => p.qty === 0).length;
      
      const customers = await db.prepare('SELECT SUM(debt) as total_debt FROM customers').get() as any;
      const suppliers = await db.prepare('SELECT SUM(debt) as total_debt FROM suppliers').get() as any;

      const damagesRow = await db.prepare("SELECT SUM(quantity * cost_price) as total_loss FROM stock_movements WHERE type = 'out' AND reason LIKE '[DAMAGE]%'").get() as any;

      res.json({
        salesToday: salesToday.total || 0,
        salesCountToday: salesToday.count || 0,
        lowStockCount,
        outOfStockCount,
        totalCustomerDebt: customers?.total_debt || 0,
        totalSupplierDebt: suppliers?.total_debt || 0,
        productsCount: products.length,
        totalDamagesLoss: damagesRow?.total_loss || 0
      });
    } catch (err: any) {
      res.status(500).json({ status: "error", message: err.message });
    }
  });

  app.get("/api/reports/damages", authMiddleware, async (req, res) => {
    try {
      const damages = await db.prepare("SELECT * FROM stock_movements WHERE type = 'out' AND reason LIKE '[DAMAGE]%' ORDER BY timestamp DESC").all();
      res.json(toCamel(damages));
    } catch (err: any) {
      res.status(500).json({ status: "error", message: err.message });
    }
  });
  app.delete("/api/damages/:id", authMiddleware, async (req, res) => {
    try {
      const movement = await db.prepare("SELECT * FROM stock_movements WHERE id = ?").get(req.params.id) as any;
      if (!movement) {
        return res.status(404).json({ status: "error", message: "Damage record not found" });
      }
      
      await db.prepare("UPDATE products SET qty = qty + ? WHERE id = ?").run(movement.quantity, movement.product_id);
      await db.prepare("DELETE FROM stock_movements WHERE id = ?").run(req.params.id);
      
      res.json({ status: "success" });
    } catch (error: any) {
      res.status(500).json({ status: "error", message: error.message || "Error" });
    }
  });

  app.post("/api/sales", validate(schemas.saleSchema), async (req, res) => {
    const { total, subtotal, discount, paymentMethod, customerId, customerName, staffId, items, checkNumber, checkOwner, checkDueDate, checkAmount, cashAmount, debtAmount } = req.body;
    const saleId = uuidv4();

    const transaction = async () => {
      // 0. Get next invoice number
      const nextInvoice = ((await db.prepare('SELECT COALESCE(MAX(invoice_number), 0) + 1 as next FROM sales').get()) as any).next;

      let finalCash = 0;
      let finalCheck = 0;
      let addedDebt = 0;

      if (paymentMethod === 'debt') {
        addedDebt = total;
      } else if (paymentMethod === 'cash') {
        finalCash = total;
      } else if (paymentMethod === 'check') {
        finalCheck = checkAmount !== undefined && checkAmount !== null ? Number(checkAmount) : total;
        if (finalCheck < total) {
          addedDebt = total - finalCheck;
        }
      } else if (paymentMethod === 'mixte') {
        finalCash = Number(cashAmount || 0);
        finalCheck = Number(checkAmount || 0);
        addedDebt = debtAmount !== undefined && debtAmount !== null ? Number(debtAmount) : Math.max(0, total - finalCash - finalCheck);
      }

      // 1. Create Sale Record
      await db.prepare(`
        INSERT INTO sales (id, invoice_number, total, subtotal, discount, payment_method, customer_id, customer_name, staff_id, check_number, check_owner, check_due_date, check_amount, cash_amount, debt_amount)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(saleId, nextInvoice, total, subtotal, discount, paymentMethod, customerId, customerName, staffId, checkNumber, checkOwner, checkDueDate || null, finalCheck, finalCash, addedDebt);

      // 2. Create Items & Update Stock
      for (const item of items) {
        // Prevent negative stock
        const currentProduct = (await db.prepare('SELECT qty FROM products WHERE id = ?').get(item.productId)) as any;
        if (!currentProduct || currentProduct.qty < item.qty) {
          throw new Error(`Stock insuffisant pour le produit: ${item.name}`);
        }

        await db.prepare('UPDATE products SET qty = qty - ? WHERE id = ?').run(item.qty, item.productId);

        // Deduct from product_lots in FIFO order (oldest lot first) and calculate exact FIFO cost
        let remainingToDeduct = item.qty;
        let totalCostForLine = 0;
        const activeLots = await db.prepare('SELECT id, qty, cost_price FROM product_lots WHERE product_id = ? AND qty > 0 ORDER BY created_at ASC').all(item.productId);
        for (const lot of activeLots) {
          if (remainingToDeduct <= 0) break;
          const deduct = Math.min(lot.qty, remainingToDeduct);
          await db.prepare('UPDATE product_lots SET qty = qty - ? WHERE id = ?').run(deduct, lot.id);
          const lotUnitCost = Number(lot.cost_price || 0);
          totalCostForLine += deduct * lotUnitCost;
          remainingToDeduct -= deduct;

          // Record stock movement for this FIFO lot deduction
          await db.prepare(`
            INSERT INTO stock_movements (id, product_id, product_name, type, quantity, reason, actor, cost_price)
            VALUES (?, ?, ?, 'sale', ?, ?, ?, ?)
          `).run(uuidv4(), item.productId, item.name, deduct, `Sale #${saleId.slice(0, 8)}`, staffId, lotUnitCost);
        }

        // If any remaining quantity without lot (e.g. legacy stock), fallback to product cost_price
        if (remainingToDeduct > 0) {
          const fallbackCost = Number(currentProduct.cost_price || 0);
          totalCostForLine += remainingToDeduct * fallbackCost;
          await db.prepare(`
            INSERT INTO stock_movements (id, product_id, product_name, type, quantity, reason, actor, cost_price)
            VALUES (?, ?, ?, 'sale', ?, ?, ?, ?)
          `).run(uuidv4(), item.productId, item.name, remainingToDeduct, `Sale #${saleId.slice(0, 8)}`, staffId, fallbackCost);
        }

        const avgUnitCost = item.qty > 0 ? (totalCostForLine / item.qty) : (currentProduct.cost_price || 0);

        await db.prepare(`
          INSERT INTO sale_items (sale_id, product_id, name, price, qty, cost_price)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(saleId, item.productId, item.name, item.price, item.qty, avgUnitCost);

        // Check for low stock alert
        const updatedProduct = (await db.prepare('SELECT name, qty, min_stock, is_archived FROM products WHERE id = ?').get(item.productId)) as any;
        if (updatedProduct && !updatedProduct.is_archived && updatedProduct.qty <= (updatedProduct.min_stock || 5)) {
          createNotification('STOCK', 'تنبيه مخزون منخفض / Low Stock Alert', 
            `${updatedProduct.name}: Current quantity is ${updatedProduct.qty}`);
        }
      }

      // 3. Update Customer Debt
      if (addedDebt > 0 && customerId) {
        await db.prepare('UPDATE customers SET debt = debt + ? WHERE id = ?').run(addedDebt, customerId);
        let debtDesc = `Facture #${nextInvoice} (Crédit)`;
        if (paymentMethod === 'check') debtDesc = `Reste de la facture #${nextInvoice} (Chèque)`;
        else if (paymentMethod === 'mixte') debtDesc = `Facture #${nextInvoice} (Paiement mixte - Reste crédit : ${addedDebt} DH)`;
        await db.prepare(`
          INSERT INTO customer_history (id, customer_id, type, amount, description)
          VALUES (?, ?, 'DEBT', ?, ?)
        `).run(uuidv4(), customerId, addedDebt, debtDesc);
      }

      logActivity(req, 'SALE', 'create', `Nouvelle vente - Facture N° ${nextInvoice} - Total : ${total}`, staffId, 'Staff');
    };

    try {
      await db.transaction(async () => {
        await transaction();
      });
      // Get the created serial number to return it
      const serial = ((await db.prepare('SELECT invoice_number FROM sales WHERE id = ?').get(saleId)) as any).invoice_number;
      res.json({ status: "success", id: saleId, invoiceNumber: serial });
    } catch (error: any) {
      res.status(500).json({ status: "error", message: error.message });
    }
  });

  app.put("/api/sales/:id/discount", async (req, res) => {
    try {
      const { id } = req.params;
      const { discount, staffId } = req.body;
      
      const sale = await db.prepare('SELECT * FROM sales WHERE id = ?').get(id) as any;
      if (!sale) return res.status(404).json({ error: "Sale not found" });

      const oldDiscount = sale.discount || 0;
      const discountDiff = discount - oldDiscount;
      
      if (discountDiff === 0) return res.json({ status: "success" });
      
      const newTotal = sale.total - discountDiff;
      
      await db.prepare('UPDATE sales SET discount = ?, total = ? WHERE id = ?').run(discount, newTotal, id);
      
      // Check if this sale generated debt (either purely 'debt', or 'check' with check_amount < original_total)
      const originalTotal = sale.total;
      const isDebt = sale.payment_method === 'debt';
      const isPartialCheck = sale.payment_method === 'check' && sale.check_amount !== null && sale.check_amount < originalTotal;
      
      if ((isDebt || isPartialCheck) && sale.customer_id) {
        await db.prepare('UPDATE customers SET debt = debt - ? WHERE id = ?').run(discountDiff, sale.customer_id);
        
        await db.prepare(`
          INSERT INTO customer_history (id, customer_id, type, amount, description)
          VALUES (?, ?, 'PAYMENT', ?, ?)
        `).run(uuidv4(), sale.customer_id, discountDiff, `Remise ajoutée sur la facture #${sale.invoice_number}`);
      }
      logActivity(req, 'SALE', 'update', `Remise de ${discountDiff} ajoutée à la facture N° ${sale.invoice_number}`, staffId || 'System', 'Staff');
      
      res.json({ status: "success" });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.delete("/api/sales/:id", async (req, res) => {
    try {
      const { id } = req.params;

      // --- Security Check: Only Admin or users with explicit cancelInvoices permission ---
      const caller = (req as any).user;
      const isAuthorized = isAdminUser(req) || Boolean(caller?.permissions?.cancelInvoices);

      if (!isAuthorized) {
        return res.status(403).json({
          status: "error",
          message: "Action non autorisée : Seul l'administrateur est autorisé à annuler une facture."
        });
      }

      const sale = await db.prepare('SELECT * FROM sales WHERE id = ?').get(id) as any;
      if (!sale) return res.status(404).json({ status: "error", message: "Vente introuvable" });

      const items = await db.prepare('SELECT * FROM sale_items WHERE sale_id = ?').all(id) as any[];

      await db.transaction(async (client) => {
        // 1. Restituer le stock de chaque produit
        for (const item of items) {
          if (item.product_id) {
            const qty = Number(item.qty || 0);
            await client.query('UPDATE products SET qty = qty + $1 WHERE id = $2', [qty, item.product_id]);

            // Mettre à jour le dernier lot dans product_lots
            const lotRes = await client.query(
              'SELECT id FROM product_lots WHERE product_id = $1 ORDER BY created_at DESC LIMIT 1',
              [item.product_id]
            );
            if (lotRes.rows.length > 0) {
              await client.query('UPDATE product_lots SET qty = qty + $1 WHERE id = $2', [qty, lotRes.rows[0].id]);
            } else {
              await client.query(
                'INSERT INTO product_lots (id, product_id, qty, cost_price, created_at) VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)',
                [uuidv4(), item.product_id, qty, item.cost_price || 0]
              );
            }

            // Enregistrer le mouvement de stock entrant (annulation)
            await client.query(
              `INSERT INTO stock_movements (id, product_id, product_name, type, quantity, reason, actor, cost_price, timestamp)
               VALUES ($1, $2, $3, 'in', $4, $5, $6, $7, CURRENT_TIMESTAMP)`,
              [
                uuidv4(),
                item.product_id,
                item.name,
                qty,
                `Annulation Facture #${sale.invoice_number}`,
                sale.staff_id || 'system',
                item.cost_price || 0
              ]
            );
          }
        }

        // 2. Déduire la dette client si la facture était à crédit
        if (sale.customer_id && Number(sale.debt_amount) > 0) {
          await client.query(
            'UPDATE customers SET debt = GREATEST(0, debt - $1), updated_at = CURRENT_TIMESTAMP WHERE id = $2',
            [Number(sale.debt_amount), sale.customer_id]
          );
          await client.query(
            `INSERT INTO customer_history (id, customer_id, type, amount, description, date)
             VALUES ($1, $2, 'DEBT_REDUCTION', $3, $4, CURRENT_TIMESTAMP)`,
            [uuidv4(), sale.customer_id, Number(sale.debt_amount), `Annulation Facture #${sale.invoice_number}`]
          );
        }

        // 3. Supprimer les lignes et la facture
        await client.query('DELETE FROM sale_items WHERE sale_id = $1', [id]);
        await client.query('DELETE FROM sales WHERE id = $1', [id]);
      });

      logActivity(req, 'SALE', 'delete', `Annulation et suppression de la facture N° ${sale.invoice_number} (Total : ${sale.total} DH) - Stock réintégré`, sale.staff_id || 'admin', 'Admin');

      res.json({ status: "success", message: `Facture N° ${sale.invoice_number} annulée et stock restitué avec succès` });
    } catch (e: any) {
      console.error("Erreur lors de l'annulation de la vente:", e);
      res.status(500).json({ status: "error", message: e.message });
    }
  });

    // --- Stats API ---
  app.get("/api/stats", async (req, res) => {
    try {
    const totalSales = ((await db.prepare('SELECT COALESCE((SELECT SUM(total) FROM sales), 0) - COALESCE((SELECT SUM(total_refund) FROM customer_returns), 0) as total').get()) as any).total || 0;
    const transactions = ((await db.prepare('SELECT COUNT(*) as count FROM sales').get()) as any).count || 0;
    const totalStock = ((await db.prepare('SELECT SUM(qty) as total FROM products').get()) as any).total || 0;
    const inventoryValue = ((await db.prepare('SELECT SUM(cost_price * qty) as total FROM products').get()) as any).total || 0;
    const expectedProfit = ((await db.prepare('SELECT SUM((price - cost_price) * qty) as total FROM products').get()) as any).total || 0;
    const activeSuppliers = ((await db.prepare('SELECT COUNT(DISTINCT supplier) as count FROM products WHERE supplier IS NOT NULL').get()) as any).count || 0;
    const outstandingDebt = ((await db.prepare('SELECT SUM(debt) as total FROM customers').get()) as any).total || 0;
    const supplierDebt = ((await db.prepare('SELECT SUM(debt) as total FROM suppliers').get()) as any).total || 0;

    const damagesRow = await db.prepare("SELECT COALESCE(SUM(quantity * cost_price), 0) as total_loss, COUNT(*) as count, COALESCE(SUM(quantity), 0) as total_qty FROM stock_movements WHERE type = 'out' AND reason LIKE '[DAMAGE]%'").get() as any;
    const totalDamagesLoss = Number(damagesRow?.total_loss) || 0;
    const damagesCount = Number(damagesRow?.count) || 0;
    const damagesTotalQty = Number(damagesRow?.total_qty) || 0;

    const getBreakdown = async (dateConditionItem: string, dateConditionSale: string) => {
      const profitByMethod = await db.prepare(`
        SELECT 
          CASE 
            WHEN s.payment_method = 'debt' AND COALESCE(c.debt, 0) <= 0 THEN 'cash'
            WHEN s.payment_method = 'check' AND s.check_status = 'CASHED' THEN 'cash'
            ELSE s.payment_method
          END as payment_method,
          SUM((si.price - COALESCE(si.cost_price, p.cost_price, si.price)) * si.qty) as profit
        FROM sale_items si 
        JOIN sales s ON si.sale_id = s.id 
        LEFT JOIN products p ON si.product_id = p.id 
        LEFT JOIN customers c ON s.customer_id = c.id
        ${dateConditionItem}
        GROUP BY 
          CASE 
            WHEN s.payment_method = 'debt' AND COALESCE(c.debt, 0) <= 0 THEN 'cash'
            WHEN s.payment_method = 'check' AND s.check_status = 'CASHED' THEN 'cash'
            ELSE s.payment_method
          END
      `).all() as any[];

      const discountByMethod = await db.prepare(`
        SELECT 
          CASE 
            WHEN s.payment_method = 'debt' AND COALESCE(c.debt, 0) <= 0 THEN 'cash'
            WHEN s.payment_method = 'check' AND s.check_status = 'CASHED' THEN 'cash'
            ELSE s.payment_method
          END as payment_method,
          SUM(s.discount) as discount
        FROM sales s
        LEFT JOIN customers c ON s.customer_id = c.id
        ${dateConditionSale.replace(/WHERE date /g, 'WHERE s.date ')}
        GROUP BY 
          CASE 
            WHEN s.payment_method = 'debt' AND COALESCE(c.debt, 0) <= 0 THEN 'cash'
            WHEN s.payment_method = 'check' AND s.check_status = 'CASHED' THEN 'cash'
            ELSE s.payment_method
          END
      `).all() as any[];

      const breakdown = { cash: 0, debt: 0, check: 0, card: 0, remise: 0, total: 0 };
      
      profitByMethod.forEach((row) => {
        const method = (row.payment_method || 'cash').toLowerCase();
        if (breakdown[method as keyof typeof breakdown] !== undefined) {
          (breakdown[method as keyof typeof breakdown] as number) += row.profit || 0;
        }
      });

      discountByMethod.forEach((row) => {
        const method = (row.payment_method || 'cash').toLowerCase();
        const discount = row.discount || 0;
        breakdown.remise += discount;
        if (breakdown[method as keyof typeof breakdown] !== undefined) {
          (breakdown[method as keyof typeof breakdown] as number) -= discount;
        }
      });

      // Deduct customer returns profit from the period breakdown
      const returnsByMethod = await db.prepare(`
        SELECT 
          CASE 
            WHEN action = 'debt' THEN 'debt'
            ELSE 'cash'
          END as method,
          COALESCE(SUM(profit_loss), 0) as profit_loss
        FROM customer_returns
        ${dateConditionSale.replace(/WHERE date /g, 'WHERE date ').replace(/s\.date/g, 'date')}
        GROUP BY action
      `).all() as any[];

      returnsByMethod.forEach((row) => {
        const method = (row.method || 'cash').toLowerCase();
        const pLoss = Number(row.profit_loss) || 0;
        if (breakdown[method as keyof typeof breakdown] !== undefined) {
          (breakdown[method as keyof typeof breakdown] as number) -= pLoss;
        }
      });

      breakdown.total = Math.max(0, breakdown.cash + breakdown.debt + breakdown.check + breakdown.card);
      return breakdown;
    };

    const dailyProfitBreakdown = await getBreakdown("WHERE s.date >= CURRENT_DATE", "WHERE date >= CURRENT_DATE");
    const weeklyProfitBreakdown = await getBreakdown("WHERE s.date >= DATE_TRUNC('week', CURRENT_DATE)", "WHERE date >= DATE_TRUNC('week', CURRENT_DATE)");
    const monthlyProfitBreakdown = await getBreakdown("WHERE s.date >= DATE_TRUNC('month', CURRENT_DATE)", "WHERE date >= DATE_TRUNC('month', CURRENT_DATE)");
    const yearlyProfitBreakdown = await getBreakdown("WHERE s.date >= DATE_TRUNC('year', CURRENT_DATE)", "WHERE date >= DATE_TRUNC('year', CURRENT_DATE)");
    const allTimeProfitBreakdown = await getBreakdown("", "");

    const dailyProfit = dailyProfitBreakdown.total;
    const weeklyProfit = weeklyProfitBreakdown.total;
    const monthlyProfit = monthlyProfitBreakdown.total;
    const yearlyProfit = yearlyProfitBreakdown.total;
    const totalRealizedProfit = allTimeProfitBreakdown.total;

    // Daily Cash Flow (Trésorerie / Caisse du Jour)
    const cashSalesTodayRow = await db.prepare(`
      SELECT 
        COALESCE(SUM(total), 0) as sales_today,
        COALESCE(SUM(
          CASE 
            WHEN payment_method = 'cash' THEN total 
            WHEN payment_method = 'mixte' THEN COALESCE(cash_amount, 0) 
            ELSE 0 
          END
        ), 0) as cash_sales_today
      FROM sales
      WHERE date >= CURRENT_DATE
    `).get() as any;

    const custPaymentsTodayRow = await db.prepare(`
      SELECT COALESCE(SUM(amount), 0) as total
      FROM payments
      WHERE date >= CURRENT_DATE AND (payment_method = 'cash' OR payment_method IS NULL)
    `).get() as any;

    const suppPaymentsTodayRow = await db.prepare(`
      SELECT COALESCE(SUM(amount), 0) as total
      FROM supplier_history
      WHERE date >= CURRENT_DATE AND type = 'PAYMENT' AND (payment_method = 'cash' OR payment_method IS NULL)
    `).get() as any;

    const cashReturnsTodayRow = await db.prepare(`
      SELECT COALESCE(SUM(total_refund), 0) as total
      FROM customer_returns
      WHERE date >= CURRENT_DATE AND action != 'debt'
    `).get() as any;

    const salesToday = Number(cashSalesTodayRow?.sales_today) || 0;
    const cashSalesToday = Number(cashSalesTodayRow?.cash_sales_today) || 0;
    const customerPaymentsToday = Number(custPaymentsTodayRow?.total) || 0;
    const supplierPaymentsToday = Number(suppPaymentsTodayRow?.total) || 0;
    const cashReturnsToday = Number(cashReturnsTodayRow?.total) || 0;
    const netCashToday = cashSalesToday + customerPaymentsToday - supplierPaymentsToday - cashReturnsToday;

    const dailyCashFlow = {
      salesToday,
      cashSalesToday,
      customerPaymentsToday,
      supplierPaymentsToday,
      cashReturnsToday,
      netCashToday
    };

    // Last 30 days sales & profit trend
    const last30DaysData = await db.prepare(`
      SELECT TO_CHAR(s.date, 'YYYY-MM-DD') as date, 
             COALESCE(SUM(s.total), 0) as amount,
             COALESCE(SUM(s.discount), 0) as discount
      FROM sales s
      WHERE s.date >= CURRENT_DATE - INTERVAL '29 days'
      GROUP BY TO_CHAR(s.date, 'YYYY-MM-DD')
      ORDER BY date ASC
    `).all() as any[];

    const last30DaysProfitData = await db.prepare(`
      SELECT TO_CHAR(s.date, 'YYYY-MM-DD') as date,
             COALESCE(SUM((si.price - COALESCE(si.cost_price, p.cost_price, si.price)) * si.qty), 0) as gross_profit
      FROM sale_items si
      JOIN sales s ON si.sale_id = s.id
      LEFT JOIN products p ON si.product_id = p.id
      WHERE s.date >= CURRENT_DATE - INTERVAL '29 days'
      GROUP BY TO_CHAR(s.date, 'YYYY-MM-DD')
    `).all() as any[];
    
    const last30Days: any[] = [];
    for (let i = 29; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const dateStr = d.toISOString().split('T')[0];
      const found = last30DaysData.find((row) => row.date === dateStr);
      const foundProf = last30DaysProfitData.find((row) => row.date === dateStr);
      const grossProf = Number(foundProf?.gross_profit) || 0;
      const disc = Number(found?.discount) || 0;
      last30Days.push({
        date: `${d.getDate()}/${d.getMonth() + 1}`,
        amount: found ? Number(found.amount) : 0,
        profit: Math.max(0, Math.round((grossProf - disc) * 100) / 100)
      });
    }

    const last7Days = last30Days.slice(-7);

    // Previous 7 days total (for week-over-week comparison)
    const prev7DaysRow = await db.prepare(`
      SELECT COALESCE(SUM(total), 0) as total
      FROM sales
      WHERE date >= CURRENT_DATE - INTERVAL '13 days'
        AND date < CURRENT_DATE - INTERVAL '6 days'
    `).get() as any;
    const prev7DaysTotal = prev7DaysRow?.total || 0;

    // Previous 30 days total
    const prev30DaysRow = await db.prepare(`
      SELECT COALESCE(SUM(total), 0) as total
      FROM sales
      WHERE date >= CURRENT_DATE - INTERVAL '59 days'
        AND date < CURRENT_DATE - INTERVAL '29 days'
    `).get() as any;
    const prev30DaysTotal = prev30DaysRow?.total || 0;

    // Top Selling Products (All time, 7 days, 30 days)
    const topProductsList = await db.prepare(`
      SELECT p.id, p.name, SUM(si.qty) as qty,
             COALESCE(SUM(si.qty * si.price), 0) as total_revenue,
             ROUND(CAST(COALESCE(SUM(si.qty * si.price), 0) / NULLIF(SUM(si.qty), 0) AS numeric), 2) as avg_price,
             MAX(p.price) as price
      FROM sale_items si
      JOIN products p ON si.product_id = p.id
      GROUP BY p.id, p.name
      ORDER BY qty DESC
      LIMIT 5
    `).all();

    const topProducts7Days = await db.prepare(`
      SELECT p.id, p.name, SUM(si.qty) as qty,
             COALESCE(SUM(si.qty * si.price), 0) as total_revenue,
             ROUND(CAST(COALESCE(SUM(si.qty * si.price), 0) / NULLIF(SUM(si.qty), 0) AS numeric), 2) as avg_price,
             MAX(p.price) as price
      FROM sale_items si
      JOIN sales s ON si.sale_id = s.id
      JOIN products p ON si.product_id = p.id
      WHERE s.date >= CURRENT_DATE - INTERVAL '6 days'
      GROUP BY p.id, p.name
      ORDER BY qty DESC
      LIMIT 5
    `).all();

    const topProducts30Days = await db.prepare(`
      SELECT p.id, p.name, SUM(si.qty) as qty,
             COALESCE(SUM(si.qty * si.price), 0) as total_revenue,
             ROUND(CAST(COALESCE(SUM(si.qty * si.price), 0) / NULLIF(SUM(si.qty), 0) AS numeric), 2) as avg_price,
             MAX(p.price) as price
      FROM sale_items si
      JOIN sales s ON si.sale_id = s.id
      JOIN products p ON si.product_id = p.id
      WHERE s.date >= CURRENT_DATE - INTERVAL '29 days'
      GROUP BY p.id, p.name
      ORDER BY qty DESC
      LIMIT 5
    `).all();

    // Dormant Stock (No sales in last 90 days, highest tied up capital)
    const dormantStockList = await db.prepare(`
      SELECT p.id, p.name, p.qty, p.cost_price, (p.qty * p.cost_price) as total_value
      FROM products p
      LEFT JOIN sale_items si ON p.id = si.product_id 
      LEFT JOIN sales s ON si.sale_id = s.id AND s.date >= CURRENT_DATE - INTERVAL '90 days'
      WHERE p.qty > 0
      GROUP BY p.id, p.name, p.qty, p.cost_price
      HAVING COALESCE(SUM(si.qty), 0) = 0
      ORDER BY total_value DESC
      LIMIT 5
    `).all();

    // Global Payment Methods Breakdown
    const paymentMethodsBreakdown = { cash: 0, card: 0, check: 0, debt: 0, total: 0 };
    const salesOverview = await db.prepare(`SELECT payment_method, SUM(total) as amount, SUM(check_amount) as check_amount FROM sales GROUP BY payment_method`).all() as any[];
    const paymentsOverview = await db.prepare(`SELECT payment_method, SUM(amount) as amount FROM payments GROUP BY payment_method`).all() as any[];

    salesOverview.forEach((row) => {
      const m = (row.payment_method || 'cash').toLowerCase();
      if (m === 'check') {
        const cAmt = row.check_amount !== null && row.check_amount !== undefined ? row.check_amount : row.amount;
        paymentMethodsBreakdown.check += cAmt;
      } else if (m === 'cash') paymentMethodsBreakdown.cash += row.amount;
      else if (m === 'card') paymentMethodsBreakdown.card += row.amount;
      else if (m !== 'debt') paymentMethodsBreakdown.check += row.amount; 
    });

    paymentsOverview.forEach((row) => {
      const m = (row.payment_method || 'cash').toLowerCase();
      const amt = row.amount || 0;
      if (m === 'check') paymentMethodsBreakdown.check += amt;
      else if (m === 'card') paymentMethodsBreakdown.card += amt;
      else if (m === 'cash') paymentMethodsBreakdown.cash += amt;
      else paymentMethodsBreakdown.check += amt;
    });

    paymentMethodsBreakdown.debt = outstandingDebt;
    paymentMethodsBreakdown.total = paymentMethodsBreakdown.cash + paymentMethodsBreakdown.card + paymentMethodsBreakdown.check + paymentMethodsBreakdown.debt;

    res.json(toCamel({
      totalSales,
      transactions,
      totalStock,
      inventoryValue,
      expectedProfit,
      activeSuppliers,
      outstandingDebt,
      supplierDebt,
      dailyProfit,
      weeklyProfit,
      monthlyProfit,
      yearlyProfit,
      totalRealizedProfit,
      dailyCashFlow,
      dailyProfitBreakdown,
      weeklyProfitBreakdown,
      monthlyProfitBreakdown,
      yearlyProfitBreakdown,
      paymentMethodsBreakdown,
      last7Days: last7Days,
      last30Days: last30Days,
      topProductsList,
      topProducts7Days,
      topProducts30Days,
      dormantStockList,
      prev7DaysTotal,
      prev30DaysTotal,
      totalDamagesLoss,
      damagesCount,
      damagesTotalQty
    }));
    } catch (err: any) {
      console.error("Stats API error:", err);
      res.status(500).json({ status: "error", message: err.message });
    }
  });

  // --- Communications API (Preserved) ---
  const commLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30,
    message: { status: "error", message: "Too many communication requests, please try again later." }
  });

  app.post("/api/send-email", authMiddleware, commLimiter, async (req, res) => {
    const { to, subject, body, filename, fileBase64 } = req.body;
    const user = process.env.SMTP_USER;
    const pass = process.env.SMTP_PASS;
    if (!user || !pass) return res.status(500).json({ status: "error", message: "SMTP credentials not configured." });

    try {
      const transporter = nodemailer.createTransport({ service: 'gmail', auth: { user, pass } });
      const mailOptions = {
        from: user, to, subject, text: body,
        attachments: filename && fileBase64 ? [{ filename, content: fileBase64, encoding: 'base64' }] : []
      };
      await transporter.sendMail(mailOptions);
      res.json({ status: "success" });
    } catch (error) {
      res.status(500).json({ status: "error", message: error.message });
    }
  });

  app.post("/api/send-whatsapp", authMiddleware, commLimiter, async (req, res) => {
    const { to, body, mediaUrl } = req.body;
    const sid = process.env.TWILIO_ACCOUNT_SID;
    const token = process.env.TWILIO_AUTH_TOKEN;
    const from = process.env.TWILIO_WHATSAPP_NUMBER;
    if (!sid || !token || !from) return res.status(500).json({ status: "error", message: "Twilio credentials not configured." });

    try {
      const client = twilio(sid, token);
      await client.messages.create({ from, to: `whatsapp:${to}`, body, mediaUrl: mediaUrl ? [mediaUrl] : undefined });
      res.json({ status: "success" });
    } catch (error: any) {
      res.status(500).json({ status: "error", message: error.message });
    }
  });

  app.get("/api/activity", authMiddleware, async (req, res) => {
    const { userId } = req.query;

    // Verified caller identity check from JWT middleware
    const isGamraCaller = isAdminUser(req);

    const conditions: string[] = [];
    const params: any[] = [];

    if (!isGamraCaller) {
      conditions.push("actor_id NOT IN ('admin', 'gamra') AND (actor_name IS NULL OR LOWER(actor_name) NOT LIKE '%gamra%') AND (details IS NULL OR LOWER(details) NOT LIKE '%gamra%')");
    }

    if (isGamraCaller) {
      if (userId && userId !== 'admin' && userId !== 'gamra' && userId !== 'all') {
        conditions.push("actor_id = ?");
        params.push(userId);
      }
    } else {
      if (userId) {
        conditions.push("actor_id = ?");
        params.push(userId);
      }
    }

    const whereClause = conditions.length > 0 ? " WHERE " + conditions.join(" AND ") : "";
    
    if (!req.query.page) {
      let query = `SELECT * FROM activity_log ${whereClause} ORDER BY timestamp DESC LIMIT 100`;
      const logs = await db.prepare(query).all(...params);
      return res.json(toCamel(logs));
    }
    
    const page = parseInt(req.query.page as string) || 1;
    const limit = parseInt(req.query.limit as string) || 50;
    
    try {
      let countQuery = `SELECT COUNT(*) as count FROM activity_log ${whereClause}`;
      let dataQuery = `SELECT * FROM activity_log ${whereClause} ORDER BY timestamp DESC LIMIT ? OFFSET ?`;
      const dataParams = [...params, limit, (page - 1) * limit];
 
      const total = (await db.prepare(countQuery).get(...params) as any).count;
      const logs = await db.prepare(dataQuery).all(...dataParams);
      res.json({ data: toCamel(logs), total, page, limit });
    } catch (e: any) {
      res.status(500).json({ status: "error", message: e.message });
    }
  });

  // --- Settings API ---
  app.get("/api/settings", authMiddleware, async (req, res) => {
    try {
      const settings = await db.prepare('SELECT * FROM settings WHERE id = ?').get('main');
      res.json(toCamel(settings || {}));
    } catch (error: any) {
      res.status(500).json({ status: "error", message: error.message });
    }
  });

  app.post("/api/settings", authMiddleware, requireAdmin, async (req, res) => {
    const { shopName, shopAddress, shopPhone } = req.body;
    try {
      await db.prepare(`
        UPDATE settings 
        SET shop_name = ?, shop_address = ?, shop_phone = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(shopName, shopAddress, shopPhone, 'main');
      
      logActivity(req, 'SETTINGS', 'update', `Paramètres de la boutique mis à jour : ${shopName}`, 'admin', 'Admin');
      res.json({ status: "success" });
    } catch (error: any) {
      res.status(500).json({ status: "error", message: error.message });
    }
  });

  // --- Backup & Recovery API ---
  app.get("/api/auth/google/url", authMiddleware, requireAdmin, async (req, res) => {
    try {
      const oauth2Client = new google.auth.OAuth2(
        process.env.GOOGLE_CLIENT_ID,
        process.env.GOOGLE_CLIENT_SECRET,
        `${process.env.APP_URL}/api/auth/google/callback`
      );

      const url = oauth2Client.generateAuthUrl({
        access_type: 'offline',
        scope: [
          'https://www.googleapis.com/auth/drive.file',
          'profile',
          'email'
        ],
        prompt: 'consent'
      });
      res.json({ url });
    } catch (e: any) {
      res.status(500).json({ status: "error", message: e.message });
    }
  });

  app.get("/api/auth/google/callback", async (req, res) => {
    const { code } = req.query;
    if (!code) return res.status(400).send("No code provided");

    try {
      const oauth2Client = new google.auth.OAuth2(
        process.env.GOOGLE_CLIENT_ID,
        process.env.GOOGLE_CLIENT_SECRET,
        `${process.env.APP_URL}/api/auth/google/callback`
      );

      const { tokens } = await oauth2Client.getToken(code as string);
      
      // Store tokens in DB
      await db.prepare('DELETE FROM google_auth WHERE id = ?').run('main');
      await db.prepare('INSERT INTO google_auth (id, tokens) VALUES (?, ?)').run('main', encryptToken(JSON.stringify(tokens)));

      const targetOrigin = process.env.APP_URL ? JSON.stringify(process.env.APP_URL) : 'window.location.origin';
      res.send(`
        <html>
          <body style="font-family: sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; background: #f0f4f8;">
            <div style="background: white; padding: 2rem; border-radius: 1rem; shadow: 0 4px 6px -1px rgb(0 0 0 / 0.1);">
              <h2 style="color: #10b981;">Connetion Réussie !</h2>
              <p>Votre compte Google Drive est maintenant lié. Vous pouvez fermer cette fenêtre.</p>
              <script>
                if (window.opener) {
                  window.opener.postMessage({ type: 'GOOGLE_AUTH_SUCCESS' }, ${targetOrigin});
                  setTimeout(() => window.close(), 2000);
                }
              </script>
            </div>
          </body>
        </html>
      `);
    } catch (e: any) {
      res.status(500).send("Auth failed: " + e.message);
    }
  });

  app.get("/api/backup/drive/status", authMiddleware, async (req, res) => {
    try {
      const auth = (await db.prepare('SELECT tokens FROM google_auth WHERE id = ?').get('main')) as any;
      res.json({ connected: !!auth });
    } catch (e: any) {
      res.json({ connected: false });
    }
  });

  app.post("/api/backup/drive/upload", authMiddleware, requireAdmin, async (req, res) => {
    try {
      const authData = (await db.prepare('SELECT tokens FROM google_auth WHERE id = ?').get('main')) as any;
      if (!authData) return res.status(401).json({ status: "error", message: "Google Drive non connecté" });

      const tokens = JSON.parse(decryptToken(authData.tokens));
      const oauth2Client = new google.auth.OAuth2(
        process.env.GOOGLE_CLIENT_ID,
        process.env.GOOGLE_CLIENT_SECRET,
        `${process.env.APP_URL}/api/auth/google/callback`
      );
      oauth2Client.setCredentials(tokens);

      // Refresh token if needed
      oauth2Client.on('tokens', async (newTokens) => {
        const auth = (await db.prepare('SELECT tokens FROM google_auth WHERE id = ?').get('main')) as any;
        if (auth) {
          const currentTokens = JSON.parse(decryptToken(auth.tokens));
          const merged = { ...currentTokens, ...newTokens };
          await db.prepare('UPDATE google_auth SET tokens = ? WHERE id = ?').run(encryptToken(JSON.stringify(merged)), 'main');
        }
      });

      const drive = google.drive({ version: 'v3', auth: oauth2Client });

      // Gather data (similar to export backup)
      const tables = [
        'users', 'categories', 'products', 'customers', 
        'sales', 'sale_items', 'payments', 'stock_movements', 
        'customer_history', 'activity_log', 'suppliers', 'supplier_history',
        'settings'
      ];
      const data: any = {};
      for (const table of tables) {
        data[table] = await db.prepare(`SELECT * FROM ${table}`).all();
      }
      const backupContent = JSON.stringify({ data, timestamp: new Date().toISOString() }, null, 2);

      const fileName = `POS_Backup_${new Date().toISOString().replace(/[:.]/g, '-')}.json`;

      const fileMetadata = {
        name: fileName,
        parents: [], // Root directory if empty
      };
      
      const media = {
        mimeType: 'application/json',
        body: backupContent,
      };

      const response = await drive.files.create({
        requestBody: fileMetadata,
        media: media,
        fields: 'id',
      });

      await db.prepare('INSERT INTO backup_history (id, filename, created_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT (id) DO UPDATE SET filename = EXCLUDED.filename, created_at = CURRENT_TIMESTAMP').run('latest', fileName);
      logActivity(req, 'SYSTEM', 'backup', `Base de données sauvegardée sur Google Drive : ${fileName}`, 'system', 'System');
      res.json({ status: "success", fileId: response.data.id });
    } catch (e: any) {
      console.error("Drive upload failed:", e);
      if (e.message && e.message.includes('invalid_grant')) {
        await db.prepare('DELETE FROM google_auth WHERE id = ?').run('main');
        return res.status(401).json({ status: "error", message: "invalid_grant: Session expired. Please reconnect to Google Drive." });
      }
      res.status(500).json({ status: "error", message: e.message });
    }
  });

  app.get("/api/backup/export", authMiddleware, requireAdmin, async (req, res) => {
    try {
      const tables = [
        'users', 'categories', 'products', 'customers', 
        'sales', 'sale_items', 'payments', 'stock_movements', 
        'customer_history', 'activity_log', 'suppliers', 'supplier_history',
        'settings'
      ];
      const data: any = {};
      for (const table of tables) {
        data[table] = await db.prepare(`SELECT * FROM ${table}`).all();
      }
      res.json({ status: "success", data, timestamp: new Date().toISOString() });
    } catch (e: any) {
      res.status(500).json({ status: "error", message: e.message });
    }
  });

  app.post("/api/backup/import", authMiddleware, requireAdmin, async (req, res) => {
    const { data } = req.body;
    if (!data) return res.status(400).json({ status: "error", message: "No data provided" });

    const transaction = async () => {
      // Deleting in order to avoid FK issues
      const tables = [
        'sale_items', 
        'stock_movements', 
        'customer_history', 
        'supplier_history', 
        'payments', 
        'sales', 
        'products', 
        'categories', 
        'customers', 
        'suppliers', 
        'activity_log', 
        'users',
        'settings'
      ];
      
      // Clean up existing data
      for (const table of tables) {
        await db.prepare(`DELETE FROM ${table}`).run();
      }

      // Re-insert data in reverse order (parents first)
      const insertOrder = [...tables].reverse();
      const safeColumnRegex = /^[a-zA-Z0-9_]+$/;
      for (const table of insertOrder) {
        const rows = data[table] || [];
        if (rows.length === 0) continue;

        const columns = Object.keys(rows[0]).filter(col => safeColumnRegex.test(col));
        if (columns.length === 0) continue;
        const quotedColumns = columns.map(col => `"${col}"`).join(',');
        const placeholders = columns.map(() => '?').join(',');
        const stmt = await db.prepare(`INSERT INTO ${table} (${quotedColumns}) VALUES (${placeholders})`);
        
        for (const row of rows) {
          const values = columns.map(col => row[col]);
          await stmt.run(...values);
        }
      }
    };

    try {
      await transaction();
      // Re-initialize DB to ensure defaults exist if they were missing in the backup
      await initDb();
      logActivity(req, 'SYSTEM', 'import', 'Base de données restaurée à partir d\'une sauvegarde', 'system', 'System');
      res.json({ status: "success", message: "Backup restored successfully" });
    } catch (e: any) {
      res.status(500).json({ status: "error", message: e.message });
    }
  });

  // Fallback for API routes
  app.all("/api/*", (req, res) => {
    console.log(`404 API: ${req.method} ${req.url}`);
    res.status(404).json({ status: "error", message: `API route not found: ${req.method} ${req.url}` });
  });

  // --- Vite Middleware / Static Serving ---
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({ server: { middlewareMode: true }, appType: "spa" });
    app.use(vite.middlewares);
    app.get('*', async (req, res, next) => {
      const url = req.originalUrl;
      try {
        let template = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf-8');
        template = await vite.transformIndexHtml(url, template);
        res.status(200).set({ 'Content-Type': 'text/html' }).end(template);
      } catch (e) {
        vite.ssrFixStacktrace(e as Error);
        next(e);
      }
    });
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath, {
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html')) {
          res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
          res.setHeader('Pragma', 'no-cache');
          res.setHeader('Expires', '0');
        }
      }
    }));
    app.get('*', (req, res) => {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  // Global error handler
  app.use((err: any, req: any, res: any, next: any) => {
    console.error("Express Error:", err);
    res.status(500).json({ status: "error", message: err.message || "Internal Server Error" });
  });
}

startServer().catch(err => {
  console.error("Critical server startup failure:", err);
  process.exit(1);
});
