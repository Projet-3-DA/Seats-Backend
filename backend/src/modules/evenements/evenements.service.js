const prisma = require('../../lib/prisma');
const httpError = require('../../lib/http-error');
const storage = require('../../lib/storage');
const { prixSiege, formatSection } = require('../../lib/prix');
const { organisateurSuspendu } = require('../../lib/compte-suspendu');

// Seuls les événements à venir sont proposés, du plus proche au plus lointain (#82), et pas ceux d'un
// organisateur suspendu (#41).
async function getAllEvenements() {
  return await prisma.evenement.findMany({
    where: { dateHeure: { gt: new Date() }, organisateur: { statut: 'actif' } },
    orderBy: { dateHeure: 'asc' },
    include: { salle: true },
  });
}

// La salle doit exister et appartenir à l'organisateur qui crée l'événement
async function createEvenement({ organisateurId, salleId, titre, description, dateHeure, afficheUrl, tarif }) {
  const salle = await prisma.salle.findUnique({ where: { id: salleId } });
  if (!salle) throw httpError(404, 'Cette salle n\'existe pas.');
  if (salle.organisateurId !== organisateurId) {
    throw httpError(403, 'Cette salle n\'appartient pas à cet organisateur.');
  }
  return await prisma.evenement.create({
    data: { organisateurId, salleId, titre, description, dateHeure, afficheUrl, tarif },
    include: { salle: true },
  });
}

// Renvoie l'URL publique de l'affiche, à passer ensuite à createEvenement (afficheUrl)
async function uploadAffiche(buffer, contentType) {
  return await storage.uploadImage(buffer, contentType);
}

async function getPlanSalle(evenementId) {
  const evenement = await prisma.evenement.findUnique({
    where: { id: evenementId },
    include: {
      organisateur: { select: { statut: true } },
      salle: { include: { sieges: { include: { section: true } }, sections: true } },
     reservations: {
  // Un siège est indisponible s'il est confirmé, ou en sélection avec un délai non expiré (#6, #30).
  where: {
    OR: [
      { statut: 'confirmee' },
      { statut: 'en_selection', delaiExpiration: { gt: new Date() } },
    ],
  },
  select: { siegeId: true },
},
    },
  });

  // Un événement d'organisateur suspendu est traité comme introuvable (#41).
  if (!evenement || organisateurSuspendu(evenement.organisateur)) return null;

  const siegesReserves = new Set(evenement.reservations.map((r) => r.siegeId));

  return {
    evenementId: evenement.id,
    dateHeure: evenement.dateHeure,
    salle: { id: evenement.salle.id, nom: evenement.salle.nom },
    // Sections tarifaires de la salle (#11) ; vide si la salle est au tarif unique de l'événement.
    sections: evenement.salle.sections.map(formatSection),
    sieges: evenement.salle.sieges.map((s) => ({
      id: s.id,
      rangee: s.numeroRangee,
      colonne: s.numeroColonne,
      etat: siegesReserves.has(s.id) ? 'reserve' : 'libre',
      sectionId: s.sectionId ?? null,
      prix: prixSiege(s, evenement.tarif),
    })),
  };
}

// Charge un événement avec sa salle et ses réservations actives (vendues ou en sélection non expirée).
async function chargerEvenementAvecVentes(evenementId, include = {}) {
  const evenement = await prisma.evenement.findUnique({
    where: { id: evenementId },
    include: {
      salle: { include: { sieges: { include: { section: true } }, sections: true } },
      reservations: {
        where: {
          OR: [
            { statut: 'confirmee' },
            { statut: 'en_selection', delaiExpiration: { gt: new Date() } },
          ],
        },
        select: {
          id: true,
          siegeId: true,
          statut: true,
          spectateur: { select: { prenom: true, nom: true, email: true } },
        },
      },
      ...include,
    },
  });
  if (!evenement) throw httpError(404, 'Événement introuvable.');
  return evenement;
}

// Vendus, en sélection et libres, siège par siège. Une sélection expirée ne bloque plus rien : le siège
// compte comme libre.
function calculerVentes(evenement) {
  const reservationParSiege = new Map(evenement.reservations.map((r) => [r.siegeId, r]));
  const sieges = evenement.salle.sieges
    .map((s) => {
      const r = reservationParSiege.get(s.id);
      const siege = {
        id: s.id,
        rangee: s.numeroRangee,
        colonne: s.numeroColonne,
        sectionId: s.sectionId ?? null,
        prix: prixSiege(s, evenement.tarif),
      };
      if (!r) return { ...siege, etat: 'libre' };
      // La réservation et son spectateur servent à l'annulation par l'organisateur (#14).
      return {
        ...siege,
        etat: r.statut === 'confirmee' ? 'vendu' : 'en_selection',
        reservation: { id: r.id, spectateur: r.spectateur },
      };
    })
    .sort((a, b) => a.rangee - b.rangee || a.colonne - b.colonne);

  const compter = (etat) => sieges.filter((s) => s.etat === etat).length;
  const vendus = compter('vendu');
  const tarif = evenement.tarif === null || evenement.tarif === undefined ? null : Number(evenement.tarif);

  return {
    // description et afficheUrl servent à dupliquer l'événement pour une nouvelle séance (#23).
    evenement: {
      id: evenement.id,
      titre: evenement.titre,
      description: evenement.description ?? null,
      afficheUrl: evenement.afficheUrl ?? null,
      dateHeure: evenement.dateHeure,
      tarif,
    },
    salle: { id: evenement.salle.id, nom: evenement.salle.nom },
    totaux: { total: sieges.length, vendus, enSelection: compter('en_selection'), libres: compter('libre') },
    // Chaque place vendue rapporte le prix de sa section, ou le tarif de l'événement hors section (#11).
    recette: tarif === null && evenement.salle.sections.length === 0
      ? null
      : sieges.filter((s) => s.etat === 'vendu').reduce((total, s) => total + (s.prix ?? 0), 0),
    sections: evenement.salle.sections.map(formatSection),
    parSection: statistiquesParSection(sieges, evenement.salle.sections, tarif),
    sieges,
  };
}

// Arrondi au cent : additionner des prix comme 19.99 donne sinon 59.970000000000006.
const arrondirAuCent = (montant) => Math.round(montant * 100) / 100;

// Statistiques de vente par section tarifaire (#22). Seules les places vendues (réservations confirmées)
// comptent, pas les sièges en sélection. Chaque section de la salle a sa ligne, même sans vente (zéro).
// Les sièges hors section sont regroupés dans une ligne « sans section » (id null), présente seulement
// s'il y en a : la somme des revenus redonne ainsi la recette totale.
function statistiquesParSection(sieges, sections, tarif) {
  const ligne = (siegesDeLaLigne, prix) => {
    const vendus = siegesDeLaLigne.filter((s) => s.etat === 'vendu').length;
    return {
      prix,
      total: siegesDeLaLigne.length,
      vendus,
      // Sans prix connu (siège hors section d'un événement sans tarif), le revenu est inconnu, pas zéro.
      revenu: prix === null ? null : arrondirAuCent(vendus * prix),
    };
  };

  const lignes = sections.map((section) => {
    const { id, nom, couleur, prix } = formatSection(section);
    return { id, nom, couleur, ...ligne(sieges.filter((s) => s.sectionId === id), prix) };
  });

  const horsSection = sieges.filter((s) => s.sectionId === null);
  if (horsSection.length > 0) {
    lignes.push({ id: null, nom: null, couleur: null, ...ligne(horsSection, tarif) });
  }
  return lignes;
}

// Tableau de bord des ventes (#13) : réservé à l'organisateur de l'événement.
async function getVentesEvenement(evenementId, organisateurId) {
  const evenement = await chargerEvenementAvecVentes(evenementId);
  if (evenement.organisateurId !== organisateurId) {
    throw httpError(403, "Cet événement n'appartient pas à cet organisateur.");
  }
  return calculerVentes(evenement);
}

// Vérification légère (sans charger sièges/réservations) pour autoriser l'abonnement aux ventes en
// direct d'un événement (#35) : le socket ne doit rejoindre la diffusion que s'il en est l'organisateur.
async function getOrganisateurId(evenementId) {
  const evenement = await prisma.evenement.findUnique({ where: { id: evenementId }, select: { organisateurId: true } });
  return evenement?.organisateurId ?? null;
}

module.exports = {
  getAllEvenements,
  createEvenement,
  getPlanSalle,
  getVentesEvenement,
  getOrganisateurId,
  chargerEvenementAvecVentes,
  calculerVentes,
  uploadAffiche
};
