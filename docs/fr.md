# Solar Manager pour Gladys Assistant

Cette intégration lit votre gestionnaire d'énergie **Solar Manager** (Suisse) par
l'**API cloud officielle de Solar Manager (v3)**, en **lecture seule** : rien
n'est jamais piloté (ni pompe à chaleur, ni borne, ni batterie, ni onduleur).

> Connecteur non officiel, **sans lien avec Solar Manager**. **Jamais testé avec
> un vrai compte et jamais testé avec un vrai appareil** (passerelle) : il suit la
> spécification officielle de l'API (Swagger « Solar Manager External API »
> 1.100.0) et n'a été testé que sur des réponses fabriquées. Les retours sont
> bienvenus sur le forum Gladys. Solar Manager est une marque de son
> propriétaire.

## Ce que vous obtenez

| Appareil                      | Fonction                    | Unité / type                   |
| ----------------------------- | --------------------------- | ------------------------------ |
| **Solar Manager** (toujours)  | Puissance solaire           | W, production                  |
|                               | Production solaire (index)  | kWh, **index de production**   |
|                               | Production solaire (30 min) | kWh, rempli par Gladys         |
|                               | Consommation maison (W)     | capteur simple                 |
|                               | Consommation maison (kWh)   | capteur simple (total)         |
| **Solar Manager – réseau**    | Achetée au réseau (index)   | kWh, **index de consommation** |
| (quand l'API le donne)        | Soutirage réseau (W)        | capteur simple                 |
|                               | Injection réseau (W)        | capteur simple                 |
|                               | Injectée au réseau (kWh)    | capteur simple (total)         |
| **Solar Manager – batterie**  | Charge de la batterie       | %                              |
| (quand l'API donne sa charge) | Charge batterie (W)         | capteur simple                 |
|                               | Décharge batterie (W)       | capteur simple                 |

Le réseau est un appareil à part : si votre compteur alimente déjà Gladys (autre
intégration), n'ajoutez pas cet appareil, sinon l'énergie achetée serait comptée
deux fois.

## Mise en place

1. Dans votre compte Solar Manager, créez une **clé d'API** (le menu exact n'a
   pas été vérifié avec un vrai compte : cherchez dans les réglages du compte ou
   développeur de l'application web Solar Manager). Laissez la **rotation des
   clés désactivée** : une clé renouvelée change à chaque renouvellement et
   l'intégration ne peut pas la garder.
2. Relevez l'**identifiant Solar Manager (smId)** de votre passerelle dans
   l'application Solar Manager.
3. Dans Gladys, ouvrez l'intégration, collez la clé et le smId, enregistrez.
4. Dans **Découverte**, ajoutez les appareils voulus.

La clé est gardée par Gladys dans sa base, jamais réaffichée, envoyée seulement à
Solar Manager (dans l'en-tête `x-api-key`, en HTTPS). Elle n'est jamais écrite
dans les journaux, le statut ni le volume `/data` de l'intégration.

## Comment elle lit

- **Valeurs en direct** chaque minute (réglage de 60 à 3 600 s) : puissances et
  charge de la batterie. Une valeur n'est publiée que si sa date (donnée par Solar
  Manager) est nouvelle et a moins de 2 heures ; une passerelle hors ligne se voit
  dans le statut, et ses anciennes valeurs ne sont pas republiées.
- **Énergie** toutes les 15 minutes : l'API n'a pas de compteur à vie, l'intégration
  additionne donc l'énergie des statistiques par 5 minutes, chaque période une
  fois, une fois terminée depuis 10 minutes. Ce qu'elle a compté est enregistré
  dans `/data` avant d'être affiché : un redémarrage ne compte rien deux fois.
  Dans le doute elle compte moins, jamais plus : une période au-dessus de votre
  puissance maximale, négative ou illisible n'est pas comptée ; après une panne de
  plus de 2 jours, les périodes plus anciennes sont perdues.
- Les **deux index** (production solaire, énergie achetée) sont vérifiés encore
  avant que Gladys les compte : une baisse ou un saut est retenu, affiché dans le
  statut, et pris seulement quand vous cliquez sur **Accepter les index retenus**.
- **Une requête à la fois.** Solar Manager ne publie pas de quota : au rythme par
  défaut l'intégration envoie environ 1 540 requêtes par jour, et s'arrête à 2 000
  jusqu'au lendemain (UTC).

## Erreurs et pauses

| Cas                                             | Ce que fait l'intégration                                                                                                                                                                                   |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| HTTP 401 sur les valeurs en direct              | Clé refusée : plus rien n'est envoyé avec elle tant que vous n'enregistrez pas une autre clé ou ne cliquez pas sur **Tester Solar Manager** (un essai par clic, à 30 s d'intervalle). Gardé au redémarrage. |
| HTTP 403, ou 401/403 sur les statistiques       | Pas une clé refusée : nouvel essai plus tard (les statistiques toutes les 30 puis 60 minutes).                                                                                                              |
| HTTP 429                                        | Pause de la durée `Retry-After` (1 minute à 6 heures, 15 minutes sans elle), sur tous les chemins, gardée au redémarrage.                                                                                   |
| HTTP 5xx                                        | Pause de 5, 15, 30, puis 60 minutes, gardée au redémarrage.                                                                                                                                                 |
| Erreur réseau, délai dépassé, réponse illisible | Nouvel essai après deux fois l'intervalle, puis le double, jusqu'à 30 minutes.                                                                                                                              |
| `/data` illisible                               | Rien n'est envoyé ; relu toutes les 10 secondes.                                                                                                                                                            |

Le bouton **Tester Solar Manager** affiche le dernier résultat et la prochaine
lecture. Il ne lit que si l'intervalle est passé depuis la dernière lecture (jamais
pendant une pause), ou une fois par clic après une clé refusée.

## Limites

- Une passerelle par intégration. Les données par appareil (pompe à chaleur, borne,
  prises) et les points de pilotage ne sont pas lus dans cette version.
- Réponses bornées (1 Mo, 15 s).
- Pays : Suisse (Solar Manager se vend aussi en Allemagne et en Autriche ; cela
  devrait y marcher aussi, sans essai).
