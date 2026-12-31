import { err, ok } from 'neverthrow';
import {
	HistoryArchiveUpToDateStatus,
	HistoryService
} from '../HistoryService';
import { LoggerMock } from '../../../../../../core/services/__mocks__/LoggerMock';
import { mock } from 'jest-mock-extended';
import { HttpError, HttpService } from 'http-helper';
import { HistoryArchiveScanService } from '../HistoryArchiveScanService';
import { HistoryArchiveScan } from 'shared';

const httpService = mock<HttpService>();
const historyArchiveScanService = mock<HistoryArchiveScanService>();

const stellarHistoryJson =
	'{\n' +
	'    "version": 1,\n' +
	'    "server": "v10.2.0-64-g89f2ba32",\n' +
	'    "currentLedger": 23586760,\n' +
	'    "currentBuckets": [\n' +
	'        {\n' +
	'            "curr": "e7984e605971d07352e4eda31a61c4e25bc0d8c5bab28e2731639534a1b813a1",\n' +
	'            "next": {\n' +
	'                "state": 0\n' +
	'            },\n' +
	'            "snap": "bb88aeb1a3418126682c52aaf3b88fae1fb3cd1df47aa6901c8d7fc172fa9ad8"\n' +
	'        }]}';

test('fetchStellarHistory', async () => {
	const historyService = new HistoryService(
		httpService,
		historyArchiveScanService,
		new LoggerMock()
	);
	httpService.get.mockReturnValue(
		new Promise((resolve) =>
			resolve(
				ok({
					data: JSON.parse(stellarHistoryJson),
					status: 200,
					statusText: 'ok',
					headers: {}
				})
			)
		)
	);

	const result = await historyService.fetchStellarHistoryLedger(
		'https://stellar.sui.li/history/'
	);
	expect(result.isOk()).toBeTruthy();
	if (result.isErr()) return;
	expect(result.value).toEqual(23586760);
});

test('getUpToDateStatus reports an up-to-date archive', async () => {
	const historyService = new HistoryService(
		httpService,
		historyArchiveScanService,
		new LoggerMock()
	);
	httpService.get.mockReturnValue(
		new Promise((resolve) =>
			resolve(
				ok({
					data: JSON.parse(stellarHistoryJson),
					status: 200,
					statusText: 'ok',
					headers: {}
				})
			)
		)
	);

	expect(
		(
			await historyService.getArchiveCheck(
				'https://stellar.sui.li/history/',
				'23586800'
			)
		).status
	).toEqual(HistoryArchiveUpToDateStatus.UpToDate);
});

test('getUpToDateStatus reports an archive that is behind as stale', async () => {
	const historyService = new HistoryService(
		httpService,
		historyArchiveScanService,
		new LoggerMock()
	);
	httpService.get.mockReturnValue(
		new Promise((resolve) =>
			resolve(
				ok({
					data: JSON.parse(stellarHistoryJson),
					status: 200,
					statusText: 'ok',
					headers: {}
				})
			)
		)
	);

	expect(
		(
			await historyService.getArchiveCheck(
				'https://stellar.sui.li/history/',
				'25586760'
			)
		).status
	).toEqual(HistoryArchiveUpToDateStatus.Stale);
});

test('getUpToDateStatus reports an archive it cannot read as unreachable, not stale', async () => {
	const historyService = new HistoryService(
		httpService,
		historyArchiveScanService,
		new LoggerMock()
	);
	httpService.get.mockReturnValue(
		Promise.resolve(
			err(new HttpError('SB Connection time-out', 'SB_CONN_TIMEOUT'))
		)
	);

	expect(
		(
			await historyService.getArchiveCheck(
				'https://stellar.sui.li/history/',
				'23586800'
			)
		).status
	).toEqual(HistoryArchiveUpToDateStatus.Unreachable);
});

test.each([401, 403])(
	'getUpToDateStatus reports HTTP %i as access restricted',
	async (status) => {
		const historyService = new HistoryService(
			httpService,
			historyArchiveScanService,
			new LoggerMock()
		);
		httpService.get.mockResolvedValue(
			err(
				new HttpError('Request denied', 'ERR_BAD_REQUEST', {
					data: {},
					status,
					statusText: 'Forbidden',
					headers: {}
				})
		)
		);

		const check = await historyService.getArchiveCheck(
			'https://stellar-history.moneygram.com/v1',
			'64783487'
		);

		expect(check.status).toEqual(
			HistoryArchiveUpToDateStatus.AccessRestricted
		);
	}
);

test('fetchStellarHistoryLedger passes an explicit timeout budget', async () => {
	const historyService = new HistoryService(
		httpService,
		historyArchiveScanService,
		new LoggerMock()
	);
	httpService.get.mockReturnValue(
		Promise.resolve(
			ok({
				data: JSON.parse(stellarHistoryJson),
				status: 200,
				statusText: 'ok',
				headers: {}
			})
		)
	);

	await historyService.fetchStellarHistoryLedger(
		'https://stellar.sui.li/history/'
	);

	const httpOptions = httpService.get.mock.calls[0][1];
	expect(httpOptions?.socketTimeoutMs).toBeGreaterThan(2000);
	expect(httpOptions?.connectionTimeoutMs).toBeGreaterThan(2000);
});

it('should return urls with historyErrors', async function () {
	const historyService = new HistoryService(
		httpService,
		historyArchiveScanService,
		new LoggerMock()
	);
	const urlWithError = 'https://gap.co/'; //trailing slash should be removed when comparing with scan

	const urlWithoutError = 'https://nogap.co';

	const unknownUrl = 'https://unknown.co';

	historyArchiveScanService.findLatestScans.mockReturnValue(
		new Promise((resolve) => {
			resolve(
				ok([
					new HistoryArchiveScan(
						'https://gap.co',
						new Date(),
						new Date(),
						10,
						true,
						[{ url: 'https://gap.co', category: 'MISSING_FILE', count: 1,
							message: 'missing', firstLedger: 63, lastLedger: 63 }],
						false
					),
					new HistoryArchiveScan(
						'https://nogap.co',
						new Date(),
						new Date(),
						10,
						true,
						[{ url: 'https://nogap.co', category: 'SCANNER_ERROR', count: 1,
							message: 'unsupported entry', firstLedger: 63, lastLedger: 63 }],
						false
					)
				])
			);
		})
	);

	const result = await historyService.getHistoryUrlsWithScanErrors([
		urlWithError,
		urlWithoutError,
		unknownUrl
	]);
	if (result.isErr()) throw result.error;

	expect(result.value.size).toEqual(1);
	expect(result.value.has(urlWithError)).toBeTruthy();
});

test('getArchiveCheck reports the max-age advertised for the archive', async () => {
	const historyService = new HistoryService(
		httpService,
		historyArchiveScanService,
		new LoggerMock()
	);
	httpService.get.mockReturnValue(
		Promise.resolve(
			ok({
				data: JSON.parse(stellarHistoryJson),
				status: 200,
				statusText: 'ok',
				headers: { 'Cache-Control': 'public, max-age=3600' }
			})
		)
	);

	const check = await historyService.getArchiveCheck(
		'https://stellar.sui.li/history/',
		'23586800'
	);

	expect(check.status).toEqual(HistoryArchiveUpToDateStatus.UpToDate);
	expect(check.cacheMaxAgeSeconds).toEqual(3600);
});

test('getArchiveCheck reports no max-age when the archive sends no cache directive', async () => {
	const historyService = new HistoryService(
		httpService,
		historyArchiveScanService,
		new LoggerMock()
	);
	httpService.get.mockReturnValue(
		Promise.resolve(
			ok({
				data: JSON.parse(stellarHistoryJson),
				status: 200,
				statusText: 'ok',
				headers: { 'content-type': 'application/json' }
			})
		)
	);

	const check = await historyService.getArchiveCheck(
		'https://stellar.sui.li/history/',
		'23586800'
	);

	expect(check.cacheMaxAgeSeconds).toBeNull();
});
