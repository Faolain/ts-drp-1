#!/usr/bin/env bash
# @informalsystems/quint's binaryManager.js calls api.github.com without an Authorization header and
# hits shared-runner IP rate limits on cold caches. Pre-populate ~/.quint directly from the release
# download URL (with an authenticated GitHub API fallback using GITHUB_TOKEN) so quint finds the
# evaluator locally without unauthenticated API requests.
set -euo pipefail
cd "$(dirname "$0")/../.."
read -r VERSION EVAL_DIR < <(node -e '
  const { QUINT_EVALUATOR_VERSION } = require("./node_modules/@informalsystems/quint/dist/src/rust/binaryManager.js");
  const { rustEvaluatorDir } = require("./node_modules/@informalsystems/quint/dist/src/config.js");
  console.log(QUINT_EVALUATOR_VERSION, rustEvaluatorDir(QUINT_EVALUATOR_VERSION));
')
EXEC_PATH="${EVAL_DIR}/quint_evaluator"
if [ -x "${EXEC_PATH}" ]; then
  echo "Quint Rust evaluator ${VERSION} already cached at ${EXEC_PATH}"
  exit 0
fi
case "$(uname -m)" in
  x86_64) TARGET="x86_64-unknown-linux-gnu" ;;
  aarch64|arm64) TARGET="aarch64-unknown-linux-gnu" ;;
  *) echo "Unsupported Linux architecture: $(uname -m)" >&2; exit 1 ;;
esac
ASSET="quint_evaluator-${TARGET}.tar.gz"
TMP_DIR="$(mktemp -d "${RUNNER_TEMP:-/tmp}/quint-evaluator.XXXXXX")"
trap 'rm -rf "${TMP_DIR}"' EXIT
ARCHIVE="${TMP_DIR}/${ASSET}"
DIRECT_URL="https://github.com/informalsystems/quint/releases/download/evaluator/${VERSION}/${ASSET}"
if ! curl --fail --silent --show-error --location --retry 3 --retry-all-errors -o "${ARCHIVE}" "${DIRECT_URL}"; then
  echo "Direct release download failed; falling back to authenticated GitHub API" >&2
  API_URL="https://api.github.com/repos/informalsystems/quint/releases/tags/evaluator%2F${VERSION}"
  AUTH_HEADER=()
  if [ -n "${GITHUB_TOKEN:-}" ]; then
    AUTH_HEADER=(-H "Authorization: Bearer ${GITHUB_TOKEN}")
  fi
  ASSET_URL="$(curl --fail --silent --show-error --location "${AUTH_HEADER[@]}" \
    -H "Accept: application/vnd.github+json" -H "User-Agent: ts-drp-quint-ci" "${API_URL}" \
    | node -e 'const r = JSON.parse(require("node:fs").readFileSync(0, "utf8")); const a = (r.assets || []).find((x) => x.name === process.argv[1]); if (!a) process.exit(1); console.log(a.url);' "${ASSET}")"
  curl --fail --silent --show-error --location --retry 3 --retry-all-errors "${AUTH_HEADER[@]}" \
    -H "Accept: application/octet-stream" -H "User-Agent: ts-drp-quint-ci" -o "${ARCHIVE}" "${ASSET_URL}"
fi
tar -xzf "${ARCHIVE}" -C "${TMP_DIR}"
chmod +x "${TMP_DIR}/quint_evaluator"
mkdir -p "${EVAL_DIR}"
mv -f "${TMP_DIR}/quint_evaluator" "${EXEC_PATH}"
test -x "${EXEC_PATH}"
