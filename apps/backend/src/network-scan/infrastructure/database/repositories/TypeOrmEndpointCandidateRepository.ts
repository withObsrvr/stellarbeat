import { ConnectionAttempt } from 'crawler';
import { In, Repository } from 'typeorm';
import { EndpointCandidateRepository } from '../../../domain/node/endpoint/EndpointCandidateRepository';
import EndpointProbeObservation from '../../../domain/node/endpoint/EndpointProbeObservation';
import ValidatorEndpointCandidate from '../../../domain/node/endpoint/ValidatorEndpointCandidate';

export class TypeOrmEndpointCandidateRepository
	implements EndpointCandidateRepository
{
	constructor(
		private candidateRepository: Repository<ValidatorEndpointCandidate>,
		private observationRepository: Repository<EndpointProbeObservation>
	) {}

	async findById(id: string): Promise<ValidatorEndpointCandidate | null> {
		return await this.candidateRepository.findOneBy({ id });
	}

	async findByDedupeKey(
		key: string
	): Promise<ValidatorEndpointCandidate | null> {
		return await this.candidateRepository.findOneBy({ dedupeKey: key });
	}

	async findForNetwork(
		networkId: string
	): Promise<ValidatorEndpointCandidate[]> {
		return await this.candidateRepository.find({
			where: { networkId },
			order: { lastSeenAt: 'DESC' }
		});
	}

	async findEligibleForNetwork(
		networkId: string,
		at: Date,
		addressLimit: number
	): Promise<ValidatorEndpointCandidate[]> {
		const rows = await this.candidateRepository.query(
			`
			WITH eligible AS (
				SELECT * FROM validator_endpoint_candidate
				WHERE "networkId" = $1 AND enabled
					AND ("expiresAt" IS NULL OR "expiresAt" > $2)
					AND state NOT IN ('failed', 'quarantined', 'disabled')
			),
			addresses AS (
				SELECT DISTINCT ON (ip, port) * FROM eligible
				WHERE hostname IS NULL AND ip IS NOT NULL
				ORDER BY ip, port, "lastSeenAt" DESC, id
			)
			SELECT * FROM (
				(SELECT * FROM addresses ORDER BY "lastSeenAt" DESC, id LIMIT $3)
				UNION ALL
				SELECT * FROM eligible WHERE hostname IS NOT NULL
			) AS seeds
			ORDER BY "lastSeenAt" DESC, id
		`,
			[networkId, at, addressLimit]
		);
		return this.candidateRepository.create(
			rows as ValidatorEndpointCandidate[]
		);
	}

	async saveCandidate(
		candidate: ValidatorEndpointCandidate
	): Promise<ValidatorEndpointCandidate> {
		return await this.candidateRepository.save(candidate);
	}

	async findForConnectionAttempts(
		networkId: string,
		attempts: ConnectionAttempt[]
	): Promise<ValidatorEndpointCandidate[]> {
		const rows = await this.candidateRepository.query(
			`
			SELECT DISTINCT candidate.*
			FROM jsonb_to_recordset($2::jsonb) AS attempt(ip varchar, port integer, key varchar)
			JOIN validator_endpoint_candidate AS candidate
				ON candidate."networkId" = $1 AND candidate.ip = attempt.ip AND candidate.port = attempt.port
			WHERE candidate.enabled AND candidate.state <> 'disabled'
				AND (
					candidate.source NOT IN ('persisted_node', 'peer_gossip')
					OR candidate."expectedPublicKey" = attempt.key
					OR (candidate.source = 'peer_gossip' AND candidate."expectedPublicKey" IS NULL)
				)
			ORDER BY candidate."lastSeenAt" DESC, candidate.id
		`,
			[
				networkId,
				JSON.stringify(
					attempts.map(({ ip, port, outcome, remotePublicKey }) => ({
						ip,
						port,
						key: outcome === 'authenticated' ? remotePublicKey : undefined
					}))
				)
			]
		);
		return this.candidateRepository.create(
			rows as ValidatorEndpointCandidate[]
		);
	}

	async findRecentlyFailedGossipAddresses(
		networkId: string,
		cutoff: Date
	): Promise<Set<string>> {
		const rows: { ip: string; port: number }[] =
			await this.candidateRepository.query(
				`
			SELECT DISTINCT failed.ip, failed.port
			FROM validator_endpoint_candidate AS failed
			WHERE failed."networkId" = $1 AND failed.ip IS NOT NULL
				AND failed.source = 'peer_gossip' AND failed.state = 'failed'
				AND failed."lastAttemptedAt" >= $2
				AND NOT EXISTS (
					SELECT 1 FROM validator_endpoint_candidate AS other
					WHERE other."networkId" = $1 AND other.ip = failed.ip AND other.port = failed.port
						AND other.enabled AND (other."expiresAt" IS NULL OR other."expiresAt" > now())
						AND (
							other."lastSuccessfulAuthenticationAt" IS NOT NULL
							OR other.state = 'authenticated'
							OR other.source NOT IN ('peer_gossip', 'persisted_node')
						)
				)
		`,
				[networkId, cutoff]
			);
		return new Set(rows.map(({ ip, port }) => `${ip}:${port}`));
	}

	async saveAttemptBatch(
		discovered: ValidatorEndpointCandidate[],
		updated: ValidatorEndpointCandidate[],
		observations: EndpointProbeObservation[]
	): Promise<void> {
		if (observations.length === 0) return;
		await this.candidateRepository.manager.transaction(async (manager) => {
			const candidates = manager.getRepository(ValidatorEndpointCandidate);
			const observationRepository = manager.getRepository(
				EndpointProbeObservation
			);
			const resolvedIds = new Map<string, string>();
			const updates = [...updated];
			const chunkSize = 500;

			for (let index = 0; index < discovered.length; index += chunkSize) {
				const chunk = discovered.slice(index, index + chunkSize);
				await candidates
					.createQueryBuilder()
					.insert()
					.values(chunk)
					.onConflict('("dedupeKey") DO NOTHING')
					.updateEntity(false)
					.execute();
				const existing = await candidates.find({
					select: { id: true, dedupeKey: true },
					where: {
						dedupeKey: In(chunk.map((candidate) => candidate.dedupeKey))
					}
				});
				const byKey = new Map(
					existing.map((candidate) => [candidate.dedupeKey, candidate.id])
				);
				for (const candidate of chunk) {
					const id = byKey.get(candidate.dedupeKey);
					if (!id)
						throw new Error(
							'Could not resolve endpoint candidate for observation'
						);
					if (id === candidate.id) continue;
					resolvedIds.set(candidate.id, id);
					updates.push(candidates.create({ ...candidate, id }));
				}
			}

			if (updates.length > 0) {
				await manager.query(
					`
					UPDATE validator_endpoint_candidate AS candidate
					SET "expectedPublicKey" = COALESCE(candidate."expectedPublicKey", evidence."expectedPublicKey"),
						state = CASE
							WHEN evidence.state = 'failed' AND candidate."lastSuccessfulAuthenticationAt" IS NOT NULL
							THEN candidate.state ELSE evidence.state END,
						"lastAttemptedAt" = evidence."lastAttemptedAt",
						"lastSuccessfulAuthenticationAt" = GREATEST(
							candidate."lastSuccessfulAuthenticationAt", evidence."lastSuccessfulAuthenticationAt"
						),
						"updatedAt" = now()
					FROM jsonb_to_recordset($1::jsonb) AS evidence(
						id uuid, "expectedPublicKey" varchar, state varchar,
						"lastAttemptedAt" timestamptz, "lastSuccessfulAuthenticationAt" timestamptz
					)
					WHERE candidate.id = evidence.id AND candidate.enabled
						AND (candidate."expiresAt" IS NULL OR candidate."expiresAt" > evidence."lastAttemptedAt")
						AND (candidate."lastAttemptedAt" IS NULL OR candidate."lastAttemptedAt" <= evidence."lastAttemptedAt")
				`,
					[
						JSON.stringify(
							updates.map(
								({
									id,
									expectedPublicKey,
									state,
									lastAttemptedAt,
									lastSuccessfulAuthenticationAt
								}) => ({
									id,
									expectedPublicKey,
									state,
									lastAttemptedAt,
									lastSuccessfulAuthenticationAt
								})
							)
						)
					]
				);
			}

			for (let index = 0; index < observations.length; index += chunkSize) {
				const chunk = observations
					.slice(index, index + chunkSize)
					.map((observation) => ({
						...observation,
						candidateId:
							resolvedIds.get(observation.candidateId) ??
							observation.candidateId
					}));
				await observationRepository
					.createQueryBuilder()
					.insert()
					.values(chunk)
					.updateEntity(false)
					.execute();
			}
		});
	}
}
