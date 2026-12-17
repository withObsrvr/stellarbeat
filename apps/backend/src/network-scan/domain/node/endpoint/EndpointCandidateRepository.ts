import { ConnectionAttempt } from 'crawler';
import EndpointProbeObservation from './EndpointProbeObservation';
import ValidatorEndpointCandidate from './ValidatorEndpointCandidate';

export interface EndpointCandidateRepository {
	findById(id: string): Promise<ValidatorEndpointCandidate | null>;
	findByDedupeKey(key: string): Promise<ValidatorEndpointCandidate | null>;
	findForNetwork(networkId: string): Promise<ValidatorEndpointCandidate[]>;
	findEligibleForNetwork(
		networkId: string,
		at: Date,
		addressLimit: number
	): Promise<ValidatorEndpointCandidate[]>;
	saveCandidate(
		candidate: ValidatorEndpointCandidate
	): Promise<ValidatorEndpointCandidate>;
	findForConnectionAttempts(
		networkId: string,
		attempts: ConnectionAttempt[]
	): Promise<ValidatorEndpointCandidate[]>;
	findRecentlyFailedGossipAddresses(
		networkId: string,
		cutoff: Date
	): Promise<Set<string>>;
	saveAttemptBatch(
		discovered: ValidatorEndpointCandidate[],
		updated: ValidatorEndpointCandidate[],
		observations: EndpointProbeObservation[]
	): Promise<void>;
}
