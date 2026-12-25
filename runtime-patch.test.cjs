'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const {
  beginConfigTransaction,
  createRuntimeDirectory,
  forceV1Catalog,
  recoverConfigTransaction,
  rewriteConfig,
} = require('./catalog-override.cjs');
const {
  applyPatch,
  CdpPipe,
  hookFailure,
  HOOK_BASELINE_VERSION,
  PATCHES,
  packageVersionFromExecutable,
  patchForUrl,
  planForUrl,
  rewriteResponse,
  recordPatchedResponse,
  interceptionPatterns,
} = require('./runtime-patch.cjs');

test('selects only the matching route and composer chunks for each December build', () => {
  const root = 'app://-/assets/async/';
  const reused = root + '596785.5dae3a40a5.js';
  for (const [version, route, summary = '436644', composer = '42601'] of [
    ['26.1201.5006.0', '410790'], ['26.1209.4106.0', '410790'],
    ['26.1209.4107.0', '398180'], ['26.1210.1.0', '398180'],
    ['26.1212.2499.0', '398180'], ['26.1212.2500.0', '568254'],
    ['26.1212.5554.0', '568254'], ['26.1212.5555.0', '300888'],
    ['26.1215.5371.0', '300888'], ['26.1215.5372.0', '359005', '955083'],
    ['26.1218.6709.0', '359005', '955083'], ['26.1218.6710.0', '465127', '302767', '812131'],
  ]) {
    assert.equal(planForUrl(reused, version), undefined);
    const expected = [route, composer, summary];
    const known = ['410790', '398180', '568254', '300888', '359005', '436644', '955083', '42601', '465127', '302767', '812131'];
    for (const other of known.filter(id => !expected.includes(id)))
      assert.equal(planForUrl(root + other + '.0000000000.js', version), undefined);
    const patterns = interceptionPatterns(version).map(pattern => pattern.urlPattern);
    assert.deepEqual(patterns.filter(pattern => /^app:\/\/-\/assets\/async\/\d/.test(pattern)).sort(),
      expected.map(id => root + id + '.*.js').sort());
    for (const id of expected)
      assert.ok(planForUrl(root + id + '.0000000000.js', version));
    assert.equal(planForUrl('https://example.com/assets/async/' + route + '.0000000000.js', version), undefined);
  }
  assert.ok(planForUrl(reused, '26.1106.6628.0'));
  assert.ok(interceptionPatterns('26.1106.6628.0').some(pattern => pattern.urlPattern === root + '596785.*.js'));
});

test('26.1212 direct calls keep both guards and open the interactive tab from either view', () => {
  const plan = file => planForUrl('app://-/assets/async/' + file, '26.1212.2500.0');
  const primary = plan('568254.5f0e206088.js');
  const summary = plan('436644.aec08047ac.js');
  const panel = 'tv.openLocalConversationSubagentsPanel(W,{hostId:G,parentConversationId:b,selectedConversationId:e.conversationId,selectedDisplayName:e.displayName})';
  const open = 'tp.openLocalConversationBackgroundAgent(W,{backgroundAgent:e,hostId:G})';
  const main = 'if(null!=b){if(!e.canInteract)return void ' + panel + ';' + open + '}';
  const overview = 'null!=W&&(e.canInteract?' + open + ':' + panel + ')';
  const tab = 'return {props:{canInteract:n.canInteract,conversationId:n.conversationId}}';
  assert.equal(rewriteResponse(main, primary).source, 'if(null!=b){' + open + '}');
  const patchedTab = rewriteResponse(tab, plan('42601.eecb166250.js')).source;
  assert.equal(patchedTab, tab.replace('n.canInteract', '!0'));
  assert.equal(rewriteResponse(overview + ';' + tab, summary).source, 'null!=W&&(' + open + ');' + patchedTab);
  for (const bad of [main.replace('void ', 'void'), main.replace('hostId:G', 'hostId:X'),
    main.replace('tv.', '(0,tv.'), main.replace('backgroundAgent:e', 'backgroundAgent:x')])
    assert.throws(() => rewriteResponse(bad, primary), /got 0/);
  assert.throws(() => rewriteResponse(main + main, primary), /got 2/);
});

for (const chunk of ['728869.ecb810e6fa.js', '898327.ac6199d03c.js', '436644.0a9febfab8.js'])
test(`${chunk}: summary route and composer are patched atomically without losing the null guard`, () => {
  const plan = planForUrl('app://-/assets/async/' + chunk);
  const route = 'return t!=null&&(e.canInteract?(0,h.openLocalConversationBackgroundAgent)(t,{backgroundAgent:e,hostId:f}):(0,p.openLocalConversationSubagentsPanel)(t,{hostId:f,parentConversationId:g,selectedConversationId:e.conversationId,selectedDisplayName:e.displayName}))';
  const composer = 'return {props:{canInteract:n.canInteract,conversationId:n.conversationId}}';
  const source = 'return {route(e,t){' + route + '},composer(n){' + composer + '}}';
  const output = rewriteResponse(source, plan);
  const calls = [];
  const api = new Function('h','p','f','g', output.source)(
    {openLocalConversationBackgroundAgent: (...args) => calls.push(args)},
    {openLocalConversationSubagentsPanel: () => assert.fail('read-only panel opened')}, 'host', 'parent');
  for (const canInteract of [true, false]) {
    const agent = {conversationId:'child', canInteract};
    api.route(agent, 'tabs');
    assert.deepEqual(calls.at(-1), ['tabs', {backgroundAgent:agent, hostId:'host'}]);
    assert.equal(api.composer(agent).props.canInteract, true);
  }
  api.route(null, null);
  assert.equal(calls.length, 2);
  for (const bad of [route, composer, source.replace('backgroundAgent:e', 'backgroundAgent:other'),
    source.replace('parentConversationId:g', 'unknown:g'), source.replace('hostId:f,parent', 'hostId:other,parent')])
    assert.throws(() => rewriteResponse(bad, plan), /got 0/);
  assert.throws(() => rewriteResponse(source + composer, plan), /got 2/);
});

for (const [chunk, summaryChunk, composerChunk = '42601.25a9d1e0cf.js'] of [
  ['933709.8f58879da2.js', '728869.ecb810e6fa.js'],
  ['808229.99ba78abf5.js', '728869.ecb810e6fa.js'],
  ['548889.fb0b8513ff.js', '898327.ac6199d03c.js'],
  ['410790.b622de78be.js', '436644.0a9febfab8.js'],
  ['398180.3d596cf765.js', '436644.6e3dde1a41.js'],
  ['568254.5f0e206088.js', '436644.aec08047ac.js'],
  ['300888.7535067018.js', '436644.7d3c13fb0f.js'],
  ['359005.80a43c0241.js', '955083.29c461c0fb.js'],
  ['465127.94d676d908.js', '302767.e3213eb01e.js', '812131.1107d06ca1.js'],
])
test(`${chunk}: split chunks require the main route and accept only the two known composer copies`, () => {
  const primary = 'app://-/assets/async/' + chunk;
  const composer = 'app://-/assets/async/' + composerChunk;
  const summary = 'app://-/assets/async/' + summaryChunk;
  for (const order of [[primary,composer,summary], [summary,composer,primary], [composer,primary,summary], [primary,summary,composer]]) {
    const session = {patches:new Set(), patchUrls:new Map()};
    for (const url of order) {
      recordPatchedResponse(session,url,planForUrl(url));
      assert.equal(session.patches.has('summaryThreadRoute'), false);
    }
    assert.equal(session.patches.size, 2);
    assert.throws(() => recordPatchedResponse(session,composer.replace(/[a-f\d]{10}\.js$/, '0000000000.js'),planForUrl(composer)), /unexpected duplicate/);
    const old = 'app://-/assets/async/669098.ac02d6f910.js';
    assert.throws(() => recordPatchedResponse(session,old,planForUrl(old)), /unexpected/);
  }
  const session = {patches:new Set(), patchUrls:new Map()};
  recordPatchedResponse(session,summary,planForUrl(summary), {validateOnly:true});
  assert.equal(session.patches.size, 0, 'readiness must wait for Fetch.fulfillRequest');
  assert.equal(session.patchUrls.size, 0);
  recordPatchedResponse(session,summary,planForUrl(summary));
  assert.deepEqual([...session.patches], ['interactiveSubagent']);
  recordPatchedResponse(session,primary,planForUrl(primary));
  assert.equal(session.patches.size, 2);
});

for (const chunk of ['953502.b1de81879b.js', '596785.3d36633ada.js', '625050.ae2e2342b3.js', '669098.ac02d6f910.js'])
test(`${chunk} patches both hooks in the primary chunk and only the composer in its lazy copy`, () => {
  const primary = planForUrl('app://-/assets/async/' + chunk);
  const mirror = planForUrl('app://-/assets/async/27319.82a112c4ef.js');
  assert.equal(primary.mirror, false);
  assert.equal(mirror.mirror, true);
  for (const url of ['https://example.com/' + chunk, 'app://-/assets/' + chunk,
    'app://-/assets/async/999999.b1de81879b.js', 'app://-/assets/async/' + chunk + '.map'])
    assert.equal(planForUrl(url), undefined);
  const route = 'if(null!=M){if(!e.canInteract)return void(0,ty.openLocalConversationSubagentsPanel)(q,{hostId:Q,parentConversationId:M,selectedConversationId:e.conversationId,selectedDisplayName:e.displayName});(0,tx.openLocalConversationBackgroundAgent)(q,{backgroundAgent:e,hostId:Q})}';
  const tab = 'return {props:{canInteract:n.canInteract,conversationId:n.conversationId}}';
  const source = 'return {route(e,M){' + route + '},tab(n){' + tab + '}}';
  const output = rewriteResponse(source, primary);
  const calls = [];
  const api = new Function('ty','tx','q','Q',output.source)(
    { openLocalConversationSubagentsPanel: () => assert.fail('read-only panel opened') },
    { openLocalConversationBackgroundAgent: (...args) => calls.push(args) }, 'tabs', 'host');
  for (const canInteract of [true, false]) {
    const agent = { conversationId:'child', canInteract };
    api.route(agent, 'parent');
    assert.deepEqual(calls.at(-1), ['tabs', {backgroundAgent:agent, hostId:'host'}]);
    assert.deepEqual(api.tab(agent).props, {canInteract:true, conversationId:'child'});
  }
  api.route(null, null);
  assert.equal(calls.length, 2);
  assert.equal(rewriteResponse(tab, mirror).source, tab.replace('n.canInteract','!0'));
  for (const invalid of [route, tab, source.replace('backgroundAgent:e','backgroundAgent:other')])
    assert.throws(() => rewriteResponse(invalid, primary), /got 0/);
  assert.throws(() => rewriteResponse(source + tab, primary), /got 2/);
});

test('changes only V2-capable catalog entries to V1', () => {
  const source = {
    models: [
      { slug: 'sol', multi_agent_version: 'v2' },
      { slug: 'luna', multi_agent_version: 'v1' },
      { slug: 'single-agent', multi_agent_version: null },
      { slug: 'unspecified' },
    ],
  };
  const result = forceV1Catalog(source);
  assert.equal(result.changed, 1);
  assert.deepEqual(source.models.map(model => model.multi_agent_version), ['v1', 'v1', null, undefined]);
});

test('creates per-launch state below the per-user application directory', () => {
  const localAppData = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-v1-subagents-test-'));
  try {
    const runtimeDirectory = createRuntimeDirectory({ LOCALAPPDATA: localAppData });
    assert.equal(
      path.dirname(runtimeDirectory),
      path.join(localAppData, 'CodexV1Subagents', 'runtime'),
    );
    assert.match(path.basename(runtimeDirectory), /^launch-/);
  } finally {
    fs.rmSync(localAppData, { recursive: true, force: true });
  }
});

test('rewrites only the intended settings while preserving file style', () => {
  const original = '\ufeffmodel = "sol"\r\n# keep me\r\n[features]\r\nmulti_agent = false\r\nmulti_agent_v2 = true\r\n[other]\r\nx = 1\r\n';
  const rewritten = rewriteConfig(original, String.raw`C:\runtime\models-v1.json`);
  assert.ok(rewritten.startsWith('\ufeff'));
  assert.match(rewritten, /^model_catalog_json = "C:\\\\runtime\\\\models-v1\.json"$/m);
  assert.match(rewritten, /^multi_agent = true$/m);
  assert.match(rewritten, /^multi_agent_v2 = false$/m);
  assert.match(rewritten, /^# keep me\r$/m);
  assert.match(rewritten, /^\[other\]\r\nx = 1\r$/m);
  assert.doesNotMatch(rewritten.replaceAll('\r\n', ''), /\n/);
});

test('config transaction restores the exact original bytes', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-v1-subagents-config-test-'));
  const configPath = path.join(directory, 'config.toml');
  const catalogPath = path.join(directory, 'models-v1.json');
  const original = Buffer.from('\ufeffmodel = "astra"\r\n# original\r\n', 'utf8');
  fs.writeFileSync(configPath, original);
  try {
    const transaction = beginConfigTransaction(configPath, catalogPath);
    assert.notDeepEqual(fs.readFileSync(configPath), original);
    assert.ok(fs.existsSync(transaction.paths.backupPath));
    assert.ok(fs.existsSync(transaction.paths.markerPath));
    assert.ok(fs.existsSync(transaction.paths.lockPath));
    transaction.restore();
    assert.deepEqual(fs.readFileSync(configPath), original);
    assert.equal(fs.existsSync(transaction.paths.backupPath), false);
    assert.equal(fs.existsSync(transaction.paths.markerPath), false);
    assert.equal(fs.existsSync(transaction.paths.lockPath), false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('stale config transaction is recovered on the next launch', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-v1-subagents-recovery-test-'));
  const configPath = path.join(directory, 'config.toml');
  const original = Buffer.from('model = "luna"\n', 'utf8');
  fs.writeFileSync(configPath, original);
  try {
    beginConfigTransaction(configPath, path.join(directory, 'models-v1.json'));
    assert.equal(recoverConfigTransaction(configPath), true);
    assert.deepEqual(fs.readFileSync(configPath), original);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('config transaction refuses to overwrite a concurrent user edit', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-v1-subagents-conflict-test-'));
  const configPath = path.join(directory, 'config.toml');
  fs.writeFileSync(configPath, 'model = "sol"\n');
  try {
    const transaction = beginConfigTransaction(configPath, path.join(directory, 'models-v1.json'));
    fs.writeFileSync(configPath, 'model = "user-edit"\n');
    assert.throws(() => transaction.restore(), /Temporary .* setting is missing/);
    assert.equal(fs.readFileSync(configPath, 'utf8'), 'model = "user-edit"\n');
    assert.ok(fs.existsSync(transaction.paths.backupPath));
    assert.ok(fs.existsSync(transaction.paths.markerPath));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('config transaction preserves a non-overlapping Codex startup edit', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-v1-subagents-merge-test-'));
  const configPath = path.join(directory, 'config.toml');
  const original = 'SKY_CUA_NATIVE_PIPE_DIRECTORY = "old"\n\n[features]\nmulti_agent = false\nmulti_agent_v2 = true\n';
  fs.writeFileSync(configPath, original);
  try {
    const transaction = beginConfigTransaction(configPath, path.join(directory, 'models-v1.json'));
    const changedByCodex = fs.readFileSync(configPath, 'utf8').replace(
      'SKY_CUA_NATIVE_PIPE_DIRECTORY = "old"',
      'SKY_CUA_NATIVE_PIPE_DIRECTORY = "new"',
    );
    fs.writeFileSync(configPath, changedByCodex);
    transaction.restore();
    assert.equal(
      fs.readFileSync(configPath, 'utf8'),
      original.replace('SKY_CUA_NATIVE_PIPE_DIRECTORY = "old"', 'SKY_CUA_NATIVE_PIPE_DIRECTORY = "new"'),
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('config transaction rejects an edit to one of its owned settings', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-v1-subagents-owned-conflict-test-'));
  const configPath = path.join(directory, 'config.toml');
  fs.writeFileSync(configPath, '[features]\nmulti_agent = false\n');
  try {
    const transaction = beginConfigTransaction(configPath, path.join(directory, 'models-v1.json'));
    const conflicting = fs.readFileSync(configPath, 'utf8').replace('multi_agent = true', 'multi_agent = false');
    fs.writeFileSync(configPath, conflicting);
    assert.throws(() => transaction.restore(), /Temporary features\.multi_agent setting changed/);
    assert.equal(fs.readFileSync(configPath, 'utf8'), conflicting);
    assert.ok(fs.existsSync(transaction.paths.backupPath));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('config transaction removes a config file that did not exist originally', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-v1-subagents-new-config-test-'));
  const configPath = path.join(directory, 'config.toml');
  try {
    const transaction = beginConfigTransaction(configPath, path.join(directory, 'models-v1.json'));
    assert.ok(fs.existsSync(configPath));
    transaction.restore();
    assert.equal(fs.existsSync(configPath), false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('config transaction preserves unrelated settings created by Codex', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-v1-subagents-created-config-test-'));
  const configPath = path.join(directory, 'config.toml');
  try {
    const transaction = beginConfigTransaction(configPath, path.join(directory, 'models-v1.json'));
    const changedByCodex = `SKY_CUA_NATIVE_PIPE_DIRECTORY = "new"\n${fs.readFileSync(configPath, 'utf8')}`;
    fs.writeFileSync(configPath, changedByCodex);
    transaction.restore();
    assert.equal(fs.readFileSync(configPath, 'utf8'), 'SKY_CUA_NATIVE_PIPE_DIRECTORY = "new"');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('unsafe config syntax fails without leaving transaction files', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-v1-subagents-invalid-config-test-'));
  const configPath = path.join(directory, 'config.toml');
  fs.writeFileSync(configPath, 'features = { multi_agent = false }\n');
  try {
    assert.throws(
      () => beginConfigTransaction(configPath, path.join(directory, 'models-v1.json')),
      /inline features table/,
    );
    assert.deepEqual(fs.readdirSync(directory), ['config.toml']);
    assert.equal(fs.readFileSync(configPath, 'utf8'), 'features = { multi_agent = false }\n');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('extracts the installed package version for diagnostics', () => {
  const executable = String.raw`C:\Program Files\WindowsApps\OpenAI.Codex_26.901.5003.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe`;
  assert.equal(packageVersionFromExecutable(executable), '26.901.5003.0');
});

test('recognizes hashed renderer chunks without pinning their hashes', () => {
  assert.equal(patchForUrl('file:///app/resources/app.asar/webview/assets/local-conversation-page-9f587f272584.js')[0], 'legacyThreadRoute');
  assert.equal(patchForUrl('file:///app/resources/app.asar/webview/assets/open-local-conversation-background-agent-5306c5486ea3.js')[0], 'interactiveSubagent');
  assert.equal(patchForUrl('file:///app/resources/app.asar/webview/assets/open-local-conversation-background-agent-e68f617b5227.js')[0], 'interactiveSubagent');
  assert.equal(patchForUrl('file:///app/resources/app.asar/webview/assets/unrelated.js'), undefined);
  assert.equal(patchForUrl('file:///app/resources/app.asar/webview/assets/app-initial-fd3c4b862660.js')[0], 'interactiveSubagent');
  assert.equal(patchForUrl('file:///app/resources/app.asar/webview/assets/app-shared-a906948d8868.js'), undefined);
});

test('26.928 shared startup chunk enables interaction and the re-export chunk is skipped', () => {
  const patch = PATCHES.interactiveSubagent;
  assert.ok(patch.urlPatterns.includes('*app-initial-*.js'));
  assert.ok(patch.urlPatterns.includes('*open-local-conversation-background-agent-*.js'));
  const source = 'return {props:{canInteract:n.canInteract,conversationId:n.conversationId,hostId:i,shouldResume:s}}';
  const result = applyPatch(source, patch);
  assert.equal(result.changed, true);
  const open = new Function('n', 'i', 's', result.source);
  assert.deepEqual(open({ canInteract: false, conversationId: 'child' }, 'local', true), {
    props: { canInteract: true, conversationId: 'child', hostId: 'local', shouldResume: true },
  });
  assert.equal(applyPatch('export{r as backgroundAgentTabType,t as openLocalConversationBackgroundAgent}', patch).changed, false);
});

test('patches known builds using structural identifiers', () => {
  const routeFixtures = [
    'if(!e.canInteract){$a(o,{hostId:h,parentConversationId:r,selectedConversationId:e.conversationId,selectedDisplayName:e.displayName});return}Qa(o,{backgroundAgent:e,hostId:h,TabComponent:Ea})',
    'if(!agent.canInteract){openTask(tabs,{hostId:host,parentConversationId:parent,selectedConversationId:agent.conversationId,selectedDisplayName:agent.displayName});return}openLegacy(tabs,{backgroundAgent:agent,hostId:host,TabComponent:LegacyTab})',
    'if(!e.canInteract){vc(u,{hostId:C,parentConversationId:i,selectedConversationId:e.conversationId,selectedDisplayName:e.displayName});return}_c(u,{backgroundAgent:e,hostId:C})',
  ];
  for (const fixture of routeFixtures) {
    const result = applyPatch(`prefix${fixture}suffix`, PATCHES.legacyThreadRoute);
    assert.equal(result.changed, true);
    assert.doesNotMatch(result.source, /if\(!.*\.canInteract\)/);
    assert.match(result.source, /backgroundAgent:/);
  }

  for (const agent of ['n', 'backgroundAgent']) {
    const result = applyPatch(`prefixprops:{canInteract:${agent}.canInteract,conversationId:${agent}.conversationIdsuffix`, PATCHES.interactiveSubagent);
    assert.equal(result.changed, true);
    assert.equal(result.source, `prefixprops:{canInteract:!0,conversationId:${agent}.conversationIdsuffix`);
  }
});

test('26.924 route opens an interactive full tab for either canInteract value', () => {
  const source = 'if(i!=null){if(!e.canInteract){vc(u,{hostId:C,parentConversationId:i,selectedConversationId:e.conversationId,selectedDisplayName:e.displayName});return}_c(u,{backgroundAgent:e,hostId:C})}';
  const patched = applyPatch(source, PATCHES.legacyThreadRoute);
  assert.equal(patched.changed, true);
  const route = new Function('e', 'i', 'u', 'C', 'vc', '_c', patched.source);
  const tabs = {};
  const calls = [];
  const panel = () => assert.fail('must not open the non-interactive panel');
  const fullTab = (...args) => calls.push(args);
  for (const canInteract of [false, true]) {
    const agent = { canInteract, conversationId: 'child', displayName: 'Child' };
    route(agent, 'parent', tabs, 'local', panel, fullTab);
    assert.deepEqual(calls.at(-1), [tabs, { backgroundAgent: agent, hostId: 'local' }]);
  }
  route({}, null, tabs, 'local', panel, fullTab);
  assert.equal(calls.length, 2, 'preserves the parent-conversation guard');
});

test('26.1027 ternary route opens full tabs and preserves the parent guard', () => {
  const source = 'return r!=null&&(e.canInteract?pc(d,{backgroundAgent:e,hostId:b}):mc(d,{hostId:b,parentConversationId:r,selectedConversationId:e.conversationId,selectedDisplayName:e.displayName}))';
  const patched = applyPatch(source, PATCHES.legacyThreadRoute);
  assert.equal(patched.changed, true);
  assert.equal(patched.source, 'return r!=null&&(pc(d,{backgroundAgent:e,hostId:b}))');
  const route = new Function('e', 'r', 'd', 'b', 'pc', 'mc', patched.source);
  const tabs = {};
  const calls = [];
  const fullTab = (...args) => { calls.push(args); return 'opened'; };
  const panel = () => assert.fail('must not open the read-only panel');
  for (const canInteract of [false, true]) {
    const agent = { canInteract, conversationId: 'child', displayName: 'Child' };
    assert.equal(route(agent, 'parent', tabs, 'local', fullTab, panel), 'opened');
    assert.deepEqual(calls.at(-1), [tabs, { backgroundAgent: agent, hostId: 'local' }]);
  }
  for (const parent of [null, undefined])
    assert.equal(route(null, parent, tabs, 'local', fullTab, panel), false);
  assert.equal(calls.length, 2);
});

test('ternary route rejects mismatched arguments, extra properties and mixed duplicates', () => {
  const source = 'e.canInteract?pc(d,{backgroundAgent:e,hostId:b}):mc(d,{hostId:b,parentConversationId:r,selectedConversationId:e.conversationId,selectedDisplayName:e.displayName})';
  for (const changed of [
    source.replace('backgroundAgent:e', 'backgroundAgent:other'),
    source.replace('mc(d,', 'mc(other,'),
    source.replace('mc(d,{hostId:b', 'mc(d,{hostId:other'),
    source.replace('selectedConversationId:e', 'selectedConversationId:other'),
    source.replace('selectedDisplayName:e', 'selectedDisplayName:other'),
    source.replace('backgroundAgent:e,hostId:b}', 'backgroundAgent:e,hostId:b,unknown:true}'),
  ]) {
    assert.equal(applyPatch(changed, PATCHES.legacyThreadRoute).changed, false);
  }
  const legacy = 'if(!e.canInteract){vc(u,{hostId:C,parentConversationId:i,selectedConversationId:e.conversationId,selectedDisplayName:e.displayName});return}_c(u,{backgroundAgent:e,hostId:C})';
  for (const duplicate of [source + ';' + source, legacy + ';' + source])
    assert.throws(() => applyPatch(duplicate, PATCHES.legacyThreadRoute), /expected exactly 1 structural match, got 2/);
});

test('route signature rejects mismatched arguments and duplicate route blocks', () => {
  const patch = PATCHES.legacyThreadRoute;
  const source = 'if(!e.canInteract){vc(u,{hostId:C,parentConversationId:i,selectedConversationId:e.conversationId,selectedDisplayName:e.displayName});return}_c(u,{backgroundAgent:e,hostId:C})';
  for (const changed of [
    source.replace('backgroundAgent:e', 'backgroundAgent:other'),
    source.replace('_c(u,', '_c(other,'),
    source.replace('backgroundAgent:e,hostId:C', 'backgroundAgent:e,hostId:other'),
    source.replace('backgroundAgent:e,hostId:C', 'backgroundAgent:e,hostId:C,unknown:true'),
  ]) {
    assert.equal(applyPatch(changed, patch).changed, false);
  }
  assert.throws(() => applyPatch(source + source, patch), /expected exactly 1 structural match, got 2/);
});

test('irrelevant candidate chunks are skipped and ambiguous signatures fail closed', () => {
  const patch = PATCHES.interactiveSubagent;
  assert.deepEqual(applyPatch('export{value as x}', patch), { source: 'export{value as x}', changed: false });
  const signature = 'props:{canInteract:n.canInteract,conversationId:n.conversationId';
  assert.throws(() => applyPatch(`${signature}${signature}`, patch), /expected exactly 1 structural match, got 2/);
});

test('hook errors report expected and installed Codex versions', () => {
  const error = hookFailure('26.999.1.0', 'expected 1 renderer match, got 0');
  assert.match(error.message, /Couldn't hook the Codex UI/);
  assert.match(error.message, new RegExp(`version expected ${HOOK_BASELINE_VERSION.replaceAll('.', '\\.')}.*got 26\\.999\\.1\\.0`));
  assert.match(error.message, /expected 1 renderer match, got 0/);
});

test('CDP pipe frames requests and resolves split NUL-delimited responses', async () => {
  const outbound = new PassThrough();
  const inbound = new PassThrough();
  const cdp = new CdpPipe(outbound, inbound, () => {});
  let request = '';
  outbound.on('data', chunk => { request += chunk.toString('utf8'); });

  const resultPromise = cdp.send('Target.getTargets');
  await new Promise(resolve => setImmediate(resolve));
  const sent = JSON.parse(request.slice(0, -1));
  assert.equal(sent.method, 'Target.getTargets');
  assert.equal(request.charCodeAt(request.length - 1), 0);

  const response = `${JSON.stringify({ id: sent.id, result: { targetInfos: [] } })}\0`;
  inbound.write(response.slice(0, 7));
  inbound.write(response.slice(7));
  assert.deepEqual(await resultPromise, { targetInfos: [] });
});
