import { MigrationInterface, QueryRunner } from 'typeorm';

export class HistoryScannerError1790600000000 implements MigrationInterface {
	async up(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(
			`ALTER TYPE "public"."history_archive_scan_error_category_enum" ADD VALUE IF NOT EXISTS 'SCANNER_ERROR'`
		);
	}

	async down(queryRunner: QueryRunner): Promise<void> {
		// Never silently turn a scanner fault into an archive defect on rollback.
		await queryRunner.query(
			`ALTER TYPE "public"."history_archive_scan_error_category_enum" RENAME TO "history_archive_scan_error_category_old"`
		);
		await queryRunner.query(`CREATE TYPE "public"."history_archive_scan_error_category_enum" AS ENUM (
			'TRANSACTION_SET_HASH', 'TRANSACTION_RESULT_HASH', 'LEDGER_HEADER_HASH',
			'BUCKET_HASH', 'MISSING_FILE', 'CONNECTION', 'OTHER'
		)`);
		await queryRunner.query(
			`ALTER TABLE "history_archive_scan_error" ALTER COLUMN "category" DROP DEFAULT`
		);
		await queryRunner.query(`ALTER TABLE "history_archive_scan_error" ALTER COLUMN "category" TYPE "public"."history_archive_scan_error_category_enum"
			USING "category"::text::"public"."history_archive_scan_error_category_enum"`);
		await queryRunner.query(
			`ALTER TABLE "history_archive_scan_error" ALTER COLUMN "category" SET DEFAULT 'OTHER'`
		);
		await queryRunner.query(
			`DROP TYPE "public"."history_archive_scan_error_category_old"`
		);
	}
}
