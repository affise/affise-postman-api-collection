#!/usr/bin/env node
/**
 * Sync the Postman collection with the Affise OpenAPI spec.
 *
 * Usage:
 *   npx @redocly/cli bundle <affise-doc-swagger>/api-docs/openapi.yaml -o /tmp/affise-pm-sync/bundled.json --ext json
 *   node tools/sync-from-openapi.js /tmp/affise-pm-sync/bundled.json
 *
 * What it does (surgical, never deletes anything):
 *   - adds requests for spec operations missing from the collection;
 *   - appends spec query params missing from matched requests (disabled, with descriptions);
 *   - adds env placeholders for new {{vars}} to Demo.postman_environment.json;
 *   - reports params present in Postman but absent from the spec (no auto-removal).
 */
'use strict';

const fs = require('fs');
const path = require('path');

const bundledPath = process.argv[2] || '/tmp/affise-pm-sync/bundled.json';
const repoRoot = path.join(__dirname, '..');
const collectionPath = path.join(repoRoot, 'Affise Public API.postman_collection.json');
const envPath = path.join(repoRoot, 'Demo.postman_environment.json');

const spec = JSON.parse(fs.readFileSync(bundledPath, 'utf8'));
const collRaw = fs.readFileSync(collectionPath, 'utf8');
const coll = JSON.parse(collRaw);
const envRaw = fs.readFileSync(envPath, 'utf8');
const env = JSON.parse(envRaw);

const METHODS = ['get', 'post', 'put', 'delete', 'patch'];
const report = { fixed: [], added: [], paramsAdded: [], pmOnlyParams: [], envAdded: [] };

// ---------- helpers ----------

const normPath = p => p
  .toLowerCase()
  .replace(/\{\{[^}]+\}\}/g, '{}')
  .replace(/\{[^}]+\}/g, '{}')
  .replace(/:[a-z_][\w-]*/g, '{}')
  .replace(/\/\d+(?=\/|$)/g, '/{}')
  .replace(/\/+/g, '/')
  .replace(/\/$/, '');

const opKey = (method, p) => method.toUpperCase() + ' ' + normPath(p);

// param key normalization: status[] ~ status, detail[0][x] ~ detail, but filter[payment_status] stays distinct
const normParam = k => String(k || '').toLowerCase().replace(/\[\d*\]/g, '');

const sampleScalar = (schema = {}) => {
  if (schema.example !== undefined) return schema.example;
  if (schema.default !== undefined) return schema.default;
  if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0];
  return '';
};

const paramValue = p => {
  if (p.example !== undefined) return p.example;
  const v = sampleScalar(p.schema);
  if (v !== '' && typeof v === 'object') return JSON.stringify(v);
  return v;
};

const str = v => v === undefined || v === null ? '' : (typeof v === 'object' ? JSON.stringify(v) : String(v));

// flatten an object/array example into PHP-bracket formdata pairs
function flattenPairs(key, value, out) {
  if (Array.isArray(value)) {
    value.forEach((v, i) => flattenPairs(`${key}[${i}]`, v, out));
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) flattenPairs(`${key}[${k}]`, v, out);
  } else {
    out.push([key, str(value)]);
  }
  return out;
}

function schemaExample(schema, depth = 0) {
  if (!schema || depth > 4) return '';
  if (schema.example !== undefined) return schema.example;
  if (schema.default !== undefined) return schema.default;
  if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0];
  if (schema.type === 'object' || schema.properties) {
    const o = {};
    for (const [k, s] of Object.entries(schema.properties || {})) o[k] = schemaExample(s, depth + 1);
    return o;
  }
  if (schema.type === 'array') return [schemaExample(schema.items, depth + 1)];
  if (schema.type === 'integer' || schema.type === 'number') return 0;
  if (schema.type === 'boolean') return false;
  return '';
}

// ---------- spec operations ----------

const specOps = [];
for (const [p, item] of Object.entries(spec.paths || {})) {
  for (const m of METHODS) {
    if (!item[m]) continue;
    specOps.push({ method: m.toUpperCase(), path: p, op: item[m], key: opKey(m, p) });
  }
}

// ---------- collection index ----------

const pmIndex = new Map(); // key -> [{item, folderTrail}]
(function walk(items, trail) {
  for (const it of items || []) {
    if (it.item) walk(it.item, trail.concat(it.name));
    else if (it.request) {
      const u = it.request.url;
      const raw = typeof u === 'string' ? u : (u && u.raw) || '';
      const p = raw.split('?')[0].replace(/^https?:\/\/[^/]+/, '').replace(/^\{\{[^}]*(url|host|domain)[^}]*\}\}/i, '');
      const key = opKey(it.request.method || 'GET', p.startsWith('/') ? p : '/' + p);
      if (!pmIndex.has(key)) pmIndex.set(key, []);
      pmIndex.get(key).push({ item: it, trail });
    }
  }
})(coll.item, []);

const reindex = () => { pmIndex.clear(); (function walk(items, trail) {
  for (const it of items || []) {
    if (it.item) walk(it.item, trail.concat(it.name));
    else if (it.request) {
      const u = it.request.url;
      const raw = typeof u === 'string' ? u : (u && u.raw) || '';
      const p = raw.split('?')[0].replace(/^https?:\/\/[^/]+/, '').replace(/^\{\{[^}]*(url|host|domain)[^}]*\}\}/i, '');
      const key = opKey(it.request.method || 'GET', p.startsWith('/') ? p : '/' + p);
      if (!pmIndex.has(key)) pmIndex.set(key, []);
      pmIndex.get(key).push({ item: it, trail });
    }
  }
})(coll.item, []); };

// ---------- request builders ----------

const PATH_VAR_MAP = {
  id: ctx => /advertiser/.test(ctx) ? 'advertiser_id'
    : /payments/.test(ctx) ? 'payment_id'
    : /offer/.test(ctx) ? 'offer_id'
    : /user/.test(ctx) ? 'user_id'
    : /partner|affiliate/.test(ctx) ? 'affiliate_id'
    : 'id',
  number: () => 'invoice_number',
  offerid: () => 'offer_id',
  invoice_id: () => 'payment_id',
  product_feed_id: () => 'product_feed_id',
  preset_id: () => 'preset_id',
};

function pmPath(specPath) {
  return specPath.replace(/\{([^}]+)\}/g, (_, name) => {
    const fn = PATH_VAR_MAP[name.toLowerCase()];
    return '{{' + (fn ? fn(specPath) : name) + '}}';
  });
}

function apiKeyVar(specPath) {
  return /^\/(3\.[01]\/partner|4\.0\/affiliate|3\.0\/(balance|news|stats\/(find-subs|getbysub)))\b/.test(specPath)
    ? 'affiliate_api_key' : 'admin_key';
}

function buildQuery(op) {
  return (op.parameters || []).filter(p => p.in === 'query').map(p => {
    const q = { key: p.name, value: str(paramValue(p)) };
    if (p.description) q.description = p.description.trim().replace(/\s+/g, ' ').slice(0, 500);
    if (!p.required) q.disabled = true;
    return q;
  });
}

function buildBody(op) {
  const content = (op.requestBody && op.requestBody.content) || {};
  const formCt = content['multipart/form-data'] || content['application/x-www-form-urlencoded'];
  if (formCt) {
    const schema = formCt.schema || {};
    const example = formCt.example || schema.example;
    const required = new Set(schema.required || []);
    const pairs = [];
    if (example && typeof example === 'object') {
      for (const [k, v] of Object.entries(example)) flattenPairs(k, v, pairs);
      return { mode: 'formdata', formdata: pairs.map(([k, v]) => ({ key: k, value: v, type: 'text' })) };
    }
    const formdata = [];
    for (const [k, s] of Object.entries(schema.properties || {})) {
      const ex = schemaExample(s);
      const flat = flattenPairs(k, ex, []);
      for (const [fk, fv] of flat) {
        const f = { key: fk, value: fv, type: 'text' };
        const d = s.description && s.description.trim().replace(/\s+/g, ' ').slice(0, 500);
        if (d) f.description = (required.has(k) ? 'REQUIRED ' : '') + d;
        else if (required.has(k)) f.description = 'REQUIRED';
        if (!required.has(k)) f.disabled = true;
        formdata.push(f);
      }
    }
    return formdata.length ? { mode: 'formdata', formdata } : null;
  }
  const jsonCt = content['application/json'];
  if (jsonCt) {
    const example = jsonCt.example !== undefined ? jsonCt.example : schemaExample(jsonCt.schema);
    return {
      mode: 'raw',
      raw: JSON.stringify(example, null, 4),
      options: { raw: { language: 'json' } },
    };
  }
  return null;
}

function buildRequest(specOp) {
  const { method, path: specPath, op } = specOp;
  const p = pmPath(specPath);
  const segments = p.replace(/^\//, '').split('/');
  const query = buildQuery(op);
  const url = {
    raw: '{{baseUrl}}' + p,
    host: ['{{baseUrl}}'],
    path: segments,
  };
  if (query.length) url.query = query;
  const header = [];
  if ((op.parameters || []).some(h => h.in === 'header' && /^api-key$/i.test(h.name))) {
    header.push({ key: 'api-key', value: '{{' + apiKeyVar(specPath) + '}}' });
  }
  const request = { method, header, url, description: op.summary || '' };
  const body = buildBody(op);
  if (body) request.body = body;
  return { name: op.summary || method + ' ' + specPath, request, response: [] };
}

// ---------- folder placement ----------

const TAG_FOLDER = {
  'admin-advertisers': ['Advertiser managing (admin methods)'],
  'admin-billing': ['Advertiser billing (admin methods)'],
  'admin-affiliates': ['Affiliate managing (admin methods)'],
  'admin-users': ['User managing (admin methods)'],
  'admin-offers': ['Offer managing (admin methods)'],
  'admin-conversions': ['Conversions managing'],
  'admin-payments': ['Billing Api'],
  'admin-automation': ['Automation (admin methods)'],
  'admin-presets': ['Other managing (admin methods)', 'Presets (admin methods)'],
  'admin-stats': ['Statistics'],
  'admin-adcosts': ['Ad costs (admin methods)'],
  'admin-tickets': ['Other managing (admin methods)', 'Tickets'],
  'admin-smartlinks': ['Other managing (admin methods)', 'SmartLinks'],
  'admin-other': ['Other managing (admin methods)'],
  'advertiser-auth': ['Advertiser Methods'],
  'advertiser-offers': ['Advertiser Methods'],
  'advertiser-stats': ['Advertiser Methods'],
  'affiliate-profile': ['Affiliate Methods'],
  'affiliate-offers': ['Affiliate Methods', 'Offers Methods'],
  'affiliate-postbacks': ['Affiliate Methods', 'Postbacks Methods'],
  'affiliate-pixels': ['Affiliate Methods', 'Pixels Methods'],
  'affiliate-stats': ['Statistics', 'For Affiliate'],
  'affiliate-conversions': ['Affiliate Methods', 'Conversions managing'],
  'affiliate-news': ['Affiliate Methods'],
  'affiliate-smartlinks': ['Affiliate Methods'],
  'affiliate-other': ['Affiliate Methods'],
  'resources': ['Other managing'],
};

// where to insert brand-new top-level folders: after this anchor folder
const NEW_FOLDER_ANCHOR = {
  'Advertiser managing (admin methods)': 'Affiliate managing (admin methods)',
  'Advertiser billing (admin methods)': 'Advertiser managing (admin methods)',
  'Ad costs (admin methods)': 'Automation (admin methods)',
  'Advertiser Methods': 'Affiliate Methods',
};

function findFolder(items, name) {
  return (items || []).find(it => it.item && it.name === name);
}

function ensureFolder(trail) {
  let items = coll.item;
  let folder = null;
  for (const name of trail) {
    folder = findFolder(items, name);
    if (!folder) {
      folder = { name, item: [] };
      const anchor = NEW_FOLDER_ANCHOR[name];
      const idx = anchor ? items.findIndex(it => it.name === anchor) : -1;
      if (idx >= 0) items.splice(idx + 1, 0, folder);
      else {
        // insert before trailing loose requests (items without sub-items)
        const lastFolderIdx = items.reduce((acc, it, i) => (it.item ? i : acc), -1);
        items.splice(lastFolderIdx + 1, 0, folder);
      }
    }
    items = folder.item;
  }
  return folder;
}

function targetTrail(specOp) {
  const tag = (specOp.op.tags || [])[0];
  return TAG_FOLDER[tag] || ['Other managing'];
}

// ---------- 1. fix stale requests ----------

(function fixStale() {
  // Promocodes bulk creation: GET -> POST + body
  const bulkOp = specOps.find(o => o.key === 'POST /3.1/offers/promocodes/bulk');
  for (const { item } of pmIndex.get('GET /3.1/offers/promocodes/bulk') || []) {
    item.request.method = 'POST';
    if (item.request.url && item.request.url.query) delete item.request.url.query;
    const body = bulkOp && buildBody(bulkOp.op);
    if (body) item.request.body = body;
    report.fixed.push('Promocodes bulk creation: GET -> POST /3.1/offers/promocodes/bulk (+body from spec)');
  }
  // Remove several payment invoices: POST /3.1/payments/delete/{id} -> POST /3.1/payments/bulk-delete
  const bdOp = specOps.find(o => o.key === 'POST /3.1/payments/bulk-delete');
  for (const { item } of pmIndex.get('POST /3.1/payments/delete/{}') || []) {
    item.request.url = {
      raw: '{{baseUrl}}/3.1/payments/bulk-delete',
      host: ['{{baseUrl}}'],
      path: ['3.1', 'payments', 'bulk-delete'],
    };
    const body = bdOp && buildBody(bdOp.op);
    if (body) item.request.body = body;
    report.fixed.push('Remove several payment invoices: POST /3.1/payments/delete/{id} -> POST /3.1/payments/bulk-delete (+body from spec)');
  }
  reindex();
})();

// ---------- 2. add missing requests ----------

for (const specOp of specOps) {
  if (pmIndex.has(specOp.key)) continue;
  const trail = targetTrail(specOp);
  const folder = ensureFolder(trail);
  folder.item.push(buildRequest(specOp));
  report.added.push(`${specOp.method} ${specOp.path}  ->  ${trail.join(' / ')}`);
}
reindex();

// ---------- 3. sync query params of matched requests ----------

for (const specOp of specOps) {
  const matches = pmIndex.get(specOp.key) || [];
  const specQuery = (specOp.op.parameters || []).filter(p => p.in === 'query');
  for (const { item, trail } of matches) {
    const url = item.request.url;
    if (typeof url === 'string') continue;
    const existing = new Set((url.query || []).map(q => normParam(q.key)));
    const toAdd = specQuery.filter(p => !existing.has(normParam(p.name)));
    if (toAdd.length) {
      url.query = url.query || [];
      for (const p of toAdd) {
        const q = { key: p.name, value: str(paramValue(p)) };
        if (p.description) q.description = p.description.trim().replace(/\s+/g, ' ').slice(0, 500);
        q.disabled = true;
        url.query.push(q);
        report.paramsAdded.push(`${specOp.method} ${specOp.path}  [${trail.join('/')}]  + ${p.name}`);
      }
    }
    // report-only: postman params unknown to the spec
    const specKeys = new Set(specQuery.map(p => normParam(p.name)));
    for (const q of url.query || []) {
      if (!specKeys.has(normParam(q.key)) && !/api.?key/i.test(q.key)) {
        report.pmOnlyParams.push(`${specOp.method} ${specOp.path}  [${trail.join('/')}]  ? ${q.key}`);
      }
    }
  }
}

// ---------- 4. environment vars ----------

(function syncEnv() {
  const used = new Set();
  (function walk(items) {
    for (const it of items || []) {
      if (it.item) walk(it.item);
      else if (it.request) {
        const s = JSON.stringify(it.request);
        for (const m of s.matchAll(/\{\{(\w+)\}\}/g)) used.add(m[1]);
      }
    }
  })(coll.item);
  used.delete('baseUrl'); used.delete('tds_url');
  const have = new Set((env.values || []).map(v => v.key));
  for (const v of [...used].sort()) {
    if (!have.has(v)) {
      env.values.push({ key: v, value: 'XXXXXXXXXXXXXXXXXXXXX', enabled: true });
      report.envAdded.push(v);
    }
  }
})();

// ---------- write ----------

const eol = raw => raw.endsWith('\n') ? '\n' : '';
fs.writeFileSync(collectionPath, JSON.stringify(coll, null, '\t') + eol(collRaw));
fs.writeFileSync(envPath, JSON.stringify(env, null, '\t') + eol(envRaw));

// ---------- report ----------

console.log('=== Fixed (' + report.fixed.length + ') ===');
report.fixed.forEach(x => console.log('  ' + x));
console.log('\n=== Added requests (' + report.added.length + ') ===');
report.added.forEach(x => console.log('  ' + x));
console.log('\n=== Query params appended (' + report.paramsAdded.length + ') ===');
report.paramsAdded.forEach(x => console.log('  ' + x));
console.log('\n=== Postman-only params, not in spec — review manually (' + report.pmOnlyParams.length + ') ===');
report.pmOnlyParams.forEach(x => console.log('  ' + x));
console.log('\n=== Env vars added (' + report.envAdded.length + ') ===');
report.envAdded.forEach(x => console.log('  ' + x));
