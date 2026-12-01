import { AppError } from "./crm.js";
import { all, one, run, statement } from "./rules.js";

const cookieName = "__Host-crm_session";
const sessionSeconds = 12 * 60 * 60;
const loginWindow = 15 * 60_000;
const encoder = new TextEncoder();
const hex = bytes => Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
const bytes = value => Uint8Array.from(value.match(/../g), pair => parseInt(pair, 16));
const digest = async value => hex(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
const normalizeEmail = value => String(value ?? "").trim().toLowerCase();
const safeAccount = ({email, role, enabled, updated_at}) => ({email, role, enabled, updated_at});
const passwordValid = value => typeof value === "string" && value.length >= 8 && value.length <= 256;

export async function passwordHash(password, pepper, salt = crypto.getRandomValues(new Uint8Array(16))) {
  const macKey = await crypto.subtle.importKey("raw", encoder.encode(pepper), {name: "HMAC", hash: "SHA-256"}, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", macKey, encoder.encode(password));
  const key = await crypto.subtle.importKey("raw", mac, "PBKDF2", false, ["deriveBits"]);
  const hash = await crypto.subtle.deriveBits({name: "PBKDF2", iterations: 100_000, hash: "SHA-256", salt}, key, 256);
  return hex(salt) + "." + hex(hash);
}

async function matchesPassword(password, pepper, hash) {
  if (!/^[a-f0-9]{32}\.[a-f0-9]{64}$/.test(hash || "")) return false;
  const candidate = await passwordHash(password, pepper, bytes(hash.slice(0, 32)));
  let difference = 0;
  for (let i = 33; i < hash.length; i++) difference |= candidate.charCodeAt(i) ^ hash.charCodeAt(i);
  return difference === 0;
}

function sessionToken(request) {
  const match = request.headers.get("Cookie")?.match(/(?:^|;\s*)__Host-crm_session=([a-f0-9]{64})(?:;|$)/);
  return match?.[1] || "";
}

export function sessionCookie(token = "", age = 0) {
  return `${cookieName}=${token}; Path=/; Max-Age=${age}; Secure; HttpOnly; SameSite=Lax`;
}

export function eventStatement(db, action, actor, target, result) {
  return statement(db, "INSERT INTO system_event(created_at,action,actor,target,result) VALUES(?,?,?,?,?)",
    Date.now(), action, actor, target, result);
}

export async function systemEvent(db, action, actor, target, result) {
  try { await eventStatement(db, action, actor, target, result).run(); }
  catch { console.warn("System event could not be saved", action); }
}

export async function sessionAccount(db, request) {
  const token = sessionToken(request);
  if (!token) return null;
  return one(db, `SELECT a.email,a.role FROM app_session s JOIN app_account a USING(email)
    WHERE s.token_hash=? AND s.expires_at>? AND a.enabled=1`, await digest(token), Date.now());
}

export async function login(env, request, {email: inputEmail, password}) {
  const {DB: db, APP_PASSWORD_PEPPER: pepper, APP_ADMIN_PASSWORD_HASH: initialHash} = env;
  const initialEmail = normalizeEmail(env.APP_ADMIN_EMAIL);
  if (!pepper || !initialHash || !initialEmail) throw new AppError("账号服务配置未完成", 503);
  const email = normalizeEmail(inputEmail);
  if (!passwordValid(password) || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new AppError("邮箱或密码错误", 401);
  }
  const now = Date.now();
  const bucket = await digest(request.headers.get("CF-Connecting-IP") || "unavailable");
  const attempts = await one(db, `INSERT INTO login_attempt(bucket,expires_at,attempts) VALUES(?,?,1)
    ON CONFLICT(bucket) DO UPDATE SET attempts=CASE WHEN expires_at<=? THEN 1 ELSE attempts+1 END,
    expires_at=CASE WHEN expires_at<=? THEN excluded.expires_at ELSE expires_at END RETURNING attempts`,
    bucket, now + loginWindow, now, now);
  if (attempts.attempts > 30) throw new AppError("尝试次数过多，请稍后再试", 429);
  let account = await one(db, "SELECT * FROM app_account WHERE email=?", email);
  const valid = await matchesPassword(password, pepper, account?.password_hash || initialHash);
  if (!valid || (account ? !account.enabled : email !== initialEmail)) {
    await systemEvent(db, "login", null, null, "invalid_credentials");
    throw new AppError("邮箱或密码错误", 401);
  }
  if (!account) {
    await run(db, "INSERT OR IGNORE INTO app_account(email,password_hash,role,enabled,updated_at) VALUES(?,?,'admin',1,?)",
      email, initialHash, now);
    account = await one(db, "SELECT * FROM app_account WHERE email=?", email);
    if (!account.enabled || account.password_hash !== initialHash) throw new AppError("请重新登录", 409);
  }
  const token = hex(crypto.getRandomValues(new Uint8Array(32)));
  await db.batch([
    statement(db, "DELETE FROM app_session WHERE expires_at<=?", now),
    statement(db, "DELETE FROM login_attempt WHERE expires_at<=?", now),
    statement(db, `INSERT INTO app_session(token_hash,email,expires_at)
      SELECT ?,email,? FROM app_account WHERE email=? AND enabled=1 AND password_hash=?`,
      await digest(token), now + sessionSeconds * 1000, email, account.password_hash),
    eventStatement(db, "login", email, null, "success"),
  ]);
  if (!await one(db, "SELECT 1 FROM app_session WHERE token_hash=?", await digest(token))) throw new AppError("请重新登录", 409);
  return {user: safeAccount(account), cookie: sessionCookie(token, sessionSeconds)};
}

export async function logout(db, request) {
  const token = sessionToken(request);
  if (token) await run(db, "DELETE FROM app_session WHERE token_hash=?", await digest(token));
}

export function listAccounts(db) {
  return all(db, "SELECT email,role,enabled,updated_at FROM app_account ORDER BY email");
}

export async function saveAccount(env, actor, body) {
  const email = normalizeEmail(body.email);
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new AppError("请填写有效的邮箱");
  const {DB: db, APP_PASSWORD_PEPPER: pepper} = env;
  const prior = await one(db, "SELECT * FROM app_account WHERE email=?", email);
  const role = body.role ?? prior?.role;
  const enabled = body.enabled === undefined ? (prior?.enabled ?? 1) : Number(body.enabled === true);
  if (!["admin", "finance"].includes(role)) throw new AppError("请选择账号角色");
  if (email === normalizeEmail(env.APP_ADMIN_EMAIL) && (!enabled || role !== "admin")) {
    throw new AppError("首位全局管理员须保持启用");
  }
  const changingPassword = body.password !== undefined;
  if ((!prior || changingPassword) && (!pepper || !passwordValid(body.password))) {
    throw new AppError("密码须为 8 至 256 个字符");
  }
  const hash = changingPassword ? await passwordHash(body.password, pepper) : prior.password_hash;
  const updated = {email, role, enabled, updated_at: Date.now()};
  const changes = [
    statement(db, `INSERT INTO app_account(email,password_hash,role,enabled,updated_at) VALUES(?,?,?,?,?)
      ON CONFLICT(email) DO UPDATE SET password_hash=excluded.password_hash,role=excluded.role,enabled=excluded.enabled,updated_at=excluded.updated_at`,
      email, hash, role, enabled, updated.updated_at),
    eventStatement(db, "account_change", actor, email, JSON.stringify({
      before: prior ? {role: prior.role, enabled: Boolean(prior.enabled)} : null,
      after: {role, enabled: Boolean(enabled)}, password_changed: changingPassword,
    })),
  ];
  if (!enabled || changingPassword) changes.push(statement(db, "DELETE FROM app_session WHERE email=?", email));
  await db.batch(changes);
  return updated;
}
