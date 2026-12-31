import { Url } from '../../../core/domain/Url';
import { mapUnknownToError } from '../../../core/utilities/mapUnknownToError';
import { GetLatestScanDTO } from './GetLatestScanDTO';
import { HistoryArchiveScan } from 'shared';
import { InvalidUrlError } from './InvalidUrlError';
import { Result, err, ok } from 'neverthrow';
import { ScanRepository } from '../../domain/scan/ScanRepository';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../infrastructure/di/di-types';
import { ExceptionLogger } from '../../../core/services/ExceptionLogger';
import 'reflect-metadata';
import { projectHistoryScan } from '../../domain/scan/projectHistoryScan';

@injectable()
export class GetLatestScan {
	constructor(
		@inject(TYPES.HistoryArchiveScanRepository)
		private scanRepository: ScanRepository,
		@inject('ExceptionLogger') private exceptionLogger: ExceptionLogger
	) {}

	async execute(
		dto: GetLatestScanDTO
	): Promise<Result<HistoryArchiveScan | null, InvalidUrlError | Error>> {
		const urlOrError = Url.create(dto.url);
		if (urlOrError.isErr()) return err(new InvalidUrlError(dto.url));
		try {
			const scan = await this.scanRepository.findLatestByUrl(
				urlOrError.value.value
			);

			if (scan === null) return ok(null);

			return ok(projectHistoryScan(scan));
		} catch (e) {
			this.exceptionLogger.captureException(mapUnknownToError(e));
			return err(mapUnknownToError(e));
		}
	}
}
