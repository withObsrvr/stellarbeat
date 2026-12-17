import { MigrationInterface, QueryRunner } from 'typeorm';

export class EndpointCandidateScanIndexes1790500000000
	implements MigrationInterface
{
	name = 'EndpointCandidateScanIndexes1790500000000';

	async up(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`
			CREATE INDEX "IDX_endpoint_candidate_network_address"
			ON "validator_endpoint_candidate" ("networkId", "ip", "port")
			WHERE "ip" IS NOT NULL
		`);
		await queryRunner.query(`
			CREATE INDEX "IDX_endpoint_candidate_gossip_failure"
			ON "validator_endpoint_candidate" ("networkId", "lastAttemptedAt")
			WHERE "source" = 'peer_gossip' AND "state" = 'failed' AND "ip" IS NOT NULL
		`);
	}

	async down(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(
			'DROP INDEX "IDX_endpoint_candidate_gossip_failure"'
		);
		await queryRunner.query(
			'DROP INDEX "IDX_endpoint_candidate_network_address"'
		);
	}
}
