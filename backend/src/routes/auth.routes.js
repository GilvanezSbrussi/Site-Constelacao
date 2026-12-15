const express = require('express');
const { rateLimit } = require('express-rate-limit');
const { createAuthenticate } = require('../middleware/auth');
const { createAuthController } = require('../controllers/auth.controller');

function createAuthRouter({ db, config }) {
  const router = express.Router();
  const authenticate = createAuthenticate({ db, jwtSecret: config.jwtSecret });
  const controller = createAuthController({
    db,
    jwtSecret: config.jwtSecret,
    setupToken: config.setupToken,
    appUrl: config.appUrl,
    isProduction: config.isProduction,
  });

  router.post('/setup', rateLimit({ windowMs: 60 * 60 * 1000, limit: 5, message: { error: 'Muitas tentativas de configuracao. Aguarde antes de tentar novamente.' } }), controller.setup);
  router.post('/login', rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, message: { error: 'Muitas tentativas de login. Aguarde 15 minutos ou reinicie o servidor e tente novamente.' } }), controller.login);
  router.post('/forgot-password', rateLimit({ windowMs: 15 * 60 * 1000, limit: 5, message: { error: 'Muitos pedidos de redefinicao. Aguarde alguns minutos e tente novamente.' } }), controller.forgotPassword);
  router.post('/reset-password', rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, message: { error: 'Muitas tentativas. Aguarde alguns minutos e tente novamente.' } }), controller.resetPassword);
  router.get('/me', authenticate, controller.me);

  return router;
}

module.exports = createAuthRouter;
