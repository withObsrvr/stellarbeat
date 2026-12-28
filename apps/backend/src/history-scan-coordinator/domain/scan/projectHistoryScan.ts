import { HistoryArchiveScan } from 'shared';
import { Scan } from './Scan';
import { ScanErrorType } from './ScanError';

// A transport failure can coexist with earlier findings. Keep it out of the
// repair list while making incomplete coverage visible to both read paths.
export function projectHistoryScan(scan: Scan): HistoryArchiveScan {
	const errors = scan.errors
		.filter((error) => error.type === ScanErrorType.TYPE_VERIFICATION)
		.map(({ url, message, count, category, firstLedger, lastLedger }) => ({
			url,
			message,
			count,
			category,
			firstLedger,
			lastLedger
		}));
	const incomplete = scan.errors.some(
		(error) => error.type === ScanErrorType.TYPE_CONNECTION
	);
	return new HistoryArchiveScan(
		scan.baseUrl.value,
		scan.startDate,
		scan.endDate,
		scan.latestVerifiedLedger,
		errors.length > 0 || incomplete,
		errors,
		scan.isSlowArchive ?? false,
		incomplete
	);
}
