# AEGIS-7

Prototype local de préparation de dossiers de litige e-commerce, avec génération de brouillon via l’API Gemini.

## Page d’accueil et démonstration

La route `/` présente AEGIS-7 et ouvre l’espace de travail via les boutons de démonstration. « Tester la démo fictive » charge un dossier clairement étiqueté comme exemple; il reste enregistré dans le `localStorage` de ce navigateur jusqu’à suppression. Cette page ne crée ni compte, ni espace partagé, ni abonnement : aucune transaction n’est déclenchée et les dossiers ne sont pas synchronisés.

## Démarrer en local

1. Révoquez toute clé Gemini qui a été partagée dans une conversation ou un dépôt. Créez une nouvelle clé dans Google AI Studio.
2. Copiez `.env.example` vers `.env` :

   ```powershell
   Copy-Item .env.example .env
   ```

3. Ouvrez `.env` et remplacez `GEMINI_API_KEY` par la nouvelle clé. `GOOGLE_API_KEY` reste accepté comme alias historique; `GEMINI_API_KEY` est prioritaire. Ne collez jamais de clé dans `index.html`.
4. Lancez le serveur depuis ce dossier :

   ```powershell
   npm start
   ```

5. Ouvrez http://127.0.0.1:3000.

Le serveur lit `.env` au démarrage. Il peut démarrer sans clé Gemini ou clé Stripe; Stripe n’est pas encore intégré. Le contrôle de santé `/api/health` renvoie uniquement un état minimal, sans divulguer la configuration.

## Dossiers locaux

Les dossiers, leur devise et les déclarations de pièces restent dans le `localStorage` du navigateur : ils ne sont ni synchronisés ni sauvegardés sur le serveur. L’écran Analyses ne lit que ces dossiers locaux. Téléchargez régulièrement une sauvegarde JSON; la restauration remplace les dossiers présents dans le navigateur. Un numéro de carte complet conforme à Luhn est refusé côté serveur; ne saisissez jamais de carte, CVV ou mot de passe.

## Génération

Le bouton « Préparer le dossier » envoie les données validées du litige à `POST /api/generate`. Le serveur impose des limites par IP (8 appels par 15 minutes et 30 par jour). Tant qu’AEGIS-7 n’a pas d’authentification ni de validation d’abonnement côté serveur, toutes les requêtes utilisateur sont traitées comme gratuites et passent par le moteur déterministe local : aucune clé Gemini n’est consommée. Le runtime et le bouclier sont prêts pour un principal payant fourni par une authentification serveur de confiance; une valeur envoyée par le navigateur ne peut pas activer ce chemin.

Pour les appels autorisés, le serveur utilise l’API Interactions Gemini. Les variables optionnelles sont `GEMINI_MODEL` (défaut `gemini-4-hydrogen`), `GEMINI_THINKING_LEVEL` (`low`, `medium`, `high` ou `xhigh`, défaut `medium`), `GEMINI_MAX_OUTPUT_TOKENS` (défaut 8192, maximum 8192) et `GEMINI_TIMEOUT_MS` (défaut 21000). Le cache serveur est en mémoire, indexé par SHA-256 et valide 24 heures; les appels identiques en cours sont dédupliqués. La concurrence et les compteurs RPM/RPD sont bornés par processus. Aucune option de cache fournisseur n’est envoyée. Les PAN valides Luhn sont rejetés; les références, courriels, téléphones, adresses reconnues et CVV détectés sont neutralisés avant l’appel, puis les références neutralisées sont restaurées localement dans le dossier.

Une erreur fournisseur 400/402/403/404 n’est pas retentée (sauf adaptation ciblée d’un paramètre optionnel rejeté); 402/403 et les quotas journaliers ouvrent le circuit 15 minutes. Les erreurs 408, délais dépassés, 5xx et 429/minute ont au plus deux retries avec backoff/jitter dans le délai global. En cas d’échec, de clé absente, de circuit ouvert ou de JSON invalide, le moteur déterministe renvoie un dossier HTTP 200 avec un motif de secours non bloquant. Une panne de l’application, une requête invalide ou un limiteur IP saturé peut toujours produire une erreur 400/429/500; aucune implémentation ne garantit zéro erreur d’infrastructure. La route `GET /api/demo/dossier` renvoie un exemple fictif statique sans appel Gemini.

La clé reste côté serveur et n’est jamais incluse dans les logs. L’indice de complétude & solidité est calculé avec des pondérations déterministes par réseau et motif; il se fonde sur les informations et pièces déclarées, ne vérifie pas leur authenticité et ne prédit pas l’issue. Le montant contesté est exclu du calcul : le modifier ne change pas l’indice. Les preuves dérivées des champs du dossier ne sont pas recomptées comme pièces supplémentaires à l’enregistrement. Ces coefficients sont une heuristique produit, pas des règles de réseau ni des critères de victoire. Le montant affiché est brut et conditionnel; aucune probabilité de victoire n’est produite. Les exigences et pièces doivent être vérifiées auprès du processeur avant soumission.

Le contrôle de disponibilité minimal est accessible sur `/api/health` et renvoie uniquement `{ "status": "ok" }`.

## Déployer sur Render

Créez un service **Web Service** à partir du dépôt, avec `npm start` comme commande de démarrage. Render fournit `PORT` et `RENDER_EXTERNAL_HOSTNAME` automatiquement : le serveur écoute alors sur `0.0.0.0` et accepte l’adresse Render. `GEMINI_API_KEY` est facultative tant que le serveur ne reçoit pas de principal payant authentifié. `GEMINI_MODEL`, `GEMINI_THINKING_LEVEL`, `GEMINI_MAX_OUTPUT_TOKENS` et `GEMINI_TIMEOUT_MS` ont les valeurs par défaut documentées ci-dessus; l’ancien `GOOGLE_API_KEY` reste accepté comme alias.

Pour un domaine personnalisé, ajoutez son nom d’hôte dans `ALLOWED_HOSTS` (sans `https://`; plusieurs noms peuvent être séparés par des virgules). Redéployez après toute modification des variables d’environnement.

## Limites avant déploiement public

En local, le serveur reste limité à `127.0.0.1`. Sur Render, il devient accessible via Internet, mais ce prototype n’a ni authentification ni stockage serveur des dossiers. Le limiteur en mémoire n’est ni partagé entre plusieurs instances ni persistant après redémarrage. Ne l’utilisez pas avec des données sensibles ou en production avant d’ajouter notamment authentification, autorisation par organisation, stockage chiffré, journal d’audit et limites de coûts par compte.
