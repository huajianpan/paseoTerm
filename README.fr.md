# PaseoTerm

[简体中文](README.md) · [繁體中文](README.zh-TW.md) · [English](README.en.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Français](README.fr.md) · [Русский](README.ru.md) · [हिन्दी](README.hi.md)

**Une instruction, plusieurs machines en parallèle.** PaseoTerm est une console multi-appareils hébergée sur Cloudflare : connectez PC, serveurs, NAS ou téléphone (Termux) via Paseo ou SSH dans une seule interface web, pilotez un agent cloud depuis le chat de groupe, ou utilisez directement terminal web, fichiers, tunnel de services et supervision. Langues UI : chinois simplifié/traditionnel, anglais, japonais, coréen, français, allemand, russe.

## Fonctionnalités
- Diffusion en chat de groupe : `@appareil`, `@group:nom`, `@all` ; le cloud décompose, exécute par appareil et résume.
- Agent cloud : endpoint compatible OpenAI au choix ; modes plan/demande/auto/plein pouvoir, blocages et approbation humaine.
- termBot : assistant à côté du terminal plein écran, limité à ce terminal.
- Suggestions de commandes : 750 commandes, 50 000+ paramètres ; candidats ligne entière et par paramètre, Alt+chiffre, jamais Entrée à votre place ; ensembles personnalisés éditables en arbre/JSON/brouillon IA.
- Double canal : Paseo+SSH sur le même appareil ; Paseo d'abord, bascule SSH pour tout le tour, jamais de réexécution après timeout ; point de présence both/P/S.
- Terminaux, fichiers inter-appareils, accès services (`/svc/<machine>/<port>` ou sous-domaines), supervision, audit des exécutions, tâches planifiées.

## Architecture
```text
Navigateur/PWA → Cloudflare Worker + Durable Object (agent cloud) → relais Paseo / SSH → appareils
                                        └→ D1 (appareils, sessions, journaux)
```

## Déploiement rapide
Prérequis : compte Cloudflare ; en local Python 3+requests, Node.js 22+. Le tunnel de services Paseo exige daemon ≥ 0.17.6 ; les anciens sont legacy-e2ee uniquement (sans tunnel). Les daemons récents peuvent exiger Node ≥ 22.16 (voir doc officielle).
1. Créez un token API (Workers Scripts Edit, D1 Edit, Account Settings Read), notez l'Account ID. Token en variables d'environnement uniquement.
2. Déployez :
```bash
CF_ACCOUNT_ID='<Account ID>' CF_API_TOKEN='<API Token>' python3 deploy/deploy.py
```
Crée D1 `paseo-mesh-db`, génère `.mesh-token`/`.ssh-master-key` (à sauvegarder, à conserver entre redéploiements), envoie le Worker (bindings plain_text) et s'auto-vérifie.
3. Ouvrez l'URL affichée, connectez-vous avec `.mesh-token`, configurez un modèle dans Réglages → Agent.

Prompt IA en un clic : copiez le bloc du README chinois.

## Ajouter des appareils
- Paseo : démarrez le daemon, générez un lien d'appairage (identifiant complet, à protéger), collez-le dans Ajouter un appareil.
- SSH : hôte/port/utilisateur + mot de passe ou clé privée ; test de connexion possible.
- Double : dans l'édition, remplissez les deux sections.

## FAQ
- Chat bloqué en file : vérifiez endpoint/quota et l'erreur du journal d'exécution.
- Appareil hors ligne : daemon/relais ou redirection SSH ; sondage immédiat après ajout.
- Sous-domaine de service : pool de domaines + DNS wildcard requis ; pas de tunnel en SSH.

## Licence
[AGPL-3.0](LICENSE) : https://www.gnu.org/licenses/agpl-3.0.txt
