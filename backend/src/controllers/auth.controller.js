const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('node:crypto');
const { z } = require('zod');

const setupSchema = z.object({
  name: z.string().trim().min(2).max(120),
  email: z.string().trim().email().max(254),
  password: z.string().min(12).max(128),
});

const forgotPasswordSchema = z.object({
  email: z.string().trim().email().max(254),
});

const resetPasswordSchema = z.object({
  token: z.string().trim().regex(/^[A-Za-z0-9_-]{20,200}$/),
  password: z.string().min(12).max(128),
});

const RESET_TOKEN_TTL_MINUTES = 60;
const FORGOT_PASSWORD_MESSAGE = 'Se o e-mail estiver cadastrado, enviaremos as instrucoes para redefinir a senha.';

const hashResetToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

const loginSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(1).max(128),
});

function createToken(userId, jwtSecret) {
  return jwt.sign({}, jwtSecret, { subject: userId, expiresIn: '8h', algorithm: 'HS256' });
}

function safeTokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const left = Buffer.from(provided);
  const right = Buffer.from(expected);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function createAuthController({ db, jwtSecret, setupToken, appUrl = 'http://localhost:3000', isProduction = false, logger = console }) {
  return {
    async setup(request, response) {
      if (!safeTokenEqual(request.get('x-setup-token'), setupToken)) {
        return response.status(403).json({ error: 'Token de configuracao invalido.' });
      }

      const parsed = setupSchema.safeParse(request.body);
      if (!parsed.success) {
        return response.status(400).json({ error: 'Dados invalidos.', details: parsed.error.flatten() });
      }

      const { name, email, password } = parsed.data;
      const passwordHash = await bcrypt.hash(password, 12);
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await client.query('LOCK TABLE users IN EXCLUSIVE MODE');
        const existingUsers = await client.query('SELECT 1 FROM users LIMIT 1');
        if (existingUsers.rowCount > 0) {
          await client.query('ROLLBACK');
          return response.status(409).json({ error: 'A configuracao inicial ja foi concluida.' });
        }

        const created = await client.query(
          'INSERT INTO users (name, email, password_hash) VALUES ($1, LOWER($2), $3) RETURNING id, name, email',
          [name, email, passwordHash],
        );
        await client.query(
          "INSERT INTO user_roles (user_id, role_id) SELECT $1, id FROM roles WHERE code = 'admin'",
          [created.rows[0].id],
        );
        await client.query('COMMIT');

        return response.status(201).json({ user: created.rows[0], accessToken: createToken(created.rows[0].id, jwtSecret) });
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },

    async login(request, response) {
      const parsed = loginSchema.safeParse(request.body);
      if (!parsed.success) {
        return response.status(400).json({ error: 'E-mail ou senha invalidos.' });
      }

      const { email, password } = parsed.data;
      const result = await db.query(
        'SELECT id, name, email, password_hash FROM users WHERE LOWER(email) = LOWER($1) AND active = TRUE',
        [email],
      );
      const user = result.rows[0];
      const passwordMatches = user && await bcrypt.compare(password, user.password_hash);
      if (!passwordMatches) {
        return response.status(401).json({ error: 'E-mail ou senha invalidos.' });
      }

      await db.query('UPDATE users SET last_login_at = NOW(), updated_at = NOW() WHERE id = $1', [user.id]);
      return response.json({
        user: { id: user.id, name: user.name, email: user.email },
        accessToken: createToken(user.id, jwtSecret),
      });
    },

    async forgotPassword(request, response) {
      const parsed = forgotPasswordSchema.safeParse(request.body);
      if (!parsed.success) {
        return response.status(400).json({ error: 'Informe um e-mail valido.' });
      }

      const found = await db.query(
        'SELECT id, name, email FROM users WHERE LOWER(email) = LOWER($1) AND active = TRUE',
        [parsed.data.email],
      );
      const user = found.rows[0];
      // Resposta identica exista ou nao a conta, para nao revelar quais e-mails estao cadastrados.
      if (!user) return response.json({ message: FORGOT_PASSWORD_MESSAGE });

      const recent = await db.query(
        "SELECT 1 FROM password_reset_tokens WHERE user_id = $1 AND created_at > NOW() - INTERVAL '1 minute'",
        [user.id],
      );
      if (recent.rowCount > 0) return response.json({ message: FORGOT_PASSWORD_MESSAGE });

      const token = crypto.randomBytes(32).toString('base64url');
      const link = `${String(appUrl).replace(/\/+$/, '')}/admin/#reset=${token}`;
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await client.query('UPDATE password_reset_tokens SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL', [user.id]);
        await client.query(
          `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at)
           VALUES ($1, $2, NOW() + ($3 * INTERVAL '1 minute'))`,
          [user.id, hashResetToken(token), RESET_TOKEN_TTL_MINUTES],
        );
        const siteName = await client.query("SELECT value FROM site_settings WHERE key = 'site_name'");
        const name = siteName.rows[0]?.value || 'Constelacao Familiar';
        await client.query(
          `INSERT INTO notification_outbox (recipient_type, recipient_email, subject, body)
           VALUES ('customer', $1, $2, $3)`,
          [
            user.email,
            `Redefinicao de senha - ${name}`,
            `Ola, ${user.name}!\n\nRecebemos um pedido para redefinir a senha do painel administrativo de ${name}.\n\n`
              + `Para criar uma nova senha, acesse o link abaixo (valido por ${RESET_TOKEN_TTL_MINUTES} minutos e de uso unico):\n${link}\n\n`
              + 'Se voce nao fez esse pedido, ignore esta mensagem; sua senha continua a mesma.',
          ],
        );
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }

      // Ambiente local sem SMTP: o link fica visivel no terminal do servidor. Nunca em producao.
      if (!isProduction) {
        logger.log(`[redefinicao de senha] Link para ${user.email} (valido por ${RESET_TOKEN_TTL_MINUTES} min): ${link}`);
      }
      return response.json({ message: FORGOT_PASSWORD_MESSAGE });
    },

    async resetPassword(request, response) {
      const parsed = resetPasswordSchema.safeParse(request.body);
      if (!parsed.success) {
        const passwordProblem = parsed.error.issues.some((issue) => issue.path[0] === 'password');
        return response.status(400).json({
          error: passwordProblem ? 'A nova senha precisa ter entre 12 e 128 caracteres.' : 'Link de redefinicao invalido ou expirado.',
        });
      }

      const { token, password } = parsed.data;
      const passwordHash = await bcrypt.hash(password, 12);
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const found = await client.query(
          `SELECT t.id, t.user_id
           FROM password_reset_tokens t
           JOIN users u ON u.id = t.user_id
           WHERE t.token_hash = $1 AND t.used_at IS NULL AND t.expires_at > NOW() AND u.active = TRUE
           FOR UPDATE OF t`,
          [hashResetToken(token)],
        );
        if (found.rowCount === 0) {
          await client.query('ROLLBACK');
          return response.status(400).json({ error: 'Link de redefinicao invalido ou expirado. Solicite um novo.' });
        }

        const { user_id: userId } = found.rows[0];
        await client.query('UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2', [passwordHash, userId]);
        await client.query('UPDATE password_reset_tokens SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL', [userId]);
        await client.query('COMMIT');
        return response.json({ message: 'Senha redefinida. Entre com a nova senha.' });
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },

    me(request, response) {
      return response.json({ user: request.user });
    },
  };
}

module.exports = { createAuthController };
