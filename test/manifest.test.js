// -----------------------------------------------------------------------------
// The manifest is the contract with Gladys and the store: these tests tie it
// to the code, so a key renamed on one side only fails here. No version is
// written here: it is read from package.json.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createFakeGladys } from '@gladysassistant/integration-sdk/testing';
import { DEFAULTS, LANGUAGES } from '../src/config.js';
import { ACTIONS, MAX_POWER_KW, POLL_SECONDS, USER_AGENT, VERSION } from '../src/constants.js';
import { KINDS, buildDevice } from '../src/devices.js';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const manifest = JSON.parse(read('gladys-assistant-integration.json'));
const handlers = read('src/handlers.js');
const pkg = JSON.parse(read('package.json'));

function* texts(node, path = '') {
  if (Array.isArray(node)) {
    for (const [i, entry] of node.entries()) yield* texts(entry, `${path}[${i}]`);
  } else if (node && typeof node === 'object') {
    if ('en' in node || 'fr' in node) {
      yield [path, node];
      return;
    }
    for (const [key, value] of Object.entries(node)) yield* texts(value, `${path}.${key}`);
  }
}

test('the store basics; one version everywhere, never written in the code', () => {
  assert.equal(manifest.manifest_version, 1);
  assert.equal(manifest.type, 'device');
  assert.ok(manifest.name.length <= 30);
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.equal(manifest.docker_image, `ghcr.io/lm1lc3n7/gladys-solar-manager:${manifest.version}`);
  assert.equal(manifest.version, pkg.version);
  const lock = JSON.parse(read('package-lock.json'));
  assert.equal(lock.version, manifest.version);
  assert.equal(lock.packages[''].version, manifest.version);
  assert.equal(VERSION, pkg.version);
  assert.ok(USER_AGENT.startsWith(`gladys-solar-manager/${pkg.version} (+https://github.com/`));
  assert.equal(pkg.scripts.test, 'node --test --test-timeout=60000');
  assert.deepEqual(manifest.transports, ['cloud']);
  assert.deepEqual(manifest.countries, ['CH']);
  assert.equal(manifest.gladys_version, '>=5.3.0');
  assert.deepEqual(manifest.categories, ['energy']);
  assert.equal(manifest.keywords, undefined);
  assert.equal(
    manifest.cover_image,
    'https://raw.githubusercontent.com/LM1LC3N7/gladys-solar-manager/main/cover.png',
  );
  for (const lang of ['en', 'fr']) {
    const length = manifest.description[lang].length;
    assert.ok(length >= 10 && length <= 100, `description.${lang}: ${length} characters`);
    const docs = read(`docs/${lang}.md`);
    assert.ok(docs.length >= 300, `docs/${lang}.md is too short for the store`);
    assert.match(docs, /not[\s>]+affiliated[\s>]+with|sans[\s>]+lien[\s>]+avec/i);
    assert.match(
      docs,
      /never[\s>]+tested[\s>]+with[\s>]+a[\s>]+real[\s>]+device|jamais[\s>]+testée?[\s>]+avec[\s>]+un[\s>]+vrai[\s>]+appareil/i,
    );
  }
  for (const file of [
    'docs/en.md',
    'docs/fr.md',
    'README.md',
    'CHANGELOG.md',
    'TODO.md',
    'CLAUDE.md',
  ]) {
    assert.doesNotMatch(read(file), /chiffré|chiffrement|chiffrer|encrypt|hachage/i, file);
  }
  for (const [path, text] of texts(manifest)) {
    for (const lang of ['en', 'fr']) {
      assert.doesNotMatch(text[lang] ?? '', /chiffré|chiffrement|chiffrer|encrypt|hachage/i, path);
    }
  }
  assert.match(read('LICENSE'), /Apache License\s+Version 2\.0/);
  assert.doesNotMatch(read('LICENSE'), /Copyright 20\d\d [A-Z]/, 'no name in LICENSE');
  assert.ok(existsSync(new URL('../THIRD_PARTY_NOTICES.md', import.meta.url)));
  assert.match(read('Dockerfile'), /COPY LICENSE THIRD_PARTY_NOTICES\.md/);
  assert.match(read('Dockerfile'), /COPY package\.json/, 'the version is read from package.json');
});

test('every text is in English and French', () => {
  for (const [path, text] of texts(manifest)) {
    for (const lang of ['en', 'fr']) assert.ok(text[lang]?.trim(), `${path} needs ${lang}`);
  }
});

test('the configuration matches the code; the key is a secret without default', () => {
  const fields = Object.fromEntries(manifest.config_schema.map((f) => [f.key, f]));
  for (const [key, value] of Object.entries(DEFAULTS)) {
    assert.ok(fields[key], `${key} is not in the config_schema`);
    assert.deepEqual(fields[key].default, value, key);
  }
  for (const field of manifest.config_schema) {
    assert.doesNotMatch(field.key, /^gladys_/, field.key);
    if (field.type === 'secret') assert.equal(field.default, undefined, field.key);
  }
  assert.deepEqual(
    fields.language.options.map((o) => o.value),
    LANGUAGES,
  );
  assert.equal(fields.api_key.type, 'secret');
  assert.equal(fields.api_key.required, true);
  assert.match(
    fields.api_key.description.en,
    /Kept by Gladys in its database, never shown again, sent only to Solar Manager/,
  );
  assert.match(
    fields.api_key.description.fr,
    /Gardée par Gladys dans sa base, jamais réaffichée, envoyée seulement à Solar Manager/,
  );
  assert.equal(fields.sm_id.type, 'string');
  assert.deepEqual(
    [fields.poll_seconds.min, fields.poll_seconds.max],
    [POLL_SECONDS.min, POLL_SECONDS.max],
  );
  assert.deepEqual(
    [fields.max_power_kw.min, fields.max_power_kw.max],
    [MAX_POWER_KW.min, MAX_POWER_KW.max],
  );
  for (const field of manifest.config_schema) {
    if (field.placeholder) assert.equal(typeof field.placeholder, 'object', field.key);
    if (field.type === 'section') {
      for (const lang of ['en', 'fr']) assert.ok(field.description[lang].length <= 1000);
      assert.ok(field.links.every((l) => l.url.startsWith('https://')));
    }
  }
});

test('the actions are those of the code, with a handler each', () => {
  assert.deepEqual(manifest.actions.map((a) => a.key).sort(), Object.values(ACTIONS).sort());
  for (const name of Object.keys(ACTIONS)) {
    assert.ok(handlers.includes(`onAction(ACTIONS.${name}`), `ACTIONS.${name} has no handler`);
  }
  for (const action of manifest.actions) {
    assert.equal(action.fields, undefined);
    assert.ok(action.timeout_seconds >= 5 && action.timeout_seconds <= 120);
  }
});

test('the devices: names of 30 characters at most, read only, units of the core, no switch', async () => {
  const gladys = createFakeGladys();
  await gladys.connect();
  const devices = [];
  for (const language of LANGUAGES) {
    for (const kind of Object.keys(KINDS)) devices.push(buildDevice(gladys, kind, 'SM1', language));
  }
  for (const device of devices) {
    assert.ok(device.name.length <= 30, device.name);
    for (const feature of device.features) {
      assert.ok(feature.name.length > 0 && feature.name.length <= 30, feature.name);
      assert.equal(feature.read_only, true);
      assert.notEqual(feature.category, 'switch');
      assert.notEqual(feature.type, 'binary');
      // supported_options: the rules of the core (none are published here).
      if (feature.supported_options !== undefined) {
        assert.ok(Array.isArray(feature.supported_options));
        const values = new Set();
        for (const option of feature.supported_options) {
          assert.equal(typeof option.label, 'string');
          assert.equal(option.label, option.label.trim());
          assert.ok(option.label.length > 0);
          assert.ok(Number.isInteger(option.value) || typeof option.value === 'string');
          assert.deepEqual(Object.keys(option).sort(), ['label', 'value']);
          assert.ok(!values.has(option.value));
          values.add(option.value);
        }
      }
    }
  }
  // The fake Gladys checks categories, types and units like the core.
  await gladys.publishDiscoveredDevices(devices.slice(0, 3));
});
