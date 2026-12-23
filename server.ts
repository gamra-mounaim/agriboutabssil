import express from "express";
import fs from "fs";
import "dotenv/config";
import path from "path";
import cors from "cors";
import nodemailer from "nodemailer";
import twilio from "twilio";
import db, { initDb, resyncSequences } from "./src/server/database";
import { v4 as uuidv4 } from 'uuid';
import crypto from "node:crypto";
import { promisify } from "node:util";
import { google } from "googleapis";
import { GoogleGenAI, Type } from "@google/genai";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import jwt from "jsonwebtoken";
import { z } from "zod";
import * as schemas from "./src/server/schemas";

const scryptAsync = promisify(crypto.scrypt);
const isProduction = process.env.NODE_ENV === 'production';

const round2 = (val: number): number => Math.round((Number(val || 0) + Number.EPSILON) * 100) / 100;
const round3 = (val: number): number => Math.round((Number(val || 0) + Number.EPSILON) * 1000) / 1000;

const resolveJwtSecret = (): string => {
  const envSecret = process.env.JWT_SECRET?.trim();
  if (envSecret && envSecret.length >= 16) return envSecret;
  if (isProduction) {
    const dbUrl = process.env.DATABASE_URL?.trim();
    if (dbUrl) {
      console.warn("WARNING: JWT_SECRET not set in production. Deriving stable secret from DATABASE_URL — please set JWT_SECRET in Render Environment.");
      return crypto.createHmac('sha256', dbUrl).update('agri-boutabssil-jwt-secret-v1').digest('hex');
    }
    throw new Error("FATAL: JWT_SECRET environment variable must be set (min 16 chars) in production.");
  }
  console.warn("WARNING: JWT_SECRET not set in development. Using ephemeral dev fallback.");
  return 'dev-only-jwt-secret-change-in-production-agri-boutabssil';
};

const JWT_SECRET = resolveJwtSecret();

// Normalize any ENCRYPTION_KEY format (64-char hex OR Render generated base64/alphanumeric string) to 32-byte Buffer
const resolveEncryptionKeyBuffer = (): Buffer => {
  const raw = process.env.ENCRYPTION_KEY?.trim();
  if (raw) {
    if (/^[0-9a-f]{64}$/i.test(raw)) {
      return Buffer.from(raw, 'hex');
    }
    return crypto.createHash('sha256').update(raw).digest();
  }
  if (isProduction) {
    const dbUrl = process.env.DATABASE_URL?.trim();
    if (dbUrl) {
      console.warn("WARNING: ENCRYPTION_KEY not set in production. Deriving stable key from DATABASE_URL — please set ENCRYPTION_KEY in Render Environment.");
      return crypto.createHmac('sha256', dbUrl).update('agri-boutabssil-encryption-key-v1').digest();
    }
    throw new Error("FATAL: ENCRYPTION_KEY environment variable must be set in production.");
  }
  console.warn("WARNING: ENCRYPTION_KEY not set in development. Using dev-only fallback.");
  return crypto.createHash('sha256').update('dev-only-encryption-key-agri-boutabssil').digest();
};

const ENCRYPTION_KEY_BUF = resolveEncryptionKeyBuffer();

// Precomputed dummy scrypt hash to prevent timing-based username enumeration
const DUMMY_SCRYPT_SALT = '00112233445566778899aabbccddeeff';
const DUMMY_SCRYPT_HASH = crypto.scryptSync('dummy-timing-equalizer-password', DUMMY_SCRYPT_SALT, 64);

const hashPassword = async (password: string): Promise<string> => {
  const salt = crypto.randomBytes(16).toString('hex');
  const derivedKey = (await scryptAsync(password, salt, 64)) as Buffer;
  return `scrypt$${salt}$${derivedKey.toString('hex')}`;
};

// Supports both scrypt$ and legacy SHA-256 hashes (auto-upgraded on login) so existing accounts keep working untouched
const verifyPassword = async (rawPassword: string, storedHash: string): Promise<{ valid: boolean; needsUpgrade: boolean }> => {
  if (!storedHash || !rawPassword) {
    await scryptAsync(rawPassword || 'x', DUMMY_SCRYPT_SALT, 64);
    return { valid: false, needsUpgrade: false };
  }
  const trimmed = rawPassword.trim();

  if (storedHash.startsWith('scrypt$')) {
    const parts = storedHash.split('$');
    if (parts.length !== 3) return { valid: false, needsUpgrade: false };
    const [, salt, keyHex] = parts;
    try {
      const derivedKey = (await scryptAsync(trimmed, salt, 64)) as Buffer;
      const keyBuf = Buffer.from(keyHex, 'hex');
      if (derivedKey.length !== keyBuf.length) return { valid: false, needsUpgrade: false };
      return { valid: crypto.timingSafeEqual(derivedKey, keyBuf), needsUpgrade: false };
    } catch {
      return { valid: false, needsUpgrade: false };
    }
  }

  // Legacy SHA-256 support (auto-upgraded to scrypt on successful login without changing the user's password)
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
const MAX_DEDUP_CACHE_SIZE = 2000;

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
    // Hard cap to prevent memory exhaustion under burst traffic
    while (recentTransactionRequests.size > MAX_DEDUP_CACHE_SIZE) {
      const oldestKey = recentTransactionRequests.keys().next().value;
      if (oldestKey !== undefined) recentTransactionRequests.delete(oldestKey);
      else break;
    }
  }
  return false;
}

function clearTransactionRequestKey(key: string): void {
  recentTransactionRequests.delete(key);
}

const getPrimaryAppUrl = (): string => {
  const raw = process.env.PUBLIC_URL?.trim() || process.env.APP_URL?.trim() || '';
  if (!raw) return '';
  const first = raw.split(',').map((s) => s.trim()).filter(Boolean)[0] || '';
  return first.replace(/\/+$/, '');
};
const pendingOAuthStates = new Map<string, { userId: string; expiresAt: number }>();

const safeErrorMessage = (err: any, fallback = "Erreur interne du serveur"): string => {
  if (!isProduction && err?.message) return String(err.message);
  return fallback;
};

// Recompute and sync a product's Weighted Average Cost (WAC) from active FIFO lots
const syncProductWac = async (productId: string) => {
  const row = await db.prepare(`
    SELECT
      COALESCE(SUM(qty), 0) AS total_qty,
      COALESCE(SUM(qty * cost_price), 0) AS total_cost
    FROM product_lots
    WHERE product_id = ? AND qty > 0
  `).get(productId) as any;
  const totalQty = Number(row?.total_qty || 0);
  if (totalQty > 0) {
    const wac = round2(Number(row.total_cost || 0) / totalQty);
    await db.prepare('UPDATE products SET cost_price = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(wac, productId);
  }
};

async function startServer() {
  console.log("Starting server process...");
  const app = express();
  const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;

  // Trust single reverse proxy hop (Render / Nginx) so express-rate-limit tracks real client IPs
  app.set('trust proxy', 1);

  let dbReady = false;

  app.use(helmet({
    contentSecurityPolicy: isProduction
      ? {
          directives: {
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'", "'unsafe-inline'", "https://apis.google.com", "https://www.gstatic.com"],
            styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
            fontSrc: ["'self'", "https://fonts.gstatic.com", "data:"],
            imgSrc: ["'self'", "data:", "blob:", "https://www.gstatic.com", "https://firebasestorage.googleapis.com"],
            connectSrc: ["'self'", "https://*.googleapis.com", "https://*.firebaseio.com", "wss://*.firebaseio.com"],
            frameSrc: ["'self'", "https://*.firebaseapp.com", "https://*.firebaseio.com"],
          },
        }
      : false,
    crossOriginEmbedderPolicy: false,
  }));

  const allowedOrigins = process.env.APP_URL
    ? process.env.APP_URL.split(',').map((o) => o.trim()).filter(Boolean)
    : [];

  app.use(cors({
    origin: (origin, callback) => {
      // Allow same-origin / non-browser requests (no Origin header)
      if (!origin) return callback(null, true);
      if (!isProduction) return callback(null, true);
      if (allowedOrigins.includes(origin)) return callback(null, true);
      return callback(null, false);
    },
    methods: ['GET', 'POST', 'PUT', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization']
  }));

  // Readiness guard so cold-start API calls return clean 503 instead of crashing on uninitialized tables
  app.use('/api', (req, res, next) => {
    if (req.path === '/health' || req.path === '/theme/public') return next();
    if (!dbReady) {
      return res.status(503).json({ status: "error", message: "Serveur en cours d'initialisation, veuillez réessayer dans quelques secondes." });
    }
    return next();
  });

  // Global rate limit for API routes (protects against floods & heavy stats DoS)
  const globalApiLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 300,
    standardHeaders: true,
    legacyHeaders: false,
    message: { status: "error", message: "Trop de requêtes, veuillez réessayer dans une minute." }
  });
  app.use('/api', globalApiLimiter);

  // Default 2MB JSON parser; 50MB parser for /api/backup/import is applied AFTER authMiddleware + requireAdmin!
  app.use((req, res, next) => {
    if (req.path === '/api/backup/import') return next();
    return express.json({ limit: '2mb' })(req, res, next);
  });

  const authMiddleware = async (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ status: "error", message: "Unauthorized: Missing or invalid token" });
    }
    const token = authHeader.split(' ')[1];
    
    try {
      // Reject legacy unsigned tokens
      if (!token || token.includes(':')) {
        return res.status(401).json({ status: "error", message: "Unauthorized: Legacy token format. Please re-login." });
      }

      const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as any;
      const { userId, sessionVersion } = decoded;

      if (!userId || !sessionVersion) {
        return res.status(401).json({ status: "error", message: "Unauthorized: Invalid token payload" });
      }
      
      const user = (await db.prepare('SELECT id, username, role, permissions, session_version FROM users WHERE id = $1').get(userId)) as any;
      if (!user) {
        return res.status(401).json({ status: "error", message: "Unauthorized: User not found" });
      }

      if (parseInt(String(sessionVersion), 10) !== (user.session_version || 1)) {
        return res.status(401).json({ status: "error", message: "Unauthorized: Session expired" });
      }

      let parsedPerms: any = {};
      if (user.permissions) {
        try {
          parsedPerms = typeof user.permissions === 'string' ? JSON.parse(user.permissions) : user.permissions;
        } catch {}
      }

      const effectiveRole = (user.id === 'admin' || user.username?.toLowerCase() === 'gamra') ? 'admin' : (user.role || 'staff');
      const authUser = {
        userId: user.id,
        id: user.id,
        username: user.username,
        role: effectiveRole,
        permissions: parsedPerms,
        sessionVersion: user.session_version || 1
      };

      (req as any).user = authUser;
      next();
    } catch (err) {
      res.status(401).json({ status: "error", message: "Unauthorized: Invalid or expired token" });
    }
  };

  const isAdminUser = (req: express.Request): boolean => {
    const u = (req as any).user;
    if (!u) return false;
    return u.role === 'admin' || u.userId === 'admin' || u.username?.toLowerCase() === 'gamra';
  };

  const hasPermission = (req: express.Request, permKey: string): boolean => {
    if (isAdminUser(req)) return true;
    const u = (req as any).user;
    if (!u) return false;
    return Boolean(u.permissions?.[permKey]);
  };

  const requireAdmin = (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (!isAdminUser(req)) {
      return res.status(403).json({ status: "error", message: "Accès refusé : Privilèges administrateur requis." });
    }
    next();
  };

  const requirePermission = (...permKeys: string[]) => (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (isAdminUser(req)) return next();
    const u = (req as any).user;
    if (!u) return res.status(401).json({ status: "error", message: "Unauthorized" });
    const allowed = permKeys.some((key) => Boolean(u.permissions?.[key]));
    if (!allowed) {
      return res.status(403).json({ status: "error", message: "Accès refusé : Permission insuffisante." });
    }
    next();
  };

  app.get("/api/health", async (req, res) => {
    res.json({ status: "ok", dbReady, timestamp: new Date().toISOString() });
  });

  // Protect all /api routes by default except public auth/health/theme endpoints
  const publicApiPaths = new Set(['/health', '/theme/public', '/auth/login', '/auth/verify', '/auth/google/callback']);
  app.use('/api', (req, res, next) => {
    if (publicApiPaths.has(req.path)) {
      return next();
    }
    return authMiddleware(req, res, next);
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
  const encryptToken = (text: string) => {
    const iv = crypto.randomBytes(12); // NIST-recommended 96-bit IV for AES-256-GCM
    const cipher = crypto.createCipheriv('aes-256-gcm', ENCRYPTION_KEY_BUF, iv);
    let encrypted = cipher.update(text, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const authTag = cipher.getAuthTag().toString('hex');
    return JSON.stringify({ iv: iv.toString('hex'), encrypted, authTag });
  };
  
  const decryptToken = (encryptedData: string) => {
    let data: any;
    try {
      data = JSON.parse(encryptedData);
    } catch {
      throw new Error("Invalid encrypted token payload");
    }
    if (!data?.iv || !data?.encrypted || !data?.authTag) {
      // Legacy plaintext JSON token compatibility
      return encryptedData;
    }
    const decipher = crypto.createDecipheriv('aes-256-gcm', ENCRYPTION_KEY_BUF, Buffer.from(data.iv, 'hex'));
    decipher.setAuthTag(Buffer.from(data.authTag, 'hex'));
    let decrypted = decipher.update(data.encrypted, 'hex', 'utf8');
    decrypted += decipher.final('utf8');
    return decrypted;
  };

  // Uses poolPrepare so non-critical audit log errors never abort an active SQL transaction
  const logActivity = async (req: any, type: string, action: string, details: string, fallbackActorId: string = 'system', fallbackActorName: string = 'System') => {
    try {
      let actorId = fallbackActorId;
      let actorName = fallbackActorName;

      // Always prefer the verified authenticated user from JWT middleware
      if (req && req.user) {
        actorId = req.user.userId || req.user.id || actorId;
        actorName = req.user.username || actorName;
      }

      if (actorId && actorId !== 'system' && (!actorName || actorName === 'System' || actorName === 'Staff')) {
        try {
          const user = await db.poolPrepare('SELECT id, username FROM users WHERE id = ? OR username = ?').get(actorId, actorId) as any;
          if (user && user.username) {
            actorName = user.username;
            actorId = user.id || actorId;
          } else {
            actorName = actorId;
          }
        } catch {
          actorName = actorId;
        }
      }

      await db.poolPrepare(`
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
        const existing = await db.poolPrepare(
          "SELECT id FROM notifications WHERE type = 'STOCK' AND is_read = 0 AND (message LIKE ? OR message LIKE ?) LIMIT 1"
        ).get(`${prodName}:%`, `%${prodName}%`) as any;

        if (existing) {
          await db.poolPrepare(
            "UPDATE notifications SET message = ?, created_at = CURRENT_TIMESTAMP WHERE id = ?"
          ).run(message, existing.id);
          return;
        }
      }

      await db.poolPrepare(`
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
      await db.poolPrepare(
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
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { status: "error", message: "Trop de tentatives de connexion, veuillez réessayer plus tard." }
  });

  const authActionLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { status: "error", message: "Trop de requêtes d'authentification, veuillez patienter." }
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

  app.post("/api/auth/login", loginLimiter, validate(schemas.loginSchema), async (req, res) => {
    const { username, password: rawPassword } = req.body;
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

        const { valid, needsUpgrade } = await verifyPassword(rawPassword, user.password);
        if (valid) {
          if (needsUpgrade) {
            try {
              // Transparent hash upgrade to scrypt — user's actual password stays 100% identical
              const upgradedHash = await hashPassword(rawPassword.trim());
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
      } else {
        // Equalize response timing when user does not exist
        const dummy = (await scryptAsync(rawPassword.trim(), DUMMY_SCRYPT_SALT, 64)) as Buffer;
        crypto.timingSafeEqual(dummy, DUMMY_SCRYPT_HASH);
      }

      res.status(401).json({ status: "error", message: "Invalid username or password" });
    } catch (error: any) {
      console.error("Login error:", error);
      res.status(500).json({ status: "error", message: safeErrorMessage(error, "Erreur lors de la connexion") });
    }
  });

  app.post("/api/auth/verify", authActionLimiter, async (req, res) => {
    const { userId, sessionVersion } = req.body || {};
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
      const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as any;
      if (!decoded || decoded.userId !== userId) {
        return res.json({ status: "invalid", message: "Token user mismatch" });
      }

      const user = (await db.prepare('SELECT id, username, role, permissions, session_version FROM users WHERE id = $1').get(userId)) as any;
      if (!user) {
        return res.json({ status: "invalid", message: "User not found" });
      }

      const currentVersion = user.session_version || 1;
      const clientVersion = sessionVersion !== undefined ? parseInt(String(sessionVersion), 10) : decoded.sessionVersion;

      if (clientVersion !== undefined && clientVersion !== currentVersion) {
        return res.json({ status: "invalid", message: "Session expired or logged out from another device" });
      }

      let parsedPerms: any = {};
      if (user.permissions) {
        try {
          parsedPerms = typeof user.permissions === 'string' ? JSON.parse(user.permissions) : user.permissions;
        } catch {}
      }
      const effectiveRole = (user.id === 'admin' || user.username?.toLowerCase() === 'gamra') ? 'admin' : (user.role || 'staff');

      return res.json({
        status: "valid",
        user: {
          id: user.id,
          username: user.username,
          role: effectiveRole,
          permissions: parsedPerms,
          sessionVersion: currentVersion,
        }
      });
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
      res.status(500).json({ status: "error", message: safeErrorMessage(error) });
    }
  });

  app.post("/api/auth/change-password", authActionLimiter, authMiddleware, validate(schemas.changePasswordSchema), async (req, res) => {
    const { oldPassword, newPassword } = req.body;
    const userId = (req as any).user?.userId;

    try {
      const user = (await db.prepare('SELECT password, session_version, username FROM users WHERE id = $1').get(userId)) as any;
      if (!user) {
        return res.status(404).json({ status: "error", message: "User not found" });
      }

      const { valid } = await verifyPassword(oldPassword, user.password);
      if (!valid) {
        return res.status(400).json({ status: "error", message: "Incorrect current password" });
      }

      const hashedNew = await hashPassword(newPassword.trim());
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
      res.status(500).json({ status: "error", message: safeErrorMessage(error) });
    }
  });

  app.post("/api/auth/register", authMiddleware, requireAdmin, validate(schemas.registerSchema), async (req, res) => {
    const { username, password: rawPassword, role, permissions } = req.body;
    const usernameLower = username.trim().toLowerCase();
    const hashedPassword = await hashPassword(rawPassword.trim());
    
    try {
      const existing = await db.prepare('SELECT id FROM users WHERE lower(username) = ?').get(usernameLower);
      if (existing) {
        return res.status(400).json({ status: "error", message: "Username already exists" });
      }

      await db.prepare(`
        INSERT INTO users (id, username, password, role, permissions)
        VALUES (?, ?, ?, ?, ?)
      `).run(usernameLower, usernameLower, hashedPassword, role || 'staff', JSON.stringify(permissions || {}));
      
      logActivity(req, 'STAFF', 'create', `Nouvel utilisateur créé : ${usernameLower} (${role || 'staff'})`);
      res.json({ status: "success" });
    } catch (error: any) {
      res.status(500).json({ status: "error", message: safeErrorMessage(error) });
    }
  });

  // --- Users API ---
  app.get("/api/users", authMiddleware, async (req, res) => {
    try {
      if (isAdminUser(req)) {
        const users = await db.prepare('SELECT id, username, role, permissions, created_at FROM users').all();
        const formattedUsers = users.map((u: any) => {
          let perms = {};
          try { perms = u.permissions ? (typeof u.permissions === 'string' ? JSON.parse(u.permissions) : u.permissions) : {}; } catch {}
          return { ...toCamel(u), permissions: perms };
        });
        return res.json(formattedUsers);
      }
      // Non-admin staff only receive minimal display names (never roles/permissions of other accounts)
      const users = await db.prepare("SELECT id, username FROM users WHERE id != 'admin' AND LOWER(username) != 'gamra'").all();
      res.json(toCamel(users));
    } catch (error: any) {
      res.status(500).json({ status: "error", message: safeErrorMessage(error) });
    }
  });

  app.put("/api/users/:id", authMiddleware, requireAdmin, validate(schemas.updateUserSchema), async (req, res) => {
    const { id } = req.params;
    const { role, permissions, password } = req.body;
    try {
      const existing = await db.prepare('SELECT id, username, role, permissions, session_version FROM users WHERE id = ?').get(id) as any;
      if (!existing) {
        return res.status(404).json({ status: "error", message: "Utilisateur introuvable" });
      }

      const isPrimaryAdmin = existing.id === 'admin' || existing.username?.toLowerCase() === 'gamra';
      const nextRole = isPrimaryAdmin ? 'admin' : (role !== undefined ? role : (existing.role || 'staff'));

      let existingPerms = {};
      try {
        existingPerms = existing.permissions
          ? (typeof existing.permissions === 'string' ? JSON.parse(existing.permissions) : existing.permissions)
          : {};
      } catch {}
      const nextPerms = permissions !== undefined ? permissions : existingPerms;

      const hasPasswordUpdate = typeof password === 'string' && password.trim().length > 0;
      if (hasPasswordUpdate && password.trim().length < 6) {
        return res.status(400).json({ status: "error", message: "Le mot de passe doit contenir au moins 6 caractères." });
      }

      // Revoke active sessions whenever password changes or a non-primary user's role/permissions are modified
      const shouldBumpSession = hasPasswordUpdate || (!isPrimaryAdmin && (role !== undefined || permissions !== undefined));
      const nextSessionVersion = shouldBumpSession ? (existing.session_version || 1) + 1 : (existing.session_version || 1);

      if (hasPasswordUpdate) {
        const hashedPassword = await hashPassword(password.trim());
        await db.prepare(`
          UPDATE users 
          SET role = ?, permissions = ?, password = ?, session_version = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(nextRole, JSON.stringify(nextPerms), hashedPassword, nextSessionVersion, id);
      } else {
        await db.prepare(`
          UPDATE users 
          SET role = ?, permissions = ?, session_version = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(nextRole, JSON.stringify(nextPerms), nextSessionVersion, id);
      }
      logActivity(req, 'STAFF', 'update', `Compte utilisateur modifié : ${existing.username} (${nextRole})`);
      res.json({ status: "success" });
    } catch (error: any) {
      res.status(500).json({ status: "error", message: safeErrorMessage(error) });
    }
  });

  app.delete("/api/users/:id", authMiddleware, requireAdmin, async (req, res) => {
    const { id } = req.params;
    if (id === 'admin' || id.toLowerCase() === 'gamra') {
      return res.status(400).json({ status: "error", message: "Impossible de supprimer le compte administrateur principal." });
    }
    try {
      let deletedCount = 0;
      await db.transaction(async () => {
        await db.prepare('UPDATE sales SET staff_id = NULL WHERE staff_id = ?').run(id);
        await db.prepare('UPDATE payments SET staff_id = NULL WHERE staff_id = ?').run(id);
        const delRes = await db.prepare('DELETE FROM users WHERE id = ?').run(id) as any;
        deletedCount = delRes?.rowCount ?? 0;
      });
      if (deletedCount === 0) {
        return res.status(404).json({ status: "error", message: "Utilisateur introuvable." });
      }
      logActivity(req, 'STAFF', 'delete', `Compte utilisateur supprimé : ${id}`);
      res.json({ status: "success" });
    } catch (error: any) {
      res.status(500).json({ status: "error", message: safeErrorMessage(error) });
    }
  });

  // --- Products API ---
  app.get("/api/products", async (req, res) => {
    try {
      const canSeeCost = hasPermission(req, 'viewCostPrice');
      if (req.query.page) {
        const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
        const limit = Math.min(200, Math.max(1, parseInt(req.query.limit as string, 10) || 50));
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
        const total = totalResult?.count ? parseInt(totalResult.count, 10) : 0;
        const products = await db.prepare(query).all(...params, limit, (page - 1) * limit);
        const data = toCamel(products).map((p: any) => (canSeeCost ? p : { ...p, costPrice: 0 }));
        
        return res.json({ data, total, page, limit });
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
        const totalLotQty = pLots.reduce((s: number, l: any) => s + (Number(l.qty) || 0), 0);
        const totalLotCost = pLots.reduce((s: number, l: any) => s + (Number(l.qty) || 0) * (Number(l.costPrice) || 0), 0);
        // Use exact Weighted Average Cost (WAC) across active FIFO lots
        const currentCostPrice = totalLotQty > 0 ? round2(totalLotCost / totalLotQty) : Number(p.cost_price || 0);
        const camel = toCamel(p);
        if (!canSeeCost) {
          return {
            ...camel,
            costPrice: 0,
            lots: []
          };
        }
        return {
          ...camel,
          costPrice: currentCostPrice,
          lots: pLots
        };
      });

      res.json(productsWithLots);
    } catch (err: any) {
      console.error("Error in GET /api/products:", err);
      res.status(500).json({ status: "error", message: safeErrorMessage(err, "Failed to fetch products from database") });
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

  // Complete list of tables to include in backups (includes FIFO lots, returns, and drafts)
  const FULL_BACKUP_TABLES = [
    'users', 'categories', 'products', 'product_lots', 'customers', 
    'sales', 'sale_items', 'payments', 'stock_movements', 
    'customer_history', 'customer_returns', 'activity_log', 'suppliers', 'supplier_history',
    'draft_sales', 'settings', 'financial_reports_archive'
  ];

  // --- Auto-backup logic ---
  const performAutoBackup = async () => {
    try {
      const data: any = {};
      for (const table of FULL_BACKUP_TABLES) {
        if (table === 'users') {
          // Omit password hashes from emailed/disk backups for security
          data[table] = await db.prepare(`SELECT id, username, role, email, permissions, session_version, updated_at, created_at FROM users`).all();
        } else {
          data[table] = await db.prepare(`SELECT * FROM ${table}`).all();
        }
      }
      data.version = "2.0";
      data.date = new Date().toISOString();

      const filename = `auto_backup_${new Date().toISOString().split('T')[0]}.json`;
      const backupContent = JSON.stringify(data, null, 2);
      
      try {
        if (!fs.existsSync('./backups')) fs.mkdirSync('./backups');
        fs.writeFileSync(`./backups/${filename}`, backupContent, { mode: 0o600 });
        await db.prepare('INSERT INTO backup_history (id, filename, created_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT (id) DO UPDATE SET filename = EXCLUDED.filename, created_at = CURRENT_TIMESTAMP').run('latest', filename);
        console.log(`Auto-backup saved to disk: ${filename}`);
      } catch (fsErr: any) {
        console.log(`Could not save backup to local disk (likely read-only cloud env), skipping local save. Error: ${fsErr.message}`);
      }

      // Try to send email backup if SMTP and BACKUP_EMAIL are configured
      const smtpUser = process.env.SMTP_USER;
      const smtpPass = process.env.SMTP_PASS;
      const backupEmail = process.env.BACKUP_EMAIL?.trim() || '';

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
      if (err.message?.includes('535') || err.message?.toLowerCase().includes('invalid login') || err.message?.toLowerCase().includes('authentication failed')) {
        throw new Error("SMTP_AUTH_FAILED: If using Gmail, please use an 'App Password' from your Google Account settings.");
      }
      throw err;
    }
  };

  // --- Google Drive Auto-backup logic ---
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
        `${getPrimaryAppUrl()}/api/auth/google/callback`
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

      const data: any = {};
      for (const table of FULL_BACKUP_TABLES) {
        if (table === 'users') {
          data[table] = await db.prepare(`SELECT id, username, role, email, permissions, session_version, updated_at, created_at FROM users`).all();
        } else {
          data[table] = await db.prepare(`SELECT * FROM ${table}`).all();
        }
      }
      const backupContent = JSON.stringify({ data, version: "2.0", timestamp: new Date().toISOString() }, null, 2);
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

  const isAutoBackupEnabled = async (): Promise<boolean> => {
    try {
      const row = (await db.prepare('SELECT auto_backup FROM settings WHERE id = ?').get('main')) as any;
      return row?.auto_backup !== false;
    } catch {
      return true;
    }
  };

  const shouldRunScheduledBackup = async (key: string, minHours: number): Promise<boolean> => {
    try {
      if (!(await isAutoBackupEnabled())) {
        console.log(`Scheduled backup "${key}" skipped (disabled in settings).`);
        return false;
      }
      const row = (await db.prepare(
        'SELECT EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP - created_at)) / 3600 AS hours_ago FROM backup_history WHERE id = ?'
      ).get(key)) as any;
      if (row && row.hours_ago !== null && Number(row.hours_ago) < minHours) {
        console.log(`Scheduled backup "${key}" skipped (last run ${Number(row.hours_ago).toFixed(1)}h ago).`);
        return false;
      }
      return true;
    } catch (err) {
      console.error(`Backup guard check failed for "${key}", skipping to protect quota:`, err);
      return false;
    }
  };

  const markScheduledBackupDone = async (key: string) => {
    try {
      await db.prepare(
        'INSERT INTO backup_history (id, filename, created_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT (id) DO UPDATE SET created_at = CURRENT_TIMESTAMP'
      ).run(key, key);
    } catch (err) {
      console.error(`Failed to mark scheduled backup "${key}" timestamp:`, err);
    }
  };

  const runScheduledEmailBackup = async () => {
    try {
      if (await shouldRunScheduledBackup('sched_email_backup', 23)) {
        const res = await performAutoBackup();
        if (res?.success) await markScheduledBackupDone('sched_email_backup');
      }
    } catch (err) {
      console.error("Scheduled auto-backup failed:", err);
    }
  };

  const runScheduledDriveBackup = async () => {
    try {
      if (await shouldRunScheduledBackup('sched_drive_backup', 23)) {
        await performDriveAutoBackup();
        await markScheduledBackupDone('sched_drive_backup');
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

  app.post("/api/backup/email/send", authMiddleware, requireAdmin, async (req, res) => {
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
      res.status(500).json({ status: "error", message: safeErrorMessage(err) });
    }
  });

  app.get("/api/backup/latest", authMiddleware, requireAdmin, async (req, res) => {
    try {
      const latest = (await db.prepare('SELECT * FROM backup_history WHERE id = ?').get('latest')) as any;
      res.json(latest || null);
    } catch (err) {
      res.status(500).json({ error: "Failed to fetch latest backup" });
    }
  });

  app.get("/api/backup", authMiddleware, requireAdmin, async (req, res) => {
    try {
      const data: any = {};
      for (const table of FULL_BACKUP_TABLES) {
        if (table === 'users') {
          data[table] = await db.prepare('SELECT id, username, role, email, permissions, session_version, updated_at, created_at FROM users').all();
        } else {
          data[table] = await db.prepare(`SELECT * FROM ${table}`).all();
        }
      }
      data.version = "2.0";
      data.date = new Date().toISOString();
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: "Backup failed" });
    }
  });

  app.post("/api/products", requirePermission('editStock'), validate(schemas.productSchema), async (req, res) => {
    const { name, price, costPrice, qty, minStock, barcode, categoryId, supplier, supplierId } = req.body;
    const caller = (req as any).user;
    const verifiedActor = caller?.userId || caller?.username || 'system';
    const id = uuidv4();
    try {
      await db.transaction(async () => {
        await db.prepare(`
          INSERT INTO products (id, name, price, cost_price, qty, min_stock, barcode, category_id, supplier, supplier_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, name, round2(price), round2(costPrice), round3(qty), minStock, barcode || null, categoryId || null, supplier || null, supplierId || null);
        
        // Record initial stock movement
        await db.prepare(`
          INSERT INTO stock_movements (id, product_id, product_name, type, quantity, reason, actor, cost_price)
          VALUES (?, ?, ?, 'create', ?, 'Stock Initial / مخزون أولي', ?, ?)
        `).run(uuidv4(), id, name, round3(qty), verifiedActor, round2(costPrice || 0));

        // Create initial lot entry if qty > 0
        if (qty > 0) {
          await db.prepare(`
            INSERT INTO product_lots (id, product_id, qty, cost_price, supplier, supplier_id)
            VALUES (?, ?, ?, ?, ?, ?)
          `).run(uuidv4(), id, round3(qty), round2(costPrice || 0), supplier || null, supplierId || null);
        }

        // Update supplier debt if qty > 0 and supplierId provided
        if (qty > 0 && supplierId && costPrice > 0) {
          const costAmount = round2((costPrice || 0) * qty);
          await db.prepare('UPDATE suppliers SET debt = debt + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(costAmount, supplierId);
          await db.prepare(`
            INSERT INTO supplier_history (id, supplier_id, type, amount, description, payment_method)
            VALUES (?, ?, 'CHARGE', ?, ?, 'CREDIT')
          `).run(uuidv4(), supplierId, costAmount, `Initial stock: ${name} (${qty} units)`);
        }
      });

      logActivity(req, 'PRODUCT', 'create', `Produit ajouté : ${name} (Qté : ${qty})`);
      res.json({ status: "success", id });
    } catch (error: any) {
      res.status(500).json({ status: "error", message: safeErrorMessage(error) });
    }
  });

  app.put("/api/products/:id", requirePermission('editStock'), validate(schemas.productUpdateSchema), async (req, res) => {
    const { id } = req.params;
    const { name, price, costPrice, qty, minStock, barcode, categoryId, supplier, supplierId, isArchived } = req.body;
    const caller = (req as any).user;
    const verifiedActor = caller?.userId || caller?.username || 'system';
    try {
      let details = `Modification [${name || 'Produit'}]`;
      let finalQty = 0;
      let finalMinStock = 5;
      let oldProductName = name;

      await db.transaction(async () => {
        const oldProduct = await db.prepare('SELECT * FROM products WHERE id = ? FOR UPDATE').get(id) as any;
        if (!oldProduct) {
          throw Object.assign(new Error("Produit introuvable"), { statusCode: 404 });
        }
        oldProductName = oldProduct.name;

        const requestedQty = qty !== undefined ? round3(qty) : Number(oldProduct.qty || 0);
        finalQty = requestedQty;
        if (caller && !isAdminUser(req) && caller.role !== 'manager' && requestedQty !== Number(oldProduct.qty)) {
          finalQty = Number(oldProduct.qty);
        }

        finalMinStock = minStock !== undefined ? minStock : (oldProduct.min_stock ?? 5);
        const nextIsArchived = isArchived !== undefined ? Boolean(isArchived) : Boolean(oldProduct.is_archived);
        const nextBarcode = barcode !== undefined ? (barcode || null) : (oldProduct.barcode || null);
        const nextCategoryId = categoryId !== undefined ? (categoryId || null) : (oldProduct.category_id || null);
        const nextSupplier = supplier !== undefined ? (supplier || null) : (oldProduct.supplier || null);
        const nextSupplierId = supplierId !== undefined ? (supplierId || null) : (oldProduct.supplier_id || null);

        if (nextIsArchived && Math.abs(Number(finalQty)) > 0.001) {
          throw Object.assign(
            new Error("Impossible d'archiver un produit ayant encore du stock (!= 0). La quantité doit être 0."),
            { statusCode: 400 }
          );
        }

        // Non-admins without viewCostPrice keep existing cost_price
        const effectiveCostPrice = (costPrice !== undefined && hasPermission(req, 'viewCostPrice'))
          ? round2(costPrice)
          : Number(oldProduct.cost_price || 0);

        await db.prepare(`
          UPDATE products 
          SET name = ?, price = ?, cost_price = ?, qty = ?, min_stock = ?, barcode = ?, category_id = ?, supplier = ?, supplier_id = ?, is_archived = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(
          name,
          round2(price),
          effectiveCostPrice,
          finalQty,
          finalMinStock,
          nextBarcode,
          nextCategoryId,
          nextSupplier,
          nextSupplierId,
          nextIsArchived,
          id
        );

        // Keep product_lots strictly synchronized with finalQty and cost_price across 0, 1, or N lots
        const activeLots = await db.prepare('SELECT id, qty, cost_price FROM product_lots WHERE product_id = ? AND qty > 0 ORDER BY created_at ASC FOR UPDATE').all(id) as any[];
        const totalLotQty = activeLots.reduce((s: number, l: any) => s + Number(l.qty || 0), 0);

        if (activeLots.length === 1) {
          await db.prepare('UPDATE product_lots SET cost_price = ?, qty = ? WHERE id = ?').run(effectiveCostPrice, finalQty, activeLots[0].id);
        } else if (activeLots.length > 1) {
          const qtyDelta = round3(finalQty - totalLotQty);
          if (qtyDelta > 0.0001) {
            await db.prepare(`
              INSERT INTO product_lots (id, product_id, qty, cost_price, supplier, supplier_id)
              VALUES (?, ?, ?, ?, ?, ?)
            `).run(uuidv4(), id, qtyDelta, effectiveCostPrice, supplier || null, supplierId || null);
          } else if (qtyDelta < -0.0001) {
            let toRemove = Math.abs(qtyDelta);
            for (const lot of activeLots) {
              if (toRemove <= 0) break;
              const dec = Math.min(Number(lot.qty), toRemove);
              await db.prepare('UPDATE product_lots SET qty = qty - ? WHERE id = ?').run(round3(dec), lot.id);
              toRemove = round3(toRemove - dec);
            }
          }
          // If cost price was explicitly edited by admin/authorized user, update latest lot and recompute WAC
          if (hasPermission(req, 'viewCostPrice') && Math.abs(effectiveCostPrice - Number(oldProduct.cost_price || 0)) > 0.005) {
            await db.prepare('UPDATE product_lots SET cost_price = ? WHERE id = ?').run(effectiveCostPrice, activeLots[activeLots.length - 1].id);
          }
          await syncProductWac(id);
        } else if (activeLots.length === 0 && finalQty > 0) {
          await db.prepare(`
            INSERT INTO product_lots (id, product_id, qty, cost_price, supplier, supplier_id)
            VALUES (?, ?, ?, ?, ?, ?)
          `).run(uuidv4(), id, finalQty, effectiveCostPrice, supplier || null, supplierId || null);
        }
        
        details = `Modification [${name || oldProduct.name || 'Produit'}]`;
        const changes: string[] = [];
        if (String(oldProduct.name) !== String(name)) changes.push(`Nom: ${oldProduct.name}->${name}`);
        if (Number(oldProduct.price) !== round2(price)) changes.push(`Prix: ${oldProduct.price}->${round2(price)}`);
        if (Number(oldProduct.cost_price) !== effectiveCostPrice) changes.push(`Coût: ${oldProduct.cost_price}->${effectiveCostPrice}`);
        if (Number(oldProduct.qty) !== finalQty) changes.push(`Qté: ${oldProduct.qty}->${finalQty}`);
        if (Number(oldProduct.min_stock) !== Number(minStock)) changes.push(`MinStock: ${oldProduct.min_stock}->${minStock}`);
        if (String(oldProduct.barcode || '') !== String(barcode || '')) changes.push(`Code-barres: ${oldProduct.barcode || 'aucun'}->${barcode || 'aucun'}`);
        if (String(oldProduct.category_id || '') !== String(categoryId || '')) changes.push(`Catégorie: Changée`);
        if (String(oldProduct.supplier || '') !== String(supplier || '')) changes.push(`Fournisseur: ${oldProduct.supplier || 'aucun'}->${supplier || 'aucun'}`);
        if (changes.length > 0) {
          details += ` : ${changes.join(', ')}`;
        }
        
        const qtyDiff = round3(finalQty - Number(oldProduct.qty || 0));
        await db.prepare(`
          INSERT INTO stock_movements (id, product_id, product_name, type, quantity, reason, actor, cost_price)
          VALUES (?, ?, ?, 'update', ?, ?, ?, ?)
        `).run(uuidv4(), id, name, qtyDiff, details, verifiedActor, effectiveCostPrice);
      });
      
      logActivity(req, 'PRODUCT', 'update', details);

      if (finalQty > (finalMinStock || 5)) {
        await resolveStockNotification(name || oldProductName);
      } else if (!isArchived) {
        await createNotification('STOCK', 'تنبيه مخزون منخفض / Low Stock Alert', 
          `${name}: Current quantity is ${finalQty}`);
      }

      res.json({ status: "success" });
    } catch (error: any) {
      const code = error?.statusCode || 500;
      res.status(code).json({ status: "error", message: code < 500 ? error.message : safeErrorMessage(error) });
    }
  });

  app.put("/api/products/:id/archive", requirePermission('editStock'), async (req, res) => {
    const { id } = req.params;
    const { isArchived } = req.body || {};
    try {
      const oldProduct = await db.prepare('SELECT * FROM products WHERE id = ?').get(id) as any;
      if (!oldProduct) {
        return res.status(404).json({ status: "error", message: "Product not found" });
      }

      const archivedBool = Boolean(isArchived !== false);
      if (archivedBool && Math.abs(Number(oldProduct.qty)) > 0.001) {
        return res.status(400).json({ 
          status: "error", 
          message: "Impossible d'archiver un produit ayant encore du stock (!= 0). La quantité doit être 0." 
        });
      }
      await db.prepare('UPDATE products SET is_archived = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
        .run(archivedBool, id);

      if (archivedBool) {
        await resolveStockNotification(oldProduct.name);
        logActivity(req, 'PRODUCT', 'archive', `Produit archivé : ${oldProduct.name}`);
      } else {
        logActivity(req, 'PRODUCT', 'unarchive', `Produit restauré depuis les archives : ${oldProduct.name}`);
        if (Number(oldProduct.qty) <= (oldProduct.min_stock || 5)) {
          await createNotification('STOCK', 'تنبيه مخزون منخفض / Low Stock Alert', 
            `${oldProduct.name}: Current quantity is ${oldProduct.qty}`);
        }
      }

      res.json({ status: "success", isArchived: archivedBool });
    } catch (error: any) {
      console.error("Error in archiving product:", error);
      res.status(500).json({ status: "error", message: safeErrorMessage(error) });
    }
  });

  app.delete("/api/products/:id", async (req, res) => {
    try {
      const caller = (req as any).user;
      const canDeleteProduct = isAdminUser(req) || Boolean(caller?.permissions?.deleteProducts);

      if (!canDeleteProduct) {
        return res.status(403).json({ 
          status: "error", 
          message: "Accès refusé : Seul l'administrateur est autorisé à supprimer des produits du système." 
        });
      }

      let deletedProductName = '';
      await db.transaction(async () => {
        const oldProduct = await db.prepare('SELECT * FROM products WHERE id = ? FOR UPDATE').get(req.params.id) as any;
        if (!oldProduct) {
          throw Object.assign(new Error("Produit introuvable"), { statusCode: 404 });
        }

        // Stock Check: Product stock must be 0 (neither positive nor negative) to allow deletion
        if (Math.abs(Number(oldProduct.qty)) > 0.001) {
          throw Object.assign(
            new Error(`Impossible de supprimer le produit "${oldProduct.name}" car le stock n'est pas à 0 (quantité restante: ${oldProduct.qty}).`),
            { statusCode: 400 }
          );
        }

        deletedProductName = oldProduct.name;
        await db.prepare('DELETE FROM products WHERE id = ?').run(req.params.id);
      });

      if (deletedProductName) {
        await resolveStockNotification(deletedProductName);
      }
      logActivity(req, 'PRODUCT', 'delete', `Produit supprimé : ${deletedProductName}`, caller?.userId || 'admin', caller?.username || 'admin');
      res.json({ status: "success" });
    } catch (error: any) {
      const code = error?.statusCode || 500;
      res.status(code).json({ status: "error", message: code < 500 ? error.message : safeErrorMessage(error) });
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
              const qtyMatch = matchedAct.details.match(/(?:Qté\s*:\s*|Qty\s*:\s*|Quantité\s*:\s*|quantité\s*:\s*|qté\s*:\s*)(\d+(?:[.,]\d+)?)/i);
              if (qtyMatch) {
                initialQty = parseFloat(qtyMatch[1].replace(',', '.'));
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

  app.post("/api/products/:id/adjust", requirePermission('editStock'), validate(schemas.productAdjustSchema), async (req, res) => {
    const { id } = req.params;
    const { type, quantity, reason, supplierId, costPrice } = req.body;
    const caller = (req as any).user;
    const verifiedActor = caller?.userId || caller?.username || 'system';
    const movementId = uuidv4();

    try {
      let notifInfo: { name: string; newQty: number; minStock: number; isArchived: boolean } | null = null;
      let logDetails = '';

      await db.transaction(async () => {
        const product = (await db.prepare(
          'SELECT name, qty, cost_price, min_stock, is_archived, supplier, supplier_id FROM products WHERE id = ? FOR UPDATE'
        ).get(id)) as any;
        if (!product) {
          throw Object.assign(new Error("Produit introuvable"), { statusCode: 404 });
        }

        const currentQty = Number(product.qty || 0);
        const adjQty = round3(quantity);

        if (type === 'out' && adjQty > currentQty + 0.0001) {
          throw Object.assign(
            new Error(`Stock insuffisant pour la sortie (${product.name} : disponible ${currentQty}, demandé ${adjQty}).`),
            { statusCode: 400 }
          );
        }

        const newQty = type === 'in' ? round3(currentQty + adjQty) : round3(currentQty - adjQty);
        const canEditCost = hasPermission(req, 'viewCostPrice');
        const canEditSupplierDebt = hasPermission(req, 'supplierDebt');
        let unitCost = (canEditCost && costPrice !== undefined && costPrice !== null) ? round2(costPrice) : round2(product.cost_price || 0);

        if (type === 'in') {
          await db.prepare('UPDATE products SET qty = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(newQty, id);
          let resolvedSupplierName = product.supplier || null;
          if (supplierId && supplierId !== product.supplier_id) {
            const supRow = await db.prepare('SELECT name FROM suppliers WHERE id = ?').get(supplierId) as any;
            if (supRow?.name) resolvedSupplierName = supRow.name;
          }
          await db.prepare(`
            INSERT INTO product_lots (id, product_id, qty, cost_price, supplier, supplier_id)
            VALUES (?, ?, ?, ?, ?, ?)
          `).run(uuidv4(), id, adjQty, unitCost, resolvedSupplierName, supplierId || product.supplier_id || null);
          // Recompute Weighted Average Cost (WAC) across all active lots
          await syncProductWac(id);
        } else {
          await db.prepare('UPDATE products SET qty = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(newQty, id);
          let rem = adjQty;
          let totalFifoCost = 0;
          const activeLots = await db.prepare('SELECT id, qty, cost_price FROM product_lots WHERE product_id = ? AND qty > 0 ORDER BY created_at ASC FOR UPDATE').all(id) as any[];
          for (const lot of activeLots) {
            if (rem <= 0) break;
            const deduct = Math.min(Number(lot.qty), rem);
            await db.prepare('UPDATE product_lots SET qty = qty - ? WHERE id = ?').run(round3(deduct), lot.id);
            totalFifoCost += deduct * Number(lot.cost_price || 0);
            rem = round3(rem - deduct);
          }
          if (rem > 0) {
            totalFifoCost += rem * Number(product.cost_price || 0);
          }
          // Record true FIFO weighted unit cost for damages and stock outs
          unitCost = adjQty > 0 ? round2(totalFifoCost / adjQty) : round2(product.cost_price || 0);
          await syncProductWac(id);
        }

        const costAmount = round2(unitCost * adjQty);

        await db.prepare(`
          INSERT INTO stock_movements (id, product_id, product_name, type, quantity, reason, actor, cost_price)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(movementId, id, product.name, type, adjQty, reason || '', verifiedActor, unitCost);

        // If stock in/out and supplier provided, update supplier debt only when authorized
        if (type === 'in' && supplierId && costAmount > 0 && canEditSupplierDebt) {
          await db.prepare('UPDATE suppliers SET debt = debt + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(costAmount, supplierId);
          await db.prepare(`
            INSERT INTO supplier_history (id, supplier_id, type, amount, description, payment_method)
            VALUES (?, ?, 'CHARGE', ?, ?, 'CREDIT')
          `).run(uuidv4(), supplierId, costAmount, `Stock Refill: ${product.name} (${adjQty} units @ ${unitCost})`);
        } else if (type === 'out' && supplierId && costAmount > 0 && canEditSupplierDebt) {
          // Merchandise return to supplier — use RETURN payment_method so it does not pollute cash flow
          await db.prepare('UPDATE suppliers SET debt = debt - ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(costAmount, supplierId);
          await db.prepare(`
            INSERT INTO supplier_history (id, supplier_id, type, amount, description, payment_method)
            VALUES (?, ?, 'PAYMENT', ?, ?, 'RETURN')
          `).run(uuidv4(), supplierId, costAmount, `Returned to Supplier: ${product.name} (${adjQty} units @ ${unitCost})`);
        }

        notifInfo = { name: product.name, newQty, minStock: product.min_stock || 5, isArchived: Boolean(product.is_archived) };
        logDetails = `Stock ${type}: ${product.name} (${adjQty} unités)${supplierId ? ' via Fournisseur' : ''}`;
      });

      if (notifInfo) {
        if ((notifInfo as any).newQty <= (notifInfo as any).minStock && !(notifInfo as any).isArchived) {
          await createNotification('STOCK', 'تنبيه مخزون منخفض / Low Stock Alert', 
            `${(notifInfo as any).name}: Current quantity is ${(notifInfo as any).newQty}`);
        } else {
          await resolveStockNotification((notifInfo as any).name);
        }
      }

      logActivity(req, 'STOCK', 'update', logDetails);
      res.json({ status: "success" });
    } catch (error: any) {
      const code = error?.statusCode || 500;
      res.status(code).json({ status: "error", message: code < 500 ? error.message : safeErrorMessage(error) });
    }
  });

  // --- Categories API ---

  app.post("/api/categories", requirePermission('editStock'), validate(schemas.categorySchema), async (req, res) => {
    const { name } = req.body;
    const id = uuidv4();
    try {
      await db.prepare('INSERT INTO categories (id, name) VALUES (?, ?)').run(id, name);
      logActivity(req, 'CATEGORY', 'create', `Catégorie créée : ${name}`);
      res.json({ status: "success", id });
    } catch (error: any) {
      res.status(500).json({ status: "error", message: safeErrorMessage(error) });
    }
  });

  app.delete("/api/categories/:id", requireAdmin, async (req, res) => {
    try {
      await db.prepare('DELETE FROM categories WHERE id = ?').run(req.params.id);
      logActivity(req, 'CATEGORY', 'delete', `Catégorie supprimée : ${req.params.id}`);
      res.json({ status: "success" });
    } catch (error: any) {
      res.status(500).json({ status: "error", message: safeErrorMessage(error) });
    }
  });

  // --- Customers API ---
  app.get("/api/customers", async (req, res) => {
    try {
      const canSeeProfits = hasPermission(req, 'profits');
      const stripProfit = (rows: any[]) =>
        canSeeProfits ? rows : rows.map((r) => ({ ...r, totalProfit: 0 }));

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
        return res.json(stripProfit(toCamel(customers)));
      }
      const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
      const limit = Math.min(200, Math.max(1, parseInt(req.query.limit as string, 10) || 50));
      const total = parseInt((await db.prepare('SELECT COUNT(*) as count FROM customers').get() as any).count, 10) || 0;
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
      res.json({ data: stripProfit(toCamel(customers)), total, page, limit });
    } catch (error: any) {
      res.status(500).json({ status: "error", message: safeErrorMessage(error) });
    }
  });

  app.post("/api/customers", requirePermission('customers'), validate(schemas.customerSchema), async (req, res) => {
    const { name, email, phone, address, debt, due_date, dueDate } = req.body;
    const finalDueDate = due_date || dueDate || null;
    const initialDebt = round2(debt || 0);
    const id = uuidv4();
    try {
      await db.transaction(async () => {
        await db.prepare('INSERT INTO customers (id, name, email, phone, address, debt, due_date) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(id, name, email || '', phone || '', address || '', initialDebt, finalDueDate);
        if (Math.abs(initialDebt) > 0.001) {
          await db.prepare(
            "INSERT INTO customer_history (id, customer_id, type, amount, description, payment_method) VALUES (?, ?, ?, ?, 'Solde initial / Dette d ouverture', 'CREDIT')"
          ).run(uuidv4(), id, initialDebt >= 0 ? 'DEBT' : 'PAYMENT', Math.abs(initialDebt));
        }
      });
      logActivity(req, 'CUSTOMER', 'create', `Client ajouté : ${name} (Dette initiale : ${initialDebt})`);
      res.json({ status: "success", id });
    } catch (error: any) {
      res.status(500).json({ status: "error", message: safeErrorMessage(error) });
    }
  });

  app.post("/api/customers/:id/payment", requirePermission('customers'), validate(schemas.paymentSchema), async (req, res) => {
    const { id } = req.params;
    const amount = round2(req.body.amount);
    const paymentMethod = (req.body.payment_method || req.body.paymentMethod || 'cash').trim().toLowerCase();
    const checkNumber = req.body.check_number || req.body.checkNumber || null;
    const checkDueDate = req.body.check_due_date || req.body.checkDueDate || null;
    const checkOwner = req.body.check_owner || req.body.checkOwner || null;
    const caller = (req as any).user;
    
    // In-memory debounce check (5 seconds)
    const reqKey = `cust_pay_${id}_${amount}_${paymentMethod}_${checkNumber || ''}`;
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
          AND LOWER(COALESCE(payment_method, 'cash')) = ?
          AND COALESCE(check_number, '') = ?
          AND date >= NOW() - INTERVAL '5 seconds'
      `).get(id, amount, paymentMethod, checkNumber || '');

      if (recentDuplicate) {
        console.warn(`[Anti-Duplicate] Duplicate customer payment blocked via DB check: customer ${id}, amount ${amount}`);
        return res.json({ status: "success", duplicateIgnored: true });
      }
    } catch (checkErr) {
      console.error("[Anti-Duplicate] Error checking duplicate payment:", checkErr);
    }

    const paymentId = uuidv4();

    try {
      let customerName = 'Client';
      await db.transaction(async () => {
        const customer = (await db.prepare('SELECT name FROM customers WHERE id = ? FOR UPDATE').get(id)) as any;
        if (!customer) {
          throw Object.assign(new Error("Client non trouvé"), { statusCode: 404 });
        }
        customerName = customer.name;
        await db.prepare('UPDATE customers SET debt = debt - ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(amount, id);
        await db.prepare(`
          INSERT INTO customer_history (id, customer_id, type, amount, description, payment_method, check_number, check_due_date, check_owner)
          VALUES (?, ?, 'PAYMENT', ?, 'Payment Received', ?, ?, ?, ?)
        `).run(paymentId, id, amount, paymentMethod, checkNumber, checkDueDate, checkOwner);
        
        await db.prepare(`
          INSERT INTO payments (id, customer_id, amount, staff_id, date, payment_method, check_number, check_due_date, check_owner)
          VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP, ?, ?, ?, ?)
        `).run(paymentId, id, amount, caller?.userId || null, paymentMethod, checkNumber, checkDueDate, checkOwner);
      });

      logActivity(req, 'PAYMENT', 'create', `Paiement de ${amount} de ${customerName} (${paymentMethod.toUpperCase()})`);
      res.json({ status: "success" });
    } catch (error: any) {
      clearTransactionRequestKey(reqKey);
      const code = error?.statusCode || 500;
      res.status(code).json({ status: "error", message: code < 500 ? error.message : safeErrorMessage(error) });
    }
  });

  app.post("/api/customers/:id/charge", requirePermission('customers'), validate(schemas.chargeSchema), async (req, res) => {
    const { id } = req.params;
    const amount = round2(req.body.amount);
    const description = req.body.description || 'Manual Charge';
    
    const reqKey = `cust_charge_${id}_${amount}_${description}`;
    if (isDuplicateTransactionRequest(reqKey, 5000)) {
      console.warn(`[Anti-Duplicate] Duplicate customer charge blocked in-memory: customer ${id}, amount ${amount}`);
      return res.json({ status: "success", duplicateIgnored: true });
    }

    const chargeId = uuidv4();

    try {
      let customerName = 'Client';
      await db.transaction(async () => {
        const customer = await db.prepare('SELECT name FROM customers WHERE id = ? FOR UPDATE').get(id) as any;
        if (!customer) {
          throw Object.assign(new Error("Client non trouvé"), { statusCode: 404 });
        }
        customerName = customer.name;
        await db.prepare('UPDATE customers SET debt = debt + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(amount, id);
        await db.prepare(`
          INSERT INTO customer_history (id, customer_id, type, amount, description, payment_method)
          VALUES (?, ?, 'DEBT', ?, ?, 'CREDIT')
        `).run(chargeId, id, amount, description);
      });

      logActivity(req, 'CUSTOMER', 'update', `Charge / Dette ajoutée de ${amount} DH pour ${customerName} (${description})`);
      res.json({ status: "success" });
    } catch (error: any) {
      clearTransactionRequestKey(reqKey);
      const code = error?.statusCode || 500;
      res.status(code).json({ status: "error", message: code < 500 ? error.message : safeErrorMessage(error) });
    }
  });

  app.post("/api/customers/:id/return", requirePermission('customers'), validate(schemas.customerReturnSchema), async (req, res) => {
    const { id } = req.params;
    const { productId, qty, price, description } = req.body;
    // Walking customers are ALWAYS cash refunds (never debt)
    const action = id === 'walking' ? 'cash' : (req.body.action || 'debt');
    const caller = (req as any).user;
    const verifiedActor = caller?.userId || caller?.username || 'system';
    const numQty = round3(qty);
    const numPrice = round2(price);
    const totalValue = round2(numQty * numPrice);
    
    const reqKey = `cust_ret_${id}_${productId}_${numQty}_${numPrice}_${action}`;
    if (isDuplicateTransactionRequest(reqKey, 5000)) {
      console.warn(`[Anti-Duplicate] Duplicate customer return blocked in-memory`);
      return res.json({ status: "success", duplicateIgnored: true });
    }

    try {
      const recentDuplicate = await db.prepare(`
        SELECT id FROM customer_returns 
        WHERE (customer_id = ? OR (customer_id IS NULL AND ? = 'walking'))
          AND product_id = ?
          AND ABS(qty - ?) < 0.001
          AND ABS(total_refund - ?) < 0.01 
          AND date >= NOW() - INTERVAL '5 seconds'
      `).get(id === 'walking' ? null : id, id, productId, numQty, totalValue);

      if (recentDuplicate) {
        console.warn(`[Anti-Duplicate] Duplicate customer return blocked via DB check`);
        return res.json({ status: "success", duplicateIgnored: true });
      }
    } catch (checkErr) {
      console.error("[Anti-Duplicate] Error checking duplicate return:", checkErr);
    }

    const returnId = uuidv4();
    const movementId = uuidv4();

    try {
      let logDetails = '';
      await db.transaction(async () => {
        let customerName = "Client de passage / زبون عابر";
        
        if (id !== 'walking') {
          const customer = (await db.prepare('SELECT name FROM customers WHERE id = ? FOR UPDATE').get(id)) as any;
          if (!customer) throw Object.assign(new Error("Client non trouvé"), { statusCode: 404 });
          customerName = customer.name;
        }
        
        const product = (await db.prepare('SELECT name, cost_price, supplier, supplier_id FROM products WHERE id = ? FOR UPDATE').get(productId)) as any;
        if (!product) throw Object.assign(new Error("Produit introuvable"), { statusCode: 404 });

        // Prefer historical cost_price from this customer's latest sale of this product; fallback to current product WAC
        let historicalCost: number | null = null;
        if (id !== 'walking') {
          const lastSaleItem = await db.prepare(`
            SELECT si.cost_price
            FROM sale_items si
            JOIN sales s ON si.sale_id = s.id
            WHERE s.customer_id = ? AND si.product_id = ? AND si.cost_price IS NOT NULL
            ORDER BY s.date DESC
            LIMIT 1
          `).get(id, productId) as any;
          if (lastSaleItem && lastSaleItem.cost_price !== null && lastSaleItem.cost_price !== undefined) {
            historicalCost = Number(lastSaleItem.cost_price);
          }
        }
        const costPrice = round2(historicalCost !== null ? historicalCost : Number(product.cost_price || 0));
        const profitLoss = round2((numPrice - costPrice) * numQty);

        // 1. Put products back into stock AND restore a FIFO lot so reselling never has 0 COGS
        await db.prepare('UPDATE products SET qty = qty + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(numQty, productId);
        await db.prepare(`
          INSERT INTO product_lots (id, product_id, qty, cost_price, supplier, supplier_id)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(uuidv4(), productId, numQty, costPrice, product.supplier || null, product.supplier_id || null);
        await syncProductWac(productId);

        // 2. Log stock movement
        await db.prepare(`
          INSERT INTO stock_movements (id, product_id, product_name, type, quantity, reason, timestamp, actor, cost_price)
          VALUES (?, ?, ?, 'IN', ?, ?, CURRENT_TIMESTAMP, ?, ?)
        `).run(movementId, productId, product.name, numQty, `Customer Return: ${customerName}`, verifiedActor, costPrice);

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
          action,
          description || '',
          verifiedActor
        );

        // 4. Update Customer Debt if action is 'debt' (only if not a walking customer)
        if (action === 'debt' && id !== 'walking') {
          await db.prepare('UPDATE customers SET debt = debt - ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(totalValue, id);
          
          await db.prepare(`
            INSERT INTO customer_history (id, customer_id, type, amount, description, payment_method)
            VALUES (?, ?, 'PAYMENT', ?, ?, 'RETURN')
          `).run(uuidv4(), id, totalValue, `Retour: ${numQty} x ${product.name} (${description || 'Non spécifié'})`);
        } else if (id !== 'walking') {
          await db.prepare(`
            INSERT INTO customer_history (id, customer_id, type, amount, description, payment_method)
            VALUES (?, ?, 'PAYMENT', 0, ?, 'RETURN')
          `).run(uuidv4(), id, `Retour Cash: ${numQty} x ${product.name} (Remboursé ${totalValue} DH)`);
        }

        logDetails = `Retour de ${numQty}x ${product.name} par ${customerName} (Valeur : ${totalValue} DH, Marge déduite : ${profitLoss} DH)`;
      });

      logActivity(req, 'RETURN', 'create', logDetails);
      res.json({ status: "success" });
    } catch (error: any) {
      clearTransactionRequestKey(reqKey);
      const code = error?.statusCode || 500;
      res.status(code).json({ status: "error", message: code < 500 ? error.message : safeErrorMessage(error) });
    }
  });

  app.get("/api/customers/:id/history", async (req, res) => {
    const { id } = req.params;
    try {
      const canSeeProfits = hasPermission(req, 'profits');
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
          check_status,
          NULL as invoice_number,
          0 as discount,
          amount as subtotal,
          0 as cash_amount,
          0 as check_amount,
          0 as debt_amount,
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
          s.check_due_date,
          s.check_owner,
          s.check_status,
          s.invoice_number,
          COALESCE(s.discount, 0) as discount,
          COALESCE(s.subtotal, s.total + COALESCE(s.discount, 0)) as subtotal,
          COALESCE(s.cash_amount, 0) as cash_amount,
          COALESCE(s.check_amount, 0) as check_amount,
          COALESCE(s.debt_amount, 0) as debt_amount,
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
      const result = toCamel(history).map((row: any) => (canSeeProfits ? row : { ...row, profit: 0 }));
      res.json(result);
    } catch (e: any) {
      res.status(500).json({ status: "error", message: safeErrorMessage(e) });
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

  app.put("/api/customers/:id", requirePermission('customers'), validate(schemas.customerUpdateSchema), async (req, res) => {
    const { id } = req.params;
    const { name, email, phone, address, debt, due_date, dueDate } = req.body;
    const dueDateProvided = due_date !== undefined || dueDate !== undefined;
    const requestedDueDate = due_date || dueDate || null;
    try {
      let details = `Client mis à jour : ${name}`;
      await db.transaction(async () => {
        const oldCustomer = await db.prepare('SELECT * FROM customers WHERE id = ? FOR UPDATE').get(id) as any;
        if (!oldCustomer) {
          throw Object.assign(new Error("Client non trouvé"), { statusCode: 404 });
        }

        // Only admins may manually alter debt directly; omitted debt preserves current balance
        const currentDebt = Number(oldCustomer.debt || 0);
        const requestedDebt = debt !== undefined ? round2(debt) : currentDebt;
        const nextDebt = isAdminUser(req) ? requestedDebt : currentDebt;
        const finalDueDate = dueDateProvided ? requestedDueDate : (oldCustomer.due_date || null);

        await db.prepare(`
          UPDATE customers 
          SET name = ?, email = ?, phone = ?, address = ?, debt = ?, due_date = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(
          name,
          email !== undefined ? (email || '') : (oldCustomer.email || ''),
          phone !== undefined ? (phone || '') : (oldCustomer.phone || ''),
          address !== undefined ? (address || '') : (oldCustomer.address || ''),
          nextDebt,
          finalDueDate,
          id
        );

        const changes: string[] = [];
        if (oldCustomer.name !== name) changes.push(`Name: ${oldCustomer.name}->${name}`);
        if (phone !== undefined && (oldCustomer.phone || '') !== (phone || '')) changes.push(`Phone: ${oldCustomer.phone || ''}->${phone || ''}`);
        const debtDiff = round2(nextDebt - currentDebt);
        if (Math.abs(debtDiff) > 0.005) {
          changes.push(`Debt: ${currentDebt}->${nextDebt}`);
          await db.prepare(`
            INSERT INTO customer_history (id, customer_id, type, amount, description, payment_method)
            VALUES (?, ?, ?, ?, 'Ajustement manuel du solde', 'ADJUSTMENT')
          `).run(uuidv4(), id, debtDiff > 0 ? 'DEBT' : 'PAYMENT', Math.abs(debtDiff));
        }
        if (changes.length > 0) details += ` | Changes: ${changes.join(', ')}`;
      });

      logActivity(req, 'CUSTOMER', 'update', details);
      res.json({ status: "success" });
    } catch (error: any) {
      const code = error?.statusCode || 500;
      res.status(code).json({ status: "error", message: code < 500 ? error.message : safeErrorMessage(error) });
    }
  });

  app.delete("/api/customers/:id", requireAdmin, async (req, res) => {
    const { id } = req.params;
    try {
      let deletedName = '';
      await db.transaction(async () => {
        const customer = await db.prepare('SELECT * FROM customers WHERE id = ? FOR UPDATE').get(id) as any;
        if (!customer) {
          throw Object.assign(new Error("Client non trouvé"), { statusCode: 404 });
        }

        if (customer.debt && Math.abs(Number(customer.debt)) > 0.005) {
          throw Object.assign(new Error("Impossible de supprimer ce client car il possède un solde / dette enregistré(e)."), { statusCode: 400 });
        }

        const salesCount = Number(((await db.prepare('SELECT COUNT(*) as count FROM sales WHERE customer_id = ?').get(id)) as any)?.count || 0);
        if (salesCount > 0) {
          throw Object.assign(new Error("Impossible de supprimer ce client car il possède des factures de vente enregistrées."), { statusCode: 400 });
        }

        const paymentsCount = Number(((await db.prepare('SELECT COUNT(*) as count FROM payments WHERE customer_id = ?').get(id)) as any)?.count || 0);
        if (paymentsCount > 0) {
          throw Object.assign(new Error("Impossible de supprimer ce client car il possède des paiements enregistrés."), { statusCode: 400 });
        }

        const historyCount = Number(((await db.prepare('SELECT COUNT(*) as count FROM customer_history WHERE customer_id = ?').get(id)) as any)?.count || 0);
        if (historyCount > 0) {
          throw Object.assign(new Error("Impossible de supprimer ce client car il possède un historique de transactions enregistré."), { statusCode: 400 });
        }

        const returnsCount = Number(((await db.prepare('SELECT COUNT(*) as count FROM customer_returns WHERE customer_id = ?').get(id)) as any)?.count || 0);
        if (returnsCount > 0) {
          throw Object.assign(new Error("Impossible de supprimer ce client car il possède des retours enregistrés."), { statusCode: 400 });
        }

        await db.prepare('DELETE FROM draft_sales WHERE customer_id = ?').run(id);
        await db.prepare('DELETE FROM customers WHERE id = ?').run(id);
        deletedName = customer.name;
      });

      logActivity(req, 'CUSTOMER', 'delete', `Client supprimé : ${deletedName}`);
      res.json({ status: "success", message: "Client supprimé avec succès" });
    } catch (error: any) {
      const code = error?.statusCode || 500;
      res.status(code).json({ status: "error", message: code < 500 ? error.message : safeErrorMessage(error) });
    }
  });

  // --- Suppliers API ---
  app.get("/api/suppliers", async (req, res) => {
    try {
      const canSeeDebt = hasPermission(req, 'viewSupplierDebtAmount');
      const canSeeProfits = hasPermission(req, 'profits');
      const suppliers = await db.prepare(`
        SELECT s.*,
          COALESCE(
            (SELECT SUM(pl.qty * pl.cost_price) FROM product_lots pl JOIN products p ON pl.product_id = p.id WHERE COALESCE(pl.supplier_id, p.supplier_id) = s.id AND pl.qty > 0 AND COALESCE(p.is_archived, FALSE) = FALSE),
            (SELECT COALESCE(SUM(qty * cost_price), 0) FROM products WHERE supplier_id = s.id AND qty > 0 AND COALESCE(is_archived, FALSE) = FALSE)
          ) as stock_value,
          GREATEST(0,
            COALESCE((SELECT SUM(si.qty * COALESCE(si.cost_price, p.cost_price, 0)) FROM sale_items si JOIN products p ON si.product_id = p.id WHERE p.supplier_id = s.id), 0)
            - COALESCE((SELECT SUM(cr.qty * COALESCE(cr.cost_price, 0)) FROM customer_returns cr JOIN products p ON cr.product_id = p.id WHERE p.supplier_id = s.id), 0)
          ) as sold_value,
          (
            COALESCE((SELECT SUM((si.price - COALESCE(si.cost_price, p.cost_price, si.price)) * si.qty) FROM sale_items si JOIN products p ON si.product_id = p.id WHERE p.supplier_id = s.id), 0)
            - COALESCE((SELECT SUM(cr.profit_loss) FROM customer_returns cr JOIN products p ON cr.product_id = p.id WHERE p.supplier_id = s.id), 0)
          ) as profit
        FROM suppliers s
      `).all();

      const sanitized = toCamel(suppliers).map((s: any) => ({
        ...s,
        debt: canSeeDebt ? Number(s.debt || 0) : 0,
        stockValue: canSeeDebt ? Number(s.stockValue || 0) : 0,
        soldValue: canSeeDebt ? Number(s.soldValue || 0) : 0,
        profit: canSeeProfits ? Number(s.profit || 0) : 0,
      }));
      res.json(sanitized);
    } catch (error: any) {
      res.status(500).json({ status: "error", message: safeErrorMessage(error) });
    }
  });

  app.post("/api/suppliers", requirePermission('supplierDebt', 'editStock'), validate(schemas.supplierSchema), async (req, res) => {
    const { name, email, phone, address, debt, due_date, dueDate } = req.body;
    const finalDueDate = due_date || dueDate || null;
    const initialDebt = round2(debt || 0);

    try {
      const existingSupplier = await db.prepare('SELECT id FROM suppliers WHERE LOWER(name) = LOWER(?)').get(name);
      if (existingSupplier) {
        return res.status(400).json({ status: "error", message: "A supplier with this name already exists / هذا المورد مسجل مسبقاً" });
      }

      const id = uuidv4();
      await db.transaction(async () => {
        await db.prepare('INSERT INTO suppliers (id, name, email, phone, address, debt, due_date) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(id, name, email || '', phone || '', address || '', initialDebt, finalDueDate);
        if (Math.abs(initialDebt) > 0.001) {
          await db.prepare(`
            INSERT INTO supplier_history (id, supplier_id, type, amount, description, payment_method)
            VALUES (?, ?, ?, ?, 'Solde initial / Dette d ouverture', 'CREDIT')
          `).run(uuidv4(), id, initialDebt >= 0 ? 'CHARGE' : 'PAYMENT', Math.abs(initialDebt));
        }
      });
      logActivity(req, 'SUPPLIER', 'create', `Fournisseur ajouté : ${name} (Dette initiale : ${initialDebt})`);
      res.json({ status: "success", id });
    } catch (error: any) {
      res.status(500).json({ status: "error", message: safeErrorMessage(error) });
    }
  });

  app.put("/api/suppliers/:id", requirePermission('supplierDebt'), validate(schemas.supplierUpdateSchema), async (req, res) => {
    const { id } = req.params;
    const { name, email, phone, address, debt, due_date, dueDate } = req.body;
    const dueDateProvided = due_date !== undefined || dueDate !== undefined;
    const requestedDueDate = due_date || dueDate || null;

    try {
      const existingSupplier = await db.prepare('SELECT id FROM suppliers WHERE LOWER(name) = LOWER(?) AND id != ?').get(name, id);
      if (existingSupplier) {
        return res.status(400).json({ status: "error", message: "A supplier with this name already exists / هذا المورد مسجل مسبقاً" });
      }

      let details = `Fournisseur mis à jour : ${name}`;
      await db.transaction(async () => {
        const oldSupplier = await db.prepare('SELECT * FROM suppliers WHERE id = ? FOR UPDATE').get(id) as any;
        if (!oldSupplier) {
          throw Object.assign(new Error("Fournisseur introuvable"), { statusCode: 404 });
        }

        const currentDebt = Number(oldSupplier.debt || 0);
        const requestedDebt = debt !== undefined ? round2(debt) : currentDebt;
        const nextDebt = isAdminUser(req) ? requestedDebt : currentDebt;
        const finalDueDate = dueDateProvided ? requestedDueDate : (oldSupplier.due_date || null);

        await db.prepare(`
          UPDATE suppliers 
          SET name = ?, email = ?, phone = ?, address = ?, debt = ?, due_date = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(
          name,
          email !== undefined ? (email || '') : (oldSupplier.email || ''),
          phone !== undefined ? (phone || '') : (oldSupplier.phone || ''),
          address !== undefined ? (address || '') : (oldSupplier.address || ''),
          nextDebt,
          finalDueDate,
          id
        );

        const changes: string[] = [];
        if (oldSupplier.name !== name) changes.push(`Name: ${oldSupplier.name}->${name}`);
        if (phone !== undefined && (oldSupplier.phone || '') !== (phone || '')) changes.push(`Phone: ${oldSupplier.phone || ''}->${phone || ''}`);
        const diff = round2(nextDebt - currentDebt);
        if (Math.abs(diff) > 0.005) {
          changes.push(`Debt: ${currentDebt}->${nextDebt}`);
          await db.prepare(`
            INSERT INTO supplier_history (id, supplier_id, type, amount, description, payment_method)
            VALUES (?, ?, ?, ?, 'Manual Debt Adjustment', 'ADJUSTMENT')
          `).run(uuidv4(), id, diff > 0 ? 'CHARGE' : 'PAYMENT', Math.abs(diff));
        }
        if (changes.length > 0) details += ` | Changes: ${changes.join(', ')}`;
      });

      logActivity(req, 'SUPPLIER', 'update', details);
      res.json({ status: "success" });
    } catch (error: any) {
      const code = error?.statusCode || 500;
      res.status(code).json({ status: "error", message: code < 500 ? error.message : safeErrorMessage(error) });
    }
  });

  app.delete("/api/suppliers/:id", requireAdmin, async (req, res) => {
    const { id } = req.params;
    try {
      let deletedName = '';
      await db.transaction(async () => {
        const supplier = await db.prepare('SELECT * FROM suppliers WHERE id = ? FOR UPDATE').get(id) as any;
        if (!supplier) {
          throw Object.assign(new Error("Fournisseur introuvable"), { statusCode: 404 });
        }
        if (Math.abs(Number(supplier.debt || 0)) > 0.005) {
          throw Object.assign(new Error("Impossible de supprimer ce fournisseur car il possède un solde enregistré."), { statusCode: 400 });
        }
        const prodCount = Number(((await db.prepare('SELECT COUNT(*) as count FROM products WHERE supplier_id = ?').get(id)) as any)?.count || 0);
        if (prodCount > 0) {
          throw Object.assign(new Error("Impossible de supprimer ce fournisseur car des produits y sont liés."), { statusCode: 400 });
        }
        const histCount = Number(((await db.prepare('SELECT COUNT(*) as count FROM supplier_history WHERE supplier_id = ?').get(id)) as any)?.count || 0);
        if (histCount > 0) {
          throw Object.assign(new Error("Impossible de supprimer ce fournisseur car il possède un historique financier."), { statusCode: 400 });
        }
        await db.prepare('DELETE FROM suppliers WHERE id = ?').run(id);
        deletedName = supplier.name;
      });
      logActivity(req, 'SUPPLIER', 'delete', `Fournisseur supprimé : ${deletedName}`);
      res.json({ status: "success" });
    } catch (error: any) {
      const code = error?.statusCode || 500;
      res.status(code).json({ status: "error", message: code < 500 ? error.message : safeErrorMessage(error) });
    }
  });

  app.post("/api/suppliers/:id/payment", requirePermission('supplierDebt'), validate(schemas.paymentSchema), async (req, res) => {
    const { id } = req.params;
    const amount = round2(req.body.amount);
    const paymentMethod = (req.body.payment_method || req.body.paymentMethod || 'cash').trim().toLowerCase();
    const checkNumber = req.body.check_number || req.body.checkNumber || null;
    const checkDueDate = req.body.check_due_date || req.body.checkDueDate || null;
    const checkOwner = req.body.check_owner || req.body.checkOwner || null;
    
    const reqKey = `supp_pay_${id}_${amount}_${paymentMethod}_${checkNumber || ''}`;
    if (isDuplicateTransactionRequest(reqKey, 5000)) {
      console.warn(`[Anti-Duplicate] Duplicate supplier payment blocked in-memory: supplier ${id}, amount ${amount}`);
      return res.json({ status: "success", duplicateIgnored: true });
    }

    const historyId = uuidv4();

    try {
      let supplierName = 'Fournisseur';
      await db.transaction(async () => {
        const supplier = (await db.prepare('SELECT name FROM suppliers WHERE id = ? FOR UPDATE').get(id)) as any;
        if (!supplier) {
          throw Object.assign(new Error("Fournisseur introuvable"), { statusCode: 404 });
        }
        supplierName = supplier.name;
        await db.prepare('UPDATE suppliers SET debt = debt - ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(amount, id);
        await db.prepare(`
          INSERT INTO supplier_history (id, supplier_id, type, amount, description, payment_method, check_number, check_due_date, check_owner)
          VALUES (?, ?, 'PAYMENT', ?, 'Payment to Supplier', ?, ?, ?, ?)
        `).run(historyId, id, amount, paymentMethod, checkNumber, checkDueDate, checkOwner);
      });

      logActivity(req, 'SUPPLIER_PAYMENT', 'create', `Paiement de ${amount} à ${supplierName} (${paymentMethod.toUpperCase()})`);
      res.json({ status: "success" });
    } catch (error: any) {
      clearTransactionRequestKey(reqKey);
      const code = error?.statusCode || 500;
      res.status(code).json({ status: "error", message: code < 500 ? error.message : safeErrorMessage(error) });
    }
  });

  app.post("/api/suppliers/:id/charge", requirePermission('supplierDebt'), validate(schemas.chargeSchema), async (req, res) => {
    const { id } = req.params;
    const amount = round2(req.body.amount);
    const description = req.body.description || 'New Credit Purchase';
    
    const reqKey = `supp_charge_${id}_${amount}_${description}`;
    if (isDuplicateTransactionRequest(reqKey, 5000)) {
      console.warn(`[Anti-Duplicate] Duplicate supplier charge blocked in-memory: supplier ${id}, amount ${amount}`);
      return res.json({ status: "success", duplicateIgnored: true });
    }

    const historyId = uuidv4();

    try {
      let supplierName = 'Fournisseur';
      await db.transaction(async () => {
        const supplier = await db.prepare('SELECT name FROM suppliers WHERE id = ? FOR UPDATE').get(id) as any;
        if (!supplier) {
          throw Object.assign(new Error("Fournisseur introuvable"), { statusCode: 404 });
        }
        supplierName = supplier.name;
        await db.prepare('UPDATE suppliers SET debt = debt + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(amount, id);
        await db.prepare(`
          INSERT INTO supplier_history (id, supplier_id, type, amount, description, payment_method)
          VALUES (?, ?, 'CHARGE', ?, ?, 'CREDIT')
        `).run(historyId, id, amount, description);
      });

      logActivity(req, 'SUPPLIER', 'update', `Achat / Charge de ${amount} DH chez ${supplierName} (${description})`);
      res.json({ status: "success" });
    } catch (error: any) {
      clearTransactionRequestKey(reqKey);
      const code = error?.statusCode || 500;
      res.status(code).json({ status: "error", message: code < 500 ? error.message : safeErrorMessage(error) });
    }
  });

  app.get("/api/suppliers/:id/history", requirePermission('supplierDebt'), async (req, res) => {
    try {
      const history = await db.prepare('SELECT * FROM supplier_history WHERE supplier_id = ? ORDER BY date DESC').all(req.params.id);
      res.json(toCamel(history));
    } catch (error: any) {
      res.status(500).json({ status: "error", message: safeErrorMessage(error) });
    }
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

  app.post("/api/draft-sales", validate(schemas.draftSaleSchema), async (req, res) => {
    const { id, customerId, customerName, cartData, discount, paymentMethod, total } = req.body;
    const serializedCart = typeof cartData === 'string' ? cartData : JSON.stringify(cartData);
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
        serializedCart,
        discount || 0,
        paymentMethod || 'cash',
        total || 0
      );
      res.json({ status: "success" });
    } catch (error: any) {
      res.status(500).json({ status: "error", message: safeErrorMessage(error) });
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
    try {
      const canSeeProfits = hasPermission(req, 'profits');
      const canSeeCost = hasPermission(req, 'viewCostPrice');
      const sanitizeSales = (list: any[]) =>
        list.map((s) => ({
          ...s,
          profit: canSeeProfits ? s.profit : 0,
          items: Array.isArray(s.items)
            ? s.items.map((it: any) => (canSeeCost ? it : { ...it, costPrice: 0 }))
            : [],
        }));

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
        return res.json(sanitizeSales(toCamel(salesWithItems)));
      }
      
      const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
      const limit = Math.min(200, Math.max(1, parseInt(req.query.limit as string, 10) || 50));
      const search = req.query.search ? `%${req.query.search}%` : null;
      const methodFilter = req.query.paymentMethod ? String(req.query.paymentMethod).toLowerCase() : null;
      const startDate = req.query.startDate ? String(req.query.startDate) : null;
      const endDate = req.query.endDate ? String(req.query.endDate) : null;
      
      const conditions: string[] = [];
      const params: any[] = [];

      if (search) {
        conditions.push('(CAST(s.invoice_number AS TEXT) ILIKE ? OR s.customer_name ILIKE ? OR c.name ILIKE ? OR s.check_number ILIKE ? OR s.check_owner ILIKE ? OR s.id ILIKE ? OR u.username ILIKE ?)');
        params.push(search, search, search, search, search, search, search);
      }
      if (methodFilter && methodFilter !== 'all') {
        conditions.push('LOWER(COALESCE(s.payment_method, \'cash\')) = ?');
        params.push(methodFilter);
      }
      if (startDate) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate)) {
          return res.status(400).json({ status: "error", message: "Format startDate invalide (YYYY-MM-DD attendu)." });
        }
        conditions.push("(s.date AT TIME ZONE 'UTC' AT TIME ZONE 'Africa/Casablanca')::date >= ?::date");
        params.push(startDate);
      }
      if (endDate) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
          return res.status(400).json({ status: "error", message: "Format endDate invalide (YYYY-MM-DD attendu)." });
        }
        conditions.push("(s.date AT TIME ZONE 'UTC' AT TIME ZONE 'Africa/Casablanca')::date <= ?::date");
        params.push(endDate);
      }

      const whereSql = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';
      const baseJoin = `
        FROM sales s
        LEFT JOIN customers c ON s.customer_id = c.id
        LEFT JOIN LATERAL (
          SELECT username, email FROM users WHERE id = s.staff_id OR username = s.staff_id LIMIT 1
        ) u ON TRUE
      `;

      const countQuery = `
        SELECT
          COUNT(*) as count,
          COALESCE(SUM(s.total), 0) as sum_total,
          COALESCE(SUM(s.discount), 0) as sum_discount,
          COALESCE(SUM(CASE
            WHEN LOWER(COALESCE(s.payment_method, 'cash')) IN ('cash', 'card') THEN s.total
            WHEN LOWER(s.payment_method) = 'mixte' THEN COALESCE(s.cash_amount, 0)
            ELSE 0
          END), 0) as sum_cash_collected,
          COALESCE(SUM(CASE
            WHEN LOWER(s.payment_method) = 'check' THEN COALESCE(s.check_amount, s.total)
            WHEN LOWER(s.payment_method) = 'mixte' THEN COALESCE(s.check_amount, 0)
            ELSE 0
          END), 0) as sum_checks,
          COALESCE(SUM(CASE
            WHEN LOWER(s.payment_method) = 'debt' THEN s.total
            WHEN LOWER(s.payment_method) = 'mixte' THEN COALESCE(s.debt_amount, GREATEST(0, s.total - COALESCE(s.cash_amount, 0) - COALESCE(s.check_amount, 0)))
            WHEN LOWER(s.payment_method) = 'check' AND s.check_amount IS NOT NULL AND s.check_amount < s.total THEN (s.total - s.check_amount)
            ELSE 0
          END), 0) as sum_debt,
          COALESCE(SUM(CASE WHEN LOWER(s.payment_method) = 'debt' OR COALESCE(s.debt_amount, 0) > 0 THEN 1 ELSE 0 END), 0) as debt_count
        ${baseJoin}
        ${whereSql}
      `;

      const query = `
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
        ${baseJoin}
        ${whereSql}
        ORDER BY s.date DESC LIMIT ? OFFSET ?
      `;
      
      const aggRow = (await db.prepare(countQuery).get(...params)) as any;
      const total = parseInt(aggRow?.count || '0', 10);
      const sales = await db.prepare(query).all(...params, limit, (page - 1) * limit);
      
      const saleIds = sales.map((s: any) => s.id);
      let itemsBySale: Record<string, any[]> = {};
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
        items: itemsBySale[sale.id] || []
      }));
      
      res.json({
        data: sanitizeSales(toCamel(salesWithItems)),
        total,
        page,
        limit,
        summary: {
          totalRevenue: Number(aggRow?.sum_total || 0),
          totalDiscount: Number(aggRow?.sum_discount || 0),
          cashCollected: Number(aggRow?.sum_cash_collected || 0),
          checksTotal: Number(aggRow?.sum_checks || 0),
          totalDebt: Number(aggRow?.sum_debt || 0),
          debtCount: parseInt(aggRow?.debt_count || '0', 10),
        }
      });
    } catch (e: any) {
      res.status(500).json({ status: "error", message: safeErrorMessage(e) });
    }
  });

  app.get("/api/sales/:id/items", async (req, res) => {
    const { id } = req.params;
    try {
      const canSeeCost = hasPermission(req, 'viewCostPrice');
      const items = await db.prepare(`
        SELECT si.*, COALESCE(si.cost_price, p.cost_price, 0) as cost_price 
        FROM sale_items si 
        LEFT JOIN products p ON si.product_id = p.id 
        WHERE si.sale_id = ?
      `).all(id);
      const camel = toCamel(items).map((it: any) => (canSeeCost ? it : { ...it, costPrice: 0 }));
      res.json(camel);
    } catch (e: any) {
      res.status(500).json({ status: "error", message: safeErrorMessage(e) });
    }
  });

  app.get("/api/checks", async (req, res) => {
    try {
      const canSeeSupplierDebt = hasPermission(req, 'viewSupplierDebtAmount');
      const checks = await db.prepare(`
        SELECT 
          s.id, 
          COALESCE(s.check_amount, s.total) as total, 
          s.check_number, 
          s.check_owner, 
          s.check_due_date,
          COALESCE(s.check_status, 'PENDING') as check_status,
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
          COALESCE(p.check_status, 'PENDING') as check_status,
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
          COALESCE(sh.check_status, 'PENDING') as check_status,
          sh.date,
          'supplier_payment' as type,
          sup.name as party_name,
          'supplier' as party_role
        FROM supplier_history sh
        LEFT JOIN suppliers sup ON sh.supplier_id = sup.id
        WHERE LOWER(sh.payment_method) = 'check'
        
        ORDER BY date DESC
      `).all();

      const filtered = toCamel(checks).filter((c: any) =>
        c.partyRole !== 'supplier' || canSeeSupplierDebt
      );
      res.json(filtered);
    } catch (error) {
      console.error("Fetch checks error:", error);
      res.status(500).json({ error: "Failed to fetch checks" });
    }
  });

  app.put("/api/checks/:type/:id/status", requirePermission('financials', 'customers', 'supplierDebt'), validate(schemas.checkStatusSchema), async (req, res) => {
    try {
      const { id, type } = req.params;
      const { status } = req.body;
      let tableName = '';
      if (type === 'sale') tableName = 'sales';
      else if (type === 'payment') tableName = 'payments';
      else if (type === 'supplier_payment') tableName = 'supplier_history';
      else return res.status(400).json({ status: "error", message: "Invalid check type" });

      // Enforce per-type RBAC so customers-only staff cannot alter supplier checks and vice versa
      const allowed = type === 'supplier_payment'
        ? hasPermission(req, 'financials') || hasPermission(req, 'supplierDebt')
        : hasPermission(req, 'financials') || hasPermission(req, 'customers');
      if (!allowed) {
        return res.status(403).json({ status: "error", message: "Permission insuffisante pour modifier ce chèque." });
      }

      const isBounced = (s?: string | null) => s === 'REJECTED' || s === 'BOUNCED';

      await db.transaction(async () => {
        if (type === 'payment') {
          const payment = await db.prepare("SELECT customer_id, amount, check_number, check_status FROM payments WHERE id = ? AND LOWER(COALESCE(payment_method, '')) = 'check' FOR UPDATE").get(id) as any;
          if (!payment) throw Object.assign(new Error("Chèque introuvable"), { statusCode: 404 });
          const oldStatus = (payment.check_status || 'PENDING').toUpperCase();
          if (payment.customer_id && oldStatus !== status) {
            // Only adjust debt when crossing the bounced <-> non-bounced boundary (never double-charge REJECTED <-> BOUNCED!)
            if (!isBounced(oldStatus) && isBounced(status)) {
              await db.prepare('UPDATE customers SET debt = debt + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(round2(payment.amount), payment.customer_id);
              await db.prepare("INSERT INTO customer_history (id, customer_id, type, amount, description, payment_method) VALUES (?, ?, 'DEBT', ?, ?, 'CHECK')").run(uuidv4(), payment.customer_id, round2(payment.amount), `Chèque impayé / rejeté #${payment.check_number || ''}`);
            } else if (isBounced(oldStatus) && !isBounced(status)) {
              await db.prepare('UPDATE customers SET debt = debt - ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(round2(payment.amount), payment.customer_id);
              await db.prepare("INSERT INTO customer_history (id, customer_id, type, amount, description, payment_method) VALUES (?, ?, 'PAYMENT', ?, ?, 'CHECK')").run(uuidv4(), payment.customer_id, round2(payment.amount), `Chèque régularisé #${payment.check_number || ''}`);
            }
          }
          await db.prepare('UPDATE customer_history SET check_status = ? WHERE id = ?').run(status, id);
        } else if (type === 'sale') {
          const sale = await db.prepare("SELECT customer_id, total, payment_method, check_amount, check_number, check_status FROM sales WHERE id = ? AND (LOWER(COALESCE(payment_method, '')) = 'check' OR (LOWER(COALESCE(payment_method, '')) = 'mixte' AND COALESCE(check_amount, 0) > 0)) FOR UPDATE").get(id) as any;
          if (!sale) throw Object.assign(new Error("Chèque de vente introuvable"), { statusCode: 404 });
          const oldStatus = (sale.check_status || 'PENDING').toUpperCase();
          const checkVal = round2(sale.check_amount !== undefined && sale.check_amount !== null ? Number(sale.check_amount) : (String(sale.payment_method).toLowerCase() === 'check' ? Number(sale.total || 0) : 0));
          if (sale.customer_id && oldStatus !== status && checkVal > 0) {
            if (!isBounced(oldStatus) && isBounced(status)) {
              await db.prepare('UPDATE customers SET debt = debt + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(checkVal, sale.customer_id);
              await db.prepare('UPDATE sales SET debt_amount = COALESCE(debt_amount, 0) + ? WHERE id = ?').run(checkVal, id);
              await db.prepare("INSERT INTO customer_history (id, customer_id, type, amount, description, payment_method) VALUES (?, ?, 'DEBT', ?, ?, 'CHECK')").run(uuidv4(), sale.customer_id, checkVal, `Chèque de vente rejeté #${sale.check_number || ''}`);
            } else if (isBounced(oldStatus) && !isBounced(status)) {
              await db.prepare('UPDATE customers SET debt = debt - ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(checkVal, sale.customer_id);
              await db.prepare('UPDATE sales SET debt_amount = GREATEST(0, COALESCE(debt_amount, 0) - ?) WHERE id = ?').run(checkVal, id);
              await db.prepare("INSERT INTO customer_history (id, customer_id, type, amount, description, payment_method) VALUES (?, ?, 'PAYMENT', ?, ?, 'CHECK')").run(uuidv4(), sale.customer_id, checkVal, `Chèque de vente régularisé #${sale.check_number || ''}`);
            }
          }
        } else if (type === 'supplier_payment') {
          const sh = await db.prepare("SELECT supplier_id, amount, check_number, check_status FROM supplier_history WHERE id = ? AND LOWER(COALESCE(payment_method, '')) = 'check' FOR UPDATE").get(id) as any;
          if (!sh) throw Object.assign(new Error("Chèque fournisseur introuvable"), { statusCode: 404 });
          const oldStatus = (sh.check_status || 'PENDING').toUpperCase();
          if (sh.supplier_id && oldStatus !== status) {
            // Restore supplier debt when a supplier check bounces; reverse if regularized
            if (!isBounced(oldStatus) && isBounced(status)) {
              await db.prepare('UPDATE suppliers SET debt = debt + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(round2(sh.amount), sh.supplier_id);
              await db.prepare("INSERT INTO supplier_history (id, supplier_id, type, amount, description, payment_method) VALUES (?, ?, 'CHARGE', ?, ?, 'CHECK_BOUNCE')").run(uuidv4(), sh.supplier_id, round2(sh.amount), `Chèque fournisseur rejeté #${sh.check_number || ''}`);
            } else if (isBounced(oldStatus) && !isBounced(status)) {
              await db.prepare('UPDATE suppliers SET debt = debt - ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(round2(sh.amount), sh.supplier_id);
              await db.prepare("INSERT INTO supplier_history (id, supplier_id, type, amount, description, payment_method) VALUES (?, ?, 'PAYMENT', ?, ?, 'CHECK_REGULARIZED')").run(uuidv4(), sh.supplier_id, round2(sh.amount), `Chèque fournisseur régularisé #${sh.check_number || ''}`);
            }
          }
        }

        await db.prepare(`UPDATE ${tableName} SET check_status = $1 WHERE id = $2`).run(status, id);
      });

      logActivity(req, 'PAYMENT', 'update', `Statut chèque (${type} #${id.slice(0, 8)}) changé en ${status}`);
      res.json({ status: "success", message: "Status updated" });
    } catch (err: any) {
      const code = err?.statusCode || 500;
      res.status(code).json({ status: "error", message: code < 500 ? err.message : safeErrorMessage(err) });
    }
  });

  app.put("/api/checks/:type/:id/date", requirePermission('financials', 'customers', 'supplierDebt'), validate(schemas.checkDateSchema), async (req, res) => {
    try {
      const { id, type } = req.params;
      const { date } = req.body || {};
      let tableName = '';
      if (type === 'sale') tableName = 'sales';
      else if (type === 'payment') tableName = 'payments';
      else if (type === 'supplier_payment') tableName = 'supplier_history';
      else return res.status(400).json({ status: "error", message: "Invalid check type" });

      const allowed = type === 'supplier_payment'
        ? hasPermission(req, 'financials') || hasPermission(req, 'supplierDebt')
        : hasPermission(req, 'financials') || hasPermission(req, 'customers');
      if (!allowed) {
        return res.status(403).json({ status: "error", message: "Permission insuffisante pour modifier ce chèque." });
      }

      const methodFilter = type === 'sale'
        ? "(LOWER(COALESCE(payment_method, '')) = 'check' OR (LOWER(COALESCE(payment_method, '')) = 'mixte' AND COALESCE(check_amount, 0) > 0))"
        : "LOWER(COALESCE(payment_method, '')) = 'check'";

      const updRes = await db.prepare(`UPDATE ${tableName} SET check_due_date = $1 WHERE id = $2 AND ${methodFilter}`).run(date || null, id) as any;
      if ((updRes?.rowCount ?? 0) === 0) {
        return res.status(404).json({ status: "error", message: "Chèque introuvable" });
      }
      if (type === 'payment') {
        await db.prepare('UPDATE customer_history SET check_due_date = $1 WHERE id = $2').run(date || null, id);
      }
      res.json({ status: "success", message: "Date updated" });
    } catch (err: any) {
      res.status(500).json({ status: "error", message: safeErrorMessage(err) });
    }
  });

  app.put("/api/checks/:type/:id/amount", requirePermission('financials', 'customers', 'supplierDebt'), validate(schemas.checkAmountSchema), async (req, res) => {
    try {
      const { id, type } = req.params;
      const newAmount = round2(req.body.amount);

      if (type !== 'sale' && type !== 'payment' && type !== 'supplier_payment') {
        return res.status(400).json({ status: "error", message: "Invalid check type" });
      }
      const allowed = type === 'supplier_payment'
        ? hasPermission(req, 'financials') || hasPermission(req, 'supplierDebt')
        : hasPermission(req, 'financials') || hasPermission(req, 'customers');
      if (!allowed) {
        return res.status(403).json({ status: "error", message: "Permission insuffisante pour modifier ce chèque." });
      }
      
      await db.transaction(async () => {
        if (type === 'sale') {
          const sale = await db.prepare("SELECT total, payment_method, COALESCE(cash_amount, 0) as cash_amount, COALESCE(check_amount, total) as old_amount, customer_id, check_status FROM sales WHERE id = ? AND (LOWER(COALESCE(payment_method, '')) = 'check' OR (LOWER(COALESCE(payment_method, '')) = 'mixte' AND COALESCE(check_amount, 0) > 0)) FOR UPDATE").get(id) as any;
          if (!sale) throw Object.assign(new Error("Sale check not found"), { statusCode: 404 });
          const st = (sale.check_status || 'PENDING').toUpperCase();
          if (st !== 'PENDING') {
            throw Object.assign(new Error("Impossible de modifier le montant d'un chèque déjà encaissé ou rejeté."), { statusCode: 400 });
          }
          const maxCheck = round2(Math.max(0, Number(sale.total || 0) - Number(sale.cash_amount || 0)));
          if (newAmount > maxCheck + 0.01) {
            throw Object.assign(new Error(`Le montant du chèque ne peut pas dépasser le reste dû (${maxCheck} DH).`), { statusCode: 400 });
          }
          const diff = round2(Number(sale.old_amount) - newAmount);
          const nextDebtAmt = sale.customer_id ? round2(Math.max(0, maxCheck - newAmount)) : 0;
          await db.prepare('UPDATE sales SET check_amount = ?, debt_amount = ? WHERE id = ?').run(newAmount, nextDebtAmt, id);
          if (sale.customer_id && Math.abs(diff) > 0.005) {
            await db.prepare('UPDATE customers SET debt = debt + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(diff, sale.customer_id);
            const desc = diff > 0 ? `Ajustement Chèque (Reste à payer)` : `Ajustement Chèque (Surplus)`;
            const historyType = diff > 0 ? 'DEBT' : 'PAYMENT';
            await db.prepare("INSERT INTO customer_history (id, customer_id, type, amount, description, payment_method) VALUES (?, ?, ?, ?, ?, 'ADJUSTMENT')").run(uuidv4(), sale.customer_id, historyType, Math.abs(diff), desc);
          }
        } else if (type === 'payment') {
          const payment = await db.prepare("SELECT amount as old_amount, customer_id, check_status FROM payments WHERE id = ? AND LOWER(COALESCE(payment_method, '')) = 'check' FOR UPDATE").get(id) as any;
          if (!payment) throw Object.assign(new Error("Payment check not found"), { statusCode: 404 });
          const st = (payment.check_status || 'PENDING').toUpperCase();
          if (st !== 'PENDING') {
            throw Object.assign(new Error("Impossible de modifier le montant d'un chèque déjà encaissé ou rejeté."), { statusCode: 400 });
          }
          const diff = round2(Number(payment.old_amount) - newAmount);
          await db.prepare('UPDATE payments SET amount = ? WHERE id = ?').run(newAmount, id);
          await db.prepare('UPDATE customer_history SET amount = ? WHERE id = ?').run(newAmount, id);
          if (payment.customer_id && Math.abs(diff) > 0.005) {
            await db.prepare('UPDATE customers SET debt = debt + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(diff, payment.customer_id);
          }
        } else if (type === 'supplier_payment') {
          const payment = await db.prepare("SELECT amount as old_amount, supplier_id, check_status FROM supplier_history WHERE id = ? AND LOWER(COALESCE(payment_method, '')) = 'check' FOR UPDATE").get(id) as any;
          if (!payment) throw Object.assign(new Error("Supplier check not found"), { statusCode: 404 });
          const st = (payment.check_status || 'PENDING').toUpperCase();
          if (st !== 'PENDING') {
            throw Object.assign(new Error("Impossible de modifier le montant d'un chèque déjà encaissé ou rejeté."), { statusCode: 400 });
          }
          const diff = round2(Number(payment.old_amount) - newAmount);
          // Update the original payment row ONLY (no duplicate adjustment row!) so ledger sum matches suppliers.debt
          await db.prepare('UPDATE supplier_history SET amount = ? WHERE id = ?').run(newAmount, id);
          if (payment.supplier_id && Math.abs(diff) > 0.005) {
            await db.prepare('UPDATE suppliers SET debt = debt + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(diff, payment.supplier_id);
          }
        } else {
          throw Object.assign(new Error("Invalid check type"), { statusCode: 400 });
        }
      });

      logActivity(req, 'PAYMENT', 'update', `Montant du chèque (${type} #${id.slice(0, 8)}) mis à jour à ${newAmount} DH`);
      res.json({ status: "success", message: "Amount updated" });
    } catch (err: any) {
      const code = err?.statusCode || 500;
      res.status(code).json({ status: "error", message: code < 500 ? err.message : safeErrorMessage(err) });
    }
  });

  app.get("/api/dashboard/stats", async (req, res) => {
    try {
      const salesToday = (await db.prepare(`
        SELECT
          COALESCE(SUM(total), 0) as total,
          COUNT(*) as count
        FROM sales
        WHERE (date AT TIME ZONE 'UTC' AT TIME ZONE 'Africa/Casablanca')::date = (CURRENT_TIMESTAMP AT TIME ZONE 'Africa/Casablanca')::date
      `).get() as any) || { total: 0, count: 0 };

      const returnsToday = (await db.prepare(`
        SELECT COALESCE(SUM(total_refund), 0) as total
        FROM customer_returns
        WHERE (date AT TIME ZONE 'UTC' AT TIME ZONE 'Africa/Casablanca')::date = (CURRENT_TIMESTAMP AT TIME ZONE 'Africa/Casablanca')::date
      `).get() as any) || { total: 0 };
      
      const products = await db.prepare('SELECT id, name, qty, min_stock, price, is_archived FROM products WHERE COALESCE(is_archived, FALSE) = FALSE').all() as any[];
      const lowStockCount = products.filter((p: any) => Number(p.qty) <= (p.min_stock ?? 5) && Number(p.qty) > 0).length;
      const outOfStockCount = products.filter((p: any) => Number(p.qty) <= 0).length;
      
      const customers = await db.prepare('SELECT COALESCE(SUM(GREATEST(debt, 0)), 0) as total_debt FROM customers').get() as any;
      const suppliers = await db.prepare('SELECT COALESCE(SUM(GREATEST(debt, 0)), 0) as total_debt FROM suppliers').get() as any;

      const damagesRow = await db.prepare("SELECT COALESCE(SUM(quantity * cost_price), 0) as total_loss FROM stock_movements WHERE type = 'out' AND reason LIKE '[DAMAGE]%'").get() as any;

      const canSeeSupplierDebt = hasPermission(req, 'viewSupplierDebtAmount');
      res.json({
        salesToday: round2(Number(salesToday.total || 0) - Number(returnsToday.total || 0)),
        salesCountToday: parseInt(salesToday.count || '0', 10),
        lowStockCount,
        outOfStockCount,
        totalCustomerDebt: round2(Number(customers?.total_debt || 0)),
        totalSupplierDebt: canSeeSupplierDebt ? round2(Number(suppliers?.total_debt || 0)) : 0,
        productsCount: products.length,
        totalDamagesLoss: round2(Number(damagesRow?.total_loss || 0))
      });
    } catch (err: any) {
      res.status(500).json({ status: "error", message: safeErrorMessage(err) });
    }
  });

  app.get("/api/reports/damages", authMiddleware, requirePermission('stock', 'editStock', 'financials'), async (req, res) => {
    try {
      const damages = await db.prepare("SELECT * FROM stock_movements WHERE type = 'out' AND reason LIKE '[DAMAGE]%' ORDER BY timestamp DESC").all();
      res.json(toCamel(damages));
    } catch (err: any) {
      res.status(500).json({ status: "error", message: safeErrorMessage(err) });
    }
  });

  app.delete("/api/damages/:id", authMiddleware, requirePermission('editStock'), async (req, res) => {
    try {
      let restoredProductName = '';
      let restoredQty = 0;

      await db.transaction(async () => {
        // Strictly restrict deletion to genuine [DAMAGE] stock-out records only!
        const movement = await db.prepare(
          "SELECT * FROM stock_movements WHERE id = ? AND type = 'out' AND reason LIKE '[DAMAGE]%' FOR UPDATE"
        ).get(req.params.id) as any;
        if (!movement) {
          throw Object.assign(new Error("Enregistrement de perte/avarie introuvable"), { statusCode: 404 });
        }

        restoredQty = round3(Number(movement.quantity || 0));
        restoredProductName = movement.product_name || '';

        if (movement.product_id && restoredQty > 0) {
          const prod = await db.prepare('SELECT supplier, supplier_id, cost_price FROM products WHERE id = ? FOR UPDATE').get(movement.product_id) as any;
          const lotCost = round2(Number(movement.cost_price || prod?.cost_price || 0));
          await db.prepare("UPDATE products SET qty = qty + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(restoredQty, movement.product_id);
          await db.prepare(`
            INSERT INTO product_lots (id, product_id, qty, cost_price, supplier, supplier_id)
            VALUES (?, ?, ?, ?, ?, ?)
          `).run(uuidv4(), movement.product_id, restoredQty, lotCost, prod?.supplier || null, prod?.supplier_id || null);
          await syncProductWac(movement.product_id);
        }

        await db.prepare("DELETE FROM stock_movements WHERE id = ?").run(req.params.id);
      });

      if (restoredProductName) {
        await resolveStockNotification(restoredProductName);
      }
      logActivity(req, 'STOCK', 'delete', `Annulation perte/avarie : ${restoredProductName} (+${restoredQty} unités restituées)`);
      res.json({ status: "success" });
    } catch (error: any) {
      const code = error?.statusCode || 500;
      res.status(code).json({ status: "error", message: code < 500 ? error.message : safeErrorMessage(error) });
    }
  });

  app.post("/api/sales", validate(schemas.saleSchema), async (req, res) => {
    const { discount, paymentMethod, customerId, customerName, items, checkNumber, checkOwner, checkDueDate, checkAmount, cashAmount, debtAmount } = req.body;
    const caller = (req as any).user;
    // Always attribute sale to the verified authenticated user (prevents identity spoofing)
    const verifiedStaffId = caller?.userId || 'system';
    const saleId = uuidv4();

    try {
      const createdInvoiceNumber = await db.transaction(async () => {
        // 0. Server-side authoritative subtotal & total recomputation
        const computedSubtotal = round2(items.reduce((acc: number, it: any) => acc + Number(it.price) * Number(it.qty), 0));
        const cleanDiscount = round2(Number(discount || 0));
        if (cleanDiscount < 0 || cleanDiscount > computedSubtotal + 0.005) {
          throw Object.assign(
            new Error(`Remise invalide (${cleanDiscount} DH) pour un sous-total de ${computedSubtotal} DH.`),
            { statusCode: 400 }
          );
        }
        const computedTotal = round2(Math.max(0, computedSubtotal - cleanDiscount));

        let finalCash = 0;
        let finalCheck = 0;
        let addedDebt = 0;

        if (paymentMethod === 'debt') {
          addedDebt = computedTotal;
        } else if (paymentMethod === 'cash' || paymentMethod === 'card') {
          finalCash = paymentMethod === 'cash' ? computedTotal : 0;
        } else if (paymentMethod === 'check') {
          finalCheck = checkAmount !== undefined && checkAmount !== null ? round2(Number(checkAmount)) : computedTotal;
          if (finalCheck < 0 || finalCheck > computedTotal + 0.01) {
            throw Object.assign(new Error("Montant du chèque invalide par rapport au total de la facture."), { statusCode: 400 });
          }
          if (finalCheck < computedTotal) {
            addedDebt = round2(computedTotal - finalCheck);
          }
        } else if (paymentMethod === 'mixte') {
          finalCash = round2(Number(cashAmount || 0));
          finalCheck = round2(Number(checkAmount || 0));
          if (finalCash < 0 || finalCheck < 0) {
            throw Object.assign(new Error("Les montants espèces/chèque ne peuvent pas être négatifs."), { statusCode: 400 });
          }
          if (finalCash + finalCheck > computedTotal + 0.01) {
            throw Object.assign(new Error("La somme espèces + chèque dépasse le total de la facture."), { statusCode: 400 });
          }
          const expectedDebt = round2(Math.max(0, computedTotal - finalCash - finalCheck));
          if (debtAmount !== undefined && debtAmount !== null && Math.abs(round2(Number(debtAmount)) - expectedDebt) > 0.02) {
            throw Object.assign(
              new Error(`Incohérence paiement mixte : Espèces (${finalCash}) + Chèque (${finalCheck}) + Crédit (${debtAmount}) != Total (${computedTotal}).`),
              { statusCode: 400 }
            );
          }
          addedDebt = expectedDebt;
        }

        if (addedDebt > 0.005 && !customerId) {
          throw Object.assign(new Error("Un client doit être sélectionné pour toute vente comportant un crédit."), { statusCode: 400 });
        }

        // 1. Atomic invoice number from PostgreSQL SEQUENCE
        const seqRow = (await db.prepare("SELECT nextval('sales_invoice_number_seq') as next").get()) as any;
        const nextInvoice = parseInt(String(seqRow.next), 10);

        // 2. Aggregate requested qty per product and lock rows in deterministic order to avoid deadlocks/overselling
        const requestedByProduct = new Map<string, { qty: number; name: string }>();
        for (const item of items) {
          const prev = requestedByProduct.get(item.productId);
          requestedByProduct.set(item.productId, {
            qty: round3((prev?.qty || 0) + Number(item.qty)),
            name: item.name
          });
        }
        const sortedProductIds = Array.from(requestedByProduct.keys()).sort();
        const lockedProducts = new Map<string, any>();

        for (const pId of sortedProductIds) {
          const currentProduct = (await db.prepare(
            'SELECT id, name, qty, price, cost_price, min_stock, is_archived FROM products WHERE id = ? FOR UPDATE'
          ).get(pId)) as any;
          const reqInfo = requestedByProduct.get(pId)!;
          if (!currentProduct) {
            throw Object.assign(
              new Error(`Produit introuvable: ${reqInfo.name}`),
              { statusCode: 400 }
            );
          }
          if (currentProduct.is_archived) {
            throw Object.assign(
              new Error(`Le produit "${currentProduct.name}" est archivé et ne peut pas être vendu.`),
              { statusCode: 400 }
            );
          }
          if (Number(currentProduct.qty) + 0.0001 < reqInfo.qty) {
            throw Object.assign(
              new Error(`Stock insuffisant pour le produit: ${reqInfo.name}`),
              { statusCode: 400 }
            );
          }
          lockedProducts.set(pId, currentProduct);
        }

        // 3. Create Sale Record
        await db.prepare(`
          INSERT INTO sales (id, invoice_number, total, subtotal, discount, payment_method, customer_id, customer_name, staff_id, check_number, check_owner, check_due_date, check_amount, cash_amount, debt_amount)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          saleId,
          nextInvoice,
          computedTotal,
          computedSubtotal,
          cleanDiscount,
          paymentMethod,
          customerId || null,
          customerName || null,
          verifiedStaffId,
          checkNumber || null,
          checkOwner || null,
          checkDueDate || null,
          finalCheck > 0 ? finalCheck : null,
          finalCash,
          addedDebt
        );

        // 4. Create Items & Update Stock + FIFO Lots with exact fallback cost_price
        const lowStockAlerts: Array<{ name: string; qty: number }> = [];
        for (const item of items) {
          const itemQty = round3(Number(item.qty));
          const itemPrice = round2(Number(item.price));
          const currentProduct = lockedProducts.get(item.productId);

          await db.prepare('UPDATE products SET qty = qty - ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(itemQty, item.productId);

          let remainingToDeduct = itemQty;
          let totalCostForLine = 0;
          const activeLots = await db.prepare('SELECT id, qty, cost_price FROM product_lots WHERE product_id = ? AND qty > 0 ORDER BY created_at ASC FOR UPDATE').all(item.productId) as any[];
          for (const lot of activeLots) {
            if (remainingToDeduct <= 0) break;
            const deduct = Math.min(Number(lot.qty), remainingToDeduct);
            await db.prepare('UPDATE product_lots SET qty = qty - ? WHERE id = ?').run(round3(deduct), lot.id);
            const lotUnitCost = round2(Number(lot.cost_price || 0));
            totalCostForLine += deduct * lotUnitCost;
            remainingToDeduct = round3(remainingToDeduct - deduct);

            await db.prepare(`
              INSERT INTO stock_movements (id, product_id, product_name, type, quantity, reason, actor, cost_price)
              VALUES (?, ?, ?, 'sale', ?, ?, ?, ?)
            `).run(uuidv4(), item.productId, item.name, round3(deduct), `Sale #${saleId.slice(0, 8)}`, verifiedStaffId, lotUnitCost);
          }

          // Fallback to locked product's actual cost_price (NEVER 0 due to missing SELECT column!)
          if (remainingToDeduct > 0) {
            const fallbackCost = round2(Number(currentProduct.cost_price || 0));
            totalCostForLine += remainingToDeduct * fallbackCost;
            await db.prepare(`
              INSERT INTO stock_movements (id, product_id, product_name, type, quantity, reason, actor, cost_price)
              VALUES (?, ?, ?, 'sale', ?, ?, ?, ?)
            `).run(uuidv4(), item.productId, item.name, remainingToDeduct, `Sale #${saleId.slice(0, 8)}`, verifiedStaffId, fallbackCost);
          }

          const avgUnitCost = itemQty > 0 ? round2(totalCostForLine / itemQty) : round2(Number(currentProduct.cost_price || 0));

          await db.prepare(`
            INSERT INTO sale_items (sale_id, product_id, name, price, qty, cost_price)
            VALUES (?, ?, ?, ?, ?, ?)
          `).run(saleId, item.productId, item.name, itemPrice, itemQty, avgUnitCost);

          await syncProductWac(item.productId);

          const updatedProduct = (await db.prepare('SELECT name, qty, min_stock, is_archived FROM products WHERE id = ?').get(item.productId)) as any;
          if (updatedProduct && !updatedProduct.is_archived && Number(updatedProduct.qty) <= (updatedProduct.min_stock || 5)) {
            lowStockAlerts.push({ name: updatedProduct.name, qty: Number(updatedProduct.qty) });
          }
        }

        // 5. Update Customer Debt
        if (addedDebt > 0.005 && customerId) {
          const cust = await db.prepare('SELECT id FROM customers WHERE id = ? FOR UPDATE').get(customerId);
          if (!cust) {
            throw Object.assign(new Error("Client introuvable pour le crédit"), { statusCode: 404 });
          }
          await db.prepare('UPDATE customers SET debt = debt + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(addedDebt, customerId);
          let debtDesc = `Facture #${nextInvoice} (Crédit)`;
          if (paymentMethod === 'check') debtDesc = `Reste de la facture #${nextInvoice} (Chèque)`;
          else if (paymentMethod === 'mixte') debtDesc = `Facture #${nextInvoice} (Paiement mixte - Reste crédit : ${addedDebt} DH)`;
          await db.prepare(`
            INSERT INTO customer_history (id, customer_id, type, amount, description, payment_method)
            VALUES (?, ?, 'DEBT', ?, ?, 'CREDIT')
          `).run(uuidv4(), customerId, addedDebt, debtDesc);
        }

        return { nextInvoice, computedTotal, lowStockAlerts };
      });

      for (const alert of createdInvoiceNumber.lowStockAlerts) {
        await createNotification('STOCK', 'تنبيه مخزون منخفض / Low Stock Alert', `${alert.name}: Current quantity is ${alert.qty}`);
      }
      logActivity(req, 'SALE', 'create', `Nouvelle vente - Facture N° ${createdInvoiceNumber.nextInvoice} - Total : ${createdInvoiceNumber.computedTotal}`);
      res.json({ status: "success", id: saleId, invoiceNumber: createdInvoiceNumber.nextInvoice });
    } catch (error: any) {
      const code = error?.statusCode || 500;
      res.status(code).json({ status: "error", message: code < 500 ? error.message : safeErrorMessage(error) });
    }
  });

  app.put("/api/sales/:id/discount", requirePermission('manageInvoices'), validate(schemas.saleDiscountSchema), async (req, res) => {
    try {
      const { id } = req.params;
      const newDiscount = round2(req.body.discount);
      let invoiceNumber = 0;
      let discountDiff = 0;

      await db.transaction(async () => {
        const sale = await db.prepare('SELECT * FROM sales WHERE id = ? FOR UPDATE').get(id) as any;
        if (!sale) throw Object.assign(new Error("Sale not found"), { statusCode: 404 });
        invoiceNumber = sale.invoice_number;

        const oldDiscount = round2(Number(sale.discount || 0));
        const baseSubtotal = round2(
          sale.subtotal !== null && sale.subtotal !== undefined
            ? Number(sale.subtotal)
            : Number(sale.total || 0) + oldDiscount
        );
        if (newDiscount < 0 || newDiscount > baseSubtotal + 0.005) {
          throw Object.assign(new Error(`La remise ne peut pas dépasser le sous-total (${baseSubtotal} DH).`), { statusCode: 400 });
        }

        discountDiff = round2(newDiscount - oldDiscount);
        if (Math.abs(discountDiff) < 0.005) return;

        const newTotal = round2(Math.max(0, baseSubtotal - newDiscount));
        const method = (sale.payment_method || 'cash').toLowerCase();
        const oldDebtAmount = round2(
          method === 'debt' && (!sale.debt_amount || Number(sale.debt_amount) === 0)
            ? Number(sale.total || 0)
            : Number(sale.debt_amount || 0)
        );
        const oldCashAmount = round2(
          method === 'cash' && (!sale.cash_amount || Number(sale.cash_amount) === 0)
            ? Number(sale.total || 0)
            : Number(sale.cash_amount || 0)
        );

        let debtDelta = 0;
        let nextDebtAmount = oldDebtAmount;
        let nextCashAmount = oldCashAmount;
        let nextCheckAmount = sale.check_amount !== null && sale.check_amount !== undefined ? round2(Number(sale.check_amount)) : null;

        if (method === 'debt' || method === 'mixte' || method === 'check') {
          if (discountDiff > 0) {
            // Reduce debt first, then cash, then check amount so total == cash + check + debt
            const debtReduction = Math.min(oldDebtAmount, discountDiff);
            debtDelta = -debtReduction;
            nextDebtAmount = round2(oldDebtAmount - debtReduction);
            let remainingReduction = round2(discountDiff - debtReduction);
            if (remainingReduction > 0 && nextCashAmount > 0) {
              const cashReduction = Math.min(nextCashAmount, remainingReduction);
              nextCashAmount = round2(Math.max(0, nextCashAmount - cashReduction));
              remainingReduction = round2(remainingReduction - cashReduction);
            }
            if (remainingReduction > 0 && nextCheckAmount !== null && nextCheckAmount > 0) {
              nextCheckAmount = round2(Math.max(0, nextCheckAmount - remainingReduction));
            }
          } else {
            // Discount reduced (total increased) -> add back to debt only when customer exists
            const increase = Math.abs(discountDiff);
            if (sale.customer_id) {
              debtDelta = increase;
              nextDebtAmount = round2(oldDebtAmount + increase);
            } else if (method === 'check' && nextCheckAmount !== null) {
              nextCheckAmount = round2(nextCheckAmount + increase);
            } else {
              nextCashAmount = round2(nextCashAmount + increase);
            }
          }
        } else if (method === 'cash') {
          nextCashAmount = newTotal;
        }

        await db.prepare('UPDATE sales SET discount = ?, total = ?, debt_amount = ?, cash_amount = ?, check_amount = ? WHERE id = ?')
          .run(newDiscount, newTotal, nextDebtAmount, nextCashAmount, nextCheckAmount, id);

        if (sale.customer_id && Math.abs(debtDelta) > 0.005) {
          await db.prepare('UPDATE customers SET debt = debt + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(debtDelta, sale.customer_id);
          await db.prepare(`
            INSERT INTO customer_history (id, customer_id, type, amount, description, payment_method)
            VALUES (?, ?, ?, ?, ?, 'ADJUSTMENT')
          `).run(
            uuidv4(),
            sale.customer_id,
            debtDelta < 0 ? 'PAYMENT' : 'DEBT',
            Math.abs(debtDelta),
            `Ajustement remise sur la facture #${sale.invoice_number}`
          );
        }
      });

      if (Math.abs(discountDiff) >= 0.005) {
        logActivity(req, 'SALE', 'update', `Remise ajustée de ${discountDiff} DH sur la facture N° ${invoiceNumber}`);
      }
      res.json({ status: "success" });
    } catch (e: any) {
      const code = e?.statusCode || 500;
      res.status(code).json({ status: "error", message: code < 500 ? e.message : safeErrorMessage(e) });
    }
  });

  app.delete("/api/sales/:id", async (req, res) => {
    try {
      const { id } = req.params;
      const caller = (req as any).user;
      const isAuthorized = isAdminUser(req) || Boolean(caller?.permissions?.cancelInvoices);

      if (!isAuthorized) {
        return res.status(403).json({
          status: "error",
          message: "Action non autorisée : Seul l'administrateur est autorisé à annuler une facture."
        });
      }

      const verifiedActor = caller?.userId || caller?.username || 'admin';
      let cancelledSale: any = null;

      await db.transaction(async (client) => {
        // Lock sale inside transaction to prevent double-cancellation race condition
        const saleRes = await client.query('SELECT * FROM sales WHERE id = $1 FOR UPDATE', [id]);
        const sale = saleRes.rows[0];
        if (!sale) {
          throw Object.assign(new Error("Vente introuvable"), { statusCode: 404 });
        }
        cancelledSale = sale;

        const itemsRes = await client.query('SELECT * FROM sale_items WHERE sale_id = $1', [id]);
        const items = itemsRes.rows;

        // 1. Restore stock & insert exact-cost FIFO lots so cost_price is preserved accurately
        for (const item of items) {
          if (item.product_id) {
            const qty = round3(Number(item.qty || 0));
            const prodRes = await client.query('SELECT cost_price, supplier, supplier_id FROM products WHERE id = $1 FOR UPDATE', [item.product_id]);
            const prod = prodRes.rows[0];
            const itemCost = item.cost_price !== null && item.cost_price !== undefined
              ? round2(Number(item.cost_price))
              : round2(Number(prod?.cost_price || 0));

            await client.query('UPDATE products SET qty = qty + $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [qty, item.product_id]);

            await client.query(
              'INSERT INTO product_lots (id, product_id, qty, cost_price, supplier, supplier_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP)',
              [uuidv4(), item.product_id, qty, itemCost, prod?.supplier || null, prod?.supplier_id || null]
            );
            await syncProductWac(item.product_id);

            await client.query(
              `INSERT INTO stock_movements (id, product_id, product_name, type, quantity, reason, actor, cost_price, timestamp)
               VALUES ($1, $2, $3, 'in', $4, $5, $6, $7, CURRENT_TIMESTAMP)`,
              [
                uuidv4(),
                item.product_id,
                item.name,
                qty,
                `Annulation Facture #${sale.invoice_number}`,
                verifiedActor,
                itemCost
              ]
            );
          }
        }

        // 2. Compute true debt to reverse (handles legacy debt sales with debt_amount=0 AND bounced checks!)
        const method = (sale.payment_method || 'cash').toLowerCase();
        let debtToReverse = round2(Number(sale.debt_amount || 0));
        if (method === 'debt' && debtToReverse <= 0) {
          debtToReverse = round2(Number(sale.total || 0));
        } else if (method === 'check' && debtToReverse <= 0 && sale.check_amount !== null && Number(sale.check_amount) < Number(sale.total)) {
          debtToReverse = round2(Number(sale.total) - Number(sale.check_amount));
        }
        // Note: if check already bounced under the new status endpoint, debt_amount already includes checkVal;
        // for legacy bounced checks where debt_amount wasn't incremented, also cover checkVal if debtToReverse < total.
        const st = (sale.check_status || 'PENDING').toUpperCase();
        if ((st === 'REJECTED' || st === 'BOUNCED') && method === 'check' && debtToReverse < Number(sale.total || 0)) {
          debtToReverse = round2(Number(sale.total || 0));
        }

        // Do NOT clamp with GREATEST(0, ...) — if customer already paid, cancelling gives them credit!
        if (sale.customer_id && debtToReverse > 0.005) {
          await client.query(
            'UPDATE customers SET debt = debt - $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
            [debtToReverse, sale.customer_id]
          );
          await client.query(
            `INSERT INTO customer_history (id, customer_id, type, amount, description, payment_method, date)
             VALUES ($1, $2, 'PAYMENT', $3, $4, 'CANCEL', CURRENT_TIMESTAMP)`,
            [uuidv4(), sale.customer_id, debtToReverse, `Annulation Facture #${sale.invoice_number}`]
          );
        }

        // 3. Delete line items and sale
        await client.query('DELETE FROM sale_items WHERE sale_id = $1', [id]);
        await client.query('DELETE FROM sales WHERE id = $1', [id]);
      });

      logActivity(req, 'SALE', 'delete', `Annulation et suppression de la facture N° ${cancelledSale.invoice_number} (Total : ${cancelledSale.total} DH) - Stock réintégré`);
      res.json({ status: "success", message: `Facture N° ${cancelledSale.invoice_number} annulée et stock restitué avec succès` });
    } catch (e: any) {
      console.error("Erreur lors de l'annulation de la vente:", e);
      const code = e?.statusCode || 500;
      res.status(code).json({ status: "error", message: code < 500 ? e.message : safeErrorMessage(e) });
    }
  });

  // --- Stats API ---
  app.get("/api/stats", async (req, res) => {
    try {
      const canSeeProfits = hasPermission(req, 'profits') || hasPermission(req, 'financialsProfits');
      const canSeeInventory = hasPermission(req, 'financialsInventory') || hasPermission(req, 'viewCostPrice');
      const canSeeSupplierDebt = hasPermission(req, 'viewSupplierDebtAmount');

      const TZ_TODAY = "(CURRENT_TIMESTAMP AT TIME ZONE 'Africa/Casablanca')::date";
      const TZ_SALE_DATE = "(s.date AT TIME ZONE 'UTC' AT TIME ZONE 'Africa/Casablanca')::date";
      const TZ_DATE = "(date AT TIME ZONE 'UTC' AT TIME ZONE 'Africa/Casablanca')::date";

      const totalSales = round2(Number(((await db.prepare('SELECT COALESCE((SELECT SUM(total) FROM sales), 0) - COALESCE((SELECT SUM(total_refund) FROM customer_returns), 0) as total').get()) as any)?.total || 0));
      const transactions = parseInt(String(((await db.prepare('SELECT COUNT(*) as count FROM sales').get()) as any)?.count || 0), 10);
      const totalStock = round3(Number(((await db.prepare('SELECT COALESCE(SUM(GREATEST(qty, 0)), 0) as total FROM products WHERE COALESCE(is_archived, FALSE) = FALSE').get()) as any)?.total || 0));

      // Value inventory using true FIFO product_lots when available, falling back to products.cost_price (now WAC)
      const invRow = await db.prepare(`
        SELECT
          COALESCE(SUM(
            CASE
              WHEN COALESCE(lot_agg.lot_qty, 0) > 0 THEN
                lot_agg.lot_val + GREATEST(0, p.qty - lot_agg.lot_qty) * COALESCE(p.cost_price, 0)
              ELSE
                GREATEST(p.qty, 0) * COALESCE(p.cost_price, 0)
            END
          ), 0) as inventory_value,
          COALESCE(SUM(GREATEST(p.qty, 0) * COALESCE(p.price, 0)), 0) as retail_value
        FROM products p
        LEFT JOIN (
          SELECT product_id, SUM(qty) as lot_qty, SUM(qty * cost_price) as lot_val
          FROM product_lots
          WHERE qty > 0
          GROUP BY product_id
        ) lot_agg ON p.id = lot_agg.product_id
        WHERE COALESCE(p.is_archived, FALSE) = FALSE AND p.qty > 0
      `).get() as any;

      const inventoryValue = round2(Number(invRow?.inventory_value || 0));
      const expectedProfit = round2(Number(invRow?.retail_value || 0) - inventoryValue);
      const activeSuppliers = parseInt(String(((await db.prepare('SELECT COUNT(DISTINCT supplier) as count FROM products WHERE supplier IS NOT NULL AND supplier != \'\' AND COALESCE(is_archived, FALSE) = FALSE').get()) as any)?.count || 0), 10);
      const outstandingDebt = round2(Number(((await db.prepare('SELECT COALESCE(SUM(GREATEST(debt, 0)), 0) as total FROM customers').get()) as any)?.total || 0));
      const supplierDebt = round2(Number(((await db.prepare('SELECT COALESCE(SUM(GREATEST(debt, 0)), 0) as total FROM suppliers').get()) as any)?.total || 0));

      const damagesRow = await db.prepare("SELECT COALESCE(SUM(quantity * cost_price), 0) as total_loss, COUNT(*) as count, COALESCE(SUM(quantity), 0) as total_qty FROM stock_movements WHERE type = 'out' AND reason LIKE '[DAMAGE]%'").get() as any;
      const totalDamagesLoss = round2(Number(damagesRow?.total_loss || 0));
      const damagesCount = parseInt(String(damagesRow?.count || 0), 10);
      const damagesTotalQty = round3(Number(damagesRow?.total_qty || 0));

      // Accurate profit breakdown that INCLUDES mixte sales (proportionally split across cash/check/debt),
      // respects original payment method (no retroactive flip via c.debt <= 0), and does NOT hide losses!
      const getBreakdown = async (saleDateFilter: string, returnDateFilter: string) => {
        const salesRows = await db.prepare(`
          SELECT
            LOWER(COALESCE(s.payment_method, 'cash')) as payment_method,
            COALESCE(s.check_status, 'PENDING') as check_status,
            COALESCE(s.total, 0) as total,
            COALESCE(s.discount, 0) as discount,
            COALESCE(s.cash_amount, 0) as cash_amount,
            COALESCE(s.check_amount, 0) as check_amount,
            COALESCE(s.debt_amount, 0) as debt_amount,
            COALESCE((
              SELECT SUM((si.price - COALESCE(si.cost_price, p.cost_price, si.price)) * si.qty)
              FROM sale_items si
              LEFT JOIN products p ON si.product_id = p.id
              WHERE si.sale_id = s.id
            ), 0) as gross_profit
          FROM sales s
          ${saleDateFilter}
        `).all() as any[];

        const breakdown = { cash: 0, debt: 0, check: 0, card: 0, remise: 0, total: 0 };

        for (const row of salesRows) {
          const method = row.payment_method || 'cash';
          const disc = Number(row.discount || 0);
          const netSaleProfit = Number(row.gross_profit || 0) - disc;
          breakdown.remise += disc;

          if (method === 'mixte') {
            const cAmt = Math.max(0, Number(row.cash_amount || 0));
            const chkAmt = Math.max(0, Number(row.check_amount || 0));
            const dAmt = Math.max(0, Number(row.debt_amount || 0));
            const denom = cAmt + chkAmt + dAmt;
            if (denom > 0) {
              breakdown.cash += netSaleProfit * (cAmt / denom);
              if (row.check_status === 'CASHED') {
                breakdown.cash += netSaleProfit * (chkAmt / denom);
              } else {
                breakdown.check += netSaleProfit * (chkAmt / denom);
              }
              breakdown.debt += netSaleProfit * (dAmt / denom);
            } else {
              breakdown.cash += netSaleProfit;
            }
          } else if (method === 'check') {
            const tot = Number(row.total || 0);
            const chkAmt = row.check_amount !== null && row.check_amount !== undefined && Number(row.check_amount) > 0
              ? Number(row.check_amount)
              : tot;
            const dAmt = Math.max(0, tot - chkAmt);
            if (tot > 0 && dAmt > 0.005) {
              const chkRatio = chkAmt / tot;
              const debtRatio = dAmt / tot;
              if (row.check_status === 'CASHED') {
                breakdown.cash += netSaleProfit * chkRatio;
              } else {
                breakdown.check += netSaleProfit * chkRatio;
              }
              breakdown.debt += netSaleProfit * debtRatio;
            } else if (row.check_status === 'CASHED') {
              breakdown.cash += netSaleProfit;
            } else {
              breakdown.check += netSaleProfit;
            }
          } else if (method === 'debt') {
            breakdown.debt += netSaleProfit;
          } else if (method === 'card') {
            breakdown.card += netSaleProfit;
          } else {
            breakdown.cash += netSaleProfit;
          }
        }

        // Deduct customer returns profit loss
        const returnsByMethod = await db.prepare(`
          SELECT
            CASE WHEN LOWER(COALESCE(action, 'debt')) = 'debt' THEN 'debt' ELSE 'cash' END as method,
            COALESCE(SUM(profit_loss), 0) as profit_loss
          FROM customer_returns
          ${returnDateFilter}
          GROUP BY 1
        `).all() as any[];

        for (const row of returnsByMethod) {
          const pLoss = Number(row.profit_loss || 0);
          if (row.method === 'debt') breakdown.debt -= pLoss;
          else breakdown.cash -= pLoss;
        }

        breakdown.cash = round2(breakdown.cash);
        breakdown.debt = round2(breakdown.debt);
        breakdown.check = round2(breakdown.check);
        breakdown.card = round2(breakdown.card);
        breakdown.remise = round2(breakdown.remise);
        breakdown.total = round2(breakdown.cash + breakdown.debt + breakdown.check + breakdown.card);
        return breakdown;
      };

      const dailyProfitBreakdown = await getBreakdown(
        `WHERE ${TZ_SALE_DATE} = ${TZ_TODAY}`,
        `WHERE ${TZ_DATE} = ${TZ_TODAY}`
      );
      const weeklyProfitBreakdown = await getBreakdown(
        `WHERE ${TZ_SALE_DATE} >= DATE_TRUNC('week', ${TZ_TODAY})::date`,
        `WHERE ${TZ_DATE} >= DATE_TRUNC('week', ${TZ_TODAY})::date`
      );
      const monthlyProfitBreakdown = await getBreakdown(
        `WHERE ${TZ_SALE_DATE} >= DATE_TRUNC('month', ${TZ_TODAY})::date`,
        `WHERE ${TZ_DATE} >= DATE_TRUNC('month', ${TZ_TODAY})::date`
      );
      const yearlyProfitBreakdown = await getBreakdown(
        `WHERE ${TZ_SALE_DATE} >= DATE_TRUNC('year', ${TZ_TODAY})::date`,
        `WHERE ${TZ_DATE} >= DATE_TRUNC('year', ${TZ_TODAY})::date`
      );
      const allTimeProfitBreakdown = await getBreakdown("", "");

      const dailyProfit = dailyProfitBreakdown.total;
      const weeklyProfit = weeklyProfitBreakdown.total;
      const monthlyProfit = monthlyProfitBreakdown.total;
      const yearlyProfit = yearlyProfitBreakdown.total;
      const totalRealizedProfit = allTimeProfitBreakdown.total;

      // Daily Cash Flow (Trésorerie / Caisse du Jour) — Case-insensitive payment_method + Casablanca timezone
      const cashSalesTodayRow = await db.prepare(`
        SELECT 
          COALESCE(SUM(total), 0) as sales_today,
          COALESCE(SUM(
            CASE 
              WHEN LOWER(COALESCE(payment_method, 'cash')) = 'cash' THEN total 
              WHEN LOWER(payment_method) = 'mixte' THEN COALESCE(cash_amount, 0) 
              ELSE 0 
            END
          ), 0) as cash_sales_today
        FROM sales
        WHERE ${TZ_DATE} = ${TZ_TODAY}
      `).get() as any;

      const custPaymentsTodayRow = await db.prepare(`
        SELECT COALESCE(SUM(amount), 0) as total
        FROM payments
        WHERE ${TZ_DATE} = ${TZ_TODAY}
          AND LOWER(COALESCE(payment_method, 'cash')) = 'cash'
      `).get() as any;

      // Only real cash supplier payments (exclude returns, manual debt adjustments, and check adjustments)
      const suppPaymentsTodayRow = await db.prepare(`
        SELECT COALESCE(SUM(amount), 0) as total
        FROM supplier_history
        WHERE ${TZ_DATE} = ${TZ_TODAY}
          AND type = 'PAYMENT'
          AND LOWER(COALESCE(payment_method, 'cash')) = 'cash'
          AND COALESCE(description, '') NOT ILIKE 'Returned to Supplier:%'
          AND COALESCE(description, '') NOT ILIKE 'Manual Debt Adjustment%'
          AND COALESCE(description, '') NOT ILIKE 'Ajustement Chèque%'
          AND COALESCE(description, '') NOT ILIKE 'Product deleted%'
      `).get() as any;

      const allReturnsTodayRow = await db.prepare(`
        SELECT
          COALESCE(SUM(total_refund), 0) as total_all,
          COALESCE(SUM(CASE WHEN LOWER(COALESCE(action, 'debt')) != 'debt' THEN total_refund ELSE 0 END), 0) as total_cash
        FROM customer_returns
        WHERE ${TZ_DATE} = ${TZ_TODAY}
      `).get() as any;

      const salesToday = round2(Number(cashSalesTodayRow?.sales_today || 0) - Number(allReturnsTodayRow?.total_all || 0));
      const cashSalesToday = round2(Number(cashSalesTodayRow?.cash_sales_today || 0));
      const customerPaymentsToday = round2(Number(custPaymentsTodayRow?.total || 0));
      const supplierPaymentsToday = round2(Number(suppPaymentsTodayRow?.total || 0));
      const cashReturnsToday = round2(Number(allReturnsTodayRow?.total_cash || 0));
      const netCashToday = round2(cashSalesToday + customerPaymentsToday - supplierPaymentsToday - cashReturnsToday);

      const dailyCashFlow = {
        salesToday,
        cashSalesToday,
        customerPaymentsToday,
        supplierPaymentsToday,
        cashReturnsToday,
        netCashToday
      };

      // Last 30 days sales & profit trend (deducting daily customer returns!)
      const last30DaysData = await db.prepare(`
        SELECT TO_CHAR(${TZ_SALE_DATE}, 'YYYY-MM-DD') as date, 
               COALESCE(SUM(s.total), 0) as amount,
               COALESCE(SUM(s.discount), 0) as discount
        FROM sales s
        WHERE ${TZ_SALE_DATE} >= ${TZ_TODAY} - INTERVAL '29 days'
        GROUP BY 1
        ORDER BY 1 ASC
      `).all() as any[];

      const last30DaysProfitData = await db.prepare(`
        SELECT TO_CHAR(${TZ_SALE_DATE}, 'YYYY-MM-DD') as date,
               COALESCE(SUM((si.price - COALESCE(si.cost_price, p.cost_price, si.price)) * si.qty), 0) as gross_profit
        FROM sale_items si
        JOIN sales s ON si.sale_id = s.id
        LEFT JOIN products p ON si.product_id = p.id
        WHERE ${TZ_SALE_DATE} >= ${TZ_TODAY} - INTERVAL '29 days'
        GROUP BY 1
      `).all() as any[];

      const last30DaysReturnsData = await db.prepare(`
        SELECT TO_CHAR(${TZ_DATE}, 'YYYY-MM-DD') as date,
               COALESCE(SUM(total_refund), 0) as total_refund,
               COALESCE(SUM(profit_loss), 0) as profit_loss
        FROM customer_returns
        WHERE ${TZ_DATE} >= ${TZ_TODAY} - INTERVAL '29 days'
        GROUP BY 1
      `).all() as any[];

      // Build Casablanca calendar date labels matching SQL TO_CHAR
      const casablancaFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Casablanca' });
      const last30Days: any[] = [];
      for (let i = 29; i >= 0; i--) {
        const d = new Date(Date.now() - i * 86400000);
        const dateStr = casablancaFormatter.format(d); // YYYY-MM-DD in Africa/Casablanca
        const [, mm, dd] = dateStr.split('-');
        const found = last30DaysData.find((row) => row.date === dateStr);
        const foundProf = last30DaysProfitData.find((row) => row.date === dateStr);
        const foundRet = last30DaysReturnsData.find((row) => row.date === dateStr);
        const grossProf = Number(foundProf?.gross_profit || 0);
        const disc = Number(found?.discount || 0);
        const retAmt = Number(foundRet?.total_refund || 0);
        const retProf = Number(foundRet?.profit_loss || 0);
        last30Days.push({
          date: `${parseInt(dd, 10)}/${parseInt(mm, 10)}`,
          amount: round2(Number(found?.amount || 0) - retAmt),
          profit: round2(grossProf - disc - retProf)
        });
      }

      const last7Days = last30Days.slice(-7);

      // Previous 7 days & previous 30 days totals (net of returns)
      const prev7DaysRow = await db.prepare(`
        SELECT
          COALESCE((SELECT SUM(total) FROM sales WHERE ${TZ_DATE} >= ${TZ_TODAY} - INTERVAL '13 days' AND ${TZ_DATE} < ${TZ_TODAY} - INTERVAL '6 days'), 0)
          - COALESCE((SELECT SUM(total_refund) FROM customer_returns WHERE ${TZ_DATE} >= ${TZ_TODAY} - INTERVAL '13 days' AND ${TZ_DATE} < ${TZ_TODAY} - INTERVAL '6 days'), 0) as total
      `).get() as any;
      const prev7DaysTotal = round2(Number(prev7DaysRow?.total || 0));

      const prev30DaysRow = await db.prepare(`
        SELECT
          COALESCE((SELECT SUM(total) FROM sales WHERE ${TZ_DATE} >= ${TZ_TODAY} - INTERVAL '59 days' AND ${TZ_DATE} < ${TZ_TODAY} - INTERVAL '29 days'), 0)
          - COALESCE((SELECT SUM(total_refund) FROM customer_returns WHERE ${TZ_DATE} >= ${TZ_TODAY} - INTERVAL '59 days' AND ${TZ_DATE} < ${TZ_TODAY} - INTERVAL '29 days'), 0) as total
      `).get() as any;
      const prev30DaysTotal = round2(Number(prev30DaysRow?.total || 0));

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
        WHERE ${TZ_SALE_DATE} >= ${TZ_TODAY} - INTERVAL '6 days'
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
        WHERE ${TZ_SALE_DATE} >= ${TZ_TODAY} - INTERVAL '29 days'
        GROUP BY p.id, p.name
        ORDER BY qty DESC
        LIMIT 5
      `).all();

      // Dormant Stock (No sales in last 90 days — fixed HAVING condition & excludes archived products!)
      const dormantStockList = await db.prepare(`
        SELECT p.id, p.name, p.qty, p.cost_price, ROUND((p.qty * p.cost_price)::numeric, 2) as total_value
        FROM products p
        LEFT JOIN sale_items si ON p.id = si.product_id 
        LEFT JOIN sales s ON si.sale_id = s.id AND ${TZ_SALE_DATE} >= ${TZ_TODAY} - INTERVAL '90 days'
        WHERE p.qty > 0 AND COALESCE(p.is_archived, FALSE) = FALSE
        GROUP BY p.id, p.name, p.qty, p.cost_price
        HAVING COALESCE(SUM(CASE WHEN s.id IS NOT NULL THEN si.qty ELSE 0 END), 0) = 0
        ORDER BY total_value DESC
        LIMIT 5
      `).all();

      // Global Payment Methods Breakdown — Accurate mixte splitting, excludes bounced checks (no double-counting!), deducts cash returns
      const salesBreakRow = await db.prepare(`
        SELECT
          COALESCE(SUM(CASE
            WHEN LOWER(COALESCE(payment_method, 'cash')) = 'cash' THEN total
            WHEN LOWER(payment_method) = 'mixte' THEN COALESCE(cash_amount, 0)
            ELSE 0
          END), 0) as cash_sales,
          COALESCE(SUM(CASE
            WHEN LOWER(payment_method) = 'card' THEN total
            ELSE 0
          END), 0) as card_sales,
          COALESCE(SUM(CASE
            WHEN LOWER(payment_method) = 'check' AND UPPER(COALESCE(check_status, 'PENDING')) NOT IN ('REJECTED', 'BOUNCED')
              THEN COALESCE(check_amount, total)
            WHEN LOWER(payment_method) = 'mixte' AND UPPER(COALESCE(check_status, 'PENDING')) NOT IN ('REJECTED', 'BOUNCED')
              THEN COALESCE(check_amount, 0)
            ELSE 0
          END), 0) as check_sales
        FROM sales
      `).get() as any;

      const paymentsBreakRow = await db.prepare(`
        SELECT
          COALESCE(SUM(CASE WHEN LOWER(COALESCE(payment_method, 'cash')) = 'cash' THEN amount ELSE 0 END), 0) as cash_pay,
          COALESCE(SUM(CASE WHEN LOWER(payment_method) = 'card' THEN amount ELSE 0 END), 0) as card_pay,
          COALESCE(SUM(CASE
            WHEN LOWER(payment_method) = 'check' AND UPPER(COALESCE(check_status, 'PENDING')) NOT IN ('REJECTED', 'BOUNCED')
              THEN amount
            ELSE 0
          END), 0) as check_pay
        FROM payments
      `).get() as any;

      const totalCashReturnsRow = await db.prepare(`
        SELECT COALESCE(SUM(total_refund), 0) as total
        FROM customer_returns
        WHERE LOWER(COALESCE(action, 'debt')) != 'debt'
      `).get() as any;

      const pmCash = round2(Math.max(0, Number(salesBreakRow?.cash_sales || 0) + Number(paymentsBreakRow?.cash_pay || 0) - Number(totalCashReturnsRow?.total || 0)));
      const pmCard = round2(Number(salesBreakRow?.card_sales || 0) + Number(paymentsBreakRow?.card_pay || 0));
      const pmCheck = round2(Number(salesBreakRow?.check_sales || 0) + Number(paymentsBreakRow?.check_pay || 0));
      const pmDebt = outstandingDebt;
      const paymentMethodsBreakdown = {
        cash: pmCash,
        card: pmCard,
        check: pmCheck,
        debt: pmDebt,
        total: round2(pmCash + pmCard + pmCheck + pmDebt)
      };

      const emptyBreakdown = { cash: 0, debt: 0, check: 0, card: 0, remise: 0, total: 0 };

      res.json(toCamel({
        totalSales,
        transactions,
        totalStock,
        inventoryValue: canSeeInventory ? inventoryValue : 0,
        expectedProfit: canSeeProfits ? expectedProfit : 0,
        activeSuppliers,
        outstandingDebt,
        supplierDebt: canSeeSupplierDebt ? supplierDebt : 0,
        dailyProfit: canSeeProfits ? dailyProfit : 0,
        weeklyProfit: canSeeProfits ? weeklyProfit : 0,
        monthlyProfit: canSeeProfits ? monthlyProfit : 0,
        yearlyProfit: canSeeProfits ? yearlyProfit : 0,
        totalRealizedProfit: canSeeProfits ? totalRealizedProfit : 0,
        dailyCashFlow,
        dailyProfitBreakdown: canSeeProfits ? dailyProfitBreakdown : emptyBreakdown,
        weeklyProfitBreakdown: canSeeProfits ? weeklyProfitBreakdown : emptyBreakdown,
        monthlyProfitBreakdown: canSeeProfits ? monthlyProfitBreakdown : emptyBreakdown,
        yearlyProfitBreakdown: canSeeProfits ? yearlyProfitBreakdown : emptyBreakdown,
        paymentMethodsBreakdown,
        last7Days: canSeeProfits ? last7Days : last7Days.map((d) => ({ ...d, profit: 0 })),
        last30Days: canSeeProfits ? last30Days : last30Days.map((d) => ({ ...d, profit: 0 })),
        topProductsList,
        topProducts7Days,
        topProducts30Days,
        dormantStockList: canSeeInventory ? dormantStockList : [],
        prev7DaysTotal,
        prev30DaysTotal,
        totalDamagesLoss: canSeeInventory ? totalDamagesLoss : 0,
        damagesCount,
        damagesTotalQty
      }));
    } catch (err: any) {
      console.error("Stats API error:", err);
      res.status(500).json({ status: "error", message: safeErrorMessage(err) });
    }
  });

  // --- Financial Reports Archive (Monthly & Yearly Archiving System) ---
  const getCasablancaNow = () => {
    const formatted = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Casablanca' }).format(new Date());
    const [yStr, mStr, dStr] = formatted.split('-');
    return {
      year: parseInt(yStr, 10),
      month: parseInt(mStr, 10),
      day: parseInt(dStr, 10),
      dateStr: formatted
    };
  };

  const getPeriodDateBounds = (periodType: 'monthly' | 'yearly', year: number, month?: number | null) => {
    if (periodType === 'monthly') {
      const m = Number(month);
      const startDate = `${year}-${String(m).padStart(2, '0')}-01`;
      const endDate = m === 12
        ? `${year + 1}-01-01`
        : `${year}-${String(m + 1).padStart(2, '0')}-01`;
      return { startDate, endDate, periodKey: `${year}-${String(m).padStart(2, '0')}`, id: `monthly-${year}-${String(m).padStart(2, '0')}` };
    }
    return {
      startDate: `${year}-01-01`,
      endDate: `${year + 1}-01-01`,
      periodKey: `${year}`,
      id: `yearly-${year}`
    };
  };

  const computePeriodReport = async (periodType: 'monthly' | 'yearly', year: number, month?: number | null, status: 'final' | 'live' = 'final') => {
    const { startDate, endDate, periodKey, id } = getPeriodDateBounds(periodType, year, month);
    const TZ_SALE_DATE = "(s.date AT TIME ZONE 'UTC' AT TIME ZONE 'Africa/Casablanca')::date";
    const TZ_DATE = "(date AT TIME ZONE 'UTC' AT TIME ZONE 'Africa/Casablanca')::date";
    const TZ_TS = "(timestamp AT TIME ZONE 'UTC' AT TIME ZONE 'Africa/Casablanca')::date";

    // 1. Fetch all sales in period with gross profit from sale_items
    const salesRows = await db.prepare(`
      SELECT
        LOWER(COALESCE(s.payment_method, 'cash')) as payment_method,
        COALESCE(s.check_status, 'PENDING') as check_status,
        COALESCE(s.total, 0) as total,
        COALESCE(s.discount, 0) as discount,
        COALESCE(s.cash_amount, 0) as cash_amount,
        COALESCE(s.check_amount, 0) as check_amount,
        COALESCE(s.debt_amount, 0) as debt_amount,
        COALESCE((
          SELECT SUM((si.price - COALESCE(si.cost_price, p.cost_price, si.price)) * si.qty)
          FROM sale_items si
          LEFT JOIN products p ON si.product_id = p.id
          WHERE si.sale_id = s.id
        ), 0) as gross_profit
      FROM sales s
      WHERE ${TZ_SALE_DATE} >= ?::date AND ${TZ_SALE_DATE} < ?::date
    `).all(startDate, endDate) as any[];

    let grossSales = 0;
    let totalDiscount = 0;
    let cashSales = 0;
    let cardSales = 0;
    let checkSales = 0;
    let debtSales = 0;
    const profitBreakdown = { cash: 0, debt: 0, check: 0, card: 0, remise: 0, total: 0 };

    for (const row of salesRows) {
      const method = row.payment_method || 'cash';
      const tot = Number(row.total || 0);
      const disc = Number(row.discount || 0);
      const netSaleProfit = Number(row.gross_profit || 0) - disc;
      const checkSt = String(row.check_status || 'PENDING').toUpperCase();

      grossSales += tot;
      totalDiscount += disc;
      profitBreakdown.remise += disc;

      if (method === 'mixte') {
        const cAmt = Math.max(0, Number(row.cash_amount || 0));
        const chkAmt = Math.max(0, Number(row.check_amount || 0));
        const dAmt = Math.max(0, Number(row.debt_amount || 0));
        cashSales += cAmt;
        if (checkSt !== 'REJECTED' && checkSt !== 'BOUNCED') checkSales += chkAmt;
        debtSales += dAmt;

        const denom = cAmt + chkAmt + dAmt;
        if (denom > 0) {
          profitBreakdown.cash += netSaleProfit * (cAmt / denom);
          if (checkSt === 'CASHED') profitBreakdown.cash += netSaleProfit * (chkAmt / denom);
          else profitBreakdown.check += netSaleProfit * (chkAmt / denom);
          profitBreakdown.debt += netSaleProfit * (dAmt / denom);
        } else {
          profitBreakdown.cash += netSaleProfit;
        }
      } else if (method === 'check') {
        const chkAmt = row.check_amount !== null && row.check_amount !== undefined && Number(row.check_amount) > 0
          ? Number(row.check_amount)
          : tot;
        const dAmt = Math.max(0, tot - chkAmt);
        if (checkSt !== 'REJECTED' && checkSt !== 'BOUNCED') checkSales += chkAmt;
        debtSales += dAmt;

        if (tot > 0 && dAmt > 0.005) {
          const chkRatio = chkAmt / tot;
          const debtRatio = dAmt / tot;
          if (checkSt === 'CASHED') profitBreakdown.cash += netSaleProfit * chkRatio;
          else profitBreakdown.check += netSaleProfit * chkRatio;
          profitBreakdown.debt += netSaleProfit * debtRatio;
        } else if (checkSt === 'CASHED') {
          profitBreakdown.cash += netSaleProfit;
        } else {
          profitBreakdown.check += netSaleProfit;
        }
      } else if (method === 'debt') {
        debtSales += tot;
        profitBreakdown.debt += netSaleProfit;
      } else if (method === 'card') {
        cardSales += tot;
        profitBreakdown.card += netSaleProfit;
      } else {
        cashSales += tot;
        profitBreakdown.cash += netSaleProfit;
      }
    }

    // 2. Customer returns in period
    const returnsRows = await db.prepare(`
      SELECT
        CASE WHEN LOWER(COALESCE(action, 'debt')) = 'debt' THEN 'debt' ELSE 'cash' END as method,
        COUNT(*) as count,
        COALESCE(SUM(total_refund), 0) as total_refund,
        COALESCE(SUM(profit_loss), 0) as profit_loss
      FROM customer_returns
      WHERE ${TZ_DATE} >= ?::date AND ${TZ_DATE} < ?::date
      GROUP BY 1
    `).all(startDate, endDate) as any[];

    let totalReturns = 0;
    let cashReturns = 0;
    let returnsCount = 0;
    for (const r of returnsRows) {
      const ref = Number(r.total_refund || 0);
      const pLoss = Number(r.profit_loss || 0);
      totalReturns += ref;
      returnsCount += parseInt(String(r.count || 0), 10);
      if (r.method === 'debt') {
        profitBreakdown.debt -= pLoss;
      } else {
        cashReturns += ref;
        profitBreakdown.cash -= pLoss;
      }
    }

    profitBreakdown.cash = round2(profitBreakdown.cash);
    profitBreakdown.debt = round2(profitBreakdown.debt);
    profitBreakdown.check = round2(profitBreakdown.check);
    profitBreakdown.card = round2(profitBreakdown.card);
    profitBreakdown.remise = round2(profitBreakdown.remise);
    profitBreakdown.total = round2(profitBreakdown.cash + profitBreakdown.debt + profitBreakdown.check + profitBreakdown.card);

    grossSales = round2(grossSales);
    totalReturns = round2(totalReturns);
    totalDiscount = round2(totalDiscount);
    const totalRevenue = round2(grossSales - totalReturns);
    const transactionsCount = salesRows.length;
    const netProfit = profitBreakdown.total;
    const profitMargin = totalRevenue > 0 ? round2((netProfit / totalRevenue) * 100) : 0;
    const avgBasket = transactionsCount > 0 ? round2(totalRevenue / transactionsCount) : 0;

    // 3. Customer payments & Supplier payments in period
    const custPayRow = await db.prepare(`
      SELECT
        COALESCE(SUM(amount), 0) as total_all,
        COALESCE(SUM(CASE WHEN LOWER(COALESCE(payment_method, 'cash')) = 'cash' THEN amount ELSE 0 END), 0) as total_cash
      FROM payments
      WHERE ${TZ_DATE} >= ?::date AND ${TZ_DATE} < ?::date
    `).get(startDate, endDate) as any;

    const suppPayRow = await db.prepare(`
      SELECT COALESCE(SUM(amount), 0) as total_cash
      FROM supplier_history
      WHERE ${TZ_DATE} >= ?::date AND ${TZ_DATE} < ?::date
        AND type = 'PAYMENT'
        AND LOWER(COALESCE(payment_method, 'cash')) = 'cash'
        AND COALESCE(description, '') NOT ILIKE 'Returned to Supplier:%'
        AND COALESCE(description, '') NOT ILIKE 'Manual Debt Adjustment%'
        AND COALESCE(description, '') NOT ILIKE 'Ajustement Chèque%'
        AND COALESCE(description, '') NOT ILIKE 'Product deleted%'
    `).get(startDate, endDate) as any;

    const customerPayments = round2(Number(custPayRow?.total_all || 0));
    const cashCustomerPayments = round2(Number(custPayRow?.total_cash || 0));
    const supplierPayments = round2(Number(suppPayRow?.total_cash || 0));
    const netCashFlow = round2(cashSales + cashCustomerPayments - supplierPayments - cashReturns);

    // 4. Damages in period
    const damagesRow = await db.prepare(`
      SELECT
        COALESCE(SUM(quantity * COALESCE(cost_price, 0)), 0) as total_loss,
        COUNT(*) as count
      FROM stock_movements
      WHERE type = 'out'
        AND reason LIKE '[DAMAGE]%'
        AND ${TZ_TS} >= ?::date AND ${TZ_TS} < ?::date
    `).get(startDate, endDate) as any;

    const damagesLoss = round2(Number(damagesRow?.total_loss || 0));
    const damagesCount = parseInt(String(damagesRow?.count || 0), 10);

    // 5. Top 10 selling products in period
    const topProducts = (await db.prepare(`
      SELECT
        COALESCE(si.product_id, si.name) as id,
        COALESCE(MAX(p.name), MAX(si.name)) as name,
        SUM(si.qty) as qty,
        ROUND(CAST(COALESCE(SUM(si.qty * si.price), 0) AS numeric), 2) as total_revenue,
        ROUND(CAST(COALESCE(SUM((si.price - COALESCE(si.cost_price, p.cost_price, si.price)) * si.qty), 0) AS numeric), 2) as profit
      FROM sale_items si
      JOIN sales s ON si.sale_id = s.id
      LEFT JOIN products p ON si.product_id = p.id
      WHERE ${TZ_SALE_DATE} >= ?::date AND ${TZ_SALE_DATE} < ?::date
      GROUP BY COALESCE(si.product_id, si.name)
      ORDER BY total_revenue DESC
      LIMIT 10
    `).all(startDate, endDate) as any[]).map((r) => ({
      id: r.id,
      name: r.name,
      qty: round3(Number(r.qty || 0)),
      totalRevenue: round2(Number(r.total_revenue || 0)),
      profit: round2(Number(r.profit || 0))
    }));

    // 6. Top 5 customers in period
    const topCustomers = (await db.prepare(`
      SELECT
        s.customer_id as id,
        COALESCE(MAX(c.name), MAX(s.customer_name), 'Client') as name,
        COUNT(*) as transactions_count,
        ROUND(CAST(COALESCE(SUM(s.total), 0) AS numeric), 2) as total_spent
      FROM sales s
      LEFT JOIN customers c ON s.customer_id = c.id
      WHERE s.customer_id IS NOT NULL
        AND ${TZ_SALE_DATE} >= ?::date AND ${TZ_SALE_DATE} < ?::date
      GROUP BY s.customer_id
      ORDER BY total_spent DESC
      LIMIT 5
    `).all(startDate, endDate) as any[]).map((r) => ({
      id: r.id,
      name: r.name,
      transactionsCount: parseInt(String(r.transactions_count || 0), 10),
      totalSpent: round2(Number(r.total_spent || 0))
    }));

    // 7. Monthly breakdown (for yearly reports only)
    let monthlyBreakdown: any[] | null = null;
    if (periodType === 'yearly') {
      const mSales = await db.prepare(`
        SELECT
          EXTRACT(MONTH FROM ${TZ_SALE_DATE})::int as m,
          COUNT(*) as tx_count,
          COALESCE(SUM(s.total), 0) as gross_sales,
          COALESCE(SUM(s.discount), 0) as discount
        FROM sales s
        WHERE ${TZ_SALE_DATE} >= ?::date AND ${TZ_SALE_DATE} < ?::date
        GROUP BY 1
      `).all(startDate, endDate) as any[];

      const mProfit = await db.prepare(`
        SELECT
          EXTRACT(MONTH FROM ${TZ_SALE_DATE})::int as m,
          COALESCE(SUM((si.price - COALESCE(si.cost_price, p.cost_price, si.price)) * si.qty), 0) as gross_profit
        FROM sale_items si
        JOIN sales s ON si.sale_id = s.id
        LEFT JOIN products p ON si.product_id = p.id
        WHERE ${TZ_SALE_DATE} >= ?::date AND ${TZ_SALE_DATE} < ?::date
        GROUP BY 1
      `).all(startDate, endDate) as any[];

      const mReturns = await db.prepare(`
        SELECT
          EXTRACT(MONTH FROM ${TZ_DATE})::int as m,
          COALESCE(SUM(total_refund), 0) as total_refund,
          COALESCE(SUM(profit_loss), 0) as profit_loss
        FROM customer_returns
        WHERE ${TZ_DATE} >= ?::date AND ${TZ_DATE} < ?::date
        GROUP BY 1
      `).all(startDate, endDate) as any[];

      const mDamages = await db.prepare(`
        SELECT
          EXTRACT(MONTH FROM ${TZ_TS})::int as m,
          COALESCE(SUM(quantity * COALESCE(cost_price, 0)), 0) as loss
        FROM stock_movements
        WHERE type = 'out' AND reason LIKE '[DAMAGE]%'
          AND ${TZ_TS} >= ?::date AND ${TZ_TS} < ?::date
        GROUP BY 1
      `).all(startDate, endDate) as any[];

      monthlyBreakdown = [];
      for (let m = 1; m <= 12; m++) {
        const sRow = mSales.find((r) => Number(r.m) === m);
        const pRow = mProfit.find((r) => Number(r.m) === m);
        const rRow = mReturns.find((r) => Number(r.m) === m);
        const dRow = mDamages.find((r) => Number(r.m) === m);
        const gs = Number(sRow?.gross_sales || 0);
        const ret = Number(rRow?.total_refund || 0);
        const rev = round2(gs - ret);
        const prof = round2(Number(pRow?.gross_profit || 0) - Number(sRow?.discount || 0) - Number(rRow?.profit_loss || 0));
        monthlyBreakdown.push({
          month: m,
          revenue: rev,
          profit: prof,
          transactions: parseInt(String(sRow?.tx_count || 0), 10),
          returns: round2(ret),
          damages: round2(Number(dRow?.loss || 0))
        });
      }
    }

    return {
      id,
      periodType,
      year,
      month: periodType === 'monthly' ? Number(month) : null,
      periodKey,
      status,
      totalRevenue,
      grossSales,
      totalReturns,
      totalDiscount,
      netProfit,
      profitMargin,
      transactionsCount,
      returnsCount,
      avgBasket,
      cashSales: round2(cashSales),
      cardSales: round2(cardSales),
      checkSales: round2(checkSales),
      debtSales: round2(debtSales),
      customerPayments,
      supplierPayments,
      damagesLoss,
      damagesCount,
      netCashFlow,
      profitBreakdown,
      topProducts,
      topCustomers,
      monthlyBreakdown,
      notes: '',
      generatedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
  };

  const saveArchivedReport = async (report: any) => {
    await db.prepare(`
      INSERT INTO financial_reports_archive (
        id, period_type, year, month, period_key, status,
        total_revenue, gross_sales, total_returns, total_discount, net_profit, profit_margin,
        transactions_count, returns_count, avg_basket,
        cash_sales, card_sales, check_sales, debt_sales,
        customer_payments, supplier_payments, damages_loss, damages_count, net_cash_flow,
        profit_breakdown, top_products, top_customers, monthly_breakdown,
        generated_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
      )
      ON CONFLICT (period_key) DO UPDATE SET
        status = EXCLUDED.status,
        total_revenue = EXCLUDED.total_revenue,
        gross_sales = EXCLUDED.gross_sales,
        total_returns = EXCLUDED.total_returns,
        total_discount = EXCLUDED.total_discount,
        net_profit = EXCLUDED.net_profit,
        profit_margin = EXCLUDED.profit_margin,
        transactions_count = EXCLUDED.transactions_count,
        returns_count = EXCLUDED.returns_count,
        avg_basket = EXCLUDED.avg_basket,
        cash_sales = EXCLUDED.cash_sales,
        card_sales = EXCLUDED.card_sales,
        check_sales = EXCLUDED.check_sales,
        debt_sales = EXCLUDED.debt_sales,
        customer_payments = EXCLUDED.customer_payments,
        supplier_payments = EXCLUDED.supplier_payments,
        damages_loss = EXCLUDED.damages_loss,
        damages_count = EXCLUDED.damages_count,
        net_cash_flow = EXCLUDED.net_cash_flow,
        profit_breakdown = EXCLUDED.profit_breakdown,
        top_products = EXCLUDED.top_products,
        top_customers = EXCLUDED.top_customers,
        monthly_breakdown = EXCLUDED.monthly_breakdown,
        updated_at = CURRENT_TIMESTAMP
    `).run(
      report.id, report.periodType, report.year, report.month, report.periodKey, report.status,
      report.totalRevenue, report.grossSales, report.totalReturns, report.totalDiscount, report.netProfit, report.profitMargin,
      report.transactionsCount, report.returnsCount, report.avgBasket,
      report.cashSales, report.cardSales, report.checkSales, report.debtSales,
      report.customerPayments, report.supplierPayments, report.damagesLoss, report.damagesCount, report.netCashFlow,
      JSON.stringify(report.profitBreakdown || {}),
      JSON.stringify(report.topProducts || []),
      JSON.stringify(report.topCustomers || []),
      report.monthlyBreakdown ? JSON.stringify(report.monthlyBreakdown) : null
    );
  };

  const syncMissingArchivedReports = async () => {
    const now = getCasablancaNow();
    const earliestRow = await db.prepare(`
      SELECT TO_CHAR(MIN(first_date), 'YYYY-MM-DD') as min_date FROM (
        SELECT MIN((date AT TIME ZONE 'UTC' AT TIME ZONE 'Africa/Casablanca')::date) as first_date FROM sales
        UNION ALL
        SELECT MIN((date AT TIME ZONE 'UTC' AT TIME ZONE 'Africa/Casablanca')::date) as first_date FROM customer_returns
        UNION ALL
        SELECT MIN((date AT TIME ZONE 'UTC' AT TIME ZONE 'Africa/Casablanca')::date) as first_date FROM payments
      ) t WHERE first_date IS NOT NULL
    `).get() as any;

    if (!earliestRow?.min_date) return;

    const minDateStr = String(earliestRow.min_date).slice(0, 10);
    const [minYStr, minMStr] = minDateStr.split('-');
    const minYear = parseInt(minYStr, 10);
    const minMonth = parseInt(minMStr, 10);
    if (isNaN(minYear) || isNaN(minMonth)) return;

    const existingRows = await db.prepare(`SELECT period_key FROM financial_reports_archive WHERE status = 'final'`).all() as any[];
    const existingKeys = new Set(existingRows.map((r) => r.period_key));

    // Archive all completed months strictly before current month
    let y = minYear;
    let m = minMonth;
    while (y < now.year || (y === now.year && m < now.month)) {
      const key = `${y}-${String(m).padStart(2, '0')}`;
      if (!existingKeys.has(key)) {
        const rep = await computePeriodReport('monthly', y, m, 'final');
        await saveArchivedReport(rep);
        existingKeys.add(key);
      }
      m++;
      if (m > 12) {
        m = 1;
        y++;
      }
    }

    // Archive all completed years strictly before current year
    for (let yr = minYear; yr < now.year; yr++) {
      const key = `${yr}`;
      if (!existingKeys.has(key)) {
        const rep = await computePeriodReport('yearly', yr, null, 'final');
        await saveArchivedReport(rep);
        existingKeys.add(key);
      }
    }
  };

  const formatArchiveRow = (row: any, canSeeProfits: boolean) => {
    const parseJson = (val: any, fallback: any) => {
      if (val === null || val === undefined) return fallback;
      if (typeof val !== 'string') return val;
      try { return JSON.parse(val); } catch { return fallback; }
    };
    const emptyPB = { cash: 0, debt: 0, check: 0, card: 0, remise: 0, total: 0 };
    const pb = parseJson(row.profit_breakdown ?? row.profitBreakdown, emptyPB);
    const topProducts = parseJson(row.top_products ?? row.topProducts, []);
    const topCustomers = parseJson(row.top_customers ?? row.topCustomers, []);
    const monthlyBreakdown = parseJson(row.monthly_breakdown ?? row.monthlyBreakdown, null);

    return {
      id: row.id,
      periodType: row.period_type ?? row.periodType,
      year: Number(row.year),
      month: row.month !== null && row.month !== undefined ? Number(row.month) : null,
      periodKey: row.period_key ?? row.periodKey,
      status: row.status || 'final',
      totalRevenue: round2(Number(row.total_revenue ?? row.totalRevenue ?? 0)),
      grossSales: round2(Number(row.gross_sales ?? row.grossSales ?? 0)),
      totalReturns: round2(Number(row.total_returns ?? row.totalReturns ?? 0)),
      totalDiscount: round2(Number(row.total_discount ?? row.totalDiscount ?? 0)),
      netProfit: canSeeProfits ? round2(Number(row.net_profit ?? row.netProfit ?? 0)) : 0,
      profitMargin: canSeeProfits ? round2(Number(row.profit_margin ?? row.profitMargin ?? 0)) : 0,
      transactionsCount: parseInt(String(row.transactions_count ?? row.transactionsCount ?? 0), 10),
      returnsCount: parseInt(String(row.returns_count ?? row.returnsCount ?? 0), 10),
      avgBasket: round2(Number(row.avg_basket ?? row.avgBasket ?? 0)),
      cashSales: round2(Number(row.cash_sales ?? row.cashSales ?? 0)),
      cardSales: round2(Number(row.card_sales ?? row.cardSales ?? 0)),
      checkSales: round2(Number(row.check_sales ?? row.checkSales ?? 0)),
      debtSales: round2(Number(row.debt_sales ?? row.debtSales ?? 0)),
      customerPayments: round2(Number(row.customer_payments ?? row.customerPayments ?? 0)),
      supplierPayments: round2(Number(row.supplier_payments ?? row.supplierPayments ?? 0)),
      damagesLoss: round2(Number(row.damages_loss ?? row.damagesLoss ?? 0)),
      damagesCount: parseInt(String(row.damages_count ?? row.damagesCount ?? 0), 10),
      netCashFlow: round2(Number(row.net_cash_flow ?? row.netCashFlow ?? 0)),
      profitBreakdown: canSeeProfits ? pb : emptyPB,
      topProducts: Array.isArray(topProducts)
        ? topProducts.map((p: any) => ({ ...p, profit: canSeeProfits ? p.profit : 0 }))
        : [],
      topCustomers: Array.isArray(topCustomers) ? topCustomers : [],
      monthlyBreakdown: Array.isArray(monthlyBreakdown)
        ? monthlyBreakdown.map((m: any) => ({ ...m, profit: canSeeProfits ? m.profit : 0 }))
        : null,
      notes: row.notes || '',
      generatedAt: row.generated_at ?? row.generatedAt,
      updatedAt: row.updated_at ?? row.updatedAt
    };
  };

  app.get("/api/reports/archive", authMiddleware, requirePermission('financials', 'financialsSales', 'financialsProfits'), async (req, res) => {
    try {
      const canSeeProfits = hasPermission(req, 'profits') || hasPermission(req, 'financialsProfits');
      await syncMissingArchivedReports();

      const now = getCasablancaNow();
      const rows = await db.prepare(`
        SELECT * FROM financial_reports_archive
        ORDER BY year DESC, COALESCE(month, 0) DESC
      `).all() as any[];

      const archivedMonthly = rows
        .filter((r) => r.period_type === 'monthly' && r.status === 'final')
        .map((r) => formatArchiveRow(r, canSeeProfits));

      const archivedYearly = rows
        .filter((r) => r.period_type === 'yearly' && r.status === 'final')
        .map((r) => formatArchiveRow(r, canSeeProfits));

      // Compute live previews for current in-progress month and year (preserving any saved notes)
      const rawCurrentMonth = await computePeriodReport('monthly', now.year, now.month, 'live');
      const rawCurrentYear = await computePeriodReport('yearly', now.year, null, 'live');
      const liveMonthRow = rows.find((r) => r.period_key === rawCurrentMonth.periodKey);
      const liveYearRow = rows.find((r) => r.period_key === rawCurrentYear.periodKey);
      if (liveMonthRow?.notes) rawCurrentMonth.notes = liveMonthRow.notes;
      if (liveYearRow?.notes) rawCurrentYear.notes = liveYearRow.notes;

      const currentMonth = formatArchiveRow(rawCurrentMonth, canSeeProfits);
      const currentYear = formatArchiveRow(rawCurrentYear, canSeeProfits);

      const yearSet = new Set<number>([now.year]);
      archivedMonthly.forEach((r) => yearSet.add(r.year));
      archivedYearly.forEach((r) => yearSet.add(r.year));
      const availableYears = Array.from(yearSet).sort((a, b) => b - a);

      res.json({
        now,
        availableYears,
        currentMonth,
        currentYear,
        archivedMonthly,
        archivedYearly
      });
    } catch (err: any) {
      console.error("Archive Reports API error:", err);
      res.status(500).json({ status: "error", message: safeErrorMessage(err) });
    }
  });

  app.post("/api/reports/archive/generate", authMiddleware, requirePermission('financials', 'financialsSales', 'financialsProfits'), async (req, res) => {
    try {
      const canSeeProfits = hasPermission(req, 'profits') || hasPermission(req, 'financialsProfits');
      const { periodType, year, month } = req.body || {};

      if (periodType !== 'monthly' && periodType !== 'yearly') {
        return res.status(400).json({ status: "error", message: "periodType doit être 'monthly' ou 'yearly'" });
      }
      const yr = parseInt(String(year), 10);
      if (isNaN(yr) || yr < 2000 || yr > 2100) {
        return res.status(400).json({ status: "error", message: "Année invalide" });
      }
      let mo: number | null = null;
      if (periodType === 'monthly') {
        mo = parseInt(String(month), 10);
        if (isNaN(mo) || mo < 1 || mo > 12) {
          return res.status(400).json({ status: "error", message: "Mois invalide (1-12)" });
        }
      }

      const now = getCasablancaNow();
      const isCompleted = periodType === 'yearly'
        ? yr < now.year
        : (yr < now.year || (yr === now.year && (mo as number) < now.month));

      const report = await computePeriodReport(periodType, yr, mo, isCompleted ? 'final' : 'live');
      await saveArchivedReport(report);

      const saved = await db.prepare('SELECT * FROM financial_reports_archive WHERE period_key = ?').get(report.periodKey);
      logActivity(req, 'SYSTEM', 'archive_report', `Rapport ${periodType === 'yearly' ? 'annuel' : 'mensuel'} archivé/actualisé : ${report.periodKey}`);

      res.json({ status: "success", report: formatArchiveRow(saved || report, canSeeProfits) });
    } catch (err: any) {
      console.error("Generate Archive Report API error:", err);
      res.status(500).json({ status: "error", message: safeErrorMessage(err) });
    }
  });

  app.put("/api/reports/archive/:id/notes", authMiddleware, requirePermission('financials', 'financialsSales', 'financialsProfits'), async (req, res) => {
    try {
      const { id } = req.params;
      const notes = typeof req.body?.notes === 'string' ? req.body.notes.slice(0, 2000) : '';
      let existing = await db.prepare('SELECT id FROM financial_reports_archive WHERE id = ?').get(id);
      if (!existing) {
        const mMatch = /^monthly-(\d{4})-(\d{2})$/.exec(id);
        const yMatch = /^yearly-(\d{4})$/.exec(id);
        if (mMatch) {
          const parsedMonth = parseInt(mMatch[2], 10);
          if (parsedMonth < 1 || parsedMonth > 12) {
            return res.status(400).json({ status: "error", message: "Mois invalide dans l'identifiant du rapport (01-12)." });
          }
          const rep = await computePeriodReport('monthly', parseInt(mMatch[1], 10), parsedMonth, 'live');
          await saveArchivedReport(rep);
          existing = { id };
        } else if (yMatch) {
          const rep = await computePeriodReport('yearly', parseInt(yMatch[1], 10), null, 'live');
          await saveArchivedReport(rep);
          existing = { id };
        }
      }
      if (!existing) {
        return res.status(404).json({ status: "error", message: "Rapport archivé introuvable" });
      }
      await db.prepare('UPDATE financial_reports_archive SET notes = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(notes, id);
      res.json({ status: "success", id, notes });
    } catch (err: any) {
      console.error("Update Archive Notes error:", err);
      res.status(500).json({ status: "error", message: safeErrorMessage(err) });
    }
  });

  // --- Server-Side AI Sales Prediction API (keeps GEMINI_API_KEY strictly on server) ---
  app.post("/api/ai/predict", authMiddleware, requirePermission('financials'), async (req, res) => {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return res.status(503).json({ status: "error", message: "GEMINI_API_KEY is not configured on the server." });
    }
    try {
      const currency = String(req.body?.currency || 'DH').slice(0, 20);
      const settingsRow = await db.prepare('SELECT shop_name FROM settings WHERE id = ?').get('main') as any;
      const storeName = String(settingsRow?.shop_name || 'AGRI BOUTABSSIL').slice(0, 120);

      const products = await db.prepare('SELECT name, qty, price, cost_price FROM products WHERE COALESCE(is_archived, FALSE) = FALSE LIMIT 200').all() as any[];
      const recentSales = await db.prepare('SELECT total, date FROM sales ORDER BY date DESC LIMIT 100').all() as any[];

      const ai = new GoogleGenAI({ apiKey });
      const prompt = [
        `You are an expert sales analyst for the store.`,
        `Store metadata (JSON): ${JSON.stringify({ storeName, currency })}`,
        `Inventory summary (JSON): ${JSON.stringify(products.map(p => ({ name: p.name, stock: p.qty, price: p.price, cost: p.cost_price })))}`,
        `Recent sales (JSON): ${JSON.stringify(recentSales)}`,
        `Predict next month's total sales value, a confidence score (0-1), and 3 concise actionable business recommendations.`
      ].join('\n');

      const response = await ai.models.generateContent({
        model: "gemini-2.5-flash",
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        config: {
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              nextMonthTotal: { type: Type.NUMBER },
              confidence: { type: Type.NUMBER },
              recommendations: { type: Type.ARRAY, items: { type: Type.STRING } }
            },
            required: ["nextMonthTotal", "confidence", "recommendations"]
          }
        }
      });

      if (!response.text) {
        return res.status(502).json({ status: "error", message: "Empty AI response" });
      }
      res.json(JSON.parse(response.text));
    } catch (error: any) {
      console.error("AI Prediction error:", error);
      res.status(500).json({ status: "error", message: safeErrorMessage(error, "Erreur lors de la prédiction IA") });
    }
  });

  // --- Communications API (Preserved) ---
  const commLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30,
    message: { status: "error", message: "Too many communication requests, please try again later." }
  });

  app.post("/api/send-email", authMiddleware, commLimiter, requirePermission('customers', 'supplierDebt', 'financials'), async (req, res) => {
    const { to, subject, body, filename, fileBase64 } = req.body || {};
    if (!to || typeof to !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to.trim())) {
      return res.status(400).json({ status: "error", message: "Adresse email destinataire invalide." });
    }
    const user = process.env.SMTP_USER;
    const pass = process.env.SMTP_PASS;
    if (!user || !pass) return res.status(500).json({ status: "error", message: "SMTP credentials not configured." });

    try {
      const transporter = nodemailer.createTransport({ service: 'gmail', auth: { user, pass } });
      const safeFilename = typeof filename === 'string' ? path.basename(filename).slice(0, 120) : undefined;
      const mailOptions = {
        from: user,
        to: to.trim(),
        subject: String(subject || '').slice(0, 200),
        text: String(body || '').slice(0, 20000),
        attachments: safeFilename && typeof fileBase64 === 'string' ? [{ filename: safeFilename, content: fileBase64, encoding: 'base64' }] : []
      };
      await transporter.sendMail(mailOptions);
      res.json({ status: "success" });
    } catch (error: any) {
      res.status(500).json({ status: "error", message: safeErrorMessage(error) });
    }
  });

  app.post("/api/send-whatsapp", authMiddleware, commLimiter, requirePermission('customers', 'supplierDebt', 'financials'), async (req, res) => {
    const { to, body, mediaUrl } = req.body || {};
    if (!to || typeof to !== 'string' || !/^\+?[0-9]{8,16}$/.test(to.trim())) {
      return res.status(400).json({ status: "error", message: "Numéro WhatsApp invalide." });
    }
    if (mediaUrl) {
      let validMediaUrl = false;
      if (typeof mediaUrl === 'string') {
        try {
          const parsed = new URL(mediaUrl);
          const host = parsed.hostname.toLowerCase();
          validMediaUrl = parsed.protocol === 'https:' && host !== 'localhost' && host !== '127.0.0.1' && !host.endsWith('.local') && !/^10\.|^192\.168\.|^169\.254\./.test(host);
        } catch {}
      }
      if (!validMediaUrl) {
        return res.status(400).json({ status: "error", message: "mediaUrl doit être une URL HTTPS publique valide." });
      }
    }
    const sid = process.env.TWILIO_ACCOUNT_SID;
    const token = process.env.TWILIO_AUTH_TOKEN;
    const from = process.env.TWILIO_WHATSAPP_NUMBER;
    if (!sid || !token || !from) return res.status(500).json({ status: "error", message: "Twilio credentials not configured." });

    try {
      const client = twilio(sid, token);
      await client.messages.create({ from, to: `whatsapp:${to.trim()}`, body: String(body || '').slice(0, 4000), mediaUrl: mediaUrl ? [mediaUrl] : undefined });
      res.json({ status: "success" });
    } catch (error: any) {
      res.status(500).json({ status: "error", message: safeErrorMessage(error) });
    }
  });

  app.get("/api/activity", authMiddleware, async (req, res) => {
    try {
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
        const query = `SELECT * FROM activity_log ${whereClause} ORDER BY timestamp DESC LIMIT 100`;
        const logs = await db.prepare(query).all(...params);
        return res.json(toCamel(logs));
      }
      
      const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
      const limit = Math.min(200, Math.max(1, parseInt(req.query.limit as string, 10) || 50));
      
      const countQuery = `SELECT COUNT(*) as count FROM activity_log ${whereClause}`;
      const dataQuery = `SELECT * FROM activity_log ${whereClause} ORDER BY timestamp DESC LIMIT ? OFFSET ?`;
      const dataParams = [...params, limit, (page - 1) * limit];
 
      const total = parseInt(String(((await db.prepare(countQuery).get(...params)) as any)?.count || 0), 10);
      const logs = await db.prepare(dataQuery).all(...dataParams);
      res.json({ data: toCamel(logs), total, page, limit });
    } catch (e: any) {
      res.status(500).json({ status: "error", message: safeErrorMessage(e) });
    }
  });

  // --- Public Seasonal Theme Endpoint (for Login screen branding) ---
  app.get("/api/theme/public", async (req, res) => {
    try {
      const s = await db.prepare('SELECT shop_name, seasonal_theme, seasonal_effects, seasonal_invoice_greeting FROM settings WHERE id = ?').get('main') as any;
      res.json({
        shopName: s?.shop_name || 'AGRI BOUTABSSIL',
        seasonalTheme: s?.seasonal_theme || 'auto',
        seasonalEffects: s?.seasonal_effects !== false,
        seasonalInvoiceGreeting: s?.seasonal_invoice_greeting !== false
      });
    } catch {
      res.json({
        shopName: 'AGRI BOUTABSSIL',
        seasonalTheme: 'auto',
        seasonalEffects: true,
        seasonalInvoiceGreeting: true
      });
    }
  });

  // --- Settings API ---
  app.get("/api/settings", authMiddleware, async (req, res) => {
    try {
      const settings = await db.prepare('SELECT * FROM settings WHERE id = ?').get('main');
      res.json(toCamel(settings || {}));
    } catch (error: any) {
      res.status(500).json({ status: "error", message: safeErrorMessage(error) });
    }
  });

  app.post("/api/settings", authMiddleware, requireAdmin, validate(schemas.settingsSchema), async (req, res) => {
    const { shopName, shopAddress, shopPhone, autoBackup, seasonalTheme, seasonalEffects, seasonalInvoiceGreeting } = req.body;
    try {
      const existing = await db.prepare('SELECT * FROM settings WHERE id = ?').get('main') as any;
      const nextShopName = shopName !== undefined ? shopName : (existing?.shop_name || 'Mon Magasin');
      const nextShopAddress = shopAddress !== undefined ? shopAddress : (existing?.shop_address || '');
      const nextShopPhone = shopPhone !== undefined ? shopPhone : (existing?.shop_phone || '');
      const nextAutoBackup = autoBackup !== undefined ? Boolean(autoBackup) : (existing?.auto_backup !== false);
      const nextSeasonalTheme = seasonalTheme !== undefined ? seasonalTheme : (existing?.seasonal_theme || 'auto');
      const nextSeasonalEffects = seasonalEffects !== undefined ? Boolean(seasonalEffects) : (existing?.seasonal_effects !== false);
      const nextSeasonalInvoiceGreeting = seasonalInvoiceGreeting !== undefined ? Boolean(seasonalInvoiceGreeting) : (existing?.seasonal_invoice_greeting !== false);

      await db.prepare(`
        UPDATE settings 
        SET shop_name = ?, shop_address = ?, shop_phone = ?, auto_backup = ?,
            seasonal_theme = ?, seasonal_effects = ?, seasonal_invoice_greeting = ?,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(
        nextShopName, nextShopAddress, nextShopPhone, nextAutoBackup,
        nextSeasonalTheme, nextSeasonalEffects, nextSeasonalInvoiceGreeting,
        'main'
      );
      
      logActivity(req, 'SETTINGS', 'update', `Paramètres mis à jour : ${nextShopName} (Thème: ${nextSeasonalTheme}, Auto-backup: ${nextAutoBackup ? 'ON' : 'OFF'})`);
      res.json({ status: "success" });
    } catch (error: any) {
      res.status(500).json({ status: "error", message: safeErrorMessage(error) });
    }
  });

  // --- Backup & Recovery API (with OAuth CSRF state protection) ---
  app.get("/api/auth/google/url", authMiddleware, requireAdmin, async (req, res) => {
    try {
      const oauth2Client = new google.auth.OAuth2(
        process.env.GOOGLE_CLIENT_ID,
        process.env.GOOGLE_CLIENT_SECRET,
        `${getPrimaryAppUrl()}/api/auth/google/callback`
      );

      // Generate single-use cryptographic state token bound to this admin (10 min TTL)
      const now = Date.now();
      for (const [k, v] of pendingOAuthStates.entries()) {
        if (v.expiresAt < now) pendingOAuthStates.delete(k);
      }
      const stateToken = crypto.randomBytes(32).toString('hex');
      pendingOAuthStates.set(stateToken, {
        userId: (req as any).user?.userId || 'admin',
        expiresAt: now + 10 * 60 * 1000
      });

      const url = oauth2Client.generateAuthUrl({
        access_type: 'offline',
        scope: [
          'https://www.googleapis.com/auth/drive.file',
          'profile',
          'email'
        ],
        prompt: 'consent',
        state: stateToken
      });
      res.json({ url });
    } catch (e: any) {
      res.status(500).json({ status: "error", message: safeErrorMessage(e) });
    }
  });

  app.get("/api/auth/google/callback", async (req, res) => {
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';

    if (!code || !state) {
      return res.status(400).type('text/plain').send("Invalid OAuth callback parameters.");
    }

    const stateEntry = pendingOAuthStates.get(state);
    pendingOAuthStates.delete(state); // Single-use consumption
    if (!stateEntry || stateEntry.expiresAt < Date.now()) {
      return res.status(403).type('text/plain').send("Invalid or expired OAuth state token. Please restart Google Drive linking from Settings.");
    }

    try {
      const oauth2Client = new google.auth.OAuth2(
        process.env.GOOGLE_CLIENT_ID,
        process.env.GOOGLE_CLIENT_SECRET,
        `${getPrimaryAppUrl()}/api/auth/google/callback`
      );

      const { tokens } = await oauth2Client.getToken(code);
      
      // Store encrypted tokens in DB inside a transaction
      await db.transaction(async () => {
        await db.prepare('DELETE FROM google_auth WHERE id = ?').run('main');
        await db.prepare('INSERT INTO google_auth (id, tokens) VALUES (?, ?)').run('main', encryptToken(JSON.stringify(tokens)));
      });

      const primaryUrl = getPrimaryAppUrl();
      const targetOrigin = primaryUrl ? JSON.stringify(primaryUrl) : 'window.location.origin';
      res.send(`
        <html>
          <body style="font-family: sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; background: #f0f4f8;">
            <div style="background: white; padding: 2rem; border-radius: 1rem; box-shadow: 0 4px 6px -1px rgb(0 0 0 / 0.1);">
              <h2 style="color: #10b981;">Connexion Réussie !</h2>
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
      console.error("Google OAuth callback error:", e);
      res.status(500).type('text/plain').send("Google authentication failed. Please try again.");
    }
  });

  app.get("/api/backup/drive/status", authMiddleware, requireAdmin, async (req, res) => {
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
        `${getPrimaryAppUrl()}/api/auth/google/callback`
      );
      oauth2Client.setCredentials(tokens);

      oauth2Client.on('tokens', async (newTokens) => {
        try {
          const auth = (await db.prepare('SELECT tokens FROM google_auth WHERE id = ?').get('main')) as any;
          if (auth) {
            const currentTokens = JSON.parse(decryptToken(auth.tokens));
            const merged = { ...currentTokens, ...newTokens };
            await db.prepare('UPDATE google_auth SET tokens = ? WHERE id = ?').run(encryptToken(JSON.stringify(merged)), 'main');
          }
        } catch (tokenErr) {
          console.error("Failed to persist refreshed Google Drive tokens:", tokenErr);
        }
      });

      const drive = google.drive({ version: 'v3', auth: oauth2Client });

      const data: any = {};
      for (const table of FULL_BACKUP_TABLES) {
        if (table === 'users') {
          data[table] = await db.prepare(`SELECT id, username, role, email, permissions, session_version, updated_at, created_at FROM users`).all();
        } else {
          data[table] = await db.prepare(`SELECT * FROM ${table}`).all();
        }
      }
      const backupContent = JSON.stringify({ data, version: "2.0", timestamp: new Date().toISOString() }, null, 2);

      const fileName = `POS_Backup_${new Date().toISOString().replace(/[:.]/g, '-')}.json`;

      const fileMetadata = {
        name: fileName,
        parents: [],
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
      logActivity(req, 'SYSTEM', 'backup', `Base de données sauvegardée sur Google Drive : ${fileName}`);
      res.json({ status: "success", fileId: response.data.id });
    } catch (e: any) {
      console.error("Drive upload failed:", e);
      if (e.message && e.message.includes('invalid_grant')) {
        await db.prepare('DELETE FROM google_auth WHERE id = ?').run('main');
        return res.status(401).json({ status: "error", message: "invalid_grant: Session expired. Please reconnect to Google Drive." });
      }
      res.status(500).json({ status: "error", message: safeErrorMessage(e) });
    }
  });

  app.get("/api/backup/export", authMiddleware, requireAdmin, async (req, res) => {
    try {
      const data: any = {};
      for (const table of FULL_BACKUP_TABLES) {
        if (table === 'users') {
          data[table] = await db.prepare('SELECT id, username, role, email, permissions, session_version, updated_at, created_at FROM users').all();
        } else {
          data[table] = await db.prepare(`SELECT * FROM ${table}`).all();
        }
      }
      res.json({ status: "success", version: "2.0", data, timestamp: new Date().toISOString() });
    } catch (e: any) {
      res.status(500).json({ status: "error", message: safeErrorMessage(e) });
    }
  });

  // 50MB parser runs ONLY after authMiddleware + requireAdmin (prevents pre-auth OOM DoS!)
  app.post("/api/backup/import", authMiddleware, requireAdmin, express.json({ limit: '50mb' }), async (req, res) => {
    const rawBody = req.body;
    const data = rawBody?.data || rawBody;
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return res.status(400).json({ status: "error", message: "Fichier de sauvegarde invalide (aucune donnée)." });
    }

    // Delete order (children first) — includes product_lots, customer_returns, draft_sales
    const tables = [
      'sale_items',
      'product_lots',
      'customer_returns',
      'stock_movements',
      'customer_history',
      'supplier_history',
      'payments',
      'draft_sales',
      'sales',
      'products',
      'categories',
      'customers',
      'suppliers',
      'activity_log',
      'users',
      'settings',
      'financial_reports_archive'
    ];

    // Strict guard: verify the backup actually contains valid table arrays with data before touching the DB!
    const recognizedTables = tables.filter((t) => Array.isArray(data[t]));
    const totalRows = recognizedTables.reduce((sum, t) => sum + (data[t]?.length || 0), 0);
    if (recognizedTables.length === 0 || totalRows === 0) {
      return res.status(400).json({
        status: "error",
        message: "Sauvegarde vide ou format non reconnu. Restauration annulée pour protéger la base de données."
      });
    }

    const safeColumnRegex = /^[a-zA-Z0-9_]+$/;
    const hasUsersWithPasswords = Array.isArray(data.users) && data.users.length > 0 && data.users.every((u: any) => Boolean(u?.password));

    try {
      await db.transaction(async () => {
        for (const table of tables) {
          // Preserve existing user accounts & passwords if the imported backup omitted passwords
          if (table === 'users' && !hasUsersWithPasswords) continue;
          await db.prepare(`DELETE FROM ${table}`).run();
        }

        const insertOrder = [...tables].reverse();
        for (const table of insertOrder) {
          if (table === 'users' && !hasUsersWithPasswords) continue;
          const rows = data[table];
          if (!Array.isArray(rows) || rows.length === 0) continue;

          // Fetch actual table columns from DB as strict allowlist
          const colInfo = await db.prepare(
            "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ?"
          ).all(table) as any[];
          const validCols = new Set(colInfo.map((c: any) => c.column_name));

          // Compute union of keys across all rows so sparse rows never drop columns
          const keySet = new Set<string>();
          for (const row of rows) {
            if (row && typeof row === 'object') {
              for (const k of Object.keys(row)) {
                if (safeColumnRegex.test(k) && validCols.has(k)) keySet.add(k);
              }
            }
          }
          const columns = Array.from(keySet);
          if (columns.length === 0) continue;
          const quotedColumns = columns.map((col) => `"${col}"`).join(',');
          const placeholders = columns.map(() => '?').join(',');
          const stmt = db.prepare(`INSERT INTO ${table} (${quotedColumns}) VALUES (${placeholders})`);

          for (const row of rows) {
            const values = columns.map((col) => (row && row[col] !== undefined ? row[col] : null));
            await stmt.run(...values);
          }
        }
      });

      // Re-sync sequences cleanly without re-running full startup DDL
      await resyncSequences();
      logActivity(req, 'SYSTEM', 'import', 'Base de données restaurée à partir d\'une sauvegarde');
      res.json({ status: "success", message: "Backup restored successfully" });
    } catch (e: any) {
      console.error("Backup import failed (rolled back cleanly):", e);
      res.status(500).json({ status: "error", message: safeErrorMessage(e, "Erreur lors de la restauration (aucune donnée modifiée)") });
    }
  });

  // Fallback for API routes
  app.all("/api/*", (req, res) => {
    console.log(`404 API: ${req.method} ${req.url}`);
    res.status(404).json({ status: "error", message: `API route not found: ${req.method} ${req.url}` });
  });

  // --- Vite Middleware / Static Serving ---
  if (!isProduction) {
    const { createServer: createViteServer } = await import("vite");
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
    if (res.headersSent) return next(err);
    res.status(err?.statusCode || 500).json({ status: "error", message: safeErrorMessage(err, "Internal Server Error") });
  });

  // Start listening ONLY after all security middleware and routes are mounted
  const server = app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server listening on port ${PORT}`);
  });

  // Graceful shutdown for Render/Docker deploys and sleep cycles
  let shuttingDown = false;
  const gracefulShutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}. Closing HTTP server gracefully...`);
    server.close(() => {
      console.log("HTTP server closed cleanly.");
      process.exit(0);
    });
    setTimeout(() => {
      process.exit(0);
    }, 5000).unref();
  };
  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));

  try {
    console.log("Initializing DB...");
    await initDb();
    dbReady = true;
    console.log("PostgreSQL Database initialized.");
    syncMissingArchivedReports().catch((err) => console.error("Initial archive sync error:", err));
  } catch (dbError) {
    console.error("CRITICAL: Database initialization failed:", dbError);
  }
}

startServer().catch(err => {
  console.error("Critical server startup failure:", err);
  process.exit(1);
});
