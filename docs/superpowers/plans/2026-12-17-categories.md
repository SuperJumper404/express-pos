# Plan de gestion des catégories

Spécification dans ../specs/2026-12-17-categories-design.md. Travail local uniquement dans express-pos et pos-app.

## Task 1 — Import
- [x] Dans test/catalog-import.test.js, vérifier les associations sur référence, les homonymes et la répétition. Vérifier la requête SQL et les champs conservés.
- [x] Dans src/helpers/catalogImport.js et src/modules/m_catalogImport.js, produire action move avec before et after et persister categoryid par id et shopid. Traduire move dans CatalogImportDialog.vue.
- [x] Exécuter node --test test/catalog-import.test.js et simuler le réimport des 62 pizzas. Attendre zéro création de produit.

## Task 2 — Déplacement manuel
- [x] Tester GET et PATCH /api/v1/categories/products dans express-pos avec administrateur uniquement. GET renvoie data sous forme de tableau de {id, name, categoryId}. PATCH reçoit {sourceCategoryId, destinationCategoryId, productIds}, renvoie data.moved. Les identifiants sont numériques.
- [x] Ajouter les routes et fonctions aux fichiers r_category, c_category et m_category. Limiter à la boutique authentifiée. Vérifier et écrire en transaction. Tester le rejet complet des lots invalides.
- [x] Dans pos-app/pages/categories/index.vue, utiliser ces deux routes pour lire toutes les fiches actives et les déplacer par lot. Vérifier recherche, sélection, destination, erreurs et actualisation avec les tests Node et ESLint.

## Task 3 — Images
- [x] Tester categories[].image, les cibles category:<ref>, le dossier categories, le remplacement explicite et le rollback.
- [x] Adapter le plan, la persistance, le transfert et la route catalogImport et CatalogImportPhotos.vue, tester le chemin imgcategories. Exécuter les suites catalog-import et le lint ciblé.

## Vérification
Contrôler la cohérence des contrats, les cas ambigus, les réimports, le stockage des photos et le build local.

## Tests locaux

- Les deux dépôts incluent les tests du déplacement groupé dans `npm run test:catalog-import`.
- Pour le scénario Antony, préparer une base MySQL locale jetable `catalogue_import_test` avec les migrations. Définir `CATALOG_IMPORT_TEST_DATABASE_URL` vers cette base, `CATALOG_IMPORT_TEST_ZIP` vers le ZIP d’origine et `CATALOG_IMPORT_TEST_REGROUPED_ZIP` vers celui qui regroupe les pizzas. Exécuter `node --test --test-name-pattern=Antony test/catalog-import-e2e.integration.test.js`. Les fichiers clients restent locaux.
- Le test compare les 146 produits, les liens vers les images et les personnalisations après 62 changements de catégorie. Le transfert physique des fichiers est vérifié séparément par les tests HTTP.
