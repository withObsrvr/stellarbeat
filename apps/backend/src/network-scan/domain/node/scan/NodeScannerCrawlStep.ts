import { CrawlerService, CrawlResult } from './node-crawl/CrawlerService';
import { inject, injectable, optional } from 'inversify';
import { Logger } from '../../../../core/services/Logger';
import { err, Ok, ok, Result } from 'neverthrow';
import { NetworkQuorumSetConfiguration } from '../../network/NetworkQuorumSetConfiguration';
import Node from '../Node';
import { NodeScan } from './NodeScan';
import { NodeRepository } from '../NodeRepository';
import { NETWORK_TYPES } from '../../../infrastructure/di/di-types';
import PublicKey from '../PublicKey';
import { mapUnknownToError } from '../../../../core/utilities/mapUnknownToError';
import { NodeAddress } from '../NodeAddress';
import { EndpointCandidateManager } from '../endpoint/EndpointCandidateManager';

@injectable()
export class NodeScannerCrawlStep {
	constructor(
		@inject(NETWORK_TYPES.NodeRepository)
		private nodeRepository: NodeRepository,
		private crawlerService: CrawlerService,
		@inject('Logger')
		private logger: Logger,
		@optional() private endpointCandidateManager?: EndpointCandidateManager
	) {}

	public async execute(
		nodeScan: NodeScan,
		networkQuorumSetConfiguration: NetworkQuorumSetConfiguration,
		previousLatestLedger: bigint | null = null,
		previousLatestLedgerCloseTime: Date | null = null,
		bootstrapNodeAddresses: NodeAddress[] = []
	): Promise<Result<void, Error>> {
		this.logger.info('Starting new node-scan with crawl starting from ledger', {
			previousLatestLedger: previousLatestLedger?.toString(),
			previousLatestLedgerCloseTime:
				previousLatestLedgerCloseTime?.toISOString()
		});
		const scanId = nodeScan.time.toISOString();
		let scanCandidates = bootstrapNodeAddresses;
		let suppressedNodeAddresses = new Set<string>();
		const candidatePreparationStartedAt = performance.now();
		if (this.endpointCandidateManager) {
			try {
				suppressedNodeAddresses =
					await this.endpointCandidateManager.getRecentlyFailedGossipAddresses();
			} catch (error) {
				this.logger.error('Failed loading gossip cooldown', {
					scanId,
					error: mapUnknownToError(error).message
				});
			}
			try {
				scanCandidates =
					await this.endpointCandidateManager.prepareScanCandidates(
						bootstrapNodeAddresses,
						suppressedNodeAddresses
					);
			} catch (error) {
				this.logger.error(
					'Failed preparing endpoint candidates; using configured bootstrap peers',
					{ scanId, error: mapUnknownToError(error).message }
				);
			}
			for (const node of nodeScan.nodes)
				suppressedNodeAddresses.delete(`${node.ip}:${node.port}`);
			for (const candidate of scanCandidates)
				suppressedNodeAddresses.delete(`${candidate.ip}:${candidate.port}`);
		}
		this.logger.info('Network scan stage', {
			scanId,
			stage: 'endpoint_preparation',
			durationMs: Math.round(performance.now() - candidatePreparationStartedAt),
			candidateCount: scanCandidates.length,
			cooldownAddressCount: suppressedNodeAddresses.size
		});

		const crawlStartedAt = performance.now();
		const crawlResult = await this.crawlerService.crawl(
			networkQuorumSetConfiguration,
			nodeScan.nodes,
			scanCandidates,
			previousLatestLedger,
			previousLatestLedgerCloseTime,
			suppressedNodeAddresses
		);
		const crawl = crawlResult.isOk() ? crawlResult.value : undefined;
		const peerNodes = [...(crawl?.peerNodes.values() ?? [])];
		const attempts = crawl?.connectionAttempts ?? [];
		this.logger.info('Network scan stage', {
			scanId,
			stage: 'overlay_crawl',
			durationMs: Math.round(performance.now() - crawlStartedAt),
			status: crawlResult.isOk() ? 'ok' : 'error',
			connectionAttempts: crawl ? attempts.length : undefined,
			successfulConnections: crawl
				? attempts.filter((attempt) => attempt.outcome === 'authenticated')
						.length
				: undefined,
			connectedPeers: crawl
				? peerNodes.filter((peer) => peer.successfullyConnected).length
				: undefined,
			validatingPeers: crawl
				? peerNodes.filter((peer) => peer.isValidating).length
				: undefined,
			quorumSets: crawl
				? peerNodes.filter((peer) => peer.quorumSet).length
				: undefined,
			suppressedGossipAddresses: crawl?.suppressedGossipAddressCount
		});
		if (crawlResult.isErr()) return err(crawlResult.error);

		if (this.endpointCandidateManager) {
			const diagnosticsStartedAt = performance.now();
			let observations: number | undefined;
			try {
				observations =
					await this.endpointCandidateManager.recordConnectionAttempts(
						attempts,
						scanId
					);
			} catch (error) {
				this.logger.error('Failed persisting endpoint connection diagnostics', {
					scanId,
					error: mapUnknownToError(error).message
				});
			}
			this.logger.info('Network scan stage', {
				scanId,
				stage: 'endpoint_diagnostics',
				durationMs: Math.round(performance.now() - diagnosticsStartedAt),
				status: observations === undefined ? 'error' : 'ok',
				observations
			});
		}

		const archivedNodesOrError = await this.fetchRelevantArchivedNodes(
			crawlResult,
			nodeScan
		);

		if (archivedNodesOrError.isErr()) {
			return err(archivedNodesOrError.error);
		}

		const invalidPeerNodes = nodeScan.processCrawl(
			peerNodes,
			archivedNodesOrError.value,
			crawlResult.value.processedLedgers,
			crawlResult.value.latestClosedLedger.sequence,
			crawlResult.value.latestClosedLedger.closeTime
		);

		if (invalidPeerNodes.length > 0)
			this.logger.info('Could not add the following peer-nodes', {
				invalidPeerNodes: invalidPeerNodes
			});

		return ok(undefined);
	}

	private async fetchRelevantArchivedNodes(
		crawlResult: Ok<CrawlResult, Error>,
		nodeScan: NodeScan
	): Promise<Result<Node[], Error>> {
		try {
			const newlyFoundPublicKeyStrings = this.detectNewlyFoundPublicKeysStrings(
				crawlResult.value,
				nodeScan.nodes
			);

			const missingPublicKeys = this.mapToPublicKeys(
				newlyFoundPublicKeyStrings
			);

			if (missingPublicKeys.length > 0)
				return ok(await this.nodeRepository.findByPublicKey(missingPublicKeys));
			return ok([]);
		} catch (e) {
			this.logger.error('Error while fetching archived nodes', { error: e });
			return err(mapUnknownToError(e));
		}
	}

	private mapToPublicKeys(newlyFoundPublicKeyStrings: string[]) {
		return newlyFoundPublicKeyStrings
			.map((publicKey) => {
				const publicKeyOrError = PublicKey.create(publicKey);
				if (publicKeyOrError.isErr()) {
					this.logger.info('crawler returned node with invalid public key', {
						publicKey: publicKey
					});
					return undefined;
				}
				return publicKeyOrError.value;
			})
			.filter((publicKey) => publicKey !== undefined) as PublicKey[];
	}

	private detectNewlyFoundPublicKeysStrings(
		crawlResult: CrawlResult,
		nodes: Node[]
	) {
		const knownKeys = new Set(nodes.map((node) => node.publicKey.value));
		return Array.from(crawlResult.peerNodes.keys()).filter(
			(publicKey) => !knownKeys.has(publicKey)
		);
	}
}
