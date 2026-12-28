# PaseoTerm

[简体中文](README.md) · [繁體中文](README.zh-TW.md) · [English](README.en.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Français](README.fr.md) · [Русский](README.ru.md) · [हिन्दी](README.hi.md)

**Une instruction, plusieurs machines en parallèle.** PaseoTerm est une console multi-appareils sur Cloudflare : connectez PC, serveurs, NAS ou téléphone dans une seule interface web, pilotez un agent cloud depuis le chat de groupe, ou utilisez directement terminal web, fichiers, transfert de services et supervision. Langues UI : chinois simplifié/traditionnel, anglais, japonais, coréen, français, allemand, russe.

## Capacités

- **Agent de groupe** : cibles `@appareil` / `@groupe` / `@all` ; l'agent cloud décompose, exécute par appareil et résume. Point de terminaison/modèle compatible OpenAI au choix ; modes de permission, approbations et blocages stricts.
- **Terminal** : terminaux web multi-appareils, indications de commandes, raccourcis, numéros d'onglets stables ; termBot aide avec fichiers, services, raccourcis et tâches planifiées de l'appareil.
- **Fichiers** : arborescence multi-appareils, aperçu/édition, transfert entre appareils, copier/couper/coller, historique et notifications bureau.
- **Transfert de services** : ouvrir les services web via sous-chemin, sous-domaine de service ou hash d'aperçu, public ou privé.
- **Exploitation** : supervision et alertes, tâches planifiées (bascule vers un canal qui répond), audit d'exécution, sauvegarde de configuration.

## Triple canal

Un appareil peut combiner Paseo, Kettu et SSH ; priorité P>K>S, un canal par exécution, pas de réexécution après délai, présence en P/K/S. Les trois canaux offrent les mêmes capacités (terminal/fichiers/transfert de services) ; ils ne diffèrent que par la connexion et les prérequis réseau.

| Canal | Connexion | Prérequis réseau |
| --- | --- | --- |
| Paseo | Coller le lien d'appairage | Relais ; fonctionne derrière un NAT |
| Kettu | `kettu pair -y` puis coller aussitôt (~5 min) | Relais ; fonctionne derrière un NAT ; relais officiel : même compte connecté côté plateforme |
| SSH | Hôte, port, utilisateur, mot de passe/clé | Direct ; transfert de service : port publiquement joignable requis |

## Architecture

```text
Navigateur/PWA → Cloudflare Worker + Durable Object (agent cloud) → Paseo / Kettu / SSH → appareils
                                          └→ D1 (appareils, sessions, enregistrements)
```

## Déploiement

**Le Worker est la plateforme** (API, agent, tunnels, frontend) ; **Pages est la porte d'entrée** (domaine principal + hash d'aperçu). Worker seul fonctionne, sans entrée hash.

1. Compte Cloudflare ; localement Python 3 (+requests) et Node.js 22+.
2. Déployer le Worker : `CF_ACCOUNT_ID='<id>' CF_API_TOKEN='<token>' python3 deploy/deploy.py` (crée D1, génère jeton/clés, envoie, auto-vérifie ; sauvegardez ces fichiers).
3. Déployer Pages lié au Worker ; renseigner le domaine principal dans les réglages système.
4. Ouvrir la console, se connecter avec le jeton généré, configurer un modèle, ajouter des appareils.

Détails : aide intégrée et [manuel de l'agent](skills/mesh-platform/SKILL.md).

## Licence

[AGPL-3.0](LICENSE)
