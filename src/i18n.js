// -----------------------------------------------------------------------------
// Texts shown in Gladys (connection status, buttons, device and feature
// names), in English and French. Names are 30 characters at most.
// -----------------------------------------------------------------------------

/** The text of `texts` in `language`, English otherwise. */
export const word = (texts, language) => texts[language] ?? texts.en;

const both = (en, fr) => ({ en, fr });

/** Two messages one after the other, in each language. */
export const join = (...messages) =>
  both(messages.map((m) => m.en).join(' '), messages.map((m) => m.fr).join(' '));

/** "25 s" / "25 min" / "3 h". */
export function age(ms) {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 120) return both(`${seconds} s`, `${seconds} s`);
  const minutes = Math.round(seconds / 60);
  if (minutes < 120) return both(`${minutes} min`, `${minutes} min`);
  const hours = Math.round(minutes / 60);
  return both(`${hours} h`, `${hours} h`);
}

/** A number of kWh, as shown: "1,234.5 kWh" / "1 234,5 kWh". */
const kwh = (value) =>
  both(
    `${value.toLocaleString('en-US', { maximumFractionDigits: 3 })} kWh`,
    `${value.toLocaleString('fr-FR', { maximumFractionDigits: 3 }).replace(/\u202f|\u00a0/g, ' ')} kWh`,
  );

export const DEVICE_NAMES = {
  site: both('Solar Manager', 'Solar Manager'),
  grid: both('Solar Manager – grid', 'Solar Manager – réseau'),
  battery: both('Solar Manager – battery', 'Solar Manager – batterie'),
};

export const FEATURE_NAMES = {
  pv_power: both('Solar power', 'Puissance solaire'),
  production_index: both('Solar production (index)', 'Production solaire (index)'),
  production_30min: both('Solar production (30 min)', 'Production solaire (30 min)'),
  consumption_power: both('Home consumption (W)', 'Consommation maison (W)'),
  consumption_total: both('Home consumption (kWh)', 'Consommation maison (kWh)'),
  import_index: both('Bought from grid (index)', 'Achetée au réseau (index)'),
  import_power: both('Grid import (W)', 'Soutirage réseau (W)'),
  export_power: both('Grid export (W)', 'Injection réseau (W)'),
  export_total: both('Fed into grid (kWh)', 'Injectée au réseau (kWh)'),
  battery_level: both('Battery charge', 'Charge de la batterie'),
  charge_power: both('Battery charging (W)', 'Charge batterie (W)'),
  discharge_power: both('Battery discharging (W)', 'Décharge batterie (W)'),
};

export const T = {
  missingKey: both(
    'Enter the API key of your Solar Manager account, then save.',
    'Saisissez la clé d’API de votre compte Solar Manager, puis enregistrez.',
  ),
  badKey: both(
    'This API key is not valid (8 to 512 printable characters, no space).',
    'Cette clé d’API n’est pas valide (8 à 512 caractères imprimables, sans espace).',
  ),
  missingId: both(
    'Enter the Solar Manager ID (smId) of your gateway, then save.',
    'Saisissez l’identifiant Solar Manager (smId) de votre passerelle, puis enregistrez.',
  ),
  badId: both(
    'This Solar Manager ID is not valid (3 to 24 letters, digits, - or _).',
    'Cet identifiant Solar Manager n’est pas valide (3 à 24 lettres, chiffres, - ou _).',
  ),
  refused: both(
    'Solar Manager refused this API key (HTTP 401). Nothing more is sent with it: enter another key, or click "Test Solar Manager" to try it again once. A key with rotation on expires after 30 days.',
    'Solar Manager a refusé cette clé d’API (HTTP 401). Plus rien n’est envoyé avec elle : saisissez une autre clé, ou cliquez sur « Tester Solar Manager » pour l’essayer une fois. Une clé avec rotation expire au bout de 30 jours.',
  ),
  denied: both(
    'Solar Manager denies access to this gateway (HTTP 403): check the Solar Manager ID. Tried again later.',
    'Solar Manager refuse l’accès à cette passerelle (HTTP 403) : vérifiez l’identifiant Solar Manager. Nouvel essai plus tard.',
  ),
  storeUnreadable: both(
    'The /data volume of the integration cannot be read: nothing is sent until it can (read again every 10 s).',
    'Le volume /data de l’intégration est illisible : rien n’est envoyé tant qu’il l’est (relu toutes les 10 s).',
  ),
  configUnread: both(
    'The configuration could not be read from Gladys: tried again shortly.',
    'La configuration n’a pas pu être lue depuis Gladys : nouvel essai sous peu.',
  ),
  connecting: both('Reading Solar Manager…', 'Lecture de Solar Manager…'),
  ok: both('Connected to Solar Manager.', 'Connecté à Solar Manager.'),
  stale: (ago) =>
    both(
      `Solar Manager answers, but its live values are ${ago.en} old (gateway offline?): not published.`,
      `Solar Manager répond, mais ses valeurs en direct datent de ${ago.fr} (passerelle hors ligne ?) : non publiées.`,
    ),
  noTime: both(
    'Solar Manager answers without a readable date: values not published.',
    'Solar Manager répond sans date lisible : valeurs non publiées.',
  ),
  rangeDenied: both(
    'The energy statistics are not readable (HTTP 401/403): the energy indexes wait.',
    'Les statistiques d’énergie ne sont pas lisibles (HTTP 401/403) : les index d’énergie attendent.',
  ),
  held: (names) =>
    both(
      `Index held back (jump or drop): ${names.map((n) => n.en).join(', ')}. If it is right, click "Accept the held indexes".`,
      `Index retenu (saut ou baisse) : ${names.map((n) => n.fr).join(', ')}. S’il est juste, cliquez sur « Accepter les index retenus ».`,
    ),
  failed: (reason) =>
    both(
      `Reading Solar Manager failed (${reason}).`,
      `La lecture de Solar Manager a échoué (${reason}).`,
    ),
  rateLimited: (left) =>
    both(
      `Solar Manager asks to slow down (HTTP 429): paused for ${left.en}.`,
      `Solar Manager demande de ralentir (HTTP 429) : pause de ${left.fr}.`,
    ),
  unavailable: (left) =>
    both(
      `Solar Manager is unavailable (HTTP 5xx): paused for ${left.en}.`,
      `Solar Manager est indisponible (HTTP 5xx) : pause de ${left.fr}.`,
    ),
  budget: (left) =>
    both(
      `Daily number of requests reached: paused for ${left.en}.`,
      `Nombre de requêtes du jour atteint : pause de ${left.fr}.`,
    ),
  nextRead: (left) => both(`Next read in ${left.en}.`, `Prochaine lecture dans ${left.fr}.`),
  busy: both('A read is already running.', 'Une lecture est déjà en cours.'),
  cooldown: both('Tested less than 30 s ago.', 'Testé il y a moins de 30 s.'),
  accept: {
    nothing: both('No index is held back.', 'Aucun index n’est retenu.'),
    done: (names, values) =>
      both(
        `Accepted: ${names.map((n, i) => `${n.en} ${kwh(values[i]).en}`).join(', ')}. Taken at the next statistics read.`,
        `Accepté : ${names.map((n, i) => `${n.fr} ${kwh(values[i]).fr}`).join(', ')}. Pris à la prochaine lecture des statistiques.`,
      ),
  },
};
