import { decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { installCertifiedAnchorTrustRoot } from "@ts-drp/protocol-v3";
import { openCertifiedSuccessorTrust } from "@ts-drp/protocol-v3/creator-close";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { OperatorOptions } from "../program.js";
import type { Identity, Service } from "./service.js";

function bytes(value: string): Uint8Array {
	return new Uint8Array(Buffer.from(value, "base64"));
}

export function signer(options: OperatorOptions, identity: Identity): Service {
	if (!options.trust || !options.dataDir) throw new Error("missing signer configuration");
	const pin = JSON.parse(readFileSync(options.trust, "utf8")) as Record<string, string>;
	const installed = installCertifiedAnchorTrustRoot({
		pinnedGenesisAnchorDigest: pin.pinnedGenesisAnchorDigest,
		exactCanonicalCertifiedGenesisCertificateBytes: bytes(pin.exactCanonicalCertifiedGenesisCertificateBytes),
		exactCanonicalGenesisAnchorPreimageBytes: bytes(pin.exactCanonicalGenesisAnchorPreimageBytes),
		exactCanonicalProfileBytes: bytes(pin.exactCanonicalProfileBytes),
		exactCanonicalSignerSetBytes: bytes(pin.exactCanonicalSignerSetBytes),
	});
	if (!installed.ok) throw new Error(installed.reason);
	let trust = installed.trust;
	const db = new DatabaseSync(join(options.dataDir, "witness.sqlite"));
	const verify = (cut: Uint8Array, qc: Uint8Array): ReturnType<typeof openCertifiedSuccessorTrust> => {
		return openCertifiedSuccessorTrust({
			currentTrust: trust,
			exactCanonicalCutValueBytes: cut,
			exactCanonicalCommitQcBytes: qc,
		});
	};
	try {
		db.exec("CREATE TABLE IF NOT EXISTS closes(epoch INTEGER PRIMARY KEY,cut BLOB NOT NULL,qc BLOB NOT NULL)");
		for (const row of db.prepare("SELECT cut,qc FROM closes ORDER BY epoch").iterate()) {
			const opened = verify(row.cut as Uint8Array, row.qc as Uint8Array);
			if (!opened.ok) throw new Error(opened.reason);
			trust = opened.trust;
		}
	} catch (error) {
		db.close();
		throw error;
	}
	return {
		status: () => ({ objectId: trust.objectId, epoch: trust.currentEpoch, anchor: trust.currentAnchorDigest }),
		async handle(method, url, body): Promise<object | undefined> {
			if (method !== "POST" || url.pathname !== "/sign") return;
			const request = JSON.parse(new TextDecoder().decode(body)) as Record<string, string>;
			const cut = bytes(request.exactCanonicalCutValueBytes);
			const qc = bytes(request.exactCanonicalCommitQcBytes);
			const opened = verify(cut, qc);
			if (!opened.ok) throw new Error(opened.reason);
			const { archiveIndexRoot } = decodeCanonical(cut) as Record<string, string>;
			const payload = encodeCanonical({
				kind: "drp-operator-witness-v1",
				objectId: trust.objectId,
				epoch: trust.currentEpoch,
				archiveIndexRoot,
				cutDigest: opened.valueDigest,
				qcDigest: opened.qcDigest,
				successorAnchorDigest: opened.successorAnchorDigest,
			});
			db.prepare("INSERT INTO closes VALUES(?,?,?)").run(trust.currentEpoch, cut, qc);
			trust = opened.trust;
			const signature = await identity.sign(hashDomain("ts-drp/operator-witness/v1", payload));
			return { payload, signature: new Uint8Array(signature) };
		},
		close(): Promise<void> {
			db.close();
			return Promise.resolve();
		},
	};
}
