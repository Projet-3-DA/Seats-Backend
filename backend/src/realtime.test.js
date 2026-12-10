const http = require('http');
const jwt = require('jsonwebtoken');
const { io: connecter } = require('socket.io-client');
const realtime = require('./realtime');
const { jwtSecret } = require('./config/env');

let serveur;
let ioServeur;
let url;
const clients = [];
// Remplace la vraie vérification (server.js l'injecte avec evenementsService.getOrganisateurId, qui a
// besoin de Prisma) : realtime.js n'a ainsi jamais besoin du client Prisma généré pour être testé.
const verifierProprietaireEvenement = jest.fn();

beforeAll((done) => {
  serveur = http.createServer();
  ioServeur = realtime.init(serveur, { verifierProprietaireEvenement });
  serveur.listen(0, () => {
    url = `http://localhost:${serveur.address().port}`;
    done();
  });
});

afterEach(() => clients.splice(0).forEach((c) => c.close()));
afterAll(() => ioServeur.close());

function client(userId, role = 'spectateur') {
  const c = connecter(url, { auth: { token: jwt.sign({ userId, role }, jwtSecret) } });
  clients.push(c);
  return c;
}
const attendre = (c, evt) => new Promise((resolve) => c.once(evt, resolve));
const emettre = (c, evt, data) => new Promise((resolve) => c.emit(evt, data, resolve));

describe('sélection de sièges en temps réel (#8, #31, #32)', () => {
  it('diffuse la sélection, bloque les autres, puis libère à la déconnexion', async () => {
    const a = client(1);
    const b = client(2);
    a.emit('plan:rejoindre', 7);
    b.emit('plan:rejoindre', 7);
    await Promise.all([attendre(a, 'plan:selections'), attendre(b, 'plan:selections')]);

    const vuParB = attendre(b, 'siege:selectionne');
    await expect(emettre(a, 'siege:selectionner', { evenementId: 7, siegeId: 101 })).resolves.toEqual({ ok: true, delaiMs: realtime.PLAFOND_SELECTION_MS });
    await expect(vuParB).resolves.toEqual({ siegeId: 101 });

    expect((await emettre(b, 'siege:selectionner', { evenementId: 7, siegeId: 101 })).ok).toBe(false);
    expect(realtime.estSelectionneParAutre(7, [101], 2)).toBe(true);
    expect(realtime.estSelectionneParAutre(7, [101], 1)).toBe(false);
    // Détenteur : confirmation valable (#164). Un autre spectateur : refusée, même sans conflit (#31/#32).
    expect(realtime.tientSelection(7, [101], 1)).toBe(true);
    expect(realtime.tientSelection(7, [101], 2)).toBe(false);

    // Un nouvel arrivant voit le siège déjà en sélection.
    const c = client(3);
    c.emit('plan:rejoindre', 7);
    await expect(attendre(c, 'plan:selections')).resolves.toEqual({ siegeIds: [101] });

    const libere = attendre(b, 'siege:libere');
    a.close();
    await expect(libere).resolves.toEqual({ siegeId: 101 });
    expect(realtime.estSelectionneParAutre(7, [101], 2)).toBe(false);
    // Déconnecté : sa confirmation ne serait plus valable non plus (#164).
    expect(realtime.tientSelection(7, [101], 1)).toBe(false);
  });

  it('refuse la sélection à un visiteur non connecté', async () => {
    const anonyme = connecter(url);
    clients.push(anonyme);
    expect((await emettre(anonyme, 'siege:selectionner', { evenementId: 7, siegeId: 102 })).ok).toBe(false);
  });
});

describe('plafond global de la sélection (#163, #169)', () => {
  // Serveur à part, avec un plafond de 1,2 s et de vrais minuteurs : de faux minuteurs qui sautent
  // 2 minutes déclencheraient aussi le battement de cœur de Socket.IO et couperaient les clients.
  const PLAFOND_MS = 1200;
  let rt;
  let serveurPlafond;
  let ioPlafond;
  let urlPlafond;
  const dormir = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  beforeAll((done) => {
    jest.isolateModules(() => {
      rt = require('./realtime');
    });
    serveurPlafond = http.createServer();
    ioPlafond = rt.init(serveurPlafond, { plafondMs: PLAFOND_MS });
    serveurPlafond.listen(0, () => {
      urlPlafond = `http://localhost:${serveurPlafond.address().port}`;
      done();
    });
  });
  afterAll(() => ioPlafond.close());

  async function spectateurSurPlan(userId, evenementId) {
    const c = connecter(urlPlafond, { auth: { token: jwt.sign({ userId, role: 'spectateur' }, jwtSecret) } });
    clients.push(c);
    c.emit('plan:rejoindre', evenementId);
    await attendre(c, 'plan:selections');
    return c;
  }
  const selectionner = (c, evenementId, siegeId) => emettre(c, 'siege:selectionner', { evenementId, siegeId });

  it('la valeur réelle du plafond est de 2 minutes (#169)', () => {
    expect(realtime.PLAFOND_SELECTION_MS).toBe(2 * 60_000);
  });

  it('libère toute la sélection une fois le plafond atteint, même un siège ajouté juste avant, et prévient le spectateur', async () => {
    const a = await spectateurSurPlan(1, 30);
    const b = await spectateurSurPlan(2, 30);
    const plafond = attendre(a, 'selection:plafond');
    const liberesVusParB = [];
    b.on('siege:libere', ({ siegeId }) => liberesVusParB.push(siegeId));

    await selectionner(a, 30, 301);
    await dormir(400);
    await selectionner(a, 30, 302);
    await dormir(600); // ~1 s : le dernier siège est ajouté juste avant le plafond
    await selectionner(a, 30, 303);
    expect(rt.estSelectionneParAutre(30, [301, 302, 303], 2)).toBe(true);

    await expect(plafond).resolves.toEqual({ evenementId: 30, siegeIds: [301, 302, 303] });
    expect(rt.estSelectionneParAutre(30, [301], 2)).toBe(false);
    expect(rt.estSelectionneParAutre(30, [302], 2)).toBe(false);
    expect(rt.estSelectionneParAutre(30, [303], 2)).toBe(false);
    // Plafond atteint : une confirmation arrivée après coup est refusée (#164), même si personne d'autre
    // n'a repris les sièges depuis.
    expect(rt.tientSelection(30, [301, 302, 303], 1)).toBe(false);
    await dormir(100);
    expect(liberesVusParB).toEqual(expect.arrayContaining([301, 302, 303]));
  });

  it("n'envoie le message du plafond qu'au spectateur concerné", async () => {
    const a = await spectateurSurPlan(1, 31);
    const b = await spectateurSurPlan(2, 31);
    let recuParB = false;
    b.on('selection:plafond', () => {
      recuParB = true;
    });

    await selectionner(a, 31, 311);
    await attendre(a, 'selection:plafond');
    await dormir(100);
    expect(recuParB).toBe(false);
  });

  it('repart de zéro quand le spectateur ne tient plus aucun siège', async () => {
    const a = await spectateurSurPlan(1, 32);
    let plafondRecu = false;
    a.on('selection:plafond', () => {
      plafondRecu = true;
    });

    await selectionner(a, 32, 321);
    const libere = attendre(a, 'siege:libere');
    a.emit('siege:deselectionner', { evenementId: 32, siegeId: 321 });
    await libere;

    await dormir(900);
    await selectionner(a, 32, 322); // nouveau plafond, qui part d'ici
    await dormir(600); // ~1,5 s depuis le premier siège : l'ancien plafond aurait déjà tout libéré

    expect(plafondRecu).toBe(false);
    expect(rt.estSelectionneParAutre(32, [322], 2)).toBe(true);
  });

  it('repart de zéro après une réservation confirmée', async () => {
    const a = await spectateurSurPlan(1, 33);
    let plafondRecu = false;
    a.on('selection:plafond', () => {
      plafondRecu = true;
    });

    await selectionner(a, 33, 331);
    rt.diffuserReserves(33, [331]);
    // Déjà réservé : une confirmation en double pour ce siège n'est plus valable (#164).
    expect(rt.tientSelection(33, [331], 1)).toBe(false);
    await dormir(900);
    await selectionner(a, 33, 332);
    await dormir(600);

    expect(plafondRecu).toBe(false);
    expect(rt.estSelectionneParAutre(33, [332], 2)).toBe(true);
  });
});

describe('plafond de 2 minutes, seule limite de temps de la sélection (#169)', () => {
  // Vrai plafond de 2 minutes, avec de faux minuteurs : le battement de cœur de Socket.IO est repoussé à
  // 10 min sur ce serveur, sinon sauter 2 minutes ferait tomber le ping et couperait le client.
  let rt;
  let serveurFaux;
  let ioFaux;
  let urlFaux;
  const PLAFOND = 2 * 60_000;

  beforeAll((done) => {
    jest.isolateModules(() => {
      rt = require('./realtime');
    });
    serveurFaux = http.createServer();
    ioFaux = rt.init(serveurFaux);
    ioFaux.engine.opts.pingInterval = 10 * 60_000;
    ioFaux.engine.opts.pingTimeout = 10 * 60_000;
    serveurFaux.listen(0, () => {
      urlFaux = `http://localhost:${serveurFaux.address().port}`;
      done();
    });
  });
  afterEach(() => jest.useRealTimers());
  afterAll(() => ioFaux.close());

  async function spectateurSurPlan(userId, evenementId) {
    const c = connecter(urlFaux, { auth: { token: jwt.sign({ userId, role: 'spectateur' }, jwtSecret) } });
    clients.push(c);
    c.emit('plan:rejoindre', evenementId);
    await attendre(c, 'plan:selections');
    return c;
  }
  const selectionner = (c, evenementId, siegeId) => emettre(c, 'siege:selectionner', { evenementId, siegeId });

  it('renvoie au client le temps restant avant le plafond, sans le relancer pour un nouveau siège', async () => {
    const a = await spectateurSurPlan(1, 60);
    jest.useFakeTimers({ advanceTimers: true });

    expect(await selectionner(a, 60, 601)).toEqual({ ok: true, delaiMs: PLAFOND });
    jest.advanceTimersByTime(30_000);
    // Ajouté 30 s plus tard : il reste ~90 s pour toute la sélection, pas 2 minutes de nouveau. L'horloge
    // avance aussi en vrai temps (advanceTimers: true) : on tolère quelques centaines de millisecondes.
    const { delaiMs } = await selectionner(a, 60, 602);
    expect(delaiMs).toBeLessThanOrEqual(PLAFOND - 30_000);
    expect(delaiMs).toBeGreaterThan(PLAFOND - 30_000 - 1000);
  });

  it("n'a plus de délai de 60 s : la sélection tient jusqu'au plafond, puis tout est libéré avec un seul message", async () => {
    const a = await spectateurSurPlan(1, 61);
    const b = await spectateurSurPlan(2, 61);
    let liberesGroupes = 0;
    a.on('sieges:liberes', () => {
      liberesGroupes += 1;
    });
    const liberesVusParB = [];
    b.on('siege:libere', ({ siegeId }) => liberesVusParB.push(siegeId));
    jest.useFakeTimers({ advanceTimers: true });

    await selectionner(a, 61, 611);
    jest.advanceTimersByTime(50_000);
    await selectionner(a, 61, 612);
    jest.advanceTimersByTime(60_000); // 110 s : l'ancien délai de 60 s aurait déjà libéré 611
    expect(rt.estSelectionneParAutre(61, [611], 2)).toBe(true);
    expect(rt.estSelectionneParAutre(61, [612], 2)).toBe(true);

    const plafond = attendre(a, 'selection:plafond');
    jest.advanceTimersByTime(10_000); // 2 minutes depuis le premier siège
    await expect(plafond).resolves.toEqual({ evenementId: 61, siegeIds: [611, 612] });
    expect(rt.estSelectionneParAutre(61, [611, 612], 2)).toBe(false);

    jest.useRealTimers();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(liberesVusParB).toEqual(expect.arrayContaining([611, 612]));
    expect(liberesGroupes).toBe(0); // plus d'expiration séparée : seul `selection:plafond` prévient
  });

  it('réserver un siège ne relance pas le plafond tant que le spectateur en tient un autre (#162)', async () => {
    // Même spectateur, deux onglets : deux sockets, un seul userId.
    const a = await spectateurSurPlan(1, 62);
    const b = await spectateurSurPlan(1, 62);
    jest.useFakeTimers({ advanceTimers: true });

    await selectionner(a, 62, 621);
    jest.advanceTimersByTime(20_000);
    await selectionner(b, 62, 622);
    rt.diffuserReserves(62, [621]); // confirmation REST de 621, 622 reste tenu depuis l'autre onglet

    const plafond = attendre(b, 'selection:plafond');
    jest.advanceTimersByTime(PLAFOND - 20_000); // 2 minutes depuis 621, pas depuis 622
    await expect(plafond).resolves.toEqual({ evenementId: 62, siegeIds: [622] });
    expect(rt.estSelectionneParAutre(62, [622], 2)).toBe(false);
  });

  it('une reconnexion qui a tout libéré fait repartir le plafond de zéro', async () => {
    const a = await spectateurSurPlan(1, 63);
    const b = await spectateurSurPlan(1, 63);
    jest.useFakeTimers({ advanceTimers: true });

    await selectionner(a, 63, 631);
    const vuParB = attendre(b, 'siege:libere');
    a.close(); // la déconnexion libère 631 : plus aucun siège tenu
    await expect(vuParB).resolves.toEqual({ siegeId: 631 });

    jest.advanceTimersByTime(40_000);
    expect(await selectionner(b, 63, 632)).toEqual({ ok: true, delaiMs: PLAFOND });
    jest.advanceTimersByTime(PLAFOND - 40_000); // 2 minutes depuis 631 : l'ancien plafond ne joue plus
    expect(rt.estSelectionneParAutre(63, [632], 2)).toBe(true);

    const plafond = attendre(b, 'selection:plafond');
    jest.advanceTimersByTime(40_000); // 2 minutes depuis 632
    await expect(plafond).resolves.toEqual({ evenementId: 63, siegeIds: [632] });
  });
});

describe('diffusion des ventes en direct (#35)', () => {
  it("l'organisateur propriétaire rejoint et reçoit les ventes poussées", async () => {
    verifierProprietaireEvenement.mockResolvedValue(7);
    const organisateur = client(7, 'organisateur');
    await expect(emettre(organisateur, 'ventes:rejoindre', 50)).resolves.toEqual({ ok: true });

    const ventes = { totaux: { total: 10, vendus: 1, enSelection: 0, libres: 9 } };
    const recu = attendre(organisateur, 'ventes:maj');
    realtime.diffuserVentes(50, ventes);

    await expect(recu).resolves.toEqual(ventes);
  });

  it("refuse un organisateur qui n'est pas propriétaire de l'événement", async () => {
    verifierProprietaireEvenement.mockResolvedValue(7);
    const autreOrganisateur = client(8, 'organisateur');

    await expect(emettre(autreOrganisateur, 'ventes:rejoindre', 50)).resolves.toEqual({
      ok: false,
      error: "Cet événement ne vous appartient pas.",
    });
  });

  it('refuse un spectateur', async () => {
    const spectateur = client(1, 'spectateur');
    await expect(emettre(spectateur, 'ventes:rejoindre', 50)).resolves.toEqual({
      ok: false,
      error: 'Réservé aux organisateurs connectés.',
    });
    expect(verifierProprietaireEvenement).not.toHaveBeenCalled();
  });

  it("ne diffuse pas à un simple visiteur du plan de salle (room publique distincte)", async () => {
    const visiteurPlan = client(2, 'spectateur');
    visiteurPlan.emit('plan:rejoindre', 50);
    await attendre(visiteurPlan, 'plan:selections');

    let recu = false;
    visiteurPlan.on('ventes:maj', () => {
      recu = true;
    });
    realtime.diffuserVentes(50, { totaux: {} });

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(recu).toBe(false);
  });

  it("ne diffuse pas aux organisateurs d'un autre événement", async () => {
    verifierProprietaireEvenement.mockResolvedValue(7);
    const organisateur = client(7, 'organisateur');
    await emettre(organisateur, 'ventes:rejoindre', 51);

    let recu = false;
    organisateur.on('ventes:maj', () => {
      recu = true;
    });
    realtime.diffuserVentes(50, { totaux: {} });

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(recu).toBe(false);
  });
});

describe('nombre de personnes qui consultent le plan (#145)', () => {
  // Attend que `c` reçoive pour cet événement le nombre attendu (ou, sans nombre, le prochain nombre).
  // Les diffusions précédentes peuvent encore arriver : on les ignore au lieu de les prendre pour la réponse.
  function prochainNombre(c, evenementId, attendu) {
    return new Promise((resolve) => {
      const ecouter = (donnees) => {
        if (donnees.evenementId !== evenementId) return;
        if (attendu !== undefined && donnees.nombre !== attendu) return;
        c.off('plan:consultations', ecouter);
        resolve(donnees);
      };
      c.on('plan:consultations', ecouter);
    });
  }
  // Rejoint le plan et attend la réponse du serveur (le nombre diffusé à toute la room).
  async function rejoindre(c, evenementId) {
    const recu = prochainNombre(c, evenementId);
    c.emit('plan:rejoindre', evenementId);
    return recu;
  }

  it('compte chaque arrivée et la diffuse à ceux qui regardent déjà', async () => {
    const a = client(501);
    await expect(rejoindre(a, 900)).resolves.toEqual({ evenementId: 900, nombre: 1 });

    const vuParA = prochainNombre(a, 900, 2);
    const b = client(502);
    await expect(rejoindre(b, 900)).resolves.toEqual({ evenementId: 900, nombre: 2 });
    await expect(vuParA).resolves.toEqual({ evenementId: 900, nombre: 2 });
    expect(realtime.nombreConsultations(900)).toBe(2);
  });

  it('retire celui qui quitte le plan, puis celui qui se déconnecte', async () => {
    const a = client(511);
    const b = client(512);
    const c = client(513);
    await rejoindre(a, 901);
    await rejoindre(b, 901);
    await rejoindre(c, 901);
    // Laisse arriver chez `a` les nombres diffusés aux arrivées de b et c avant d'écouter le départ.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(realtime.nombreConsultations(901)).toBe(3);

    let vuParA = prochainNombre(a, 901, 2);
    b.emit('plan:quitter', 901);
    await expect(vuParA).resolves.toEqual({ evenementId: 901, nombre: 2 });

    vuParA = prochainNombre(a, 901, 1);
    c.close();
    await expect(vuParA).resolves.toEqual({ evenementId: 901, nombre: 1 });
    expect(realtime.nombreConsultations(901)).toBe(1);
  });

  it('compte une seule fois un compte ouvert dans plusieurs onglets, tant qu’il lui en reste un', async () => {
    const autre = client(521);
    await rejoindre(autre, 902);
    const onglet1 = client(522);
    const onglet2 = client(522);
    await rejoindre(onglet1, 902);
    await expect(rejoindre(onglet2, 902)).resolves.toEqual({ evenementId: 902, nombre: 2 });

    // Fermer un des deux onglets ne change rien : le compte est toujours sur le plan.
    onglet1.close();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(realtime.nombreConsultations(902)).toBe(2);

    const vuParAutre = prochainNombre(autre, 902, 1);
    onglet2.close();
    await expect(vuParAutre).resolves.toEqual({ evenementId: 902, nombre: 1 });
  });

  it('compte chaque visiteur anonyme séparément, et un plan sans personne revient à 0', async () => {
    const anonyme1 = connecter(url);
    const anonyme2 = connecter(url);
    clients.push(anonyme1, anonyme2);
    await rejoindre(anonyme1, 903);
    await expect(rejoindre(anonyme2, 903)).resolves.toEqual({ evenementId: 903, nombre: 2 });

    anonyme1.close();
    anonyme2.close();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(realtime.nombreConsultations(903)).toBe(0);
  });

  it('ne compte que le plan consulté, et ignore un identifiant mal formé', async () => {
    const a = client(531);
    const b = client(532);
    await rejoindre(a, 904);
    await rejoindre(b, 905);
    b.emit('plan:rejoindre', '904');
    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(realtime.nombreConsultations(904)).toBe(1);
    expect(realtime.nombreConsultations(905)).toBe(1);
  });

  it("n'envoie que le nombre : ni identifiant, ni nom, ni courriel", async () => {
    const a = client(541);
    const recu = await rejoindre(a, 906);
    expect(Object.keys(recu).sort()).toEqual(['evenementId', 'nombre']);
    expect(JSON.stringify(recu)).not.toMatch(/541/);
  });
});

describe('limite de 8 billets et 3 transactions par événement (#176)', () => {
  // Serveur à part, avec le compte en base injecté : billets réservés et transactions déjà confirmées.
  let rt;
  let serveurLimites;
  let ioLimites;
  let urlLimites;
  const compterReservations = jest.fn();

  beforeAll((done) => {
    jest.isolateModules(() => {
      rt = require('./realtime');
    });
    serveurLimites = http.createServer();
    ioLimites = rt.init(serveurLimites, { compterReservations });
    serveurLimites.listen(0, () => {
      urlLimites = `http://localhost:${serveurLimites.address().port}`;
      done();
    });
  });
  afterAll(() => ioLimites.close());
  beforeEach(() => compterReservations.mockResolvedValue({ billets: 0, transactions: 0 }));

  // Un onglet du spectateur, déjà sur le plan, avec le premier quota que le serveur lui envoie.
  async function onglet(userId, evenementId) {
    const c = connecter(urlLimites, { auth: { token: jwt.sign({ userId, role: 'spectateur' }, jwtSecret) } });
    clients.push(c);
    const quota = attendre(c, 'quota:maj');
    c.emit('plan:rejoindre', evenementId);
    await attendre(c, 'plan:selections');
    return { c, quota: await quota };
  }
  const selectionner = (c, evenementId, siegeId) => emettre(c, 'siege:selectionner', { evenementId, siegeId });

  it('accepte le 8e siège et refuse le 9e, en comptant les sièges déjà réservés', async () => {
    compterReservations.mockResolvedValue({ billets: 5, transactions: 1 });
    const { c, quota } = await onglet(1, 40);
    expect(quota).toEqual({ evenementId: 40, billetsRestants: 3, transactionsRestantes: 2, maxBillets: 8, maxTransactions: 3 });
    expect(compterReservations).toHaveBeenCalledWith(40, 1);

    for (const siegeId of [401, 402, 403]) {
      expect((await selectionner(c, 40, siegeId)).ok).toBe(true); // 6e, 7e puis 8e billet
    }
    await expect(selectionner(c, 40, 404)).resolves.toEqual({
      ok: false,
      error: 'Vous avez atteint la limite de 8 billets pour cet événement (sièges réservés et sélectionnés compris).',
    });
    expect(rt.estSelectionneParAutre(40, [404], 2)).toBe(false);
  });

  it('compte ensemble les sièges sélectionnés dans deux onglets, même envoyés en même temps', async () => {
    const { c: onglet1 } = await onglet(2, 41);
    const { c: onglet2 } = await onglet(2, 41);

    // 9 sélections lancées d'un coup, réparties sur les deux onglets : exactement 8 passent.
    const reponses = await Promise.all(
      [411, 412, 413, 414, 415, 416, 417, 418, 419].map((siegeId, i) =>
        selectionner(i % 2 === 0 ? onglet1 : onglet2, 41, siegeId),
      ),
    );
    expect(reponses.filter((r) => r.ok)).toHaveLength(8);
    expect(reponses.filter((r) => !r.ok)[0].error).toMatch(/limite de 8 billets/);

    // Libérer un siège dans un onglet en rend un à l'autre.
    const tenu = [411, 412, 413, 414, 415, 416, 417, 418, 419].find((id, i) => reponses[i].ok && i % 2 === 0);
    const quotaVuParOnglet2 = attendre(onglet2, 'quota:maj');
    onglet1.emit('siege:deselectionner', { evenementId: 41, siegeId: tenu });
    await expect(quotaVuParOnglet2).resolves.toMatchObject({ evenementId: 41, billetsRestants: 1 });
    expect((await selectionner(onglet2, 41, 420)).ok).toBe(true);
  });

  it('envoie le quota à jour à tous les onglets du spectateur, et à lui seul', async () => {
    const { c: onglet1 } = await onglet(3, 42);
    const { c: onglet2 } = await onglet(3, 42);
    const { c: autre } = await onglet(4, 42);
    let recuParAutre = false;
    autre.on('quota:maj', () => {
      recuParAutre = true;
    });

    const vuParOnglet2 = attendre(onglet2, 'quota:maj');
    await selectionner(onglet1, 42, 421);
    await expect(vuParOnglet2).resolves.toMatchObject({ billetsRestants: 7, transactionsRestantes: 3 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(recuParAutre).toBe(false);
  });

  it('refuse toute sélection après 3 transactions confirmées', async () => {
    compterReservations.mockResolvedValue({ billets: 3, transactions: 3 });
    const { c, quota } = await onglet(5, 43);
    expect(quota).toMatchObject({ billetsRestants: 5, transactionsRestantes: 0 });

    await expect(selectionner(c, 43, 431)).resolves.toEqual({
      ok: false,
      error: 'Vous avez atteint la limite de 3 réservations confirmées pour cet événement.',
    });
  });

  it('refuse la sélection sans rien bloquer si le compte en base échoue', async () => {
    compterReservations.mockRejectedValue(new Error('base injoignable'));
    const c = connecter(urlLimites, { auth: { token: jwt.sign({ userId: 6, role: 'spectateur' }, jwtSecret) } });
    clients.push(c);
    c.emit('plan:rejoindre', 44);
    await attendre(c, 'plan:selections');

    expect((await selectionner(c, 44, 441)).ok).toBe(false);
    expect(rt.estSelectionneParAutre(44, [441], 7)).toBe(false);
  });

  it('diffuserQuota envoie le compte relu en base, après une réservation ou une annulation', async () => {
    const { c } = await onglet(8, 45);
    compterReservations.mockResolvedValue({ billets: 2, transactions: 1 });
    const quota = attendre(c, 'quota:maj');
    await rt.diffuserQuota(45, 8);
    await expect(quota).resolves.toMatchObject({ billetsRestants: 6, transactionsRestantes: 2 });
  });
});

describe("siège libéré par l'annulation d'une réservation (#12, #14)", () => {
  const dormir = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // Un client déjà sur le plan de l'événement (dans sa room).
  async function surLePlan(userId, evenementId) {
    const c = client(userId);
    c.emit('plan:rejoindre', evenementId);
    await attendre(c, 'plan:selections');
    return c;
  }

  it("l'annonce à tous ceux qui regardent le plan de l'événement, et à eux seuls", async () => {
    const a = await surLePlan(1, 71);
    const b = await surLePlan(2, 71);
    const ailleurs = await surLePlan(3, 72);
    let recuAilleurs = false;
    ailleurs.on('sieges:annules', () => {
      recuAilleurs = true;
    });
    const recus = Promise.all([attendre(a, 'sieges:annules'), attendre(b, 'sieges:annules')]);

    realtime.diffuserAnnules(71, [711]);

    await expect(recus).resolves.toEqual([{ siegeIds: [711] }, { siegeIds: [711] }]);
    await dormir(100);
    expect(recuAilleurs).toBe(false);
  });
});
