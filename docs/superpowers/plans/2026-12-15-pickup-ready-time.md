# Heure souhaitée de préparation

> **For agentic workers:** Follow Superpowers execution and test-driven development. Steps use checkbox syntax.

**Goal:** Saisir une heure de préparation facultative à la caisse et en Click & Collect, puis la lire dans /orders et le détail.

**Architecture:** Le checkout conserve une heure locale sans date dans un champ TIME nullable. Le formulaire transmet HH:mm et le badge formate la valeur telle que le commerce l’a saisie.

**Tech Stack:** Vue 2, Vuetify, Vuex, Express et MySQL.

**Spec:** [Heure souhaitée](../specs/2026-12-15-pickup-ready-time-design.md)

- [x] Ajouter au contrat de checkout la validation de HH:mm, sa participation à la clé de rejeu et sa copie vers l’archive. Vérifier les flux staff à emporter, Click & Collect et les requêtes sans heure.
- [x] Ajouter la saisie près du choix À emporter et dans le panier Retrait. Inclure l’heure dans tous les parcours de paiement et dans la signature du panier. Afficher le badge dans la liste et les colonnes de /orders et l’heure dans le détail.
- [x] Exécuter les vérifications ciblées et compiler les vues.
