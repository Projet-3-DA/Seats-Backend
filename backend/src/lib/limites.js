// Limites par spectateur et par événement (#176), pour qu'une seule personne ne bloque pas la salle.
// Billets : sièges réservés (non annulés) + sièges en cours de sélection, tous onglets et appareils confondus.
// Transactions : confirmations de réservation, annulées comprises (à confirmer en équipe).
const MAX_BILLETS = 8;
const MAX_TRANSACTIONS = 3;

const MESSAGE_LIMITE_BILLETS = `Vous avez atteint la limite de ${MAX_BILLETS} billets pour cet événement (sièges réservés et sélectionnés compris).`;
const MESSAGE_LIMITE_TRANSACTIONS = `Vous avez atteint la limite de ${MAX_TRANSACTIONS} réservations confirmées pour cet événement.`;

module.exports = { MAX_BILLETS, MAX_TRANSACTIONS, MESSAGE_LIMITE_BILLETS, MESSAGE_LIMITE_TRANSACTIONS };
