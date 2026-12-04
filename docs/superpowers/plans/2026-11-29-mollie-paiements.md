# Intégration de Mollie aux paiements de SmartEat

> **For agentic workers:** Use superpowers:subagent-driven-development or superpowers:executing-plans for implementation.

**Goal:** Permettre aux restaurants de basculer entre Stripe et Mollie pour le QR à table, la caisse et la borne.

**Architecture:** Une configuration par restaurant choisit le prestataire des nouvelles tentatives. Chaque tentative garde ses références, applique les transitions métier communes et est vérifiée par le backend. Stripe reste le prestataire initial.

**Tech Stack:** Express, MySQL et dbmate, Nuxt 2, Stripe, Mollie Connect et Checkout Sessions.

**Spec:** docs/superpowers/specs/2026-11-29-mollie-paiements.md

## Global Constraints

- Les paiements de livraison existants restent sur leur parcours actuel.
- Vérifier le compte, le profil, le montant et la devise de tout paiement.
- Le prestataire original pilote le suivi, l’annulation et le remboursement.
- Garder le jeton OAuth et ses renouvellements côté serveur.

## Review Focus

- Réessai d’une demande après réponse réseau perdue.
- Bascule avec une session QR ou TPE déjà en cours.
- Notification répétée ou reçue dans le désordre.
- Établissement avec autorisation Mollie ancienne ou TPE cible manquant.
- QR à table avec paiement annulé, expiration ou règlement au comptoir.

## Tasks

- [x] Tester puis ajouter la configuration de l’établissement, les validations d’activation et le renouvellement sécurisé OAuth.
- [x] Tester puis ajouter la session QR Mollie, la confirmation serveur, l’annulation et la récupération des tentatives en cours.
- [x] Tester puis ajouter le chargement des composants dans le panier et l’affichage de l’état de commande.
- [x] Tester puis ajouter les TPE Mollie dans la gestion existante, les états, la caisse, la borne et les encaissements autonomes.
- [x] Vérifier l’historique, les tickets et les remboursements avec le prestataire d’origine.
- [x] Rejouer les tests Stripe, les tests Mollie et la compilation du frontend. Documenter la vérification restante avec un compte pilote et un TPE compatible.


## Vérification sur un établissement pilote

1. Appliquer les migrations avec dbmate sur une base de validation MySQL 8 avant la mise en service. Elles conservent Stripe comme prestataire initial et référencent l'origine de chaque paiement Mollie.
2. Configurer `MOLLIE_QR_RETURN_URL` sur l’URL HTTPS du panier `/cart` du domaine effectivement utilisé par les clients. Configurer `MOLLIE_QR_WEBHOOK_BASE_URL` sur l’URL publique HTTPS de l’API qui se termine par `/baseurl/api/v1/mollie/payments/qr-table/webhook`. Vérifier que la route webhook TPE déduite de l’origine du callback OAuth est également joignable.
3. Dans **Réglages**, reconnecter le compte Mollie pour accorder les droits de sessions et de remboursements, choisir le profil de paiement et synchroniser les terminaux. Attribuer un terminal du nouveau prestataire à chaque caisse et borne déjà équipée.
4. Tester le panier par carte, par Apple Pay sur un appareil compatible et par Google Pay sur un appareil compatible. Vérifier le fichier d’association Apple sur le domaine client, le retour au panier et la confirmation serveur même si la notification arrive en retard. Mollie Components est en bêta. [Documentation Mollie Components](https://docs.mollie.com/docs/custom-checkout-components)
5. Tester un paiement réussi, un refus, une annulation, une impression et un remboursement avec un TPE pilote. Vérifier qu’une bascule avec un paiement en cours conserve le prestataire d’origine et qu’une nouvelle tentative utilise le nouveau. Les pourboires externes, lorsqu’ils sont documentés dans la réponse Mollie, sont conservés séparément du montant de la commande. Désactiver les pourboires par terminal pendant le premier pilote pour vérifier les montants et tickets du parcours existant. [Réglages du terminal Mollie](https://docs.mollie.com/docs/additional-terminal-features)

Une session QR Mollie déjà ouverte peut encore être payée. La conversion au comptoir ou l’annulation attend une expiration contrôlée et la vérification des paiements Mollie associés. Une requête d’encaissement ou de remboursement dont l’issue reste inconnue peut être rejouée dans les cinq minutes avec le même jeton OAuth et la même clé d’idempotence. Après rotation du jeton ou expiration de ce délai, SmartEat recherche le résultat chez Mollie. Si le résultat reste absent, une vérification par le support est nécessaire avant toute relance. [Idempotence Mollie](https://docs.mollie.com/reference/api-idempotency)


## Vérification locale

- Les cinq nouvelles migrations se sont appliquées sur MySQL 8.0.46. Un restaurant créé sur le schéma de référence a gardé Stripe par défaut. La bascule transactionnelle a été validée dans les deux sens et a refusé Mollie tant que le TPE cible manquait.
- Le démarrage à blanc du schéma de référence rencontre deux colonnes déjà présentes, `kitchen_closed` et `default_extra_price`. La base jetable a été alignée sur le schéma de référence pour tester la mise à niveau. Les anciennes migrations restent hors de ce lot.
