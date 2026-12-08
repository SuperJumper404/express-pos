### `Build with`

- [bcrypt](https://www.npmjs.com/package/bcrypt)
- [body-parser](https://www.npmjs.com/package/body-parser)
- [dotenv](https://www.npmjs.com/package/dotenv)
- [expressjs](https://www.npmjs.com/package/express)
- [jsonwebtoken](https://www.npmjs.com/package/jsonwebtoken)
- [multer](https://www.npmjs.com/package/multer)
- [mysql2](https://www.npmjs.com/package/mysql2)
- [node-mailjet](https://www.npmjs.com/package/node-mailjet)
- [nodemon](https://www.npmjs.com/package/nodemon)

### `Installing`

Clone project

```
git clone https://github.com/tomimandalap/pos.git
```

```
npm install
```

or

```
yarn install
```

### `Starting`

Decrypt the committed **.env.local** file before running this application.

```
  npm run hooks:install

  APP_ENV=local
  ENV_FILE=.env.local
  NODE_ENV=local
  PORT=5005
  DATABASE_URL=mysql://user:password@localhost:3307/pointofsale
  JWTKEY=
  EMAIL=
  MAILAPIKEY=
  MAILSECRETKEY=
  PATHURL=http://localhost:3000
  PUBLICIMAGEPATH="/home/smarteat/public"
  STRIPE_SECRET_KEY=
  STRIPE_PUBLISHABLE_KEY=
  STRIPE_WEBHOOK_SECRET=
  STRIPE_CONNECT_RETURN_URL=http://localhost:8083/settings
  STRIPE_CONNECT_REFRESH_URL=http://localhost:8083/settings
  STRIPE_PAYMENT_METHOD_CONFIGURATION_ID=

  Note:
  * Read the guide https://www.npmjs.com/package/node-mailjet and create an account https://www.mailjet.com/
  * PATHURL is the Nuxt frontend URL.
  * DATABASE_URL is used for the app database connection and local migrations.
  * .env.local, .env.staging and .env.production are committed encrypted and decrypted locally by the Git hooks.

```

To start use

```
npm run start
```

or

```
yarn start
```

---

### Fichiers d’environnement

| Fichier | Utilisation |
| --- | --- |
| `.env.local` | API Node en local. Sa connexion MySQL utilise `localhost:3307` avec le MySQL Docker local. |
| `.env.docker.local` | MySQL Docker local. `npm run docker:compose:local` démarre uniquement `db` et requiert Docker Compose 2.24.4 ou une version ultérieure. |
| `.env.staging`, `.env.production` | API et services Docker de l’environnement sélectionné. Déchiffrer le fichier avant de l’utiliser. |
| `.env.keys` | Clé privée dotenvx, conservée hors Git. |
| `.env.delivery.example`, `.env.loyalty.example`, `.env.mollie.example` | Modèles des variables nécessaires à chaque intégration. |

Compose attend `APP_ENV` et `ENV_FILE` dans le fichier passé avec `--env-file`.
Pour vérifier la configuration, utiliser par exemple `docker compose --env-file .env.staging -f compose.yml config --quiet`.
Le fichier racine `.env` sert à l’interpolation par défaut de Compose. L’API charge le fichier désigné par `ENV_FILE`, ou `.env.<NODE_ENV>` avec `local` par défaut. Les variables Mollie présentes uniquement dans `.env` restent donc hors de l’environnement de l’API.

`GOOGLE_PLACES_API_KEY` appartient à l’environnement du backend. Pour Wallet, les fichiers privés `wallet.env` et les montages des serveurs fournissent les secrets et les chemins de signature. Les visuels persistants utilisent `WALLET_ARTWORK_HOST_PATH` avec l’override dédié. Voir les configurations [staging](docs/loyalty-wallet-staging-docker.md) et [production](docs/loyalty-wallet-production-docker.md).

### Règlement Stripe aux frais réels

Le taux de marge par restaurant est `shop.stripe_commission_percent` (5 % par défaut). Le champ `stripe_commission_percent` de `PATCH /baseurl/api/v1/updateShopInfo` permet de choisir ce taux avec les droits d’administration du restaurant. La marge est mémorisée à la création du paiement. Un taux de 0 % couvre uniquement les frais Stripe.

Après application des migrations, activer `STRIPE_REAL_FEE_SETTLEMENT_ENABLED=true` dans l’environnement backend ciblé. Le webhook Stripe de la plateforme doit recevoir `payment_intent.succeeded`, `charge.updated`, `charge.refunded`, `refund.created`, `refund.updated` et `refund.failed`, en plus des événements existants. Vérifier en mode test la remontée des frais dans la Balance Transaction pour chaque moyen de paiement activé et le transfert au compte connecté. Cette intégration utilise les frais détaillés par paiement que Stripe expose dans la Balance Transaction. Les comptes Stripe IC+ requièrent un autre rapprochement à partir des rapports Stripe.

Le règlement transfère au restaurant le montant encaissé diminué du coût Stripe et de la marge. Un remboursement recalcule la marge sur le montant conservé et maintient à la charge du restaurant les frais facturés par Stripe. SmartEat tente une reprise sur le transfert initial, puis déduit le solde restant des futurs règlements du même compte connecté. Les montants à récupérer figurent dans `stripe_settlement_accounts.debt_cents`. Le drapeau s’applique aux nouvelles tentatives. Les règlements et rapprochements déjà créés continuent d’être traités après sa désactivation.

-installer docker

- passer le user de VM en admin
  =====> script pour installer docker

sudo apt update
sudo apt install -y ca-certificates curl

sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc

echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo ${UBUNTU_CODENAME:-$VERSION_CODENAME}) stable" | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null

sudo apt update
sudo apt install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
=== >start docker
====> metter docker en admin
sudo usermod -aG docker $USER

### Configuration de la machine host pour le prochain hosting

Avant de lancer les GitHub Actions de deploiement, l'utilisateur du workflow
doit pouvoir administrer les fichiers du projet sur la machine host.
Pour l'environnement staging actuel, cet utilisateur est `vscodeserver`.

Ajouter `vscodeserver` au groupe sudo :

```
sudo usermod -aG sudo vscodeserver
```

Autoriser `vscodeserver` a utiliser sudo sans mot de passe :

```
sudo visudo
```

Ajouter cette ligne a la fin du fichier ouvert par `visudo` :

```
vscodeserver ALL=(ALL) NOPASSWD:ALL
```

Corriger les droits des fichiers deja presents dans le dossier de deploiement :

```
sudo chown -R vscodeserver:vscodeserver /home/vscodeserver/smarteat
```
