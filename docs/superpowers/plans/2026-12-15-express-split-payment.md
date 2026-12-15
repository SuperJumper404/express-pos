# Paiement fractionné en caisse express

> **For agentic workers:** Follow Superpowers subagent-driven-development, with red and green runs per task.

**Goal:** Encaisser depuis « Encaisser » avant de publier la commande en cuisine. « Payer plus tard » garde l’envoi immédiat.

**Architecture:** Le checkout prépare une commande de statut 0 pour les modes internes `counter_split_prepaid` et `counter_terminal_prepaid`. La colonne nullable `orders.counter_checkout_hold` identifie leur parcours (`split` ou `terminal`), même après règlement. Réutiliser les parts du tiroir-caisse. Le règlement immédiat confirme le paiement et publie le statut 1 dans la transaction, puis la clôture ordinaire archive la commande. Les voies table QR, web, livraison et borne gardent leurs propres règles.

**Tech Stack:** Vue 2, Vuetify, Vuex, Express, MySQL, Stripe Terminal, Mollie Terminal.

**Spec:** [Cadrage approuvé](../specs/2026-12-15-express-split-payment-design.md)

## Contrat et tâches

- [x] Checkout backend. Normaliser et autoriser les deux modes internes par `payment_mode` uniquement pour un acteur caisse staff actif hors livraison. Les exposer via le même payload et la même clé de rejeu que le checkout existant. Créer status 0, un montant dû, le marqueur `counter_checkout_hold`, et une réservation de stock protégée des expirations normales. Le rejeu reste protégé après archivage avec les empreintes de la clé et de la demande. La migration ajoute ce marqueur et les colonnes JSON `orders.payment_parts` et `archives.payment_parts`. Le parcours normal « Payer plus tard » crée toujours status 1. Tester garde, stock et idempotence.
- [x] Parts, reprise et comptabilité backend. Le GET `/cash-register/split-prepayments` expose les brouillons fractionnés staff du shop utiles à la reprise. Les routes existantes `/cash-register/orders/:id/split` lisent ou encaissent un brouillon autorisé, et la clôture du titulaire garde le ticket du tiroir-caisse pour les commandes déjà terminées. Pour le brouillon, publier la commande dès que les parts confirmées couvrent le total et exposer `paid: true`, avec un seul règlement et le détail des parts. POST `/cash-register/orders/:id/split/discard` abandonne seulement un brouillon dont aucune part n’est confirmée ou en cours. Archiver les parts et intégrer la ventilation aux rapports. Exposer `completeCashRegisterPrepayment({ connection, shopId, orderId })` et `completeCashRegisterPrepaymentForTerminalKey({ connection, shopId, terminalKey })` au callback du TPE. Tester fin avec un solde incomplet, rejeu, reprise, archivage et rapport.
- [x] Interface caisse express. Ajouter « Diviser le paiement » à `pages/menus.vue` et réutiliser `SplitPaymentDialog`. Passer les nouveaux modes via `params.payment`, ouvrir la commande retournée ou reprendre une tentative / un brouillon existant. Le TPE intégré simple sur place et à emporter envoie `counter_terminal_prepaid` et passe par le parcours TPE déjà utilisé. Au fractionnement, `paid: true` clôt le formulaire et le ticket détaille les parts. Préserver la protection acteur/caisse, les montants, la remise et la reprise.
- [x] Terminal, surveillance et contrôle final. Autoriser status 0 seulement pour le marqueur `terminal` et les paiements carte uniques appropriés. Valider et publier l’ordre cuisine lors de la réussite Stripe ou Mollie. Brancher la réussite du TPE fractionné sur le finaliseur des parts. Vérifier les listes, les autres écritures, l’expiration, la reprise et la non-duplication, ainsi que l’intégration réelle dans une base jetable et la compilation UI.

## Cas à surveiller

1. Un retour navigateur ou une erreur HTTP après une écriture doit réutiliser la tentative.
2. Un ancien callback ou deux validations simultanées ne doivent envoyer la commande qu’une fois.
3. Une part refusée ou un TPE non connecté laisse un solde fiable.
4. Le tiroir-caisse reste compatible avec ses commandes terminées et évite le double comptage du TPE autonome.
5. Les permissions, les remises, la fidélité et le stock restent contrôlés au serveur.
