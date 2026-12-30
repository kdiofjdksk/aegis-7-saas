# AEGIS-7

Prototype de préparation de dossiers de litige e-commerce, avec aperçu local, comptes, espaces de travail et abonnements Stripe.

## Démarrer en local

1. Révoquez toute clé Gemini qui aurait été partagée ou publiée. Créez une clé neuve dans Google AI Studio.
2. Copiez `.env.example` vers `.env` et renseignez les valeurs nécessaires :

   ```powershell
   Copy-Item .env.example .env
   ```

3. Lancez le serveur :

   ```powershell
   npm install
   npm start
   ```

4. Ouvrez http://127.0.0.1:3000.

En local, SQLite est créé dans `data/aegis-7.sqlite` si `DATABASE_URL` est absent; ce répertoire est ignoré par Git. Le serveur démarre sans clés Gemini, Stripe ou SMTP. La démo `/api/demo/dossier` est statique et ne déclenche aucun appel Gemini.

## Vérification

```powershell
npm run check
npm test
npm run build
```

Le projet sert du HTML/CSS/JavaScript sans compilation front-end. `check` valide la syntaxe des modules et scripts intégrés aux pages; `build` exécute ce contrôle.

## Comptes et données

Les routes `/signup`, `/login`, `/forgot-password`, `/reset-password`, `/account` et `/pricing` couvrent les comptes, la facturation et l’import explicite des dossiers locaux. Les mots de passe sont hachés avec bcrypt coût 12; les sessions utilisent des jetons opaques hachés en base et des cookies `HttpOnly`, `SameSite=Lax` (`Secure` en production). La récupération par e-mail nécessite `SMTP_URL` et `SMTP_FROM`.

En développement, configurez `DATABASE_URL` pour PostgreSQL si souhaité; sinon SQLite est utilisé. Hors développement local (dont Render), `DATABASE_URL` est obligatoire. Les routes de dossiers et de génération authentifiées appliquent l’isolation par `workspace_id`; l’import ignore les identifiants d’espace fournis par le navigateur. Les dossiers présents dans le `localStorage` restent locaux jusqu’à leur import volontaire.

## Plans et Stripe

Les plans et quotas sont définis côté serveur dans `server/plans.config.mjs` :

- Gratuit : 3 brouillons au total, 0 export complet par mois, moteur déterministe.
- Starter : 5 dossiers complets par mois, offre de lancement à 1 €/mois pendant 3 mois, puis 21,99 €/mois.
- Pro : 25 dossiers complets par mois, offre de lancement à 49,99 €/mois pendant 3 mois, puis 59,99 €/mois.
- Agence : 150 dossiers complets par mois, offre de lancement à 127,00 €/mois pendant 3 mois, puis 189,00 €/mois, jusqu’à 5 membres, espaces clients isolés et PDF personnalisé au nom de l’espace.

Pour activer les paiements, configurez `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, les Price IDs (`STRIPE_PRICE_STARTER_MONTHLY`, `STRIPE_PRICE_PRO_MONTHLY`, `STRIPE_PRICE_AGENCY_MONTHLY`; `STRIPE_PRICE_PRO` et `STRIPE_PRICE_SCALE` ainsi que les anciens alias restent pris en charge), les coupons Stripe (`STRIPE_COUPON_PRO`, `STRIPE_COUPON_SCALE`, `STRIPE_COUPON_STARTER_3M`; les anciens alias sont aussi pris en charge) et `PUBLIC_APP_URL`. Configurez dans Stripe le webhook `POST /api/webhooks/stripe` avec les événements Checkout, abonnement et facture pris en charge. La signature est vérifiée sur le corps brut et les événements sont idempotents. Sans clé Stripe, le serveur démarre normalement et les opérations de paiement répondent avec une erreur explicite de configuration.

Pour un accès test privé sans paiement, configurez `BILLING_TESTER_EMAILS` (adresses séparées par des virgules) et `BILLING_TESTER_ACCESS_TOKEN` (secret aléatoire d’au moins 32 caractères) uniquement dans les variables privées Render. Le compte autorisé verra un contrôle de test sur `/pricing`; son code secret est demandé à chaque activation. Ne stockez ni l’adresse ni le secret dans le dépôt. Ce mode attribue les quotas du plan sélectionné sans créer d’abonnement Stripe; retirez ces variables après les essais. Les comptes déjà liés à Stripe ne peuvent pas utiliser ce remplacement.

## Génération et données sensibles

`POST /api/generate` applique une limite par IP, valide strictement les données, refuse les numéros de carte complets détectés par Luhn et ne permet pas au navigateur de choisir le plan. Les comptes Free utilisent le moteur déterministe local; seuls les comptes avec un abonnement payant actif peuvent demander une génération Gemini, dans la limite de leur quota. En cas d’indisponibilité du fournisseur, un dossier déterministe est renvoyé. Ne saisissez jamais de numéro de carte complet, CVV ou mot de passe dans un dossier.

Gemini utilise `GEMINI_API_KEY` (`GOOGLE_API_KEY` reste un alias historique), `GEMINI_MODEL` (défaut `gemini-4-hydrogen`), `GEMINI_THINKING_LEVEL` (`low`, `medium`, `high`, `xhigh`), `GEMINI_MAX_OUTPUT_TOKENS` (maximum 8192) et `GEMINI_TIMEOUT_MS`. La clé Gemini reste exclusivement côté serveur. Les réponses et exemples ne garantissent pas l’issue d’un litige; les preuves originales et exigences du prestataire doivent être vérifiées.

## Déploiement Render

Utilisez `npm start` et configurez une base PostgreSQL Render via `DATABASE_URL`. Render fournit `PORT` et `RENDER_EXTERNAL_HOSTNAME`; le serveur écoute alors sur `0.0.0.0`. Configurez `PUBLIC_APP_URL` avec l’URL HTTPS publique et renseignez uniquement les secrets et Price IDs nécessaires. `GEMINI_API_KEY` et `STRIPE_SECRET_KEY` restent facultatives au démarrage; les fonctionnalités correspondantes sont désactivées tant qu’elles ne sont pas configurées.

L’endpoint `/api/health` renvoie uniquement `{ "status": "ok" }`.
