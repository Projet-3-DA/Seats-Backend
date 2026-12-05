jest.mock('../../lib/prisma');

const prisma = require('../../lib/prisma');
const { getAllEvenements, createEvenement, getPlanSalle, getVentesEvenement } = require('./evenements.service');

// "refuse une date passée" et "refuse la publication sans salle attribuée" sont couverts, mais dans
// evenements.validation.test.js (c'est validateCreateEvenement qui s'en charge, avant que le service
// soit appelé) — pas de nouveau todo ici pour éviter la confusion sur la couche.
it.todo('getAllEvenements() peut être filtré par date ou par lieu, filtres combinables (#21)');
it.todo('getAllEvenements() peut être dupliqué pour créer rapidement une nouvelle séance (#23)');

describe('getAllEvenements', () => {
  it('liste les evenements avec leur salle', async () => {
    const rows = [{ id: 1, titre: 'Concert', salle: { id: 1, nom: 'Salle A' } }];
    prisma.evenement.findMany.mockResolvedValue(rows);

    await expect(getAllEvenements()).resolves.toEqual(rows);
    expect(prisma.evenement.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ include: { salle: true } }),
    );
  });

  it('ne retourne que les événements à venir, du plus proche au plus lointain (#4, #82)', async () => {
    prisma.evenement.findMany.mockResolvedValue([]);

    const avant = Date.now();
    await getAllEvenements();
    const apres = Date.now();

    const { where, orderBy } = prisma.evenement.findMany.mock.calls[0][0];
    const limite = where.dateHeure.gt.getTime();
    expect(limite).toBeGreaterThanOrEqual(avant);
    expect(limite).toBeLessThanOrEqual(apres);
    expect(orderBy).toEqual({ dateHeure: 'asc' });
  });
});

describe('createEvenement', () => {
  const data = { organisateurId: 1, salleId: 19, titre: 'Concert', dateHeure: new Date(), tarif: 25 };

  it('crée un evenement quand la salle existe et appartient à l\'organisateur', async () => {
    const created = { id: 1, ...data };
    prisma.salle.findUnique.mockImplementation(async (args) => {
      expect(args).toEqual({ where: { id: 19 } });
      return { id: 19, organisateurId: 1 };
    });
    prisma.evenement.create.mockResolvedValue(created);

    await expect(createEvenement(data)).resolves.toEqual(created);
    expect(prisma.evenement.create).toHaveBeenCalledWith({ data, include: { salle: true } });
  });

  it("refuse (404) si la salle n'existe pas", async () => {
    prisma.salle.findUnique.mockResolvedValue(null);

    await expect(createEvenement({ ...data, salleId: 999 })).rejects.toMatchObject({ status: 404 });
    expect(prisma.evenement.create).not.toHaveBeenCalled();
  });

  it('refuse (403) si la salle appartient à un autre organisateur', async () => {
    prisma.salle.findUnique.mockResolvedValue({ id: 19, organisateurId: 2 });

    await expect(createEvenement(data)).rejects.toMatchObject({ status: 403 });
  });
});

describe('getPlanSalle', () => {
  it.todo("distingue un siège en_selection par un autre spectateur (#26, #30, #31)");

  it("renvoie null si l'événement n'existe pas", async () => {
    prisma.evenement.findUnique.mockResolvedValue(null);

    await expect(getPlanSalle(999)).resolves.toBeNull();
  });

  it('marque réservés les sièges indisponibles et libres les autres', async () => {
    const dateHeure = new Date('2026-11-05T19:00:00Z');
    prisma.evenement.findUnique.mockResolvedValue({
      id: 1,
      dateHeure,
      salle: {
        id: 19,
        nom: 'Salle A',
        sections: [],
        sieges: [
          { id: 101, numeroRangee: 1, numeroColonne: 1 },
          { id: 102, numeroRangee: 1, numeroColonne: 2 },
        ],
      },
      reservations: [{ siegeId: 101 }],
    });

    await expect(getPlanSalle(1)).resolves.toEqual({
      evenementId: 1,
      dateHeure,
      salle: { id: 19, nom: 'Salle A' },
      sections: [],
      sieges: [
        { id: 101, rangee: 1, colonne: 1, etat: 'reserve', sectionId: null, prix: null },
        { id: 102, rangee: 1, colonne: 2, etat: 'libre', sectionId: null, prix: null },
      ],
    });
  });

  it('charge les réservations confirmées et celles en sélection non expirées', async () => {
    prisma.evenement.findUnique.mockResolvedValue({
      id: 1,
      salle: { id: 19, nom: 'Salle A', sieges: [], sections: [] },
      reservations: [],
    });

    await getPlanSalle(1);

    expect(prisma.evenement.findUnique).toHaveBeenCalledWith({
      where: { id: 1 },
      include: {
        organisateur: { select: { statut: true } },
        salle: { include: { sieges: { include: { section: true } }, sections: true } },
        reservations: {
          where: {
            OR: [
              { statut: 'confirmee' },
              { statut: 'en_selection', delaiExpiration: { gt: expect.any(Date) } },
            ],
          },
          select: { siegeId: true },
        },
      },
    });
  });

  it('ignore les sélections expirées en comparant le délai à la date courante', async () => {
    prisma.evenement.findUnique.mockResolvedValue({
      id: 1,
      salle: { id: 19, nom: 'Salle A', sieges: [], sections: [] },
      reservations: [],
    });

    const avant = Date.now();
    await getPlanSalle(1);
    const apres = Date.now();

    const { where } = prisma.evenement.findUnique.mock.calls[0][0].include.reservations;
    const limite = where.OR[1].delaiExpiration.gt.getTime();
    expect(limite).toBeGreaterThanOrEqual(avant);
    expect(limite).toBeLessThanOrEqual(apres);
  });
});

describe('getVentesEvenement (#13)', () => {
  const evenement = {
    id: 1,
    organisateurId: 7,
    titre: 'Concert',
    dateHeure: new Date('2026-11-05T19:00:00Z'),
    tarif: '25.00', // Prisma renvoie un Decimal : on vérifie qu'il est converti en nombre
    salle: {
      id: 19,
      nom: 'Salle A',
      sections: [],
      sieges: [
        { id: 104, numeroRangee: 2, numeroColonne: 1 },
        { id: 101, numeroRangee: 1, numeroColonne: 1 },
        { id: 102, numeroRangee: 1, numeroColonne: 2 },
        { id: 103, numeroRangee: 1, numeroColonne: 3 },
      ],
    },
    reservations: [
      { id: 1, siegeId: 101, statut: 'confirmee', spectateur: { prenom: 'Ana', nom: 'B', email: 'ana@x.ca' } },
      { id: 3, siegeId: 103, statut: 'confirmee', spectateur: { prenom: 'Léo', nom: 'C', email: 'leo@x.ca' } },
      { id: 2, siegeId: 102, statut: 'en_selection', spectateur: { prenom: 'Zoé', nom: 'D', email: 'zoe@x.ca' } },
    ],
  };

  it('compte les sièges vendus, en sélection et libres, et la recette', async () => {
    prisma.evenement.findUnique.mockResolvedValue(evenement);

    const ventes = await getVentesEvenement(1, 7);

    expect(ventes.totaux).toEqual({ total: 4, vendus: 2, enSelection: 1, libres: 1 });
    expect(ventes.recette).toBe(50);
    expect(ventes.evenement).toEqual({
      id: 1,
      titre: 'Concert',
      description: null,
      afficheUrl: null,
      dateHeure: evenement.dateHeure,
      tarif: 25,
    });
    expect(ventes.salle).toEqual({ id: 19, nom: 'Salle A' });
  });

  it("renvoie la description et l'affiche, pour dupliquer l'événement (#23)", async () => {
    prisma.evenement.findUnique.mockResolvedValue({
      ...evenement,
      description: 'Une soirée de jazz',
      afficheUrl: 'https://exemple.com/jazz.jpg',
    });

    const ventes = await getVentesEvenement(1, 7);

    expect(ventes.evenement).toMatchObject({
      description: 'Une soirée de jazz',
      afficheUrl: 'https://exemple.com/jazz.jpg',
    });
  });

  it("donne l'état de chaque siège, trié par rangée puis colonne", async () => {
    prisma.evenement.findUnique.mockResolvedValue(evenement);

    const { sieges } = await getVentesEvenement(1, 7);

    expect(sieges.map(({ id, rangee, colonne, etat }) => ({ id, rangee, colonne, etat }))).toEqual([
      { id: 101, rangee: 1, colonne: 1, etat: 'vendu' },
      { id: 102, rangee: 1, colonne: 2, etat: 'en_selection' },
      { id: 103, rangee: 1, colonne: 3, etat: 'vendu' },
      { id: 104, rangee: 2, colonne: 1, etat: 'libre' },
    ]);
  });

  it("joint la réservation et le spectateur de chaque siège occupé, pour l'annulation (#14)", async () => {
    prisma.evenement.findUnique.mockResolvedValue(evenement);

    const { sieges } = await getVentesEvenement(1, 7);

    expect(sieges.find((s) => s.id === 101).reservation).toEqual({
      id: 1,
      spectateur: { prenom: 'Ana', nom: 'B', email: 'ana@x.ca' },
    });
    expect(sieges.find((s) => s.id === 104).reservation).toBeUndefined();
  });

  it('ignore les sélections expirées (seules les confirmées et les sélections en cours sont chargées)', async () => {
    prisma.evenement.findUnique.mockResolvedValue(evenement);

    await getVentesEvenement(1, 7);

    const { reservations } = prisma.evenement.findUnique.mock.calls[0][0].include;
    expect(reservations.where).toEqual({
      OR: [
        { statut: 'confirmee' },
        { statut: 'en_selection', delaiExpiration: { gt: expect.any(Date) } },
      ],
    });
  });

  it('renvoie une recette nulle pour un événement sans tarif', async () => {
    prisma.evenement.findUnique.mockResolvedValue({ ...evenement, tarif: null });

    const ventes = await getVentesEvenement(1, 7);

    expect(ventes.recette).toBeNull();
    expect(ventes.evenement.tarif).toBeNull();
  });

  it("refuse (404) si l'événement n'existe pas", async () => {
    prisma.evenement.findUnique.mockResolvedValue(null);

    await expect(getVentesEvenement(999, 7)).rejects.toMatchObject({ status: 404 });
  });

  it("refuse (403) l'événement d'un autre organisateur", async () => {
    prisma.evenement.findUnique.mockResolvedValue(evenement);

    await expect(getVentesEvenement(1, 8)).rejects.toMatchObject({ status: 403 });
  });
});

describe('prix par section (#11)', () => {
  const balcon = { id: 10, nom: 'Balcon', prix: '40.00', couleur: '#f59e0b' };
  const evenement = {
    id: 1,
    organisateurId: 7,
    titre: 'Concert',
    dateHeure: new Date('2099-11-05T19:00:00Z'),
    tarif: '25.00',
    salle: {
      id: 19,
      nom: 'Salle A',
      sections: [balcon],
      sieges: [
        { id: 101, numeroRangee: 1, numeroColonne: 1, sectionId: 10, section: balcon },
        { id: 102, numeroRangee: 1, numeroColonne: 2, sectionId: null, section: null },
        { id: 103, numeroRangee: 1, numeroColonne: 3, sectionId: 10, section: balcon },
      ],
    },
    reservations: [
      { id: 1, siegeId: 101, statut: 'confirmee', spectateur: { prenom: 'A', nom: 'B', email: 'a@b.c' } },
      { id: 2, siegeId: 102, statut: 'confirmee', spectateur: { prenom: 'C', nom: 'D', email: 'c@d.e' } },
    ],
  };

  it("le plan donne le prix de chaque siège : sa section, sinon le tarif de l'événement", async () => {
    prisma.evenement.findUnique.mockResolvedValue(evenement);

    const plan = await getPlanSalle(1);

    expect(plan.sections).toEqual([{ id: 10, nom: 'Balcon', prix: 40, couleur: '#f59e0b' }]);
    expect(plan.sieges.map((s) => [s.id, s.sectionId, s.prix])).toEqual([
      [101, 10, 40],
      [102, null, 25],
      [103, 10, 40],
    ]);
  });

  it('la recette additionne le prix de chaque place vendue', async () => {
    prisma.evenement.findUnique.mockResolvedValue(evenement);

    const ventes = await getVentesEvenement(1, 7);

    expect(ventes.recette).toBe(65); // 40 (balcon) + 25 (tarif de l'événement)
    expect(ventes.sections).toEqual([{ id: 10, nom: 'Balcon', prix: 40, couleur: '#f59e0b' }]);
  });

  it("calcule la recette des sections même si l'événement n'a pas de tarif", async () => {
    prisma.evenement.findUnique.mockResolvedValue({ ...evenement, tarif: null, reservations: [evenement.reservations[0]] });

    const ventes = await getVentesEvenement(1, 7);

    expect(ventes.recette).toBe(40);
  });
});

describe('statistiques de vente par section (#22)', () => {
  const balcon = { id: 10, nom: 'Balcon', prix: '40.00', couleur: '#f59e0b' };
  const parterre = { id: 11, nom: 'Parterre', prix: '19.99', couleur: '#3b82f6' };
  const fosse = { id: 12, nom: 'Fosse', prix: '15.00', couleur: '#22c55e' };
  const spectateur = { prenom: 'A', nom: 'B', email: 'a@b.c' };
  const evenement = {
    id: 1,
    organisateurId: 7,
    titre: 'Concert',
    dateHeure: new Date('2099-11-05T19:00:00Z'),
    tarif: '25.00',
    salle: {
      id: 19,
      nom: 'Salle A',
      sections: [balcon, parterre, fosse],
      sieges: [
        { id: 101, numeroRangee: 1, numeroColonne: 1, sectionId: 10, section: balcon },
        { id: 102, numeroRangee: 1, numeroColonne: 2, sectionId: 10, section: balcon },
        { id: 201, numeroRangee: 2, numeroColonne: 1, sectionId: 11, section: parterre },
        { id: 202, numeroRangee: 2, numeroColonne: 2, sectionId: 11, section: parterre },
        { id: 203, numeroRangee: 2, numeroColonne: 3, sectionId: 11, section: parterre },
        { id: 301, numeroRangee: 3, numeroColonne: 1, sectionId: 12, section: fosse },
        { id: 401, numeroRangee: 4, numeroColonne: 1, sectionId: null, section: null },
        { id: 402, numeroRangee: 4, numeroColonne: 2, sectionId: null, section: null },
      ],
    },
    reservations: [
      { id: 1, siegeId: 101, statut: 'confirmee', spectateur },
      { id: 2, siegeId: 201, statut: 'confirmee', spectateur },
      { id: 3, siegeId: 202, statut: 'confirmee', spectateur },
      { id: 4, siegeId: 203, statut: 'confirmee', spectateur },
      { id: 5, siegeId: 401, statut: 'confirmee', spectateur },
      // En sélection : ne compte pas comme vendu.
      { id: 6, siegeId: 102, statut: 'en_selection', spectateur },
      { id: 7, siegeId: 301, statut: 'en_selection', spectateur },
    ],
  };

  it('donne, par section, les sièges vendus sur le total et le revenu', async () => {
    prisma.evenement.findUnique.mockResolvedValue(evenement);

    const { parSection } = await getVentesEvenement(1, 7);

    expect(parSection).toEqual([
      { id: 10, nom: 'Balcon', couleur: '#f59e0b', prix: 40, total: 2, vendus: 1, revenu: 40 },
      // 3 × 19,99 arrondi au cent (et non 59.970000000000006)
      { id: 11, nom: 'Parterre', couleur: '#3b82f6', prix: 19.99, total: 3, vendus: 3, revenu: 59.97 },
      { id: 12, nom: 'Fosse', couleur: '#22c55e', prix: 15, total: 1, vendus: 0, revenu: 0 },
      { id: null, nom: null, couleur: null, prix: 25, total: 2, vendus: 1, revenu: 25 },
    ]);
  });

  it('ne compte pas les sièges en sélection, et garde à zéro une section sans vente', async () => {
    prisma.evenement.findUnique.mockResolvedValue(evenement);

    const { parSection } = await getVentesEvenement(1, 7);

    // Fosse : son seul siège est en sélection, elle reste affichée avec zéro vente.
    expect(parSection.find((l) => l.id === 12)).toMatchObject({ vendus: 0, revenu: 0 });
    expect(parSection.find((l) => l.id === 10)).toMatchObject({ vendus: 1 });
  });

  it('la somme des revenus par section redonne la recette totale', async () => {
    prisma.evenement.findUnique.mockResolvedValue(evenement);

    const { parSection, recette } = await getVentesEvenement(1, 7);

    const somme = parSection.reduce((total, l) => total + l.revenu, 0);
    expect(somme).toBeCloseTo(recette, 2);
  });

  it("n'ajoute pas de ligne « sans section » si tous les sièges ont une section", async () => {
    const salle = { ...evenement.salle, sieges: evenement.salle.sieges.filter((s) => s.sectionId !== null) };
    prisma.evenement.findUnique.mockResolvedValue({ ...evenement, salle });

    const { parSection } = await getVentesEvenement(1, 7);

    expect(parSection.map((l) => l.id)).toEqual([10, 11, 12]);
  });

  it('une salle sans section donne une seule ligne au tarif de l’événement', async () => {
    const salle = { ...evenement.salle, sections: [], sieges: evenement.salle.sieges.filter((s) => s.sectionId === null) };
    prisma.evenement.findUnique.mockResolvedValue({ ...evenement, salle });

    const { parSection } = await getVentesEvenement(1, 7);

    expect(parSection).toEqual([{ id: null, nom: null, couleur: null, prix: 25, total: 2, vendus: 1, revenu: 25 }]);
  });

  it("le revenu des sièges hors section est inconnu (null) si l'événement n'a pas de tarif", async () => {
    prisma.evenement.findUnique.mockResolvedValue({ ...evenement, tarif: null });

    const { parSection } = await getVentesEvenement(1, 7);

    expect(parSection.find((l) => l.id === null)).toMatchObject({ prix: null, vendus: 1, revenu: null });
    expect(parSection.find((l) => l.id === 10)).toMatchObject({ revenu: 40 });
  });

  it("refuse (403) les statistiques de l'événement d'un autre organisateur", async () => {
    prisma.evenement.findUnique.mockResolvedValue(evenement);

    await expect(getVentesEvenement(1, 8)).rejects.toMatchObject({ status: 403 });
  });
});

describe('visibilité des événements d\'un organisateur suspendu (#41)', () => {
  it("la liste publique n'inclut que les événements d'organisateurs actifs", async () => {
    prisma.evenement.findMany.mockResolvedValue([]);

    await getAllEvenements();

    expect(prisma.evenement.findMany.mock.calls[0][0].where.organisateur).toEqual({ statut: 'actif' });
  });

  it('le plan de salle est introuvable (null, donc 404)', async () => {
    prisma.evenement.findUnique.mockResolvedValue({
      id: 7,
      organisateur: { statut: 'suspendu' },
      salle: { id: 19, nom: 'Salle A', sieges: [], sections: [] },
      reservations: [],
    });

    await expect(getPlanSalle(7)).resolves.toBeNull();
  });

  it("le plan reste disponible quand l'organisateur est actif", async () => {
    prisma.evenement.findUnique.mockResolvedValue({
      id: 7,
      organisateur: { statut: 'actif' },
      salle: { id: 19, nom: 'Salle A', sieges: [], sections: [] },
      reservations: [],
    });

    await expect(getPlanSalle(7)).resolves.toMatchObject({ evenementId: 7 });
  });
});
