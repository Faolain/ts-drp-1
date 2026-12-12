// Exercise the same planner with and without the live registration memo.
// A registration already owns its index and identities. Build the mock here,
// so the cold and fan-out timings conservatively include their construction.
export function createIndex(sv, anchor, acl, initial) {
  const authors = Object.freeze([...acl]);
  const local = [...initial];
  const published = [anchor, ...local.map(row => row.digest)];
  const graph = {
    graphVersion: local.length,
    closeAuthors: new Map(local.map(row => [row.digest, row])),
    index: {
      get size() { return published.length; },
      publishedSince: position => published.slice(position),
    },
    quarantinedDigests: new Set(),
  };
  const current = () => sv.AuthorSvMemo.current(graph, anchor, authors);
  return {
    append(entry) {
      local.push(entry);
      published.push(entry.digest);
      graph.closeAuthors.set(entry.digest, entry);
      graph.graphVersion++;
    },
    diff(remoteSv, options) {
      return sv.diffAuthorSequenceVector({
        localAnchorDigest: anchor, localAuthors: authors, localVertices: local, remoteSv, ...options,
      }, current());
    },
    read(kind = "ask") {
      const memo = current();
      const build = () => {
        const heldSequencesByAuthor = new Map();
        for (const {author, authorSequence} of local) {
          if (!heldSequencesByAuthor.has(author)) heldSequencesByAuthor.set(author, []);
          heldSequencesByAuthor.get(author).push(authorSequence);
        }
        return sv.buildAuthorSequenceVector({
          authors, epochAnchorDigest: anchor, heldSequencesByAuthor, heldVertices: local, kind,
        }, memo);
      };
      return memo ? memo.read(kind, build) : build();
    },
  };
}
