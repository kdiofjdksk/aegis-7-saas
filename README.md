# AEGIS-7

Prototype local de préparation de dossiers de litige e-commerce, avec génération de brouillon via l’API Gemini.

## Démarrer en local

1. Révoquez toute clé Gemini qui a été partagée dans une conversation ou un dépôt. Créez une nouvelle clé dans Google AI Studio.
2. Copiez `.env.example` vers `.env` :

   ```powershell
   Copy-Item .env.example .env
   ```

3. Ouvrez `.env` et remplacez la valeur de `GOOGLE_API_KEY` par la nouvelle clé. Ne la collez jamais dans `index.html`.
4. Lancez le serveur depuis ce dossier :

   ```powershell
   npm start
   ```

5. Ouvrez http://127.0.0.1:3000.

Le serveur lit `.env` au démarrage et avant chaque génération. Le contrôle de santé `/api/health` renvoie uniquement un état minimal, sans divulguer la configuration.

## Dossiers locaux

Les dossiers, leur devise et les déclarations de pièces restent dans le `localStorage` du navigateur : ils ne sont ni synchronisés ni sauvegardés sur le serveur. L’écran Analyses ne lit que ces dossiers locaux. Téléchargez régulièrement une sauvegarde JSON; la restauration remplace les dossiers présents dans le navigateur. Un numéro de carte complet conforme à Luhn est refusé côté serveur; ne saisissez jamais de carte, CVV ou mot de passe.

## Génération

Le bouton « Préparer le dossier » envoie les données validées du litige à `POST /api/generate`. Le serveur impose des limites par IP (8 appels par 15 minutes et 30 par jour), applique un délai maximal à l’appel Gemini et demande une réponse JSON structurée. La lettre peut être générée en français ou en anglais; elle peut être copiée séparément ou le rapport téléchargé en TXT. Le modèle utilisé par défaut est `gemini-3.5-flash-lite`; `GEMINI_MODEL` permet de le modifier.

La clé reste côté serveur. L’indice de complétude & solidité est calculé avec des pondérations déterministes par réseau et motif; il se fonde sur les pièces déclarées, ne vérifie pas leur authenticité et ne prédit pas l’issue. La grille actuelle pondère le noyau commande/montant/date à 10–25 points, le suivi à 10–20, la preuve de livraison à 10–25, les échanges à 10–25, et les éléments 3DS/CE 3.0 lorsqu’ils sont pertinents à 10–35. Les autres points viennent des déclarations de politique, de cohérence d’adresse, de pays et de pièces. Ces coefficients sont une heuristique produit, pas des règles de réseau ni des critères de victoire. Le montant affiché est brut et conditionnel; aucune probabilité de victoire n’est produite. Les exigences et pièces doivent être vérifiées auprès du processeur avant soumission.

Le contrôle de disponibilité minimal est accessible sur `/api/health` et renvoie uniquement `{ "status": "ok" }`.

## Déployer sur Render

Créez un service **Web Service** à partir du dépôt, avec `npm start` comme commande de démarrage. Render fournit `PORT` et `RENDER_EXTERNAL_HOSTNAME` automatiquement : le serveur écoute alors sur `0.0.0.0` et accepte l’adresse Render. Ajoutez `GOOGLE_API_KEY` dans les variables d’environnement Render; `GEMINI_MODEL` est facultative.

Pour un domaine personnalisé, ajoutez son nom d’hôte dans `ALLOWED_HOSTS` (sans `https://`; plusieurs noms peuvent être séparés par des virgules). Redéployez après toute modification des variables d’environnement.

## Limites avant déploiement public

En local, le serveur reste limité à `127.0.0.1`. Sur Render, il devient accessible via Internet, mais ce prototype n’a ni authentification ni stockage serveur des dossiers. Le limiteur en mémoire n’est ni partagé entre plusieurs instances ni persistant après redémarrage. Ne l’utilisez pas avec des données sensibles ou en production avant d’ajouter notamment authentification, autorisation par organisation, stockage chiffré, journal d’audit et limites de coûts par compte.
