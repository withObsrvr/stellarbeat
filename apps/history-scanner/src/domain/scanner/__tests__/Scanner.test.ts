import 'reflect-metadata';
import { Scanner } from '../Scanner';
import { mock } from 'jest-mock-extended';
import { createDummyHistoryBaseUrl } from '../../history-archive/__fixtures__/HistoryBaseUrl';
import { err, ok } from 'neverthrow';
import { ArchivistRangeScanner } from '../ArchivistRangeScanner';
import { RangeScanner } from '../RangeScanner';
import {
	ScanError,
	ScanErrorCategory,
	ScanErrorType
} from '../../scan/ScanError';
import { ScanJob } from '../../scan/ScanJob';
import { ScanSettingsFactory } from '../../scan/ScanSettingsFactory';
import { CategoryScanner } from '../CategoryScanner';
import { ArchivePerformanceTester } from '../ArchivePerformanceTester';
import { Logger } from 'logger';
import { ExceptionLogger } from 'exception-logger';

it('should scan', async function () {
	const rangeScanner = mock<ArchivistRangeScanner>();
	rangeScanner.scan.mockResolvedValue(
		ok({
			latestLedgerHeader: { ledger: 200, hash: 'ledger_hash' },
			errors: [],
			exitCode: 0
		})
	);

	const scanner = getScanner(rangeScanner);
	const scanJob = ScanJob.newScanChain(createDummyHistoryBaseUrl(), 0, 200, 1);
	const scan = await scanner.perform(new Date(), scanJob);
	expect(scan.latestScannedLedgerHeaderHash).toEqual('ledger_hash');
	expect(scan.latestScannedLedger).toEqual(200);

	expect(rangeScanner.scan).toHaveBeenCalledTimes(2); //two chunks
	expect(rangeScanner.scan).toHaveBeenLastCalledWith(
		{ value: 'https://history0.stellar.org' },
		100,
		200
	);
});

it('should not update latestScannedLedger in case of error', async () => {
	jest.useFakeTimers();

	const rangeScanner = mock<ArchivistRangeScanner>();
	rangeScanner.scan.mockResolvedValue(
		err(new ScanError(ScanErrorType.TYPE_CONNECTION, 'url', 'message'))
	);
	const scanner = getScanner(rangeScanner);

	const archiveUrl = createDummyHistoryBaseUrl();
	const scanJob = ScanJob.newScanChain(archiveUrl, 0, 200, 1);
	const scanPromise = scanner.perform(new Date(), scanJob);

	// Advance through retry delays
	await jest.advanceTimersByTimeAsync(30000);
	await jest.advanceTimersByTimeAsync(60000);
	await jest.advanceTimersByTimeAsync(120000);

	const scan = await scanPromise;

	expect(scan.errors[0]?.type).toEqual(ScanErrorType.TYPE_CONNECTION);
	// After aggregation, errors use the archive URL instead of individual file URLs
	expect(scan.errors[0]?.url).toEqual(archiveUrl.value);
	expect(scan.latestScannedLedger).toEqual(0);
	expect(scan.latestScannedLedgerHeaderHash).toEqual(null);

	jest.useRealTimers();
});

it('should collect verification errors from successful scans', async () => {
	const rangeScanner = mock<ArchivistRangeScanner>();
	const verificationError = new ScanError(
		ScanErrorType.TYPE_VERIFICATION,
		'https://example.com/ledger',
		'Wrong ledger hash'
	);
	rangeScanner.scan.mockResolvedValue(
		ok({
			latestLedgerHeader: { ledger: 200 },
			errors: [verificationError],
			exitCode: 1
		})
	);

	const scanner = getScanner(rangeScanner);
	const scanJob = ScanJob.newScanChain(createDummyHistoryBaseUrl(), 0, 200, 1);
	const scan = await scanner.perform(new Date(), scanJob);

	expect(scan.errors.length).toBeGreaterThan(0);
	expect(scan.errors[0]?.type).toEqual(ScanErrorType.TYPE_VERIFICATION);
	expect(scan.latestScannedLedger).toEqual(0);
});

describe('connection error handling', () => {
	it.each([true, false])('retains the first finding and cursor when a later range fails: %s', async (fails) => {
		const ranges = mock<ArchivistRangeScanner>();
		const url = createDummyHistoryBaseUrl();
		const finding = new ScanError(ScanErrorType.TYPE_VERIFICATION, url.value,
			'checkpoint failure', 1, ScanErrorCategory.LEDGER_HEADER_HASH, 63, 63);
		ranges.scan.mockResolvedValueOnce(ok({
			latestLedgerHeader: { ledger: 62 }, errors: [finding], exitCode: 2
		})).mockResolvedValue(fails
			? err(new ScanError(ScanErrorType.TYPE_CONNECTION, url.value, 'offline'))
			: ok({ latestLedgerHeader: { ledger: 200, hash: 'later' }, errors: [], exitCode: 0 }));
		const pending = getScanner(ranges).perform(new Date(), ScanJob.newScanChain(url, 0, 200, 1));
		await jest.advanceTimersByTimeAsync(210000);
		const scan = await pending;
		expect(scan.latestScannedLedger).toBe(62);
		expect(scan.latestScannedLedgerHeaderHash).toBeNull();
		expect(scan.errors[0]).toMatchObject({ category: ScanErrorCategory.LEDGER_HEADER_HASH, firstLedger: 63 });
		expect(scan.errors.map(e => e.type)).toEqual(fails ? [ScanErrorType.TYPE_VERIFICATION, ScanErrorType.TYPE_CONNECTION] : [ScanErrorType.TYPE_VERIFICATION]);
		expect(ranges.scan).toHaveBeenCalledTimes(fails ? 5 : 2);
	});

	beforeEach(() => {
		jest.useFakeTimers();
	});

	afterEach(() => {
		jest.useRealTimers();
	});

	it('should retry when the scan could not run, then succeed', async () => {
		const rangeScanner = mock<ArchivistRangeScanner>();

		// First call fails with exit code 2 (connection error)
		// Second call (after retry) succeeds
		rangeScanner.scan
			//The range scanner returns err() when stellar-archivist could not run
			//at all; a non-zero exit with a result means the scan completed.
			.mockResolvedValueOnce(
				err(
					new ScanError(
						ScanErrorType.TYPE_CONNECTION,
						'https://example.com',
						'stellar-archivist wrote no report (exit code 2); the scan did not run'
					)
				)
			)
			.mockResolvedValueOnce(
				ok({
					latestLedgerHeader: { ledger: 100 },
					errors: [],
					exitCode: 0
				})
			)
			.mockResolvedValue(
				ok({
					latestLedgerHeader: { ledger: 200 },
					errors: [],
					exitCode: 0
				})
			);

		const scanner = getScanner(rangeScanner);
		const scanJob = ScanJob.newScanChain(
			createDummyHistoryBaseUrl(),
			0,
			200,
			1
		);

		const scanPromise = scanner.perform(new Date(), scanJob);

		// Advance through retry delay
		await jest.advanceTimersByTimeAsync(30000);

		const scan = await scanPromise;

		expect(scan.latestScannedLedger).toEqual(200);
		expect(scan.errors).toHaveLength(0);
		// Initial call + 1 retry + second chunk = 3+ calls
		expect(rangeScanner.scan).toHaveBeenCalledTimes(3);
	});

	it('should abort scan after max retries on persistent connection error', async () => {
		const rangeScanner = mock<ArchivistRangeScanner>();

		//The tool never manages to run
		rangeScanner.scan.mockResolvedValue(
			err(
				new ScanError(
					ScanErrorType.TYPE_CONNECTION,
					'https://example.com',
					'stellar-archivist wrote no report (exit code 2); the scan did not run'
				)
			)
		);

		const scanner = getScanner(rangeScanner);
		const scanJob = ScanJob.newScanChain(
			createDummyHistoryBaseUrl(),
			0,
			200,
			1
		);

		const scanPromise = scanner.perform(new Date(), scanJob);

		// Advance through all retry delays (30s, 60s, 120s)
		await jest.advanceTimersByTimeAsync(30000);
		await jest.advanceTimersByTimeAsync(60000);
		await jest.advanceTimersByTimeAsync(120000);

		const scan = await scanPromise;

		// Should have connection error
		expect(scan.errors).toHaveLength(1);
		expect(scan.errors[0]?.type).toEqual(ScanErrorType.TYPE_CONNECTION);
		expect(scan.errors[0]?.category).toEqual(ScanErrorCategory.CONNECTION);
		expect(scan.errors[0]?.message).toContain('Scan aborted');
		// Initial call + 3 retries = 4 calls
		expect(rangeScanner.scan).toHaveBeenCalledTimes(4);
	});

	it('should not retry on exit code 1 (verification error)', async () => {
		const rangeScanner = mock<ArchivistRangeScanner>();
		const verificationError = new ScanError(
			ScanErrorType.TYPE_VERIFICATION,
			'https://example.com/ledger',
			'Hash mismatch'
		);

		// Exit code 1 means verification error (not connection error)
		rangeScanner.scan.mockResolvedValue(
			ok({
				latestLedgerHeader: { ledger: 200 },
				errors: [verificationError],
				exitCode: 1
			})
		);

		const scanner = getScanner(rangeScanner);
		const scanJob = ScanJob.newScanChain(
			createDummyHistoryBaseUrl(),
			0,
			200,
			1
		);

		const scan = await scanner.perform(new Date(), scanJob);

		// Should have verification error, not connection error
		expect(scan.errors.length).toBeGreaterThan(0);
		expect(scan.errors[0]?.type).toEqual(ScanErrorType.TYPE_VERIFICATION);
		// Should NOT retry - only 2 calls (one per range)
		expect(rangeScanner.scan).toHaveBeenCalledTimes(2);
	});

	it('should not produce false missing file errors when connection fails', async () => {
		const rangeScanner = mock<ArchivistRangeScanner>();

		//When the archive is unavailable stellar-archivist writes no report, and
		//when it is largely unreadable the verifier refuses to call it corrupt.
		//Either way the range scanner reports a connection problem rather than a
		//pile of missing-file errors the operator would be asked to repair.
		rangeScanner.scan.mockResolvedValue(
			err(
				new ScanError(
					ScanErrorType.TYPE_CONNECTION,
					'https://example.com/ledger',
					'stellar-archivist could not read 15627 of 15700 files; treating as a connection problem rather than archive corruption'
				)
			)
		);

		const scanner = getScanner(rangeScanner);
		const scanJob = ScanJob.newScanChain(
			createDummyHistoryBaseUrl(),
			0,
			200,
			1
		);

		const scanPromise = scanner.perform(new Date(), scanJob);

		// Advance through retries
		await jest.advanceTimersByTimeAsync(30000);
		await jest.advanceTimersByTimeAsync(60000);
		await jest.advanceTimersByTimeAsync(120000);

		const scan = await scanPromise;

		// Should abort with connection error, NOT report the missing files
		expect(scan.errors).toHaveLength(1);
		expect(scan.errors[0]?.type).toEqual(ScanErrorType.TYPE_CONNECTION);
		expect(scan.errors[0]?.category).toEqual(ScanErrorCategory.CONNECTION);
		// Should NOT have the false missing file error
		expect(
			scan.errors.some((e) => e.category === ScanErrorCategory.MISSING_FILE)
		).toBe(false);
	});
});

function getScanner(rangeScanner: ArchivistRangeScanner) {
	return new Scanner(
		rangeScanner,
		mock<RangeScanner>(), // TypeScript scanner (not used when useStellarArchivist=true)
		new ScanSettingsFactory(
			mock<CategoryScanner>(),
			mock<ArchivePerformanceTester>()
		),
		mock<Logger>(),
		mock<ExceptionLogger>(),
		true, // useStellarArchivist - use the provided rangeScanner directly
		100
	);
}

it('should carry verified bucket hashes into the next range', async () => {
	// Regression: the bucket hashes returned by a range used to be dropped by
	// RangeScannerAdapter, so alreadyScannedBucketHashes was always empty and
	// every range re-downloaded and re-hashed the buckets it shared with
	// earlier ranges.
	const rangeScanner = mock<RangeScanner>();

	// The set is passed by reference and mutated between ranges, so snapshot it
	// at call time instead of inspecting mock.calls afterwards.
	const alreadyScannedPerCall: Set<string>[] = [];
	rangeScanner.scan.mockImplementation(
		async (
			_baseUrl,
			_concurrency,
			toLedger,
			_fromLedger,
			_latestScannedLedger,
			_latestScannedLedgerHeaderHash,
			alreadyScannedBucketHashes = new Set<string>()
		) => {
			alreadyScannedPerCall.push(new Set(alreadyScannedBucketHashes));
			return ok({
				latestLedgerHeader: { ledger: toLedger, hash: 'ledger_hash' },
				scannedBucketHashes: new Set([
					...alreadyScannedBucketHashes,
					`bucket_${toLedger}`
				]),
				errors: [],
				exitCode: null
			});
		}
	);

	const scanner = getTypeScriptScanner(rangeScanner);
	const scanJob = ScanJob.newScanChain(createDummyHistoryBaseUrl(), 0, 200, 1);
	await scanner.perform(new Date(), scanJob);

	expect(rangeScanner.scan).toHaveBeenCalledTimes(2); //two chunks
	expect(alreadyScannedPerCall[0]).toEqual(new Set());
	expect(alreadyScannedPerCall[1]).toEqual(new Set(['bucket_100']));
});

function getTypeScriptScanner(rangeScanner: RangeScanner) {
	return new Scanner(
		mock<ArchivistRangeScanner>(),
		rangeScanner,
		new ScanSettingsFactory(
			mock<CategoryScanner>(),
			mock<ArchivePerformanceTester>()
		),
		mock<Logger>(),
		mock<ExceptionLogger>(),
		false, // useStellarArchivist - exercise the RangeScannerAdapter path
		100
	);
}
