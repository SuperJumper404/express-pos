# Import du catalogue POS

**Objectif** Importer un JSON ou un ZIP dans le shop courant avec aperçu, fusion et approbation des photos.

**Base** La spécification approuvée dans le chat définit le format public, les correspondances et les parcours image.

- [x] Backend catalogue. Écrire des tests de fusion et de reclassement des prix puis implémenter la lecture et l’écriture transactionnelle du catalogue. Le prix d’une taille est un total TTC. Dans le POS, les tailles multiples sont un choix obligatoire avec prix relatif au prix de base.
- [x] Backend import. Tester la lecture JSON et ZIP, le téléversement en cours d’aperçu, l’isolement des brouillons et la sélection de remplacement. Ajouter le routeur et le stockage temporaire.
- [x] Frontend. Tester le contrat de navigation, de confirmation et de fichiers. Ajouter le bouton Produits, les correspondances, l’aperçu des prix et les deux parcours photo.
- [x] Intégration. Exécuter un import du vrai fichier de 34 pizzas avec images de test via ZIP et ajout dans l’aperçu, vérifier les données persistées, les montants et la réimportation. Vérifier la compilation du frontend et la suite de régression pertinente.

## Contrat API

Routes admin sous /catalog-import. POST /catalog-import (multipart file) crée et prévisualise un brouillon. POST /:id/images (multipart files, champ images) ajoute des photos. GET /:id/images/:assetId lit une miniature. POST /:id/preview (JSON) recalcule l’aperçu avec les décisions. POST /:id/apply applique l’aperçu confirmé. DELETE /:id abandonne.

L’enveloppe HTTP est un objet JSON direct { draftId, assets, preview }. assets est un tableau de { id, name, path }. preview comprend revision, changes, issues et imageTargets. Les décisions envoyées sont { resolutions, images, revision }. resolutions mappe une clé de conflit vers un identifiant numérique. images mappe la clé d’une cible à { assetId, replace }. La clé d’un produit est product:<ref>, celle d’un choix est choice:<productRef>:<stepRef>:<choiceRef>. L’aperçu affiche l’image existante, la photo fournie et la case de remplacement.

## Vérification

`npm run test:catalog-import` exécute les tests ciblés dans chacun des deux dépôts. Le test MySQL du backend se lance avec `npm run test:catalog-import:db`. Il utilise une base jetable locale nommée `catalogue_import_test` et ne lit que les variables suivantes :

- `CATALOG_IMPORT_TEST_DATABASE_URL` pointe vers la base locale après application des migrations.
- `CATALOG_IMPORT_TEST_JSON` pointe vers le catalogue de 34 pizzas préparé à partir de la photo.
- `CATALOG_IMPORT_TEST_ZIP` pointe vers un ZIP contenant le même catalogue sous `catalogue.json`, avec `image` ajouté à la Calzone et la photo référencée incluse.
- `CATALOG_IMPORT_TEST_PHOTO` pointe vers un PNG différent du fichier présent dans le ZIP.

Sur une base vide de test, deux migrations historiques tentent d’ajouter des colonnes déjà présentes (`shop.kitchen_closed` et `customization_step_choices.default_extra_price`). Le banc local a validé leur présence et enregistré ces deux versions avant de terminer le lot. La migration `20261212120000_catalog_import.sql` s’est appliquée normalement.
