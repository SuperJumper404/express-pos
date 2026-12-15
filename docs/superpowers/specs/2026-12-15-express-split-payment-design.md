# Paiement fractionné avant envoi en cuisine

Le personnel doit pouvoir encaisser une commande depuis la modale « Encaisser » du menu caisse express. Sur un total de 25 €, la caisse peut recevoir 20 € sur une carte et 5 € sur une autre carte ou en espèces.

## Parcours retenu

- Le bouton « Diviser le paiement » ouvre depuis « Encaisser » un parcours reprenant le formulaire de fractionnement du tiroir-caisse. Le total inclut les remises appliquées. Chaque part a son montant, son moyen et son état. Le solde est calculé à partir des parts confirmées.
- « Payer plus tard » reprend son parcours actuel et envoie immédiatement la commande en cuisine. L’encaissement fractionné immédiat maintient la commande en attente du règlement. Le serveur marque la commande payée et l’envoie en cuisine une seule fois, quand le total des parts confirmées est égal au montant dû. La même règle vaut pour un paiement immédiat en une seule fois dans cette modale, y compris si un TPE intégré est en attente. Ce parcours concerne les commandes sur place et à emporter.
- Les cartes successives sont des opérations distinctes. Les espèces et la carte sur TPE externe sont enregistrées après réception. Le parcours réutilise le TPE Stripe du fractionnement existant quand il est disponible.
- Une part refusée ou en attente laisse le solde restant visible. Une session interrompue retrouve les parts confirmées et les tentatives en cours. Après une part confirmée, le panier et son total sont conservés pour la reprise. La reprise reste possible depuis la caisse après rechargement. Une commande partiellement réglée se reprend avec ses parts confirmées. La fermeture de la modale suspend l’encaissement. Un panier en attente peut être annulé si aucune part n’est confirmée et si toutes les tentatives TPE sont terminées. Les remboursements de parts déjà confirmées relèvent du parcours de remboursement.
- Le ticket final détaille les montants par moyen de paiement. La clôture de la commande après service conserve cette ventilation et comptabilise chaque part une seule fois.

## Approches

1. Réutiliser le formulaire et les écritures de parts du tiroir-caisse en ajoutant un état serveur pour la commande non envoyée. C’est le parcours retenu. Il conserve l’encaissement après service et permet de reprendre les paiements déjà enregistrés.
2. Préparer de nouvelles lignes de paiement dans le panier et créer la commande après encaissement. Cette approche duplique la reprise et rapproche des paiements réels avec un panier qui n’a pas encore d’identifiant de commande.

## Règles à vérifier

- La liste de cuisine, les notifications de préparation et l’impression cuisine ignorent la commande en attente de solde. Les autres voies de paiement, d’envoi, de modification et d’archivage respectent le même état de la commande.
- Un rafraîchissement, une double confirmation ou une réponse tardive du TPE ne déclenche ni second débit ni second envoi. Les parts sont attachées à la commande et contrôlées côté serveur. Un montant supérieur au solde est refusé.
- La confirmation du règlement et la mise à disposition de la commande en cuisine se produisent dans une même transaction. La confirmation finale du TPE applique cette règle même après fermeture de la modale ou perte de la réponse HTTP. Une expiration de panier ou de stock doit préserver une commande dont une part est confirmée ou en cours de rapprochement. La clôture après service reprend les montants et références des parts déjà réglées.
- Couvrir les cas de cartes successives, carte avec espèces, paiement refusé, reprise après rechargement, paiement en retard sur le terminal, et « Payer plus tard ».
