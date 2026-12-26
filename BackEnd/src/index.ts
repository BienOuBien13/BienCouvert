import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import bodyParser from 'body-parser';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { doubleCsrf } from 'csrf-csrf';
import authRoutes from './routes/auth';
import policyRoutes from './routes/policies';
import aiRoutes from './routes/ai';
import masterDataRoutes from './routes/masterdata';
import cgRoutes from './routes/cg';
import contactRoutes from './routes/contact';
import partnerRoutes from './routes/partner';
import sinistreRoutes from './routes/sinistre';
import adminRoutes from './routes/admin';
import connectorsRoutes from './routes/connectors';
import extensionRoutes from './routes/extension';
import inappRoutes from './routes/inapp';
import shareRoutes from './routes/share';
import path from 'path';
import './db';  // Initialisation de la connexion PostgreSQL
import { initTelemetry } from './telemetry';
import { initAuditTable } from './services/auditService';
import { verifySmtpConnection } from './services/emailService';
import { initPasswordResetsTable, initEmailVerificationsTable, initRdvRequestsTable, initPartnerTables, initInsurerConnectionsTable, initExtensionDevicesTable, purgeExpiredTokens } from './services/dbInitService';

// -----------------------------------------------------------------------------
// Point d'entrée principal du serveur backend AssurClair
// Ce fichier configure Express avec les middlewares nécessaires et monte
// les différentes routes de l'API REST.
// Configuration PostgreSQL : connecté à la VM Azure
// -----------------------------------------------------------------------------

// Chargement des variables d'environnement depuis le fichier .env
dotenv.config();

// Initialisation de la télémétrie OTel (avant tout appel Gemini)
initTelemetry();

// -----------------------------------------------------------------------------
// Vérification des variables d'environnement critiques
// Le serveur s'arrête immédiatement si une variable obligatoire est manquante.
// -----------------------------------------------------------------------------
const REQUIRED_ENV = ['JWT_SECRET', 'CSRF_SECRET'];
REQUIRED_ENV.forEach(key => {
  if (!process.env[key]) {
    console.error(`❌ Variable d'environnement obligatoire manquante : ${key}`);
    console.error('   Définissez-la dans le fichier .env ou dans les variables de votre environnement.');
    process.exit(1);
  }
});

const app = express();

// Correction proxy pour express-rate-limit derrière nginx/docker
app.set('trust proxy', 1);

// -----------------------------------------------------------------------------
// Configuration CORS (Cross-Origin Resource Sharing)
// Contrôle quelles origines (domaines) sont autorisées à accéder à l'API.
// 
// Variable d'environnement FRONTEND_ORIGIN :
// - Si définie : seules les origines listées sont autorisées (séparées par des virgules)
//   Exemple : "http://localhost:3000,https://app.assurclair.fr"
// - Si vide ou '*' : toutes les origines sont autorisées (mode développement)
// 
// Note : Les requêtes sans header Origin (ex: curl, Postman) sont autorisées
// en développement pour faciliter les tests en ligne de commande.
// -----------------------------------------------------------------------------

// ===============================================================================
// CONFIGURATION CORS - Phase 2 Security (httpOnly cookies + HTTPS)
// ===============================================================================
// Récupération de la configuration CORS depuis les variables d'environnement
const frontendOrigin = process.env.FRONTEND_ORIGIN || '*';
let corsOptions: any = { origin: '*' };  // Par défaut : toutes origines autorisées

// Si une configuration spécifique est fournie, on configure CORS de manière restrictive
if (frontendOrigin && frontendOrigin !== '*') {
  // Parse la liste d'origines autorisées (séparées par des virgules)
  const allowed = frontendOrigin.split(',').map(s => s.trim()).filter(Boolean);
  
  // Hôtes autorisés (dérivés de FRONTEND_ORIGIN) + variantes www.
  const allowedHosts = new Set(
    allowed.map((o: string) => {
      try { return new URL(o).hostname; } catch { return o; }
    })
  );

  // Origine autorisée si : dans la liste exacte, variante www. d'un hôte
  // autorisé, sous-domaine de biencouvert.fr, ou déploiement front Vercel.
  // (Correctif 25/12/2026 : FRONTEND_ORIGIN ne contenait que l'apex
  // https://biencouvert.fr ; le front tourne sur https://www.biencouvert.fr,
  // dont toutes les requêtes étaient rejetées par CORS -> 500 HTML.)
  const isAllowedOrigin = (origin: string): boolean => {
    if (allowed.includes(origin)) return true;
    let host = '';
    try { host = new URL(origin).hostname; } catch { return false; }
    for (const h of allowedHosts) {
      if (host === h || host === `www.${h}`) return true;
    }
    if (host === 'biencouvert.fr' || host.endsWith('.biencouvert.fr')) return true;
    if (host === 'biencouvert-front.vercel.app') return true;
    return false;
  };

  corsOptions = {
    origin: (origin: any, callback: any) => {
      // Cas 1 : Requête sans origin (curl, Postman, etc.) -> autorisé en dev
      if (!origin) return callback(null, true);

      // Cas 2 : Origin autorisée (liste, www., sous-domaine, front Vercel)
      if (isAllowedOrigin(origin)) return callback(null, true);

      // Cas 3 : Origin non autorisée -> rejet
      return callback(new Error('Not allowed by CORS'), false);
    },
    credentials: true,  // 🔒 Autorise les cookies httpOnly cross-origin
    // Headers explicites : le preflight doit autoriser X-CSRF-Token
    // (le front l'envoie sur ses requêtes mutantes).
    allowedHeaders: ['Content-Type', 'Authorization', 'X-CSRF-Token'],
    optionsSuccessStatus: 204
  };
} else {
  // Mode développement : tout autorisé avec credentials
  corsOptions = { origin: '*', credentials: true };
}

// -----------------------------------------------------------------------------
// Sécurité des headers HTTP avec Helmet.js
// Protège contre les vulnérabilités web courantes (XSS, clickjacking, etc.)
// -----------------------------------------------------------------------------
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      scriptSrc: ["'self'"],
      imgSrc: ["'self'", "data:", "https:"],
      connectSrc: ["'self'"],
      fontSrc: ["'self'"],
      objectSrc: ["'none'"],
      mediaSrc: ["'self'"],
      frameSrc: ["'none'"]
    }
  },
  hsts: {
    maxAge: 31536000,           // 1 an
    includeSubDomains: true,
    preload: true
  },
  frameguard: { action: 'deny' }, // Anti-clickjacking
  noSniff: true,                   // Anti-MIME sniffing
  xssFilter: true                  // Protection XSS basique
}));

// 🔒 Cookie parser pour lire les cookies httpOnly
app.use(cookieParser());

// -----------------------------------------------------------------------------
// Protection CSRF (Cross-Site Request Forgery)
// Génère et valide des tokens CSRF pour protéger contre les attaques CSRF
// -----------------------------------------------------------------------------
const isProduction = process.env.NODE_ENV === 'production';

const {
  invalidCsrfTokenError, // Erreur si token invalide
  generateCsrfToken, // Fonction pour générer token
  doubleCsrfProtection, // Middleware pour valider token CSRF
} = doubleCsrf({
  // P0 Vercel : aucun secret par défaut ('csrf-secret-change-in-production'
  // était une clé connue de tous). REQUIRED_ENV ci-dessus quitte déjà si
  // CSRF_SECRET manque ; ce garde-fou évite tout démarrage sans secret.
  getSecret: () => {
    const s = process.env.CSRF_SECRET;
    if (!s) throw new Error('CSRF_SECRET manquant — définir la variable d\'environnement CSRF_SECRET');
    return s;
  },
  cookieName: 'x-csrf-token',
  cookieOptions: {
    httpOnly: true,
    sameSite: isProduction ? 'none' : 'lax', // 'none' pour cross-origin avec HTTPS
    secure: isProduction, // HTTPS uniquement en production
    path: '/'
  },
  size: 64,
  ignoredMethods: ['GET', 'HEAD', 'OPTIONS'],
  getSessionIdentifier: (req) => {
    // Utiliser l'adresse IP comme identifiant de session
    return req.ip || req.socket.remoteAddress || 'unknown';
  }
});

// Origines des apps natives Capacitor (non vulnérables au CSRF)
const NATIVE_APP_ORIGINS = ['capacitor://localhost', 'https://localhost'];

/**
 * Middleware CSRF qui bypass la protection pour les apps natives Capacitor.
 * Les apps mobiles natives ne sont pas vulnérables au CSRF :
 * - Elles ne s'exécutent pas dans un contexte de navigation web
 * - L'origine capacitor://localhost / https://localhost ne peut pas être usurpée
 * - L'authentification JWT Bearer assure déjà la sécurité des requêtes
 */
const csrfMiddleware = (req: any, res: any, next: any) => {
  const origin = req.headers.origin || '';
  if (NATIVE_APP_ORIGINS.includes(origin)) return next();
  return doubleCsrfProtection(req, res, next);
};

// Exporter pour utilisation dans les routes
export { csrfMiddleware as csrfProtection };

// -----------------------------------------------------------------------------
// Rate Limiting (Protection contre les attaques par force brute)
// Limite le nombre de requêtes par IP pour prévenir les abus
// -----------------------------------------------------------------------------

// Limiter général pour toutes les routes API
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,  // 15 minutes
  max: 100,                   // Maximum 100 requêtes par IP
  message: 'Trop de requêtes depuis cette adresse IP, veuillez réessayer plus tard.',
  standardHeaders: true,      // Retourne les headers RateLimit-*
  legacyHeaders: false,
  // Exclure les endpoints de polling de statut et les endpoints de profil utilisateur
  skip: (req) =>
    /\/api\/cg\/user\/status\//.test(req.originalUrl) ||
    /\/api\/auth\/me/.test(req.originalUrl) ||
    /\/api\/policies\/central-cg\/[^/]+\/vectorization-status/.test(req.originalUrl) ||
    /\/api\/policies\/central-cg\/[^/]+\/reprocess/.test(req.originalUrl) ||
    /\/api\/masterdata\//.test(req.originalUrl) ||
    /\/api\/csrf-token/.test(req.originalUrl) ||
    (req.method === 'GET' && /\/api\/cg\/central\//.test(req.originalUrl)) ||
    (req.method === 'GET' && /\/api\/admin\/catalogue\/job/.test(req.originalUrl))
});

// Limiter strict pour les routes IA (prévention des coûts API Gemini incontrôlés)
const aiLimiter = rateLimit({
  windowMs: 60 * 1000,  // 1 minute
  max: 10,              // Max 10 requêtes IA par minute par IP
  message: 'Limite d\'analyse IA atteinte, veuillez réessayer dans 1 minute.',
  standardHeaders: true,
  legacyHeaders: false,
});

// Limiter dédié pour masterdata (données de référence, appelées fréquemment)
const masterdataLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 500,                  // 500 req/15min par IP (données statiques)
  message: 'Trop de requêtes masterdata, veuillez réessayer plus tard.',
  standardHeaders: true,
  legacyHeaders: false,
});

// Application des middlewares
app.use(cors(corsOptions));                               // Gestion CORS
app.use(bodyParser.json({ limit: '4mb' }));               // P0 Vercel : requêtes limitées à 4,5 Mo en Hobby
app.use(bodyParser.urlencoded({ limit: '4mb', extended: true }));      // (les uploads base64 ne passent plus — voir routes)
app.use('/api/', apiLimiter);                            // 🔒 Rate limiting général sur toutes les routes API

// -----------------------------------------------------------------------------
// Routes de l'API
// -----------------------------------------------------------------------------

/**
 * Route GET /
 * Endpoint de santé (health check) pour vérifier que le serveur est opérationnel.
 * Utile pour les systèmes de monitoring et les load balancers.
 */
app.get('/', (req, res) => res.json({ ok: true, version: 'back-end-v0.1' }));

/**
 * Route GET /api/csrf-token
 * Génère et retourne un token CSRF pour les requêtes mutantes (POST, PUT, DELETE).
 * Le frontend doit appeler cette route avant toute modification de données.
 */
app.get('/api/csrf-token', (req, res) => {
  // Générer un nouveau token CSRF (la fonction modifie req et res)
  const csrfToken = generateCsrfToken(req, res);
  
  res.json({ 
    csrfToken,
    message: 'Include this token in X-CSRF-Token header for POST/PUT/DELETE requests'
  });
});

// Montage des routes principales de l'API
// 🔒 authLimiter est appliqué directement sur les routes /login et /register (dans auth.ts)
// login, register et forgot-password sont exclus du CSRF : protégés par rate limiting + bcrypt + JWT
// Les autres routes auth (logout, reset-password, etc.) gardent la protection CSRF
const NO_CSRF_AUTH_PATHS = ['/login', '/register', '/forgot-password'];
app.use('/api/auth', (req: any, res: any, next: any) => {
  if (NO_CSRF_AUTH_PATHS.includes(req.path)) return next();  // 🔓 Mobile-friendly : bypass CSRF
  csrfMiddleware(req, res, next);                            // 🔒 CSRF pour les autres routes auth
}, authRoutes);
app.use('/api/policies', csrfMiddleware, policyRoutes);                      // 🔒 Policies avec CSRF
app.use('/api/ai', aiLimiter, csrfMiddleware, aiRoutes);                     // 🔒 AI avec CSRF + rate limit strict
app.use('/api/masterdata', masterdataLimiter, masterDataRoutes);                // 📊 Master Data (lecture seule, pas de CSRF)
app.use('/api/cg', csrfMiddleware, cgRoutes);                                // 📄 Conditions Générales avec CSRF
app.use('/api/contact', csrfMiddleware, contactRoutes);                      // 📧 Prise de RDV avec CSRF
app.use('/api/partner', csrfMiddleware, partnerRoutes);                      // 🤝 Vue partenaire
app.use('/api/sinistre', csrfMiddleware, sinistreRoutes);                    // 🛡️ Assistant Sinistre
app.use('/api/admin', csrfMiddleware, adminRoutes);                          // 🔬 Admin (non-régression, métriques)
// 🔌 Extension navigateur : montée AVANT /api/connectors (sinon la route
// /api/connectors/:code avalerait « extension » comme un code assureur) et
// SANS csrfMiddleware — auth par token d'appareil Bearer, pas de CSRF
// (voir routes/extension.ts). Feature flag CONNECTORS_ENABLED requis.
app.use('/api/connectors/extension', extensionRoutes);
// 📱 Navigateur intégré (POC MAIF) : même raison — montée AVANT
// /api/connectors (sinon « inapp » serait avalé comme un code assureur),
// avec CSRF (appels depuis l'appli web authentifiée par cookie).
// Feature flag CONNECTORS_ENABLED requis (voir routes/inapp.ts).
app.use('/api/connectors/inapp', csrfMiddleware, inappRoutes);
app.use('/api/connectors', csrfMiddleware, connectorsRoutes);
// 📤 Partage automatique mobile (PWA + Android) : dépôt de PDF détenus par
// l'utilisateur, équivalent à l'upload manuel — volontairement hors feature
// flag CONNECTORS_ENABLED (aucun accès à un espace assureur, voir routes/share.ts).
app.use('/api/share', csrfMiddleware, shareRoutes);                // 🔌 Connexion assistée aux espaces assureurs (flag CONNECTORS_ENABLED, défaut OFF)

// Les routes /api/admin/token-stats sont définies dans admin.ts (authMiddleware + adminMiddleware)


// -----------------------------------------------------------------------------

// -----------------------------------------------------------------------------
// Gestionnaire d'erreurs global : jamais de page HTML 500 Express par défaut.
// - Origine CORS refusée -> 403 JSON (au lieu de 500 HTML sans headers CORS)
// - Token CSRF invalide -> 403 JSON (au lieu de 403 HTML)
// - Le reste -> 500 JSON
// -----------------------------------------------------------------------------
app.use((err: any, _req: any, res: any, _next: any) => {
  if (err && err.message === 'Not allowed by CORS') {
    return res.status(403).json({ message: 'Not allowed by CORS' });
  }
  if (err && (err.code === 'EBADCSRFTOKEN' || err.status === 403)) {
    return res.status(403).json({ message: 'Invalid CSRF token' });
  }
  console.error(err);
  return res.status(500).json({ message: 'Server error' });
});

const PORT = parseInt(process.env.PORT || '4000', 10);  // Port configurable via variable d'environnement

// P0 Vercel : en mode serverless (VERCEL=1, défini automatiquement par Vercel),
// l'app est exportée et servie par la fonction BackEnd/api/index.ts : pas de
// listen(), pas de setInterval (l'instance meurt après chaque requête), pas
// d'init au démarrage (les tables existent déjà via les migrations Neon).
// La purge des tokens expirés est déclenchée par le cron Vercel quotidien
// (POST /api/admin/purge-tokens, voir routes/admin.ts).
if (process.env.VERCEL !== '1') {
  // Initialisation de la table d'audit au démarrage (local / VM uniquement)
  initAuditTable().then(async () => {
    // Tables authentification et contact
    await initPasswordResetsTable();
    await initEmailVerificationsTable();
    await initRdvRequestsTable();
    await initPartnerTables();
    await initInsurerConnectionsTable();
    await initExtensionDevicesTable();
    // Vérification connexion SMTP (non bloquante)
    verifySmtpConnection();
    // Purge quotidienne des tokens expirés
    purgeExpiredTokens();
    setInterval(purgeExpiredTokens, 24 * 60 * 60 * 1000);
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`AssurClair backend listening on 0.0.0.0:${PORT}`);
    });
  }).catch(err => {
    console.error('❌ Erreur initialisation:', err);
    process.exit(1);
  });
}

export default app;
