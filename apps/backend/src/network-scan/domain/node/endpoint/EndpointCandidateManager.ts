import { inject, injectable } from 'inversify';
import { ConnectionAttempt, ConnectionAttemptOutcome } from 'crawler';
import validator from 'validator';
import { Config } from '../../../../core/config/Config';
import { NETWORK_TYPES } from '../../../infrastructure/di/di-types';
import { NodeAddress } from '../NodeAddress';
import { NodeTomlInfo } from '../scan/NodeTomlInfo';
import { EndpointCandidateRepository } from './EndpointCandidateRepository';
import { EndpointDnsResolver } from './DnsResolver';
import { isPublicIpAddress } from './EndpointAddressPolicy';
import EndpointProbeObservation from './EndpointProbeObservation';
import { EndpointProbeService } from './EndpointProbeService';
import ValidatorEndpointCandidate, {
	ValidatorEndpointCandidateProps
} from './ValidatorEndpointCandidate';

export interface CandidateSubmission {
	expectedPublicKey?: string | null;
	hostname?: string | null;
	ip?: string | null;
	port?: number;
	sourceReference?: string | null;
	submitter?: string | null;
	reason?: string | null;
	expiresAt?: Date | null;
}

@injectable()
export class EndpointCandidateManager {
	private static readonly MAX_DNS_ANSWERS_PER_HOST = 8;
	private static readonly MAX_CANDIDATES_TO_RESOLVE = 256;
	private static readonly MAX_ADDITIONAL_SCAN_ADDRESSES = 64;
	private static readonly GOSSIP_FAILURE_COOLDOWN_MS = 15 * 60 * 1000;
	private static readonly DNS_FALLBACK_TTL_SECONDS = 300;
	private static readonly NETWORK_CONCURRENCY = 8;

	constructor(
		@inject(NETWORK_TYPES.EndpointCandidateRepository)
		private repository: EndpointCandidateRepository,
		@inject(NETWORK_TYPES.EndpointDnsResolver)
		private dnsResolver: EndpointDnsResolver,
		private endpointProbeService: EndpointProbeService,
		@inject('Config') private config: Config
	) {}

	async upsert(
		props: ValidatorEndpointCandidateProps
	): Promise<ValidatorEndpointCandidate> {
		this.validateCandidate(props);
		const key = ValidatorEndpointCandidate.buildDedupeKey(props);
		const existing = await this.repository.findByDedupeKey(key);
		if (existing) {
			existing.seen();
			if (props.reason) existing.reason = props.reason;
			if (props.submitter) existing.submitter = props.submitter;
			if (props.expiresAt !== undefined) existing.expiresAt = props.expiresAt;
			return await this.repository.saveCandidate(existing);
		}

		return await this.repository.saveCandidate(
			ValidatorEndpointCandidate.create(props)
		);
	}

	async submit(
		input: CandidateSubmission
	): Promise<ValidatorEndpointCandidate> {
		return await this.upsert({
			networkId: this.config.networkConfig.networkId,
			expectedPublicKey: input.expectedPublicKey,
			hostname: input.hostname,
			ip: input.ip,
			port: input.port ?? 11625,
			source: 'operator_submission',
			sourceReference: input.sourceReference,
			submitter: input.submitter,
			reason: input.reason,
			expiresAt: input.expiresAt
		});
	}

	async list(): Promise<ValidatorEndpointCandidate[]> {
		return await this.repository.findForNetwork(
			this.config.networkConfig.networkId
		);
	}

	async setEnabled(
		id: string,
		enabled: boolean,
		expiresAt?: Date | null
	): Promise<ValidatorEndpointCandidate | null> {
		const candidate = await this.repository.findById(id);
		if (
			!candidate ||
			candidate.networkId !== this.config.networkConfig.networkId
		)
			return null;
		candidate.setEnabled(enabled);
		if (expiresAt !== undefined) candidate.expiresAt = expiresAt;
		return await this.repository.saveCandidate(candidate);
	}

	async prepareScanCandidates(
		configuredPeers: NodeAddress[],
		suppressedAddresses: ReadonlySet<string> = new Set()
	): Promise<NodeAddress[]> {
		const unique = new Map<string, NodeAddress>();
		for (const peer of configuredPeers) {
			unique.set(`${peer.ip}:${peer.port}`, peer);
			await this.upsert({
				networkId: this.config.networkConfig.networkId,
				ip: peer.ip,
				port: peer.port,
				source: 'configured_seed',
				sourceReference: 'NETWORK_KNOWN_PEERS'
			});
		}

		const eligible = (
			await this.repository.findEligibleForNetwork(
				this.config.networkConfig.networkId,
				new Date(),
				unique.size +
					suppressedAddresses.size +
					EndpointCandidateManager.MAX_ADDITIONAL_SCAN_ADDRESSES
			)
		).filter(
			(candidate) =>
				candidate.state !== 'failed' &&
				candidate.state !== 'quarantined' &&
				candidate.state !== 'disabled'
		);
		const now = new Date();
		const expiredHostCandidates = eligible.filter(
			(candidate) =>
				candidate.hostname !== null && this.dnsResolutionExpired(candidate, now)
		);
		//A declaration and each of its DNS-derived children share a hostname.
		//Refresh that hostname once; resolving every child concurrently races the
		//unique candidate key when DNS publishes a new address.
		const candidatesByHostname = new Map<string, ValidatorEndpointCandidate>();
		for (const candidate of expiredHostCandidates) {
			const key = [
				candidate.networkId,
				candidate.expectedPublicKey ?? '',
				candidate.hostname,
				candidate.port
			].join('|');
			const current = candidatesByHostname.get(key);
			if (!current || (current.ip !== null && candidate.ip === null))
				candidatesByHostname.set(key, candidate);
		}
		const hostCandidates = Array.from(candidatesByHostname.values()).slice(
			0,
			Math.min(
				EndpointCandidateManager.MAX_CANDIDATES_TO_RESOLVE,
				EndpointCandidateManager.MAX_ADDITIONAL_SCAN_ADDRESSES
			)
		);
		const resolved = (
			await this.mapWithConcurrency(
				hostCandidates,
				EndpointCandidateManager.NETWORK_CONCURRENCY,
				(candidate) => this.resolveCandidate(candidate)
			)
		).flat();

		const maximumAddressCount =
			unique.size + EndpointCandidateManager.MAX_ADDITIONAL_SCAN_ADDRESSES;
		for (const candidate of [...eligible, ...resolved]) {
			if (unique.size >= maximumAddressCount) break;
			if (!candidate.ip || !candidate.isEligible()) continue;
			if (suppressedAddresses.has(`${candidate.ip}:${candidate.port}`))
				continue;
			const address = NodeAddress.create(candidate.ip, candidate.port);
			if (address.isOk())
				unique.set(`${candidate.ip}:${candidate.port}`, address.value);
		}
		return Array.from(unique.values());
	}

	async getRecentlyFailedGossipAddresses(
		at = new Date()
	): Promise<Set<string>> {
		const cutoff = new Date(
			at.getTime() - EndpointCandidateManager.GOSSIP_FAILURE_COOLDOWN_MS
		);
		return await this.repository.findRecentlyFailedGossipAddresses(
			this.config.networkConfig.networkId,
			cutoff
		);
	}

	private dnsResolutionExpired(
		candidate: ValidatorEndpointCandidate,
		at: Date
	): boolean {
		if (candidate.lastResolvedAt === null) return true;
		const ttlSeconds =
			candidate.dnsTtl ?? EndpointCandidateManager.DNS_FALLBACK_TTL_SECONDS;
		return (
			candidate.lastResolvedAt.getTime() + ttlSeconds * 1000 <= at.getTime()
		);
	}

	async resolveCandidate(
		candidate: ValidatorEndpointCandidate
	): Promise<ValidatorEndpointCandidate[]> {
		if (!candidate.hostname) return candidate.ip ? [candidate] : [];
		const answers = (await this.dnsResolver.resolve(candidate.hostname)).slice(
			0,
			EndpointCandidateManager.MAX_DNS_ANSWERS_PER_HOST
		);
		const resolvedAt = new Date();
		candidate.resolved(
			resolvedAt,
			answers.reduce<number | null>(
				(minimum, answer) =>
					minimum === null
						? answer.ttl
						: answer.ttl === null
							? minimum
							: Math.min(minimum, answer.ttl),
				null
			)
		);
		await this.repository.saveCandidate(candidate);

		const resolved: ValidatorEndpointCandidate[] = [];
		for (const answer of answers) {
			if (
				!this.config.allowPrivateEndpointCandidates &&
				!isPublicIpAddress(answer.ip)
			)
				continue;
			const child = await this.upsert({
				networkId: candidate.networkId,
				expectedPublicKey: candidate.expectedPublicKey,
				hostname: candidate.hostname,
				ip: answer.ip,
				port: candidate.port,
				source: 'dns_resolution',
				sourceReference: candidate.id
			});
			child.resolved(resolvedAt, answer.ttl);
			resolved.push(await this.repository.saveCandidate(child));
		}
		return resolved;
	}

	async reconcileTomlDeclarations(
		declarations: Set<NodeTomlInfo>,
		metadata: { submitter?: string; reason?: string } = {}
	): Promise<ValidatorEndpointCandidate[]> {
		const propsByKey = new Map<string, ValidatorEndpointCandidateProps>();
		for (const declaration of declarations) {
			const endpoint = parseTomlHost(declaration.host);
			const props: ValidatorEndpointCandidateProps = {
				networkId: this.config.networkConfig.networkId,
				expectedPublicKey: declaration.publicKey,
				hostname: endpoint?.hostname ?? null,
				ip: endpoint?.ip ?? null,
				port: endpoint?.port ?? 11625,
				source: 'toml_declaration',
				sourceReference: declaration.homeDomain,
				submitter: metadata.submitter,
				reason: metadata.reason
			};
			propsByKey.set(ValidatorEndpointCandidate.buildDedupeKey(props), props);
		}
		const candidates = await this.mapWithConcurrency(
			[...propsByKey.values()],
			EndpointCandidateManager.NETWORK_CONCURRENCY,
			async (props) => {
				const candidate = await this.upsert(props);
				return [candidate, ...(await this.resolveCandidate(candidate))];
			}
		);
		return candidates.flat();
	}

	/**
	 * Record the wire result once. An address can have many historical public
	 * keys, and a failed connection carries no evidence about those identities.
	 */
	async recordConnectionAttempts(
		attempts: ConnectionAttempt[],
		scanId: string | null = null,
		probeTargets?: ValidatorEndpointCandidate[]
	): Promise<number> {
		const usableAttempts = attempts.filter((attempt) =>
			validator.isPort(String(attempt.port))
		);
		if (usableAttempts.length === 0) return 0;
		const candidates =
			probeTargets ??
			(await this.repository.findForConnectionAttempts(
				this.config.networkConfig.networkId,
				usableAttempts
			));
		const byAddress = new Map<string, ValidatorEndpointCandidate[]>();
		for (const candidate of candidates) {
			const address = `${candidate.ip}:${candidate.port}`;
			const matches = byAddress.get(address) ?? [];
			matches.push(candidate);
			byAddress.set(address, matches);
		}

		const discovered = new Map<string, ValidatorEndpointCandidate>();
		const updated = new Map<string, ValidatorEndpointCandidate>();
		const observations: EndpointProbeObservation[] = [];
		for (const attempt of usableAttempts.sort(
			(a, b) => a.completedAt.getTime() - b.completedAt.getTime()
		)) {
			const address = `${attempt.ip}:${attempt.port}`;
			const authenticatedKey =
				attempt.outcome === 'authenticated'
					? attempt.remotePublicKey
					: undefined;
			const matches = (byAddress.get(address) ?? []).filter((candidate) =>
				candidate.isEligible(attempt.completedAt)
			);
			const identityMatch = authenticatedKey
				? matches.find(
						(candidate) => candidate.expectedPublicKey === authenticatedKey
					)
				: undefined;
			let candidate =
				identityMatch ??
				(authenticatedKey
					? matches.find((match) => match.expectedPublicKey === null)
					: undefined) ??
				(probeTargets ? matches[0] : undefined) ??
				matches.find(
					(candidate) =>
						candidate.source !== 'persisted_node' &&
						candidate.source !== 'peer_gossip'
				) ??
				matches.find(
					(candidate) =>
						candidate.source === 'peer_gossip' &&
						candidate.expectedPublicKey === null
				);
			if (!candidate) {
				const props: ValidatorEndpointCandidateProps = {
					networkId: this.config.networkConfig.networkId,
					expectedPublicKey: authenticatedKey,
					ip: attempt.ip,
					port: attempt.port,
					source: 'peer_gossip'
				};
				try {
					this.validateCandidate(props);
				} catch {
					continue;
				}
				candidate = ValidatorEndpointCandidate.create(
					props,
					attempt.completedAt
				);
				discovered.set(candidate.id, candidate);
				byAddress.set(address, [...matches, candidate]);
			}

			// The remote key can authenticate a candidate or contradict an
			// explicit declaration. Historical address reuse alone proves neither.
			const targets = new Set([
				candidate,
				...matches.filter(
					(match) =>
						authenticatedKey &&
						(probeTargets !== undefined ||
							(match.source !== 'persisted_node' &&
								match.source !== 'peer_gossip'))
				)
			]);
			let outcome = attempt.outcome;
			for (const target of targets) {
				const wrongKey =
					authenticatedKey &&
					target.expectedPublicKey !== null &&
					target.expectedPublicKey !== authenticatedKey;
				if (wrongKey && target === candidate) outcome = 'unexpected_public_key';
				if (
					target.lastAttemptedAt &&
					target.lastAttemptedAt > attempt.completedAt
				)
					continue;
				if (wrongKey) {
					target.quarantine(attempt.completedAt);
				} else if (authenticatedKey) {
					const addressOnly =
						target.source === 'peer_gossip' &&
						target.expectedPublicKey === null;
					target.authenticated(authenticatedKey, attempt.completedAt);
					// An address-level probe records the authenticated key in its observation.
					if (addressOnly) target.expectedPublicKey = null;
				} else {
					target.failed(attempt.completedAt);
				}
				if (!discovered.has(target.id)) updated.set(target.id, target);
			}
			observations.push(
				EndpointProbeObservation.fromConnectionAttempt(candidate.id, attempt, {
					scanId,
					outcome
				})
			);
		}

		await this.repository.saveAttemptBatch(
			[...discovered.values()],
			[...updated.values()],
			observations
		);
		return observations.length;
	}

	async probeCandidate(id: string): Promise<ConnectionAttempt[]> {
		const candidate = await this.repository.findById(id);
		if (
			!candidate ||
			candidate.networkId !== this.config.networkConfig.networkId
		)
			throw new Error('Endpoint candidate not found');
		if (!candidate.isEligible())
			throw new Error('Endpoint candidate is disabled or expired');
		const resolved = await this.resolveCandidate(candidate);
		const targets = resolved.length > 0 ? resolved : [candidate];
		const attempts: ConnectionAttempt[] = [];
		for (const target of targets) {
			if (!target.ip) continue;
			attempts.push(
				await this.endpointProbeService.probe(target.ip, target.port)
			);
		}
		await this.recordConnectionAttempts(attempts, null, targets);
		return attempts;
	}

	async probePendingCandidates(
		candidates: ValidatorEndpointCandidate[],
		budget = this.config.endpointDeltaProbeBudget
	): Promise<ConnectionAttempt[]> {
		const targets = new Map<string, ValidatorEndpointCandidate[]>();
		for (const candidate of candidates) {
			if (
				!candidate.ip ||
				!candidate.isEligible() ||
				candidate.state === 'authenticated' ||
				candidate.state === 'quarantined'
			)
				continue;
			const address = `${candidate.ip}:${candidate.port}`;
			const matches = targets.get(address) ?? [];
			matches.push(candidate);
			targets.set(address, matches);
		}

		const attempts = await this.mapWithConcurrency(
			Array.from(targets.values()).slice(0, budget),
			EndpointCandidateManager.NETWORK_CONCURRENCY,
			([candidate]) =>
				this.endpointProbeService.probe(candidate.ip as string, candidate.port)
		);
		const acceptedAttempts = attempts.filter(
			(attempt) =>
				attempt.outcome === 'authenticated' &&
				attempt.remotePublicKey &&
				targets
					.get(`${attempt.ip}:${attempt.port}`)
					?.some(
						(candidate) =>
							candidate.expectedPublicKey === null ||
							candidate.expectedPublicKey === attempt.remotePublicKey
					)
		);
		await this.recordConnectionAttempts(
			attempts,
			null,
			[...targets.values()].flat()
		);
		return acceptedAttempts;
	}

	private async mapWithConcurrency<T, R>(
		values: T[],
		concurrency: number,
		mapper: (value: T) => Promise<R>
	): Promise<R[]> {
		const results: R[] = [];
		for (let index = 0; index < values.length; index += concurrency) {
			results.push(
				...(await Promise.all(
					values.slice(index, index + concurrency).map(mapper)
				))
			);
		}
		return results;
	}

	private validateCandidate(props: ValidatorEndpointCandidateProps): void {
		if (!validator.isPort(String(props.port)))
			throw new Error('Invalid endpoint port');
		if (
			props.expectedPublicKey &&
			!validator.matches(props.expectedPublicKey, /^G[A-Z2-7]{55}$/)
		)
			throw new Error('Invalid expected validator public key');
		if (!props.hostname && !props.ip && !props.expectedPublicKey)
			throw new Error(
				'Candidate requires a hostname, IP, or expected public key'
			);
		if (props.hostname && !validator.isFQDN(props.hostname))
			throw new Error('Invalid endpoint hostname');
		if (props.ip) {
			if (!validator.isIP(props.ip)) throw new Error('Invalid endpoint IP');
			if (
				!this.config.allowPrivateEndpointCandidates &&
				!isPublicIpAddress(props.ip)
			)
				throw new Error(
					'Private, loopback, link-local, and multicast IPs are not allowed'
				);
		}
	}
}

export function parseTomlHost(
	host: string | null
): { hostname: string | null; ip: string | null; port: number } | null {
	if (!host) return null;
	try {
		const parsed = new URL(host.includes('://') ? host : `tcp://${host}`);
		const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
		return {
			hostname: validator.isIP(hostname) ? null : hostname.toLowerCase(),
			ip: validator.isIP(hostname) ? hostname : null,
			port: parsed.port ? Number(parsed.port) : 11625
		};
	} catch {
		return null;
	}
}
