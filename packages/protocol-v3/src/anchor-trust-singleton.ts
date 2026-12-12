import { createAnchorTrustApi } from "./index.js";
import {
	certifiedAnchorTrustSuccessorMinter,
	certifiedSealAuthorityResolver,
	creatorAnchorTrustCheckpointPredecessorMinter,
	creatorAnchorTrustResolver,
	creatorAnchorTrustSourceContextMinter,
	creatorAnchorTrustSuccessorMinter,
	installCertifiedAnchorTrustSuccessorMinter,
	installCertifiedSealAuthorityResolver,
	installCreatorAnchorTrustCustody,
} from "./internal/seal-authority-custody.js";

const anchorTrustApi = createAnchorTrustApi();
installCertifiedSealAuthorityResolver(anchorTrustApi[certifiedSealAuthorityResolver]);
installCertifiedAnchorTrustSuccessorMinter(anchorTrustApi[certifiedAnchorTrustSuccessorMinter]);
installCreatorAnchorTrustCustody(
	anchorTrustApi[creatorAnchorTrustResolver],
	anchorTrustApi[creatorAnchorTrustCheckpointPredecessorMinter],
	anchorTrustApi[creatorAnchorTrustSuccessorMinter],
	anchorTrustApi[creatorAnchorTrustSourceContextMinter]
);

export const {
	authenticateCurrentEpochAnchor,
	installCertifiedAnchorTrustRoot,
	installCreatorAnchorTrustRoot,
	isAnchorTrustStateRecordBytes,
	openCertifiedAnchorTrust,
	openCurrentAnchorTrust,
	openCurrentEpochAuthorAuthorization,
	resolveCurrentEpochAuthorizedAuthor,
} = anchorTrustApi;
