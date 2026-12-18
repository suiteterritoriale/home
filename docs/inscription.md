# Parcours d'inscription des collectivités

Ce document décrit le formulaire de contact (`/bienvenue/[siret]/contact`) : ce que voit la
collectivité, ce que fait le serveur à chaque étape et pourquoi.

| Rôle                | Fichier                                                                             |
| ------------------- | ----------------------------------------------------------------------------------- |
| Page et formulaire  | `src/pages/bienvenue/[siret]/contact.tsx`                                           |
| API d'inscription   | `src/pages/api/communes/signup.ts`                                                  |
| API de confirmation | `src/pages/api/communes/rendezvous/confirm.ts`                                      |
| Messages API        | `src/lib/messages.ts`                                                               |
| RDV Service Public  | `src/lib/rdvsp/index.ts` (lecture HTML), `src/lib/rdvsp/server.ts` (requêtes, état) |
| Webinaires          | `src/lib/webinaires/index.ts`, `server.ts` (liste), `caldav.ts` (inscription)       |
| Cache               | `src/lib/cache.ts` (table Postgres `cache`)                                         |

## Vue d'ensemble

```mermaid
flowchart TD
    A[Formulaire] --> B[POST /api/communes/signup]
    B --> C{Validation, SIRET,<br/>créneau ou webinaire connu ?}
    C -- non --> C1[400 / 404 / 409 avec refresh]
    C -- oui --> D[Notification Messages API]
    D -- échec --> D1[500, rien d'autre n'est appelé]
    D -- ok --> E{Choix}
    E -- aucun / OPSN --> F[201 Inscription réussie]
    E -- webinaire --> G[Ajout de l'invité par CalDAV] --> F
    E -- rendez-vous --> H[RDV Service Public envoie un code par email]
    H --> I[200 requiresCode]
    I --> J[POST /api/communes/rendezvous/confirm]
    J --> K[Réservation sur RDV Service Public]
```

Principe directeur : **l'inscription est enregistrée par la notification Messages, avant tout le
reste.** Une panne de RDV Service Public ou du calendrier ne fait jamais échouer l'inscription : la
demande est déjà chez l'équipe, qui reçoit en plus une tâche manuelle (voir « Pannes »).

## Les trois choix proposés

Le formulaire propose un seul de ces blocs, selon la collectivité (`contact.tsx`,
`getServerSideProps`).

| Condition                                                                                                                   | Bloc affiché                                     |
| --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| Au moins un opérateur avec `isPerimetre` couvre la collectivité                                                             | Structure de mutualisation (OPSN)                |
| Pas d'opérateur de périmètre, RPNT (`1.1` ET `1.2`) OU (`2.2` ET email ne finissant pas par `.com`), et au moins un créneau | Rendez-vous individuel (RDV Service Public)      |
| Pas d'opérateur de périmètre, pas de créneau disponible, au moins un webinaire à venir                                      | Webinaire de présentation                        |
| Aucun des cas ci-dessus                                                                                                     | « Votre demande » (précisions et services seuls) |

Le rendez-vous et le webinaire remplacent le bloc OPSN : sans OPSN, c'est l'ANCT qui accompagne la
collectivité. Le webinaire est le repli du rendez-vous individuel. Chaque bloc de créneaux propose
aussi « Aucun créneau ne me convient » (constante `NO_SLOT_VALUE`).

### OPSN (structure de mutualisation)

- **Donnée** : les opérateurs de la collectivité viennent de la base
  (`findOrganizationsWithOperators`, tables `st_operators` et `st_organizations_to_operators`).
  `isPerimetre` : l'opérateur couvre la collectivité. `isAdherent` : la collectivité en est membre.
- **Formulaire** : une case « Je souhaite que _l'opérateur_ me recontacte » par opérateur de
  périmètre. L'opérateur peut être présélectionné par `?operator=<id>` (liens des pages services et
  onboarding).
- **API** : `operatorId` est retrouvé parmi les opérateurs de la collectivité (un identifiant
  inconnu est ignoré). Le message Messages contient `OPSN` (nom) et `Membre OPSN` (Oui/Non).
- **Pourquoi** : l'OPSN contacte lui-même la collectivité. Aucun appel externe, donc rien à
  réserver.

### Rendez-vous individuel (RDV Service Public)

RDV Service Public n'offre pas d'API pour réserver sans compte. Le serveur reproduit donc le
parcours d'un visiteur sur le site : lecture de la page de réservation, puis connexion par code
envoyé par email, puis création du rendez-vous.

**Lecture des créneaux** (`getRendezVousSlots`)

- `SIGNUP_RDVSP_URL` est la page `prendre_rdv` du motif. Les créneaux sont les liens
  `…/users/rdv_wizard_step/new?starts_at=…` de la page. Le lien « semaine suivante » est suivi
  jusqu'à 6 jours de créneaux, au plus 4 pages.
- Cache Postgres de 12 minutes, réchauffé toutes les 10 minutes par `make rdv-refresh` (cron). Si RDV Service Public ne répond pas, la dernière copie est servie.
  Sans copie, la section disparaît et le formulaire retombe sur le webinaire ou « Votre demande ».
  Si une semaine après la première ne charge pas, la liste incomplète n'est pas mise en cache : on
  garde l'ancienne copie, ou on affiche ce qui a été lu.
- Quand le visiteur envoie un créneau absent du cache, le serveur interroge la semaine de ce
  créneau. Si cette page ne répond pas, l'inscription est enregistrée avec une tâche manuelle : une
  panne n'est pas présentée comme « créneau pris ».
- Une page qui ne donne aucun créneau envoie un message Sentry (« No rendez-vous slot found… »).
  Une absence de disponibilité et un changement de mise en page se ressemblent : l'alerte est parfois
  un faux positif.

**Étape 1, démarrage** (`startRendezVousBooking`, appelée par `signup.ts`)

1. Le serveur ouvre le lien du créneau. Si RDV Service Public renvoie vers `/prendre_rdv`, le
   créneau est pris : le cache est vidé et la page reçoit `409` avec `refresh`.
2. Il lit la page de connexion (jeton CSRF) et demande un code (`POST /users/login_codes`). **RDV
   Service Public envoie le code par email au visiteur**, ce qui vérifie son adresse.
3. Les cookies de session sont gardés dans le cache Postgres sous un jeton aléatoire de 256 bits
   (`rendezVous:booking:<jeton>`, 30 minutes). Le navigateur ne reçoit que ce jeton.
4. Les états expirés sont purgés au passage, sans attendre la réponse (`deleteExpired`).

**Étape 2, confirmation** (`confirm.ts` puis `confirmRendezVousBooking`)

1. Le visiteur saisit le code à 6 chiffres. Le serveur rejoue la session sauvegardée : validation du
   code, fiche usager, page d'assistant de réservation. Si l'adresse a plusieurs fiches usager, le
   serveur ne devine pas laquelle est la bonne : la réservation passe en tâche manuelle.
2. Il envoie le formulaire de l'assistant avec les champs cachés de la page, le nom et le prénom, le
   téléphone de la collectivité (s'il existe) et `notify_by_sms=0` (jamais de SMS : ce sont des
   lignes fixes), `notify_by_email=1`.
3. Succès : redirection vers `/users/rdvs/…`. L'état est supprimé et le cache des créneaux vidé.

Toutes les redirections sont refusées si elles sortent de l'origine de `SIGNUP_RDVSP_URL`.
`SIGNUP_RDVSP_URL` doit être en HTTPS (le HTTP n'est accepté que vers `localhost`, hors production,
pour un serveur factice). Une confirmation en attente s'arrête si l'opérateur vide cette
variable ou en change l'origine (le domaine).

### Webinaire (calendrier CalDAV)

Le calendrier des webinaires est lu et écrit par CalDAV, avec le même compte
(`WEBINAIRES_CALDAV_*`), via la bibliothèque `tsdav`. Il n'y a pas de flux iCal séparé.

**Liste** (`getUpcomingWebinaires`)

- Une seule requête de calendrier (`REPORT`) pour les événements des 12 prochains mois, lus avec
  `ts-ics` (un événement par session, les événements annulés et les doublons sont écartés).
- Cache Postgres d'une heure, avec repli sur la dernière copie si le calendrier ne répond pas. Le
  cache ne garde que `uid`, titre et dates : jamais les données du calendrier, qui contiennent les
  adresses des invités.
- 4 webinaires au plus sont affichés. Les heures sont affichées à l'heure de Paris.
- Une même séance sous plusieurs `UID` n'est affichée qu'une fois (l'`UID` gardé ne dépend pas de
  l'ordre des réponses), mais tous les `UID` restent acceptés à l'inscription.
- Une séance annulée (`STATUS:CANCELLED`) n'est ni affichée ni acceptée à l'inscription.
- `WEBINAIRES_CALDAV_URL` doit être en HTTPS (même exception pour `localhost` hors production).
- Si le calendrier ne répond pas au moment de vérifier le webinaire choisi, et qu'aucune copie n'est
  en cache, l'inscription est enregistrée avec une tâche manuelle : ce n'est pas présenté comme
  « webinaire disparu ».

**Inscription** (`addWebinaireAttendee`)

1. `REPORT` pour récupérer l'événement (par `UID`) avec son `ETag`.
2. Ajout de l'invité (`ATTENDEE`) et de `X-JMAP-HIDE-ATTENDEES:TRUE` sur **chaque `VEVENT`** de la
   réunion. Seules des lignes sont insérées, le reste de l'événement (propriétés `X-` inconnues,
   alarmes, fuseaux) est conservé tel quel. Le résultat est relu et vérifié avant l'envoi.
3. `PUT` avec `If-Match: <ETag>`. Sur `412` (quelqu'un a écrit entre-temps), nouvelle lecture et
   nouvel essai : 3 essais, 1 à 2 secondes d'attente aléatoire entre chacun.
4. Un invité déjà présent n'est pas ajouté deux fois (pas de `PUT`).

**Qui envoie l'invitation ?** Le serveur calendrier : à l'ajout d'un invité, SabreDAV génère un
message iTIP que le service calendrier transforme en email. Cela suppose que `ORGANIZER` de
l'événement soit le compte du calendrier. Sinon l'ajout réussit mais aucune invitation ne part.

**Pourquoi masquer les invités ?** Sans cela, chaque invité reçoit les adresses de tous les autres.
La propriété `X-JMAP-HIDE-ATTENDEES` (suiteterritoriale/calendars, PR 235) fait que chaque message
ne liste que l'invité, l'organisateur et les salles.

## Étapes de l'API d'inscription

`POST /api/communes/signup`, dans l'ordre :

1. **Limite** : 5 inscriptions par heure et par IP (mémoire de l'instance). L'IP est celle posée par
   Caddy dans `X-Forwarded-For` (voir `src/caddy/Caddyfile`, `trusted_proxies_strict`).
2. **Validation** : champs obligatoires, tous de type texte, CGU acceptées, email simple (sans
   espace, guillemet, séparateur ni saut de ligne, 254 caractères au plus), 1024 caractères au plus
   par champ.
3. **Collectivité** : recherche par SIRET (`404` sinon, avec un message Sentry).
4. **Rendez-vous demandé** : refusé (`400`) si la collectivité n'y a pas droit (opérateur de
   périmètre ou critères RPNT absents).
5. **Créneau et webinaire** : retrouvés dans le cache, puis dans la source. Inconnus : `409` avec
   `refresh` (la page recharge les créneaux sans perdre ce qui est saisi).
6. **Notification Messages** (voir plus bas). Un échec arrête tout : `500`.
7. **Rendez-vous** : démarrage de la réservation (étape 1 ci-dessus).
8. **Webinaire** : ajout de l'invité.
9. **Réponse** : `200 requiresCode` si une réservation attend son code, sinon `201`.

## Messages API

Chaque inscription est envoyée à l'équipe par la Messages API de La Suite : `POST
<SIGNUP_MESSAGES_API_ENDPOINT>deliver/`, en-tête `X-Channel-ID`, corps `{ email, textBody }`
(`src/lib/messages.ts`).

- **Contenu** : collectivité et SIRET, nom, email, fonction, téléphone, code postal, OPSN, membre
  OPSN, rendez-vous (créneau, webinaire ou « Aucun créneau… »), précisions.
- **Pourquoi en premier** : c'est le seul enregistrement de l'inscription. Il part avant les appels
  à RDV Service Public et au calendrier, même si le visiteur doit ensuite recommencer (l'équipe peut
  alors recevoir deux notifications, ce qui est accepté).
- **Fiabilité** : délai de 10 secondes, un nouvel essai après une erreur réseau, un délai dépassé ou
  une erreur 5xx. Pas de nouvel essai pour une erreur 4xx.
- **Tâche manuelle** : si la réservation ou le calendrier échoue, un second message « Action
  manuelle requise pour l'inscription de … » précise quoi faire. Il en va de même si la réservation
  échoue après la validation du code. Si ce second message n'est pas livré, un message Sentry le
  signale (« Manual follow-up not delivered… ») : la tâche reste dans Sentry.
- **Sans configuration** : en développement, l'étape est ignorée. Ailleurs, l'inscription échoue
  avec un message Sentry.

## Pannes

| Panne                                             | Ce que voit le visiteur                             | Ce que reçoit l'équipe                 |
| ------------------------------------------------- | --------------------------------------------------- | -------------------------------------- |
| Messages API                                      | Erreur, il peut réessayer                           | Rien (Sentry)                          |
| RDV Service Public ou calendrier en panne         | « Demande enregistrée, l'équipe vous recontactera » | Notification et tâche manuelle, Sentry |
| Créneau ou webinaire pris entre-temps             | Message et liste rafraîchie, formulaire conservé    | Rien                                   |
| Panne pendant la liste des créneaux ou webinaires | Copie en cache, ou section absente                  | Journaux seulement                     |
| Réservation impossible après validation du code   | « Demande confirmée, vous serez recontacté »        | Tâche manuelle, Sentry                 |
| Code erroné ou expiré                             | Message d'erreur, nouvelle saisie                   | Rien                                   |

Les messages d'erreur serveur sont affichés comme du texte, jamais comme du HTML
(`tests-vitest/contactEscaping.spec.tsx`).

## Configuration

| Variable                                                     | Rôle                                                                          |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| `SIGNUP_MESSAGES_API_ENDPOINT`, `SIGNUP_MESSAGES_CHANNEL_ID` | Messages API (obligatoire hors développement)                                 |
| `SIGNUP_RDVSP_URL`                                           | Page `prendre_rdv` du motif. Vide : pas de rendez-vous individuel             |
| `WEBINAIRES_CALDAV_URL`                                      | Calendrier des webinaires. Vide : pas de choix de webinaire                   |
| `WEBINAIRES_CALDAV_USERNAME`, `WEBINAIRES_CALDAV_PASSWORD`   | Compte du calendrier (mot de passe = identifiant du canal suivi de son jeton) |

## Caches Postgres

| Clé                          | Durée  | Contenu                                      |
| ---------------------------- | ------ | -------------------------------------------- |
| `rendezVous:slots:v2:<url>`  | 12 min | Pages HTML des créneaux                      |
| `rendezVous:booking:<jeton>` | 30 min | Session RDV Service Public d'une réservation |
| `webinaires:caldav:<url>`    | 90 min | Liste des webinaires (uid, titre, dates)     |

La table `cache` est créée au premier usage. Les états de réservation expirés sont purgés à chaque
démarrage de réservation.

## Observabilité

- Sentry : échec d'une étape secondaire (étiquette `target` : `rendezvous` ou `webinaire`),
  réservation à faire à la main, configuration Messages absente, SIRET inconnu, aucun créneau lu.
- Journaux : toutes les erreurs d'appel externe, avec le motif.
- Un créneau ou un webinaire disparu, un mauvais code et un code expiré ne sont pas envoyés à Sentry.

## Tests

- Unitaires (`npm run test:unit`) : `signupApi.spec.ts`, `confirmApi.spec.ts`, `messages.spec.ts`,
  `rendezVous.spec.ts`, `webinaires.spec.ts`, `webinairesServer.spec.ts`,
  `webinairesCalDav.spec.ts`, `contactEscaping.spec.tsx`. Aucun ne contacte de service réel.
- À la main : ne jamais utiliser les identifiants de production. Lancer l'application avec des
  serveurs factices pour Messages, RDV Service Public et CalDAV, et la base locale.

## Points d'attention

- Les services choisis sur la page (`?services=…`) sont envoyés par le formulaire mais pas repris
  dans le message Messages.
- La lecture de RDV Service Public repose sur sa mise en page. Un changement peut vider la liste des
  créneaux sans erreur visible : c'est le message Sentry « No rendez-vous slot found… » qui prévient.
- Les limites de débit sont en mémoire : elles sont par instance.
- Une invitation de webinaire n'est envoyée que si `ORGANIZER` correspond au compte du calendrier.
