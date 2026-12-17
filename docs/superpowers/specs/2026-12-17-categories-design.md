# Catégories du catalogue POS

Une fiche appartient à une catégorie. L’import conserve son identifiant, ses photos et ses personnalisations. La référence du catalogue est prioritaire. À défaut, chercher le nom exact dans la catégorie, puis proposer une association explicite pour les fiches sans référence trouvées ailleurs. Une homonymie ne doit jamais provoquer de fusion silencieuse. Les références distinctes de produits homonymes restent distinctes. Les catégories vidées restent en place.

## Approches

Recréer les fiches casserait leurs liens. Un rapprochement par nom seul confondrait notamment les différentes Bolognaise. On met à jour la catégorie de la fiche identifiée et on affiche le trajet avant validation. Les règles existantes de modification des prix et des choix fournis restent en vigueur.

Dans Produits → Gérer les catégories, afficher les produits par catégorie et permettre leur sélection groupée par cases à cocher avec recherche, puis choisir une destination. Une seule transaction évite un déplacement partiel. Un changement concurrent, un produit archivé ou une autre boutique invalide le lot.

Les catégories acceptent image, chemin relatif comme pour les produits. Réutiliser la sélection de fichiers JSON ou ZIP et le remplacement explicite. Stocker les images dans categories. Aucun changement de schéma, aucun déploiement.

## Utilisation

Dans Produits → Gérer les catégories, ouvrir le compteur d’une catégorie. Filtrer puis cocher les produits, sélectionner la catégorie de destination et cliquer sur Déplacer. « Tout sélectionner » concerne la recherche courante. Les sélections précédentes restent cochées et le compteur inclut les produits masqués. Un lot contient de 1 à 1 000 produits.

Dans Produits → Importer un catalogue, consulter les lignes « Déplacer » avant de confirmer. Une référence identifie une fiche même si son nom a changé dans le fichier. Le nom déjà enregistré reste inchangé. Pour déplacer une fiche par référence sans modifier son tarif ou ses options, omettre les champs variants et options. Une nouvelle fiche a besoin de son tarif.

Exemple de JSON pour déplacer une fiche existante et illustrer sa destination.

```json
{
  "schemaVersion": 1,
  "currency": "EUR",
  "categories": [
    { "ref": "pizza", "name": "Pizza", "image": "images/pizza.jpg" }
  ],
  "products": [
    { "ref": "reine", "name": "Reine", "categoryRef": "pizza" }
  ]
}
```

Utiliser `"products": []` pour importer uniquement des photos de catégories. Dans un ZIP, mettre catalogue.json à la racine et fournir les photos aux chemins indiqués. Avec un fichier JSON seul, ajouter les fichiers dans l’onglet Photos. Le remplacement d’une image existante exige de cocher la case correspondante.
