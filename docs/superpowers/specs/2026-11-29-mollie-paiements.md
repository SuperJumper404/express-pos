# Stripe et Mollie par établissement

Le premier lot couvre le panier QR à table, la caisse et la borne. Il reprend le paiement par carte et par portefeuille dans le panier, l’encaissement sur TPE, la reprise des paiements en attente, les tickets, l’historique et les remboursements. Le paiement en ligne des livraisons relève du deuxième lot et conserve son parcours actuel.

Chaque restaurant peut préparer ses deux comptes et ses terminaux. Le réglage de l’administrateur détermine le prestataire de chaque nouvel encaissement dans le premier lot. L’activation vérifie l’autorisation de paiement, les droits, le profil et la couverture des TPE installés. Une activation refusée laisse le prestataire courant actif. Les restaurants existants conservent Stripe par défaut.

Un paiement garde son prestataire et son compte à partir de sa préparation. Son statut, son annulation, son ticket et son remboursement utilisent cette origine après toute bascule. Les statuts de commande SmartEat sont conservés. Le montant et la devise viennent du serveur et la commande passe à l’état payé après contrôle du prestataire.

Le panier charge les composants du prestataire actif. Mollie Components affiche la carte, Apple Pay et Google Pay selon l’éligibilité. Mollie Checkout Sessions et les portefeuilles sont à valider avec le compte pilote, sur les domaines clients et les appareils concernés. En caisse et sur la borne, seuls les TPE attribués au prestataire choisi servent aux nouveaux encaissements.

Le changement de prestataire porte sur les nouvelles tentatives. Un identifiant durable et propre au restaurant déduplique les appels. Les retours navigateur et les notifications déclenchent une vérification serveur. Le changement de statut et les effets sur la commande s’exécutent dans la même transaction.
