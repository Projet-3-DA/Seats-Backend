const reservationsService = require('./reservations.service');
const { validateReserverSieges, validateAnnulation } = require('./reservations.validation');
const realtime = require('../../realtime');
const evenementsService = require('../evenements/evenements.service');

// Recalcule les ventes de l'événement et les pousse à qui regarde le plan ou le tableau de bord (#35).
// Best-effort : un souci ici ne doit jamais faire échouer la réservation/l'annulation elle-même.
async function diffuserVentesMaj(evenementId) {
  try {
    const evenement = await evenementsService.chargerEvenementAvecVentes(evenementId);
    realtime.diffuserVentes(evenementId, evenementsService.calculerVentes(evenement));
  } catch {
    // Pas de panique : le tableau de bord se rattrapera au prochain rafraîchissement manuel.
  }
}

async function getReservations(req, res, next) {
  try {
    const list = await reservationsService.getReservationsByUser(req.user.id);
    res.json({ success: true, data: list });
  } catch (error) {
    next(error);
  }
}

async function reserverSieges(req, res, next) {
  try {
    const validationError = validateReserverSieges(req.body);
    if (validationError) {
      return res.status(400).json({ success: false, error: validationError });
    }
    const { evenementId, siegeIds } = req.body;
    if (realtime.estSelectionneParAutre(evenementId, siegeIds, req.user.id)) {
      return res.status(409).json({ success: false, error: 'Un ou plusieurs sièges sont en cours de sélection par quelqu\'un d\'autre.' });
    }
    if (!realtime.tientSelection(evenementId, siegeIds, req.user.id)) {
      return res.status(410).json({ success: false, error: 'Le délai de sélection est écoulé : veuillez resélectionner vos sièges.' });
    }
    const reservations = await reservationsService.reserverSieges({
      spectateurId: req.user.id,
      evenementId,
      siegeIds,
    });
    realtime.diffuserReserves(evenementId, siegeIds);
    // Billets et transactions restants (#176), à jour dans tous les onglets du spectateur.
    await realtime.diffuserQuota(evenementId, req.user.id);
    await diffuserVentesMaj(evenementId);
    res.status(201).json({ success: true, data: reservations });
  } catch (error) {
    next(error);
  }
}

async function annulerReservation(req, res, next) {
  try {
    const reservationId = Number(req.params.id);
    if (!Number.isInteger(reservationId)) {
      return res.status(400).json({ success: false, error: 'id invalide' });
    }
    const validationError = validateAnnulation(req.body);
    if (validationError) {
      return res.status(400).json({ success: false, error: validationError });
    }
    const reservation = await reservationsService.annulerReservation({
      reservationId,
      organisateurId: req.user.id,
      motif: req.body?.motif?.trim(),
    });
    // Le siège redevient libre sur les plans ouverts.
    realtime.diffuserAnnules(reservation.evenementId, [reservation.siegeId]);
    // Un siège annulé ne compte plus dans les billets du spectateur (#176).
    await realtime.diffuserQuota(reservation.evenementId, reservation.spectateurId);
    await diffuserVentesMaj(reservation.evenementId);
    res.json({ success: true, data: reservation });
  } catch (error) {
    next(error);
  }
}

async function annulerMaReservation(req, res, next) {
  try {
    const reservationId = Number(req.params.id);
    if (!Number.isInteger(reservationId)) {
      return res.status(400).json({ success: false, error: 'id invalide' });
    }
    const validationError = validateAnnulation(req.body);
    if (validationError) {
      return res.status(400).json({ success: false, error: validationError });
    }
    const reservation = await reservationsService.annulerMaReservation({
      reservationId,
      spectateurId: req.user.id,
      motif: req.body?.motif?.trim(),
    });
    // Le siège redevient libre sur les plans ouverts.
    realtime.diffuserAnnules(reservation.evenementId, [reservation.siegeId]);
    // Un siège annulé ne compte plus dans les billets du spectateur (#176).
    await realtime.diffuserQuota(reservation.evenementId, reservation.spectateurId);
    await diffuserVentesMaj(reservation.evenementId);
    res.json({ success: true, data: reservation });
  } catch (error) {
    next(error);
  }
}

module.exports = {
  getReservations,
  reserverSieges,
  annulerReservation,
  annulerMaReservation,
};
