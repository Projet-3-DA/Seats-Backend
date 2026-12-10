const { randomBytes } = require('crypto');
const authService = require('./auth.service');
const githubService = require('./github.service');
const oidcService = require('./oidc.service');
const env = require('../../config/env');

// Le `state` envoyé à GitHub est aussi gardé dans un cookie httpOnly : au callback, les deux doivent
// correspondre, sinon la requête ne vient pas de ce navigateur (CSRF). Le cookie garde aussi le rôle
// choisi sur la page d'inscription, s'il y en a un, et si la connexion vient de l'app mobile.
const COOKIE_STATE = 'github_state';
const OPTIONS_COOKIE = { httpOnly: true, sameSite: 'lax', path: '/api/auth/github', maxAge: 10 * 60 * 1000 };

async function register(req, res, next) {
  try {
    const user = await authService.register(req.body);
    res.status(201).json({ success: true, data: user });
  } catch (error) {
    if (error.code === 'P2002') {
      return res.status(409).json({ success: false, error: 'Ce courriel est déjà utilisé.' });
    }
    next(error);
  }
}

async function login(req, res, next) {
  try {
    const { email, password } = req.body;
    const result = await authService.login(email, password);
    res.json({ success: true, data: result });
  } catch (error) {
    if (error.status === 401) {
      return res.status(401).json({ success: false, error: error.message });
    }
    next(error);
  }
}

async function me(req, res, next) {
  try {
    const user = await authService.getUserById(req.user.id);
    if (!user) return res.status(404).json({ success: false, error: 'Utilisateur introuvable.' });
    res.json({ success: true, data: user });
  } catch (error) {
    next(error);
  }
}

// Rôle demandé pour un nouveau compte (`?role=`, envoyé par la page d'inscription). Absent : rôle par
// défaut. Jamais `administrateur` : seuls les rôles ouverts à l'inscription sont acceptés (#9).
function roleDemande(req) {
  const { role } = req.query;
  if (role === undefined) return undefined;
  if (!authService.ROLES_INSCRIPTION.includes(role)) {
    throw Object.assign(new Error(`Le rôle doit être l'un de : ${authService.ROLES_INSCRIPTION.join(', ')}`), {
      status: 400,
    });
  }
  return role;
}

// `?mobile=1` : connexion lancée depuis l'app iOS/Android. Gardé dans le cookie de la tentative pour
// renvoyer le token à l'app (scheme fixé côté serveur) et non au site web. `undefined` sinon, pour ne
// rien ajouter au cookie d'une connexion web.
function depuisMobile(req) {
  return req.query.mobile === '1' ? true : undefined;
}

// Adresse de retour une fois la connexion terminée (ou en échec). Web : le token va dans le fragment (#),
// jamais envoyé à un serveur. Mobile : il va dans la query de l'URL de l'app, qui ne passe par aucun
// serveur non plus ; l'app la reçoit directement de la fenêtre de connexion. Jamais une adresse fournie
// par le client : le token ne peut partir que vers le frontend ou l'app configurés.
function urlRetour(tentative, cle, valeur) {
  const parametre = `${cle}=${encodeURIComponent(valeur)}`;
  if (tentative?.mobile === true) return `${env.appScheme}://connexion-externe?${parametre}`;
  return `${env.frontendUrl}/connexion-externe#${parametre}`;
}

function lireJson(req, nom) {
  try {
    return JSON.parse(lireCookie(req, nom) || 'null');
  } catch {
    return null; // cookie illisible : traité comme absent
  }
}

function github(req, res, next) {
  try {
    const role = roleDemande(req);
    const state = randomBytes(16).toString('hex');
    const url = githubService.urlAutorisation(state);
    res.cookie(COOKIE_STATE, JSON.stringify({ state, role, mobile: depuisMobile(req) }), OPTIONS_COOKIE);
    res.redirect(url);
  } catch (error) {
    next(error);
  }
}

function lireCookie(req, nom) {
  const paire = (req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).find(([cle]) => cle === nom);
  return paire ? decodeURIComponent(paire.slice(1).join('=')) : null;
}

// Le navigateur arrive ici depuis GitHub : on le renvoie toujours vers le frontend (ou l'app mobile),
// avec le token ou l'erreur (voir urlRetour).
async function githubCallback(req, res) {
  const tentative = lireJson(req, COOKIE_STATE);
  res.clearCookie(COOKIE_STATE, { path: OPTIONS_COOKIE.path });

  try {
    if (!tentative?.state || req.query.state !== tentative.state) {
      throw Object.assign(new Error('Session de connexion GitHub invalide, veuillez réessayer.'), { status: 400 });
    }
    if (req.query.error) {
      throw Object.assign(new Error('Connexion GitHub annulée.'), { status: 401 });
    }
    const token = await githubService.connexion(req.query.code, tentative.role);
    res.redirect(urlRetour(tentative, 'token', token));
  } catch (error) {
    if (!error.status) console.error('[GitHub OAuth]:', error);
    const message = error.status ? error.message : 'Erreur lors de la connexion GitHub.';
    res.redirect(urlRetour(tentative, 'erreur', message));
  }
}

// --- OpenID Connect (Google, Microsoft, #114) ---
// state, nonce et code_verifier de la tentative en cours, dans un cookie httpOnly lu au callback.
const COOKIE_OIDC = 'oidc_tentative';
const OPTIONS_COOKIE_OIDC = { httpOnly: true, sameSite: 'lax', path: '/api/auth', maxAge: 10 * 60 * 1000 };

function fournisseurs(req, res) {
  const github = env.githubClientId && env.githubClientSecret ? ['github'] : [];
  res.json({ success: true, data: [...github, ...oidcService.fournisseursDisponibles()] });
}

async function oidc(req, res, next) {
  try {
    const role = roleDemande(req);
    const tentative = oidcService.nouvelleTentative();
    const url = await oidcService.urlAutorisation(req.params.fournisseur, tentative);
    res.cookie(
      COOKIE_OIDC,
      JSON.stringify({ ...tentative, fournisseur: req.params.fournisseur, role, mobile: depuisMobile(req) }),
      OPTIONS_COOKIE_OIDC,
    );
    res.redirect(url);
  } catch (error) {
    next(error);
  }
}

async function oidcCallback(req, res) {
  const tentative = lireJson(req, COOKIE_OIDC);
  res.clearCookie(COOKIE_OIDC, { path: OPTIONS_COOKIE_OIDC.path });

  try {
    if (!tentative || tentative.fournisseur !== req.params.fournisseur || req.query.state !== tentative.state) {
      throw Object.assign(new Error('Session de connexion invalide, veuillez réessayer.'), { status: 400 });
    }
    if (req.query.error) {
      throw Object.assign(new Error('Connexion annulée.'), { status: 401 });
    }
    const token = await oidcService.connexion(req.params.fournisseur, req.query.code, tentative);
    res.redirect(urlRetour(tentative, 'token', token));
  } catch (error) {
    if (!error.status) console.error('[OIDC]:', error);
    const message = error.status ? error.message : 'Erreur lors de la connexion.';
    res.redirect(urlRetour(tentative, 'erreur', message));
  }
}

module.exports = { register, login, me, github, githubCallback, fournisseurs, oidc, oidcCallback };