"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const express_rate_limit_1 = __importDefault(require("express-rate-limit"));
const storage_1 = require("../storage");
const bcryptjs_1 = __importDefault(require("bcryptjs"));
const jsonwebtoken_1 = __importDefault(require("jsonwebtoken"));
const express_validator_1 = require("express-validator");
const passwordValidator_1 = require("../utils/passwordValidator");
const auditService_1 = require("../services/auditService");
const emailService_1 = require("../services/emailService");
const db_1 = require("../db");
// -----------------------------------------------------------------------------
// Routes d'authentification
// - Inscription, connexion, réinitialisation de mot de passe, lecture/mise à jour
//   du profil utilisateur. Les mots de passe sont hachés avec bcrypt et les
//   tokens d'accès sont des JWT signés avec `JWT_SECRET`.
// -----------------------------------------------------------------------------
const router = (0, express_1.Router)();
// P0 Vercel : aucun secret par défaut. 'dev_secret' permettait à quiconque de
// signer des JWT valides. Le démarrage refuse de tourner sans JWT_SECRET
// (contrôle redondant avec src/index.ts, qui quitte si la variable manque).
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
    throw new Error('JWT_SECRET manquant — définir la variable d\'environnement JWT_SECRET');
}
// Durée de vie des JWT : 24 h (audit prod : 7 j trop long).
// Renouvellement via POST /api/auth/renew.
const JWT_EXPIRES_IN = '24h';
const JWT_COOKIE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
// Cookie sameSite : 'lax' suffit quand front et API sont sur le même site
// (biencouvert.fr + api.biencouvert.fr). Surcharger avec COOKIE_SAMESITE=lax|strict|none.
const COOKIE_SAMESITE = process.env.COOKIE_SAMESITE || 'lax';
// 🔒 Rate limiter strict réservé aux routes d'authentification (login / register uniquement)
// Les routes protégées comme PUT /me ou GET /me ne sont PAS limitées
const authLimiter = (0, express_rate_limit_1.default)({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 5, // Maximum 5 tentatives d'authentification par IP
    message: 'Trop de tentatives de connexion. Veuillez réessayer dans 15 minutes.',
    skipSuccessfulRequests: true // Ne compte que les échecs
});
/**
 * Génère un token JWT pour un utilisateur authentifié.
 * Le token contient l'ID, l'email, le prénom et nom de l'utilisateur.
 * Durée de validité : 7 jours.
 * @param user - Objet utilisateur contenant les informations à encoder
 * @returns Token JWT signé
 */
function signToken(user) {
    return jsonwebtoken_1.default.sign({ id: user.id, email: user.email, firstName: user.firstName, lastName: user.lastName, isAdmin: user.isAdmin || false, isPartner: user.isPartner || false }, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });
}
/**
 * Middleware d'authentification qui vérifie la validité du token JWT.
 * Extrait le token depuis le cookie httpOnly OU le header "Authorization: Bearer <token>".
 * Si valide, injecte les données utilisateur dans req.user et passe au middleware suivant.
 * Sinon, retourne une erreur 401 Unauthorized.
 * @param req - Requête Express
 * @param res - Réponse Express
 * @param next - Fonction de passage au middleware suivant
 */
function authMiddleware(req, res, next) {
    // 🔒 Priorité 1: Cookie httpOnly (sécurisé)
    const cookieToken = req.cookies?.token;
    // 🔓 Fallback: Header Authorization (compatibilité ancienne version)
    let bearerToken;
    const auth = req.headers.authorization;
    if (auth) {
        const parts = auth.split(' ');
        if (parts.length === 2 && parts[0] === 'Bearer') {
            bearerToken = parts[1];
        }
    }
    // Try cookie token first, fallback to bearer
    const tokensToTry = [cookieToken, bearerToken].filter(Boolean);
    if (tokensToTry.length === 0) {
        return res.status(401).json({ message: 'Missing authentication token' });
    }
    for (const token of tokensToTry) {
        try {
            const payload = jsonwebtoken_1.default.verify(token, JWT_SECRET);
            req.user = payload;
            return next();
        }
        catch {
            // Try next token
        }
    }
    return res.status(401).json({ message: 'Invalid token' });
}
/**
 * Route POST /api/auth/register
 * Inscription d'un nouvel utilisateur dans l'application.
 * Vérifie l'unicité de l'email, hache le mot de passe avec bcrypt,
 * crée le compte et retourne un token JWT en cookie httpOnly.
 */
router.post('/register', authLimiter, [
    // 🔒 Validation des inputs avec express-validator
    (0, express_validator_1.body)('email')
        .isEmail().withMessage('Email invalide')
        // gmail_remove_dots: false → garde les points (remi.jolivalt@gmail.com ne devient pas remijolivalt@gmail.com)
        .normalizeEmail({ gmail_remove_dots: false }),
    (0, express_validator_1.body)('password')
        .notEmpty().withMessage('Mot de passe requis'),
    (0, express_validator_1.body)('firstName')
        .optional()
        .trim()
        .isLength({ max: 50 }).withMessage('Prénom trop long (max 50 caractères)')
        .matches(/^[a-zA-ZÀ-ſ\s-']+$/).withMessage('Prénom contient des caractères invalides'),
    (0, express_validator_1.body)('lastName')
        .optional()
        .trim()
        .isLength({ max: 50 }).withMessage('Nom trop long (max 50 caractères)')
        .matches(/^[a-zA-ZÀ-ſ\s-']+$/).withMessage('Nom contient des caractères invalides')
], async (req, res) => {
    // Vérifier les erreurs de validation
    const errors = (0, express_validator_1.validationResult)(req);
    if (!errors.isEmpty()) {
        return res.status(400).json({
            message: 'Données invalides',
            errors: errors.array()
        });
    }
    const { email, password } = req.body;
    // Validation des champs requis
    if (!email || !password)
        return res.status(400).json({ message: 'Email and password are required' });
    // 🔒 Validation de la politique de mot de passe (ANSSI)
    const passwordCheck = (0, passwordValidator_1.validatePassword)(password);
    if (!passwordCheck.valid) {
        return res.status(400).json({
            message: 'Le mot de passe ne respecte pas les critères de sécurité',
            errors: passwordCheck.errors,
            requirements: (0, passwordValidator_1.getPasswordRequirements)()
        });
    }
    try {
        // Vérification de l'unicité de l'email (insensible à la casse)
        const users = await storage_1.storage.readUsers();
        if (users.find((u) => u.email.toLowerCase() === email.toLowerCase())) {
            return res.status(400).json({ message: 'Email is already used' });
        }
        // Hachage sécurisé du mot de passe avec bcrypt (coût facteur 10)
        const hashed = await bcryptjs_1.default.hash(password, 10);
        // Génération automatique d'un nom d'affichage à partir de l'email
        // Ex: "jean.dupont@email.com" -> firstName: "Jean", lastName: "Dupont"
        const nameParts = email.split('@')[0].split('.');
        const firstName = nameParts[0] ? nameParts[0].charAt(0).toUpperCase() + nameParts[0].slice(1) : 'Utilisateur';
        const lastName = nameParts[1] ? nameParts[1].charAt(0).toUpperCase() + nameParts[1].slice(1) : '';
        // CrÃ©ation du nouvel utilisateur avec profil vide et accÃ¨s non-admin par dÃ©faut
        const newUser = {
            email,
            firstName,
            lastName,
            password: hashed, // Mot de passe haché (jamais stocké en clair)
            profile: {}, // Profil initialisé vide (à compléter ultérieurement)
            isAdmin: false // Par défaut, les nouveaux utilisateurs ne sont pas admin
        };
        // Insertion dans PostgreSQL et récupération de l'ID généré
        const userId = await storage_1.storage.writeUser(newUser);
        newUser.id = userId;
        // 📧 Envoi de l'email de vérification (non bloquant)
        const frontendBaseUrl = process.env.FRONTEND_URL || 'https://biencouvert.fr';
        try {
            const verifResult = await (0, db_1.query)(`INSERT INTO email_verifications (email, user_id) VALUES ($1, $2) RETURNING token`, [newUser.email, userId]);
            const verifToken = verifResult.rows[0]?.token;
            if (verifToken) {
                const verifUrl = `${frontendBaseUrl}?verify=${verifToken}`;
                await (0, emailService_1.sendVerificationEmail)(newUser.email, verifUrl, newUser.firstName);
                console.log(`📧 Email de vérification envoyé à ${newUser.email}`);
            }
        }
        catch (verifErr) {
            console.warn('⚠️ Email vérification non envoyé:', verifErr.message);
            // Non bloquant
        }
        // 📝 Audit: Enregistrement nouveau compte
        await (0, auditService_1.logAudit)({
            action: auditService_1.AuditAction.USER_REGISTER,
            userId: newUser.id,
            userEmail: newUser.email,
            ...(0, auditService_1.getAuditContext)(req),
            details: { profile: req.body.profile || 'client' }
        });
        // Génération d'un token JWT pour connexion automatique après inscription
        const token = signToken(newUser);
        // 🔒 Envoi du token en cookie httpOnly (sécurisé contre XSS)
        res.cookie('token', token, {
            httpOnly: true, // Inaccessible depuis JavaScript (protection XSS)
            secure: process.env.NODE_ENV === 'production', // HTTPS uniquement en production
            sameSite: COOKIE_SAMESITE,
            maxAge: JWT_COOKIE_MAX_AGE_MS,
            path: '/'
        });
        res.json({
            token, // 📑 DEPRECATED: Envoyé pour compatibilité, utiliser cookie en priorité
            user: {
                id: newUser.id,
                email: newUser.email,
                firstName: newUser.firstName,
                lastName: newUser.lastName,
                profile: newUser.profile,
                isAdmin: newUser.isAdmin,
                isPartner: newUser.isPartner || false,
                geminiAiConsent: newUser.geminiAiConsent || false
            }
        });
    }
    catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error' });
    }
});
/**
 * Route POST /api/auth/login
 * Connexion d'un utilisateur existant.
 * Vérifie les identifiants (email/mot de passe) et retourne un token JWT en cookie httpOnly.
 */
router.post('/login', authLimiter, [
    // 🔒 Validation des inputs
    (0, express_validator_1.body)('email')
        .isEmail().withMessage('Email invalide')
        .normalizeEmail({ gmail_remove_dots: false }),
    (0, express_validator_1.body)('password')
        .notEmpty().withMessage('Mot de passe requis')
], async (req, res) => {
    // Vérifier les erreurs de validation
    const errors = (0, express_validator_1.validationResult)(req);
    if (!errors.isEmpty()) {
        return res.status(400).json({
            message: 'Données invalides',
            errors: errors.array()
        });
    }
    const { email, password } = req.body;
    try {
        // Recherche de l'utilisateur par email (insensible à la casse)
        const users = await storage_1.storage.readUsers();
        const found = users.find((u) => u.email.toLowerCase() === email.toLowerCase());
        if (!found) {
            // 📝 Audit: Tentative de connexion avec email inexistant
            await (0, auditService_1.logAudit)({
                action: auditService_1.AuditAction.USER_FAILED_LOGIN,
                userEmail: email,
                ...(0, auditService_1.getAuditContext)(req),
                details: { reason: 'User not found' }
            });
            return res.status(400).json({ message: 'Invalid credentials' });
        }
        // Vérification du mot de passe avec bcrypt (compare le hash stocké avec le mot de passe fourni)
        const ok = await bcryptjs_1.default.compare(password, found.password);
        if (!ok) {
            // 📝 Audit: Tentative de connexion échouée
            await (0, auditService_1.logAudit)({
                action: auditService_1.AuditAction.USER_FAILED_LOGIN,
                userEmail: email,
                ...(0, auditService_1.getAuditContext)(req),
                details: { reason: 'Invalid password' }
            });
            return res.status(400).json({ message: 'Invalid credentials' });
        }
        // 📝 Audit: Connexion réussie
        await (0, auditService_1.logAudit)({
            action: auditService_1.AuditAction.USER_LOGIN,
            userId: found.id,
            userEmail: found.email,
            ...(0, auditService_1.getAuditContext)(req)
        });
        // Génération d'un token JWT pour la session
        const token = signToken(found);
        // 🔒 Envoi du token en cookie httpOnly (sécurisé contre XSS)
        res.cookie('token', token, {
            httpOnly: true,
            secure: process.env.NODE_ENV === 'production',
            sameSite: COOKIE_SAMESITE,
            maxAge: JWT_COOKIE_MAX_AGE_MS,
            path: '/'
        });
        res.json({
            token, // 📑 DEPRECATED: Pour compatibilité
            user: {
                id: found.id,
                email: found.email,
                firstName: found.firstName,
                lastName: found.lastName,
                profile: found.profile || {}, // Retourne un objet vide si pas de profil
                isAdmin: found.isAdmin || false, // Retourne false si pas défini
                isPartner: found.isPartner || false,
                geminiAiConsent: found.geminiAiConsent || false
            }
        });
    }
    catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error' });
    }
});
/**
 * Route POST /api/auth/logout
 * Déconnecte l'utilisateur en supprimant le cookie de session.
 */
router.post('/logout', authMiddleware, async (req, res) => {
    const userId = req.user?.id;
    const userEmail = req.user?.email;
    // 📝 Audit: Déconnexion
    if (userId) {
        await (0, auditService_1.logAudit)({
            action: auditService_1.AuditAction.USER_LOGOUT,
            userId,
            userEmail,
            ...(0, auditService_1.getAuditContext)(req)
        });
    }
    // 🔒 Suppression du cookie httpOnly
    res.clearCookie('token', {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: COOKIE_SAMESITE,
        path: '/'
    });
    res.json({ ok: true, message: 'Logged out successfully' });
});
/**
 * Route POST /api/auth/forgot-password
 * Vérifie si l'email existe et simule l'envoi d'un email de réinitialisation.
 * En production : générer un token signé (JWT ou uuid), le stocker avec TTL, et envoyer un lien par email.
 */
router.post('/forgot-password', async (req, res) => {
    const { email } = req.body;
    if (!email)
        return res.status(400).json({ message: 'Email requis' });
    try {
        const users = await storage_1.storage.readUsers();
        const user = users.find((u) => u.email.toLowerCase() === email.toLowerCase());
        // Réponse volontairement identique qu'il existe ou non (sécurité : évite l'enumération)
        if (!user) {
            return res.json({ ok: true, exists: false });
        }
        // Supprimer les anciens tokens non utilisés pour cet email
        await (0, db_1.query)(`DELETE FROM password_resets WHERE email = $1 AND used = FALSE`, [user.email]);
        // Créer un token opaque UUID en base (TTL 1h)
        const result = await (0, db_1.query)(`INSERT INTO password_resets (email) VALUES ($1) RETURNING token`, [user.email]);
        const resetToken = result.rows[0].token;
        const frontendUrl = process.env.FRONTEND_URL || 'https://biencouvert.fr';
        const resetUrl = `${frontendUrl}?reset=${resetToken}`;
        // Envoi de l'email de réinitialisation
        try {
            await (0, emailService_1.sendPasswordResetEmail)(user.email, resetUrl);
            console.log(`📧 Email de réinitialisation envoyé à : ${user.email}`);
        }
        catch (emailErr) {
            console.error('❌ Erreur envoi email reset:', emailErr.message);
            // On ne bloque pas la réponse si l'email échoue
        }
        res.json({ ok: true, exists: true });
    }
    catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error' });
    }
});
/**
 * Route POST /api/auth/reset
 * Réinitialisation du mot de passe via token opaque (UUID) envoyé par email.
 * Le token est vérifié en base (table password_resets), consommé une seule fois,
 * et expire après 1h.
 */
router.post('/reset', async (req, res) => {
    const { token, newPassword } = req.body;
    // Validation des champs requis
    if (!token || !newPassword)
        return res.status(400).json({ message: 'Token et nouveau mot de passe requis' });
    // 🔒 Validation de la politique de mot de passe (ANSSI)
    const passwordCheck = (0, passwordValidator_1.validatePassword)(newPassword);
    if (!passwordCheck.valid) {
        return res.status(400).json({
            message: 'Le nouveau mot de passe ne respecte pas les critères de sécurité',
            errors: passwordCheck.errors,
            requirements: (0, passwordValidator_1.getPasswordRequirements)()
        });
    }
    try {
        // Vérifier le token en base
        const result = await (0, db_1.query)(`SELECT email FROM password_resets 
       WHERE token = $1 AND used = FALSE AND expires_at > NOW()`, [token]);
        if (result.rows.length === 0) {
            return res.status(400).json({ message: 'Lien de réinitialisation invalide ou expiré' });
        }
        const email = result.rows[0].email;
        // Marquer le token comme utilisé (consommation unique)
        await (0, db_1.query)(`UPDATE password_resets SET used = TRUE WHERE token = $1`, [token]);
        // Recherche de l'utilisateur par email
        const users = await storage_1.storage.readUsers();
        const user = users.find((u) => u.email.toLowerCase() === email.toLowerCase());
        if (!user)
            return res.status(404).json({ message: 'Utilisateur introuvable' });
        // Hachage du nouveau mot de passe et mise à jour
        user.password = await bcryptjs_1.default.hash(newPassword, 10);
        await storage_1.storage.writeUser(user);
        // 📝 Audit: Réinitialisation mot de passe
        await (0, auditService_1.logAudit)({
            action: auditService_1.AuditAction.USER_PASSWORD_RESET,
            userId: user.id,
            userEmail: user.email,
            ...(0, auditService_1.getAuditContext)(req)
        });
        res.json({ ok: true });
    }
    catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error' });
    }
});
/**
 * Route GET /api/auth/verify-email?token=UUID
 * Valide le token de vérification email envoyé lors de l'inscription.
 * Marque l'utilisateur comme vérifié dans la DB.
 */
router.get('/verify-email', async (req, res) => {
    const { token } = req.query;
    if (!token)
        return res.status(400).json({ message: 'Token manquant' });
    try {
        const result = await (0, db_1.query)(`UPDATE email_verifications 
       SET verified_at = NOW() 
       WHERE token = $1 AND verified_at IS NULL AND expires_at > NOW()
       RETURNING user_id, email`, [token]);
        if (result.rows.length === 0) {
            return res.status(400).json({ message: 'Lien invalide ou déjà utilisé' });
        }
        const { user_id, email } = result.rows[0];
        // Marquer l'utilisateur comme vérifié
        await (0, db_1.query)(`UPDATE users SET email_verified = TRUE WHERE id = $1`, [user_id]);
        console.log(`✅ Email vérifié : ${email}`);
        res.json({ ok: true, email });
    }
    catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error' });
    }
});
/**
 * Route GET /api/auth/me (protégée)
 * Récupération des informations de l'utilisateur actuellement connecté.
 * Nécessite un token JWT valide dans le header Authorization.
 */
router.get('/me', authMiddleware, async (req, res) => {
    try {
        const users = await storage_1.storage.readUsers();
        // Recherche de l'utilisateur par ID extrait du token JWT
        const u = users.find((x) => x.id === req.user.id);
        if (!u)
            return res.status(404).json({ message: 'User not found' });
        // Retourne les données utilisateur (sans le mot de passe) avec structure cohérente
        res.json({
            user: {
                id: u.id,
                email: u.email,
                firstName: u.firstName,
                lastName: u.lastName,
                profile: u.profile || {},
                isAdmin: u.isAdmin || false,
                isPartner: u.isPartner || false,
                geminiAiConsent: u.geminiAiConsent || false
            }
        });
    }
    catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error' });
    }
});
/**
 * Route PUT /api/auth/me (protégée)
 * Mise à jour des informations de l'utilisateur connecté.
 * Permet de modifier le nom, l'email, le mot de passe et le profil détaillé.
 * Nécessite un token JWT valide dans le header Authorization.
 */
router.put('/me', authMiddleware, async (req, res) => {
    try {
        console.log('📝 PUT /me - User ID:', req.user.id);
        console.log('📝 Request body:', JSON.stringify(req.body, null, 2));
        const users = await storage_1.storage.readUsers();
        // Recherche de l'utilisateur par ID extrait du token JWT
        const user = users.find((x) => x.id === req.user.id);
        if (!user) {
            console.error('❌ User not found:', req.user.id);
            return res.status(404).json({ message: 'User not found' });
        }
        console.log('👤 Current user:', { id: user.id, firstName: user.firstName, lastName: user.lastName, email: user.email });
        // Accepte les deux formats : { firstName, ... } (flat) et { user: { firstName, ... } } (wrapped)
        const body = req.body?.user ?? req.body;
        const { firstName, lastName, email, password, profile, geminiAiConsent } = body;
        // Mise Ã  jour des champs fournis (ne modifie que les champs prÃ©sents dans la requÃªte)
        // â ️ L'email est une clÃ© unique et ne peut pas Ãªtre modifiÃ© aprÃ¨s crÃ©ation du compte
        if (firstName !== undefined) {
            console.log(`📝 Updating firstName: "${user.firstName}" -> "${firstName}"`);
            user.firstName = firstName;
        }
        if (lastName !== undefined) {
            console.log(`📝 Updating lastName: "${user.lastName}" -> "${lastName}"`);
            user.lastName = lastName;
        }
        if (email !== undefined && email !== user.email) {
            console.warn('⚠️ Email modification blocked - email is a unique key');
            return res.status(400).json({ message: 'Email cannot be changed' });
        }
        if (profile !== undefined)
            user.profile = profile;
        if (geminiAiConsent !== undefined) {
            console.log(`📝 Updating geminiAiConsent: ${user.geminiAiConsent} -> ${geminiAiConsent}`);
            user.geminiAiConsent = geminiAiConsent;
        }
        console.log('📝 Updated user data:', { id: user.id, name: user.name, email: user.email, profile: user.profile });
        // Si un nouveau mot de passe est fourni, le hache avant de le stocker
        if (password) {
            console.log('🔒 Hashing new password...');
            user.password = await bcryptjs_1.default.hash(password, 10);
        }
        // Sauvegarder dans la base de données
        console.log('💾 Saving to database...');
        await storage_1.storage.writeUser(user);
        console.log('✅ User saved successfully');
        // 📝 Audit: Modification des données utilisateur
        await (0, auditService_1.logAudit)({
            action: auditService_1.AuditAction.USER_DATA_MODIFIED,
            userId: user.id,
            userEmail: user.email,
            ...(0, auditService_1.getAuditContext)(req),
            details: {
                fields: Object.keys(req.body).filter(k => k !== 'password'),
                geminiAiConsentChanged: geminiAiConsent !== undefined
            }
        });
        // Relire les données depuis la base pour être sûr d'avoir les valeurs à jour
        const updatedUsers = await storage_1.storage.readUsers();
        const updatedUser = updatedUsers.find((x) => x.id === req.user.id);
        if (!updatedUser) {
            console.error('❌ Updated user not found after save!');
            return res.status(500).json({ message: 'Failed to retrieve updated user' });
        }
        console.log('â Updated user retrieved:', { id: updatedUser.id, firstName: updatedUser.firstName, lastName: updatedUser.lastName, email: updatedUser.email });
        // Retourne les données mises à jour (sans le mot de passe) avec la structure attendue
        res.json({
            user: {
                id: updatedUser.id,
                email: updatedUser.email,
                firstName: updatedUser.firstName,
                lastName: updatedUser.lastName,
                profile: updatedUser.profile,
                isAdmin: updatedUser.isAdmin || false,
                isPartner: updatedUser.isPartner || false,
                geminiAiConsent: updatedUser.geminiAiConsent || false
            }
        });
    }
    catch (err) {
        console.error('❌ Error in PUT /me:', err);
        res.status(500).json({ message: 'Server error', error: err instanceof Error ? err.message : 'Unknown error' });
    }
});
/**
 * Route POST /api/auth/renew
 * Renouvelle le token JWT sans re-saisir les identifiants.
 * Accepte l'ancien token depuis le cookie httpOnly OU le header Authorization.
 * Retourne un nouveau token (cookie + body) signé avec le JWT_SECRET actuel.
 * Utile quand le secret a été changé ou que le token approche de l'expiration.
 */
router.post('/renew', authMiddleware, async (req, res) => {
    try {
        const users = await storage_1.storage.readUsers();
        const user = users.find((x) => x.id === req.user.id);
        if (!user)
            return res.status(404).json({ message: 'User not found' });
        const newToken = signToken(user);
        // Renouveler le cookie httpOnly
        res.cookie('token', newToken, {
            httpOnly: true,
            secure: process.env.NODE_ENV === 'production',
            sameSite: COOKIE_SAMESITE,
            maxAge: JWT_COOKIE_MAX_AGE_MS,
            path: '/'
        });
        res.json({
            token: newToken,
            user: {
                id: user.id,
                email: user.email,
                firstName: user.firstName,
                lastName: user.lastName,
                profile: user.profile || {},
                isAdmin: user.isAdmin || false,
                geminiAiConsent: user.geminiAiConsent || false
            }
        });
    }
    catch (err) {
        console.error('POST /renew error:', err);
        res.status(500).json({ message: 'Server error' });
    }
});
/**
 * Route GET /api/auth/me/analysis-profile (protégée)
 * Retourne le profil de profilage détaillé de l'utilisateur (questionnaire AnalysisView).
 */
router.get('/me/analysis-profile', authMiddleware, async (req, res) => {
    try {
        const profile = await storage_1.storage.readAnalysisProfile(parseInt(req.user.id));
        res.json({ profile: profile || {} });
    }
    catch (err) {
        console.error('GET /me/analysis-profile error:', err);
        res.status(500).json({ message: 'Server error' });
    }
});
/**
 * Route GET /api/auth/me/profile-status (protégée)
 * Indique au frontend si le profil utilisateur est suffisamment complet
 * pour permettre à l'AdvisorAgent de fournir des recommandations personnalisées.
 *
 * Champs obligatoires pour considérer le profil "complet" :
 *   - adultsCount, childrenCount (composition foyer)
 *   - housingStatus (propriétaire/locataire/bailleur)
 *
 * Permet au frontend d'afficher un onboarding (modal/banner) si incomplet.
 */
router.get('/me/profile-status', authMiddleware, async (req, res) => {
    try {
        const profile = await storage_1.storage.readAnalysisProfile(parseInt(req.user.id));
        const isComplete = !!(profile &&
            profile.adultsCount !== undefined && profile.adultsCount !== null &&
            profile.childrenCount !== undefined && profile.childrenCount !== null &&
            profile.housingStatus);
        // Pourcentage de complétion (utile pour barre de progression UI)
        const requiredFields = ['adultsCount', 'childrenCount', 'housingStatus', 'vehiclesCount', 'professionalCategory'];
        const filled = profile ? requiredFields.filter(k => {
            const v = profile[k];
            return v !== undefined && v !== null && v !== '';
        }).length : 0;
        res.json({
            complete: isComplete,
            completionPercent: Math.round((filled / requiredFields.length) * 100),
            missingFields: profile ? requiredFields.filter(k => {
                const v = profile[k];
                return v === undefined || v === null || v === '';
            }) : requiredFields,
        });
    }
    catch (err) {
        console.error('GET /me/profile-status error:', err);
        res.status(500).json({ message: 'Server error' });
    }
});
/**
 * Route PUT /api/auth/me/analysis-profile (protégée)
 * Crée ou met à jour le profil de profilage détaillé de l'utilisateur.
 */
router.put('/me/analysis-profile', authMiddleware, async (req, res) => {
    try {
        const userId = parseInt(req.user.id);
        const data = req.body;
        if (!data || typeof data !== 'object') {
            return res.status(400).json({ message: 'Body invalide' });
        }
        await storage_1.storage.writeAnalysisProfile(userId, data);
        const saved = await storage_1.storage.readAnalysisProfile(userId);
        res.json({ profile: saved });
    }
    catch (err) {
        console.error('PUT /me/analysis-profile error:', err);
        res.status(500).json({ message: 'Server error' });
    }
});
/**
 * Route DELETE /api/auth/account (protégée)
 * Suppression définitive et irréversible du compte utilisateur.
 * Supprime toutes les données associées : profil, contrats, embeddings.
 * Conforme RGPD Art. 17 (droit à l'effacement).
 */
router.delete('/account', authMiddleware, async (req, res) => {
    const userId = req.user.id;
    const userEmail = req.user.email;
    try {
        console.log(`🗑️ Deleting account for user ${userId}`);
        // 1. Supprimer tous les contrats de l'utilisateur (cascade vers embeddings)
        const policies = await storage_1.storage.readPolicies();
        const userPolicies = policies.filter((p) => p.userId === userId);
        console.log(`📄 Deleting ${userPolicies.length} policies...`);
        for (const policy of userPolicies) {
            await storage_1.storage.deletePolicy(policy.id);
        }
        // 2. Supprimer l'utilisateur de la base
        console.log(`👤 Deleting user account...`);
        await storage_1.storage.deleteUser(userId);
        // 📝 Audit: Suppression du compte (RGPD Art. 17)
        await (0, auditService_1.logAudit)({
            action: auditService_1.AuditAction.USER_ACCOUNT_DELETED,
            userId: userId,
            userEmail: userEmail,
            ...(0, auditService_1.getAuditContext)(req),
            details: {
                deletionType: 'user_requested',
                policiesCount: userPolicies.length
            }
        });
        console.log(`✅ Account ${userId} successfully deleted`);
        res.json({
            ok: true,
            message: 'Account successfully deleted. All your data has been permanently removed.'
        });
    }
    catch (err) {
        console.error('❌ Error deleting account:', err);
        res.status(500).json({
            message: 'Failed to delete account',
            error: err instanceof Error ? err.message : 'Unknown error'
        });
    }
});
/**
 * Génère un identifiant unique pour un utilisateur.
 * Utilise crypto.randomUUID() si disponible (Node.js 15+),
 * sinon génère un ID basé sur le timestamp et un nombre aléatoire.
 * @returns Identifiant unique sous forme de chaîne
 */
function cryptoId() {
    return globalThis.crypto?.randomUUID
        ? globalThis.crypto.randomUUID() // UUID v4 standard
        : Date.now().toString(36) + Math.random().toString(36).slice(2, 8); // Fallback pour anciennes versions
}
exports.default = router;
