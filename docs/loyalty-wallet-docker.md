# Apple Wallet avec Docker

L'image du backend inclut OpenSSL. Son point d'entrée prépare les fichiers de signature avant de démarrer l'application.

- Fournir le certificat de signature, la clé et le certificat intermédiaire WWDR via les variables Apple Wallet décrites dans [le modèle d'environnement](../.env.loyalty.example). Le conteneur accepte des chemins de fichiers ou des valeurs PEM encodées en base64. Pour la seconde option, fournir les trois valeurs ensemble.
- Conserver la clé privée et sa phrase secrète dans la configuration privée de l'environnement. L'encodage base64 ne chiffre pas les fichiers.
- Conserver les visuels dans le dossier persistant Apple Wallet. Compose utilise le dossier public monté dans le conteneur. Une configuration existante peut préciser un autre emplacement avec APPLE_WALLET_ASSETS_PATH et, pour un montage hôte, compose.wallet-artwork.yml.
- Lors d'un changement de machine, restaurer les visuels et la base de données. Le backend régénère les passes à partir de ces données.

Le [certificat racine Apple](../certificates/apple-wallet/apple-root.pem) est public et sert à vérifier la chaîne de signature. Il ne remplace pas le certificat de signature du pass.

Pour Google Wallet, fournir la clé du compte de service selon le même modèle d'environnement.\n