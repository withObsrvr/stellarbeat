// After pnpm build:ts, use a disposable PostgreSQL database on localhost.
// Exercises the worker, authenticated route, TypeORM, both projections and real Vue header.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import process from 'node:process';

const load = (app) =>
	createRequire(new URL('../apps/' + app + '/package.json', import.meta.url));
const web = load('frontend'),
	worker = load('history-scanner'),
	backend = load('backend');
backend('reflect-metadata');
const coord = (file) => backend('./lib/history-scan-coordinator/' + file);
const { DataSource } = backend('typeorm');
const { Scan } = coord('domain/scan/Scan');
const { ScanError } = coord('domain/scan/ScanError');
const { ScanMapper } = coord('infrastructure/mappers/ScanMapper');
const { RegisterScan } = coord('use-cases/register-scan/RegisterScan');
const { GetLatestScan } = coord('use-cases/get-latest-scan/GetLatestScan');
const { HistoryScanRouterWrapper } = coord(
	'infrastructure/http/HistoryScanRouter'
);
const { TypeOrmHistoryArchiveScanResultRepository } = coord(
	'infrastructure/repositories/database/TypeOrmHistoryArchiveScanResultRepository'
);
const { HistoryScanCoordinatorScanService } = backend(
	'./lib/network-scan/infrastructure/services/HistoryScanCoordinatorScanService'
);
const { Scanner } = worker('./lib/domain/scanner/Scanner');
const { ScanJob } = worker('./lib/domain/scan/ScanJob');
const {
	ScanError: Fault,
	ScanErrorType,
	ScanErrorCategory
} = worker('./lib/domain/scan/ScanError');
const { reportToScanErrors, parseStellarArchivistReport } = worker(
	'./lib/domain/scanner/StellarArchivistReport'
);
const { RESTScanCoordinatorService } = worker(
	'./lib/infrastructure/services/RESTScanCoordinatorService'
);
const { ok, err } = worker('neverthrow');
const express = backend('express');
const logger = {
	info() {},
	warn() {},
	error() {},
	captureException(e) {
		throw e;
	}
};
const url = process.env.DATABASE_TEST_URL;
assert(
	['localhost', '127.0.0.1'].includes(new URL(url).hostname),
	'Use a local DATABASE_TEST_URL'
);
const schema = 'delivery_' + randomUUID().replaceAll('-', '');
const db = new DataSource({
	type: 'postgres',
	url,
	schema,
	entities: [Scan, ScanError]
});

async function browserBundle() {
	const root = fileURLToPath(
		new URL('../apps/frontend/', import.meta.url)
	).replaceAll('\\', '/');
	const entry = `
 import { createApp,h } from 'vue';
 import Header from '@/components/node/node-detail/NodeDetailHeader.vue';
 import { RESTHistoryArchiveScanRepository } from '@/repositories/implementation/RESTHistoryArchiveScanRepository';
 const repo = new RESTHistoryArchiveScanRepository(location.origin);
 const node = {publicKey:'G'.repeat(56),displayName:'Fixture', statistics:{}, quorumSet:{validators:[],innerQuorumSets:[]}};
 repo.findLatest(new URLSearchParams(location.search).get('archive')).then(historyArchiveScan=>{
  const app=createApp({render:()=>h(Header,{node,historyArchiveScan})});
  for(const tag of ['UiBadge','RouterLink','UiButton'])app.component(tag,{render(){return h('span',this.$slots.default?.())}});
  app.mount('#app');
  document.body.dataset.ready = 'yes';
 });`;
	const stubs = {
		'delivery-entry': entry,
		'@/store/useStore':
			'export default ()=>({network:{isNodeFailing:()=>false, historyArchiveHasError:()=>false, getTrustingNodes:()=>[]}})',
		'@/services/NodeWarningDetector':
			'export const NodeWarningDetector={getNodeWarningReasons:()=>[]}',
		'vue-router': 'export const useRoute=()=>({query:{}})'
	};
	const { build } = web('vite');
	const vue = web('@vitejs/plugin-vue');
	const result = await build({
		root,
		configFile: false,
		logLevel: 'error',
		plugins: [
			{
				name: 'delivery-fixtures',
				enforce: 'pre',
				resolveId(id) {
					if (Object.hasOwn(stubs, id)) return '\0' + id;
					if (id.startsWith('@/'))
						return (
							root + 'src/' + id.slice(2) + (id.endsWith('.vue') ? '' : '.ts')
						);
				},
				load(id) {
					if (id.startsWith('\0') && Object.hasOwn(stubs, id.slice(1)))
						return stubs[id.slice(1)];
				}
			},
			vue()
		],
		build: {
			write: false,
			minify: false,
			commonjsOptions: { include: [/node_modules/, /packages/] },
			rollupOptions: {
				input: 'delivery-entry',
				output: { inlineDynamicImports: true }
			}
		}
	});
	return result.output.find((entry) => entry.type === 'chunk').code;
}

async function exercise(origin, repository, client, page, scenario) {
	const archive = 'https://' + scenario + '.example.org';
	const job = ScanJob.fromScanJobCoordinatorDTO({
		url: archive,
		remoteId: randomUUID(),
		latestScannedLedger: 0,
		latestScannedLedgerHeaderHash: null,
		chainInitDate: null
	}).value;
	const settings = {
		determineSettings: async () =>
			ok({
				fromLedger: 63,
				toLedger: 319,
				latestScannedLedger: 0,
				latestScannedLedgerHeaderHash: null,
				concurrency: 2,
				isSlowArchive: false
			})
	};
	const raw = JSON.stringify({
		version: 1,
		well_known: null,
		files: {},
		buckets: [],
		checkpoints: [191],
		summary: { succeeded: 12, skipped: 0, failed: 0, retries: 0 }
	});
	const findings = reportToScanErrors(
		parseStellarArchivistReport(raw).value,
		archive
	);
	const partial = scenario === 'partial' || scenario === 'offline';
	const defect = scenario === 'partial' || scenario === 'checkpoint';
	const fault = scenario === 'scanner';
	let calls = 0;
	const ranges = {
		scan: async () => {
			calls++;
			if (partial && calls > 1)
				return err(
					new Fault(ScanErrorType.TYPE_CONNECTION, archive, 'offline')
				);
			const errors =
				calls > 1
					? []
					: defect
						? findings
						: fault
							? [
									new Fault(
										ScanErrorType.TYPE_VERIFICATION,
										archive,
										'unsupported entry',
										1,
										ScanErrorCategory.SCANNER_ERROR,
										191,
										191
									)
								]
							: [];
			return ok({
				latestLedgerHeader: {
					ledger: calls > 1 ? 319 : errors.length ? 190 : 191
				},
				errors,
				exitCode: errors.length ? 2 : 0
			});
		}
	};
	const scanner = new Scanner(
		ranges,
		ranges,
		settings,
		logger,
		logger,
		!fault,
		128
	);
	scanner.sleep = async () => {};
	const scan = await scanner.perform(new Date(), job);
	assert.equal(calls, partial ? 5 : 2);
	if (defect || fault) assert.equal(scan.latestScannedLedger, 190);
	const sent = await client.registerScan(scan);
	if (sent.isErr()) throw sent.error;
	const all = await new HistoryScanCoordinatorScanService(
		repository,
		null
	).findLatestScans();
	const summary = all.value.find((s) => s.url === archive);
	assert.equal(summary.hasArchiveError, defect);
	assert.equal(summary.incomplete, partial);
	assert.equal(summary.scannerErrors.length, Number(fault));
	const response = page.waitForResponse((r) =>
		r.url().includes('/v1/history-scan/')
	);
	await page.goto(origin + '/?archive=' + encodeURIComponent(archive));
	await page.waitForSelector('body[data-ready=yes]', { timeout: 10000 });
	const api = await response;
	assert.equal(api.status(), 200, await api.text());
	const payload = await api.json();
	assert.equal(
		payload.errors.length,
		Number(defect || fault),
		JSON.stringify(payload)
	);
	assert.equal(payload.incomplete, partial);
	assert.equal(payload.hasError, partial || defect || fault);
	assert.equal(payload.latestVerifiedLedger, scan.latestVerifiedLedger);
	assert.match(await page.locator('body').innerText(), /Fixture/);
	const button = page.getByRole('button', { name: /warnings?/ });
	assert.equal(
		await button.count(),
		Number(defect || partial || fault),
		await page.locator('body').innerText()
	);
	if (await button.count()) await button.click();
	const content = await page.locator('body').innerText();
	assert.equal(content.includes('History scan incomplete'), partial, content);
	assert.equal(
		content.includes('Archive partially unverified'),
		fault,
		content
	);
	assert.equal(content.includes('History archive issue'), defect, content);
	assert.equal(content.includes('planning repairs'), defect, content);
	if (defect || fault) {
		await page.getByText(/error\(s\) detected/).click();
		const details = await page.locator('body').innerText();
		assert.match(details, /ledger 191/);
		if (fault) assert.doesNotMatch(details, /repair/i);
	}
	console.log('PASS', scenario);
}

const bundle = await browserBundle();
let browser, server;
await db.initialize();
try {
	await db.query('CREATE SCHEMA ' + schema);
	await db.synchronize();
	const repo = new TypeOrmHistoryArchiveScanResultRepository(
		db.getRepository(Scan)
	);
	const app = express();
	const password = randomUUID();
	app.use(express.json());
	app.use(
		'/v1/history-scan',
		HistoryScanRouterWrapper({
			userName: 'fixture',
			password,
			registerScan: new RegisterScan(
				new ScanMapper(),
				repo,
				{ findByRemoteId: async () => null },
				logger,
				logger
			),
			getLatestScan: new GetLatestScan(repo, logger)
		})
	);
	app.get('/', (_, res) =>
		res.send(
			'<div id="app"></div><script type="module" src="/test.js"></script>'
		)
	);
	app.get('/test.js', (_, res) => res.type('js').send(bundle));
	server = app.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const origin = 'http://127.0.0.1:' + server.address().port;
	const client = new RESTScanCoordinatorService(
		{
			post: async (endpoint, body, { auth }) => {
				const basic = Buffer.from(auth.username + ':' + auth.password).toString(
					'base64'
				);
				const response = await fetch(endpoint.value, {
					method: 'POST',
					headers: {
						Authorization: 'Basic ' + basic,
						'Content-Type': 'application/json'
					},
					body: JSON.stringify(body)
				});
				if (!response.ok) throw Error(await response.text());
				return ok(response);
			}
		},
		origin,
		'fixture',
		password
	);
	browser = await web('@playwright/test').chromium.launch({
		executablePath: process.env.RADAR_E2E_CHROME
	});
	const page = await browser.newPage();
	page.setDefaultTimeout(10000);
	page.on('pageerror', (error) => console.error(error.message));
	for (const scenario of [
		'clean',
		'checkpoint',
		'partial',
		'offline',
		'scanner'
	])
		await exercise(origin, repo, client, page, scenario);
} finally {
	await browser?.close();
	server?.close();
	await db.query('DROP SCHEMA ' + schema + ' CASCADE');
	await db.destroy();
}
