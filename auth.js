const crypto = require('node:crypto');
const { promisify } = require('node:util');
const jwt = require('jsonwebtoken');

const scrypt = promisify(crypto.scrypt);

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  return `${salt.toString('hex')}:${(await scrypt(password, salt, 64)).toString('hex')}`;
}
async function verifyPassword(password, stored) {
  const [salt, hash] = stored.split(':');
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), await scrypt(password, Buffer.from(salt, 'hex'), 64));
}
const publicUser = (u) => ({ id: u.id, email: u.email, name: u.name, role: u.role });
const sign = (user, secret) => jwt.sign({ sub: user.id }, secret, { algorithm: 'HS256', expiresIn: '7d' });

/** The role is always read from the database, never trusted from the client. */
const requireUser = (db, secret) => async (req, res, next) => {
  const token = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1];
  let claims;
  try { claims = jwt.verify(token, secret, { algorithms: ['HS256'] }); } catch {
    return res.status(401).json({ error: 'Please log in' });
  }
  const user = await db.get('SELECT * FROM users WHERE id=?', [claims.sub]);
  if (!user) return res.status(401).json({ error: 'Please log in' });
  req.user = publicUser(user);
  next();
};
const requireAdmin = (req, res, next) => (req.user.role === 'admin' ? next() : res.status(403).json({ error: 'Admins only' }));

async function seedAdmin(db, config) {
  if (!config.adminEmail || !config.adminPassword) return;
  await db.run(`INSERT INTO users (id,email,name,pass_hash,role,created_at) VALUES (?,?,?,?,'admin',?)
    ON CONFLICT (email) DO UPDATE SET role='admin', pass_hash=excluded.pass_hash`,
    [crypto.randomUUID(), config.adminEmail, 'Admin', await hashPassword(config.adminPassword), Date.now()]);
}
module.exports = { hashPassword, verifyPassword, publicUser, sign, requireUser, requireAdmin, seedAdmin };
