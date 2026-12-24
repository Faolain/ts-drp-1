/** More characters than an author can have accepted and shown to others without having saved them. */
const UNSAVED_CHARACTERS = 65_536;

/** Two openings of one author's document are further apart than this. */
const OPENING_MS = 250;

/**
 * Where this opening of the document starts numbering its own characters. An edit is shown to others before it is
 * saved here, so after a crash the document can lack edits of this author that others have; numbering on from what
 * it shows would give a new edit the number of such a one, and one of the two would vanish. The clock puts each
 * opening above the ones before it, also where nothing of them is left to see.
 * @returns The first number.
 */
export function newAuthorSeqFloor(): number {
	return Math.floor(Date.now() / OPENING_MS) * UNSAVED_CHARACTERS;
}
