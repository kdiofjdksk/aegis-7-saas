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

Le serveur lit `.env` au démarrage et avant chaque génération. Le contrôle de santé `/api/health` renvoie uniquement un état minimal, sans divulguer la configuration.

## Dossiers locaux

Les dossiers, leur devise et les déclarations de pièces restent dans le `localStorage` du navigateur : ils ne sont ni synchronisés ni sauvegardés sur le serveur. L’écran Analyses ne lit que ces dossiers locaux. Téléchargez régulièrement une sauvegarde JSON; la restauration remplace les dossiers présents dans le navigateur. Un numéro de carte complet conforme à Luhn est refusé côté serveur; ne saisissez jamais de carte, CVV ou mot de passe.

## Génération

Le bouton « Préparer le dossier » envoie les données validées du litige à `POST /api/generate`. Le serveur impose des limites par IP (8 appels par 15 minutes et 30 par jour) et utilise l’API Interactions Gemini avec une échéance globale de 22 secondes, `thinking_level: medium` et 8 192 tokens de sortie au maximum. Le modèle par défaut est `gemini-4-hydrogen`; `GEMINI_MODEL` permet de le modifier. Les réponses réussies sont mises en cache en mémoire pendant une minute, indexées par SHA-256 du modèle et de la requête. Le serveur demande `store: false`, désactive les écritures de cache implicite côté fournisseur et n’envoie pas les données des litiges dans les logs.

Les erreurs fournisseur (dont 402/403, quotas journaliers, 429/minute et 5xx) ouvrent le circuit si nécessaire, appliquent au plus deux retries avec backoff/jitter uniquement sur 429/minute et 5xx, puis utilisent le moteur déterministe local. Une erreur de génération fournisseur ne devient donc pas une réponse 502/503 : le dossier de secours est renvoyé en HTTP 200 quand les données ont passé la validation. Une panne de l’application, une requête invalide ou un limiteur saturé peut toujours produire une erreur non fournisseur (400/429/500); aucun code ne peut garantir zéro erreur d’infrastructure. Le dossier de secours ne garantit ni l’exactitude des règles réseau ni l’issue du litige. La lettre peut être générée en français ou en anglais, copiée séparément ou téléchargée en TXT.

La clé reste côté serveur. Un HTTP 502 du fournisseur IA ou une réponse structurée invalide déclenche le dossier déterministe de secours; sans les journaux du fournisseur, ces chemins de code ne permettent pas d’identifier la cause d’un incident observé sur une instance déployée. L’indice de complétude & solidité est calculé avec des pondérations déterministes par réseau et motif; il se fonde sur les informations et pièces déclarées, ne vérifie pas leur authenticité et ne prédit pas l’issue. Le montant contesté est exclu du calcul : le modifier ne change pas l’indice. Les preuves dérivées des champs du dossier ne sont pas recomptées comme pièces supplémentaires à l’enregistrement. Ces coefficients sont une heuristique produit, pas des règles de réseau ni des critères de victoire. Le montant affiché est brut et conditionnel; aucune probabilité de victoire n’est produite. Les exigences et pièces doivent être vérifiées auprès du processeur avant soumission.

Le contrôle de disponibilité minimal est accessible sur `/api/health` et renvoie uniquement `{ "status": "ok" }`.

## Déployer sur Render

Créez un service **Web Service** à partir du dépôt, avec `npm start` comme commande de démarrage. Render fournit `PORT` et `RENDER_EXTERNAL_HOSTNAME` automatiquement : le serveur écoute alors sur `0.0.0.0` et accepte l’adresse Render. Ajoutez `GEMINI_API_KEY` dans les variables d’environnement Render. `GEMINI_MODEL` est facultative et vaut par défaut `gemini-4-hydrogen`; l’ancien `GOOGLE_API_KEY` reste accepté pendant la transition.

Pour un domaine personnalisé, ajoutez son nom d’hôte dans `ALLOWED_HOSTS` (sans `https://`; plusieurs noms peuvent être séparés par des virgules). Redéployez après toute modification des variables d’environnement.

## Limites avant déploiement public

En local, le serveur reste limité à `127.0.0.1`. Sur Render, il devient accessible via Internet, mais ce prototype n’a ni authentification ni stockage serveur des dossiers. Le limiteur en mémoire n’est ni partagé entre plusieurs instances ni persistant après redémarrage. Ne l’utilisez pas avec des données sensibles ou en production avant d’ajouter notamment authentification, autorisation par organisation, stockage chiffré, journal d’audit et limites de coûts par compte.
