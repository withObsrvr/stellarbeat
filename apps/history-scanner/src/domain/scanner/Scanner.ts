import { inject, injectable } from 'inversify';
import { Logger } from 'logger';
import { Scan } from '../scan/Scan';
import { ExceptionLogger } from 'exception-logger';
import { ArchivistRangeScanner } from './ArchivistRangeScanner';
import { RangeScanner } from './RangeScanner';
import {
	RangeScannerAdapter,
	RangeScannerSettings
} from './RangeScannerAdapter';
import { IRangeScanner, RangeScanResult } from './IRangeScanner';
import { ScanJob } from '../scan/ScanJob';
import { ScanError, ScanErrorCategory, ScanErrorType } from '../scan/ScanError';
import { ScanSettingsFactory } from '../scan/ScanSettingsFactory';
import { ScanSettings } from '../scan/ScanSettings';
import { ScanResult } from '../scan/ScanResult';
import { Url } from 'http-helper';
import { TYPES } from '../../infrastructure/di/di-types';
import { Result } from 'neverthrow';

export interface LedgerHeader {
	ledger: number;
	hash?: string;
}

@injectable()
export class Scanner {
	private readonly maxRetries = 3;
	private readonly baseRetryDelayMs = 30000; // 30 seconds

	constructor(
		private archivistRangeScanner: ArchivistRangeScanner,
		private typeScriptRangeScanner: RangeScanner,
		private scanJobSettingsFactory: ScanSettingsFactory,
		@inject('Logger') private logger: Logger,
		@inject(TYPES.ExceptionLogger) private exceptionLogger: ExceptionLogger,
		@inject(TYPES.UseStellarArchivist)
		private readonly useStellarArchivist: boolean,
		private readonly rangeSize = 1000000
	) {}

	async perform(time: Date, scanJob: ScanJob): Promise<Scan> {
		const scanTimerLabel = `scan:${scanJob.url.value}`;
		console.time(scanTimerLabel);

		this.logger.info('Starting scan', {
			url: scanJob.url.value,
			isStartOfChain: scanJob.isNewScanChainJob(),
			chainInitDate: scanJob.chainInitDate
		});

		const scanSettingsOrError =
			await this.scanJobSettingsFactory.determineSettings(scanJob);

		if (scanSettingsOrError.isErr()) {
			console.timeEnd(scanTimerLabel);
			const error = scanSettingsOrError.error;
			return scanJob.createFailedScanCouldNotDetermineSettings(
				time,
				new Date(),
				error
			);
		}

		const scanSettings = scanSettingsOrError.value;

		this.logger.info('Scan settings', {
			url: scanJob.url.value,
			fromLedger: scanSettings.fromLedger,
			toLedger: scanSettings.toLedger,
			concurrency: scanSettings.concurrency,
			isSlowArchive: scanSettings.isSlowArchive
		});

		const scanResult = await this.scanInRanges(scanJob.url, scanSettings);
		const scan = scanJob.createScanFromScanResult(
			time,
			new Date(),
			scanSettings,
			scanResult
		);
		console.timeEnd(scanTimerLabel);

		return scan;
	}

	private async scanInRanges(
		url: Url,
		scanSettings: ScanSettings
	): Promise<ScanResult> {
		const latestLedgerHeader: LedgerHeader = {
			ledger: scanSettings.latestScannedLedger,
			hash: scanSettings.latestScannedLedgerHeaderHash ?? undefined
		};

		// Create the appropriate range scanner based on config
		const rangeScanner = this.createRangeScanner(scanSettings);

		this.logger.info('Using scanner backend', {
			backend: this.useStellarArchivist ? 'stellar-archivist' : 'typescript'
		});

		let rangeFromLedger = scanSettings.fromLedger;
		let rangeToLedger =
			rangeFromLedger + this.rangeSize < scanSettings.toLedger
				? rangeFromLedger + this.rangeSize
				: scanSettings.toLedger;

		const allErrors: ScanError[] = [];
		// Keep the resumable cursor separate from the range traversal header.
		let blockedAt: LedgerHeader | undefined;
		const scannedBucketHashes = new Set<string>();

		while (rangeFromLedger < scanSettings.toLedger) {
			console.time('range_scan');

			// Update settings for TypeScript scanner if needed
			if (
				!this.useStellarArchivist &&
				rangeScanner instanceof RangeScannerAdapter
			) {
				rangeScanner.updateSettings({
					latestScannedLedger: latestLedgerHeader.ledger,
					latestScannedLedgerHeaderHash: latestLedgerHeader.hash ?? null,
					alreadyScannedBucketHashes: scannedBucketHashes
				});
			}

			let rangeResult = await rangeScanner.scan(
				url,
				rangeFromLedger,
				rangeToLedger
			);
			console.timeEnd('range_scan');

			// A failed range is the only thing worth retrying. stellar-archivist
			// exits 2 both when it cannot run and when it completed and found
			// archive issues, so the exit code cannot classify the outcome on its
			// own - the range scanner already returns err() for the former.
			// Retrying on exit code 2 made a corrupt archive scan forever: every
			// attempt found the same defects, and every attempt discarded them.
			const isConnectionError = rangeResult.isErr();

			if (isConnectionError) {
				this.logger.warn('Connection error detected, attempting retries', {
					url: url.value,
					fromLedger: rangeFromLedger,
					toLedger: rangeToLedger
				});

				rangeResult = await this.retryRangeScan(
					rangeScanner,
					url,
					rangeFromLedger,
					rangeToLedger
				);

				// Same here: a completed scan that reported archive issues is a
				// result, not a failed attempt.
				if (rangeResult.isErr()) {
					// Retries failed - abort scan
					this.logger.error(
						'Aborting scan due to persistent connection error',
						{
							url: url.value,
							fromLedger: rangeFromLedger
						}
					);

					return {
						latestLedgerHeader: blockedAt ?? latestLedgerHeader,
						errors: [
							...this.aggregateErrors(allErrors, url.value),
							new ScanError(
								ScanErrorType.TYPE_CONNECTION,
								url.value,
								`Scan aborted: connection failed at ledger range ${rangeFromLedger}-${rangeToLedger}`,
								1,
								ScanErrorCategory.CONNECTION
							)
						]
					};
				}
			}

			if (rangeResult.isOk()) {
				// Collect any verification errors from the range
				// Note: Using concat instead of push(...) to avoid stack overflow with large error arrays
				for (const error of rangeResult.value.errors) {
					allErrors.push(error);
				}

				if (!blockedAt && rangeResult.value.errors.length) {
					// A bucket or scanner error without bounds cannot authorize
					// advancing anywhere in this range. Keep the prior hash paired.
					const limit = rangeResult.value.errors.reduce(
						(end, error) => Math.min(end, error.firstLedger == null
							? latestLedgerHeader.ledger : error.firstLedger - 1),
						rangeResult.value.latestLedgerHeader?.ledger ?? rangeFromLedger
					);
					blockedAt = limit > latestLedgerHeader.ledger
						? { ledger: limit }
						: { ...latestLedgerHeader };
				}

				latestLedgerHeader.ledger = rangeResult.value.latestLedgerHeader
					? rangeResult.value.latestLedgerHeader.ledger
					: rangeToLedger;
				latestLedgerHeader.hash = rangeResult.value.latestLedgerHeader?.hash;

				// Carry the verified bucket hashes into the next range. Without
				// this, alreadyScannedBucketHashes stays empty and every range
				// re-downloads and re-hashes the buckets it shares with earlier
				// ranges (the large upper-level snap buckets persist across most
				// of history, so this dominates bucket traffic on a full scan).
				if (rangeResult.value.scannedBucketHashes) {
					for (const hash of rangeResult.value.scannedBucketHashes) {
						scannedBucketHashes.add(hash);
					}
				}
			}

			rangeFromLedger += this.rangeSize;
			rangeToLedger =
				rangeFromLedger + this.rangeSize < scanSettings.toLedger
					? rangeFromLedger + this.rangeSize
					: scanSettings.toLedger;
		}

		return {
			latestLedgerHeader: blockedAt ?? latestLedgerHeader,
			errors: this.aggregateErrors(allErrors, url.value)
		};
	}

	private createRangeScanner(scanSettings: ScanSettings): IRangeScanner {
		if (this.useStellarArchivist) {
			return this.archivistRangeScanner;
		}

		// Create adapter for TypeScript scanner with initial settings
		const adapterSettings: RangeScannerSettings = {
			concurrency: scanSettings.concurrency,
			latestScannedLedger: scanSettings.latestScannedLedger,
			latestScannedLedgerHeaderHash: scanSettings.latestScannedLedgerHeaderHash,
			alreadyScannedBucketHashes: new Set<string>()
		};

		return new RangeScannerAdapter(
			this.typeScriptRangeScanner,
			adapterSettings
		);
	}

	/**
	 * Aggregates errors by category to avoid duplicate error entries.
	 * Errors of the same category are combined into a single error with summed counts.
	 * Tracks the min firstLedger and max lastLedger across all errors in each category.
	 */
	private aggregateErrors(errors: ScanError[], baseUrl: string): ScanError[] {
		if (errors.length === 0) return [];

		// Separate connection errors (TYPE_CONNECTION) from verification errors
		const connectionErrors = errors.filter(
			(e) => e.type === ScanErrorType.TYPE_CONNECTION
		);
		const verificationErrors = errors.filter(
			(e) => e.type === ScanErrorType.TYPE_VERIFICATION
		);

		// Aggregate verification errors by category
		const aggregations = new Map<
			ScanErrorCategory,
			{
				count: number;
				message: string;
				firstLedger: number | null;
				lastLedger: number | null;
			}
		>();

		for (const error of verificationErrors) {
			const existing = aggregations.get(error.category);
			if (existing) {
				existing.count += error.count;
				// Track min firstLedger
				if (error.firstLedger !== null) {
					if (existing.firstLedger === null) {
						existing.firstLedger = error.firstLedger;
					} else {
						existing.firstLedger = Math.min(
							existing.firstLedger,
							error.firstLedger
						);
					}
				}
				// Track max lastLedger
				if (error.lastLedger !== null) {
					if (existing.lastLedger === null) {
						existing.lastLedger = error.lastLedger;
					} else {
						existing.lastLedger = Math.max(
							existing.lastLedger,
							error.lastLedger
						);
					}
				}
			} else {
				aggregations.set(error.category, {
					count: error.count,
					message: error.message,
					firstLedger: error.firstLedger,
					lastLedger: error.lastLedger
				});
			}
		}

		// Convert aggregations to ScanError array
		const aggregatedErrors: ScanError[] = [];
		for (const [category, agg] of aggregations) {
			// Build a descriptive message based on the category
			const message = this.buildAggregatedMessage(category, agg.count);
			aggregatedErrors.push(
				new ScanError(
					ScanErrorType.TYPE_VERIFICATION,
					baseUrl,
					message,
					agg.count,
					category,
					agg.firstLedger,
					agg.lastLedger
				)
			);
		}

		return aggregatedErrors.concat(connectionErrors);
	}

	private buildAggregatedMessage(
		category: ScanErrorCategory,
		count: number
	): string {
		const categoryNames: Record<ScanErrorCategory, string> = {
			[ScanErrorCategory.TRANSACTION_SET_HASH]: 'transaction set hash mismatch',
			[ScanErrorCategory.TRANSACTION_RESULT_HASH]:
				'transaction result hash mismatch',
			[ScanErrorCategory.LEDGER_HEADER_HASH]: 'ledger header hash mismatch',
			[ScanErrorCategory.BUCKET_HASH]: 'bucket hash mismatch',
			[ScanErrorCategory.MISSING_FILE]: 'missing file',
			[ScanErrorCategory.SCANNER_ERROR]:
				'entry the scanner could not process (not an archive defect)',
			[ScanErrorCategory.CONNECTION]: 'connection error',
			[ScanErrorCategory.OTHER]: 'verification error'
		};

		const categoryName = categoryNames[category];
		const plural = count === 1 ? '' : 's';
		return `${count} ${categoryName}${plural}`;
	}

	private sleep(ms: number): Promise<void> {
		return new Promise((resolve) => setTimeout(resolve, ms));
	}

	private async retryRangeScan(
		rangeScanner: IRangeScanner,
		url: Url,
		fromLedger: number,
		toLedger: number
	): Promise<Result<RangeScanResult, ScanError>> {
		for (let attempt = 1; ; attempt++) {
			const delay = this.baseRetryDelayMs * Math.pow(2, attempt - 1);
			this.logger.info('Retrying range scan after connection error', {
				url: url.value,
				fromLedger,
				toLedger,
				attempt,
				delayMs: delay
			});

			await this.sleep(delay);
			const result = await rangeScanner.scan(url, fromLedger, toLedger);

			// Any completed scan is an answer, whatever it found.
			if (result.isOk()) {
				return result;
			}

			this.logger.warn('Retry attempt failed with error', {
				url: url.value,
				attempt,
				error: result.error.message
			});
			if (attempt >= this.maxRetries) return result;
		}
	}
}
