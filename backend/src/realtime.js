const { Server } = require('socket.io');
const jwt = require('jsonwebtoken');
const { jwtSecret } = require('./config/env');
const {
  MAX_BILLETS,
  MAX_TRANSACTIONS,
  MESSAGE_LIMITE_BILLETS,
  MESSAGE_LIMITE_TRANSACTIONS,
} = require('./lib/limites');

// Seule limite de temps de la sélection d'un spectateur sur un événement (#169) : 2 minutes à partir de son
// premier siège, quel que soit le nombre de sièges ajoutés ensuite. Remplace le délai de 60 s relancé à
// chaque siège (#37, #162) : c'était de toute façon le plafond (#163) qui décidait de la fin.
const PLAFOND_SELECTION_MS = 2 * 60_000;

// Sièges « en sélection » (#8, #31, #32), clé `${evenementId}:${siegeId}` → { userId, socketId }.
// ponytail: en mémoire, donc perdu au redémarrage et limité à une seule instance du serveur ; passer par
// les réservations `en_selection` en base (ou un adaptateur Redis) si on déploie plusieurs instances.
const selections = new Map();
// Plafond (#163, #169), clé `${evenementId}:${userId}` → { timer, echeance }. Il part du premier siège
// sélectionné et n'est pas relancé par les suivants ; il disparaît quand le spectateur ne tient plus aucun
// siège. `echeance` (horodatage) sert à renvoyer au client le temps qu'il reste.
const plafonds = new Map();
// Personnes qui consultent le plan de chaque événement (#145), evenementId → Map(identité → Set(socketId)).
// Identité : `u:<id>` pour un compte connecté, compté une seule fois quel que soit son nombre d'onglets ou
// d'appareils ; `s:<socketId>` pour un visiteur anonyme, qu'on ne peut pas reconnaître d'un onglet à l'autre.
// Seul le nombre d'identités est envoyé aux navigateurs, jamais qui elles sont.
const presences = new Map();
let plafondSelectionMs = PLAFOND_SELECTION_MS;
let io = null;
let compterReservations = compterReservationsParDefaut;

const cle = (evenementId, siegeId) => `${evenementId}:${siegeId}`;
const clePlafond = (evenementId, userId) => `${evenementId}:${userId}`;
const salon = (evenementId) => `evenement:${evenementId}`;
// Room distincte de `salon` (#35) : `salon` est public (visiteur anonyme accepté pour voir le plan
// bouger), alors que les ventes exposent le nom et le courriel des spectateurs ayant réservé — seul
// l'organisateur propriétaire de l'événement peut la rejoindre (vérifié dans `ventes:rejoindre`).
const salonVentes = (evenementId) => `ventes:${evenementId}`;
// Tous les sockets d'un même compte (#176) : ses onglets et appareils voient le même quota restant.
const salonSpectateur = (userId) => `spectateur:${userId}`;

// Sièges que `userId` tient encore sur l'événement, avec le socket qui les a sélectionnés.
function selectionsDe(evenementId, userId) {
  const prefixe = `${evenementId}:`;
  return [...selections]
    .filter(([k, s]) => k.startsWith(prefixe) && s.userId === userId)
    .map(([k, s]) => ({ siegeId: Number(k.slice(prefixe.length)), socketId: s.socketId }));
}

const identite = (socket) => (socket.data.user ? `u:${socket.data.user.id}` : `s:${socket.id}`);

function nombreConsultations(evenementId) {
  return presences.get(evenementId)?.size ?? 0;
}

// Diffusé à toute la room du plan, y compris à celui qui arrive : chacun voit le même nombre (#145).
function diffuserConsultations(evenementId) {
  io?.to(salon(evenementId)).emit('plan:consultations', { evenementId, nombre: nombreConsultations(evenementId) });
}

function entrerSurPlan(socket, evenementId) {
  if (!presences.has(evenementId)) presences.set(evenementId, new Map());
  const parIdentite = presences.get(evenementId);
  const id = identite(socket);
  if (!parIdentite.has(id)) parIdentite.set(id, new Set());
  parIdentite.get(id).add(socket.id);
  socket.data.plans.add(evenementId);
  diffuserConsultations(evenementId);
}

// Un compte ouvert dans plusieurs onglets reste compté tant qu'il lui en reste un sur le plan.
function sortirDuPlan(socket, evenementId) {
  socket.data.plans.delete(evenementId);
  const parIdentite = presences.get(evenementId);
  const id = identite(socket);
  const sockets = parIdentite?.get(id);
  if (!sockets?.delete(socket.id)) return;
  if (sockets.size === 0) parIdentite.delete(id);
  if (parIdentite.size === 0) presences.delete(evenementId);
  diffuserConsultations(evenementId);
}

// Plus aucun siège tenu : le plafond repart de zéro à la prochaine sélection (#163).
function oublierPlafondSiVide(evenementId, userId) {
  const k = clePlafond(evenementId, userId);
  if (!plafonds.has(k) || selectionsDe(evenementId, userId).length > 0) return;
  clearTimeout(plafonds.get(k).timer);
  plafonds.delete(k);
}

// Billets et transactions qu'il reste au spectateur sur l'événement (#176). Les sièges en sélection sont
// comptés au moment de l'envoi, après la lecture en base : deux envois rapprochés ne peuvent pas se
// doubler avec un nombre de sièges dépassé.
function quotaRestant(evenementId, userId, { billets, transactions }) {
  return {
    evenementId,
    billetsRestants: Math.max(0, MAX_BILLETS - billets - selectionsDe(evenementId, userId).length),
    transactionsRestantes: Math.max(0, MAX_TRANSACTIONS - transactions),
    maxBillets: MAX_BILLETS,
    maxTransactions: MAX_TRANSACTIONS,
  };
}

// Envoie le quota à jour à tous les onglets du spectateur. Best-effort : un souci de lecture en base ne
// doit faire échouer ni une sélection ni une réservation, le prochain envoi corrigera l'affichage.
async function diffuserQuota(evenementId, userId, compte = null) {
  try {
    const c = compte ?? (await compterReservations(evenementId, userId));
    io?.to(salonSpectateur(userId)).emit('quota:maj', quotaRestant(evenementId, userId, c));
  } catch {
    // Rien : l'affichage du quota se rattrapera au prochain envoi.
  }
}

function liberer(evenementId, siegeId) {
  const k = cle(evenementId, siegeId);
  const s = selections.get(k);
  if (!s) return;
  selections.delete(k);
  io?.to(salon(evenementId)).emit('siege:libere', { siegeId });
  oublierPlafondSiVide(evenementId, s.userId);
  diffuserQuota(evenementId, s.userId);
}

// Plafond atteint (#163, #169) : toute la sélection du spectateur est libérée d'un coup. Il est prévenu par
// `selection:plafond`, envoyé avant les `siege:libere`, pour que le client affiche un seul message.
function atteindrePlafond(evenementId, userId) {
  plafonds.delete(clePlafond(evenementId, userId));
  const tenus = selectionsDe(evenementId, userId);
  const siegeIds = tenus.map((t) => t.siegeId);
  new Set(tenus.map((t) => t.socketId)).forEach((socketId) => {
    io?.to(socketId).emit('selection:plafond', { evenementId, siegeIds });
  });
  siegeIds.forEach((siegeId) => liberer(evenementId, siegeId));
}

// `verifierProprietaireEvenement` est injecté par l'appelant (server.js), pas requis directement ici :
// realtime.js reste un module de transport pur, sans dépendance à Prisma/aux services métier. Ça le garde
// testable (realtime.test.js) sans base de données ni client Prisma généré (CI du job `test`, --ignore-scripts).
async function verifierProprietaireEvenementParDefaut() {
  return null;
}
// Même principe (#176) : server.js injecte reservationsService.compterReservations.
async function compterReservationsParDefaut() {
  return { billets: 0, transactions: 0 };
}

// `plafondMs` ne sert qu'aux tests (#163) : avec de faux minuteurs, sauter 2 minutes déclencherait aussi le
// battement de cœur de Socket.IO, qui couperait les clients avant que le plafond soit atteint.
function init(
  httpServer,
  {
    verifierProprietaireEvenement = verifierProprietaireEvenementParDefaut,
    compterReservations: compter = compterReservationsParDefaut,
    plafondMs = PLAFOND_SELECTION_MS,
  } = {},
) {
  plafondSelectionMs = plafondMs;
  compterReservations = compter;
  io = new Server(httpServer, { cors: { origin: '*' } });

  // Visiteur anonyme accepté (il voit le plan bouger) ; seul un spectateur connecté peut sélectionner.
  io.use((socket, next) => {
    try {
      const { userId, role } = jwt.verify(socket.handshake.auth?.token, jwtSecret);
      socket.data.user = { id: userId, role };
    } catch {
      socket.data.user = null;
    }
    next();
  });

  io.on('connection', (socket) => {
    socket.data.plans = new Set();
    if (socket.data.user?.role === 'spectateur') socket.join(salonSpectateur(socket.data.user.id));

    socket.on('plan:rejoindre', (evenementId) => {
      // Un identifiant mal formé créerait un compteur à part : on ignore ce qui n'est pas un entier.
      if (!Number.isInteger(evenementId)) return;
      socket.join(salon(evenementId));
      const prefixe = `${evenementId}:`;
      const siegeIds = [...selections]
        .filter(([k, s]) => k.startsWith(prefixe) && s.socketId !== socket.id)
        .map(([k]) => Number(k.slice(prefixe.length)));
      socket.emit('plan:selections', { siegeIds });
      entrerSurPlan(socket, evenementId);
      if (socket.data.user?.role === 'spectateur') diffuserQuota(evenementId, socket.data.user.id);
    });

    socket.on('plan:quitter', (evenementId) => {
      socket.leave(salon(evenementId));
      sortirDuPlan(socket, evenementId);
    });

    // Abonnement aux ventes en direct (#35) : réservé à l'organisateur propriétaire de l'événement,
    // vérifié ici (pas seulement côté client) puisqu'un socket peut émettre n'importe quel evenementId.
    socket.on('ventes:rejoindre', async (evenementId, ack) => {
      const user = socket.data.user;
      if (user?.role !== 'organisateur') {
        return ack?.({ ok: false, error: 'Réservé aux organisateurs connectés.' });
      }
      try {
        const organisateurId = await verifierProprietaireEvenement(evenementId);
        if (organisateurId !== user.id) {
          return ack?.({ ok: false, error: "Cet événement ne vous appartient pas." });
        }
        socket.join(salonVentes(evenementId));
        ack?.({ ok: true });
      } catch {
        ack?.({ ok: false, error: 'Erreur serveur.' });
      }
    });

    socket.on('ventes:quitter', (evenementId) => socket.leave(salonVentes(evenementId)));

    socket.on('siege:selectionner', async ({ evenementId, siegeId }, ack) => {
      const user = socket.data.user;
      if (user?.role !== 'spectateur') return ack?.({ ok: false, error: 'Réservé aux spectateurs connectés.' });
      const k = cle(evenementId, siegeId);
      const dejaPris = () => ack?.({ ok: false, error: 'Ce siège est en cours de sélection par quelqu\'un d\'autre.' });
      if (selections.has(k)) return dejaPris();
      // Limites de #176, vérifiées dès la sélection et pas seulement à la confirmation.
      let compte;
      try {
        compte = await compterReservations(evenementId, user.id);
      } catch {
        return ack?.({ ok: false, error: 'Erreur serveur.' });
      }
      // Tout ce qui suit est synchrone : deux sélections simultanées (deux onglets) ne peuvent plus
      // s'intercaler entre la vérification et l'ajout, et la 9e est forcément refusée.
      if (selections.has(k)) return dejaPris();
      if (compte.transactions >= MAX_TRANSACTIONS) return ack?.({ ok: false, error: MESSAGE_LIMITE_TRANSACTIONS });
      if (compte.billets + selectionsDe(evenementId, user.id).length >= MAX_BILLETS) {
        return ack?.({ ok: false, error: MESSAGE_LIMITE_BILLETS });
      }
      selections.set(k, { userId: user.id, socketId: socket.id });
      // Le plafond part du premier siège et n'est jamais relancé par les suivants (#169).
      const kp = clePlafond(evenementId, user.id);
      const maintenant = Date.now();
      if (!plafonds.has(kp)) {
        const timer = setTimeout(() => atteindrePlafond(evenementId, user.id), plafondSelectionMs);
        plafonds.set(kp, { timer, echeance: maintenant + plafondSelectionMs });
      }
      socket.to(salon(evenementId)).emit('siege:selectionne', { siegeId });
      // delaiMs (#37, #169) : temps qui reste avant le plafond, le même pour toute la sélection. Le client
      // en tire son compte à rebours sans dupliquer PLAFOND_SELECTION_MS dans son propre code.
      ack?.({ ok: true, delaiMs: Math.max(0, plafonds.get(kp).echeance - maintenant) });
      diffuserQuota(evenementId, user.id, compte);
    });

    socket.on('siege:deselectionner', ({ evenementId, siegeId }) => {
      if (selections.get(cle(evenementId, siegeId))?.socketId === socket.id) liberer(evenementId, siegeId);
    });

    // Onglet fermé : immédiat. Connexion perdue sans fermeture (réseau coupé, veille) : Socket.IO s'en rend
    // compte au plus tard après pingInterval + pingTimeout, soit environ 45 s par défaut (#145).
    socket.on('disconnect', () => {
      [...socket.data.plans].forEach((evenementId) => sortirDuPlan(socket, evenementId));
      for (const [k, s] of selections) {
        if (s.socketId !== socket.id) continue;
        const [evenementId, siegeId] = k.split(':').map(Number);
        liberer(evenementId, siegeId);
      }
    });
  });
  return io;
}

function estSelectionneParAutre(evenementId, siegeIds, userId) {
  return siegeIds.some((id) => {
    const s = selections.get(cle(evenementId, id));
    return s && s.userId !== userId;
  });
}

// Une confirmation n'est valable que si le spectateur tient encore tous ses sièges : sinon son délai (ou
// son plafond, #163/#169) a expiré, même si personne d'autre ne les a repris depuis (#164).
function tientSelection(evenementId, siegeIds, userId) {
  return siegeIds.every((id) => selections.get(cle(evenementId, id))?.userId === userId);
}

// Après une réservation confirmée : on retire les sélections et tout le monde voit les sièges passer à « réservé ».
function diffuserReserves(evenementId, siegeIds) {
  // Le plafond du spectateur ne repart de zéro que s'il ne tient plus aucun siège : il peut en garder un
  // depuis un autre onglet ou appareil, pas encore réservé (#162).
  const spectateurs = new Set();
  siegeIds.forEach((id) => {
    const s = selections.get(cle(evenementId, id));
    if (s) spectateurs.add(s.userId);
    selections.delete(cle(evenementId, id));
  });
  spectateurs.forEach((userId) => oublierPlafondSiVide(evenementId, userId));
  io?.to(salon(evenementId)).emit('sieges:reserves', { siegeIds });
}

// Après une annulation (#12, #14) : le siège redevient libre. Sans cet envoi, un plan resté ouvert le
// montrait encore « réservé » jusqu'au rechargement de la page.
function diffuserAnnules(evenementId, siegeIds) {
  io?.to(salon(evenementId)).emit('sieges:annules', { siegeIds });
}

// Tableau de bord des ventes de l'organisateur (#35) : poussé après toute réservation ou annulation sur
// l'événement, pour remplacer le sondage toutes les 5 s par une mise à jour immédiate. Diffusé uniquement
// dans `salonVentes` (voir plus haut) : jamais dans la room publique du plan de salle.
function diffuserVentes(evenementId, ventes) {
  io?.to(salonVentes(evenementId)).emit('ventes:maj', ventes);
}

module.exports = {
  init,
  nombreConsultations,
  estSelectionneParAutre,
  tientSelection,
  diffuserReserves,
  diffuserAnnules,
  diffuserVentes,
  diffuserQuota,
  PLAFOND_SELECTION_MS,
};
